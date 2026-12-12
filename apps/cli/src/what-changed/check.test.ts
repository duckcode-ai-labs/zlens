import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import type { DQLManifest, ManifestBlock } from '@zlens/core';
import type { ForecastLedgerEntryV1 } from '@zlens/agent';
import { startLocalServer } from '../local-runtime.js';
import { addPageMonitor } from '../schedule/app-monitor-store.js';
import { writeDigestState } from '../schedule/app-digest.js';
import { runWhatChangedCheck, type WhatChangedDeps } from './check.js';
import { readWhatChangedState, whatChangedStatePath } from './store.js';
import { certifiedQueryReading, ledgerSeriesReadings, ledgerSeriesSource, planWatched, seriesFromResult } from './watched.js';
import { WHAT_CHANGED_MAX_WATCHED } from './what-changed.js';

const FIXTURE = fileURLToPath(new URL('../../test/fixtures/app-datasets-pilot', import.meta.url));
const NOW = new Date('2026-12-03T15:00:00Z');
const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const tempRoot = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
};

/** 36 months to November 2026 with a season, plus three days of December; `last` replaces November. */
function monthlyRows(last?: number, column = 'REVENUE'): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let index = 0; index < 36; index += 1) {
    const month = (11 + index) % 12;
    const year = 2023 + Math.floor((11 + index) / 12);
    rows.push({ MONTH: `${year}-${String(month + 1).padStart(2, '0')}-01`, [column]: String(15_000 + Math.round(1_000 * Math.sin((2 * Math.PI * month) / 12)) + ((index * 37) % 11) * 20) });
  }
  if (last !== undefined) rows[35]![column] = String(last);
  rows.push({ MONTH: '2026-12-01', [column]: '1200' });
  return rows;
}

const block = (name: string, extra: Partial<ManifestBlock> = {}): ManifestBlock => ({
  name, filePath: `blocks/${name}.dql`, status: 'certified', sql: 'select 1', rawTableRefs: [], tableDependencies: [], refDependencies: [], allDependencies: [], tests: [], ...extra,
});

function writeBlock(root: string, name: string, body: string): void {
  mkdirSync(join(root, 'blocks'), { recursive: true });
  writeFileSync(join(root, 'blocks', `${name}.dql`), `// dql-format: 1\n\nblock "${name}" {\n${body}\n}\n`);
}

