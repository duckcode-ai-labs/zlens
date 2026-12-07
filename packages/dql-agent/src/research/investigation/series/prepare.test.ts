import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../../../analytical-execution-graph.js';
import { historyFloor, intermittency, prepareSeries } from './prepare.js';
import { conformalHalfWidth, formatFigure, minErrorsForLevel, roundTo, roundingStep } from './stats.js';

describe('a series as whole, equal periods', () => {
  it('orders the periods, reads numbers however the pipeline wrote them, and labels each period', () => {
    const result = prepareSeries({
      grain: 'month', label: 'revenue',
      points: [
        { period: '2026-03-01', value: '30.5' },
        { period: new Date(Date.UTC(2026, 0, 1)), value: 10 },
        { period: '2026-02-01T00:00:00Z', value: parseExactDecimal('20.25')! },
      ],
    });
    expect(result.ok && result.series.values).toEqual([10, 20.25, 30.5]);
    expect(result.ok && result.series.points.map((point) => point.label)).toEqual(['January 2026', 'February 2026', 'March 2026']);
    expect(result.ok && result.series.seasonLength).toBe(12);
  });

  it('refuses a period that is not the first day of its bucket, a repeated period, or a gap', () => {
    expect(prepareSeries({ grain: 'month', points: [{ period: '2026-01-15', value: 1 }] })).toMatchObject({ ok: false, refusal: { reason: 'invalid_series' } });
    expect(prepareSeries({ grain: 'month', points: [{ period: '2026-01-01', value: 1 }, { period: '2026-01-01', value: 2 }] })).toMatchObject({ ok: false });
    const gap = prepareSeries({ grain: 'week', points: [{ period: '2026-01-05', value: 1 }, { period: '2026-01-19', value: 2 }] });
    expect(gap.ok === false && gap.refusal.message).toBe('1 week inside the series have no value (the first is the week of 2026-01-12)');
  });

  it('counts a gap as zero only when told the metric adds up, and drops empty periods at the ends', () => {
    const result = prepareSeries({
      grain: 'quarter', gaps: 'zero',
      points: [{ period: '2025-01-01', value: null }, { period: '2025-04-01', value: 4 }, { period: '2025-10-01', value: 6 }, { period: '2026-01-01', value: undefined }],
    });
    expect(result.ok && result.series.values).toEqual([4, 0, 6]);
    expect(result.ok && result.series.zeroFilled).toBe(1);
    expect(result.ok && result.series.points.map((point) => point.label)).toEqual(['Q2 2025', 'Q3 2025', 'Q4 2025']);
  });

  it('B20 and the long-gap rule: a full season with no row is no data, never a season of zeros; a shorter run still counts as zero', () => {
    // A table with December 2021 and November to December 2022 only (Snowflake re-test 1): ten months with no row.
    const days = (from: string, to: string) => {
      const out: Array<{ period: string; value: number }> = [];
      for (let at = Date.parse(`${from}T00:00:00Z`); at <= Date.parse(`${to}T00:00:00Z`); at += 86_400_000) out.push({ period: new Date(at).toISOString().slice(0, 10), value: 18_000 });
      return out;
    };
    // The long-gap rule: the series is read from the first period after the run, and nothing before it is read.
    const skipped = prepareSeries({ grain: 'day', gaps: 'zero', label: 'flight count', points: [...days('2021-12-01', '2021-12-31'), ...days('2022-11-01', '2022-12-22')] });
    if (!skipped.ok) throw new Error(skipped.refusal.message);
    expect(skipped.series.points.length).toBe(52);
    expect(skipped.series.points[0]!.period).toBe('2022-11-01');
    expect(skipped.series.zeroFilled).toBe(0);
    expect(skipped.series.startsAfterGap).toEqual({ period: '2022-11-01', label: '2022-11-01', noRow: 304, notRead: 31, sentence: 'The history starts on 2022-11-01: the 304 days before it have no rows.' });
    expect(skipped.checks[0]!.reason).toBe('52 days from 2022-11-01 to 2022-12-22, none missing; the history starts on 2022-11-01: the 304 days before it have no rows, and the 31 days before those are not read');
    // A week is a full season of days: 7 days with no row in a row is no data, so the series starts after them.
    const week = prepareSeries({ grain: 'day', gaps: 'zero', points: [...days('2022-11-01', '2022-11-10'), ...days('2022-11-18', '2022-11-30')] });
    expect(week.ok && [week.series.points.length, week.series.startsAfterGap?.sentence]).toEqual([13, 'The history starts on 2022-11-18: the 7 days before it have no rows.']);
    // Two such runs: the series starts after the last; a short run after it still counts as zero.
    const twice = prepareSeries({ grain: 'day', gaps: 'zero', points: [...days('2022-10-01', '2022-10-05'), ...days('2022-10-20', '2022-10-31'), ...days('2022-11-08', '2022-11-20'), ...days('2022-11-23', '2022-11-30')] });
    expect(twice.ok && [twice.series.points[0]!.period, twice.series.zeroFilled, twice.series.startsAfterGap?.noRow, twice.series.startsAfterGap?.notRead]).toEqual(['2022-11-08', 2, 7, 31]);
    // Six days, and two short runs: counted as zero, as before.
    const short = prepareSeries({ grain: 'day', gaps: 'zero', points: [...days('2022-11-01', '2022-11-10'), ...days('2022-11-17', '2022-11-20'), ...days('2022-11-23', '2022-11-30')] });
    expect(short.ok && short.series.zeroFilled).toBe(8);
    expect(short.ok && short.checks[0]!.reason).toBe('30 days from 2022-11-01 to 2022-11-30; 8 with no rows counted as zero');
    // Months: a run one month short of a season (11) still counts as zero; a run of a full season (12) is no data.
    const months = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({ period: new Date(Date.UTC(2015, from + index, 1)).toISOString().slice(0, 10), value: 1_000 }));
    const elevenMonths = prepareSeries({ grain: 'month', gaps: 'zero', points: [...months(0, 24), ...months(35, 24)] });
    expect(elevenMonths.ok && elevenMonths.series.zeroFilled).toBe(11);
    const twelveMonths = prepareSeries({ grain: 'month', gaps: 'zero', points: [...months(0, 24), ...months(36, 24)] });
    expect(twelveMonths.ok && [twelveMonths.series.points.length, twelveMonths.series.startsAfterGap?.sentence]).toEqual([24, 'The history starts in January 2018: the 12 months before it have no rows.']);
    // Years: a season is one year, so one year with no row is a long gap, said in the singular.
    const years = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({ period: `${from + index}-01-01`, value: 1_000 + index }));
    const oneYear = prepareSeries({ grain: 'year', gaps: 'zero', points: [...years(2000, 1), ...years(2002, 14)] });
    expect(oneYear.ok && [oneYear.series.startsAfterGap?.sentence, oneYear.checks[0]!.reason]).toEqual([
      'The history starts in 2002: the 1 year before it has no rows.',
      '14 years from 2002 to 2015, none missing; the history starts in 2002: the 1 year before it has no rows, and the 1 year before those is not read',
    ]);
  });

  it('B20: with a known end, a period with no row before it is a gap like any other; without one, the series ends at its last value', () => {
    const months = Array.from({ length: 30 }, (_, index) => ({ period: new Date(Date.UTC(2020, index, 1)).toISOString().slice(0, 10), value: 1_000 }));
    // Rows through June 2022; the history read ends before August 2022: July had no row.
    const ended = prepareSeries({ grain: 'month', gaps: 'zero', end: '2022-08-01', points: months });
    expect(ended.ok && ended.series.points.slice(-2)).toEqual([{ period: '2022-06-01', label: 'June 2022', value: 1_000 }, { period: '2022-07-01', label: 'July 2022', value: 0 }]);
    expect(ended.ok && ended.checks[0]!.reason).toBe('31 months from January 2020 to July 2022; 1 with no rows counted as zero');
    // A full season with no row before the end is no data.
    const silent = prepareSeries({ grain: 'month', gaps: 'zero', end: '2023-07-01', points: months });
    expect(silent.ok === false && silent.refusal.message).toBe('12 months inside the series have no value (the first is July 2022)');
    // No end (an App tile, a notebook cell, a monitor): the series ends at its last value, as before.
    const tile = prepareSeries({ grain: 'month', gaps: 'zero', points: months });
    expect(tile.ok && tile.series.points.length).toBe(30);
  });

  it('the long-gap rule for a metric that does not add up: the same start; a gap after it still refuses, and says where the history starts', () => {
    const days = (from: string, to: string) => {
      const out: Array<{ period: string; value: number }> = [];
      for (let at = Date.parse(`${from}T00:00:00Z`); at <= Date.parse(`${to}T00:00:00Z`); at += 86_400_000) out.push({ period: new Date(at).toISOString().slice(0, 10), value: 18_000 });
      return out;
    };
    const after = prepareSeries({ grain: 'day', gaps: 'refuse', points: [...days('2021-12-01', '2021-12-31'), ...days('2022-11-01', '2022-12-22')] });
    expect(after.ok && [after.series.points.length, after.series.startsAfterGap?.sentence]).toEqual([52, 'The history starts on 2022-11-01: the 304 days before it have no rows.']);
    const holed = prepareSeries({ grain: 'day', gaps: 'refuse', points: [...days('2021-12-01', '2021-12-31'), ...days('2022-11-01', '2022-11-10'), ...days('2022-11-13', '2022-12-22')] });
    expect(holed).toMatchObject({ ok: false, refusal: { reason: 'invalid_series', message: '2 days inside the series have no value (the first is 2022-11-11). The history starts on 2022-11-01: the 304 days before it have no rows.' } });
    expect(holed.ok === false && holed.refusal.facts.map((fact) => fact.kind)).toEqual(['series_refusal', 'series_history_start']);
    // With no long gap, any gap still refuses with main's sentence alone.
    expect(prepareSeries({ grain: 'day', gaps: 'refuse', points: [...days('2022-11-01', '2022-11-10'), ...days('2022-11-13', '2022-12-22')] })).toMatchObject({ ok: false, refusal: { message: '2 days inside the series have no value (the first is 2022-11-11)' } });
  });

  it('the floors are 12 points and 2 full seasons', () => {
    expect(historyFloor(12, 1, 'year').ok).toBe(true);
    expect(historyFloor(11, 1, 'year').ok).toBe(false);
    expect(historyFloor(23, 12, 'month').ok).toBe(false);
    expect(historyFloor(24, 12, 'month').ok).toBe(true);
    expect(historyFloor(13, 4, 'quarter').ok).toBe(true);
    expect(historyFloor(103, 52, 'week').ok).toBe(false);
  });

  it('a series is intermittent when on average more than 1.32 periods pass per non-zero value', () => {
    // 8 periods, 7 non-zero: 1.14 periods each. 8 periods, 6 non-zero: 1.33.
    expect(intermittency([1, 0, 1, 1, 1, 1, 1, 1], 'day').intermittent).toBe(false);
    expect(intermittency([1, 0, 1, 1, 0, 1, 1, 1], 'day').intermittent).toBe(true);
    expect(intermittency([1, 0, 0, 1, 0, 1, 0, 0], 'day').intermittent).toBe(true);
    expect(intermittency([0, 0, 0], 'day').intermittent).toBe(true);
  });
});

