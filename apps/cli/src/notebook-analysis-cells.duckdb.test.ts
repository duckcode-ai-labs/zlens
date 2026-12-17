import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryExecutor, type ConnectionConfig } from '@zlens/connectors';
import { readEnv } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import { ANALYSIS_CELL_FIELDS_PATH, ANALYSIS_CELL_RUN_PATH } from './notebook-analysis-cells.js';

/**
 * THE NOTEBOOK'S BREAKDOWN AND FORECAST CELLS ON A REAL DUCKDB, through the
 * server (advanced analytics, the ZLens app for Snowflake only). The App
 * datasets pilot fixture (its governed metric `semantic_revenue` over
 * `order_lines`) with three years of generated order lines that follow the
 * clock, and a planted fall in EMEA in the latest complete month. Needs a
 * DuckDB connector root (ZLENS_APP_DATASETS_DUCKDB_CONNECTOR_ROOT); CI runs it
 * in the "app datasets pilot" workflow.
 */
const connectorRoot = readEnv('ZLENS_APP_DATASETS_DUCKDB_CONNECTOR_ROOT')?.trim();
const duckDbIt = connectorRoot ? it : it.skip;
const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = resolve(here, '../test/fixtures/app-datasets-pilot');
const seedWarehouse = resolve(here, '../../../scripts/seed-eval-warehouse.mjs');

/** Three years of order lines up to yesterday: three regions, two channels, a season, a slow rise, and EMEA 40% down in the latest complete month. */
const ORDER_LINES = `CREATE OR REPLACE TABLE order_lines AS
WITH days AS (
  SELECT CAST(d AS DATE) AS order_date FROM range(CAST(current_date - INTERVAL 3 YEAR AS DATE), current_date, INTERVAL 1 DAY) t(d)
),
regions AS (SELECT * FROM (VALUES ('EMEA', 1.0), ('AMER', 1.6), ('APAC', 0.7)) r(region, w)),
channels AS (SELECT * FROM (VALUES ('web', 1.0), ('store', 0.5)) c(channel, cw)),
lines AS (
  SELECT order_date, region, channel,
    ROUND(100 * w * cw * (1 + 0.25 * sin(2 * pi() * (month(order_date) - 1) / 12)) * (1 + 0.0004 * (order_date - DATE '2020-01-01'))
      * CASE WHEN region = 'EMEA' AND order_date >= CAST(date_trunc('month', current_date) - INTERVAL 1 MONTH AS DATE) AND order_date < CAST(date_trunc('month', current_date) AS DATE) THEN 0.6 ELSE 1 END
      * (1 + 0.05 * (CAST(hash(order_date, region, channel) % 7 AS INTEGER) - 3) / 3.0), 2) AS net_amount,
    CASE WHEN CAST(hash(order_date, region, channel) % 10 AS INTEGER) < CASE WHEN channel = 'web' THEN 3 ELSE 6 END THEN 1 ELSE 0 END AS discounted
  FROM days, regions, channels
)
SELECT
  row_number() OVER (ORDER BY order_date, region, channel) AS order_line_id,
  CAST(row_number() OVER (ORDER BY order_date, region, channel) AS VARCHAR) AS order_id,
  region || '-' || channel AS customer_id,
  region, channel, order_date, net_amount,
  ROUND(net_amount * 0.6, 2) AS cost_amount,
  ROUND(net_amount * 0.4, 2) AS margin_amount,
  discounted,
  1 AS orders
FROM lines`;

const servers: Server[] = [];
const roots: string[] = [];
const executors: QueryExecutor[] = [];
const base = { on: '', off: '' };

