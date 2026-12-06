import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome } from '../../ask-pipeline/outcomes.js';
import { runAskPipeline } from '../../ask-pipeline/pipeline.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { investigationIntent, timeBucket } from './intents.js';
import { runInvestigation } from './loop.js';
import type { InvestigationRuntime } from './types.js';

/**
 * A WHY ANSWER'S TREND HOLDS THE MONTHS THAT HAVE DATA (Snowflake test 1, B16). The flights data has rows in
 * December 2021 and from October to December 2022 only. The trend table under "Why did cancelled flights spike in
 * December 2022?" listed every month from November 2021 with 0 for the months that have no rows: the Ask pipeline
 * adds a missing period of the window as 0 for a measure that adds up, which is right for "monthly totals in 2017"
 * and wrong for the investigation, which reads a missing month as no data. October 2022 has flights and none
 * cancelled: a real 0, which stays.
 */
const TIME = 'dimension:flights.fl_date';
const CANCELLED = 'metric:flights.cancelled_flights';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'cancelled_flights', model: 'flights', label: 'Cancelled flights', aggregation: 'sum' }],
  dimensions: [{ name: 'fl_date', model: 'flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'] }],
});

/** Cancellations a day, by month: every day of these months has rows; no other month has any. */
const PER_DAY: Record<string, number> = { '2021-12': 1, '2022-10': 0, '2022-11': 1, '2022-12': 3 };
function days(): Array<{ day: string; cancelled: number }> {
  const out: Array<{ day: string; cancelled: number }> = [];
  for (const [month, perDay] of Object.entries(PER_DAY)) {
    const start = new Date(`${month}-01T00:00:00Z`);
    for (const at = new Date(start); at.getUTCMonth() === start.getUTCMonth(); at.setUTCDate(at.getUTCDate() + 1)) {
      out.push({ day: at.toISOString().slice(0, 10), cancelled: perDay });
    }
  }
  return out;
}

/** The warehouse: what a native semantic compile of the intent returns, as strings, as a driver returns them. */
function warehouseRows(intent: AnalyticalIntentV1) {
  const window = intent.time?.window;
  const grain = intent.groupBy.find((group) => group.role === 'time')?.grain;
  const column = grain ? `fl_date_${grain}` : undefined;
  const groups = new Map<string, number>();
  for (const row of days()) {
    if (window && (row.day < window.start || row.day >= window.end)) continue;
    const key = grain === 'month' ? `${row.day.slice(0, 7)}-01` : grain === 'day' ? row.day : '';
    groups.set(key, (groups.get(key) ?? 0) + row.cancelled);
  }
  const rows = [...groups.entries()].map(([key, value]) => ({ ...(column ? { [column]: `${key} 00:00:00` } : {}), cancelled_flights: String(value) }));
  return { columns: [...(column ? [column] : []), 'cancelled_flights'], rows, rowCount: rows.length, executionTimeMs: 1 };
}

/** The pipeline as the host runs it for a settled reading: the semantic tier, no AI call. */
function pipeline(intent: AnalyticalIntentV1, fillGaps?: false): Promise<PipelineOutcome> {
  const window = intent.time?.window;
  return runAskPipeline({
    question: intent.reading, vocabulary,
    provider: { name: 'ollama', available: async () => true, generate: async () => { throw new Error('no AI call expected'); } },
    resolvedIntent: { intent, origin: 'research_program', ...(fillGaps === false ? { fillGaps } : {}) },
    prepareDeps: {
      engine: 'native',
      compileSemantic: async () => ({ engine: 'native', sql: `SELECT DATE_TRUNC('month', fl_date) AS fl_date_month, SUM(cancelled) AS cancelled_flights FROM flights${window ? ` WHERE fl_date >= '${window.start}' AND fl_date < '${window.end}'` : ''} GROUP BY 1` }),
    },
    executeDeps: { run: async () => warehouseRows(intent) },
  } as Parameters<typeof runAskPipeline>[0]);
}

const core = { metric: { ref: CANCELLED, label: 'Cancelled flights', additivity: 'additive' as const }, timeRef: TIME, grain: 'month' as const, baseFilters: [] };
const series = investigationIntent(core, { reading: 'Cancelled flights by month from November 2021 to December 2022.', window: { start: '2021-11-01', end: '2023-01-01' }, groupBy: [timeBucket(core)], shape: 'trend' });
const monthsOf = (rows: Array<Record<string, unknown>>) => rows.map((row) => String(row.fl_date_month).slice(0, 7)).sort();

describe('B16: the pipeline leaves a month with no rows out when the investigation asks it to', () => {
  it('plain Ask still shows the 14 months of the window, the empty ones as 0', async () => {
    const outcome = await pipeline(series);
    expect(outcome.kind).toBe('answered');
    if (outcome.kind !== 'answered') return;
    expect(outcome.result.rows).toHaveLength(14);
    expect(outcome.receipt.executed?.proofs).toContain('10 months of the window held no rows and are shown as zero');
  });

  it('`fillGaps: false` returns only the months that hold rows, a real 0 included', async () => {
    const outcome = await pipeline(series, false);
    expect(outcome.kind).toBe('answered');
    if (outcome.kind !== 'answered') return;
    expect(monthsOf(outcome.result.rows)).toEqual(['2021-12', '2022-10', '2022-11', '2022-12']);
    expect(outcome.receipt.executed?.proofs.some((line) => /shown as zero/.test(line))).toBe(false);
  });
});

describe('B16: a why answer\'s trend lists the months with data, never a month of 0 the data does not hold', () => {
  it('the trend under "Why did cancelled flights spike in December 2022?" has 4 months, not 14', async () => {
    const runtime: InvestigationRuntime = {
      read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
      // The host's runIntent: the pipeline with this reading settled, and the option the program passed.
      runIntent: (intent, options) => pipeline(intent, options.fillGaps),
      vocabulary: () => vocabulary,
      remainingMs: () => 180_000,
      onStep: () => undefined,
      advancedAnalytics: true,
    };
    const december = { version: 1, kind: 'analytics', reading: 'Cancelled flights in December 2022.', measures: [{ ref: CANCELLED }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {}, time: { ref: TIME, grain: 'month', window: { start: '2022-12-01', end: '2023-01-01' } } } as AnalyticalIntentV1;
    const outcome = await runInvestigation({ question: 'Why did cancelled flights spike in December 2022?', source: { kind: 'run', runId: 'run-1', intent: december }, runtime, now: () => new Date('2023-01-12T12:00:00Z') });
    expect(outcome.kind).toBe('report');
    if (outcome.kind !== 'report') return;
    const trend = outcome.report.chart?.trend;
    expect(trend).toBeDefined();
    expect(monthsOf(trend!.rows)).toEqual(['2021-12', '2022-10', '2022-11', '2022-12']);
    // The change itself is unchanged: 30 in November 2022, 93 in December 2022.
    expect(outcome.report.text).toMatch(/93/);
  });
});
