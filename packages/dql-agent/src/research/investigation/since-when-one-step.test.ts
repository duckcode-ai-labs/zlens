import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { runSeriesInvestigation, type SeriesRequestV1 } from './series-answer.js';
import type { InvestigationRuntime } from './types.js';

/**
 * B39: a since-when answer named one step twice. A step in the last tenth of what the test reads cannot be placed
 * there, so the strongest break landed on or just before the last position the search may use, the search after it
 * found the real step, and the answer said "An earlier shift stood out around" that break: a shift the data does not
 * have, while a real earlier step went unnamed. The answer's own test now tests the earlier break again with the later
 * step fitted, and drops it when it no longer passes (joinAtLimit).
 */
const sales = buildVocabularyIndex({
  metrics: [{ name: 'orders', model: 'sales_lines', label: 'Orders', aggregation: 'count_distinct' }],
  dimensions: [{ name: 'order_date', model: 'sales_lines', dataType: 'date', isTime: true, timeGrains: ['day', 'week', 'month'] }],
});
const ORDERS = 'metric:sales_lines.orders';
const DATE = 'dimension:sales_lines.order_date';
const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [{ purpose: 'intent:draft' }], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as unknown as PipelineReceipt);

const mondayOf = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
};
/** A deterministic wobble in [-0.5, 0.5), unrelated from one day to the next. */
const wobble = (n: number) => {
  const raw = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return raw - Math.floor(raw) - 0.5;
};
/** Orders a day from `from` to 2025-06-29: a level, a weekday season, and noise that grows with the level, as counts do. */
function history(from: string, level: (day: string) => number) {
  const values = new Map<string, number>();
  for (let at = Date.parse(`${from}T00:00:00Z`); at < Date.parse('2025-06-30T00:00:00Z'); at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    const weekday = [3, -4, 1, 5, -2, 0, -3][new Date(at).getUTCDay()]!;
    values.set(day, Math.max(0, Math.round(level(day) * (1 + weekday / 40) + 3.46 * Math.sqrt(level(day)) * wobble(at / 86_400_000))));
  }
  return values;
}

