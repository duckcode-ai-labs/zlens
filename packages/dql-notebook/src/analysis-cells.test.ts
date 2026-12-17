import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_CELL_ROW_LIMIT,
  analysisBaseSql,
  readsAnotherCell,
  analysisCellConfigProblems,
  analysisColumnRef,
  breakdownPeriods,
  breakdownSegmentsStatement,
  breakdownTotalsStatement,
  analysisFilterWords,
  coverageStatement,
  forecastDataLimit,
  forecastHistoryEnd,
  forecastHistoryStart,
  forecastSeriesStatement,
  latestCompletePeriodStart,
  parseCalendarDay,
  readAnalysisCellConfig,
  startOfGrain,
} from './analysis-cells.js';
import { buildExecutionPlan } from './execute.js';

const day = (text: string) => parseCalendarDay(text)!;

describe('analysis cell settings (advanced analytics, notebook cells)', () => {
  it('reads stored settings leniently: invalid parts are left out, never guessed', () => {
    expect(readAnalysisCellConfig({
      version: 1,
      source: { kind: 'cell', cellName: 'orders' },
      measure: { kind: 'rate', numerator: 'discounted', denominator: 'orders' },
      timeField: 'order_date',
      grain: 'month',
      period: '2026-11-15',
      comparison: 'year_earlier',
      dimensions: ['region', 'region', 'channel', 'a', 'b', 'c', 'd'],
      horizon: 3,
      level: 0.9,
    })).toEqual({
      version: 1,
      source: { kind: 'cell', cellName: 'orders' },
      measure: { kind: 'rate', numerator: 'discounted', denominator: 'orders' },
      timeField: 'order_date',
      grain: 'month',
      period: '2026-11-15',
      comparison: 'year_earlier',
      dimensions: ['region', 'channel', 'a', 'b', 'c'],
      horizon: 3,
      level: 0.9,
    });
    expect(readAnalysisCellConfig({ source: { kind: 'table', name: 'x' }, grain: 'hour', period: 'last week', horizon: 40, level: 0.5, measure: { kind: 'avg' } })).toEqual({ version: 1 });
    expect(readAnalysisCellConfig(undefined)).toEqual({ version: 1 });
  });

  it('keeps a cell\'s filters as typed, and leaves out a filter with no field, operator or value', () => {
    expect(readAnalysisCellConfig({
      version: 1,
      filters: [
        { field: 'channel', op: 'eq', values: ['Online', 'Online', ' '] },
        { field: 'region', op: 'not_in', values: ['EMEA', 7] },
        { field: '', op: 'eq', values: ['x'] },
        { field: 'region', op: 'like', values: ['x'] },
        { field: 'region', op: 'eq', values: [] },
      ],
    })).toEqual({
      version: 1,
      filters: [
        { field: 'channel', op: 'eq', values: ['Online'] },
        { field: 'region', op: 'not_in', values: ['EMEA', '7'] },
      ],
    });
    expect(analysisFilterWords({ field: 'channel', op: 'eq', values: ['Online'] })).toBe('channel is Online');
    expect(analysisFilterWords({ field: 'region', op: 'not_in', values: ['EMEA', 'APAC', 'AMER'] })).toBe('region is not EMEA, APAC or AMER');
  });

  it('says what a cell still needs, in plain words', () => {
    expect(analysisCellConfigProblems('breakdown', { version: 1 })).toEqual([
      'Choose where the numbers come from.', 'Choose the date field.', 'Choose the period length.', 'Choose at least one field to split the change by.',
    ]);
    expect(analysisCellConfigProblems('forecast', { version: 1, source: { kind: 'metric', name: 'revenue' }, timeField: 'order_date', grain: 'month' })).toEqual([]);
    expect(analysisCellConfigProblems('forecast', { version: 1, source: { kind: 'cell', cellName: 'q' }, timeField: 'd', grain: 'week' })).toEqual(['Choose what to measure.']);
  });

  it('a breakdown or forecast cell is never one execution plan', () => {
    expect(buildExecutionPlan({ id: 'a', type: 'breakdown', source: '' })).toBeNull();
    expect(buildExecutionPlan({ id: 'b', type: 'forecast', source: '' })).toBeNull();
  });
});

