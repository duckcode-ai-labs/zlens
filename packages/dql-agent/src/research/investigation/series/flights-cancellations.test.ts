import { describe, expect, it } from 'vitest';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import { forecastSeries } from './forecast.js';
import { sinceWhen } from './level-shift.js';
import type { SeriesInputV1 } from './types.js';
import { checkUnusual, scanUnusualWindow } from './unusual.js';

/**
 * Cancelled US flights per day, 1 November to 31 December 2022: the sum of `Cancelled` by `FlightDate` in the US
 * Bureau of Transportation Statistics' "Reporting Carrier On-Time Performance" data. A quiet November, then the
 * winter storm from 22 December. The internal test of 5 Dec 2026 asked about these days.
 */
const CANCELLED = [
  37, 49, 54, 768, 644, 99, 67, 90, 828, 1225, 445, 42, 27, 29, 35, 43, 113, 169, 165, 68, 32, 31, 28, 16, 29, 28, 112, 42, 444, 430,
  235, 106, 111, 82, 58, 102, 53, 66, 41, 83, 197, 140, 423, 126, 176, 279, 98, 118, 179, 330, 540, 2492, 5281, 3232, 3171, 4014, 3147, 2873, 2508, 130, 191,
];
const DAY = 86_400_000;
const points = CANCELLED.map((value, index) => ({ period: new Date(Date.parse('2022-11-01T00:00:00Z') + index * DAY).toISOString().slice(0, 10), value }));
/** The days up to `last`, as the series programs read them. */
const upTo = (last: string): SeriesInputV1 => ({ points: points.filter((point) => point.period <= last), grain: 'day', gaps: 'zero', label: 'cancelled flights' });

