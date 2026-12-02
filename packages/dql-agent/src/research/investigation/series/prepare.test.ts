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
