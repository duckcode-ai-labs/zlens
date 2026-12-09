import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { runSeriesInvestigation, seriesAnswerText, SINCE_WHEN_LINES } from './series-answer.js';
import { findLevelShifts, shiftPositions } from './series/level-shift.js';
import type { InvestigationRuntime } from './types.js';

/**
 * B35: "since when" on a daily history longer than one read. The days read are the last 400 (B28), and the test never
 * places a step in their first or last tenth, so on a public ERP sample with three years of daily orders it answered
 * "no level shift stands out" while the orders had stepped up 34 days into the read and dropped 31 days before its end.
 * When the days show no shift and the data runs on before them, the whole history is tested by week too.
 */
const sales = buildVocabularyIndex({
  metrics: [{ name: 'orders', model: 'sales_lines', label: 'Orders', aggregation: 'count_distinct' }],
  dimensions: [{ name: 'order_date', model: 'sales_lines', dataType: 'date', isTime: true, timeGrains: ['day', 'week', 'month'] }],
});
const ORDERS = 'metric:sales_lines.orders';
const DATE = 'dimension:sales_lines.order_date';
/** Every statement is AI-written here: one AI call to read the question, and one for each statement. */
const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [{ purpose: 'intent:draft' }], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as unknown as PipelineReceipt);
const ONE_TEST_FOUND = 'A step this size stands out from the period-to-period noise; the test is set so that pure noise shows a step about once in 100 series.';
const ONE_TEST_NONE = 'No step in the level stands out from the period-to-period noise; the test is set so that pure noise shows a step about once in 100 series.';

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
/** A level that grows in a straight line from `from` on 2024-06-29 to `to` on 2025-05-29. */
const growing = (day: string, from: number, to: number) => from + ((to - from) * (Date.parse(`${day}T00:00:00Z`) - Date.parse('2024-06-29T00:00:00Z'))) / (Date.parse('2025-05-29T00:00:00Z') - Date.parse('2024-06-29T00:00:00Z'));

