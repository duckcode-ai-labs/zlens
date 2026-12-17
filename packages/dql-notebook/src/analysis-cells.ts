/**
 * NOTEBOOK ANALYSIS CELLS: A BREAKDOWN CELL AND A FORECAST CELL (advanced
 * analytics, the ZLens app for Snowflake only).
 *
 * A breakdown cell says where a number changed between two periods: the
 * change, each segment's part of it, mix versus rate for a rate, and the
 * checks that let it carry "Exact breakdown". A forecast cell runs the
 * forecast engine over a measure's history. Neither asks a language model
 * for any number.
 *
 * This module is pure. It holds the cell's stored settings (`analysisConfig`
 * on the cell), the two periods a breakdown compares, and the SQL statements
 * each cell runs, written for the warehouse's own dialect. Every statement
 * reads one source (`WITH source AS (...)`): the SQL of the cell above, a
 * certified saved query, or a governed metric. The statements are what the
 * cell shows under "SQL this ran", so an analyst can audit the result and copy
 * a statement into a SQL cell.
 *
 * Nothing calls this unless the server's `advancedAnalytics` switch is on.
 */
import { getDialect, type SQLDialect } from '@zlens/core';

export type AnalysisCellKind = 'breakdown' | 'forecast';
export const ANALYSIS_CELL_TYPES: readonly AnalysisCellKind[] = ['breakdown', 'forecast'];
export function isAnalysisCellType(value: unknown): value is AnalysisCellKind {
  return value === 'breakdown' || value === 'forecast';
}

export type AnalysisGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';
export const ANALYSIS_GRAINS: readonly AnalysisGrain[] = ['day', 'week', 'month', 'quarter', 'year'];

/** Where the cell's numbers come from. */
export type AnalysisCellSourceV1 =
  /** A SQL or DQL cell above this one, by its name. */
  | { kind: 'cell'; cellName: string }
  /** A certified saved query (a `.dql` block), by its name. */
  | { kind: 'saved_query'; name: string }
  /** A governed metric of the semantic layer, by its name. */
  | { kind: 'metric'; name: string };

/** What the cell measures, from a query source's columns. A metric source measures the metric itself. */
export type AnalysisMeasureV1 =
  | { kind: 'sum'; column: string }
  | { kind: 'count' }
  /** A rate: the sum of one column over the sum of another (orders with a discount over all orders). */
  | { kind: 'rate'; numerator: string; denominator: string };

export type BreakdownComparison = 'previous_period' | 'year_earlier';

/**
 * Keep only the rows where a field of the source holds (or does not hold) one
 * of these values: "only online orders". Values are matched exactly, as typed.
 */
export interface AnalysisCellFilterV1 {
  field: string;
  op: 'eq' | 'neq' | 'in' | 'not_in';
  values: string[];
}

/** The settings a breakdown or forecast cell keeps in the notebook file (`analysisConfig`). */
export interface AnalysisCellConfigV1 {
  version: 1;
  source?: AnalysisCellSourceV1;
  measure?: AnalysisMeasureV1;
  /** The source's date or timestamp column (a time dimension for a metric). */
  timeField?: string;
  grain?: AnalysisGrain;
  /** Breakdown: `latest` (the latest complete period) or any day inside the period to explain (`YYYY-MM-DD`). */
  period?: string;
  comparison?: BreakdownComparison;
  /** Breakdown: the columns (or a metric's dimensions) to split the change by. */
  dimensions?: string[];
  /** Forecast: how many periods ahead. */
  horizon?: number;
  /** Forecast: the range's level (0.8, 0.9 or 0.95). */
  level?: number;
  /** Keep only the rows these filters allow (every filter holds). */
  filters?: AnalysisCellFilterV1[];
}