describe('B8: a range for a count never goes below zero', () => {
  it('a forecast of daily cancelled flights: every range starts at zero, and the backtest held exactly as often as before', () => {
    const result = forecastSeries({ ...upTo('2022-12-09'), horizon: 7 });
    if (result.status !== 'answered') throw new Error(result.status);
    // Before: "2022-12-10: about 100 (most likely between -500 and 700, an 80% range)".
    expect(result.text).toContain('2022-12-10: about 100 (most likely between 0 and 700, an 80% range)');
    expect(result.text).not.toMatch(/\s-\d/);
    for (const point of result.points) {
      expect(point.value).toBeGreaterThanOrEqual(0);
      expect(point.low).toBeGreaterThanOrEqual(0);
      expect(point.rounded.low).toBeGreaterThanOrEqual(0);
    }
    // The floor changes the words only.
    expect(result.labelLine).toBe('baseline_forecast');
    expect(result.backtest).toMatchObject({ origins: 25, tested: 105, held: 105 });
    expect(verifyAskNarration({ text: result.text, factSet: { factSetId: 'forecast', facts: result.facts } })).toEqual({ ok: true, failures: [], unverified: [] });
  });

  it('"is this unusual": the expected range starts at zero; the verdict and how often such a range held are unchanged', () => {
    const quiet = checkUnusual(upTo('2022-12-09'));
    if (quiet.status !== 'checked') throw new Error(quiet.status);
    // Before: "(-200 to 700, a 99% range)".
    expect(quiet.text).toContain('(0 to 700, a 99% range)');
    expect(quiet).toMatchObject({ direction: 'inside', unusual: false, history: { tested: 24, held: 23 } });
    // The App's "unusual" marker read this day: before, "(-100 to 500, 99%)".
    const spike = checkUnusual(upTo('2022-12-23'));
    if (spike.status !== 'checked') throw new Error(spike.status);
    expect(spike.range.low).toBe(0);
    expect(spike.rounded).toMatchObject({ low: 0, high: 500 });
    expect(spike).toMatchObject({ direction: 'above', unusual: true, history: { tested: 38, held: 35 } });
  });

  it('a window scan tests each day against its measured range, not the range floored for the words', () => {
    const scan = scanUnusualWindow({ ...upTo('2022-12-23'), from: '2022-12-17', to: '2022-12-24' });
    if (scan.status !== 'checked') throw new Error(scan.status);
    expect(scan.scanned).toBe(7);
    expect(scan.standOut.map((point) => point.period)).toEqual(['2022-12-22', '2022-12-23']);
    expect(scan.standOut.every((point) => point.low >= 0)).toBe(true);
    expect(scan.text).toContain('2022-12-23 (5,281, above 0 to 500)');
  });

  it('a forecast of a count falling to zero: the range never ends below where it starts', () => {
    // Open tickets falling by about 5 a day; the trend runs below zero within the week ahead.
    const noise = [1, -1, 2, 0, -2, 1, -1];
    const falling = Array.from({ length: 63 }, (_, index) => ({
      period: new Date(Date.parse('2024-01-01T00:00:00Z') + index * DAY).toISOString().slice(0, 10),
      value: Math.max(0, 320 - 5 * index + noise[index % 7]!),
    }));
    const result = forecastSeries({ points: falling, grain: 'day', gaps: 'zero', label: 'open tickets', horizon: 7 });
    if (result.status !== 'answered') throw new Error(result.status);
    // Before: "2024-03-07: about 0 (most likely between 0 and -6, an 80% range)".
    expect(result.text).toContain('2024-03-07: about 0 (most likely between 0 and 0, an 80% range)');
    expect(result.text).not.toMatch(/\s-\d/);
    for (const point of result.points) {
      expect(point.low).toBeLessThanOrEqual(point.value);
      expect(point.value).toBeLessThanOrEqual(point.high);
      expect(point.rounded.low).toBeLessThanOrEqual(point.rounded.value);
      expect(point.rounded.value).toBeLessThanOrEqual(point.rounded.high);
    }
    // The backtest is scored on the range as measured, exactly as before.
    expect(result.labelLine).toBe('forecast_backtested');
    expect(result.backtest).toMatchObject({ origins: 36, tested: 182, held: 182 });
    expect(verifyAskNarration({ text: result.text, factSet: { factSetId: 'forecast', facts: result.facts } })).toEqual({ ok: true, failures: [], unverified: [] });
  });

  it('"is this unusual" on a count that fell to zero: the range never ends below where it starts; the verdict is unchanged', () => {
    const tickets = [389, 374, 358, 346, 331, 316, 302, 287, 273, 256, 242, 229, 215, 197, 185, 170, 158, 142, 125, 112, 99, 84, 69, 54, 41, 27, 9, 0, 0, 0];
    const result = checkUnusual({
      points: tickets.map((value, index) => ({ period: new Date(Date.parse('2020-01-06T00:00:00Z') + index * DAY).toISOString().slice(0, 10), value })),
      grain: 'day', gaps: 'zero', label: 'open tickets',
    });
    if (result.status !== 'checked') throw new Error(result.status);
    // Before: "(0 to -29, a 99% range)". The trend the history sets runs below zero, so its measured range lies wholly
    // below zero; stated, both ends are zero.
    expect(result.text).toContain('(0 to 0, a 99% range)');
    expect(result.range.low).toBeLessThanOrEqual(result.range.high);
    expect(result.rounded).toMatchObject({ value: 0, low: 0, high: 0 });
    expect(result.halfWidth).toBeGreaterThan(0);
    expect(result).toMatchObject({ direction: 'above', unusual: true, history: { tested: 15, held: 12 } });
  });

  it('a series that has been below zero keeps a range below zero', () => {
    const swinging = upTo('2022-12-09');
    const result = checkUnusual({ ...swinging, points: swinging.points.map((point) => ({ ...point, value: point.value - 150 })), label: 'net change' });
    if (result.status !== 'checked') throw new Error(result.status);
    expect(result.rounded.low).toBeLessThan(0);
  });
});

describe('B9: an observed value is stated as measured, never rounded to its range', () => {
  it('3,147 is 3,147, not 3,100; 41 is 41, not 40; and every number is still a computed fact', () => {
    const storm = checkUnusual(upTo('2022-12-27'));
    if (storm.status !== 'checked') throw new Error(storm.status);
    // Before: "Cancelled flights in 2022-12-27 was 3,100, above …"; the table beside it showed 3,147.
    expect(storm.text).toMatch(/^Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days \(0 to 2,000, a 99% range\)\./);
    expect(storm.facts[0]!.values!.actual).toBe(3147);
    expect(verifyAskNarration({ text: storm.text, factSet: { factSetId: 'unusual', facts: storm.facts } })).toEqual({ ok: true, failures: [], unverified: [] });
    const quiet = checkUnusual(upTo('2022-12-09'));
    if (quiet.status !== 'checked') throw new Error(quiet.status);
    expect(quiet.text).toMatch(/^Cancelled flights in 2022-12-09 was 41, inside/);
  });

  it('a value with decimals keeps two of them', () => {
    const amounts = upTo('2022-12-09');
    const result = checkUnusual({ ...amounts, points: amounts.points.map((point, index) => ({ ...point, value: point.value * 13.37 + (index % 3) * 0.01 })), label: 'refunds' });
    if (result.status !== 'checked') throw new Error(result.status);
    // 41 × 13.37 + 0.02 = 548.19.
    expect(result.text).toMatch(/^Refunds in 2022-12-09 was 548\.19, /);
  });
});