async function serve(which: 'on' | 'off'): Promise<void> {
  const projectRoot = mkdtempSync(join(tmpdir(), `dql-analysis-cells-${which}-`));
  roots.push(projectRoot);
  cpSync(fixtureRoot, projectRoot, { recursive: true });
  const projectConnectorRoot = join(projectRoot, '.dql', 'connectors');
  mkdirSync(projectConnectorRoot, { recursive: true });
  symlinkSync(join(connectorRoot!, 'node_modules'), join(projectConnectorRoot, 'node_modules'), 'dir');
  const databasePath = join(projectRoot, 'app-datasets-pilot.duckdb');
  execFileSync(process.execPath, [seedWarehouse, '--seed', join(projectRoot, 'seeds', 'seed.json'), '--connector-root', connectorRoot!, '--out', databasePath], { stdio: 'pipe' });
  const connection: ConnectionConfig = { driver: 'duckdb', filepath: databasePath, moduleSearchPaths: [connectorRoot!] };
  const executor = new QueryExecutor();
  executors.push(executor);
  await executor.executeQuery(ORDER_LINES, [], {}, connection);
  const port = await startLocalServer({
    rootDir: projectRoot, projectRoot, executor, connection, preferredPort: 0,
    advancedAnalytics: which === 'on',
    captureServer: (created) => { servers.push(created); },
  });
  base[which] = `http://127.0.0.1:${port}`;
}

