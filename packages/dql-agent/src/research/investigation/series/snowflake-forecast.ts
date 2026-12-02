/**
 * SNOWFLAKE FORECAST AS ONE MORE CANDIDATE. Snowflake's FORECAST function
 * trains a model on a query's rows and forecasts from it; it does not say how
 * its own range is computed, and it reports no comparison with a seasonal
 * baseline. So it never stands alone: a caller trains it from each backtest
 * origin, passes the forecasts in as a candidate, and the same backtest that
 * scores the built-in models scores it, with the range cut from its own
 * misses. Snowflake's LOWER_BOUND and UPPER_BOUND are read but not used.
 *
 * This file only writes SQL text and reads result rows. Nothing here runs a
 * statement, and no program adds this candidate unless a caller does. Whether
 * the function can be called from inside the app is a Phase 0 question.
 */
import type { Grain } from '../../../ask-pipeline/intent.js';
import { formatDay, parseDay } from '../windows.js';
import type { ForecastCandidateV1 } from './backtest.js';
import type { ForecastPlanV1 } from './forecast.js';
import { numericValue, periodAfter } from './prepare.js';
import type { ForecastMethodIdV1 } from './types.js';

/** The series as one read-only query the pipeline already settled. */
export interface SnowflakeForecastSourceV1 {
  /** One SELECT or WITH statement that returns the series. */
  sql: string;
  /** Its column holding each period's first day. */
  periodColumn: string;
  /** Its column holding the value. */
  valueColumn: string;
}

export interface SnowflakeForecastRequestV1 {
  source: SnowflakeForecastSourceV1;
  /** Where the model object lives, `DATABASE.SCHEMA`, unquoted identifiers (the app's own schema). */
  schema: string;
  /** The model object's name, unique to the run: an unquoted identifier. */
  modelName: string;
  /** The last period the model trains on (`YYYY-MM-DD`), included. */
  trainingEnd: string;
  /** Periods to forecast after it. */
  horizon: number;
  /** Snowflake's own interval level; ZLens cuts its range from its own backtest, so this is for the record. */
  predictionInterval?: number;
  /** `fast` (gradient boosting alone; the default here) or `best` (Snowflake's ensemble, several times slower). */
  method?: 'fast' | 'best';
}

export interface SnowflakeForecastStatementsV1 {
  /** CREATE OR REPLACE SNOWFLAKE.ML.FORECAST ... on the history through `trainingEnd`. */
  train: string;
  /** CALL <model>!FORECAST(...): returns TS, FORECAST, LOWER_BOUND, UPPER_BOUND. */
  forecast: string;
  /** DROP SNOWFLAKE.ML.FORECAST IF EXISTS <model>. */
  drop: string;
}

export interface ParsedForecastRowV1 { period: string; forecast: number; lower?: number; upper?: number }

/** An outside forecasting model: SQL text in, result rows out. */
export interface ForecastModelAdapterV1 {
  id: ForecastMethodIdV1;
  label: string;
  /** The fewest history points it forecasts from. */
  minTraining: number;
  buildStatements(request: SnowflakeForecastRequestV1): SnowflakeForecastStatementsV1;
  parseForecast(rows: ReadonlyArray<Record<string, unknown>>): ParsedForecastRowV1[];
}

export class SnowflakeForecastSqlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnowflakeForecastSqlError';
  }
}

const IDENTIFIER = /^[A-Z_][A-Z0-9_]{0,254}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function identifier(name: string, what: string): string {
  if (!IDENTIFIER.test(name)) throw new SnowflakeForecastSqlError(`${what} "${name}" must be an unquoted upper-case identifier`);
  return name;
}

function qualifiedSchema(schema: string): string {
  const parts = schema.split('.');
  if (parts.length !== 2) throw new SnowflakeForecastSqlError(`the schema "${schema}" must be DATABASE.SCHEMA`);
  return parts.map((part) => identifier(part, 'a schema part')).join('.');
}

/** A column name, always quoted: the pipeline's aliases keep their case. */
function quotedColumn(name: string): string {
  if (!name || name.length > 255 || /[\u0000-\u001f]/.test(name)) throw new SnowflakeForecastSqlError(`the column "${name}" is not a usable name`);
  return `"${name.replace(/"/g, '""')}"`;
}