describe('what is watched', () => {
  it('watches certified saved queries with a time field, and nothing else', () => {
    const root = tempRoot('zlens-what-changed-blocks-');
    writeBlock(root, 'monthly_revenue', '  type = "semantic"\n  status = "certified"\n  metrics = ["revenue", "orders"]\n  time_dimension = "ordered_at"\n  granularity = "month"');
    writeBlock(root, 'revenue_by_region', '  type = "semantic"\n  status = "certified"\n  metrics = ["revenue"]\n  dimensions = ["region"]');
    writeBlock(root, 'daily_sql', '  type = "custom"\n  query = """select day, total from t"""');
    expect(certifiedQueryReading(root, block('monthly_revenue'))).toMatchObject({ kind: 'certified_query', name: 'monthly_revenue', timeField: 'ordered_at', grain: 'month', numbers: 2 });
    // No date: not watched.
    expect(certifiedQueryReading(root, block('revenue_by_region'))).toBeUndefined();
    // A line chart over a date, declared on the saved query.
    expect(certifiedQueryReading(root, block('daily_sql', { chartType: 'line' }))).toMatchObject({ name: 'daily_sql', numbers: 1 });
    // Not certified, changed since certified, or needing a value: not watched.
    expect(certifiedQueryReading(root, block('monthly_revenue', { status: 'draft' }))).toBeUndefined();
    expect(certifiedQueryReading(root, block('monthly_revenue', { certificationSourceChanged: true }))).toBeUndefined();
    expect(certifiedQueryReading(root, block('monthly_revenue', { parameters: [{ name: 'region', type: 'string', required: true, policy: 'explicit' } as never] }))).toBeUndefined();
    // A row-level Dataset (one row per order line) is a source for tiles, not a number over time.
    expect(certifiedQueryReading(root, block('daily_sql', { chartType: 'line', datasetGrain: { entities: ['order_line'], keys: ['order_line_id'], timeGrain: 'day' } }))).toBeUndefined();
    expect(certifiedQueryReading(root, block('daily_sql', { chartType: 'line', datasetGrain: { entities: ['customer_day'], keys: ['customer_day_id', 'order_date'], timeGrain: 'day', timeBucketBy: 'order_date', aggregate: true } }))).toBeUndefined();
    // A Dataset with one row per day is one number over time.
    expect(certifiedQueryReading(root, block('daily_sql', { datasetGrain: { entities: ['day'], keys: ['order_date'], timeGrain: 'day', timeBucketBy: 'order_date', aggregate: true }, datasetFields: [{ name: 'order_date', role: 'time', type: 'date' }] }))).toMatchObject({ grain: 'day', timeField: 'order_date' });
  });

  it('reads one series per number from a saved query, and refuses a result that is not one series', () => {
    const read = seriesFromResult({ columns: ['MONTH', 'REVENUE'], rows: monthlyRows() });
    expect('series' in read && read.series).toEqual([expect.objectContaining({ column: 'REVENUE', label: 'REVENUE', grain: 'month' })]);
    const split = seriesFromResult({ columns: ['MONTH', 'REGION', 'REVENUE'], rows: [{ MONTH: '2026-10-01', REGION: 'EU', REVENUE: 1 }, { MONTH: '2026-10-01', REGION: 'US', REVENUE: 2 }] });
    expect(split).toEqual({ problem: 'The saved query splits its numbers by region, so there is no single number over time to check.' });
    expect(seriesFromResult({ columns: ['REGION', 'REVENUE'], rows: [{ REGION: 'EU', REVENUE: 1 }] })).toEqual({ problem: 'The saved query returns no date column, so it has no history to check.' });
    // Arrays of values and timestamps inside the month read the same.
    const arrays = seriesFromResult({ columns: [{ name: 'order_month' }, { name: 'order_total' }], rows: [['2026-09-01T00:00:00Z', 5], ['2026-10-01T00:00:00Z', 6]] });
    expect('series' in arrays && arrays.series[0]).toMatchObject({ label: 'Order total', rows: [{ period: '2026-09-01', value: 5 }, { period: '2026-10-01', value: 6 }] });
  });

  it('reads a ledger series again as a governed semantic query, and refuses what it cannot state', () => {
    const layer = {
      getMetric: (name: string) => (name === 'order_total' ? { name: 'order_total', table: 'orders', cube: 'orders' } : undefined),
      listTimeDimensions: () => [{ name: 'ordered_at', table: 'orders', cube: 'orders', granularities: ['day', 'month'] }],
    };
    const reading = { key: 'k', metricRef: 'metric:orders.order_total', grain: 'month' as const, filters: JSON.stringify([{ ref: 'dimension:orders.status', op: 'eq', values: ['completed'] }]) };
    const planned = ledgerSeriesSource(layer, reading);
    expect(planned).toEqual({
      timeField: 'ordered_at',
      source: '// dql-format: 1\n\nblock "what_changed_order_total_month" {\n  type = "semantic"\n  metrics = ["order_total"]\n  time_dimension = "ordered_at"\n  granularity = "month"\n  requested_filters = ["status = completed"]\n}\n',
    });
    expect(ledgerSeriesSource(layer, { ...reading, filters: JSON.stringify([{ ref: 'dimension:orders.amount', op: 'gt', values: ['5'] }]) })).toEqual({ problem: 'The forecast was asked with a filter this list cannot read again. Ask it again in Ask to score it.' });
    expect(ledgerSeriesSource(layer, { ...reading, grain: 'quarter' })).toEqual({ problem: 'The date field of the forecast metric has no quarters.' });
    expect(ledgerSeriesSource(layer, { ...reading, metricRef: 'metric:orders.gone' })).toEqual({ problem: 'The forecast metric is no longer in the semantic layer.' });
    expect(ledgerSeriesSource(undefined, reading)).toEqual({ problem: 'There is no semantic layer to read the forecast metric from.' });
    // Two dates on the table: the metric's own date field decides; without one, the list does not guess.
    const twoDates = { ...layer, listTimeDimensions: () => [{ name: 'ordered_at', table: 'orders', cube: 'orders' }, { name: 'shipped_at', table: 'orders', cube: 'orders' }] };
    expect(ledgerSeriesSource(twoDates, reading)).toEqual({ problem: 'The forecast metric has more than one date field, so the list cannot tell which one the forecast read.' });
    const owned = { ...twoDates, getMetric: (name: string) => (name === 'order_total' ? { name, table: 'orders', cube: 'orders', aggTimeDimension: 'shipped_at' } : undefined) };
    expect(ledgerSeriesSource(owned, reading)).toMatchObject({ timeField: 'shipped_at' });
  });

  it('a forecast that recorded its date field is read on that field, even when its table has several dates', () => {
    const layer = {
      getMetric: (name: string) => (name === 'orders' ? { name: 'orders', table: 'sales', cube: 'sales' } : undefined),
      listTimeDimensions: () => ['order_date', 'ship_date', 'due_date'].map((name) => ({ name, table: 'sales', cube: 'sales', granularities: ['day', 'month'] })),
    };
    const reading = { key: 'k', metricRef: 'metric:sales.orders', grain: 'day' as const, filters: JSON.stringify([{ ref: 'dimension:sales.channel', op: 'eq', values: ['Online'] }]) };
    expect(ledgerSeriesSource(layer, reading)).toEqual({ problem: 'The forecast metric has more than one date field, so the list cannot tell which one the forecast read.' });
    expect(ledgerSeriesSource(layer, { ...reading, timeField: 'dimension:sales.order_date' })).toEqual({
      timeField: 'order_date',
      source: '// dql-format: 1\n\nblock "what_changed_orders_day" {\n  type = "semantic"\n  metrics = ["orders"]\n  time_dimension = "order_date"\n  granularity = "day"\n  requested_filters = ["channel = Online"]\n}\n',
    });
    // A recorded date field the metric no longer has is said, never swapped for another date.
    expect(ledgerSeriesSource(layer, { ...reading, timeField: 'dimension:sales.paid_date' })).toEqual({ problem: 'The forecast read its history by paid date, which is no longer a date field of the forecast metric.' });
    // The readings keep the date field; forecasts on different date fields are different series.
    const entry = (timeField: string): ForecastLedgerEntryV1 => ({
      version: 1, runId: 'r', step: 1, issuedAt: '2026-11-20T00:00:00Z', metric: { ref: 'metric:sales.orders', label: 'orders' }, grain: 'day', timeField, filters: '[]',
      horizon: 1, period: '2026-11-21', label: '21 Nov 2026', lastPeriod: '2026-11-20', value: 1, low: 0, high: 2, rounding: 1, level: 0.8, method: 'seasonal_naive', labelLine: 'baseline_forecast',
    });
    const readings = ledgerSeriesReadings([entry('dimension:sales.order_date'), entry('dimension:sales.ship_date')], { now: NOW });
    expect(readings.map((one) => one.timeField)).toEqual(['dimension:sales.order_date', 'dimension:sales.ship_date']);
  });

  it('watches a forecast series only once a forecast period has happened since the last visit', () => {
    const entry = (period: string): ForecastLedgerEntryV1 => ({
      version: 1, runId: 'r', step: 1, issuedAt: '2026-10-05T00:00:00Z', metric: { ref: 'metric:orders.order_total', label: 'order total' }, grain: 'month', filters: '[]',
      horizon: 2, period, label: period, lastPeriod: '2026-09-01', value: 1, low: 0, high: 2, rounding: 1, level: 0.8, method: 'seasonal_naive', labelLine: 'baseline_forecast',
    });
    expect(ledgerSeriesReadings([entry('2026-11-01'), entry('2026-12-01')], { now: NOW })).toEqual([expect.objectContaining({ label: 'Order total', grain: 'month', entries: [expect.anything(), expect.anything()] })]);
    expect(ledgerSeriesReadings([entry('2026-11-01')], { now: NOW, since: '2026-12-02T00:00:00Z' })).toEqual([]);
    expect(ledgerSeriesReadings([entry('2026-12-01')], { now: NOW })).toEqual([]);
  });

  it('watches App monitors from their schedule\'s last run, with no query', async () => {
    const root = tempRoot('zlens-what-changed-app-');
    cpSync(FIXTURE, root, { recursive: true });
    const added = addPageMonitor(root, 'commerce-pilot', { dashboardId: 'overview', binding: 'order-lines-dataset-kpi.revenue', when: { kind: 'threshold', op: '<', value: 10_000 }, label: 'Revenue below plan' });
    let plan = await planWatched({ projectRoot: root, manifest: undefined, ledger: [], now: NOW });
    expect(plan.alerts).toEqual([expect.objectContaining({ label: 'Revenue below plan', source: expect.objectContaining({ appId: 'commerce-pilot', pageId: 'overview', scheduleId: added.scheduleId }) })]);
    expect(plan.alerts[0]!.lastRunAt).toBeUndefined();
    expect(plan.estimate).toEqual({ numbers: 1, queries: 0 });
    writeDigestState(root, 'commerce-pilot', added.scheduleId, {
      runAt: '2026-12-01T08:00:00Z',
      values: { 'order-lines-dataset-kpi.revenue': { value: 9186.5, display: '$9,186.50', label: 'Revenue' } },
      firingSince: { [added.monitor.id]: '2026-12-01T08:00:00Z' },
    });
    plan = await planWatched({ projectRoot: root, manifest: undefined, ledger: [], now: NOW });
    expect(plan.alerts[0]).toMatchObject({ lastRunAt: '2026-12-01T08:00:00Z', firingSince: '2026-12-01T08:00:00Z', message: 'Revenue below plan is $9,186.50, below $10,000.' });
    // An App the person may not open is not watched.
    plan = await planWatched({ projectRoot: root, manifest: undefined, ledger: [], now: NOW, mayOpenApp: () => false });
    expect(plan.alerts).toEqual([]);
  });
});