describe('the periods a breakdown compares', () => {
  it('explains the latest period the data covers in full, never one still running', () => {
    // Data to 2 Dec, today 3 Dec: November is the latest complete month.
    expect(latestCompletePeriodStart({ grain: 'month', lastDataDay: day('2026-12-02'), today: day('2026-12-03') })).toEqual(day('2026-11-01'));
    // Data that stopped on 20 Nov: October, since November is not covered in full.
    expect(latestCompletePeriodStart({ grain: 'month', lastDataDay: day('2026-11-20'), today: day('2026-12-03') })).toEqual(day('2026-10-01'));
    // Data through the last day of November: November.
    expect(latestCompletePeriodStart({ grain: 'month', lastDataDay: day('2026-11-30'), today: day('2026-12-03') })).toEqual(day('2026-11-01'));
    // Weeks start on Monday.
    expect(startOfGrain(day('2026-12-03'), 'week')).toEqual(day('2026-11-30'));
    expect(latestCompletePeriodStart({ grain: 'week', lastDataDay: day('2026-12-02'), today: day('2026-12-03') })).toEqual(day('2026-11-23'));
  });

  it('compares with the period before, and adds the same two periods a year earlier', () => {
    const periods = breakdownPeriods({ grain: 'month', anchor: day('2026-11-17'), comparison: 'previous_period' });
    expect(periods.current).toEqual({ start: '2026-11-01', end: '2026-12-01', label: 'November 2026' });
    expect(periods.comparison).toEqual({ start: '2026-10-01', end: '2026-11-01', label: 'October 2026' });
    expect(periods.yearEarlier).toEqual({
      current: { start: '2025-11-01', end: '2025-12-01', label: 'November 2025' },
      comparison: { start: '2025-10-01', end: '2025-11-01', label: 'October 2025' },
    });
    const yearOverYear = breakdownPeriods({ grain: 'quarter', anchor: day('2026-11-17'), comparison: 'year_earlier' });
    expect(yearOverYear.current.label).toBe('Q4 2026');
    expect(yearOverYear.comparison).toEqual({ start: '2025-10-01', end: '2026-01-01', label: 'Q4 2025' });
    expect(yearOverYear.yearEarlier).toBeUndefined();
    expect(breakdownPeriods({ grain: 'year', anchor: day('2026-11-17'), comparison: 'previous_period' }).yearEarlier).toBeUndefined();
  });
});