/** Text inside a single-quoted Snowflake string: backslashes and quotes escaped. */
export function snowflakeStringLiteral(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** The source statement, checked to be one SELECT or WITH with no statement after it. */
function sourceStatement(sql: string): string {
  const statement = sql.trim().replace(/;+\s*$/, '').trim();
  if (!/^(select|with)\b/i.test(statement)) throw new SnowflakeForecastSqlError('the source must be one SELECT or WITH statement');
  if (statement.includes(';')) throw new SnowflakeForecastSqlError('the source must be a single statement');
  return statement;
}

/** The query the model trains on: the series through the training end, as TS and Y. */
export function snowflakeTrainingQuery(source: SnowflakeForecastSourceV1, trainingEnd: string): string {
  if (!DAY.test(trainingEnd) || !parseDay(trainingEnd)) throw new SnowflakeForecastSqlError(`the training end "${trainingEnd}" is not a YYYY-MM-DD day`);
  const period = `src.${quotedColumn(source.periodColumn)}`;
  const value = `src.${quotedColumn(source.valueColumn)}`;
  return [
    `SELECT TO_TIMESTAMP_NTZ(${period}) AS TS, CAST(${value} AS FLOAT) AS Y`,
    `FROM (${sourceStatement(source.sql)}) AS src`,
    `WHERE TO_TIMESTAMP_NTZ(${period}) <= TO_TIMESTAMP_NTZ('${trainingEnd}')`,
  ].join(' ');
}

export function buildSnowflakeForecastStatements(request: SnowflakeForecastRequestV1): SnowflakeForecastStatementsV1 {
  const model = `${qualifiedSchema(request.schema)}.${identifier(request.modelName, 'the model name')}`;
  if (!Number.isInteger(request.horizon) || request.horizon < 1 || request.horizon > 1000) {
    throw new SnowflakeForecastSqlError(`the horizon ${request.horizon} is not 1 to 1000 periods`);
  }
  const interval = request.predictionInterval ?? 0.8;
  if (!(interval > 0 && interval < 1)) throw new SnowflakeForecastSqlError(`the prediction interval ${interval} is not between 0 and 1`);
  const method = request.method ?? 'fast';
  if (method !== 'fast' && method !== 'best') throw new SnowflakeForecastSqlError(`the method "${String(method)}" is not fast or best`);
  const query = snowflakeTrainingQuery(request.source, request.trainingEnd);
  return {
    train: [
      `CREATE OR REPLACE SNOWFLAKE.ML.FORECAST ${model}(`,
      `  INPUT_DATA => SYSTEM$QUERY_REFERENCE(${snowflakeStringLiteral(query)}),`,
      `  TIMESTAMP_COLNAME => 'TS',`,
      `  TARGET_COLNAME => 'Y',`,
      // Evaluation off: ZLens runs its own backtest, and Snowflake's would train more models.
      `  CONFIG_OBJECT => {'method': '${method}', 'evaluate': FALSE}`,
      `)`,
    ].join('\n'),
    forecast: `CALL ${model}!FORECAST(FORECASTING_PERIODS => ${request.horizon}, CONFIG_OBJECT => {'prediction_interval': ${interval}})`,
    drop: `DROP SNOWFLAKE.ML.FORECAST IF EXISTS ${model}`,
  };
}

function cell(row: Readonly<Record<string, unknown>>, name: string): unknown {
  const key = Object.keys(row).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : row[key];
}

/** The forecast call's rows, oldest first; a row without a period or a forecast is left out. */
export function parseSnowflakeForecastRows(rows: ReadonlyArray<Record<string, unknown>>): ParsedForecastRowV1[] {
  const parsed: ParsedForecastRowV1[] = [];
  for (const row of rows) {
    const day = parseDay(cell(row, 'TS'));
    const forecast = numericValue(cell(row, 'FORECAST'));
    if (!day || forecast === undefined) continue;
    const lower = numericValue(cell(row, 'LOWER_BOUND'));
    const upper = numericValue(cell(row, 'UPPER_BOUND'));
    parsed.push({ period: formatDay(day), forecast, ...(lower !== undefined ? { lower } : {}), ...(upper !== undefined ? { upper } : {}) });
  }
  return parsed.sort((left, right) => left.period.localeCompare(right.period));
}

/**
 * The forecasts for the `horizon` periods after `trainingEnd`, in order, or
 * undefined when the rows miss any of them.
 */
export function forecastValuesAfter(rows: readonly ParsedForecastRowV1[], trainingEnd: string, grain: Grain, horizon: number): number[] | undefined {
  const byPeriod = new Map(rows.map((row) => [row.period, row.forecast]));
  const values: number[] = [];
  for (let step = 1; step <= horizon; step += 1) {
    const value = byPeriod.get(periodAfter(trainingEnd, grain, step));
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

/** Snowflake's main algorithm needs 12 rows per series; fewer give a last-value forecast. */
export const SNOWFLAKE_FORECAST_MIN_ROWS = 12;

export const snowflakeForecastAdapter: ForecastModelAdapterV1 = {
  id: 'snowflake_forecast',
  label: 'Snowflake FORECAST',
  minTraining: SNOWFLAKE_FORECAST_MIN_ROWS,
  buildStatements: buildSnowflakeForecastStatements,
  parseForecast: parseSnowflakeForecastRows,
};

/**
 * The statements to run for a forecast plan: one model per backtest origin,
 * then one on the full history, each trained, called and dropped. Model
 * names are `<prefix>_<n>`.
 */
export function snowflakeForecastJobs(
  plan: Pick<ForecastPlanV1, 'origins' | 'periods' | 'horizon'>,
  request: Omit<SnowflakeForecastRequestV1, 'trainingEnd' | 'horizon' | 'modelName'> & { modelPrefix: string },
  adapter: ForecastModelAdapterV1 = snowflakeForecastAdapter,
): Array<{ trainingEnd: string; statements: SnowflakeForecastStatementsV1 }> {
  const { modelPrefix, ...base } = request;
  const ends = [...plan.origins.map((origin) => origin.lastPeriod), plan.periods[plan.periods.length - 1]!];
  return ends.map((trainingEnd, index) => ({
    trainingEnd,
    statements: adapter.buildStatements({ ...base, modelName: `${modelPrefix}_${index + 1}`, trainingEnd, horizon: plan.horizon }),
  }));
}

/**
 * A candidate from forecasts already run: `runs` maps each training end
 * (the last period trained on) to the forecasts after it. An origin with no
 * run leaves the candidate out of the comparison.
 */
export function precomputedForecastCandidate(options: {
  id?: ForecastMethodIdV1;
  label?: string;
  minTraining?: number;
  runs: ReadonlyMap<string, readonly number[]>;
}): ForecastCandidateV1 {
  return {
    id: options.id ?? snowflakeForecastAdapter.id,
    label: options.label ?? snowflakeForecastAdapter.label,
    minTraining: options.minTraining ?? snowflakeForecastAdapter.minTraining,
    forecast: (_training, horizon, lastPeriod) => {
      const values = options.runs.get(lastPeriod);
      return values && values.length >= horizon ? { values: values.slice(0, horizon) } : undefined;
    },
  };
}