describe('a check', () => {
  function deps(root: string, blocks: Record<string, ManifestBlock>, read: (name: string) => Array<Record<string, unknown>>, now = NOW): WhatChangedDeps & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      projectRoot: root,
      personKey: () => 'local',
      manifest: () => ({ blocks } as unknown as DQLManifest),
      semanticLayer: () => undefined,
      ledger: () => [],
      runCertifiedQuery: async (name) => { calls.push(name); return { columns: ['MONTH', ...Object.keys(read(name)[0]!).filter((key) => key !== 'MONTH')], rows: read(name) }; },
      runSemanticSource: async () => { throw new Error('not used'); },
      now: () => now,
    };
  }

  it('reads each watched saved query once, records the visit, and keeps the result', async () => {
    const root = tempRoot('zlens-what-changed-check-');
    writeBlock(root, 'monthly_revenue', '  type = "semantic"\n  status = "certified"\n  metrics = ["revenue"]\n  time_dimension = "month"\n  granularity = "month"');
    const run = deps(root, { monthly_revenue: block('monthly_revenue') }, () => monthlyRows(9_000));
    const result = await runWhatChangedCheck(run, 'open');
    expect(run.calls).toEqual(['monthly_revenue']);
    expect(result.queries).toBe(1);
    expect(result.since).toBeUndefined();
    expect(result.items).toEqual([expect.objectContaining({ kind: 'unusual', label: 'REVENUE', source: { kind: 'certified_query', name: 'monthly_revenue', path: 'blocks/monthly_revenue.dql' } })]);
    const state = readWhatChangedState(root, 'local');
    expect(state).toMatchObject({ lastSeenAt: NOW.toISOString(), result: { computedAt: NOW.toISOString() } });

    // A refresh in the same visit keeps what the list compares with, so the item stays new.
    const refreshed = await runWhatChangedCheck({ ...run, now: () => new Date(NOW.getTime() + 60_000) }, 'refresh');
    expect(refreshed.since).toBeUndefined();
    expect(refreshed.items.map((item) => item.id)).toEqual(result.items.map((item) => item.id));

    // The next visit compares with this one: the same month is no longer new.
    const tomorrow = new Date('2026-12-04T15:00:00Z');
    const next = await runWhatChangedCheck({ ...run, now: () => tomorrow }, 'open');
    expect(next.since).toBe(new Date(NOW.getTime() + 60_000).toISOString());
    expect(next.items).toEqual([]);
    expect(next.stillStanding).toHaveLength(1);
    expect(next.text.nothing).toBe('Nothing new since your last visit on 3 Dec 2026. 1 number still stands out from before.');
  });

  it('caps the numbers watched and says how many were left out', async () => {
    const root = tempRoot('zlens-what-changed-cap-');
    const blocks: Record<string, ManifestBlock> = {};
    for (let index = 0; index < WHAT_CHANGED_MAX_WATCHED + 3; index += 1) {
      const name = `series_${String(index).padStart(2, '0')}`;
      writeBlock(root, name, '  type = "semantic"\n  status = "certified"\n  metrics = ["revenue"]\n  time_dimension = "month"\n  granularity = "month"');
      blocks[name] = block(name);
    }
    const run = deps(root, blocks, () => monthlyRows());
    const result = await runWhatChangedCheck(run, 'open');
    expect(run.calls).toHaveLength(WHAT_CHANGED_MAX_WATCHED);
    expect(result.watched).toMatchObject({ total: WHAT_CHANGED_MAX_WATCHED, cap: { limit: WHAT_CHANGED_MAX_WATCHED, left: 3 } });
    expect(result.text.cap).toBe(`Watching the first ${WHAT_CHANGED_MAX_WATCHED} numbers; 3 more numbers were not checked.`);
  });

  it('names a saved query that did not run, without its error text', async () => {
    const root = tempRoot('zlens-what-changed-fail-');
    writeBlock(root, 'monthly_revenue', '  type = "semantic"\n  status = "certified"\n  metrics = ["revenue"]\n  time_dimension = "month"\n  granularity = "month"');
    const run = { ...deps(root, { monthly_revenue: block('monthly_revenue') }, () => []), runCertifiedQuery: async () => { throw new Error('SQL compilation error: secret_table'); } };
    const result = await runWhatChangedCheck(run, 'open');
    expect(result.notChecked).toEqual([{ label: 'Monthly revenue', reason: expect.stringMatching(/^The saved query did not run this time \(reference [a-z]{8}\)\.$/) }]);
    expect(JSON.stringify(result)).not.toContain('secret_table');
  });
});

