import { describe, expect, it } from 'vitest';
import { planForecast } from './forecast.js';
import {
  SnowflakeForecastSqlError, buildSnowflakeForecastStatements, forecastValuesAfter, parseSnowflakeForecastRows,
  snowflakeForecastAdapter, snowflakeForecastJobs, snowflakeStringLiteral, snowflakeTrainingQuery,
} from './snowflake-forecast.js';

const source = {
  sql: `SELECT date_trunc('month', order_date) AS "period", SUM(amount) AS "value" FROM sales.orders WHERE region = 'EMEA' GROUP BY 1;`,
  periodColumn: 'period',
  valueColumn: 'value',
};

describe('Snowflake FORECAST: SQL text only, never run here', () => {
  it('trains on the history through the training end, with evaluation off, then forecasts and drops the model', () => {
    const statements = buildSnowflakeForecastStatements({
      source, schema: 'ZLENS_APP.ANALYTICS', modelName: 'ZLENS_FORECAST_RUN1_1', trainingEnd: '2025-12-01', horizon: 3,
    });
    expect(statements.train).toBe([
      'CREATE OR REPLACE SNOWFLAKE.ML.FORECAST ZLENS_APP.ANALYTICS.ZLENS_FORECAST_RUN1_1(',
      `  INPUT_DATA => SYSTEM$QUERY_REFERENCE('SELECT TO_TIMESTAMP_NTZ(src."period") AS TS, CAST(src."value" AS FLOAT) AS Y FROM (SELECT date_trunc(''month'', order_date) AS "period", SUM(amount) AS "value" FROM sales.orders WHERE region = ''EMEA'' GROUP BY 1) AS src WHERE TO_TIMESTAMP_NTZ(src."period") <= TO_TIMESTAMP_NTZ(''2025-12-01'')'),`,
      `  TIMESTAMP_COLNAME => 'TS',`,
      `  TARGET_COLNAME => 'Y',`,
      `  CONFIG_OBJECT => {'method': 'fast', 'evaluate': FALSE}`,
      ')',
    ].join('\n'));
    expect(statements.forecast).toBe(`CALL ZLENS_APP.ANALYTICS.ZLENS_FORECAST_RUN1_1!FORECAST(FORECASTING_PERIODS => 3, CONFIG_OBJECT => {'prediction_interval': 0.8})`);
    expect(statements.drop).toBe('DROP SNOWFLAKE.ML.FORECAST IF EXISTS ZLENS_APP.ANALYTICS.ZLENS_FORECAST_RUN1_1');
  });

  it('can ask for Snowflake’s ensemble and another interval level', () => {
    const statements = buildSnowflakeForecastStatements({
      source, schema: 'DB.SCH', modelName: 'M', trainingEnd: '2025-12-01', horizon: 1, method: 'best', predictionInterval: 0.95,
    });
    expect(statements.train).toContain(`CONFIG_OBJECT => {'method': 'best', 'evaluate': FALSE}`);
    expect(statements.forecast).toContain(`{'prediction_interval': 0.95}`);
  });

  it('escapes quotes and backslashes inside the query reference, and quotes column names', () => {
    expect(snowflakeStringLiteral(`it's a \\ path`)).toBe(`'it''s a \\\\ path'`);
    const query = snowflakeTrainingQuery({ sql: 'select 1 as "my ""period""", 2 as v', periodColumn: 'my "period"', valueColumn: 'v' }, '2026-01-01');
    expect(query).toContain('src."my ""period"""');
    expect(query).toContain('CAST(src."v" AS FLOAT)');
  });

  it('refuses anything that is not one read-only statement, or names it cannot write safely', () => {
    const base = { source, schema: 'DB.SCH', modelName: 'M', trainingEnd: '2025-12-01', horizon: 1 };
    expect(() => buildSnowflakeForecastStatements({ ...base, source: { ...source, sql: 'DROP TABLE x' } })).toThrow(SnowflakeForecastSqlError);
    expect(() => buildSnowflakeForecastStatements({ ...base, source: { ...source, sql: 'SELECT 1; DROP TABLE x' } })).toThrow(/single statement/);
    expect(() => buildSnowflakeForecastStatements({ ...base, modelName: 'm; drop' })).toThrow(/unquoted upper-case identifier/);
    expect(() => buildSnowflakeForecastStatements({ ...base, schema: 'ONLYONE' })).toThrow(/DATABASE.SCHEMA/);
    expect(() => buildSnowflakeForecastStatements({ ...base, trainingEnd: "2025-12-01' OR 1=1" })).toThrow(/YYYY-MM-DD/);
    expect(() => buildSnowflakeForecastStatements({ ...base, horizon: 0 })).toThrow(/horizon/);
    expect(() => buildSnowflakeForecastStatements({ ...base, predictionInterval: 1 })).toThrow(/prediction interval/);
  });

  it('reads the forecast rows whatever their case or timestamp form, oldest first', () => {
    const rows = parseSnowflakeForecastRows([
      { SERIES: null, TS: '2026-02-01 00:00:00.000', FORECAST: '1210.5', LOWER_BOUND: 1100, UPPER_BOUND: 1320 },
      { series: null, ts: new Date(Date.UTC(2026, 0, 1)), forecast: 1200, lower_bound: null, upper_bound: null },
      { TS: 'not a time', FORECAST: 5 },
    ]);
    expect(rows).toEqual([
      { period: '2026-01-01', forecast: 1200 },
      { period: '2026-02-01', forecast: 1210.5, lower: 1100, upper: 1320 },
    ]);
    expect(forecastValuesAfter(rows, '2025-12-01', 'month', 2)).toEqual([1200, 1210.5]);
    expect(forecastValuesAfter(rows, '2025-12-01', 'month', 3)).toBeUndefined();
  });

  it('lists one train, forecast and drop per backtest origin, then one on the whole history', () => {
    const points = Array.from({ length: 36 }, (_, t) => ({ period: `${2023 + Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}-01`, value: 100 + (t % 12) + t }));
    const plan = planForecast({ grain: 'month', points, maxOrigins: 3 });
    if (!plan.ok) throw new Error('expected a plan');
    const jobs = snowflakeForecastJobs(plan.plan, { source, schema: 'DB.SCH', modelPrefix: 'ZLENS_FC_ABC' });
    expect(jobs.map((job) => job.trainingEnd)).toEqual(['2025-09-01', '2025-10-01', '2025-11-01', '2025-12-01']);
    expect(jobs.map((job) => job.statements.drop)).toEqual([1, 2, 3, 4].map((n) => `DROP SNOWFLAKE.ML.FORECAST IF EXISTS DB.SCH.ZLENS_FC_ABC_${n}`));
    expect(jobs[0]!.statements.train).toContain(`<= TO_TIMESTAMP_NTZ(''2025-09-01'')`);
    expect(snowflakeForecastAdapter).toMatchObject({ id: 'snowflake_forecast', minTraining: 12 });
  });
});