function readingFor(request: SeriesRequestV1, grain: 'day' | 'week'): AnalyticalIntentV1 {
  if (request.kind === 'unusual') {
    return {
      version: 1, kind: 'analytics', reading: 'Orders on 20 June 2025.', measures: [{ ref: ORDERS }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
      time: { ref: DATE, window: { start: '2025-06-20', end: '2025-06-21', expression: 'on 20 June 2025' } },
    } as AnalyticalIntentV1;
  }
  return {
    version: 1, kind: 'analytics', reading: `Orders per ${grain}.`, measures: [{ ref: ORDERS }], groupBy: [{ ref: DATE, role: 'time', grain }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {},
    time: { ref: DATE, grain },
  } as AnalyticalIntentV1;
}

async function ask(values: Map<string, number>, request: SeriesRequestV1 = { kind: 'since_when' }, grain: 'day' | 'week' = 'day') {
  const ran: string[] = [];
  const runtime: InvestigationRuntime = {
    read: async () => ({ kind: 'reading', lane: 'ai', text: '', receipt: receipt(), intent: readingFor(request, grain) } as PipelineOutcome),
    runIntent: async (intent) => {
      ran.push(intent.reading);
      const asked = intent.groupBy.find((group) => group.role === 'time')?.grain ?? 'day';
      const window = intent.time?.window;
      const totals = new Map<string, number>();
      for (const [day, value] of values) {
        if (window && (day < window.start || day >= window.end)) continue;
        const key = asked === 'day' ? day : asked === 'week' ? mondayOf(day) : `${day.slice(0, 7)}-01`;
        totals.set(key, (totals.get(key) ?? 0) + value);
      }
      // Oldest first, and one query returns at most 500 rows, as the pipeline caps it.
      const all = [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ ORDER_DATE: key, VALUE: value }));
      const rows = all.slice(0, 500);
      return {
        kind: 'answered', intent, text: '', receipt: receipt(),
        result: {
          columns: ['ORDER_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1, ...(all.length > 500 ? { truncated: true } : {}),
          columnsMeta: [{ name: 'ORDER_DATE', kind: 'date' as const, ref: DATE, grain: asked }, { name: 'VALUE', kind: 'number' as const, ref: ORDERS }],
        },
        candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] },
      } as unknown as PipelineOutcome;
    },
    vocabulary: () => sales,
    remainingMs: () => 180_000,
    onStep: () => {},
  };
  const outcome = await runSeriesInvestigation({ question: 'Since when have orders been lower?', request, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-09T12:00:00Z') });
  if (outcome.kind !== 'series') throw new Error(outcome.kind);
  return { analysis: outcome.analysis, ran, queries: outcome.receipt.budget.statementsUsed, aiCalls: outcome.receipt.budget.aiCalls };
}

/** A level of 60 a day that drops to 31 on 2025-05-29: in the last tenth of the 400 days the test reads. */
const lateDrop = (day: string) => (day >= '2025-05-29' ? 31 : 60);

/** A seeded generator (mulberry32) and normal draws from it (Box-Muller). */
function normals(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u = Math.max(next(), Number.EPSILON);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
}
/** Orders a day from 2022-05-30 to 2025-06-29 with seeded noise that grows with the level, and no weekday season. */
function seeded(seed: number, level: (day: string) => number) {
  const normal = normals(seed);
  const values = new Map<string, number>();
  for (let at = Date.parse('2022-05-30T00:00:00Z'); at < Date.parse('2025-06-30T00:00:00Z'); at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    values.set(day, Math.max(0, Math.round(level(day) + Math.sqrt(level(day)) * normal())));
  }
  return values;
}

describe('B39: a since-when answer names a step in the last tenth of the days it reads once', () => {
  it('names a late drop once, and the real earlier step in the earlier sentence', async () => {
    // 11 a day, 60 from 2024-06-29, 31 from 2025-05-29. The last day the test may place a step is 2025-05-21, and the
    // search after the strongest break may place one no later than 2025-05-25: main said "An earlier shift stood out
    // around 2025-05-25", one drop named twice, and the step up in June was not named.
    const { analysis, ran, queries, aiCalls } = await ask(history('2022-05-30', (day) => (day >= '2025-05-29' ? 31 : day >= '2024-06-29' ? 60 : 11)));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-05-29, by about 31: 5.8 times the typical noise of about 5. An earlier shift stood out around 2024-07-05.');
    expect(analysis.shift).toMatchObject({ period: '2025-05-29', direction: 'down' });
    // No other query, and no other AI call.
    expect(ran).toEqual(['Orders by month over all periods.', 'Orders by day from 2025-05-01 to 2025-07-01.', 'Orders by day from 2024-05-26 to 2025-06-29.']);
    expect({ queries, aiCalls }).toEqual({ queries: 3, aiCalls: 4 });
  });

  it('says no earlier shift when there is only the late drop', async () => {
    // Main: "... An earlier shift stood out around 2025-05-21.", the last day the test may place a step.
    const { analysis } = await ask(history('2022-05-30', lateDrop));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-05-29, by about 27: 4.7 times the typical noise of about 6.');
    expect(analysis.text).not.toContain('An earlier shift');
  });
});

describe('B39: the join is a test, not a position', () => {
  it('names a late drop once when the earlier break lands a day short of the last position its search may use', async () => {
    // 11 a day, 60 from 2024-06-29, 31 from 2025-05-29, seeded noise. The search after the step up reads from
    // 2024-07-05 and may place a step no later than 2025-05-25; its strongest break lands on 2025-05-24, a day short,
    // so a join on the last position alone still said "An earlier shift stood out around 2025-05-24".
    const { analysis } = await ask(seeded(4, (day) => (day >= '2025-05-29' ? 31 : day >= '2024-06-29' ? 60 : 11)));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-05-29, by about 26: 3.9 times the typical noise of about 7. An earlier shift stood out around 2024-07-05.');
  });

  it('keeps a real step on the last position its search may use when a second real step follows it', async () => {
    // 60, 45 from 2025-05-21 (the last day the test may place a step), 30 from 2025-06-12, seeded noise. Fitted
    // with the later step, the drop on 2025-05-21 still passes the test, so both are named; a join on the last
    // position alone dropped it.
    const { analysis } = await ask(seeded(1, (day) => (day >= '2025-06-12' ? 30 : day >= '2025-05-21' ? 45 : 60)));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-06-12, by about 20: 3.4 times the typical noise of about 6. An earlier shift stood out around 2025-05-21.');
  });
});

describe('B39 pins: answers that hold the same, word for word', () => {
  it('two real steps the same way, well apart, are both named', async () => {
    const { analysis } = await ask(history('2022-05-30', (day) => (day >= '2025-02-01' ? 30 : day >= '2024-10-01' ? 45 : 60)));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-02-02, by about 15: 2.5 times the typical noise of about 6. An earlier shift stood out around 2024-09-30.');
  });

  it('a break on the last day the test may place a step, with nothing found after it, is kept', async () => {
    // 130 days with a drop on 2025-06-20: the last day the test may place a step is 2025-06-17, and the 13 days after
    // it are too few to search.
    const { analysis } = await ask(history('2025-02-20', (day) => (day >= '2025-06-20' ? 20 : 60)));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-06-17, by about 28: 3 times the typical noise of about 9.');
  });

  it('a weekly answer with a late drop', async () => {
    // A weekly answer cannot name a late drop twice: the search goes on after a break only with two seasons (104 weeks)
    // after it, and a break near the last week it may use leaves about a tenth of the weeks read (26 of 260).
    // The same holds by month (24 needed, at most 18), by quarter (12, at most 10) and by year (12, at most 5).
    const { analysis } = await ask(history('2022-06-27', (day) => (day >= '2025-05-12' ? 42 : 60)), { kind: 'since_when' }, 'week');
    expect(analysis.text).toBe('The level of Orders shifted down around the week of 2025-03-10, by about 70: 2.4 times the typical noise of about 30.');
  });

  it('a forecast on a history with a late drop', async () => {
    const { analysis } = await ask(history('2022-05-30', lateDrop), { kind: 'forecast', grain: 'day', horizon: 7 });
    expect(analysis.text).toBe('Orders in 2025-06-30: about 30 (most likely between 20 and 40, an 80% range); 2025-07-01: about 40 (most likely between 30 and 50, an 80% range); '
      + '2025-07-02: about 34 (most likely between 26 and 42, an 80% range); 2025-07-03: about 38 (most likely between 30 and 46, an 80% range); '
      + '2025-07-04: about 24 (most likely between 16 and 32, an 80% range); 2025-07-05: about 29 (most likely between 21 and 37, an 80% range); '
      + '2025-07-06: about 30 (most likely between 22 and 38, an 80% range). This repeats the same period last season. '
      + 'In 48 of 56 past forecasts tested, the actual value fell inside a range this wide. In the test, the same period last season missed by 15.5% on average.');
  });

  it('an "is this unusual" answer on a history with a late drop', async () => {
    const { analysis } = await ask(history('2022-05-30', lateDrop), { kind: 'unusual' });
    expect(analysis.text).toBe('The level of Orders shifted around 2025-05-29, so the history before it no longer describes the series. Start the history on 2025-05-29 to compare with the days since.');
  });
});
