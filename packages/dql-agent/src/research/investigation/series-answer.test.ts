import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { AskStoryStepV1, PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { FORECAST_CERTAINTY_WORDS, runSeriesInvestigation, seriesAnswerText, type SeriesAnswerV1, type SeriesRequestV1 } from './series-answer.js';
import type { InvestigationFrameSource, InvestigationRuntime } from './types.js';

const TIME = 'dimension:orders.ordered_at';
const REVENUE = 'metric:orders.revenue';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'revenue', model: 'orders', label: 'Revenue', aggregation: 'sum' }],
  dimensions: [{ name: 'ordered_at', model: 'orders', dataType: 'timestamp', isTime: true, timeGrains: ['day', 'month', 'quarter'] }],
});

/** A small deterministic wobble, the same for the same month, and unrelated from one month to the next. */
const wobble = (month: string) => {
  const seed = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));
  const raw = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return raw - Math.floor(raw) - 0.5;
};

/**
 * One row per day from `from` to `to` (exclusive). A month's daily revenue is a level that grows a little, a
 * yearly season, and a wobble; `shape` plants a change.
 */
function days(from: string, to: string, shape: (month: string, value: number) => number = (_month, value) => value) {
  const rows: Array<{ day: string; revenue: number }> = [];
  for (let at = Date.parse(`${from}T00:00:00Z`); at < Date.parse(`${to}T00:00:00Z`); at += 86_400_000) {
    const date = new Date(at);
    const day = date.toISOString().slice(0, 10);
    const index = (date.getUTCFullYear() - 2020) * 12 + date.getUTCMonth();
    const level = 100 + index * 0.6 + 18 * Math.sin((2 * Math.PI * date.getUTCMonth()) / 12) + 4 * wobble(day.slice(0, 7));
    rows.push({ day, revenue: Math.round(shape(day.slice(0, 7), level) * 100) / 100 });
  }
  return rows;
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);