/** Most dimensions one breakdown cell splits by. */
export const ANALYSIS_CELL_MAX_DIMENSIONS = 5;
/** The notebook's row limit: a statement keeps at most this many rows for the screen (one more is read to know it was cut). */
export const ANALYSIS_CELL_ROW_LIMIT = 500;
/** Periods of history a forecast cell reads, by grain (as many as Ask's forecast reads, within the row limit). */
export const ANALYSIS_CELL_HISTORY_SPAN: Record<AnalysisGrain, number> = { day: 400, week: 260, month: 180, quarter: 100, year: 50 };
export const ANALYSIS_CELL_FORECAST_LEVELS: readonly number[] = [0.8, 0.9, 0.95];
export const ANALYSIS_CELL_DEFAULT_LEVEL = 0.8;
export const ANALYSIS_CELL_MAX_HORIZON = 12;
/** Most filters one cell keeps, and most values one filter lists. */
export const ANALYSIS_CELL_MAX_FILTERS = 5;
export const ANALYSIS_CELL_MAX_FILTER_VALUES = 50;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const isGrain = (value: unknown): value is AnalysisGrain => typeof value === 'string' && (ANALYSIS_GRAINS as readonly string[]).includes(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function readSource(value: unknown): AnalysisCellSourceV1 | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind === 'cell' && text(record.cellName)) return { kind: 'cell', cellName: text(record.cellName)! };
  if (record.kind === 'saved_query' && text(record.name)) return { kind: 'saved_query', name: text(record.name)! };
  if (record.kind === 'metric' && text(record.name)) return { kind: 'metric', name: text(record.name)! };
  return undefined;
}

function readMeasure(value: unknown): AnalysisMeasureV1 | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind === 'sum' && text(record.column)) return { kind: 'sum', column: text(record.column)! };
  if (record.kind === 'count') return { kind: 'count' };
  if (record.kind === 'rate' && text(record.numerator) && text(record.denominator)) {
    return { kind: 'rate', numerator: text(record.numerator)!, denominator: text(record.denominator)! };
  }
  return undefined;
}

function readFilters(value: unknown): AnalysisCellFilterV1[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filters: AnalysisCellFilterV1[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const field = text(record.field);
    const op = record.op;
    if (!field || (op !== 'eq' && op !== 'neq' && op !== 'in' && op !== 'not_in') || !Array.isArray(record.values)) continue;
    const values = [...new Set(record.values
      .map((item) => (typeof item === 'string' ? item : typeof item === 'number' || typeof item === 'boolean' ? String(item) : undefined))
      .filter((item): item is string => item !== undefined && item.trim() !== ''))].slice(0, ANALYSIS_CELL_MAX_FILTER_VALUES);
    if (!values.length) continue;
    filters.push({ field, op, values });
    if (filters.length >= ANALYSIS_CELL_MAX_FILTERS) break;
  }
  return filters.length ? filters : undefined;
}

/**
 * The stored settings, read leniently: a part that is missing or not valid is
 * left out (the cell then asks for it), never guessed.
 */
export function readAnalysisCellConfig(value: unknown): AnalysisCellConfigV1 {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const source = readSource(record.source);
  const measure = readMeasure(record.measure);
  const period = text(record.period);
  const dimensions = Array.isArray(record.dimensions)
    ? [...new Set(record.dimensions.map(text).filter((entry): entry is string => Boolean(entry)))].slice(0, ANALYSIS_CELL_MAX_DIMENSIONS)
    : undefined;
  const horizon = typeof record.horizon === 'number' && Number.isInteger(record.horizon) && record.horizon >= 1 && record.horizon <= ANALYSIS_CELL_MAX_HORIZON ? record.horizon : undefined;
  const level = typeof record.level === 'number' && ANALYSIS_CELL_FORECAST_LEVELS.includes(record.level) ? record.level : undefined;
  const filters = readFilters(record.filters);
  return {
    version: 1,
    ...(source ? { source } : {}),
    ...(measure ? { measure } : {}),
    ...(text(record.timeField) ? { timeField: text(record.timeField)! } : {}),
    ...(isGrain(record.grain) ? { grain: record.grain } : {}),
    ...(period && (period === 'latest' || DAY.test(period)) ? { period } : {}),
    ...(record.comparison === 'previous_period' || record.comparison === 'year_earlier' ? { comparison: record.comparison } : {}),
    ...(dimensions?.length ? { dimensions } : {}),
    ...(horizon ? { horizon } : {}),
    ...(level ? { level } : {}),
    ...(filters ? { filters } : {}),
  };
}

