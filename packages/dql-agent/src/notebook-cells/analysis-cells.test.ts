import { breakdownWordingAllowed } from '@zlens/core';
import { describe, expect, it } from 'vitest';
import { foldBreakdownCell, foldForecastCell, type BreakdownCellAnsweredV1, type BreakdownCellPeriodsV1 } from './analysis-cells.js';

const periods: BreakdownCellPeriodsV1 = {
  grain: 'month',
  comparisonKind: 'previous_period',
  current: { start: '2026-11-01', end: '2026-12-01', label: 'November 2026' },
  comparison: { start: '2026-10-01', end: '2026-11-01', label: 'October 2026' },
  yearEarlier: {
    current: { start: '2025-11-01', end: '2025-12-01', label: 'November 2025' },
    comparison: { start: '2025-10-01', end: '2025-11-01', label: 'October 2025' },
  },
};
const today = new Date('2026-12-03T12:00:00Z');
const coverage = { first_day: '2023-12-01', last_day: '2026-12-02', row_count: 6600 };
const totals = [
  { period: 'comparison', value: 1000, row_count: 186, days_with_data: 31 },
  { period: 'current', value: 900, row_count: 180, days_with_data: 30 },
  { period: 'comparison_year_earlier', value: 950, row_count: 186, days_with_data: 31 },
  { period: 'current_year_earlier', value: 969, row_count: 180, days_with_data: 30 },
];
const region = [
  { member: 'EMEA', current_value: 300, comparison_value: 420 },
  { member: 'AMER', current_value: 450, comparison_value: 440 },
  { member: null, current_value: 150, comparison_value: 140 },
];

const breakdown = (overrides: Partial<Parameters<typeof foldBreakdownCell>[0]> = {}) => foldBreakdownCell({
  measure: { label: 'Revenue', kind: 'sum' },
  periods,
  coverage,
  totals,
  dimensions: [{ field: 'region', label: 'Region', statementId: 'segments-1', rows: region, rowCount: 3 }],
  today,
  ...overrides,
});