async function ask(values: Map<string, number>, options: { failWeeks?: boolean; failDaysBefore?: string } = {}) {
  const ran: string[] = [];
  const runtime: InvestigationRuntime = {
    read: async () => ({
      kind: 'reading', lane: 'ai', text: '', receipt: receipt(),
      intent: { version: 1, kind: 'analytics', reading: 'Orders per day.', measures: [{ ref: ORDERS }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day' } } as AnalyticalIntentV1,
    } as PipelineOutcome),
    runIntent: async (intent) => {
      ran.push(intent.reading);
      const grain = intent.groupBy.find((group) => group.role === 'time')?.grain ?? 'day';
      if (grain === 'week' && options.failWeeks) throw new Error('The warehouse stopped the statement after 30 seconds');
      const window = intent.time?.window;
      if (grain === 'day' && options.failDaysBefore && window && window.start < options.failDaysBefore) throw new Error('The warehouse stopped the statement after 30 seconds');
      const totals = new Map<string, number>();
      for (const [day, value] of values) {
        if (window && (day < window.start || day >= window.end)) continue;
        const key = grain === 'day' ? day : grain === 'week' ? mondayOf(day) : `${day.slice(0, 7)}-01`;
        totals.set(key, (totals.get(key) ?? 0) + value);
      }
      // Oldest first, and one query returns at most 500 rows, as the pipeline caps it.
      const all = [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ ORDER_DATE: key, VALUE: value }));
      const rows = all.slice(0, 500);
      return {
        kind: 'answered', intent, text: '', receipt: receipt(),
        result: {
          columns: ['ORDER_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1, ...(all.length > 500 ? { truncated: true } : {}),
          columnsMeta: [{ name: 'ORDER_DATE', kind: 'date' as const, ref: DATE, grain }, { name: 'VALUE', kind: 'number' as const, ref: ORDERS }],
        },
        candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] },
      } as unknown as PipelineOutcome;
    },
    vocabulary: () => sales,
    remainingMs: () => 180_000,
    onStep: () => {},
  };
  const outcome = await runSeriesInvestigation({ question: 'Since when have orders per day been higher?', request: { kind: 'since_when' }, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-09T12:00:00Z') });
  if (outcome.kind !== 'series') throw new Error(outcome.kind);
  return { analysis: outcome.analysis, ran, queries: outcome.receipt.budget.statementsUsed, aiCalls: outcome.receipt.budget.aiCalls };
}

/** What main reads for every case here: where the data ends, its last days, and the 400 days tested. */
const MAIN_READS = ['Orders by month over all periods.', 'Orders by day from 2025-05-01 to 2025-07-01.', 'Orders by day from 2024-05-26 to 2025-06-29.'];
const WEEKS_READ = 'Orders by week from the week of 2020-07-06 to the week of 2025-06-23.';

describe('B35: since when on a daily history longer than one read tests its whole history by week when the days show no shift', () => {
  it('finds a step before the days read by week, and names its day from the days around it', async () => {
    const { analysis, ran, queries, aiCalls } = await ask(history('2022-05-30', (day) => (day >= '2023-10-15' ? 45 : 20)));
    // Main: "No level shift stands out in Orders over the 400 days from 2024-05-26 to 2025-06-29.", one test.
    expect(analysis.text).toBe('The level of Orders shifted up around 2023-10-15, by about 24: 4.7 times the typical noise of about 5. '
      + 'No shift stood out in the 400 days read, from 2024-05-26 to 2025-06-29, so its whole history was read by week too: 161 weeks, from the week of 2022-05-30 to the week of 2025-06-23. '
      + 'The weeks show a shift up around the week of 2023-10-16, and the days around it, from 2023-09-18 to 2023-11-19, place it on 2023-10-15.');
    expect(analysis.line?.sentence).toBe(SINCE_WHEN_LINES.twoTests.found('weeks'));
    expect(analysis.line?.sentence).toContain('Two tests were run, on the days read and then on the weeks of the whole history');
    // The two together: a bound, said as one.
    expect(analysis.line?.sentence).toContain('Each test is set so that pure noise shows a step about once in 100 series, so the two together show one at most twice in 100.');
    expect(seriesAnswerText(analysis)).toContain(analysis.line!.sentence);
    expect(analysis.shift).toMatchObject({ period: '2023-10-15', direction: 'up' });
    expect(analysis.longerHistory).toMatchObject({
      tested: true, noiseStepsPer100: 2, grain: 'week', read: { from: '2022-05-30', to: '2025-06-23', points: 161 },
      shifts: [{ period: '2023-10-15', direction: 'up' }],
    });
    // The rate the field carries is the one the sentence says.
    expect(analysis.longerHistory?.noiseStepsPer100).toBe(SINCE_WHEN_LINES.twoTests.noiseStepsPer100);
    // Main's three reads, then the weeks, then the days around the step: 2 more queries (and AI calls, on this lane).
    expect(ran).toEqual([...MAIN_READS, WEEKS_READ, 'Orders by day from 2023-09-18 to 2023-11-19.']);
    expect({ queries, aiCalls }).toEqual({ queries: 5, aiCalls: 6 });
  });

  it('lists an early step up and a late drop, as on the sample, latest first, each once', async () => {
    // As on the sample: a step up 34 days into the days read, a level that grows, and a drop 31 days before its end.
    // The days after the step up are 366: the last day their search can place a step is 2025-05-24, and its strongest
    // break lands there; the search after it finds the drop on 2025-05-29. One drop, said once (joinAtLimit).
    const { analysis, ran, queries, aiCalls } = await ask(history('2022-05-30', (day) => (day >= '2025-05-29' ? 31 : day >= '2024-06-29' ? growing(day, 51, 72) : 11)));
    expect(analysis.text).toBe('The level of Orders shifted down around 2025-05-29, by about 43: 7.5 times the typical noise of about 6. '
      + 'Earlier, it shifted up around 2024-06-29. '
      + 'No shift stood out in the 400 days read, from 2024-05-26 to 2025-06-29, so its whole history was read by week too: 161 weeks, from the week of 2022-05-30 to the week of 2025-06-23. '
      + 'The weeks show a shift up around the week of 2024-07-01, and the days around it, from 2024-06-03 to 2024-08-04, place it on 2024-06-29; '
      + 'the days after it, to 2025-06-29, were searched for later shifts.');
    expect(analysis.line?.sentence).toBe(SINCE_WHEN_LINES.twoTests.found('weeks'));
    expect(analysis.shift).toMatchObject({ period: '2025-05-29', direction: 'down' });
    expect(analysis.longerHistory?.shifts?.map((shift) => [shift.period, shift.direction])).toEqual([['2025-05-29', 'down'], ['2024-06-29', 'up']]);
    expect(analysis.longerHistory?.shifts?.some((shift) => shift.per)).toBe(false);
    // The days around the step were already read: one more query, the weeks.
    expect(ran).toEqual([...MAIN_READS, WEEKS_READ]);
    expect({ queries, aiCalls }).toEqual({ queries: 4, aiCalls: 5 });
  });

  it('says what was read, and what could still not be tested, when neither test shows a step', async () => {
    const { analysis, ran, queries } = await ask(history('2022-05-30', () => 40));
    expect(analysis.text).toBe('No level shift stands out in Orders over the 400 days from 2024-05-26 to 2025-06-29, or over the 161 weeks of its whole history, from the week of 2022-05-30 to the week of 2025-06-23. '
      + 'A shift starting before the week of 2022-09-26 or after 2025-05-21 could not be tested.');
    expect(analysis.line?.sentence).toBe(SINCE_WHEN_LINES.twoTests.none('weeks'));
    expect(analysis.line?.sentence).toContain('in two tests, on the days read and then on the weeks of the whole history');
    expect(analysis.line?.sentence).toContain('Each test is set so that pure noise shows a step about once in 100 series, so the two together show one at most twice in 100.');
    expect(analysis.shift).toBeNull();
    expect(analysis.longerHistory).toMatchObject({ tested: true, noiseStepsPer100: 2, grain: 'week', shifts: [], notTested: 'A shift starting before the week of 2022-09-26 or after 2025-05-21 could not be tested.' });
    expect(ran).toEqual([...MAIN_READS, WEEKS_READ]);
    expect(queries).toBe(4);
  });

  it('says a step the days around it do not place in the weeks\' own units: per week, against the week-to-week noise', async () => {
    // A small step under noisy days: plain over 161 weeks, but no single day stands out in the 9 weeks around it.
    const { analysis, ran, queries } = await ask(history('2022-05-30', (day) => (day >= '2023-10-15' ? 47 : 40)));
    expect(analysis.text).toBe('The level of Orders shifted up around the week of 2023-10-16, by about 50 per week: 3.1 times the typical week-to-week noise of about 20. '
      + 'No shift stood out in the 400 days read, from 2024-05-26 to 2025-06-29, so its whole history was read by week too: 161 weeks, from the week of 2022-05-30 to the week of 2025-06-23. '
      + 'The weeks show a shift up around the week of 2023-10-16, and the days around it, from 2023-09-18 to 2023-11-19, do not place it on one day.');
    expect(analysis.shift).toEqual({ period: '2023-10-16', label: 'the week of 2023-10-16', direction: 'up', size: 50, noise: 20, rounding: 10, per: 'week' });
    expect(analysis.longerHistory?.shifts).toEqual([analysis.shift]);
    expect(analysis.line?.sentence).toBe(SINCE_WHEN_LINES.twoTests.found('weeks'));
    expect(ran).toEqual([...MAIN_READS, WEEKS_READ, 'Orders by day from 2023-09-18 to 2023-11-19.']);
    expect(queries).toBe(5);
  });

  it('says so when the days around a step cannot be read, and the step in the weeks\' own units', async () => {
    const { analysis, ran } = await ask(history('2022-05-30', (day) => (day >= '2023-10-15' ? 45 : 20)), { failDaysBefore: '2024-05-26' });
    expect(analysis.text).toBe('The level of Orders shifted up around the week of 2023-10-16, by about 180 per week: 11.7 times the typical week-to-week noise of about 20. '
      + 'No shift stood out in the 400 days read, from 2024-05-26 to 2025-06-29, so its whole history was read by week too: 161 weeks, from the week of 2022-05-30 to the week of 2025-06-23. '
      + 'The weeks show a shift up around the week of 2023-10-16, and the days around it could not be read to place it on one day.');
    expect(analysis.shift).toMatchObject({ period: '2023-10-16', direction: 'up', size: 180, per: 'week' });
    expect(analysis.line?.sentence).toBe(SINCE_WHEN_LINES.twoTests.found('weeks'));
    expect(ran).toEqual([...MAIN_READS, WEEKS_READ, 'Orders by day from 2023-09-18 to 2023-11-19.']);
  });

  it('reads by month, and says so, when the history holds more weeks than one read returns', async () => {
    const { analysis, ran } = await ask(history('2018-01-01', (day) => (day >= '2021-03-01' ? 45 : 20)));
    expect(analysis.text).toContain('so its whole history was read by month too: 89 months, from January 2018 to May 2025, by month because its weeks are more than one read returns. ');
    expect(analysis.text).toContain('The months show a shift up around March 2021, and the days around it, from 2021-02-01 to 2021-04-30, place it on 2021-03-01.');
    expect(analysis.line?.sentence).toBe(SINCE_WHEN_LINES.twoTests.found('months'));
    expect(analysis.longerHistory).toMatchObject({ grain: 'month', noiseStepsPer100: 2, read: { points: 89 } });
    expect(ran).toEqual([...MAIN_READS, WEEKS_READ, 'Orders by month from June 2010 to May 2025.', 'Orders by day from 2021-02-01 to 2021-04-30.']);
  });

  it('keeps the days\' answer, and says what was not tested, when the weeks cannot be read', async () => {
    const { analysis } = await ask(history('2022-05-30', (day) => (day >= '2023-10-15' ? 45 : 20)), { failWeeks: true });
    expect(analysis.text).toBe('No level shift stands out in Orders over the 400 days from 2024-05-26 to 2025-06-29. The history before 2024-05-26 was not tested for a shift: the warehouse stopped the statement after 30 seconds.');
    expect(analysis.line?.sentence).toBe(ONE_TEST_NONE);
    expect(analysis.shift).toBeNull();
    expect(analysis.longerHistory).toMatchObject({ tested: false, noiseStepsPer100: 1 });
  });
});

describe('B35: a break on the last position a search can use, and the next stepping the same way, are one step (joinAtLimit)', () => {
  /** A steady level with a deterministic wobble, and steps at the given indexes. */
  const stepped = (n: number, steps: Array<[index: number, size: number]>) => Array.from({ length: n }, (_, t) => 100 + steps.reduce((total, [index, size]) => total + (t >= index ? size : 0), 0) + 2 * wobble(t + 1));
  const indexes = (values: number[], joinAtLimit: boolean) => {
    const search = findLevelShifts(values, 1, { joinAtLimit });
    return search.tested ? search.shifts.map((shift) => [shift.index, Math.sign(shift.size)]) : [];
  };

  it('keeps the later of a break on the limit and the next one stepping the same way', () => {
    // One drop at 125 of 130: the strongest break the first search may place is on its last position, 117.
    const values = stepped(130, [[125, -20]]);
    expect(shiftPositions(values.length).last).toBe(117);
    expect(indexes(values, false)).toEqual([[117, -1], [125, -1]]);
    expect(indexes(values, true)).toEqual([[125, -1]]);
  });

  it('still lists two real drops the same way, well apart', () => {
    const values = stepped(120, [[40, -10], [80, -10]]);
    expect(indexes(values, true)).toEqual([[40, -1], [80, -1]]);
    expect(indexes(values, true)).toEqual(indexes(values, false));
  });

  it('keeps a break on the limit with nothing found after it, as before', () => {
    // The last position a search of 100 values may use is 90; the 10 values after it are too few to search.
    const values = stepped(100, [[95, -20]]);
    expect(indexes(values, true)).toEqual([[90, -1]]);
    expect(indexes(values, true)).toEqual(indexes(values, false));
  });
});

describe('B35 pins: answers the days settle are main\'s, word for word, with no other query', () => {
  it('a step in the middle of the days read', async () => {
    const { analysis, ran, queries, aiCalls } = await ask(history('2022-05-30', (day) => (day >= '2024-12-02' ? 45 : 20)));
    expect(analysis.text).toBe('The level of Orders shifted up around 2024-12-02, by about 25: 4.2 times the typical noise of about 6.');
    expect(analysis.line?.sentence).toBe(ONE_TEST_FOUND);
    expect(analysis.longerHistory).toBeUndefined();
    expect(ran).toEqual(MAIN_READS);
    expect({ queries, aiCalls }).toEqual({ queries: 3, aiCalls: 4 });
  });

  it('a history shorter than the days read', async () => {
    const { analysis, ran, queries } = await ask(history('2024-09-02', () => 40));
    expect(analysis.text).toBe('No level shift stands out in Orders over the 301 days from 2024-09-02 to 2025-06-29.');
    expect(analysis.line?.sentence).toBe(ONE_TEST_NONE);
    expect(analysis.longerHistory).toBeUndefined();
    expect(ran).toEqual(MAIN_READS);
    expect(queries).toBe(3);
  });
});
