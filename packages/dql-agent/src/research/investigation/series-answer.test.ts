import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { AskStoryStepV1, PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { FORECAST_CERTAINTY_WORDS, metricTableNote, runSeriesInvestigation, seriesAnswerText, tablesNamedByQuestion, type SeriesAnswerV1, type SeriesRequestV1 } from './series-answer.js';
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
/** The question read on its own (a typed question, not a follow-up on an answer). */
const reading = (intent: AnalyticalIntentV1): PipelineOutcome => ({ kind: 'reading', intent, lane: 'governed', text: '', receipt: receipt() } as PipelineOutcome);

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
    // The question itself names the window ("Was anything unusual from August 2024 to July 2025?").
    const { analysis } = await series({ kind: 'unusual' }, spiked, { source: { kind: 'question' }, read: reading(year) });
    expect(analysis.scan).toMatchObject({ scanned: 12, falseFindingRate: 0.01 });
    expect(analysis.scan?.standOut.map((point) => point.label)).toEqual(['March 2025']);
    expect(analysis.line?.id).toBe('unusual_vs_history');
    expect(seriesAnswerText(analysis)).toMatch(/^Checked 12 months of Revenue, August 2024 to July 2025, each against the 99% range its own history expects, correcting for the 12 checks\. One stands out: March 2025/);
  });

  it('B7: "Is this unusual?" on an answer over a range of months checks the answer\'s last month, not its first', async () => {
    // "What was revenue by month from August 2023 to July 2025?", then the follow-up, with the data starting in August 2023.
    const range: AnalyticalIntentV1 = { ...byMonth, time: { ref: TIME, grain: 'month', window: { start: '2023-08-01', end: '2025-08-01' } } } as AnalyticalIntentV1;
    const { analysis, steps } = await series({ kind: 'unusual' }, days('2023-08-01', '2025-08-21'), { source: fromRun(range) });
    // The last month, July 2025, has 23 months of history before it: the floor's own reason, not "nothing to compare it with".
    expect(analysis.scan).toBeUndefined();
    expect(analysis.refused?.reason).toBe('short_history');
    expect(seriesAnswerText(analysis)).toBe('The history holds 23 months (1 full season of 12); this needs at least 12 points and 2 full seasons, 24 months.');
    expect(steps.map((step) => step.title).join(' | ')).not.toMatch(/Checked every month in the window/);
    // With enough history, the last month of the answer is the one checked.
    const longer = await series({ kind: 'unusual' }, LONG, { source: fromRun(range) });
    expect(longer.analysis.scan).toBeUndefined();
    expect(longer.analysis.unusual?.label).toBe('July 2025');
  });

  it('B7: an answer whose range ends in the month still filling in: the latest complete month, and it says so', async () => {
    const range: AnalyticalIntentV1 = { ...byMonth, time: { ref: TIME, grain: 'month', window: { start: '2023-09-01', end: '2025-09-01' } } } as AnalyticalIntentV1;
    const { analysis } = await series({ kind: 'unusual' }, LONG, { source: fromRun(range) });
    expect(analysis.unusual?.label).toBe('July 2025');
    expect(analysis.text).toMatch(/^The data has no complete value for the period asked about, so this checks the latest complete one\./);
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

describe('B10: "How many flights will there be each day?" read as a count of one column', () => {
  const flights = buildVocabularyIndex({
    relations: [{ schema: 'travel', name: 'flight_legs', columns: [{ name: 'flight_date', dataType: 'DATE' }, { name: 'flight_number', dataType: 'INTEGER' }, { name: 'cancelled', dataType: 'INTEGER' }] }],
  });
  const DATE = flights.entries.find((entry) => entry.kind === 'column' && entry.name === 'flight_date')!.ref;
  const NUMBER = flights.entries.find((entry) => entry.kind === 'column' && entry.name === 'flight_number')!.ref;
  /** Flights per day: a weekly pattern, the same every week. */
  const perDay = (day: string) => 18_000 + [400, -300, 200, 100, 500, -1_600, 300][new Date(`${day}T00:00:00Z`).getUTCDay()]!;

  it('counts the rows of each day on the table\'s own date field and names them as rows of the table, not as the column counted', async () => {
    const counted: AnalyticalIntentV1 = {
      version: 1, kind: 'analytics', reading: 'Daily flight counts.',
      measures: [{ ref: NUMBER, aggregation: 'count' }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {},
      time: { ref: DATE, grain: 'day' },
    } as AnalyticalIntentV1;
    const ran: AnalyticalIntentV1[] = [];
    const runtime: InvestigationRuntime = {
      read: async () => reading(counted),
      runIntent: async (intent) => {
        ran.push(intent);
        const window = intent.time?.window;
        const rows: Array<Record<string, unknown>> = [];
        for (let at = Date.parse(`${window?.start ?? '2022-11-01'}T00:00:00Z`); at < Date.parse(`${window?.end ?? '2023-01-01'}T00:00:00Z`) && at < Date.parse('2023-01-01T00:00:00Z'); at += 86_400_000) {
          const day = new Date(at).toISOString().slice(0, 10);
          if (day >= '2022-09-01') rows.push({ flight_date__day: day, value: perDay(day) });
        }
        const grouped = intent.groupBy.some((group) => group.role === 'time');
        const result = grouped
          ? {
            // Both columns name the date field: the period, and the count of rows on it.
            columns: ['flight_date__day', 'value'], rows, rowCount: rows.length, executionTimeMs: 1,
            columnsMeta: [{ name: 'flight_date__day', kind: 'date' as const, ref: DATE, grain: 'day' }, { name: 'value', kind: 'number' as const, ref: intent.measures[0]!.ref }],
          }
          : { columns: ['value'], rows: [{ value: rows.reduce((total, row) => total + Number(row.value), 0) }], rowCount: 1, executionTimeMs: 1 };
        return {
          kind: 'answered', intent, text: '', result,
          candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => flights,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({
      question: 'How many flights will there be each day over the next 7 days?',
      request: { kind: 'forecast', grain: 'day', horizon: 7 }, source: { kind: 'question' }, runtime, now: () => new Date('2023-01-01T12:00:00Z'),
    });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    const { analysis } = outcome;
    // The series query counts the rows of each day: a count on the date field, never the flight number column.
    const seriesQuery = outcome.queries.find((query) => query.id === outcome.seriesQueryId)!;
    expect(seriesQuery.intent.measures).toEqual([{ ref: DATE, alias: 'value', aggregation: 'count' }]);
    expect(ran.flatMap((intent) => intent.measures.map((measure) => measure.ref))).toContain(DATE);
    expect(analysis.metric.label).toBe('Number of rows in flight legs');
    expect(analysis.refused).toBeUndefined();
    expect(analysis.forecast?.points).toHaveLength(7);
    expect(analysis.text).toMatch(/^Number of rows in flight legs in 2023-01-01: about 18,/);
    expect(seriesAnswerText(analysis)).not.toMatch(/flight number/i);
    // The receipt's reading names the rows too: the story's Measures shows "… as Number of rows in flight legs (count)".
    expect(outcome.measuredReading?.measures).toEqual([{ ref: NUMBER, aggregation: 'count', alias: 'Number of rows in flight legs' }]);
  });
});

describe('B10 on a warehouse: a count of one column of a view is named as the view\'s rows, however its date field is spelled', () => {
  // As a warehouse lists them: a view and the table it reads, in capitals; the modeled date fields are bound with the
  // database in their relation and spell the column in lower case.
  const warehouse = buildVocabularyIndex({
    relations: ['FLIGHTS', 'FLIGHTS_LIVE'].map((name) => ({
      schema: 'AA_FLIGHTS', name, columns: [{ name: 'FLIGHT_DATE', dataType: 'DATE' }, { name: 'FLIGHT_NUMBER', dataType: 'NUMBER' }, { name: 'CANCELLED', dataType: 'NUMBER' }],
    })),
    dimensions: [
      { name: 'flight_date', model: 'flights_live', dataType: 'date', isTime: true, timeGrains: ['day', 'month'], physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS_LIVE', column: 'flight_date' } },
      { name: 'flight_date', model: 'flight_ops_flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'], physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', column: 'FLIGHT_DATE' } },
    ],
  });
  const NUMBER = 'column:AA_FLIGHTS.FLIGHTS_LIVE.FLIGHT_NUMBER';
  const LIVE_DATE = 'column:AA_FLIGHTS.FLIGHTS_LIVE.FLIGHT_DATE';
  const FLIGHTS_DATE = 'column:AA_FLIGHTS.FLIGHTS.FLIGHT_DATE';
  const MODELED_LIVE_DATE = 'dimension:flights_live.flight_date';
  const MODELED_FLIGHTS_DATE = 'dimension:flight_ops_flights.flight_date';
  /** Flights per day: a weekly pattern and a small wobble from one day to the next. */
  const perDay = (day: string) => {
    const at = Date.parse(`${day}T00:00:00Z`);
    return 18_000 + [400, -300, 200, 100, 500, -1_600, 300][new Date(at).getUTCDay()]! + Math.round(250 * Math.sin((at / 86_400_000) * 2.3));
  };
  /** "In the FLIGHTS_LIVE view, forecast the number of rows per day": a count of one column, grouped by the view's date. */
  const counted = (time: string): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Forecast the number of rows per day in the FLIGHTS_LIVE view, measured as the daily count of FLIGHTS_LIVE rows.',
    measures: [{ ref: NUMBER, aggregation: 'count' }], groupBy: [{ ref: LIVE_DATE, role: 'time', grain: 'day' }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {},
    time: { ref: time, grain: 'day' },
  } as AnalyticalIntentV1);

  async function measure(reading: AnalyticalIntentV1, request: SeriesRequestV1) {
    const ran: AnalyticalIntentV1[] = [];
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: reading, lane: 'ai', text: '', receipt: receipt() } as PipelineOutcome),
      runIntent: async (intent) => {
        ran.push(intent);
        const window = intent.time?.window;
        const time = intent.groupBy.find((group) => group.role === 'time');
        const grain = time?.grain ?? 'day';
        const totals = new Map<string, number>();
        for (let at = Date.parse('2022-09-01T00:00:00Z'); at < Date.parse('2022-12-23T00:00:00Z'); at += 86_400_000) {
          const day = new Date(at).toISOString().slice(0, 10);
          if (window && (day < window.start || day >= window.end)) continue;
          const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
          totals.set(key, (totals.get(key) ?? 0) + perDay(day));
        }
        const rows = [...totals.entries()].map(([key, value]) => ({ FLIGHT_DATE: key, VALUE: value }));
        const result = {
          // As Snowflake returns it: the columns in capitals.
          columns: ['FLIGHT_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1,
          columnsMeta: [{ name: 'FLIGHT_DATE', kind: 'date' as const, ref: time?.ref, grain }, { name: 'VALUE', kind: 'number' as const, ref: intent.measures[0]!.ref }],
        };
        return {
          kind: 'answered', intent, text: '', result,
          candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => warehouse,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question: 'q', request, source: { kind: 'question' }, runtime, now: () => new Date('2022-12-23T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    return { ...outcome, ran };
  }
  const seriesIntentOf = (outcome: Awaited<ReturnType<typeof measure>>) => outcome.queries.find((query) => query.id === outcome.seriesQueryId)!.intent;

  it('the reading\'s date field is the view\'s modeled date, bound with the database: the rows of FLIGHTS LIVE, counted on its own date', async () => {
    const outcome = await measure(counted(MODELED_LIVE_DATE), { kind: 'forecast', grain: 'day', horizon: 7 });
    expect(outcome.analysis.metric).toEqual({ ref: LIVE_DATE, label: 'Number of rows in FLIGHTS LIVE' });
    expect(seriesIntentOf(outcome).measures).toEqual([{ ref: LIVE_DATE, alias: 'value', aggregation: 'count' }]);
    expect(seriesIntentOf(outcome).groupBy.find((group) => group.role === 'time')?.ref).toBe(LIVE_DATE);
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.text).toMatch(/^Number of rows in FLIGHTS LIVE in 2022-12-23: about 1[678],\d{3} \(most likely between /);
    expect(seriesAnswerText(outcome.analysis)).not.toMatch(/flight.number/i);
    expect(outcome.measuredReading?.measures).toEqual([{ ref: NUMBER, aggregation: 'count', alias: 'Number of rows in FLIGHTS LIVE' }]);
  });

  it('the reading\'s date field is on the table the view reads: the rows of FLIGHTS LIVE are counted on the view\'s own date, the one it grouped by', async () => {
    for (const time of [FLIGHTS_DATE, MODELED_FLIGHTS_DATE]) {
      const outcome = await measure(counted(time), { kind: 'forecast', grain: 'day', horizon: 7 });
      expect(outcome.analysis.metric.label).toBe('Number of rows in FLIGHTS LIVE');
      expect(seriesIntentOf(outcome).measures).toEqual([{ ref: LIVE_DATE, alias: 'value', aggregation: 'count' }]);
      // Every query reads the view's own date field, the freshness check included: never the other table's.
      expect(outcome.ran.flatMap((intent) => [...intent.groupBy.map((group) => group.ref), intent.time?.ref])).not.toContain(time);
      expect(outcome.frame.timeRef).toBe(LIVE_DATE);
      expect(outcome.analysis.text).toMatch(/^Number of rows in FLIGHTS LIVE in 2022-12-23: about 1[678],\d{3} \(most likely between /);
    }
  });

  it('the reading\'s date field is not in the vocabulary: the rows of FLIGHTS LIVE, counted on the view\'s date it grouped by', async () => {
    const outcome = await measure(counted('column:AA_FLIGHTS.FLIGHTS_LIVE.FLIGHT_DAY'), { kind: 'forecast', grain: 'day', horizon: 7 });
    expect(outcome.analysis.metric).toEqual({ ref: LIVE_DATE, label: 'Number of rows in FLIGHTS LIVE' });
    expect(outcome.frame.timeRef).toBe(LIVE_DATE);
    expect(outcome.analysis.text).toMatch(/^Number of rows in FLIGHTS LIVE in 2022-12-23: about 1[678],\d{3} \(most likely between /);
  });

  it('"unusual" and "since when" name the same rows', async () => {
    for (const request of [{ kind: 'unusual' }, { kind: 'since_when' }] as SeriesRequestV1[]) {
      const outcome = await measure(counted(MODELED_LIVE_DATE), request);
      expect(outcome.analysis.metric.label).toBe('Number of rows in FLIGHTS LIVE');
      expect(outcome.analysis.refused).toBeUndefined();
      expect(seriesAnswerText(outcome.analysis)).toContain('Number of rows in FLIGHTS LIVE');
      expect(seriesAnswerText(outcome.analysis)).not.toMatch(/flight.number/i);
    }
  });

  it('a count grouped by another table\'s date only is not renamed: it stays the count of the column, as before', async () => {
    const elsewhere = { ...counted(FLIGHTS_DATE), groupBy: [{ ref: FLIGHTS_DATE, role: 'time', grain: 'day' }] } as AnalyticalIntentV1;
    const outcome = await measure(elsewhere, { kind: 'forecast', grain: 'day', horizon: 7 });
    expect(outcome.analysis.metric).toEqual({ ref: NUMBER, label: 'FLIGHT NUMBER' });
    expect(outcome.frame.timeRef).toBe(FLIGHTS_DATE);
    expect(outcome.measuredReading).toBeUndefined();
  });
});

describe('B20: a governed count defined on another table than the one the question names', () => {
  // Snowflake re-test 1: the imported flight count is defined on the Flight table; the question names the live view.
  const warehouse = buildVocabularyIndex({
    relations: ['FLIGHTS', 'FLIGHTS_LIVE'].map((name) => ({
      schema: 'AA_FLIGHTS', name, columns: [{ name: 'FLIGHT_DATE', dataType: 'DATE' }, { name: 'FLIGHT_NUMBER', dataType: 'NUMBER' }],
    })),
    // As in the re-test: the sum of a constant 1 per flight, which the view cannot be read for (B24 keeps the metric).
    metrics: [{ name: 'flight_count', model: 'flight_ops_flights', aggregation: 'sum', type: 'simple', expr: '1', physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', expr: '1', aggregate: 'sum' } }],
    dimensions: [{ name: 'flight_date', model: 'flight_ops_flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'], physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', column: 'FLIGHT_DATE' } }],
  });
  const COUNT = 'metric:flight_ops_flights.flight_count';
  const DATE = 'dimension:flight_ops_flights.flight_date';
  const ASKED = 'How many flights will there be each day over the next 7 days in Flights live?';
  const NOTE = 'Flight count is defined on FLIGHTS, not on FLIGHTS LIVE, which the question names, so this reads FLIGHTS.';
  const reading = {
    version: 1, kind: 'analytics', reading: 'Daily flight count.', measures: [{ ref: COUNT }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }],
    display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day' },
  } as AnalyticalIntentV1;
  /** Flights per day from `from` to 22 Dec 2022: a weekly pattern and a small wobble. */
  async function forecast(question: string, days: (day: string) => boolean = (day) => day >= '2022-09-01') {
    const ran: AnalyticalIntentV1[] = [];
    const filled: boolean[] = [];
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: reading, lane: 'governed', text: '', receipt: receipt() } as PipelineOutcome),
      runIntent: async (intent, options) => {
        ran.push(intent);
        const window = intent.time?.window;
        const time = intent.groupBy.find((group) => group.role === 'time');
        const grain = time?.grain ?? 'day';
        const totals = new Map<string, number>();
        for (let at = Date.parse('2021-12-01T00:00:00Z'); at < Date.parse('2022-12-23T00:00:00Z'); at += 86_400_000) {
          const day = new Date(at).toISOString().slice(0, 10);
          if (!days(day) || (window && (day < window.start || day >= window.end))) continue;
          const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
          totals.set(key, (totals.get(key) ?? 0) + 18_000 + [400, -300, 200, 100, 500, -1_600, 300][new Date(at).getUTCDay()]! + Math.round(250 * Math.sin((at / 86_400_000) * 2.3)));
        }
        // As the Ask pipeline does unless told not to: every day of a windowed daily reading is a row, 0 when it had none.
        const fills = options.fillGaps !== false && Boolean(window) && grain === 'day' && totals.size > 0;
        if (window && intent.groupBy.length === 1) filled.push(fills);
        if (fills) for (let at = Date.parse(`${window!.start}T00:00:00Z`); at < Date.parse(`${window!.end}T00:00:00Z`); at += 86_400_000) totals.set(new Date(at).toISOString().slice(0, 10), totals.get(new Date(at).toISOString().slice(0, 10)) ?? 0);
        const rows = [...totals.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => ({ FLIGHT_DATE: key, VALUE: value }));
        return {
          kind: 'answered', intent, text: '',
          result: {
            columns: ['FLIGHT_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1,
            columnsMeta: [{ name: 'FLIGHT_DATE', kind: 'date' as const, ref: time?.ref, grain }, { name: 'VALUE', kind: 'number' as const, ref: intent.measures[0]!.ref }],
          },
          candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => warehouse,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question, request: { kind: 'forecast', grain: 'day', horizon: 7 }, source: { kind: 'question' }, runtime, now: () => new Date('2022-12-23T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    return { ...outcome, ran, filled };
  }

  it('says plainly that the count is defined on FLIGHTS, not the view the question names; what is read does not change', async () => {
    const outcome = await forecast(ASKED);
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.tableNote).toBe(NOTE);
    const text = seriesAnswerText(outcome.analysis);
    expect(text.split('\n\n').slice(0, 2)).toEqual([outcome.analysis.text, NOTE]);
    expect(outcome.analysis.text).toMatch(/^Flight count in 2022-12-23: about /);
    // Words only: every query still measures the governed count by its own date field.
    expect(outcome.ran.length).toBeGreaterThan(0);
    for (const intent of outcome.ran) {
      expect(intent.measures.map((measure) => measure.ref)).toEqual([COUNT]);
      expect([...intent.groupBy.map((group) => group.ref), intent.time?.ref].filter(Boolean).every((ref) => ref === DATE)).toBe(true);
    }
  });

  it('says it on a refusal too', async () => {
    const outcome = await forecast(ASKED, (day) => day >= '2022-12-10');
    expect(outcome.analysis.refused).toBeDefined();
    expect(seriesAnswerText(outcome.analysis)).toBe(`${outcome.analysis.refused!.message}\n\n${NOTE}`);
  });

  it('says nothing when the question names no table, or names the table the count is defined on', async () => {
    for (const question of ['How many flights will there be each day over the next 7 days?', 'How many flights will there be each day over the next 7 days in the FLIGHTS table?', "What's next?"]) {
      const outcome = await forecast(question);
      expect(outcome.analysis.tableNote).toBeUndefined();
      expect(seriesAnswerText(outcome.analysis)).not.toContain('which the question names');
    }
  });

  it('a table that skips ten months: the days with no row are no data, never "304 of 396 days are zero"; the forecast reads the days after them', async () => {
    // The Flight table of the re-test holds December 2021 and November to December 2022 only.
    const outcome = await forecast(ASKED, (day) => day < '2022-01-01' || day >= '2022-11-01');
    // The series reads only the days that have rows; the series decides what the others are.
    expect(outcome.filled.at(-1)).toBe(false);
    // The long-gap rule: answered from November and December 2022 (main refused), and it says where the history starts.
    expect(outcome.analysis.refused).toBeUndefined();
    const text = seriesAnswerText(outcome.analysis);
    expect(text).toMatch(/^Flight count in 2022-12-23: about /);
    expect(text).toContain(' The history starts on 2022-11-01: the 304 days before it have no rows.\n\n');
    expect(text).toContain(`\n\n${NOTE}\n\n`);
    expect(text).not.toMatch(/are zero|inside the series have no value/);
    expect(outcome.analysis.history).toEqual({ from: '2022-11-01', to: '2022-12-22', points: 52, through: '2022-12-23' });
    expect(outcome.analysis.checks[0]!.text).toBe('52 days from 2022-11-01 to 2022-12-22, none missing; the history starts on 2022-11-01: the 304 days before it have no rows, and the 31 days before those are not read');
  });

  it('a few days with no row in a row still count as zero days, as before', async () => {
    const outcome = await forecast(ASKED, (day) => day >= '2022-09-01' && !(day >= '2022-10-10' && day < '2022-10-13'));
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.checks.map((check) => check.text).join(' ')).toContain('3 with no rows counted as zero');
  });

  it('a daily count with single days with no row answers word for word as on main; only the first check says how many were counted as zero', async () => {
    // Main read the same days as zeros the pipeline added. The answer, the history and the series shown are unchanged.
    const lonely = ['2022-09-14', '2022-10-03', '2022-10-27', '2022-11-15', '2022-12-06'];
    const outcome = await forecast('How many flights will there be each day over the next 7 days?', (day) => day >= '2022-09-01' && !lonely.includes(day));
    expect(seriesAnswerText(outcome.analysis)).toBe("Flight count in 2022-12-23: about 16,000 (most likely between 15,000 and 18,000, an 80% range); 2022-12-24: about 18,000 (most likely between 17,000 and 20,000, an 80% range); 2022-12-25: about 18,000 (most likely between 17,000 and 20,000, an 80% range); 2022-12-26: about 17,000 (most likely between 16,000 and 18,000, an 80% range); 2022-12-27: about 17,000 (most likely between 15,000 and 18,000, an 80% range); 2022-12-28: about 18,000 (most likely between 16,000 and 19,000, an 80% range); 2022-12-29: about 18,000 (most likely between 16,000 and 19,000, an 80% range). In 160 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 10.1% on average, against 12.7% for the same period last season.\n\nAssumes recent patterns continue. It does not know about plans, prices or events that are not in the data.");
    expect(outcome.analysis.history).toEqual({ from: '2022-09-01', to: '2022-12-22', points: 113, through: '2022-12-23' });
    // The days shown: the last 36, where 6 Dec had no row and reads as zero, as on main.
    expect(outcome.analysis.series).toHaveLength(36);
    expect(outcome.analysis.series?.find((point) => point.period === '2022-12-06')?.value).toBe(0);
    expect(outcome.analysis.checks.map((check) => check.text)).toEqual(["113 days from 2022-09-01 to 2022-12-22; 5 with no rows counted as zero", "113 days (16 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days", "5 of 113 days are zero", "No level shift stands out in the 113 days", "7 days ahead from 113 days of history", "36 origins tested, each forecasting 7 days ahead from the history before it", "Holt-Winters smoothing (additive season) missed by 0.87 times the typical change from one season to the next, against 1.09 times the typical change from one season to the next for the same period last season, and less 7 days ahead too", "The 80% range of Holt-Winters smoothing (additive season) held 160 of 182 times in the test"]);
  });

  it('reads a table name as words, never one found only inside a longer name the question says', () => {
    const named = (question: string) => tablesNamedByQuestion(question, warehouse).map((entry) => entry.name).sort();
    expect(named('in Flights live')).toEqual(['FLIGHTS_LIVE']);
    expect(named('In the FLIGHTS_LIVE view, how many flights a day?')).toEqual(['FLIGHTS', 'FLIGHTS_LIVE']);
    expect(named('flight counts by day')).toEqual([]);
    // A column read from the tables is not a governed metric: no sentence.
    expect(metricTableNote({ question: ASKED, metric: { ref: 'column:AA_FLIGHTS.FLIGHTS.FLIGHT_NUMBER', label: 'Flight number' }, read: [], vocabulary: warehouse })).toBeUndefined();
  });
});

describe('B20: a complete period with no row just before the end of the history counts as zero, as on main', () => {
  // A monthly count with rows from January 2019 through October 2022 and on 1 to 3 December, none in November; asked
  // on 5 December. Main's pipeline added November as a zero row; the series now reads it as a gap before its end.
  const flights = buildVocabularyIndex({
    relations: [{ schema: 'AA_FLIGHTS', name: 'FLIGHTS', columns: [{ name: 'FLIGHT_DATE', dataType: 'DATE' }, { name: 'FLIGHT_NUMBER', dataType: 'NUMBER' }] }],
    metrics: [{ name: 'flight_count', model: 'flight_ops_flights', aggregation: 'count', type: 'simple', expr: 'flight_number', physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', column: 'FLIGHT_NUMBER', aggregate: 'count' } }],
    dimensions: [{ name: 'flight_date', model: 'flight_ops_flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'], physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', column: 'FLIGHT_DATE' } }],
  });
  const COUNT = 'metric:flight_ops_flights.flight_count';
  const DATE = 'dimension:flight_ops_flights.flight_date';
  const monthly = {
    version: 1, kind: 'analytics', reading: 'Monthly flight count.', measures: [{ ref: COUNT }], groupBy: [{ ref: DATE, role: 'time', grain: 'month' }],
    display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'month' },
  } as AnalyticalIntentV1;
  const perDay = (at: number) => {
    const date = new Date(at);
    return 600 + Math.round(80 * Math.sin((2 * Math.PI * date.getUTCMonth()) / 12)) + [10, -20, 15, 5, 25, -40, 5][date.getUTCDay()]!;
  };
  const monthAfter = (period: string) => {
    const [year, month] = period.split('-').map(Number);
    return new Date(Date.UTC(year!, month!, 1)).toISOString().slice(0, 10);
  };
  /** Rows from 1 Jan 2019 to 3 Dec 2022, none from `empty.from` (inclusive) to `empty.to` (exclusive). */
  async function ask(request: Asked, empty: { from: string; to: string }, how: { freshnessFails?: boolean; ran?: AnalyticalIntentV1[] } = {}) {
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: monthly, lane: 'governed', text: '', receipt: receipt() } as PipelineOutcome),
      runIntent: async (intent, options) => {
        // The series query is the one that does not fill periods; the freshness check's statements fail when asked.
        if (options.fillGaps === false) how.ran?.push(intent);
        if (how.freshnessFails && options.fillGaps !== false) throw new Error('the AI could not write SQL for this reading');
        const window = intent.time?.window;
        const time = intent.groupBy.find((group) => group.role === 'time');
        const grain = time?.grain ?? 'month';
        const totals = new Map<string, number>();
        for (let at = Date.parse('2019-01-01T00:00:00Z'); at < Date.parse('2022-12-04T00:00:00Z'); at += 86_400_000) {
          const day = new Date(at).toISOString().slice(0, 10);
          if ((day >= empty.from && day < empty.to) || (window && (day < window.start || day >= window.end))) continue;
          const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
          totals.set(key, (totals.get(key) ?? 0) + perDay(at));
        }
        // As the Ask pipeline does unless told not to: every period of a windowed reading is a row, 0 when it had none.
        if (options.fillGaps !== false && window && totals.size > 0) {
          for (let period = window.start; period < window.end; period = grain === 'day' ? new Date(Date.parse(`${period}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : monthAfter(period)) {
            totals.set(period, totals.get(period) ?? 0);
          }
        }
        const rows = [...totals.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => ({ FLIGHT_DATE: key, VALUE: value }));
        return {
          kind: 'answered', intent, text: '',
          result: {
            columns: ['FLIGHT_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1,
            columnsMeta: [{ name: 'FLIGHT_DATE', kind: 'date' as const, ref: time?.ref, grain }, { name: 'VALUE', kind: 'number' as const, ref: intent.measures[0]!.ref }],
          },
          candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => flights,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question: 'Monthly flight count', request, source: { kind: 'question' }, runtime, now: () => new Date('2022-12-05T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    return outcome.analysis;
  }
  type Asked = Parameters<typeof runSeriesInvestigation>[0]['request'];
  const NOVEMBER = { from: '2022-11-01', to: '2022-12-01' };

  it("a forecast reads November as zero and forecasts December, word for word as on main", async () => {
    const analysis = await ask({ kind: 'forecast', grain: 'month', horizon: 1 }, NOVEMBER);
    // Main's answer, word for word (captured by running main's code on the same rows).
    expect(seriesAnswerText(analysis)).toBe("Flight count in December 2022: about 17,350 (most likely between 17,310 and 17,400, an 80% range). This repeats the same period last season. In 27 of the last 30 months tested, the actual value fell inside a range this wide. In the test, the same period last season missed by 3% on average.\n\nNo model did better than \"same period last season\" in the test.");
    expect(analysis.history).toEqual({"from": "January 2019", "to": "November 2022", "points": 47, "through": "2022-12-04"});
    expect(analysis.series?.slice(-2)).toEqual([{"period": "2022-10-01", "label": "October 2022", "value": 16115}, {"period": "2022-11-01", "label": "November 2022", "value": 0}]);
    // Only the first check differs from main: it counts November as a period with no row, counted as zero.
    expect(analysis.checks.map((check) => check.text)).toEqual(["47 months from January 2019 to November 2022; 1 with no rows counted as zero", "47 months (3 full seasons of 12); needs at least 12 points and 2 full seasons, 24 months", "1 of 47 months are zero", "No level shift stands out in the 47 months", "1 month ahead from 47 months of history", "34 origins tested, each forecasting 1 month ahead from the history before it", "Holt-Winters smoothing (additive season) missed by 1.02 times the typical change from one season to the next, against 1.03 times the typical change from one season to the next for the same period last season (it needs 5% less)", "The 80% range of the same period last season held 27 of 30 times in the test"]);
  });

  it("\"Is this unusual?\" checks November, word for word as on main", async () => {
    const analysis = await ask({ kind: 'unusual' }, NOVEMBER);
    // Main's answer, word for word (captured by running main's code on the same rows).
    expect(seriesAnswerText(analysis)).toBe("Flight count in November 2022 was 0, below the range expected from the last 46 months (15,820 to 15,980, a 99% range). A range built this way held for 20 of the 22 earlier months checked.");
    expect(analysis.history).toEqual({"from": "January 2019", "to": "November 2022", "points": 47, "through": "2022-12-04"});
    expect(analysis.series?.slice(-2)).toEqual([{"period": "2022-10-01", "label": "October 2022", "value": 16115}, {"period": "2022-11-01", "label": "November 2022", "value": 0}]);
    // Only the first check differs from main: it counts November as a period with no row, counted as zero.
    expect(analysis.checks.map((check) => check.text)).toEqual(["47 months from January 2019 to November 2022; 1 with no rows counted as zero", "46 months (3 full seasons of 12); needs at least 12 points and 2 full seasons, 24 months", "No months are zero", "No level shift stands out in the 46 months of history", "The history's typical spread is measured from 46 months", "A range built this way held for 20 of 22 earlier months"]);
  });

  it('B21: with no known end (the freshness check failed), November still reads as zero before the month still filling in', async () => {
    const ran: AnalyticalIntentV1[] = [];
    const forecast = await ask({ kind: 'forecast', grain: 'month', horizon: 1 }, NOVEMBER, { freshnessFails: true, ran });
    // The series read every month, no window; December, the latest returned, is left out as still filling in.
    expect(ran.map((intent) => intent.time?.window)).toEqual([undefined]);
    expect(forecast.text).toMatch(/^Flight count in December 2022: about /);
    expect(forecast.history).toEqual({ from: 'January 2019', to: 'November 2022', points: 47 });
    expect(forecast.series?.slice(-2).map((point) => [point.label, point.value])).toEqual([['October 2022', 16_115], ['November 2022', 0]]);
    const unusual = await ask({ kind: 'unusual' }, NOVEMBER, { freshnessFails: true });
    expect(unusual.text).toMatch(/^Flight count in November 2022 was 0/);
    // A full season with no row before the month still filling in is no data on this path too.
    const silent = await ask({ kind: 'forecast', grain: 'month', horizon: 1 }, { from: '2021-12-01', to: '2022-12-01' }, { freshnessFails: true });
    expect(silent.refused?.message).toBe('12 months inside the series have no value (the first is December 2021)');
  });

  it('a full season with no row at the end of the history is no data: refused with the gap sentence, never as zeros', async () => {
    const analysis = await ask({ kind: 'forecast', grain: 'month', horizon: 1 }, { from: '2021-12-01', to: '2022-12-01' });
    expect(analysis.refused?.message).toBe("12 months inside the series have no value (the first is December 2021)");
    expect(seriesAnswerText(analysis)).not.toMatch(/are zero/);
  });
});

describe('B21: the history ends where the data does, and a refusal never says the data holds none when rows came back', () => {
  // Snowflake re-test 1: the freshness check failed, the history was cut at today's date, and the three months of
  // cancellations the query returned fell outside it: "The data holds no cancelled flights before 2026-12-05".
  const flights = buildVocabularyIndex({
    relations: [{ schema: 'AA_FLIGHTS', name: 'FLIGHTS', columns: [{ name: 'FLIGHT_DATE', dataType: 'DATE' }, { name: 'CANCELLED', dataType: 'NUMBER' }] }],
  });
  const CANCELLED = 'column:AA_FLIGHTS.FLIGHTS.CANCELLED';
  const DATE = 'column:AA_FLIGHTS.FLIGHTS.FLIGHT_DATE';
  const reading = {
    version: 1, kind: 'analytics', reading: 'Daily cancelled flights.', measures: [{ ref: CANCELLED, aggregation: 'sum' }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }],
    display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day' },
  } as AnalyticalIntentV1;
  /** Cancellations per day from 1 Sep to 22 Dec 2022, a weekly pattern; asked on 5 Dec 2026. */
  const perDay = (day: string) => {
    const at = Date.parse(`${day}T00:00:00Z`);
    return 400 + [40, -30, 20, 10, 50, -160, 30][new Date(at).getUTCDay()]! + Math.round(25 * Math.sin((at / 86_400_000) * 2.3));
  };
  async function forecast(options: { freshness: 'fails' | 'reads'; series?: (day: string, window?: { start: string; end: string }) => number | undefined }) {
    const ran: AnalyticalIntentV1[] = [];
    const inData = (day: string) => (day >= '2022-09-01' && day < '2022-12-23' ? perDay(day) : undefined);
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: reading, lane: 'ai', text: '', receipt: receipt() } as PipelineOutcome),
      runIntent: async (intent) => {
        ran.push(intent);
        const window = intent.time?.window;
        const time = intent.groupBy.find((group) => group.role === 'time');
        const grain = time?.grain ?? 'day';
        // The series read: every day, or the 400 days of its window (the freshness check reads two months by day).
        const series = grain === 'day' && (!window || Date.parse(window.end) - Date.parse(window.start) === 400 * 86_400_000);
        if (!series && options.freshness === 'fails') throw new Error('the AI could not write SQL for this reading');
        const totals = new Map<string, number>();
        for (let at = Date.parse('2020-01-01T00:00:00Z'); at < Date.parse('2026-12-05T00:00:00Z'); at += 86_400_000) {
          const day = new Date(at).toISOString().slice(0, 10);
          const value = series && options.series ? options.series(day, window) : (window && (day < window.start || day >= window.end) ? undefined : inData(day));
          if (value === undefined) continue;
          const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
          totals.set(key, (totals.get(key) ?? 0) + value);
        }
        // One query returns at most 500 rows, as the pipeline caps it. No row at all is an answer with no rows.
        const all = [...totals.entries()].map(([key, value]) => ({ FLIGHT_DATE: key, VALUE: value }));
        const rows = all.slice(0, 500);
        return {
          kind: 'answered', intent, text: '',
          result: {
            columns: ['FLIGHT_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1, ...(all.length > 500 ? { truncated: true } : {}),
            columnsMeta: [{ name: 'FLIGHT_DATE', kind: 'date' as const, ref: time?.ref, grain }, { name: 'VALUE', kind: 'number' as const, ref: intent.measures[0]!.ref }],
          },
          candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => flights,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question: 'Forecast daily cancelled flights for the next 7 days.', request: { kind: 'forecast', grain: 'day', horizon: 7 }, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-05T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    const seriesIntent = outcome.queries.find((query) => query.id === outcome.seriesQueryId)?.intent;
    return { ...outcome, ran, seriesIntent };
  }
  const notHoldsNone = (text: string) => expect(text).not.toMatch(/holds no/);

  it('freshness failed: the series reads every period, leaves out the latest one, and answers; never cut at today\'s date', async () => {
    const outcome = await forecast({ freshness: 'fails' });
    expect(outcome.seriesIntent?.time?.window).toBeUndefined();
    expect(outcome.analysis.refused).toBeUndefined();
    // 22 Dec 2022 is the latest day the data holds: left out as still filling in.
    expect(outcome.analysis.history).toMatchObject({ from: '2022-09-01', to: '2022-12-21' });
    expect(outcome.analysis.text).toMatch(/^CANCELLED in 2022-12-22: about /);
    notHoldsNone(seriesAnswerText(outcome.analysis));
  });

  const inWindow = (day: string, window?: { start: string; end: string }) => !window || (day >= window.start && day < window.end);
  /** The windows of the daily series reads, in order (the freshness check reads by month). */
  const seriesWindows = (ran: AnalyticalIntentV1[]) => ran.filter((intent) => intent.groupBy.some((group) => group.role === 'time' && group.grain === 'day')).map((intent) => intent.time?.window && { start: intent.time.window.start, end: intent.time.window.end });

  it('freshness failed and every day is more than one query returns: the 400 days up to today are read, as before', async () => {
    const outcome = await forecast({ freshness: 'fails', series: (day, window) => (inWindow(day, window) ? perDay(day) : undefined) });
    expect(seriesWindows(outcome.ran)).toEqual([undefined, { start: '2025-10-31', end: '2026-12-05' }]);
    expect(outcome.analysis.history).toMatchObject({ from: '2025-10-31', to: '2026-12-04' });
    expect(outcome.analysis.text).toMatch(/^CANCELLED in 2026-12-05: about /);
  });

  it('freshness failed, the data is too long for one query and ended in 2022: says the days read hold none, never "before" today', async () => {
    const outcome = await forecast({ freshness: 'fails', series: (day, window) => (day < '2022-12-23' && inWindow(day, window) ? perDay(day) : undefined) });
    expect(seriesWindows(outcome.ran)).toEqual([undefined, { start: '2025-10-31', end: '2026-12-05' }]);
    expect(outcome.analysis.refused?.message).toBe('The data holds no CANCELLED from 2025-10-31 to 2026-12-04.');
  });

  it('rows came back, all outside the history read (SQL that ignored the window): says where they are', async () => {
    // The data runs through 22 Dec 2022, but the series query returned only January to March 2021.
    const outcome = await forecast({ freshness: 'reads', series: (day) => (day >= '2021-01-01' && day < '2021-04-01' ? perDay('2022-10-01') : undefined) });
    expect(outcome.analysis.refused?.message).toBe('The CANCELLED the query returned (2021-01-01 to 2021-03-31) is outside the history read here, 2021-11-18 to 2022-12-22.');
    notHoldsNone(seriesAnswerText(outcome.analysis));
  });

  it('no row at all in the history read: says which periods, not "before" a date', async () => {
    const outcome = await forecast({ freshness: 'reads', series: () => undefined });
    expect(outcome.analysis.refused?.message).toBe('The data holds no CANCELLED from 2021-11-18 to 2022-12-22.');
  });

  it('rows came back, every one zero: says so', async () => {
    const outcome = await forecast({ freshness: 'reads', series: (day, window) => (window && day >= window.start && day < window.end && day >= '2022-09-01' ? 0 : undefined) });
    expect(outcome.analysis.refused?.message).toBe('CANCELLED is zero in every day from 2022-09-01 to 2022-12-22.');
    notHoldsNone(seriesAnswerText(outcome.analysis));
  });
});

describe('B24: the table a series question names holds the measure, so it is read in place of the governed metric', () => {
  // Snowflake re-test 2: "Forecast daily cancelled flights in Flights live for the next 7 days." The reading settled on
  // the imported governed metric, defined on the Flight table, though the view the question names has the same column.
  const FLIGHTS = 'ANALYTICS.AA_FLIGHTS.FLIGHTS';
  const relation = (name: string, columns: string[]) => ({ schema: 'AA_FLIGHTS', name, columns: columns.map((column) => ({ name: column, dataType: column.endsWith('DATE') ? 'DATE' : 'NUMBER' })) });
  const warehouse = buildVocabularyIndex({
    relations: [
      relation('FLIGHTS', ['FLIGHT_DATE', 'CANCELLED', 'FLIGHT_NUMBER']),
      relation('FLIGHTS_LIVE', ['FLIGHT_DATE', 'CANCELLED', 'FLIGHT_NUMBER']),
      relation('FLIGHTS_ARCHIVE', ['SNAPSHOT_ON', 'CANCELLED']),
      // ORDERS has the orders metric's column and date, so only the question's words decide (B24, addition 1).
      relation('ORDERS', ['FLIGHT_DATE', 'FLIGHT_NUMBER']),
      // Columns of the same names that hold other values: a star schema's integer date key, and a text flag.
      { schema: 'AA_FLIGHTS', name: 'FLIGHT_FACTS', columns: [{ name: 'FLIGHT_DATE', dataType: 'NUMBER(38,0)' }, { name: 'CANCELLED', dataType: 'NUMBER(38,0)' }] },
      { schema: 'AA_FLIGHTS', name: 'FLIGHTS_RAW', columns: [{ name: 'FLIGHT_DATE', dataType: 'TIMESTAMP_NTZ' }, { name: 'CANCELLED', dataType: 'VARCHAR(1)' }] },
    ],
    metrics: [
      { name: 'cancelled_flights', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum', type: 'simple', expr: 'cancelled', physical: { relation: FLIGHTS, expr: '"AA_FLIGHTS"."FLIGHTS"."CANCELLED"', aggregate: 'sum' } },
      // A count of a constant: SUM of 1 per row.
      { name: 'flight_count', model: 'flight_ops_flights', label: 'Flight count', aggregation: 'sum', type: 'simple', expr: '1', physical: { relation: FLIGHTS, expr: '1', aggregate: 'sum' } },
      // A filter folded into the expression.
      { name: 'weekend_cancellations', model: 'flight_ops_flights', label: 'Weekend cancellations', aggregation: 'sum', type: 'simple', expr: 'cancelled', physical: { relation: FLIGHTS, expr: `CASE WHEN DAYOFWEEK("AA_FLIGHTS"."FLIGHTS"."FLIGHT_DATE") IN (0, 6) THEN "AA_FLIGHTS"."FLIGHTS"."CANCELLED" END`, aggregate: 'sum' } },
      // A count of one column: read from the named table as its rows (B10).
      { name: 'flights_flown', model: 'flight_ops_flights', label: 'Flights flown', aggregation: 'count', type: 'simple', expr: 'flight_number', physical: { relation: FLIGHTS, column: 'FLIGHT_NUMBER', aggregate: 'count' } },
      // A metric named as a table: orders, counted on the Flight table's numbers.
      { name: 'orders', model: 'flight_ops_flights', label: 'Orders', aggregation: 'count', type: 'simple', expr: 'order_id', physical: { relation: FLIGHTS, expr: '"AA_FLIGHTS"."FLIGHTS"."FLIGHT_NUMBER"', aggregate: 'count' } },
      // Snowflake re-test 3: a semantic view's metric over a fact (`SUM(flights.cancelled_flag)`, the fact being
      // `CANCELLED`). The import writes the fact's expression in brackets, and the binding has no aggregate call.
      { name: 'sv_cancelled_flights', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum', type: 'simple', expr: '(CANCELLED)', physical: { relation: FLIGHTS, expr: `(${FLIGHTS}.CANCELLED)`, aggregate: 'sum' } },
      // Facts that are not one plain column: a CASE, an expression, and two columns.
      { name: 'sv_cancelled_case', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum', type: 'simple', expr: '(CASE WHEN CANCELLED = 1 THEN 1 ELSE 0 END)', physical: { relation: FLIGHTS, expr: `(CASE WHEN ${FLIGHTS}.CANCELLED = 1 THEN 1 ELSE 0 END)`, aggregate: 'sum' } },
      { name: 'sv_cancelled_coalesced', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum', type: 'simple', expr: '(COALESCE(CANCELLED, 0))', physical: { relation: FLIGHTS, expr: `(COALESCE(${FLIGHTS}.CANCELLED, 0))`, aggregate: 'sum' } },
      { name: 'sv_two_columns', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum', type: 'simple', expr: '(CANCELLED) + (FLIGHT_NUMBER)', physical: { relation: FLIGHTS, expr: `(${FLIGHTS}.CANCELLED) + (${FLIGHTS}.FLIGHT_NUMBER)`, aggregate: 'sum' } },
    ],
    dimensions: [{ name: 'flight_date', model: 'flight_ops_flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'], physical: { relation: FLIGHTS, column: 'FLIGHT_DATE' } }],
  });
  const DATE = 'dimension:flight_ops_flights.flight_date';
  const METRIC = (name: string) => `metric:flight_ops_flights.${name}`;
  const column = (table: string, name: string) => {
    const found = warehouse.entries.find((entry) => entry.kind === 'column' && entry.name === name && new RegExp(`\\.${table}$`).test(entry.physical?.relation ?? entry.model ?? ''));
    if (!found) throw new Error(`no ${name} on ${table}`);
    return found.ref;
  };
  const reading = (metric: string) => ({
    version: 1, kind: 'analytics', reading: 'Daily figure.', measures: [{ ref: METRIC(metric) }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }],
    display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day' },
  } as AnalyticalIntentV1);
  const NOTE = 'This reads CANCELLED in FLIGHTS LIVE, the table the question names. The governed metric Cancelled flights is defined on FLIGHTS.';

  /** The days with rows, as [first, after last]: by default 1 September to 22 December 2022, on every table. */
  async function ask(question: string, metric: string | AnalyticalIntentV1, request: SeriesRequestV1 = { kind: 'forecast', grain: 'day', horizon: 7 }, spans: Array<[string, string]> = [['2022-09-01', '2022-12-23']]) {
    const ran: AnalyticalIntentV1[] = [];
    const runtime: InvestigationRuntime = {
      // A metric's name is a reading on that governed metric; a whole reading is used as it is (B41: one on a column).
      read: async () => (typeof metric === 'string'
        ? { kind: 'reading', intent: reading(metric), lane: 'governed', text: '', receipt: receipt() }
        : { kind: 'reading', intent: metric, lane: 'ai', text: '', receipt: receipt() }) as PipelineOutcome,
      runIntent: async (intent) => {
        ran.push(intent);
        const window = intent.time?.window;
        const time = intent.groupBy.find((group) => group.role === 'time');
        const grain = time?.grain ?? 'day';
        const totals = new Map<string, number>();
        for (const [first, after] of spans) {
          for (let at = Date.parse(`${first}T00:00:00Z`); at < Date.parse(`${after}T00:00:00Z`); at += 86_400_000) {
            const day = new Date(at).toISOString().slice(0, 10);
            if (window && (day < window.start || day >= window.end)) continue;
            const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
            totals.set(key, (totals.get(key) ?? 0) + 300 + [40, -30, 20, 10, 50, -60, 30][new Date(at).getUTCDay()]! + Math.round(12 * Math.sin((at / 86_400_000) * 2.3)));
          }
        }
        const rows = [...totals.entries()].map(([key, value]) => ({ FLIGHT_DATE: key, VALUE: value }));
        const governed = intent.measures[0]!.ref.startsWith('metric:');
        return {
          kind: 'answered', intent, text: '',
          result: {
            columns: ['FLIGHT_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1,
            columnsMeta: [{ name: 'FLIGHT_DATE', kind: 'date' as const, ref: time?.ref, grain }, { name: 'VALUE', kind: 'number' as const, ref: intent.measures[0]!.ref }],
          },
          candidate: (governed ? { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } : { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] }) as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => warehouse,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question, request, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-06T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    return { ...outcome, ran };
  }

  it('"cancelled flights in Flights live": every query reads the view\'s column by the view\'s date; AI-generated, named after the column, with both facts', async () => {
    const outcome = await ask('Forecast daily cancelled flights in Flights live for the next 7 days.', 'cancelled_flights');
    expect(outcome.ran.length).toBeGreaterThan(0);
    for (const intent of outcome.ran) {
      expect(intent.measures.map(({ ref, aggregation }) => ({ ref, aggregation }))).toEqual([{ ref: column('FLIGHTS_LIVE', 'CANCELLED'), aggregation: 'sum' }]);
      expect([...intent.groupBy.map((group) => group.ref), intent.time?.ref]).toEqual([...intent.groupBy.map(() => column('FLIGHTS_LIVE', 'FLIGHT_DATE')), column('FLIGHTS_LIVE', 'FLIGHT_DATE')]);
    }
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.trust).toBe('ai_generated');
    expect(outcome.analysis.metric).toEqual({ ref: column('FLIGHTS_LIVE', 'CANCELLED'), label: 'CANCELLED' });
    expect(outcome.analysis.text).toMatch(/^CANCELLED in 2022-12-23: about /);
    expect(outcome.analysis.tableNote).toBe(NOTE);
    expect(seriesAnswerText(outcome.analysis).split('\n\n').slice(0, 2)).toEqual([outcome.analysis.text, NOTE]);
    // The governed metric appears only in the sentence: what is kept (ledger, track record, recipe) is keyed by the column.
    expect(outcome.frame).toMatchObject({ metric: { ref: column('FLIGHTS_LIVE', 'CANCELLED'), label: 'CANCELLED' }, timeRef: column('FLIGHTS_LIVE', 'FLIGHT_DATE'), lane: 'ai' });
    expect(outcome.measuredReading?.measures).toEqual([{ ref: column('FLIGHTS_LIVE', 'CANCELLED'), aggregation: 'sum' }]);
    expect(outcome.measuredReading?.groupBy.map((group) => group.ref)).toEqual([column('FLIGHTS_LIVE', 'FLIGHT_DATE')]);
    expect(outcome.measuredReading?.time?.ref).toBe(column('FLIGHTS_LIVE', 'FLIGHT_DATE'));
    // The reading's words are the column's too (the reader's sentence names the governed metric).
    expect(outcome.measuredReading?.reading).toBe('CANCELLED in FLIGHTS LIVE by day.');
    expect(outcome.frame.reading).toBe('CANCELLED in FLIGHTS LIVE by day.');
    expect(JSON.stringify(outcome.analysis.metric) + JSON.stringify(outcome.frame) + JSON.stringify(outcome.measuredReading)).not.toContain('cancelled_flights');
  });

  it('re-test 3: a semantic view\'s metric over a fact that is one column is matched by that column, for each series question', async () => {
    // The fact CANCELLED_FLAG is the column CANCELLED: the view has CANCELLED, so the view is read, as for a metric
    // defined straight on the column (main kept the Flight table, with B20's sentence).
    const outcome = await ask('Forecast daily cancelled flights in Flights live for the next 7 days.', 'sv_cancelled_flights');
    expect(outcome.ran.length).toBeGreaterThan(0);
    for (const intent of outcome.ran) {
      expect(intent.measures.map(({ ref, aggregation }) => ({ ref, aggregation }))).toEqual([{ ref: column('FLIGHTS_LIVE', 'CANCELLED'), aggregation: 'sum' }]);
      expect(intent.time?.ref).toBe(column('FLIGHTS_LIVE', 'FLIGHT_DATE'));
    }
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.trust).toBe('ai_generated');
    expect(outcome.analysis.text).toMatch(/^CANCELLED in 2022-12-23: about /);
    expect(outcome.analysis.tableNote).toBe(NOTE);
    expect(seriesAnswerText(outcome.analysis).split('\n\n').slice(0, 2)).toEqual([outcome.analysis.text, NOTE]);
    for (const request of [{ kind: 'unusual' }, { kind: 'since_when' }] as SeriesRequestV1[]) {
      const other = await ask('Were cancelled flights in Flights live unusual lately?', 'sv_cancelled_flights', request);
      expect(other.ran.every((intent) => intent.measures[0]!.ref === column('FLIGHTS_LIVE', 'CANCELLED'))).toBe(true);
      expect(other.analysis.trust).toBe('ai_generated');
      expect(other.analysis.tableNote).toBe(NOTE);
    }
  });

  it('a fact that is not one plain column (a CASE, an expression, two columns) keeps the governed metric and B20\'s sentence', async () => {
    for (const metric of ['sv_cancelled_case', 'sv_cancelled_coalesced', 'sv_two_columns']) {
      const outcome = await ask('Forecast daily cancelled flights in Flights live for the next 7 days.', metric);
      for (const intent of outcome.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC(metric)]);
      expect(outcome.analysis.trust).toBe('governed');
      expect(outcome.analysis.tableNote).toBe('Cancelled flights is defined on FLIGHTS, not on FLIGHTS LIVE, which the question names, so this reads FLIGHTS.');
    }
  });

  it('"Is this unusual?" and "since when" read the named table too', async () => {
    for (const request of [{ kind: 'unusual' }, { kind: 'since_when' }] as SeriesRequestV1[]) {
      const outcome = await ask('Were cancelled flights in Flights live unusual lately?', 'cancelled_flights', request);
      expect(outcome.ran.every((intent) => intent.measures[0]!.ref === column('FLIGHTS_LIVE', 'CANCELLED'))).toBe(true);
      expect(outcome.analysis.trust).toBe('ai_generated');
      expect(outcome.analysis.tableNote).toBe(NOTE);
    }
  });

  it('a count of one column is read as the named table\'s rows, as when the reading names the column (B10)', async () => {
    const outcome = await ask('How many flights flown each day over the next 7 days in Flights live?', 'flights_flown');
    for (const intent of outcome.ran) expect(intent.measures.map(({ ref, aggregation }) => ({ ref, aggregation }))).toEqual([{ ref: column('FLIGHTS_LIVE', 'FLIGHT_DATE'), aggregation: 'count' }]);
    expect(outcome.analysis.trust).toBe('ai_generated');
    expect(outcome.analysis.metric.label).toBe('Number of rows in FLIGHTS LIVE');
    expect(outcome.analysis.tableNote).toBe('This reads the rows of FLIGHTS LIVE, the table the question names. The governed metric Flights flown is defined on FLIGHTS.');
    expect(outcome.measuredReading?.measures).toEqual([{ ref: column('FLIGHTS_LIVE', 'FLIGHT_NUMBER'), aggregation: 'count', alias: 'Number of rows in FLIGHTS LIVE' }]);
    expect(outcome.measuredReading?.reading).toBe('Number of rows in FLIGHTS LIVE by day.');
  });

  /** A reading that settles on a column of the view itself, by the view's date: what a new chat's reading did (B41). */
  const onTheViewColumn = (name: string, aggregation: 'sum' | 'avg' | 'count', table = 'FLIGHTS_LIVE'): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: `${name} in ${table} by day.`, measures: [{ ref: column(table, name), aggregation }],
    groupBy: [{ ref: column(table, 'FLIGHT_DATE'), role: 'time', grain: 'day' }], display: [], filters: [], expectedShape: 'trend',
    unresolved: [], provenance: {}, time: { ref: column(table, 'FLIGHT_DATE'), grain: 'day' },
  } as AnalyticalIntentV1);

  it('B41: a reading that settles on the view\'s column itself (a new chat) says the same two facts as one that settled on the metric', async () => {
    // Snowflake re-test 4: in a new chat the reading chose FLIGHTS_LIVE.CANCELLED straight away, so B24's swap never ran,
    // and the answer did not say that the governed metric Cancelled flights is defined on FLIGHTS.
    const outcome = await ask('Forecast daily cancelled flights in Flights live for the next 7 days.', onTheViewColumn('CANCELLED', 'sum'));
    expect(outcome.ran.length).toBeGreaterThan(0);
    for (const intent of outcome.ran) expect(intent.measures.map(({ ref, aggregation }) => ({ ref, aggregation }))).toEqual([{ ref: column('FLIGHTS_LIVE', 'CANCELLED'), aggregation: 'sum' }]);
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.trust).toBe('ai_generated');
    expect(outcome.analysis.text).toMatch(/^CANCELLED in 2022-12-23: about /);
    expect(outcome.analysis.tableNote).toBe(NOTE);
    expect(seriesAnswerText(outcome.analysis).split('\n\n').slice(0, 2)).toEqual([outcome.analysis.text, NOTE]);
    // Only words: what is kept stays keyed by the column.
    expect(outcome.frame).toMatchObject({ metric: { ref: column('FLIGHTS_LIVE', 'CANCELLED') }, lane: 'ai' });
    expect(JSON.stringify(outcome.analysis.metric) + JSON.stringify(outcome.frame) + JSON.stringify(outcome.measuredReading)).not.toContain('cancelled_flights');
    // The same answer as when the reading settled on the metric (the second question of a chat).
    const onTheMetric = await ask('Forecast daily cancelled flights in Flights live for the next 7 days.', 'cancelled_flights');
    expect(seriesAnswerText(outcome.analysis)).toBe(seriesAnswerText(onTheMetric.analysis));
  });

  it('B41: "Is this unusual?" and "since when" on the view\'s column say it too', async () => {
    for (const request of [{ kind: 'unusual' }, { kind: 'since_when' }] as SeriesRequestV1[]) {
      const outcome = await ask('Were cancelled flights in Flights live unusual lately?', onTheViewColumn('CANCELLED', 'sum'), request);
      expect(outcome.analysis.trust).toBe('ai_generated');
      expect(outcome.analysis.tableNote).toBe(NOTE);
    }
  });

  it('B41: a count of the view\'s column is the view\'s rows; only the metric the question names by its words is named', async () => {
    // Orders is a count of FLIGHT_NUMBER on FLIGHTS too, but the question does not say it.
    const outcome = await ask('How many flights flown each day over the next 7 days in Flights live?', onTheViewColumn('FLIGHT_NUMBER', 'count'));
    expect(outcome.analysis.trust).toBe('ai_generated');
    expect(outcome.analysis.tableNote).toBe('This reads the rows of FLIGHTS LIVE, the table the question names. The governed metric Flights flown is defined on FLIGHTS.');
  });

  it('B41 pins: no sentence when the question does not say a governed metric\'s words, names no table, or asks another aggregate', async () => {
    const cases: Array<[string, AnalyticalIntentV1]> = [
      // "cancelled" alone is the column's name, not the metric's ("Cancelled flights").
      ['Forecast the daily CANCELLED column of Flights live for the next 7 days.', onTheViewColumn('CANCELLED', 'sum')],
      // The metric of these words is a CASE, not one plain column.
      ['Forecast daily weekend cancellations in Flights live for the next 7 days.', onTheViewColumn('CANCELLED', 'sum')],
      // No table named: the view was the reading's choice, as before.
      ['Forecast daily cancelled flights for the next 7 days.', onTheViewColumn('CANCELLED', 'sum')],
      // An average is not the metric's sum.
      ['Forecast the daily average of cancelled flights in Flights live for the next 7 days.', onTheViewColumn('CANCELLED', 'avg')],
      // The metric's own table, named.
      ['Forecast daily cancelled flights in Flights for the next 7 days.', onTheViewColumn('CANCELLED', 'sum', 'FLIGHTS')],
    ];
    for (const [question, intent] of cases) {
      const outcome = await ask(question, intent);
      expect(outcome.ran.every((ran) => ran.measures[0]!.ref === intent.measures[0]!.ref)).toBe(true);
      expect({ question, note: outcome.analysis.tableNote }).toEqual({ question, note: undefined });
    }
  });

  it('a count of a constant keeps the governed metric and B20\'s sentence', async () => {
    const outcome = await ask('How many flights will there be each day over the next 7 days in Flights live?', 'flight_count');
    for (const intent of outcome.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('flight_count')]);
    expect(outcome.analysis.trust).toBe('governed');
    expect(outcome.analysis.tableNote).toBe('Flight count is defined on FLIGHTS, not on FLIGHTS LIVE, which the question names, so this reads FLIGHTS.');
  });

  it('a question whose only table word is the metric\'s own name has not named a table: the governed metric is read', async () => {
    const outcome = await ask('Forecast orders next week.', 'orders');
    for (const intent of outcome.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('orders')]);
    expect(outcome.analysis.trust).toBe('governed');
    expect(outcome.analysis.tableNote).toBeUndefined();
    expect(tablesNamedByQuestion('Forecast orders next week.', warehouse).map((entry) => entry.name)).toEqual(['ORDERS']);
    expect(tablesNamedByQuestion('Forecast orders next week.', warehouse, ['orders', 'Orders'])).toEqual([]);
  });

  it('a filtered metric, and a named table without the metric\'s date column, keep the governed metric', async () => {
    const filtered = await ask('Forecast daily weekend cancellations in Flights live for the next 7 days.', 'weekend_cancellations');
    for (const intent of filtered.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('weekend_cancellations')]);
    expect(filtered.analysis.trust).toBe('governed');
    expect(filtered.analysis.tableNote).toMatch(/^Weekend cancellations is defined on FLIGHTS, not on FLIGHTS LIVE/);
    const noDate = await ask('Forecast daily cancelled flights in Flights archive for the next 7 days.', 'cancelled_flights');
    for (const intent of noDate.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('cancelled_flights')]);
    expect(noDate.analysis.trust).toBe('governed');
    expect(noDate.analysis.tableNote).toMatch(/^Cancelled flights is defined on FLIGHTS, not on FLIGHTS ARCHIVE/);
  });

  it('a named table whose column of the date\'s name is not a date keeps the governed metric, with B20\'s sentence', async () => {
    // FLIGHT_FACTS.FLIGHT_DATE is an integer key (20221223): grouping a series by it would not be by day.
    const keyed = await ask('Forecast daily cancelled flights in Flight facts for the next 7 days.', 'cancelled_flights');
    for (const intent of keyed.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('cancelled_flights')]);
    expect(keyed.analysis.trust).toBe('governed');
    expect(keyed.analysis.tableNote).toBe('Cancelled flights is defined on FLIGHTS, not on FLIGHT FACTS, which the question names, so this reads FLIGHTS.');
  });

  it('a named table whose column is text keeps a governed sum; a timestamp date fits', async () => {
    // FLIGHTS_RAW.CANCELLED is a text flag ('Y' or 'N'): it cannot be summed. Its date, a timestamp, would fit.
    const text = await ask('Forecast daily cancelled flights in Flights raw for the next 7 days.', 'cancelled_flights');
    for (const intent of text.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('cancelled_flights')]);
    expect(text.analysis.trust).toBe('governed');
    expect(text.analysis.tableNote).toBe('Cancelled flights is defined on FLIGHTS, not on FLIGHTS RAW, which the question names, so this reads FLIGHTS.');
  });

  it('B24 and the long-gap rule together: the named table, with 304 days with no row, is read from 2022-11-01, and each fact is said once', async () => {
    // The view the question names holds December 2021, then November and December 2022, as the Flight table does.
    const outcome = await ask('Forecast daily cancelled flights in Flights live for the next 7 days.', 'cancelled_flights', undefined, [['2021-12-01', '2022-01-01'], ['2022-11-01', '2022-12-23']]);
    for (const intent of outcome.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([column('FLIGHTS_LIVE', 'CANCELLED')]);
    expect(outcome.analysis.refused).toBeUndefined();
    expect(outcome.analysis.trust).toBe('ai_generated');
    const HISTORY_START = 'The history starts on 2022-11-01: the 304 days before it have no rows.';
    expect(outcome.analysis.text).toBe(`CANCELLED in 2022-12-23: about 240 (most likely between 230 and 250, an 80% range); 2022-12-24: about 330 (most likely between 320 and 350, an 80% range); 2022-12-25: about 340 (most likely between 330 and 350, an 80% range); 2022-12-26: about 270 (most likely between 260 and 290, an 80% range); 2022-12-27: about 320 (most likely between 300 and 330, an 80% range); 2022-12-28: about 310 (most likely between 300 and 330, an 80% range); 2022-12-29: about 350 (most likely between 340 and 360, an 80% range). In 149 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 3% on average, against 4.8% for the same period last season. ${HISTORY_START}`);
    expect(outcome.analysis.tableNote).toBe(NOTE);
    expect(outcome.analysis.history).toMatchObject({ from: '2022-11-01', to: '2022-12-22', points: 52 });
    expect(outcome.analysis.checks[0]!.text).toBe('52 days from 2022-11-01 to 2022-12-22, none missing; the history starts on 2022-11-01: the 304 days before it have no rows, and the 31 days before those are not read');
    // Neither fact is dropped, and neither is said twice.
    const said = seriesAnswerText(outcome.analysis);
    expect(said.split('\n\n').slice(0, 2)).toEqual([outcome.analysis.text, NOTE]);
    expect([said.split(HISTORY_START).length - 1, said.split(NOTE).length - 1]).toEqual([1, 1]);
  });

  it('pin: a question that names no table, or the metric\'s own table, reads the governed metric as before', async () => {
    for (const question of ['Forecast daily cancelled flights for the next 7 days.', 'Forecast daily cancelled flights in the Flights table for the next 7 days.']) {
      const outcome = await ask(question, 'cancelled_flights');
      for (const intent of outcome.ran) expect(intent.measures.map((measure) => measure.ref)).toEqual([METRIC('cancelled_flights')]);
      expect(outcome.analysis.trust).toBe('governed');
      expect(outcome.analysis.tableNote).toBeUndefined();
      expect(outcome.measuredReading).toBeUndefined();
    }
  });
});

describe('the long-gap rule in Ask: the series is read from after its last full season with no row, and the answer says so', () => {
  // Snowflake re-test 2: the Flight table holds December 2021 and November to December 2022 only. "Were cancellations
  // on December 27, 2022 unusual?" was refused for the ten months with no row (B20). Every program now reads the days
  // after the last such run, and says so.
  const flights = buildVocabularyIndex({
    relations: [{ schema: 'AA_FLIGHTS', name: 'FLIGHTS', columns: [{ name: 'FLIGHT_DATE', dataType: 'DATE' }, { name: 'CANCELLED', dataType: 'NUMBER' }] }],
    metrics: [{ name: 'cancelled_flights', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum', type: 'simple', expr: 'cancelled', physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', column: 'CANCELLED', aggregate: 'sum' } }],
    dimensions: [{ name: 'flight_date', model: 'flight_ops_flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'], physical: { relation: 'ANALYTICS.AA_FLIGHTS.FLIGHTS', column: 'FLIGHT_DATE' } }],
  });
  const METRIC = 'metric:flight_ops_flights.cancelled_flights';
  const DATE = 'dimension:flight_ops_flights.flight_date';
  // Cancelled flights per day, 1 November to 31 December 2022 (27 December is 3,147), as in the series engine's tests.
  const LATE_2022 = [
    37, 49, 54, 768, 644, 99, 67, 90, 828, 1225, 445, 42, 27, 29, 35, 43, 113, 169, 165, 68, 32, 31, 28, 16, 29, 28, 112, 42, 444, 430,
    235, 106, 111, 82, 58, 102, 53, 66, 41, 83, 197, 140, 423, 126, 176, 279, 98, 118, 179, 330, 540, 2492, 5281, 3232, 3171, 4014, 3147, 2873, 2508, 130, 191,
  ];
  const dayAfter = (start: string, days: number) => new Date(Date.parse(`${start}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const TABLE = new Map<string, number>([
    ...Array.from({ length: 31 }, (_, index) => [dayAfter('2021-12-01', index), 60 + (index % 7) * 9] as [string, number]),
    ...LATE_2022.map((value, index) => [dayAfter('2022-11-01', index), value] as [string, number]),
  ]);
  /** The question as the reading carries it: one day stated, or none (a forecast). */
  async function ask(question: string, request: SeriesRequestV1, stated?: { start: string; end: string }, rows: Map<string, number> = TABLE, steps: string[] = []) {
    const reading = {
      version: 1, kind: 'analytics', reading: 'Daily cancelled flights.', measures: [{ ref: METRIC }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }],
      display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day', ...(stated ? { window: stated } : {}) },
    } as AnalyticalIntentV1;
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: reading, lane: 'governed', text: '', receipt: receipt() } as PipelineOutcome),
      runIntent: async (intent, options) => {
        const window = intent.time?.window;
        const time = intent.groupBy.find((group) => group.role === 'time');
        const grain = time?.grain ?? 'day';
        const totals = new Map<string, number>();
        for (const [day, value] of rows) {
          if (window && (day < window.start || day >= window.end)) continue;
          const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
          totals.set(key, (totals.get(key) ?? 0) + value);
        }
        // As the Ask pipeline does unless told not to: every day of a windowed daily reading is a row, 0 when it had none.
        if (options.fillGaps !== false && window && grain === 'day' && totals.size > 0) {
          for (let day = window.start; day < window.end; day = dayAfter(day, 1)) totals.set(day, totals.get(day) ?? 0);
        }
        const all = [...totals.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => ({ FLIGHT_DATE: key, VALUE: value }));
        return {
          kind: 'answered', intent, text: '',
          result: {
            columns: ['FLIGHT_DATE', 'VALUE'], rows: all, rowCount: all.length, executionTimeMs: 1,
            columnsMeta: [{ name: 'FLIGHT_DATE', kind: 'date' as const, ref: time?.ref, grain }, { name: 'VALUE', kind: 'number' as const, ref: intent.measures[0]!.ref }],
          },
          candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => flights,
      remainingMs: () => 180_000,
      onStep: (step) => { steps.push(step.title); },
    };
    const outcome = await runSeriesInvestigation({ question, request, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-06T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    return outcome.analysis;
  }
  const DEC_27 = { start: '2022-12-27', end: '2022-12-28' };
  const SENTENCE = 'The history starts on 2022-11-01: the 304 days before it have no rows.';
  const LATE_ONLY = new Map([...TABLE].filter(([day]) => day >= '2022-11-01'));

  it('"Were cancellations on December 27, 2022 unusual?" is answered from November and December 2022, and says where its history starts', async () => {
    const steps: string[] = [];
    const analysis = await ask('In the Flight table, were cancellations on December 27, 2022 unusual?', { kind: 'unusual' }, DEC_27, TABLE, steps);
    expect(analysis.refused).toBeUndefined();
    expect(seriesAnswerText(analysis)).toBe(`Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days (0 to 2,000, a 99% range). A range built this way held for 35 of the 42 earlier days checked. The level of Cancelled flights wanders from one day to the next, so this could not check for one clear change in level. ${SENTENCE}`);
    // The history shown is the stretch read: 61 days, not 396.
    expect(analysis.history).toMatchObject({ from: '2022-11-01', to: '2022-12-31', points: 61 });
    expect(steps).toContain('Measured 61 days of Cancelled flights');
    expect(analysis.series?.map((point) => point.period)).toEqual(Array.from({ length: 36 }, (_, index) => dayAfter('2022-11-26', index)));
    expect(analysis.checks[0]!.text).toBe('61 days from 2022-11-01 to 2022-12-31, none missing; the history starts on 2022-11-01: the 304 days before it have no rows, and the 31 days before those are not read');
    // Apart from the sentence and the first check, the answer from those two months alone.
    const alone = await ask('In the Flight table, were cancellations on December 27, 2022 unusual?', { kind: 'unusual' }, DEC_27, LATE_ONLY);
    expect(seriesAnswerText(analysis)).toBe(`${seriesAnswerText(alone)} ${SENTENCE}`);
    expect([analysis.history, analysis.series, analysis.checks.slice(1)]).toEqual([alone.history, alone.series, alone.checks.slice(1)]);
  });

  it('a forecast over the Flight table reads the same stretch: refused only for what is in it, and says where it starts', async () => {
    const analysis = await ask('Forecast daily cancelled flights in the Flight table for the next 7 days.', { kind: 'forecast', grain: 'day', horizon: 7 });
    const alone = await ask('Forecast daily cancelled flights in the Flight table for the next 7 days.', { kind: 'forecast', grain: 'day', horizon: 7 }, undefined, LATE_ONLY);
    expect(analysis.refused?.reason).toBe(alone.refused?.reason);
    expect(analysis.refused?.message).toBe(`${alone.refused?.message} ${SENTENCE}`);
    expect(seriesAnswerText(analysis)).not.toMatch(/inside the series have no value|are zero/);
    expect(analysis.history).toEqual(alone.history);
  });

  it('a day, or a month, before the history read: said plainly, with where the history starts', async () => {
    const day = await ask('In the Flight table, were cancellations on December 15, 2021 unusual?', { kind: 'unusual' }, { start: '2021-12-15', end: '2021-12-16' });
    expect(day.refused?.message).toBe(`2021-12-15 is before the history read here. ${SENTENCE}`);
    expect(seriesAnswerText(day)).not.toMatch(/has no target period/);
    const month = await ask('In the Flight table, was anything unusual in December 2021?', { kind: 'unusual' }, { start: '2021-12-01', end: '2022-01-01' });
    expect(month.refused?.message).toBe(`The days from 2021-12-01 to 2021-12-31 are before the history read here. ${SENTENCE}`);
  });

  it('a week with no row inside the 56 days before the day asked about counts as seven zero days, as before #482', async () => {
    // On daily data a long gap is four full weeks: a week with no row is read as zeros.
    const holed = new Map([...TABLE].filter(([day]) => !(day >= '2022-12-05' && day < '2022-12-12')));
    const analysis = await ask('In the Flight table, were cancellations on December 27, 2022 unusual?', { kind: 'unusual' }, DEC_27, holed);
    expect(seriesAnswerText(analysis)).toBe(`Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days (0 to 2,000, a 99% range). A range built this way held for 35 of the 42 earlier days checked. The level of Cancelled flights wanders from one day to the next, so this could not check for one clear change in level. ${SENTENCE}`);
    expect(analysis.history).toMatchObject({ from: '2022-11-01', to: '2022-12-31', points: 61 });
    expect(analysis.checks[0]!.text).toBe('61 days from 2022-11-01 to 2022-12-31; 7 with no rows counted as zero; the history starts on 2022-11-01: the 304 days before it have no rows, and the 31 days before those are not read');
  });

  it('four weeks with no row before the day asked about: the history starts after them, and the floors judge the rest', async () => {
    const holed = new Map([...TABLE].filter(([day]) => !(day >= '2022-11-14' && day < '2022-12-12')));
    const analysis = await ask('In the Flight table, were cancellations on December 27, 2022 unusual?', { kind: 'unusual' }, DEC_27, holed);
    // 15 days before the day asked about clear the floors (12 points, 2 full seasons), so it is answered, with the
    // range and the one earlier day those 15 days can test said plainly.
    expect(seriesAnswerText(analysis)).toBe('Cancelled flights in 2022-12-27 was 3,147, inside the range expected from the last 15 days (0 to 10,000, a 99% range). A range built this way held for 1 of the 1 earlier day checked. The history starts on 2022-12-12: the 28 days before it have no rows.');
    expect(analysis.history).toMatchObject({ from: '2022-12-12', to: '2022-12-31', points: 20 });
    expect(analysis.checks[0]!.text).toBe('20 days from 2022-12-12 to 2022-12-31, none missing; the history starts on 2022-12-12: the 28 days before it have no rows, and the 348 days before those are not read');
  });
});

describe('B28: a daily history longer than one query returns is read from its last 400 days, bounded on both sides', () => {
  // A public ERP sample: orders every day from 2022-05-30 to 2025-06-29. "Since when have online orders per day been
  // higher?" was read "Orders by day up to 2025-06-29.": the AI-written statement bounded only the end, more days came
  // back than one query returns, and the history was refused. The 400-day window was in the reading's intent, not in
  // its words, and the statement is drafted from the words.
  const sales = buildVocabularyIndex({
    metrics: [{ name: 'orders', model: 'sales_lines', label: 'Orders', aggregation: 'count_distinct' }],
    dimensions: [{ name: 'order_date', model: 'sales_lines', dataType: 'date', isTime: true, timeGrains: ['day', 'month'] }],
  });
  const ORDERS = 'metric:sales_lines.orders';
  const DATE = 'dimension:sales_lines.order_date';
  /** Orders a day: 9 to 28 until 28 June 2024, about 46 from 29 June 2024. */
  const ordersOn = (day: string) => {
    const at = Date.parse(`${day}T00:00:00Z`);
    const weekly = [3, -4, 1, 5, -2, 0, -3][new Date(at).getUTCDay()]!;
    return (day >= '2024-06-29' ? 45 : 18) + weekly + Math.round(4 * Math.sin((at / 86_400_000) * 2.3));
  };
  /**
   * The days an AI-written statement reads, bounded as its reading's words say (the drafter followed them in the
   * sample): "from A to B" on both sides, "up to B" on the end only, "over all periods" on neither.
   */
  const boundsOf = (words: string): { from?: string; through?: string } => {
    const both = / from (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\.$/.exec(words);
    if (both) return { from: both[1], through: both[2] };
    const end = / up to (\d{4}-\d{2}-\d{2})\.$/.exec(words);
    return end ? { through: end[1] } : {};
  };
  const readingFor = (request: SeriesRequestV1) => ({
    version: 1, kind: 'analytics', reading: 'Orders per day.', measures: [{ ref: ORDERS }], groupBy: request.kind === 'unusual' ? [] : [{ ref: DATE, role: 'time', grain: 'day' }],
    display: [], filters: [], expectedShape: request.kind === 'unusual' ? 'scalar' : 'trend', unresolved: [], provenance: {},
    time: request.kind === 'unusual' ? { ref: DATE, window: { start: '2025-05-30', end: '2025-05-31', expression: 'on 30 May 2025' } } : { ref: DATE, grain: 'day' },
  } as AnalyticalIntentV1);

  async function ask(request: SeriesRequestV1) {
    const ran: AnalyticalIntentV1[] = [];
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: readingFor(request), lane: 'ai', text: '', receipt: receipt() } as PipelineOutcome),
      runIntent: async (intent) => {
        ran.push(intent);
        const grain = intent.groupBy.find((group) => group.role === 'time')?.grain ?? 'day';
        const { from, through } = boundsOf(intent.reading);
        const totals = new Map<string, number>();
        for (let at = Date.parse('2022-05-30T00:00:00Z'); at < Date.parse('2025-06-30T00:00:00Z'); at += 86_400_000) {
          const day = new Date(at).toISOString().slice(0, 10);
          if ((from && day < from) || (through && day > through)) continue;
          const key = grain === 'day' ? day : `${day.slice(0, 7)}-01`;
          totals.set(key, (totals.get(key) ?? 0) + ordersOn(day));
        }
        // Oldest first, and one query returns at most 500 rows, as the pipeline caps it.
        const all = [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ ORDER_DATE: key, VALUE: value }));
        const rows = all.slice(0, 500);
        return {
          kind: 'answered', intent, text: '',
          result: {
            columns: ['ORDER_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1, ...(all.length > 500 ? { truncated: true } : {}),
            columnsMeta: [{ name: 'ORDER_DATE', kind: 'date' as const, ref: DATE, grain }, { name: 'VALUE', kind: 'number' as const, ref: ORDERS }],
          },
          candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
          receipt: receipt(),
        } as PipelineOutcome;
      },
      vocabulary: () => sales,
      remainingMs: () => 180_000,
      onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question: 'Online orders per day.', request, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-08T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(outcome.kind);
    const seriesIntent = outcome.queries.find((query) => query.id === outcome.seriesQueryId)?.intent;
    return { ...outcome, ran, seriesIntent };
  }

  it('the history read names both ends of its 400 days, and since when, unusual and forecast answer from them', async () => {
    const answers: Record<string, string> = {
      since_when: 'The level of Orders shifted up around 2024-07-05, by about 23: 5.4 times the typical noise of about 4.',
      unusual: 'Orders in 2025-05-30 was 49, inside the range expected from the last 56 days (30 to 60, a 99% range). A range built this way held for 52 of the 52 earlier days checked.',
      forecast: 'Orders in 2025-06-30: about 41 (most likely between 37 and 46, an 80% range); 2025-07-01: about 46 (most likely between 42 and 50, an 80% range); 2025-07-02: about 50 (most likely between 46 and 54, an 80% range); 2025-07-03: about 43 (most likely between 39 and 48, an 80% range); 2025-07-04: about 45 (most likely between 41 and 49, an 80% range); 2025-07-05: about 42 (most likely between 38 and 46, an 80% range); 2025-07-06: about 48 (most likely between 44 and 53, an 80% range). In 164 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 6% on average, against 11.2% for the same period last season.',
    };
    for (const request of [{ kind: 'since_when' }, { kind: 'unusual' }, { kind: 'forecast', grain: 'day', horizon: 7 }] as SeriesRequestV1[]) {
      const outcome = await ask(request);
      // Main read "Orders by day up to 2025-06-29.": the 500 oldest of 1,127 days, refused as not read in full.
      expect(outcome.seriesIntent?.reading).toBe('Orders by day from 2024-05-26 to 2025-06-29.');
      expect(outcome.seriesIntent?.time?.window).toMatchObject({ start: '2024-05-26', end: '2025-06-30' });
      expect(outcome.analysis.refused).toBeUndefined();
      expect(outcome.analysis.history).toMatchObject({ from: '2024-05-26', to: '2025-06-29', points: 400 });
      expect(outcome.analysis.text).toBe(answers[request.kind]);
    }
  });
});