describe('the statements a cell runs, in the warehouse\'s own dialect', () => {
  const periods = breakdownPeriods({ grain: 'month', anchor: day('2026-11-01'), comparison: 'previous_period' });
  const duck = { baseSql: 'SELECT * FROM orders;\n', driver: 'duckdb', time: analysisColumnRef('order_date', 'duckdb'), measure: { kind: 'sum' as const, value: analysisColumnRef('amount', 'duckdb') } };

  it('reads one source in every statement, quoted exactly as the source returned its columns', () => {
    const coverage = coverageStatement(duck);
    expect(coverage.sql).toBe([
      'WITH source AS (',
      '  SELECT * FROM orders',
      ')',
      'SELECT MIN(CAST("order_date" AS DATE)) AS first_day, MAX(CAST("order_date" AS DATE)) AS last_day, COUNT(*) AS row_count',
      'FROM source',
    ].join('\n'));
    const totals = breakdownTotalsStatement({ ...duck, periods });
    expect(totals.sql).toContain(`WHEN CAST("order_date" AS DATE) >= CAST('2026-11-01' AS DATE) AND CAST("order_date" AS DATE) < CAST('2026-12-01' AS DATE) THEN 'current'`);
    expect(totals.sql).toContain(`THEN 'comparison_year_earlier'`);
    expect(totals.sql).toContain('SELECT period, SUM(measure_value) AS value, COUNT(*) AS row_count, COUNT(DISTINCT day) AS days_with_data');
    const segments = breakdownSegmentsStatement({ ...duck, periods, dimension: { name: 'region', ref: analysisColumnRef('region', 'duckdb') }, index: 0 });
    expect(segments.id).toBe('segments-1');
    expect(segments.sql).toContain(`"region" AS member`);
    expect(segments.sql).toContain(`SUM(CASE WHEN period = 'current' THEN measure_value END) AS current_value`);
    expect(segments.sql).toContain('ORDER BY ABS(COALESCE(current_value, 0) - COALESCE(comparison_value, 0)) DESC');
    expect(segments.sql.endsWith(`LIMIT ${ANALYSIS_CELL_ROW_LIMIT + 1}`)).toBe(true);
    expect(segments.sql).not.toContain('year_earlier');
  });

  it('writes Snowflake\'s own date syntax and keeps upper-case column names quoted', () => {
    const snow = { baseSql: 'SELECT * FROM SALES.ORDERS', driver: 'snowflake', time: analysisColumnRef('ORDER_DATE', 'snowflake'), measure: { kind: 'rate' as const, numerator: analysisColumnRef('DISCOUNTED', 'snowflake'), denominator: analysisColumnRef('ORDERS', 'snowflake') } };
    const totals = breakdownTotalsStatement({ ...snow, periods });
    expect(totals.sql).toContain(`TO_DATE("ORDER_DATE") >= TO_DATE('2026-11-01')`);
    expect(totals.sql).toContain('SUM(numerator_value) AS numerator, SUM(denominator_value) AS denominator');
    const segments = breakdownSegmentsStatement({ ...snow, periods, dimension: { name: 'CHANNEL', ref: analysisColumnRef('CHANNEL', 'snowflake') }, index: 1 });
    expect(segments.sql).toContain('AS current_numerator');
    expect(segments.sql).toContain('ORDER BY ABS(COALESCE(current_denominator, 0)) + ABS(COALESCE(comparison_denominator, 0)) DESC');
    const series = forecastSeriesStatement({ ...snow, grain: 'week', from: '2021-12-06' });
    expect(series.sql).toContain(`SELECT DATE_TRUNC('week', TO_DATE("ORDER_DATE")) AS period, SUM("DISCOUNTED") AS numerator, SUM("ORDERS") AS denominator`);
    expect(series.sql).toContain(`WHERE TO_DATE("ORDER_DATE") >= TO_DATE('2021-12-06')`);
    expect(series.sql).toContain(`ORDER BY DATE_TRUNC('week', TO_DATE("ORDER_DATE")) DESC`);
  });

  it('a forecast reads at most its history span, newest first, one row past the row limit', () => {
    expect(forecastHistoryStart({ grain: 'month', today: day('2026-12-03') })).toBe('2011-12-01');
    expect(forecastHistoryStart({ grain: 'day', today: day('2026-12-03') })).toBe('2025-10-29');
    const series = forecastSeriesStatement({ ...duck, measure: { kind: 'count' }, grain: 'month', from: '2011-12-01' });
    expect(series.sql).toContain(`SELECT DATE_TRUNC('month', CAST("order_date" AS DATE)) AS period, COUNT(*) AS value`);
    expect(series.sql.endsWith('LIMIT 501')).toBe(true);
  });

  it('a forecast\'s history ends where the data ends, never at today\'s date (G2)', () => {
    // The data ends on 29 Jun 2025 and today is in December 2026: the history runs up to 30 Jun 2025.
    const ended = { lastDataDay: day('2025-06-29'), today: day('2026-12-12') };
    expect(forecastDataLimit(ended)).toEqual(day('2025-06-30'));
    expect(forecastHistoryEnd({ ...ended, grain: 'day' })).toEqual(day('2025-06-30'));
    expect(forecastHistoryStart({ grain: 'day', today: forecastHistoryEnd({ ...ended, grain: 'day' }) })).toBe('2024-05-26');
    // June 2025 is not complete (no 30 Jun), so the monthly history ends at the start of June.
    expect(forecastHistoryEnd({ ...ended, grain: 'month' })).toEqual(day('2025-06-01'));
    // Data that runs on to today: the period still running today is left out, as before.
    const running = { lastDataDay: day('2026-12-11'), today: day('2026-12-12') };
    expect(forecastHistoryEnd({ ...running, grain: 'day' })).toEqual(day('2026-12-12'));
    expect(forecastHistoryEnd({ ...running, grain: 'month' })).toEqual(day('2026-12-01'));
    // A row dated after today never moves the end past today.
    expect(forecastDataLimit({ lastDataDay: day('2027-03-01'), today: day('2026-12-12') })).toEqual(day('2026-12-12'));
  });

  it('applies a cell\'s filters in every statement, each value a quoted string', () => {
    const filters = [
      { ref: analysisColumnRef('CHANNEL', 'snowflake'), op: 'eq' as const, values: ['Online'] },
      { ref: analysisColumnRef('REGION', 'snowflake'), op: 'not_in' as const, values: ['EMEA', "O'Hare"] },
    ];
    const snow = { baseSql: 'SELECT * FROM SALES.ORDERS', driver: 'snowflake', time: analysisColumnRef('ORDER_DATE', 'snowflake'), measure: { kind: 'count' as const }, filters };
    const predicates = `"CHANNEL" = 'Online' AND "REGION" NOT IN ('EMEA', 'O''Hare')`;
    expect(coverageStatement(snow).sql.endsWith(`FROM source\nWHERE ${predicates}`)).toBe(true);
    expect(forecastSeriesStatement({ ...snow, grain: 'day', from: '2024-05-26' }).sql).toContain(`WHERE TO_DATE("ORDER_DATE") >= TO_DATE('2024-05-26') AND ${predicates}`);
    expect(breakdownTotalsStatement({ ...snow, periods }).sql).toContain(`  FROM source\n  WHERE ${predicates}\n)`);
    expect(breakdownSegmentsStatement({ ...snow, periods, dimension: { name: 'TERRITORY', ref: analysisColumnRef('TERRITORY', 'snowflake') }, index: 0 }).sql).toContain(`  FROM source\n  WHERE ${predicates}\n)`);
    // No filters: the statements are exactly as before.
    expect(coverageStatement({ ...snow, filters: [] }).sql.endsWith('FROM source')).toBe(true);
  });

  it('a value can never end a quoted name or string', () => {
    expect(analysisColumnRef('a"b', 'duckdb')).toBe('"a""b"');
  });
});

