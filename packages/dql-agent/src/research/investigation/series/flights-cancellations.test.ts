import { describe, expect, it } from 'vitest';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import { forecastSeries } from './forecast.js';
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