describe('B14: no forecast right after a spike, when the level wanders', () => {
  const wanders = { id: 'level_shift', status: 'not_run', reason: expect.stringContaining('wanders') };

  it('after 23 Dec (5,281 cancelled): refused with the recent-run sentence, not a range as narrow as on a quiet day', () => {
    const result = forecastSeries(upTo('2022-12-23'));
    // Before: "Cancelled flights in 2022-12-24: about 6,100 (most likely between 5,800 and 6,400, an 80% range)"; the
    // next day had 3,232.
    if (result.status !== 'refused') throw new Error(`${result.status}: ${result.status === 'answered' ? result.text : ''}`);
    expect(result.reason).toBe('recent_level_shift');
    expect(result.message).toBe(
      'The latest 3 days of cancelled flights all fell above the range expected from the same period a season earlier, so the level may have moved too recently to measure or forecast from.',
    );
    // The level still wanders, and the answer still says so; the run of the latest days is what refuses.
    expect(result.checks).toContainEqual(wanders);
    expect(result.checks).toContainEqual({ id: 'level_shift', status: 'failed', reason: expect.stringMatching(/^the latest 3 days \(2022-12-21 to 2022-12-23\) all fell above /) });
    // So do the storm days after it, while the run lasts.
    for (const last of ['2022-12-24', '2022-12-25', '2022-12-26', '2022-12-27', '2022-12-28']) {
      expect(forecastSeries(upTo(last))).toMatchObject({ status: 'refused', reason: 'recent_level_shift' });
    }
  });

  it('after 22 Dec (two days above, not yet a run): still answers, exactly as before', () => {
    const result = forecastSeries(upTo('2022-12-22'));
    if (result.status !== 'answered') throw new Error(result.status);
    expect(result.text).toBe(
      'Cancelled flights in 2022-12-23: about 300 (most likely between 0 and 600, an 80% range). This repeats the same period last season. In 27 of the last 32 days tested, the actual value fell inside a range this wide. In the test, the same period last season missed by 104.9% on average. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level.',
    );
    expect(result.labelLine).toBe('baseline_forecast');
    expect(result.backtest).toMatchObject({ origins: 36, tested: 32, held: 27 });
    expect(result.checks).toContainEqual(wanders);
    expect(result.checks.some((check) => check.status === 'failed' && check.id === 'level_shift')).toBe(false);
  });

  it('a wandering series with no recent run still answers as before', () => {
    const result = forecastSeries(upTo('2022-12-18'));
    if (result.status !== 'answered') throw new Error(result.status);
    expect(result.text).toBe(
      'Cancelled flights in 2022-12-19: about 100 (most likely between 0 and 300, an 80% range). In 29 of the last 32 days tested, the actual value fell inside a range this wide. This method missed by 131.8% on average, against 143.2% for the same period last season. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level.',
    );
    expect(result.labelLine).toBe('forecast_backtested');
    expect(result.backtest).toMatchObject({ origins: 36, tested: 32, held: 29 });
    expect(result.checks).toContainEqual(wanders);
    expect(verifyAskNarration({ text: result.text, factSet: { factSetId: 'forecast', facts: result.facts } })).toEqual({ ok: true, failures: [], unverified: [] });
  });
});