describe('a breakdown cell from its statements (advanced analytics, notebook cells)', () => {
  it('parts add up and both periods are complete: Exact breakdown with its fixed sentence, with "accounts for" and no cause', () => {
    const result = breakdown() as BreakdownCellAnsweredV1;
    expect(result.status).toBe('answered');
    expect(result.line).toEqual({ id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' });
    expect(result.headline).toEqual({ current: '900', prior: '1000', delta: '-100', percentDelta: '-10' });
    expect(result.checks.map((check) => [check.id, check.passed, check.required])).toEqual([
      ['adds_up', true, true], ['periods_complete', true, true], ['year_earlier', true, false],
    ]);
    expect(result.checks[2]!.text).toBe('The same periods a year earlier (October 2025 to November 2025) moved +2%.');
    const segments = result.dimensions[0]!.segments;
    expect(segments.map((segment) => [segment.label, segment.delta, segment.share, segment.role])).toEqual([
      ['EMEA', '-120', '1.2', 'driver'], ['(not set)', '10', '-0.1', 'offset'], ['AMER', '10', '-0.1', 'offset'],
    ]);
    expect(result.summary).toEqual([
      'Revenue fell 100 (10%) from October 2026 to November 2026, from 1,000 to 900.',
      'By region, EMEA accounts for 120 of the fall (120%).',
    ]);
    for (const sentence of result.summary) expect(breakdownWordingAllowed(sentence)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/because|due to|driven by|caused by/i);
  });

  it('segments that do not add up to the period totals withhold the line and say so', () => {
    const result = breakdown({ dimensions: [{ field: 'region', label: 'Region', statementId: 'segments-1', rows: region.slice(0, 2), rowCount: 2 }] }) as BreakdownCellAnsweredV1;
    expect(result.line).toBeUndefined();
    expect(result.withheld).toBe('By Region, the parts do not add up to the period totals exactly.');
    expect(result.checks[0]).toMatchObject({ id: 'adds_up', passed: false });
  });

  it('more segments than the notebook reads: not checked, so no line', () => {
    const rows = Array.from({ length: 501 }, (_, at) => ({ member: `m${at}`, current_value: 1, comparison_value: 1 }));
    const result = breakdown({ dimensions: [{ field: 'sku', label: 'Sku', statementId: 'segments-1', rows, rowCount: 501 }] }) as BreakdownCellAnsweredV1;
    expect(result.dimensions[0]!.cut).toBe(true);
    expect(result.dimensions[0]!.segments).toHaveLength(500);
    expect(result.dimensions[0]!.addsUp).toBeUndefined();
    expect(result.line).toBeUndefined();
    expect(result.withheld).toContain('more than 500 segments');
  });

  it('a period still running, or data that stops early, is not complete: no line', () => {
    const running = breakdown({ today: new Date('2026-11-20T00:00:00Z') }) as BreakdownCellAnsweredV1;
    expect(running.line).toBeUndefined();
    expect(running.withheld).toBe('November 2026 and October 2026 cannot be compared exactly. November 2026 is still running (today is 20 Nov 2026).');
    const stops = breakdown({ coverage: { ...coverage, last_day: '2026-11-20' } }) as BreakdownCellAnsweredV1;
    expect(stops.checks.find((check) => check.id === 'periods_complete')).toMatchObject({ passed: false, text: 'The data runs only through 20 Nov 2026, before November 2026 ends.' });
    const thin = breakdown({ totals: totals.map((row) => (row.period === 'current' ? { ...row, days_with_data: 18 } : row)) }) as BreakdownCellAnsweredV1;
    expect(thin.checks.find((check) => check.id === 'periods_complete')?.text).toBe('November 2026 has data on 60% of its days against 100% for October 2026.');
    expect(thin.line).toBeUndefined();
  });

  it('a period with no rows is Not in this data, with the reason', () => {
    const result = breakdown({ totals: totals.filter((row) => row.period !== 'current') });
    expect(result).toMatchObject({ status: 'refused', message: 'There is no revenue in November 2026 in this source, so there is no change to split.' });
  });

  it('a rate splits into mix and rate, which add up to the change exactly', () => {
    const result = foldBreakdownCell({
      measure: { label: 'Discount rate', kind: 'rate', unit: { kind: 'percent' } },
      periods,
      coverage,
      totals: [
        { period: 'comparison', numerator: 40, denominator: 100, row_count: 100, days_with_data: 31 },
        { period: 'current', numerator: 30, denominator: 100, row_count: 100, days_with_data: 30 },
      ],
      dimensions: [{
        field: 'channel', label: 'Channel', statementId: 'segments-1', rowCount: 2,
        rows: [
          { member: 'web', current_numerator: 10, current_denominator: 60, comparison_numerator: 10, comparison_denominator: 40 },
          { member: 'store', current_numerator: 20, current_denominator: 40, comparison_numerator: 30, comparison_denominator: 60 },
        ],
      }],
      today,
    }) as BreakdownCellAnsweredV1;
    expect(result.line?.id).toBe('exact_breakdown');
    const split = result.dimensions[0]!.mixRate!;
    expect(Number(split.mix) + Number(split.rate)).toBeCloseTo(Number(split.change), 12);
    expect(Number(split.change)).toBeCloseTo(-0.1, 12);
    expect(result.summary[0]).toBe('Discount rate fell 10 points from October 2026 to November 2026, from 40% to 30%.');
    expect(result.summary[1]).toMatch(/^By channel, the mix of segments accounts for −\d.* points and the segments' own rates for −\d.* points\.$/);
  });
});

describe('a forecast cell is the forecast engine\'s answer, never Certified', () => {
  const months = (count: number, value: (at: number) => number) => Array.from({ length: count }, (_, at) => {
    const date = new Date(Date.UTC(2026, 10 - at, 1));
    return { period: date.toISOString().slice(0, 10), value: value(count - at) };
  });

  it('answers with the line the backtest chose and the range in the same sentence', () => {
    const rows = months(36, (at) => 1000 + 10 * at + 150 * Math.sin((2 * Math.PI * at) / 12));
    const result = foldForecastCell({ measure: { field: 'amount', label: 'Amount' }, grain: 'month', horizon: 2, level: 0.8, additive: true, rate: false, rows, today });
    expect(result.status).toBe('answered');
    if (result.status !== 'answered') return;
    expect(['forecast_backtested', 'baseline_forecast']).toContain(result.line.id);
    expect(result.points).toHaveLength(2);
    expect(result.points[0]!.label).toBe('December 2026');
    expect(JSON.stringify(result)).not.toMatch(/certified/i);
  });

  it('a short history is refused with the engine\'s plain reason', () => {
    const result = foldForecastCell({ measure: { field: 'amount', label: 'Amount' }, grain: 'month', horizon: 1, level: 0.8, additive: true, rate: false, rows: months(10, () => 100), today });
    expect(result.status).toBe('refused');
    if (result.status === 'refused') expect(result.message).toContain('needs at least 12 points');
  });

  it('a rate forecasts numerator over denominator, and a missing period is refused rather than read as zero', () => {
    const rows = months(30, (at) => at).map((row, at) => ({ period: row.period, numerator: 30 + (at % 12), denominator: 100 }));
    const answered = foldForecastCell({ measure: { field: 'discounted', label: 'Discount rate' }, grain: 'month', horizon: 1, level: 0.8, additive: false, rate: true, rows, today, unit: { kind: 'percent' } });
    expect(answered.history.every((point) => point.value > 0.29 && point.value < 0.42)).toBe(true);
    const gap = foldForecastCell({ measure: { field: 'discounted', label: 'Discount rate' }, grain: 'month', horizon: 1, level: 0.8, additive: false, rate: true, rows: rows.filter((_, at) => at !== 5), today });
    expect(gap.status).toBe('refused');
  });

  it('a measure that does not add up but is not a rate (a distinct count) reads its one value column, and a gap is refused, never zero', () => {
    // A metric source returns `period` and `value` whatever its type: a distinct count of orders by day, the last 400 days.
    const days = Array.from({ length: 400 }, (_, at) => {
      const date = new Date(Date.UTC(2025, 5, 29 - at));
      return { period: date.toISOString().slice(0, 10), value: 40 + 6 * date.getUTCDay() + (at % 3) };
    });
    const dayToday = new Date(Date.UTC(2025, 5, 30));
    const answered = foldForecastCell({ measure: { field: 'orders', label: 'Orders' }, grain: 'day', horizon: 7, level: 0.8, additive: false, rate: false, rows: days, today: dayToday });
    expect(answered.status).toBe('answered');
    if (answered.status !== 'answered') return;
    expect(answered.history).toHaveLength(400);
    expect(answered.history.at(-1)!.period).toBe('2025-06-29');
    expect(answered.points).toHaveLength(7);
    expect(answered.points[0]!.period).toBe('2025-06-30');
    // A distinct count over a day with no rows is unknown, not zero: the gap is refused.
    const gap = foldForecastCell({ measure: { field: 'orders', label: 'Orders' }, grain: 'day', horizon: 7, level: 0.8, additive: false, rate: false, rows: days.filter((_, at) => at !== 10), today: dayToday });
    expect(gap.status).toBe('refused');
    if (gap.status === 'refused') expect(gap.message).not.toMatch(/no values/);
  });
});