const bucket = (day: string, grain: string) => {
  if (grain === 'day') return day;
  if (grain === 'quarter') return `${day.slice(0, 5)}${String(Math.floor((Number(day.slice(5, 7)) - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
  return `${day.slice(0, 7)}-01`;
};

/** What the pipeline would return for a settled reading over the rows. */
function answer(intent: AnalyticalIntentV1, data: Array<{ day: string; revenue: number }>, tier: string): PipelineOutcome {
  const window = intent.time?.window;
  const rows = data.filter((row) => !window || (row.day >= window.start && row.day < window.end));
  const time = intent.groupBy.find((group) => group.role === 'time');
  const timeColumn = `ordered_at__${time?.grain}`;
  const groups = new Map<string, number>();
  for (const row of rows) {
    const key = time ? bucket(row.day, time.grain ?? 'month') : 'all';
    groups.set(key, (groups.get(key) ?? 0) + row.revenue);
  }
  const result = {
    columns: [...(time ? [timeColumn] : []), 'value'],
    rows: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ ...(time ? { [timeColumn]: key } : {}), value: Math.round(value * 100) / 100 })),
    rowCount: groups.size,
    executionTimeMs: 1,
    columnsMeta: [
      ...(time ? [{ name: timeColumn, kind: 'date' as const, ref: TIME, grain: time.grain }] : []),
      { name: 'value', kind: 'currency' as const, unit: 'USD', ref: REVENUE },
    ],
  };
  return {
    kind: 'answered', intent, text: '', result,
    candidate: { tier, trust: tier === 'exploratory' ? 'review_required' : 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
    receipt: receipt(),
  };
}

const byMonth: AnalyticalIntentV1 = {
  version: 1, kind: 'analytics', reading: 'Revenue by month.',
  measures: [{ ref: REVENUE }], groupBy: [{ ref: TIME, role: 'time', grain: 'month' }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {},
  time: { ref: TIME, grain: 'month' },
} as AnalyticalIntentV1;
const fromRun = (intent: AnalyticalIntentV1 = byMonth): InvestigationFrameSource => ({ kind: 'run', runId: 'run-1', intent });

async function series(request: SeriesRequestV1, data: Array<{ day: string; revenue: number }>, options: { tier?: string; source?: InvestigationFrameSource; read?: PipelineOutcome } = {}) {
  const steps: AskStoryStepV1[] = [];
  const ran: AnalyticalIntentV1[] = [];
  const runtime: InvestigationRuntime = {
    read: async () => { if (!options.read) throw new Error('started from an answer: the question is not read again'); return options.read; },
    runIntent: async (intent) => { ran.push(intent); return answer(intent, data, options.tier ?? 'semantic'); },
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: (step) => { steps.push(step); },
  };
  const outcome = await runSeriesInvestigation({ question: 'q', request, source: options.source ?? fromRun(), runtime, now: () => new Date('2025-08-21T12:00:00Z') });
  if (outcome.kind !== 'series') throw new Error(`expected a series answer, got ${outcome.kind}`);
  return { ...outcome, steps, ran };
}

/** Every number in a sentence and its range share the sentence. */
const sentenceWith = (text: string, needle: string) => text.split(/(?<=\.)\s+/).find((sentence) => sentence.includes(needle)) ?? '';

const LONG = days('2021-01-01', '2025-08-21');

describe('a forecast answered from the metric\'s own history', () => {
  it('reads the history through the pipeline, leaves the month still filling in out, and forecasts the next month with its range in the same sentence', async () => {
    const { analysis, ran, seriesQueryId, queries } = await series({ kind: 'forecast' }, LONG);
    expect(analysis.refused).toBeUndefined();
    expect(analysis.program).toBe('forecast');
    // The data runs to 20 August 2025: August is incomplete, so the history ends in July and August is forecast.
    expect(analysis.history?.to).toBe('July 2025');
    expect(analysis.forecast?.points.map((point) => point.label)).toEqual(['August 2025']);
    // One series query by month, through the same pipeline as every other reading.
    const seriesQuery = queries.find((query) => query.id === seriesQueryId)!;
    expect(seriesQuery.intent.groupBy).toEqual([{ ref: TIME, role: 'time', grain: 'month' }]);
    expect(seriesQuery.intent.time?.window?.end).toBe('2025-08-01');
    expect(ran.length).toBeGreaterThanOrEqual(2);
    // The checks choose the line; the line carries its fixed sentence.
    expect(['forecast_backtested', 'baseline_forecast']).toContain(analysis.line?.id);
    const text = seriesAnswerText(analysis);
    const sentence = sentenceWith(text, 'about');
    expect(sentence).toMatch(/about [\d,.]+ \(most likely between [\d,.]+ and [\d,.]+, an 80% range\)/);
    expect(text).toContain(analysis.line!.sentence);
    expect(text).toMatch(/In \d+ of the last \d+ months tested, the actual value fell inside a range this wide\./);
    expect(text).toMatch(/same month last year|same period last season/);
    expect(analysis.forecast?.backtest.tested).toBeGreaterThan(0);
  });

  it('never says Certified and never states the future as certain, whatever vouches for the history', async () => {
    for (const tier of ['certified', 'semantic', 'exploratory']) {
      const { analysis } = await series({ kind: 'forecast' }, LONG, { tier });
      expect(analysis.trust).toBe(tier === 'exploratory' ? 'ai_generated' : 'governed');
      expect(analysis.trust).not.toBe('certified');
      const text = seriesAnswerText(analysis);
      expect(text).not.toMatch(/certified/i);
      expect(JSON.stringify(analysis)).not.toMatch(/"certified"/);
      expect(text).not.toMatch(FORECAST_CERTAINTY_WORDS);
    }
  });

  it('no false precision: the figures are rounded to what the range supports', async () => {
    const { analysis } = await series({ kind: 'forecast' }, LONG);
    const point = analysis.forecast!.points[0]!;
    expect(point.value % point.rounding).toBeCloseTo(0, 6);
    expect(point.low % point.rounding).toBeCloseTo(0, 6);
    expect(point.rounding).toBeGreaterThanOrEqual(1);
  });

  it('Not in this data, with the plain reason, when the history is too short', async () => {
    const { analysis } = await series({ kind: 'forecast' }, days('2024-10-01', '2025-08-21'));
    expect(analysis.refused?.reason).toBe('short_history');
    expect(analysis.line).toBeUndefined();
    expect(seriesAnswerText(analysis)).toMatch(/^The history holds 10 months .*this needs at least 12 points and 2 full seasons, 24 months\.$/);
  });

  it('a quarter the quarters cannot support is forecast month by month, and says so', async () => {
    const { analysis } = await series({ kind: 'forecast', grain: 'quarter', horizon: 1 }, days('2023-06-01', '2025-08-21'));
    expect(analysis.refused).toBeUndefined();
    expect(analysis.grain).toBe('month');
    expect(analysis.forecast?.byMonthInstead).toEqual({ asked: 'quarter' });
    expect(analysis.forecast?.points.map((point) => point.label)).toEqual(['August 2025', 'September 2025', 'October 2025']);
    expect(analysis.text).toMatch(/^There are too few quarters of history to forecast a quarter, so this forecasts its months\./);
  });

  it('a question read on its own: the reading is the one AI call, and the series programs do the rest', async () => {
    const read: PipelineOutcome = { kind: 'reading', intent: { ...byMonth, groupBy: [] } as AnalyticalIntentV1, lane: 'governed', text: '', receipt: { ...receipt(), dispatches: [{ purpose: 'intent:resolve', ms: 1 }] } as PipelineReceipt };
    const { analysis, receipt: investigation } = await series({ kind: 'forecast', grain: 'month', horizon: 2 }, LONG, { source: { kind: 'question' }, read });
    expect(analysis.forecast?.points).toHaveLength(2);
    expect(investigation.budget.aiCalls).toBe(1);
  });
});

describe('"is this unusual" and "since when"', () => {
  it('a planted spike is above the range its history expects, with the range and how often such a range held', async () => {
    const spiked = days('2021-01-01', '2025-08-21', (month, value) => (month === '2025-07' ? value * 1.5 : value));
    const { analysis } = await series({ kind: 'unusual' }, spiked);
    expect(analysis.line?.id).toBe('unusual_vs_history');
    expect(analysis.unusual).toMatchObject({ label: 'July 2025', unusual: true, direction: 'above' });
    expect(analysis.line?.sentence).toMatch(/^The expected range is [\d,.]+ to [\d,.]+ \(a 99% range\); a range built this way held for \d+ of \d+ earlier periods checked\.$/);
    expect(seriesAnswerText(analysis)).toMatch(/above the range expected from the last \d+ months/);
    expect(analysis.trust).not.toBe('certified');
  });

  it('a question about a window checks every period in it, corrected for how many, and says how many (3 Dec 2026)', async () => {
    const year: AnalyticalIntentV1 = { ...byMonth, groupBy: [], time: { ref: TIME, grain: 'month', window: { start: '2024-08-01', end: '2025-08-01' } } } as AnalyticalIntentV1;
    const spiked = days('2021-01-01', '2025-08-21', (month, value) => (month === '2025-03' ? value * 1.6 : value));
    const { analysis } = await series({ kind: 'unusual' }, spiked, { source: fromRun(year) });
    expect(analysis.scan).toMatchObject({ scanned: 12, falseFindingRate: 0.01 });
    expect(analysis.scan?.standOut.map((point) => point.label)).toEqual(['March 2025']);
    expect(analysis.line?.id).toBe('unusual_vs_history');
    expect(seriesAnswerText(analysis)).toMatch(/^Checked 12 months of Revenue, August 2024 to July 2025, each against the 99% range its own history expects, correcting for the 12 checks\. One stands out: March 2025/);
  });

  it('a period the question names is the one checked', async () => {
    const june: AnalyticalIntentV1 = { ...byMonth, groupBy: [], time: { ref: TIME, grain: 'month', window: { start: '2025-06-01', end: '2025-07-01' } } } as AnalyticalIntentV1;
    const { analysis } = await series({ kind: 'unusual' }, LONG, { source: fromRun(june) });
    expect(analysis.unusual?.label).toBe('June 2025');
    expect(analysis.unusual?.direction).toBe('inside');
  });

  it('a planted level shift is found on its month', async () => {
    const shifted = days('2021-01-01', '2025-08-21', (month, value) => (month >= '2024-03' ? value + 45 : value));
    const { analysis } = await series({ kind: 'since_when' }, shifted);
    expect(analysis.line?.id).toBe('unusual_vs_history');
    expect(analysis.shift).toMatchObject({ label: 'March 2024', direction: 'up' });
    expect(seriesAnswerText(analysis)).toMatch(/shifted up around March 2024/);
  });
});

describe('a semantic engine that zero-fills every bucket of the window', () => {
  it('reads the history from the first bucket that holds a value, not from the window\'s start', async () => {
    const short = days('2022-01-01', '2025-08-21');
    const steps: AskStoryStepV1[] = [];
    const runtime: InvestigationRuntime = {
      read: async () => { throw new Error('not read'); },
      runIntent: async (intent) => {
        const outcome = answer(intent, short, 'semantic');
        const time = intent.groupBy.find((group) => group.role === 'time');
        const window = intent.time?.window;
        if (outcome.kind !== 'answered' || !time || time.grain !== 'month' || !window) return outcome;
        // Every month of the window, zero where there is no data.
        const filled = new Map(outcome.result.rows.map((row) => [String(row.ordered_at__month), row]));
        const rows: Array<Record<string, unknown>> = [];
        for (let month = window.start; month < window.end; month = `${Number(month.slice(5, 7)) === 12 ? Number(month.slice(0, 4)) + 1 : month.slice(0, 4)}-${String(Number(month.slice(5, 7)) % 12 + 1).padStart(2, '0')}-01`) {
          rows.push(filled.get(month) ?? { ordered_at__month: month, value: 0 });
        }
        return { ...outcome, result: { ...outcome.result, rows, rowCount: rows.length } };
      },
      vocabulary: () => vocabulary,
      remainingMs: () => 180_000,
      onStep: (step) => { steps.push(step); },
    };
    const outcome = await runSeriesInvestigation({ question: 'q', request: { kind: 'forecast' }, source: fromRun(), runtime, now: () => new Date('2025-08-21T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.history).toMatchObject({ from: 'January 2022', to: 'July 2025', points: 43 });
  });
});

describe('what the answer carries', () => {
  it('the analysis is version 1, in the shape the page reads, with the restrictions as stable JSON', async () => {
    const { analysis } = await series({ kind: 'forecast' }, LONG);
    const shape: Partial<SeriesAnswerV1> = { version: 1, program: 'forecast', grain: 'month', filters: '[]', metric: { ref: REVENUE, label: 'Revenue' } };
    expect(analysis).toMatchObject(shape);
    expect(analysis.checks.every((check) => typeof check.text === 'string' && typeof check.passed === 'boolean')).toBe(true);
    expect(analysis.series?.length).toBeLessThanOrEqual(36);
  });
});