beforeAll(async () => {
  if (!connectorRoot) return;
  await serve('on');
  await serve('off');
}, 120_000);

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const executor of executors.splice(0)) await executor.disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function post(at: string, path: string, body: unknown): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(`${at}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, body: json, text };
}

const sourceCell = { name: 'order_lines_q', type: 'sql', content: 'SELECT * FROM order_lines' };
const fromCell = { kind: 'cell', cellName: 'order_lines_q' };

describe('breakdown and forecast cells on a real DuckDB (switch on)', () => {
  duckDbIt('a breakdown from the cell above: Exact breakdown, EMEA accounts for most of the fall, parts add up', async () => {
    const answer = await post(base.on, ANALYSIS_CELL_RUN_PATH, {
      kind: 'breakdown', sourceCell,
      config: { version: 1, source: fromCell, measure: { kind: 'sum', column: 'net_amount' }, timeField: 'order_date', grain: 'month', period: 'latest', comparison: 'previous_period', dimensions: ['region', 'channel'] },
    });
    expect(answer.status, answer.text).toBe(200);
    const run = answer.body.run;
    expect(run.trust).toEqual({ id: 'own_sql', words: 'From your SQL' });
    expect(run.result.status).toBe('answered');
    expect(run.result.line?.id, JSON.stringify(run.result.checks)).toBe('exact_breakdown');
    expect(run.result.dimensions.map((dimension: { addsUp: boolean }) => dimension.addsUp)).toEqual([true, true]);
    const regions = run.result.dimensions.find((dimension: { field: string }) => dimension.field === 'region');
    expect(regions.segments[0]).toMatchObject({ label: 'EMEA', role: 'driver' });
    expect(Number(run.result.headline.delta)).toBeLessThan(0);
    expect(run.result.summary.join(' ')).toMatch(/By region, EMEA accounts for [\d,.]+ of the fall/);
    expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'totals', 'segments-1', 'segments-2']);
    expect(run.statements.every((statement: { error?: string }) => !statement.error)).toBe(true);
  });

  duckDbIt('a statement copied into a SQL cell runs and gives the same rows', async () => {
    const answer = await post(base.on, ANALYSIS_CELL_RUN_PATH, {
      kind: 'breakdown', sourceCell,
      config: { version: 1, source: fromCell, measure: { kind: 'count' }, timeField: 'order_date', grain: 'month', dimensions: ['region'] },
    });
    const totals = answer.body.run.statements.find((statement: { id: string }) => statement.id === 'totals');
    const copied = await post(base.on, '/api/notebook/execute', { cell: { id: 'copied', type: 'sql', source: totals.sql } });
    expect(copied.status, copied.text).toBe(200);
    const plain = (rows: Array<Record<string, unknown>>) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)])));
    expect(plain(copied.body.result.rows)).toEqual(plain(totals.rows));
  });

  duckDbIt('a rate splits into mix and rate that add up to the change', async () => {
    const answer = await post(base.on, ANALYSIS_CELL_RUN_PATH, {
      kind: 'breakdown', sourceCell,
      config: { version: 1, source: fromCell, measure: { kind: 'rate', numerator: 'discounted', denominator: 'orders' }, timeField: 'order_date', grain: 'month', dimensions: ['channel'] },
    });
    expect(answer.status, answer.text).toBe(200);
    const split = answer.body.run.result.dimensions[0].mixRate;
    expect(Number(split.mix) + Number(split.rate)).toBeCloseTo(Number(split.change), 12);
    expect(answer.body.run.result.checks[0]).toMatchObject({ id: 'adds_up', passed: true });
  });

  duckDbIt('a governed metric: From Metrics, with its fields named, and a breakdown that adds up', async () => {
    const fields = await post(base.on, ANALYSIS_CELL_FIELDS_PATH, { source: { kind: 'metric', name: 'semantic_revenue' } });
    expect(fields.status, fields.text).toBe(200);
    expect(fields.body.trust.words).toBe('From Metrics');
    expect(fields.body.fields).toEqual(expect.arrayContaining([{ name: 'order_date', kind: 'time' }, { name: 'region', kind: 'text' }]));
    const answer = await post(base.on, ANALYSIS_CELL_RUN_PATH, {
      kind: 'breakdown',
      config: { version: 1, source: { kind: 'metric', name: 'semantic_revenue' }, timeField: 'order_date', grain: 'month', dimensions: ['region'] },
    });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body.run.trust.words).toBe('From Metrics');
    expect(answer.body.run.source.label).toBe('the metric Revenue');
    expect(answer.body.run.result.line?.id, JSON.stringify(answer.body.run.result.checks)).toBe('exact_breakdown');
  });

  duckDbIt('a forecast from the cell above and from the metric: the range in the sentence, never Certified', async () => {
    for (const body of [
      { kind: 'forecast', sourceCell, config: { version: 1, source: fromCell, measure: { kind: 'sum', column: 'net_amount' }, timeField: 'order_date', grain: 'month', horizon: 3, level: 0.8 } },
      { kind: 'forecast', config: { version: 1, source: { kind: 'metric', name: 'semantic_revenue' }, timeField: 'order_date', grain: 'month', horizon: 2, level: 0.9 } },
    ]) {
      const answer = await post(base.on, ANALYSIS_CELL_RUN_PATH, body);
      expect(answer.status, answer.text).toBe(200);
      const run = answer.body.run;
      // Where the data ends first, then the history read back from there (G2).
      expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'series']);
      expect(run.statements[1].rowCount).toBeGreaterThanOrEqual(36);
      expect(run.result.status, JSON.stringify(run.result.checks)).toBe('answered');
      expect(['forecast_backtested', 'baseline_forecast']).toContain(run.result.line.id);
      expect(run.result.points).toHaveLength(body.config.horizon);
      // A forecast never carries the word Certified: not in its label, its result or its notes.
      expect(JSON.stringify({ trust: run.trust, result: run.result, notes: run.notes })).not.toMatch(/certified/i);
    }
  });
});

describe('the same project with the switch off (every laptop)', () => {
  duckDbIt('the routes do not exist; a SQL cell runs as before', async () => {
    const run = await post(base.off, ANALYSIS_CELL_RUN_PATH, { kind: 'forecast', sourceCell, config: { version: 1, source: fromCell, measure: { kind: 'count' }, timeField: 'order_date', grain: 'month' } });
    expect(run.status).not.toBe(200);
    expect(run.body?.run).toBeUndefined();
    const cell = await post(base.off, '/api/notebook/execute', { cell: { id: 'c', type: 'sql', source: 'SELECT COUNT(*) AS n FROM order_lines' } });
    expect(cell.status, cell.text).toBe(200);
    expect(Number(cell.body.result.rows[0].n)).toBeGreaterThan(6000);
  });
});
