/**
 * AW2 part D: what an Athena statement used reaches a notebook cell's and an Ask answer's run details, and the late
 * DPU count is read again from the connector that ran the statement. Results from any other warehouse gain nothing.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';
import { warehouseStatsOf, withWarehouseStats } from './warehouse-stats.js';

describe('the figures a result carries', () => {
  it('keeps the engine, plain counts and the query id, and nothing else', () => {
    expect(warehouseStatsOf({ queryId: 'q-1', warehouseStats: { engine: 'duckdb', engineMs: 13_100, queueMs: 40, dpuCount: 60, scannedBytes: 1, extra: 'x' } }))
      .toEqual({ engine: 'duckdb', engineMs: 13_100, queueMs: 40, dpuCount: 60, scannedBytes: 1, queryId: 'q-1' });
    expect(warehouseStatsOf({ warehouseStats: { engine: 'presto', engineMs: -1, dpuCount: Number.NaN } })).toBeUndefined();
    expect(warehouseStatsOf({ queryId: 'not a/plain id', warehouseStats: { engine: 'trino', scannedBytes: 19e9 } })).toEqual({ engine: 'trino', scannedBytes: 19e9 });
  });

  it('is nothing for a result from any other warehouse', () => {
    expect(warehouseStatsOf({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1, queryId: 'sf-1' })).toBeUndefined();
    expect(withWarehouseStats({ columns: [], rows: [] })).toEqual({});
    expect(warehouseStatsOf(null)).toBeUndefined();
  });
});

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start(connection: ConnectionConfig, executor: Partial<QueryExecutor>) {
  // No driver install in a test.
  vi.stubEnv('ZLENS_NO_EGRESS', '1');
  const root = mkdtempSync(join(tmpdir(), 'zlens-warehouse-stats-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ connections: { default: connection } }));
  mkdirSync(join(root, 'notebooks'), { recursive: true });
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: executor as QueryExecutor, connection, preferredPort: 0,
    captureServer: (created) => { servers.push(created); },
  });
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { post };
}

const athena = { driver: 'athena', region: 'us-east-1', workgroup: 'example-wg', database: 'sales' } as ConnectionConfig;

describe('a notebook query on Athena', () => {
  it('carries what the statement used, and its late DPU count is read again by query id', async () => {
    const read = vi.fn(async (queryId: string) => (queryId === 'q-athena' ? { engine: 'duckdb', engineMs: 13_100, dpuCount: 60 } : undefined));
    const app = await start(athena, {
      executeQuery: vi.fn(async () => ({ columns: [{ name: 'n', type: 'number', driverType: 'bigint' }], rows: [{ n: 1 }], rowCount: 1, executionTimeMs: 5, queryId: 'q-athena', warehouseStats: { engine: 'duckdb', engineMs: 13_100, queueMs: 20 } })),
      warehouseStats: read,
    } as unknown as Partial<QueryExecutor>);
    const query = await app.post('/api/query', { sql: 'SELECT 1 AS n' });
    expect(query.status).toBe(200);
    expect(query.body.warehouseStats).toEqual({ engine: 'duckdb', engineMs: 13_100, queueMs: 20, queryId: 'q-athena' });

    const late = await app.post('/api/warehouse-stats', { queryId: 'q-athena' });
    expect(late.body.warehouseStats).toEqual({ engine: 'duckdb', engineMs: 13_100, dpuCount: 60, queryId: 'q-athena' });
    expect((await app.post('/api/warehouse-stats', { queryId: 'q-unknown' })).body.warehouseStats).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a query on another warehouse carries nothing new', async () => {
    const app = await start({ driver: 'postgresql', host: 'db.example.test', database: 'sales' } as ConnectionConfig, {
      executeQuery: vi.fn(async () => ({ columns: [{ name: 'n', type: 'number', driverType: 'int4' }], rows: [{ n: 1 }], rowCount: 1, executionTimeMs: 5, queryId: 'pg-1' })),
    } as unknown as Partial<QueryExecutor>);
    const query = await app.post('/api/query', { sql: 'SELECT 1 AS n' });
    expect(query.status).toBe(200);
    expect(query.body).not.toHaveProperty('warehouseStats');
    expect(query.body).not.toHaveProperty('queryId');
    // An executor that cannot read figures again answers with none.
    expect((await app.post('/api/warehouse-stats', { queryId: 'pg-1' })).body.warehouseStats).toBeNull();
  });
});