describe('ranges and rounding', () => {
  it('cuts a range at the ceil((k + 1) level)-th smallest past error, and needs enough errors for the level', () => {
    expect(conformalHalfWidth([5, 1, 4, 2, 3], 0.8)).toBe(5);
    expect(conformalHalfWidth([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.8)).toBe(9);
    expect(conformalHalfWidth([1, 2, 3], 0.8)).toBeUndefined();
    expect(minErrorsForLevel(0.8)).toBe(4);
    expect(minErrorsForLevel(0.95)).toBe(19);
  });

  it('rounds a figure to the power of ten at or below its half-width: plus or minus 312 is stated to the hundred', () => {
    expect(roundingStep(312)).toBe(100);
    expect(roundingStep(100)).toBe(100);
    expect(roundingStep(99.9)).toBe(10);
    expect(roundingStep(0.04)).toBe(0.01);
    expect(roundingStep(0)).toBeUndefined();
    expect(roundTo(4217.36, 100)).toBe(4200);
    expect(roundTo(0.1 + 0.2, 0.1)).toBe(0.3);
    expect(formatFigure(4200, 100)).toBe('4,200');
    expect(formatFigure(4.9, 0.1)).toBe('4.9');
    expect(formatFigure(-1200, 100)).toBe('-1,200');
  });
});