describe('a source\'s SQL is cleaned and checked in linear time (code scanning #735)', () => {
  const linear = (run: () => unknown) => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };

  it('strips trailing semicolons and white space, and only those', () => {
    expect(analysisBaseSql('  SELECT 1;  ')).toBe('SELECT 1');
    expect(analysisBaseSql('SELECT 1 ; ;\n ;\t')).toBe('SELECT 1');
    expect(analysisBaseSql('SELECT 1')).toBe('SELECT 1');
    expect(analysisBaseSql("SELECT ';' AS x;")).toBe("SELECT ';' AS x");
    expect(analysisBaseSql(';;;')).toBe('');
    expect(analysisBaseSql('')).toBe('');
  });

  it('a long run of semicolons, or of semicolons with spaces between, is quick', () => {
    const semicolons = ';'.repeat(200_000);
    expect(linear(() => expect(analysisBaseSql(`SELECT 1${semicolons}`)).toBe('SELECT 1'))).toBeLessThan(1_000);
    expect(linear(() => expect(analysisBaseSql(`SELECT 1${'; '.repeat(100_000)}`)).toBe('SELECT 1'))).toBeLessThan(1_000);
    // Semicolons that do not end the text: nothing to strip, still quick.
    expect(linear(() => expect(analysisBaseSql(`${semicolons}x`)).toBe(`${semicolons}x`))).toBeLessThan(1_000);
  });

  it('finds a reference to another cell, and a long run of braces is quick', () => {
    expect(readsAnotherCell('SELECT * FROM {{orders}}')).toBe(true);
    expect(readsAnotherCell('SELECT * FROM {{{orders}}')).toBe(true);
    expect(readsAnotherCell('SELECT * FROM {{ {{orders}}')).toBe(true);
    expect(readsAnotherCell('SELECT \'{{}}\' AS braces')).toBe(false);
    expect(readsAnotherCell('SELECT \'{{a}b}}\'')).toBe(false);
    expect(readsAnotherCell('SELECT * FROM orders')).toBe(false);
    expect(linear(() => expect(readsAnotherCell('{'.repeat(200_000))).toBe(false))).toBeLessThan(1_000);
    expect(linear(() => expect(readsAnotherCell('{{}'.repeat(70_000))).toBe(false))).toBeLessThan(1_000);
  });
});
