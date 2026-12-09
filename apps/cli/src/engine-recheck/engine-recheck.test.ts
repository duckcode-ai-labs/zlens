/**
 * AW2 part F through the server: an Athena workgroup switched from engine v3 to the DuckDB engine. The executor is a
 * stub whose results carry `warehouseStats.engine` and which records the engine as the real `QueryExecutor` does.
 * A ratio written with `100.0 *` gives the same number on both engines; one written with whole numbers gives 1 on
 * engine v3 and 1.86 on DuckDB, as in the proof run. A project on any other warehouse sees nothing new.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordObservedSqlEngine, resetObservedSqlEngines, type ConnectionConfig, type QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from '../local-runtime.js';
import { applyCompanionCertification, buildCertificationReceipt } from '../certification-receipt.js';
import { sqlEngineStatePath } from './engine-state.js';

const athena = { driver: 'athena', region: 'us-east-1', workgroup: 'example-wg', database: 'sales' } as ConnectionConfig;
const postgres = { driver: 'postgresql', host: 'db.example.test', database: 'sales' } as ConnectionConfig;

const RATIO = `block "failed_share" {
  domain = "ops"
  status = "certified"
  owner = "ops-team"
  query = """SELECT 100.0 * failed / total AS failed_share FROM example_orders"""
  tests {
    assert row_count > 0
  }
}
`;
const WHOLE_NUMBERS = `block "failed_share_whole" {
  domain = "ops"
  status = "certified"
  owner = "ops-team"
  query = """SELECT 100 * failed / total AS failed_share FROM example_orders"""
}
`;

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  resetObservedSqlEngines();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeCertified(root: string, file: string, source: string): void {
  writeFileSync(join(root, 'blocks/ops', `${file}.dql`), source);
  const receipt = buildCertificationReceipt({ source, certifiedBy: 'ops-team', via: 'block-studio', now: new Date('2026-11-01T00:00:00.000Z') });
  writeFileSync(join(root, 'semantic-layer/blocks/ops', `${file}.yaml`), applyCompanionCertification(`name: ${/block "([^"]+)"/.exec(source)![1]}\n`, 'certified', receipt));
}

async function start(connection: ConnectionConfig) {
  vi.stubEnv('ZLENS_NO_EGRESS', '1');
  const root = mkdtempSync(join(tmpdir(), 'zlens-engine-recheck-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ connections: { lake: connection } }));
  mkdirSync(join(root, 'notebooks'), { recursive: true });
  mkdirSync(join(root, 'blocks/ops'), { recursive: true });
  mkdirSync(join(root, 'semantic-layer/blocks/ops'), { recursive: true });
  writeCertified(root, 'failed_share', RATIO);
  writeCertified(root, 'failed_share_whole', WHOLE_NUMBERS);

  const warehouse = { engine: connection.driver === 'athena' ? 'trino' : undefined as string | undefined, statements: 0 };
  const executeQuery = vi.fn(async (sql: string, _params: unknown, _variables: unknown, used: ConnectionConfig) => {
    warehouse.statements += 1;
    // 7 failed of 376: 1.86 %; whole-number division on engine v3 drops the fraction.
    const value = /100\.0 \*/.test(sql) || warehouse.engine === 'duckdb' ? 1.86 : 1;
    if (warehouse.engine) recordObservedSqlEngine(used, warehouse.engine);
    return {
      columns: [{ name: 'failed_share', type: 'number', driverType: 'double' }],
      rows: [{ failed_share: value }],
      rowCount: 1,
      executionTimeMs: 5,
      ...(warehouse.engine ? { queryId: `q-${warehouse.statements}`, warehouseStats: { engine: warehouse.engine, engineMs: 5 } } : {}),
    };
  });
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: { executeQuery } as unknown as QueryExecutor, connection, preferredPort: 0,
    captureServer: (created) => { servers.push(created); },
  });
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const runBlock = (file: string, source: string) => call('POST', '/api/block-studio/run', { source, path: `blocks/ops/${file}.dql` });
  return { root, warehouse, call, runBlock, executeQuery };
}

