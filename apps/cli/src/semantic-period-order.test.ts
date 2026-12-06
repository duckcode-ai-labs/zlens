/**
 * Snowflake test 1, B18: "revenue by month" answered From Metrics listed the months in the order the warehouse
 * returned the groups. The semantic statement had no ORDER BY when the reading asked for no order. SQLite returns
 * GROUP BY output sorted, so a laptop showed the months in order; Snowflake does not, so the months came back mixed.
 *
 * Here the warehouse stands in for one that keeps no order: a statement with no ORDER BY gets its rows back in
 * reverse. The answer must still list the months earliest first, with the same months and the same money.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { QueryExecutor, type ConnectionConfig } from '@zlens/connectors';
import { buildManifest, resolveSemanticLayer } from '@zlens/core';
import type { AgentProvider, AgentRunRequest } from '@zlens/agent';
import { startLocalServer } from './local-runtime.js';
import { createAskPipelineRouteExecutor } from './ask-pipeline-host/host.js';
import { buildProjectVocabulary, embeddedManifestRelations } from './ask-pipeline-host/vocabulary-source.js';

const TABLE = 'main.sales';
/** Money per month, every month from November 2011 to February 2012 (no month missing, so none is filled in). */
const MONTHS: Array<[string, number]> = [['2011-11', 40], ['2011-12', 75], ['2012-01', 20], ['2012-02', 55]];

function salesProject() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-period-order-'));
  const db = new Database(join(projectRoot, 'sales.sqlite'));
  db.exec('CREATE TABLE sales (sold_on TEXT, amount REAL, store TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?)');
  for (const [month, money] of MONTHS) {
    insert.run(`${month}-03`, money / 2, 'North');
    insert.run(`${month}-17`, money / 2, 'South');
  }
  db.close();
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({
    project: 'sales', manifestVersion: 3, modeling: { mode: 'warehouse-first' },
    connections: { default: { driver: 'sqlite', filepath: './sales.sqlite' } },
  }));
  mkdirSync(join(projectRoot, 'semantic-layer', 'metrics'), { recursive: true });
  mkdirSync(join(projectRoot, 'semantic-layer', 'dimensions'), { recursive: true });
  writeFileSync(join(projectRoot, 'semantic-layer', 'metrics', 'revenue.yaml'), `name: revenue\nlabel: Revenue\ndescription: Money from every sale.\nsql: amount\ntype: sum\ntable: ${TABLE}\n`);
  writeFileSync(join(projectRoot, 'semantic-layer', 'dimensions', 'sold_on.yaml'), `name: sold_on\nlabel: Sold on\ndescription: Day of the sale\nsql: sold_on\ntype: date\ntable: ${TABLE}\nisTimeDimension: true\n`);
  return projectRoot;
}

/** The warehouse catalog synced, as a project has it once connected. */
async function syncCatalog(projectRoot: string): Promise<void> {
  const executor = new QueryExecutor();
  let server: Server | undefined;
  try {
    const port = await startLocalServer({ rootDir: projectRoot, projectRoot, executor, preferredPort: 0, captureServer: (created: Server) => { server = created; } });
    expect((await fetch(`http://127.0.0.1:${port}/api/connections/default/metadata-sync`, { method: 'POST' })).ok).toBe(true);
  } finally {
    server?.closeAllConnections();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    await executor.disconnect();
  }
}

/** Ask "What was revenue by month?" with a reading that groups by month and asks for no order and no limit. */
async function revenueByMonth(projectRoot: string) {
  const semanticLayer = resolveSemanticLayer(undefined, projectRoot)!;
  const manifest = buildManifest({ projectRoot });
  const vocabulary = buildProjectVocabulary({ semanticLayer, manifest, driver: 'sqlite', relations: embeddedManifestRelations(manifest, projectRoot) });
  const timeRef = vocabulary.entries.find((entry) => entry.kind === 'dimension' && entry.physical?.relation === TABLE && entry.physical?.column === 'sold_on')?.ref;
  if (!timeRef) throw new Error('the semantic date is not in the vocabulary');
  const reading = JSON.stringify({
    version: 1, kind: 'analytics', reading: 'revenue by month from November 2011 to February 2012.',
    measures: [{ ref: 'metric:revenue' }], groupBy: [{ ref: timeRef, role: 'time', grain: 'month' }], display: [], filters: [], unresolved: [],
    provenance: { 'metric:revenue': 'q:revenue' }, expectedShape: 'trend',
    time: { ref: timeRef, grain: 'month', window: { start: '2011-11-01', end: '2012-03-01' } },
  });
  const provider: AgentProvider = { name: 'ollama', available: async () => true, generate: async () => reading };
  const executor = new QueryExecutor();
  const connection = { driver: 'sqlite', filepath: join(projectRoot, 'sales.sqlite') } as ConnectionConfig;
  const executed: string[] = [];
  const run = createAskPipelineRouteExecutor({
    projectRoot,
    // A warehouse that keeps no order: with no ORDER BY, the groups come back in reverse.
    executor: {
      executeQuery: async (sql: string, params: unknown[], vars: Record<string, unknown>, target: ConnectionConfig) => {
        executed.push(sql);
        const result = await executor.executeQuery(sql, params as never, vars as never, target);
        return /\border\s+by\b/i.test(sql) ? result : { ...result, rows: [...result.rows].reverse() };
      },
    } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => semanticLayer,
    getManifest: () => ({ snapshotId: 'snapshot:sales', manifest }),
    selectProvider: async () => provider,
    semanticEngine: async () => 'native',
    compileSemantic: async (request) => {
      const composed = semanticLayer.composeQuery({ ...request, driver: 'sqlite' } as never);
      if (!composed) throw new Error('not composable');
      return { sql: composed.sql, engine: 'native' } as never;
    },
    priorIntent: () => undefined,
  });
  try {
    const result = await run({ runId: 'run:revenue-by-month', request: { question: 'What was revenue by month?', requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => undefined }) as any;
    return { result, executed };
  } finally {
    await executor.disconnect();
  }
}

describe('B18: an answer by period lists the periods in date order', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('From Metrics, by month, on a warehouse that keeps no order: the months come back earliest first', async () => {
    const projectRoot = salesProject();
    roots.push(projectRoot);
    await syncCatalog(projectRoot);
    const { result, executed } = await revenueByMonth(projectRoot);
    expect(result.trustState, JSON.stringify(result.artifacts?.[0]?.payload?.askPipeline?.refusals ?? result)).toBe('governed');
    expect(result.artifacts?.[0]?.payload?.sourceTier).toBe('semantic_layer');
    const statement = executed.find((sql) => /SUM\(amount\)/i.test(sql));
    expect(statement, executed.join('\n---\n')).toBeDefined();
    const rows = (result.artifacts?.[0]?.payload?.result?.rows ?? []) as Array<Record<string, unknown>>;
    const months = rows.map((row) => String(Object.values(row)[0]).slice(0, 7));
    expect(months).toEqual(MONTHS.map(([month]) => month));
    // The same rows: every month once, with its money.
    expect(rows.map((row) => Number(row.revenue))).toEqual(MONTHS.map(([, money]) => money));
    // The statement asks for the order; the warehouse is not trusted to give it.
    expect(statement).toMatch(/\bORDER\s+BY\b[^)]*\bASC\b/i);
  }, 60_000);
});