/** "channel is Online", "region is not EMEA or APAC": a filter in plain words. */
export function analysisFilterWords(filter: AnalysisCellFilterV1): string {
  const negative = filter.op === 'neq' || filter.op === 'not_in';
  const values = filter.values.length <= 1
    ? filter.values.join('')
    : `${filter.values.slice(0, -1).join(', ')} or ${filter.values.at(-1)}`;
  return `${filter.field} is ${negative ? 'not ' : ''}${values}`;
}

/** What the cell still needs before it can run, in plain words. Empty when it is ready. */
export function analysisCellConfigProblems(kind: AnalysisCellKind, config: AnalysisCellConfigV1): string[] {
  const problems: string[] = [];
  if (!config.source) problems.push('Choose where the numbers come from.');
  if (config.source && config.source.kind !== 'metric' && !config.measure) problems.push('Choose what to measure.');
  if (!config.timeField) problems.push('Choose the date field.');
  if (!config.grain) problems.push(kind === 'breakdown' ? 'Choose the period length.' : 'Choose the period to forecast by.');
  if (kind === 'breakdown' && !config.dimensions?.length) problems.push('Choose at least one field to split the change by.');
  return problems;
}

// ── Periods ────────────────────────────────────────────────────────────────

export interface CalendarDay { year: number; month: number; day: number }
export interface AnalysisPeriod { start: string; end: string; label: string }
export interface BreakdownPeriods {
  grain: AnalysisGrain;
  comparisonKind: BreakdownComparison;
  current: AnalysisPeriod;
  comparison: AnalysisPeriod;
  /** The same two periods a year earlier, to say whether the same change happened then (previous-period comparisons below a year only). */
  yearEarlier?: { current: AnalysisPeriod; comparison: AnalysisPeriod };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseCalendarDay(value: unknown): CalendarDay | undefined {
  const raw = value instanceof Date ? (Number.isFinite(value.getTime()) ? value.toISOString() : '') : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (!match) return undefined;
  const day = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  if (day.month < 1 || day.month > 12 || day.day < 1 || day.day > daysInMonth(day.year, day.month)) return undefined;
  return day;
}

export function formatCalendarDay(day: CalendarDay): string {
  return `${String(day.year).padStart(4, '0')}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const toUtc = (day: CalendarDay) => Date.UTC(day.year, day.month - 1, day.day);
const fromUtc = (ms: number): CalendarDay => {
  const date = new Date(ms);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
};

function addDays(day: CalendarDay, count: number): CalendarDay {
  return fromUtc(toUtc(day) + count * 86_400_000);
}

function addMonths(day: CalendarDay, count: number): CalendarDay {
  const total = day.year * 12 + (day.month - 1) + count;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return { year, month, day: Math.min(day.day, daysInMonth(year, month)) };
}

/** The first day of the period that holds `day` (weeks start on Monday, as the forecast engine counts them). */
export function startOfGrain(day: CalendarDay, grain: AnalysisGrain): CalendarDay {
  switch (grain) {
    case 'day': return day;
    case 'week': return addDays(day, -((new Date(toUtc(day)).getUTCDay() + 6) % 7));
    case 'month': return { ...day, day: 1 };
    case 'quarter': return { year: day.year, month: Math.floor((day.month - 1) / 3) * 3 + 1, day: 1 };
    case 'year': return { year: day.year, month: 1, day: 1 };
  }
}

export function addGrains(day: CalendarDay, grain: AnalysisGrain, count: number): CalendarDay {
  switch (grain) {
    case 'day': return addDays(day, count);
    case 'week': return addDays(day, 7 * count);
    case 'month': return addMonths(day, count);
    case 'quarter': return addMonths(day, 3 * count);
    case 'year': return addMonths(day, 12 * count);
  }
}

/** "November 2026", "Q4 2026", "2026", "the week of 30 Nov 2026", "2 Dec 2026". */
export function periodLabel(start: CalendarDay, grain: AnalysisGrain): string {
  switch (grain) {
    case 'day': return `${start.day} ${SHORT_MONTHS[start.month - 1]} ${start.year}`;
    case 'week': return `the week of ${start.day} ${SHORT_MONTHS[start.month - 1]} ${start.year}`;
    case 'month': return `${MONTHS[start.month - 1]} ${start.year}`;
    case 'quarter': return `Q${Math.floor((start.month - 1) / 3) + 1} ${start.year}`;
    case 'year': return String(start.year);
  }
}

function period(start: CalendarDay, grain: AnalysisGrain): AnalysisPeriod {
  return { start: formatCalendarDay(start), end: formatCalendarDay(addGrains(start, grain, 1)), label: periodLabel(start, grain) };
}

/**
 * The latest period the data covers in full: it ended no later than today and
 * no later than the day after the data's last day. A period still running is
 * never explained: read against a whole one it looks like a fall.
 */
export function latestCompletePeriodStart(input: { grain: AnalysisGrain; lastDataDay: CalendarDay; today: CalendarDay }): CalendarDay {
  const dayAfterData = addDays(input.lastDataDay, 1);
  const limit = toUtc(dayAfterData) < toUtc(input.today) ? dayAfterData : input.today;
  return addGrains(startOfGrain(limit, input.grain), input.grain, -1);
}

/** The period to explain, the period it is compared with, and the same two a year earlier. */
export function breakdownPeriods(input: { grain: AnalysisGrain; anchor: CalendarDay; comparison: BreakdownComparison }): BreakdownPeriods {
  const start = startOfGrain(input.anchor, input.grain);
  const comparisonStart = input.comparison === 'year_earlier'
    ? startOfGrain(addMonths(start, -12), input.grain)
    : addGrains(start, input.grain, -1);
  const current = period(start, input.grain);
  const comparison = period(comparisonStart, input.grain);
  // A year earlier only adds a check when the two periods are shorter than a
  // year and compared with the one before: otherwise the periods overlap.
  const yearEarlier = input.comparison === 'previous_period' && input.grain !== 'year'
    ? {
      current: period(startOfGrain(addMonths(start, -12), input.grain), input.grain),
      comparison: period(startOfGrain(addMonths(comparisonStart, -12), input.grain), input.grain),
    }
    : undefined;
  return {
    grain: input.grain,
    comparisonKind: input.comparison,
    current,
    comparison,
    ...(yearEarlier ? { yearEarlier } : {}),
  };
}

// ── SQL ────────────────────────────────────────────────────────────────────

export type AnalysisStatementPurpose = 'coverage' | 'totals' | 'segments' | 'series';

/** One statement a cell runs, in order, as the cell shows it under "SQL this ran". */
export interface AnalysisStatementPlan {
  id: string;
  purpose: AnalysisStatementPurpose;
  /** What the statement reads, in plain words ("The two period totals"). */
  title: string;
  sql: string;
  /** Segments: the dimension it splits by. */
  dimension?: string;
}

/** A field of the source as SQL: a quoted column for a query source, the compiler's own alias for a metric. */
export type AnalysisFieldRef = string;

/** The measure as the statements read it from `source`. */
export type AnalysisSqlMeasure =
  | { kind: 'sum'; value: AnalysisFieldRef }
  | { kind: 'count' }
  | { kind: 'rate'; numerator: AnalysisFieldRef; denominator: AnalysisFieldRef };

/** A filter as the statements read it: a field of the source as SQL, and the values as typed. */
export interface AnalysisSqlFilter {
  ref: AnalysisFieldRef;
  op: AnalysisCellFilterV1['op'];
  values: string[];
}

export interface AnalysisSqlInput {
  /** The source's own SQL, exactly as its cell, saved query or metric compiles. */
  baseSql: string;
  /** The warehouse driver (`duckdb`, `snowflake`, …): picks date and quoting syntax. */
  driver?: string;
  time: AnalysisFieldRef;
  measure: AnalysisSqlMeasure;
  /** Keep only these rows of the source, in every statement (a metric source applies its filters when it compiles). */
  filters?: AnalysisSqlFilter[];
}

export const ANALYSIS_PERIOD_CURRENT = 'current';
export const ANALYSIS_PERIOD_COMPARISON = 'comparison';
export const ANALYSIS_PERIOD_CURRENT_YEAR_EARLIER = 'current_year_earlier';
export const ANALYSIS_PERIOD_COMPARISON_YEAR_EARLIER = 'comparison_year_earlier';

/** A column name of a query source as SQL: quoted exactly as the source returned it. */
export function analysisColumnRef(name: string, driver?: string): AnalysisFieldRef {
  return getDialect(driver).quoteIdentifier(name);
}

const SEMICOLON = 59;
/** White space as `String.prototype.trim` reads it, one character at a time. */
const isSpace = (character: string) => character.trim() === '';

/**
 * The base SQL without trailing semicolons or white space, so it can sit
 * inside `WITH source AS (...)`. A loop from the end of the string, never a
 * pattern: the text is a person's SQL, and a backtracking pattern over a long
 * run of semicolons takes polynomial time (code scanning #735).
 */
export function analysisBaseSql(sql: string): string {
  let end = sql.length;
  while (end > 0 && (sql.charCodeAt(end - 1) === SEMICOLON || isSpace(sql[end - 1]!))) end -= 1;
  return sql.slice(0, end).trim();
}

/**
 * The SQL reads another cell by name (`{{name}}`: two braces, at least one
 * character that is not `}`, two closing braces). One forward pass, never a
 * backtracking pattern: an opening that fails fails for every opening before
 * the same `}`, so the search goes on after it.
 */
export function readsAnotherCell(sql: string): boolean {
  let open = sql.indexOf('{{');
  while (open >= 0) {
    const close = sql.indexOf('}', open + 2);
    if (close < 0) return false;
    if (close > open + 2 && sql[close + 1] === '}') return true;
    open = sql.indexOf('{{', close + 1);
  }
  return false;
}

function withSource(baseSql: string, more: string[] = []): string {
  const base = analysisBaseSql(baseSql).split('\n').map((line) => `  ${line}`).join('\n');
  return [`WITH source AS (\n${base}\n)`, ...more].join(',\n');
}

const dayOf = (dialect: SQLDialect, ref: AnalysisFieldRef) => dialect.castToDate(ref);
const dateLiteral = (dialect: SQLDialect, day: string) => dialect.castToDate(dialect.quoteString(day));
const within = (dialect: SQLDialect, ref: AnalysisFieldRef, range: AnalysisPeriod) =>
  `${dayOf(dialect, ref)} >= ${dateLiteral(dialect, range.start)} AND ${dayOf(dialect, ref)} < ${dateLiteral(dialect, range.end)}`;

/**
 * The filters as predicates. Every value is a quoted string, whatever the
 * column holds: a warehouse casts a quoted number to a number column, while a
 * bare number compared with a text column fails on its first text value.
 */
function filterPredicates(dialect: SQLDialect, filters: AnalysisSqlFilter[] | undefined): string[] {
  return (filters ?? []).filter((filter) => filter.values.length).map((filter) => {
    const values = filter.values.map((value) => dialect.quoteString(value));
    const negative = filter.op === 'neq' || filter.op === 'not_in';
    if (values.length === 1) return `${filter.ref} ${negative ? '<>' : '='} ${values[0]}`;
    return `${filter.ref} ${negative ? 'NOT IN' : 'IN'} (${values.join(', ')})`;
  });
}

/** `WHERE …` for the filters (and any other conditions), or nothing. */
function whereClause(conditions: string[], indent = ''): string[] {
  return conditions.length ? [`${indent}WHERE ${conditions.join(' AND ')}`] : [];
}

function measureColumns(measure: AnalysisSqlMeasure): string[] {
  switch (measure.kind) {
    case 'sum': return [`${measure.value} AS measure_value`];
    case 'count': return [];
    case 'rate': return [`${measure.numerator} AS numerator_value`, `${measure.denominator} AS denominator_value`];
  }
}

/** Statement 1, both cells: the first and last day in the source, and its row count. */
export function coverageStatement(input: AnalysisSqlInput): AnalysisStatementPlan {
  const dialect = getDialect(input.driver);
  const day = dayOf(dialect, input.time);
  return {
    id: 'coverage',
    purpose: 'coverage',
    title: 'The days the source covers',
    sql: [
      withSource(input.baseSql),
      `SELECT MIN(${day}) AS first_day, MAX(${day}) AS last_day, COUNT(*) AS row_count`,
      'FROM source',
      ...whereClause(filterPredicates(dialect, input.filters)),
    ].join('\n'),
  };
}

function periodCase(dialect: SQLDialect, time: AnalysisFieldRef, periods: Array<[string, AnalysisPeriod]>): string {
  return [
    '    CASE',
    ...periods.map(([id, range]) => `      WHEN ${within(dialect, time, range)} THEN ${dialect.quoteString(id)}`),
    '    END AS period',
  ].join('\n');
}

function breakdownPeriodList(periods: BreakdownPeriods, withYearEarlier: boolean): Array<[string, AnalysisPeriod]> {
  return [
    [ANALYSIS_PERIOD_CURRENT, periods.current],
    [ANALYSIS_PERIOD_COMPARISON, periods.comparison],
    ...(withYearEarlier && periods.yearEarlier
      ? [
        [ANALYSIS_PERIOD_CURRENT_YEAR_EARLIER, periods.yearEarlier.current] as [string, AnalysisPeriod],
        [ANALYSIS_PERIOD_COMPARISON_YEAR_EARLIER, periods.yearEarlier.comparison] as [string, AnalysisPeriod],
      ]
      : []),
  ];
}

/**
 * Statement 2, breakdown: the measure in each period (and the same periods a
 * year earlier), with the rows and the days with data behind each.
 */
export function breakdownTotalsStatement(input: AnalysisSqlInput & { periods: BreakdownPeriods }): AnalysisStatementPlan {
  const dialect = getDialect(input.driver);
  const list = breakdownPeriodList(input.periods, true);
  const aggregates = input.measure.kind === 'sum'
    ? ['SUM(measure_value) AS value']
    : input.measure.kind === 'count'
      ? ['COUNT(*) AS value']
      : ['SUM(numerator_value) AS numerator', 'SUM(denominator_value) AS denominator'];
  return {
    id: 'totals',
    purpose: 'totals',
    title: input.periods.yearEarlier ? 'The two period totals, and the same periods a year earlier' : 'The two period totals',
    sql: [
      withSource(input.baseSql, [
        [
          'periods AS (',
          '  SELECT',
          `${periodCase(dialect, input.time, list)},`,
          [`    ${dayOf(dialect, input.time)} AS day`, ...measureColumns(input.measure).map((column) => `    ${column}`)].join(',\n'),
          '  FROM source',
          ...whereClause(filterPredicates(dialect, input.filters), '  '),
          ')',
        ].join('\n'),
      ]),
      `SELECT period, ${aggregates.join(', ')}, COUNT(*) AS row_count, COUNT(DISTINCT day) AS days_with_data`,
      'FROM periods',
      'WHERE period IS NOT NULL',
      'GROUP BY period',
      'ORDER BY period',
    ].join('\n'),
  };
}

/**
 * Statement 3 and on, breakdown: one per dimension, each segment's measure in
 * the two periods, largest movement first, one row more than the notebook's
 * row limit (so a cut is known).
 */
export function breakdownSegmentsStatement(input: AnalysisSqlInput & { periods: BreakdownPeriods; dimension: { name: string; ref: AnalysisFieldRef }; index: number }): AnalysisStatementPlan {
  const dialect = getDialect(input.driver);
  const list = breakdownPeriodList(input.periods, false);
  const current = dialect.quoteString(ANALYSIS_PERIOD_CURRENT);
  const comparison = dialect.quoteString(ANALYSIS_PERIOD_COMPARISON);
  const pick = (period: string, column: string) => `SUM(CASE WHEN period = ${period} THEN ${column} END)`;
  const columns = input.measure.kind === 'rate'
    ? [
      `${pick(current, 'numerator_value')} AS current_numerator`,
      `${pick(current, 'denominator_value')} AS current_denominator`,
      `${pick(comparison, 'numerator_value')} AS comparison_numerator`,
      `${pick(comparison, 'denominator_value')} AS comparison_denominator`,
    ]
    : input.measure.kind === 'count'
      ? [`${pick(current, '1')} AS current_value`, `${pick(comparison, '1')} AS comparison_value`]
      : [`${pick(current, 'measure_value')} AS current_value`, `${pick(comparison, 'measure_value')} AS comparison_value`];
  // Largest movement first; for a rate, the largest segments first.
  const order = input.measure.kind === 'rate'
    ? 'ABS(COALESCE(current_denominator, 0)) + ABS(COALESCE(comparison_denominator, 0)) DESC'
    : 'ABS(COALESCE(current_value, 0) - COALESCE(comparison_value, 0)) DESC';
  return {
    id: `segments-${input.index + 1}`,
    purpose: 'segments',
    title: `Each ${input.dimension.name} in the two periods`,
    dimension: input.dimension.name,
    sql: [
      withSource(input.baseSql, [
        [
          'periods AS (',
          '  SELECT',
          `${periodCase(dialect, input.time, list)},`,
          [`    ${input.dimension.ref} AS member`, ...measureColumns(input.measure).map((column) => `    ${column}`)].join(',\n'),
          '  FROM source',
          ...whereClause(filterPredicates(dialect, input.filters), '  '),
          ')',
        ].join('\n'),
        [
          'segments AS (',
          `  SELECT member, ${columns.join(', ')}`,
          '  FROM periods',
          '  WHERE period IS NOT NULL',
          '  GROUP BY member',
          ')',
        ].join('\n'),
      ]),
      'SELECT *',
      'FROM segments',
      `ORDER BY ${order}`,
      dialect.limitClause(ANALYSIS_CELL_ROW_LIMIT + 1),
    ].join('\n'),
  };
}

/** The first day of the history a forecast reads: its span before the period holding `today` (or `end`). */
export function forecastHistoryStart(input: { grain: AnalysisGrain; today: CalendarDay }): string {
  return formatCalendarDay(addGrains(startOfGrain(input.today, input.grain), input.grain, -ANALYSIS_CELL_HISTORY_SPAN[input.grain]));
}

/**
 * The day a forecast reads the data up to (exclusive): the day after the
 * data's last day, or today when the data runs on to today. Ask's forecast
 * reads its history up to the same day.
 */
export function forecastDataLimit(input: { lastDataDay: CalendarDay; today: CalendarDay }): CalendarDay {
  const dayAfterData = addDays(input.lastDataDay, 1);
  return toUtc(dayAfterData) < toUtc(input.today) ? dayAfterData : input.today;
}

/**
 * Where a forecast's complete history ends: the start of the period holding
 * `forecastDataLimit`. The history is read back from here, never from today's
 * date when the data stopped earlier: a window counted back from today finds
 * no values in data that ended a year ago (G2). A period the data has not
 * reached the end of is left out as still running.
 */
export function forecastHistoryEnd(input: { grain: AnalysisGrain; lastDataDay: CalendarDay; today: CalendarDay }): CalendarDay {
  return startOfGrain(forecastDataLimit(input), input.grain);
}

/**
 * Statement 2, forecast: the measure by period, newest first, so a result cut
 * at the row limit keeps the latest periods, which is all a forecast reads.
 */
export function forecastSeriesStatement(input: AnalysisSqlInput & { grain: AnalysisGrain; from: string }): AnalysisStatementPlan {
  const dialect = getDialect(input.driver);
  const bucket = dialect.dateTrunc(input.grain, dayOf(dialect, input.time));
  const aggregates = input.measure.kind === 'sum'
    ? [`SUM(${input.measure.value}) AS value`]
    : input.measure.kind === 'count'
      ? ['COUNT(*) AS value']
      : [`SUM(${input.measure.numerator}) AS numerator`, `SUM(${input.measure.denominator}) AS denominator`];
  return {
    id: 'series',
    purpose: 'series',
    title: `The measure by ${input.grain}`,
    sql: [
      withSource(input.baseSql),
      `SELECT ${bucket} AS period, ${aggregates.join(', ')}`,
      'FROM source',
      ...whereClause([`${dayOf(dialect, input.time)} >= ${dateLiteral(dialect, input.from)}`, ...filterPredicates(dialect, input.filters)]),
      `GROUP BY ${bucket}`,
      `ORDER BY ${bucket} DESC`,
      dialect.limitClause(ANALYSIS_CELL_ROW_LIMIT + 1),
    ].join('\n'),
  };
}