describe('the long-gap rule: a series is read from after its last full season with no row, and says so', () => {
  // The Flight table of the Snowflake re-tests: December 2021, then no row until November 2022.
  const december2021 = Array.from({ length: 31 }, (_, index) => ({ period: new Date(Date.parse('2021-12-01T00:00:00Z') + index * DAY).toISOString().slice(0, 10), value: 60 + (index % 7) * 9 }));
  const table: SeriesInputV1 = { points: [...december2021, ...points], grain: 'day', gaps: 'zero', label: 'cancelled flights', end: '2023-01-01' };
  /** November and December 2022 alone, as if the table held nothing else. */
  const alone: SeriesInputV1 = { ...table, points };
  const SENTENCE = 'The history starts on 2022-11-01: the 304 days before it have no rows.';
  const FIRST_CHECK = (span: string) => `${span}, none missing; the history starts on 2022-11-01: the 304 days before it have no rows, and the 31 days before those are not read`;
  const cut = (input: SeriesInputV1, last: string): SeriesInputV1 => ({ ...input, points: input.points.filter((point) => String(point.period) <= last), end: undefined });
  /** A result as the two months alone give it, with the sentence: the same words, figures and checks but the first. */
  type Result = { status: string; text?: string; message?: string; checks: Array<{ reason: string }>; facts: unknown[]; history?: Record<string, unknown> };
  const expectAloneWithSentence = (result: Result, fromAlone: Result) => {
    const { startsAfterGap, ...history } = (result.history ?? {}) as Record<string, unknown>;
    expect(startsAfterGap ?? (result.history ? 'missing' : undefined)).toEqual(result.history ? { period: '2022-11-01', label: '2022-11-01', noRow: 304, notRead: 31, sentence: SENTENCE } : undefined);
    expect(result.status).toBe(fromAlone.status);
    if (result.text !== undefined) expect(result.text).toBe(`${fromAlone.text} ${SENTENCE}`);
    if (result.message !== undefined) expect(result.message).toBe(`${fromAlone.message} ${SENTENCE}`);
    expect(result.history ? history : undefined).toEqual(fromAlone.history);
    expect(result.checks.slice(1)).toEqual(fromAlone.checks.slice(1));
    expect(result.checks[0]!.reason).toBe(FIRST_CHECK(fromAlone.checks[0]!.reason.replace(/, none missing$/, '')));
    expect(result.facts).toEqual([...fromAlone.facts, { factId: 'f-history-start', kind: 'series_history_start', values: { noRowPeriods: 304, notReadPeriods: 31 }, details: { start: '2022-11-01', grain: 'day' } }]);
    // The sentence is built from its own computed fact, so the narration check accepts it; an answer whose own words
    // pass the check still passes with it.
    const verify = (text: string, facts: unknown[]) => verifyAskNarration({ text, factSet: { factSetId: 'series', facts: facts as never } });
    expect(verify(SENTENCE, result.facts.slice(-1))).toEqual({ ok: true, failures: [], unverified: [] });
    if (result.text !== undefined && fromAlone.text !== undefined && verify(fromAlone.text, fromAlone.facts).ok) expect(verify(result.text, result.facts).ok).toBe(true);
  };

  it('a forecast reads November and December 2022 and says where its history starts', () => {
    // Up to 18 December the history answers: the same forecast as from the two months alone, plus the sentence.
    const before = forecastSeries(cut(table, '2022-12-18'));
    if (before.status !== 'answered') throw new Error(before.message);
    expect(before.text).toBe('Cancelled flights in 2022-12-19: about 100 (most likely between 0 and 300, an 80% range). In 29 of the last 32 days tested, the actual value fell inside a range this wide. This method missed by 131.8% on average, against 143.2% for the same period last season. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level. The history starts on 2022-11-01: the 304 days before it have no rows.');
    expect(before.history).toMatchObject({ from: '2022-11-01', to: '2022-12-18', points: 48 });
    expectAloneWithSentence(before, forecastSeries(cut(alone, '2022-12-18')) as Result);
    // Through December the storm is too recent to forecast from: refused as the two months alone are, with the sentence.
    const december = forecastSeries({ ...table, horizon: 7 });
    expect(december).toMatchObject({ status: 'refused', reason: 'recent_level_shift' });
    expectAloneWithSentence(december as Result, forecastSeries({ ...alone, horizon: 7 }) as Result);
  });

  it('"since when" reads the same stretch', () => {
    const result = sinceWhen(table);
    expect(result).toMatchObject({ status: 'refused', reason: 'noisy' });
    expectAloneWithSentence(result as Result, sinceWhen(alone) as Result);
  });

  it('27 December 2022 "unusual": answered as from the two months alone, plus the sentence', () => {
    const result = checkUnusual({ ...table, target: '2022-12-27' });
    if (result.status !== 'checked') throw new Error(result.message);
    expect(result.text).toMatch(/^Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days \(0 to 2,000, a 99% range\)\. A range built this way held for 35 of the 42 earlier days checked\./);
    expect(result.history).toMatchObject({ from: '2022-11-01', to: '2022-12-26', points: 56, tested: 42, held: 35 });
    expectAloneWithSentence(result, checkUnusual({ ...alone, target: '2022-12-27' }) as Result);
    // A history start before the stretch read is where the stretch starts.
    const asked = checkUnusual({ ...table, target: '2022-12-27', historyFrom: '2021-12-01' });
    expect(asked.status === 'checked' && asked.text).toBe(result.text);
  });

  it('the December window scan checks the same days as the two months alone: 28, with the storm days found', () => {
    const scan = scanUnusualWindow({ ...table, from: '2022-12-01', to: '2023-01-01' });
    if (scan.status !== 'checked') throw new Error(scan.message);
    expect([scan.scanned, scan.notChecked, scan.standOut.map((point) => point.period)]).toEqual([28, 3, ['2022-12-22', '2022-12-23', '2022-12-24', '2022-12-25', '2022-12-26', '2022-12-27']]);
    expect(scan.history).toMatchObject({ from: '2022-11-01', to: '2022-12-31', points: 61 });
    expectAloneWithSentence(scan, scanUnusualWindow({ ...alone, from: '2022-12-01', to: '2023-01-01' }) as Result);
  });

  it('a long gap that runs to the end of the history still refuses: there is no row after it to read', () => {
    expect(forecastSeries({ ...table, points: december2021 })).toMatchObject({ status: 'refused', reason: 'invalid_series', message: '365 days inside the series have no value (the first is 2022-01-01)' });
    expect(checkUnusual({ ...table, points: december2021 })).toMatchObject({ status: 'refused', message: '365 days inside the series have no value (the first is 2022-01-01)' });
  });

  it('a day, or a window, wholly before the history read is said plainly, never as a period the series lacks', () => {
    // Main never let this reach a person: Ask passed only a day the series held. The days before the gap are not read.
    const day = checkUnusual({ ...table, target: '2021-12-15' });
    expect(day).toMatchObject({ status: 'refused', reason: 'invalid_series', message: `2021-12-15 is before the history read here. ${SENTENCE}` });
    const december = scanUnusualWindow({ ...table, from: '2021-12-01', to: '2022-01-01' });
    expect(december).toMatchObject({ status: 'refused', reason: 'invalid_series', message: `The days from 2021-12-01 to 2021-12-31 are before the history read here. ${SENTENCE}` });
    expect(scanUnusualWindow({ ...table, from: '2021-12-15', to: '2021-12-16' })).toMatchObject({ status: 'refused', message: `2021-12-15 is before the history read here. ${SENTENCE}` });
    // A window that reaches into the history read checks its days there: as the two months alone, plus the sentence.
    const reaching = scanUnusualWindow({ ...table, from: '2022-10-01', to: '2023-01-01' });
    expect(reaching).toMatchObject({ status: 'checked', scanned: 44 });
    expectAloneWithSentence(reaching as never, scanUnusualWindow({ ...alone, from: '2022-10-01', to: '2023-01-01' }) as never);
  });

  it('too little after the gap: the floor\'s refusal, and where the history starts', () => {
    const short = { ...table, points: [...december2021, ...points.filter((point) => point.period >= '2022-12-25')] };
    expect(forecastSeries(short)).toMatchObject({
      status: 'refused', reason: 'short_history',
      message: 'The history holds 7 days (1 full season of 7); this needs at least 12 points and 2 full seasons, 14 days. The history starts on 2022-12-25: the 358 days before it have no rows.',
    });
    expect(sinceWhen(short)).toMatchObject({ status: 'refused', reason: 'short_history', message: expect.stringMatching(/ The history starts on 2022-12-25: the 358 days before it have no rows\.$/) });
  });

  it('a metric that does not add up starts after the gap too; a day with no row after it still refuses', () => {
    const ratio = { ...table, gaps: 'refuse' as const };
    const result = checkUnusual({ ...ratio, target: '2022-12-27' });
    if (result.status !== 'checked') throw new Error(result.message);
    expectAloneWithSentence(result, checkUnusual({ ...alone, gaps: 'refuse', target: '2022-12-27' }) as Result);
    expect(checkUnusual({ ...ratio, points: ratio.points.filter((point) => point.period !== '2022-12-05'), target: '2022-12-27' })).toMatchObject({
      status: 'refused', reason: 'invalid_series', message: '1 day inside the series have no value (the first is 2022-12-05). The history starts on 2022-11-01: the 304 days before it have no rows.',
    });
  });

  it('"since when" answers from the stretch after a long gap, on months', () => {
    const month = (index: number) => new Date(Date.UTC(2015, index, 1)).toISOString().slice(0, 10);
    const level = (index: number) => (index >= 66 ? 1_400 : 1_000) + [40, -30, 20, 10, 50, -60, 30, -20, 0, 25, -15, 5][index % 12]! + ((index * 7919) % 23) - 11;
    // 2015 and 2016, no row in 2017, then 2018 to 2021, with the level up from July 2020.
    const kept = [...Array.from({ length: 24 }, (_, index) => index), ...Array.from({ length: 48 }, (_, index) => 36 + index)];
    const series = (indexes: number[]): SeriesInputV1 => ({ grain: 'month', gaps: 'zero', label: 'orders', points: indexes.map((index) => ({ period: month(index), value: level(index) })) });
    const result = sinceWhen(series(kept));
    if (result.status !== 'checked') throw new Error(result.message);
    expect(result.shift?.label).toBe('July 2020');
    expect(result.text.endsWith(' The history starts in January 2018: the 12 months before it have no rows.')).toBe(true);
    expect(result.history).toMatchObject({ from: '2018-01-01', points: 48 });
    const fromAlone = sinceWhen(series(kept.slice(24)));
    expect(fromAlone.status === 'checked' && `${fromAlone.text} The history starts in January 2018: the 12 months before it have no rows.`).toBe(result.text);
    expect(verifyAskNarration({ text: result.text, factSet: { factSetId: 'since', facts: result.facts } })).toEqual({ ok: true, failures: [], unverified: [] });
  });

  it('a week with no row inside the 56 days counts as seven zero days, as before #482: shorter than four weeks, so not a long gap', () => {
    const days = { points, grain: 'day' as const, gaps: 'zero' as const, label: 'cancelled flights', end: '2023-01-01' };
    const week = { ...days, points: points.filter((point) => !(point.period >= '2022-12-05' && point.period < '2022-12-12')) };
    const result = checkUnusual({ ...week, target: '2022-12-27' });
    if (result.status !== 'checked') throw new Error(result.message);
    expect([result.text, result.history, result.checks.map((check) => check.reason)]).toEqual([
      'Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days (0 to 2,000, a 99% range). A range built this way held for 35 of the 42 earlier days checked. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level.',
      { from: '2022-11-01', to: '2022-12-26', points: 56, seasonLength: 7, tested: 42, held: 35 },
      ['61 days from 2022-11-01 to 2022-12-31; 7 with no rows counted as zero', '56 days (8 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days', '7 of 56 days are zero', 'the level wanders from one day to the next (its changes do not pull back as steady noise does: -0.16, where steady noise gives about -0.5), so a test for one clear change in level does not apply', "the history's typical spread is measured from 56 days", 'a range built this way held for 35 of 42 earlier days'],
    ]);
    // A metric that does not add up still refuses the week.
    expect(checkUnusual({ ...week, gaps: 'refuse', target: '2022-12-27' })).toMatchObject({ status: 'refused', reason: 'invalid_series', message: '7 days inside the series have no value (the first is 2022-12-05)' });
  });

  it('a history with no full season with no row gives exactly the answer main gives (forecast, since when, one period, a window)', () => {
    // Main's output on the same data, captured by running main's code (4a0749bba): the words, the counts and every check.
    const days = { points, grain: 'day' as const, gaps: 'zero' as const, label: 'cancelled flights', end: '2023-01-01' };
    const pick = (result: ReturnType<typeof checkUnusual>) => result.status === 'checked' ? [result.text, result.history, result.checks.map((check) => check.reason)] : result.message;
    expect(pick(checkUnusual({ ...days, target: '2022-12-27' }))).toEqual(["Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days (0 to 2,000, a 99% range). A range built this way held for 35 of the 42 earlier days checked. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level.", {"from": "2022-11-01", "to": "2022-12-26", "points": 56, "seasonLength": 7, "tested": 42, "held": 35}, ["61 days from 2022-11-01 to 2022-12-31, none missing", "56 days (8 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days", "no days are zero", "the level wanders from one day to the next (its changes do not pull back as steady noise does: -0.17, where steady noise gives about -0.5), so a test for one clear change in level does not apply", "the history's typical spread is measured from 56 days", "a range built this way held for 35 of 42 earlier days"]]);
    // Six days with no row inside the 56 days: counted as zero, as on main.
    const six = { ...days, points: points.filter((point) => !(point.period >= '2022-12-05' && point.period < '2022-12-11')) };
    expect(pick(checkUnusual({ ...six, target: '2022-12-27' }))).toEqual(["Cancelled flights in 2022-12-27 was 3,147, above the range expected from the last 56 days (0 to 2,000, a 99% range). A range built this way held for 35 of the 42 earlier days checked. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level.", {"from": "2022-11-01", "to": "2022-12-26", "points": 56, "seasonLength": 7, "tested": 42, "held": 35}, ["61 days from 2022-11-01 to 2022-12-31; 6 with no rows counted as zero", "56 days (8 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days", "6 of 56 days are zero", "the level wanders from one day to the next (its changes do not pull back as steady noise does: -0.17, where steady noise gives about -0.5), so a test for one clear change in level does not apply", "the history's typical spread is measured from 56 days", "a range built this way held for 35 of 42 earlier days"]]);
    // Forecast and "since when" on the same days: main's words and checks.
    const said = (result: { status: string; message?: string; text?: string; checks: Array<{ reason: string }> }) => [result.status === 'refused' ? result.message : result.text, result.checks.map((check) => check.reason)];
    expect([
      said(forecastSeries({ ...days, horizon: 7 })),
      said(forecastSeries({ ...days, points: points.filter((point) => point.period <= '2022-12-18'), end: undefined })),
      said(sinceWhen(days)),
    ]).toEqual([["The level of cancelled flights shifted around 2022-12-22, and the 10 days since are too few to forecast from. The history holds 10 days (1 full season of 7); this needs at least 12 points and 2 full seasons, 14 days.",["61 days from 2022-11-01 to 2022-12-31, none missing","61 days (8 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days","no days are zero","the level shifted around 2022-12-22, leaving 10 days since"]],["Cancelled flights in 2022-12-19: about 100 (most likely between 0 and 300, an 80% range). In 29 of the last 32 days tested, the actual value fell inside a range this wide. This method missed by 131.8% on average, against 143.2% for the same period last season. The level of cancelled flights wanders from one day to the next, so this could not check for one clear change in level.",["48 days from 2022-11-01 to 2022-12-18, none missing","48 days (6 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days","no days are zero","the level wanders from one day to the next (its changes do not pull back as steady noise does: 0.1, where steady noise gives about -0.5), so a test for one clear change in level does not apply","1 day ahead from 48 days of history","36 origins tested, each forecasting 1 day ahead from the history before it","Holt-Winters smoothing (additive season) missed by 0.71 times the typical change from one season to the next, against 0.77 times the typical change from one season to the next for the same period last season","the 80% range of Holt-Winters smoothing (additive season) held 29 of 32 times in the test"]],["Cancelled flights moves so much from one day to the next (113% of its typical level) that a shift in its level cannot be told from noise.",["61 days from 2022-11-01 to 2022-12-31, none missing","61 days (8 full seasons of 7); needs at least 12 points and 2 full seasons, 14 days","the typical move from one day to the next is 113% of the typical level (more than 50%)"]]]);
    const scan = scanUnusualWindow({ ...days, from: '2022-12-01', to: '2023-01-01' });
    expect(scan.status === 'checked' && [scan.text, scan.scanned, scan.notChecked, scan.checks.map((check) => check.reason)]).toEqual(["Checked 28 days of cancelled flights, 2022-12-01 to 2022-12-31, each against the 99% range its own history expects, correcting for the 28 checks. 6 stand out: 2022-12-22 (2,492, above 0 to 600); 2022-12-23 (5,281, above 0 to 500); 2022-12-24 (3,232, above 0 to 700); 2022-12-25 (3,171, above 0 to 600); 2022-12-26 (4,014, above 0 to 600); 2022-12-27 (3,147, above 0 to 2,000). 3 days could not be checked: The level of cancelled flights shifted around 2022-12-22, so the history before it no longer describes the series. Start the history on 2022-12-22 to compare with the days since.", 28, 3, ["61 days from 2022-11-01 to 2022-12-31, none missing", "28 days in the window checked against their own history at a 99% range, corrected for 28 checks (Benjamini-Hochberg, 1% false findings); 3 could not be checked (The level of cancelled flights shifted around 2022-12-22, so the history before it no longer describes the series. Start the history on 2022-12-22 to compare with the days since.)"]]);
  });
});