describe('the routes', () => {
  function project(): string {
    const root = tempRoot('zlens-what-changed-routes-');
    writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'wc', connections: { default: { driver: 'sqlite', filepath: 'main.sqlite' } } }));
    return root;
  }

  it('do not exist with the switch off (every standard install): the home page is exactly as before', async () => {
    const root = project();
    const port = await startLocalServer({ rootDir: root, projectRoot: root, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1', captureServer: (created) => { servers.push(created); } });
    const ask = async (path: string, method: 'GET' | 'POST') => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, method === 'POST' ? { method, headers: { 'Content-Type': 'application/json' }, body: '{"reason":"open"}' } : {});
      // The not-found page names the path it was asked for; everything else must be the same.
      return { status: response.status, body: (await response.text()).split(path).join('<path>') };
    };
    // Each answers exactly as a path that never existed does.
    expect(await ask('/api/what-changed', 'GET')).toEqual(await ask('/api/no-such-route', 'GET'));
    expect(await ask('/api/what-changed/check', 'POST')).toEqual(await ask('/api/no-such-route/check', 'POST'));
    expect((await ask('/api/what-changed', 'GET')).status).toBe(404);
    expect(existsSync(join(root, '.dql', 'local', 'private', 'what-changed'))).toBe(false);
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).not.toHaveProperty('advancedAnalytics');
  });

  it('with the switch on, give the kept list and an estimate, and run a check through start and poll', async () => {
    const root = project();
    const port = await startLocalServer({ rootDir: root, projectRoot: root, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1', advancedAnalytics: true, captureServer: (created) => { servers.push(created); } });
    const before = await (await fetch(`http://127.0.0.1:${port}/api/what-changed`)).json();
    expect(before).toEqual({ ok: true, estimate: { numbers: 0, queries: 0 } });
    const response = await fetch(`http://127.0.0.1:${port}/api/what-changed/check`, { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'respond-async, wait=20' }, body: '{"reason":"open"}' });
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; result: { text: { summary: string; when: string }; queries: number } };
    expect(body.ok).toBe(true);
    expect(body.result.queries).toBe(0);
    expect(body.result.text.summary).toMatch(/^Nothing is watched yet\./);
    expect(body.result.text.when).toBe('Computed when the app opens, not while it is closed.');
    expect(existsSync(whatChangedStatePath(root, 'local'))).toBe(true);
    const after = await (await fetch(`http://127.0.0.1:${port}/api/what-changed`)).json() as { kept?: unknown; lastSeenAt?: string };
    expect(after.kept).toEqual(body.result);
    expect(typeof after.lastSeenAt).toBe('string');
  });
});

describe('a check, with the keep-right check (the ZLens app for Snowflake)', () => {
  it('adds the held answers it reads, and leaves them out when the read fails', async () => {
    const root = tempRoot('zlens-what-changed-keep-right-');
    const base: WhatChangedDeps = {
      projectRoot: root,
      personKey: () => 'local',
      manifest: () => ({ blocks: {} } as unknown as DQLManifest),
      semanticLayer: () => undefined,
      ledger: () => [],
      runCertifiedQuery: async () => { throw new Error('not used'); },
      runSemanticSource: async () => { throw new Error('not used'); },
      now: () => NOW,
    };
    const held = await runWhatChangedCheck({ ...base, keepRight: async () => [{ name: 'net_sales', version: 1, outcome: 'held', detail: 'It returns nothing now, where it returned rows when it was approved.', foundAt: NOW.toISOString() }] }, 'open');
    expect(held.items.map((item) => [item.kind, item.label])).toEqual([['held', 'net_sales']]);
    const failed = await runWhatChangedCheck({ ...base, keepRight: async () => { throw new Error('warehouse suspended'); } }, 'refresh');
    expect(failed.items).toEqual([]);
  });
});