describe('an Athena workgroup that moved from engine v3 to the DuckDB engine', () => {
  it('records the change, says so, and a re-check finds the whole-number ratio differs (1 on v3, 1.86 on DuckDB)', async () => {
    const app = await start(athena);
    // Run on engine v3 in Block Studio: each block's v3 result is kept; the engine is a first sighting, not a change.
    expect((await app.runBlock('failed_share', RATIO)).status).toBe(200);
    expect((await app.runBlock('failed_share_whole', WHOLE_NUMBERS)).body.result.rows).toEqual([{ failed_share: 1 }]);
    expect(JSON.parse(readFileSync(sqlEngineStatePath(app.root), 'utf-8')).connections).toEqual({ lake: { engine: 'trino', seenAt: expect.any(String) } });
    expect((await app.call('GET', '/api/engine-changes')).body).toEqual({ notices: [], blocks: {} });

    // The workgroup is switched: the next statement says so.
    app.warehouse.engine = 'duckdb';
    await app.call('POST', '/api/query', { sql: 'SELECT 1 AS n' });
    const changed = (await app.call('GET', '/api/engine-changes')).body;
    expect(changed.notices).toEqual([expect.objectContaining({
      connection: 'lake', from: 'trino', to: 'duckdb', action: 'Re-check them',
      text: 'This Athena workgroup now runs on the DuckDB engine. 2 certified blocks were last checked on engine v3.',
    })]);
    // Both keep their certified badge, with a note.
    expect(changed.blocks.failed_share).toMatchObject({ state: 'unchecked', text: 'Not yet checked on the DuckDB engine.' });
    expect(changed.blocks.failed_share_whole).toMatchObject({ state: 'unchecked' });

    const before = app.executeQuery.mock.calls.length;
    const recheck = await app.call('POST', '/api/engine-changes/recheck', {});
    expect(recheck.status).toBe(200);
    // Each certified block ran once, on the new engine.
    expect(app.executeQuery.mock.calls.length - before).toBe(2);
    expect(recheck.body).toMatchObject({ connection: 'lake', engine: 'duckdb' });
    const lines = Object.fromEntries((recheck.body.lines as Array<{ block: string; status: string; text: string }>).map((line) => [line.block, line]));
    expect(lines.failed_share).toMatchObject({ status: 'matches', text: 'failed_share: matches its last result on engine v3.' });
    expect(lines.failed_share_whole).toMatchObject({
      status: 'differs',
      text: 'failed_share_whole: differs from engine v3 at row 1, column failed_share: 1 on engine v3, 1.86 on the DuckDB engine.',
    });
    expect(recheck.body.summary).toBe('2 certified blocks re-checked: 1 matches, 1 differs.');

    // Re-checked: the notice goes; the block that differs is flagged for its owner and keeps its badge.
    const after = (await app.call('GET', '/api/engine-changes')).body;
    expect(after.notices).toEqual([]);
    expect(after.blocks).toEqual({
      failed_share_whole: expect.objectContaining({ state: 'differs', text: 'Differs on the DuckDB engine: needs its owner (ops-team).' }),
    });
    expect(readFileSync(join(app.root, 'blocks/ops/failed_share_whole.dql'), 'utf-8')).toContain('status = "certified"');
  });

  it('a re-check with no earlier result runs the tests only, and the notice can be dismissed', async () => {
    const app = await start(athena);
    await app.call('POST', '/api/query', { sql: 'SELECT 1 AS n' });
    app.warehouse.engine = 'duckdb';
    await app.call('POST', '/api/query', { sql: 'SELECT 1 AS n' });
    expect((await app.call('GET', '/api/engine-changes')).body.notices).toHaveLength(1);
    // Only the project's own connection names are used: any other value is refused and writes nothing.
    const stateBefore = readFileSync(sqlEngineStatePath(app.root), 'utf-8');
    for (const connection of ['__proto__', 'not-a-connection']) {
      for (const route of ['/api/engine-changes/dismiss', '/api/engine-changes/recheck']) {
        const refused = await app.call('POST', route, { connection });
        expect(refused.status).toBe(404);
        expect(refused.body.code).toBe('CONNECTION_NOT_FOUND');
      }
    }
    expect(readFileSync(sqlEngineStatePath(app.root), 'utf-8')).toBe(stateBefore);
    expect((await app.call('POST', '/api/engine-changes/dismiss', { connection: 'lake' })).body).toEqual({ ok: true, dismissed: true });
    const dismissed = (await app.call('GET', '/api/engine-changes')).body;
    expect(dismissed.notices).toEqual([]);
    expect(dismissed.blocks.failed_share).toMatchObject({ state: 'unchecked' });

    const recheck = await app.call('POST', '/api/engine-changes/recheck', { connection: 'lake' });
    const lines = Object.fromEntries((recheck.body.lines as Array<{ block: string; status: string; text: string }>).map((line) => [line.block, line]));
    expect(lines.failed_share).toMatchObject({ status: 'no_earlier_result', text: 'failed_share: no earlier result to compare; its test passes on the DuckDB engine.' });
    expect(lines.failed_share_whole).toMatchObject({ status: 'no_earlier_result', text: 'failed_share_whole: no earlier result to compare; it declares no tests.' });
    expect((await app.call('GET', '/api/engine-changes')).body.blocks).toEqual({});
  });
});

describe('a project on any other warehouse', () => {
  it('records nothing, shows nothing, keeps its run summaries as before and refuses a re-check', async () => {
    const app = await start(postgres);
    const run = await app.runBlock('failed_share', RATIO);
    expect(run.status).toBe(200);
    expect(run.body).not.toHaveProperty('targetRef');
    await app.call('POST', '/api/query', { sql: 'SELECT 1 AS n' });
    expect(existsSync(sqlEngineStatePath(app.root))).toBe(false);
    expect((await app.call('GET', '/api/engine-changes')).body).toEqual({ notices: [], blocks: {} });
    const summaries = join(app.root, '.dql', 'runs', 'block-studio');
    const [summary] = readdirSync(summaries);
    expect(Object.keys(JSON.parse(readFileSync(join(summaries, summary), 'utf-8'))).sort()).toEqual(['blockPath', 'columns', 'executionTime', 'ranAt', 'rowCount', 'sourceFingerprint', 'version']);
    const before = app.executeQuery.mock.calls.length;
    const recheck = await app.call('POST', '/api/engine-changes/recheck', {});
    expect(recheck.status).toBe(400);
    expect(recheck.body.error).toContain('only an Athena workgroup changes engine');
    expect(app.executeQuery.mock.calls.length).toBe(before);
  });
});
