import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor, QueryResult } from '@zlens/connectors';
import type { SnowflakeQueryExecutor } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';
import { chosenViews, importSemanticViews, listSemanticViews, semanticViewGrantLine } from './snowflake-semantic-views.js';

/**
 * "Import my Snowflake semantic views" in the ZLens app for Snowflake (D14):
 * the list, the grant line, the import and its summary, and the routes, which
 * answer only inside the Snowflake app. Recorded metadata in Snowflake's
 * documented format, not a live account.
 */
const row = (object_kind: string | null, object_name: string | null, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
const ORDERS_DESC = [
  row('TABLE', 'ORDERS', null, 'BASE_TABLE_DATABASE_NAME', 'SALES'),
  row('TABLE', 'ORDERS', null, 'BASE_TABLE_SCHEMA_NAME', 'PUBLIC'),
  row('TABLE', 'ORDERS', null, 'BASE_TABLE_NAME', 'ORDERS'),
  row('TABLE', 'ORDERS', null, 'PRIMARY_KEY', '["ORDER_ID"]'),
  row('DIMENSION', 'STATUS', 'ORDERS', 'EXPRESSION', 'STATUS'),
  row('DIMENSION', 'STATUS', 'ORDERS', 'DATA_TYPE', 'VARCHAR(16777216)'),
  row('METRIC', 'REVENUE', 'ORDERS', 'EXPRESSION', 'SUM(AMOUNT)'),
  row('METRIC', 'REVENUE_7D', 'ORDERS', 'EXPRESSION', 'SUM(orders.revenue) OVER (ORDER BY orders.status ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)'),
];
const FINANCE_DESC = [
  row('TABLE', 'LEDGER', null, 'BASE_TABLE_DATABASE_NAME', 'FINANCE'),
  row('TABLE', 'LEDGER', null, 'BASE_TABLE_SCHEMA_NAME', 'GL'),
  row('TABLE', 'LEDGER', null, 'BASE_TABLE_NAME', 'LEDGER'),
  row('TABLE', 'LEDGER', null, 'PRIMARY_KEY', '["ENTRY_ID"]'),
  row('METRIC', 'BOOKED', 'LEDGER', 'EXPRESSION', 'SUM(AMOUNT)'),
];

function metadata(sent: string[] = []): SnowflakeQueryExecutor {
  return async (sql) => {
    sent.push(sql);
    if (sql === 'SHOW SEMANTIC VIEWS IN ACCOUNT') {
      return { rows: [
        { name: 'ORDERS_SV', database_name: 'SALES', schema_name: 'PUBLIC', comment: 'Orders' },
        { name: 'FINANCE_SV', database_name: 'FINANCE', schema_name: 'GL' },
        { name: 'INTERNAL_SV', database_name: 'ZLENS_APP', schema_name: 'CORE' },
      ] };
    }
    if (sql.startsWith('DESC SEMANTIC VIEW "SALES"."PUBLIC"."ORDERS_SV"')) return { rows: ORDERS_DESC };
    if (sql.startsWith('DESC SEMANTIC VIEW "FINANCE"."GL"."FINANCE_SV"')) return { rows: FINANCE_DESC };
    if (sql.startsWith('SELECT SYSTEM$READ_YAML')) return { rows: [{ VIEW_YAML: 'name: V\ntables: []\n' }] };
    if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) return { rows: [] };
    throw new Error(`unexpected: ${sql}`);
  };
}

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const project = () => {
  const root = mkdtempSync(join(tmpdir(), 'zlens-app-sv-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), '{}\n');
  return root;
};

describe('Import my Snowflake semantic views: the list, the grant line, the import', () => {
  it('the grant line names the app, and SELECT on the views (as Phase 0 read them)', () => {
    expect(semanticViewGrantLine('ZLENS_APP')).toBe('GRANT SELECT ON ALL SEMANTIC VIEWS IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;');
    expect(semanticViewGrantLine()).toContain('TO APPLICATION <this app>;');
  });

  it('lists the views the app can see, without its own, sorted; when SHOW fails the list is empty and says why', async () => {
    const listed = await listSemanticViews({ executeQuery: metadata(), projectRoot: project(), appName: 'ZLENS_APP' });
    expect(listed.views.map((view) => `${view.database}.${view.schema}.${view.name}`)).toEqual(['FINANCE.GL.FINANCE_SV', 'SALES.PUBLIC.ORDERS_SV']);
    expect(listed.views[1]).toMatchObject({ comment: 'Orders', imported: false });
    expect(listed.grant).toContain('ZLENS_APP');
    const failed = await listSemanticViews({ executeQuery: async () => { throw new Error('Insufficient privileges\nmore'); }, projectRoot: project() });
    expect(failed).toMatchObject({ views: [], error: 'Insufficient privileges' });
  });

  it('when IN ACCOUNT lists nothing, it asks each database granted to the app', async () => {
    const sent: string[] = [];
    const listed = await listSemanticViews({
      projectRoot: project(), databases: ['SALES', 'FINANCE'],
      executeQuery: async (sql) => {
        sent.push(sql);
        if (sql === 'SHOW SEMANTIC VIEWS IN ACCOUNT') return { rows: [] };
        if (sql === 'SHOW SEMANTIC VIEWS IN DATABASE "SALES"') return { rows: [{ name: 'ORDERS_SV', database_name: 'SALES', schema_name: 'PUBLIC' }] };
        throw new Error('Database does not exist or not authorized.');
      },
    });
    expect(sent).toEqual(['SHOW SEMANTIC VIEWS IN ACCOUNT', 'SHOW SEMANTIC VIEWS IN DATABASE "SALES"', 'SHOW SEMANTIC VIEWS IN DATABASE "FINANCE"']);
    expect(listed.views.map((view) => view.name)).toEqual(['ORDERS_SV']);
    expect(listed.error).toBeUndefined();
  });

  it('accepts one to 50 views, each with its database, schema and name', () => {
    expect(chosenViews({ views: [{ database: 'A', schema: 'B', name: 'C' }, { database: 'a', schema: 'b', name: 'c' }] })).toEqual({ views: [{ database: 'A', schema: 'B', name: 'C' }] });
    expect(chosenViews({ views: [] })).toEqual({ error: 'Choose at least one semantic view.' });
    expect(chosenViews({ views: [{ database: 'A', schema: '', name: 'C' }] })).toEqual({ error: 'Each view needs its database, schema and name.' });
    expect(chosenViews(null)).toEqual({ error: 'Choose at least one semantic view.' });
  });

  it('imports the chosen views and says what each gave, what was left out and why, and which base tables ZLens cannot read', async () => {
    const root = project();
    const result = await importSemanticViews({
      executeQuery: metadata(), projectRoot: root, grantedDatabases: ['SALES'],
      views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV' }, { database: 'FINANCE', schema: 'GL', name: 'FINANCE_SV' }],
    });
    expect(result.counts.metric).toBe(2);
    expect(result.views.map((view) => [view.view, view.imported.metrics])).toEqual([['SALES.PUBLIC.ORDERS_SV', 1], ['FINANCE.GL.FINANCE_SV', 1]]);
    expect(result.views[0]!.leftOut).toEqual([{ kind: 'metric', name: 'REVENUE_7D', reason: 'it is a window function metric, which ZLens does not run yet' }]);
    expect(result.unreadableBaseTables).toEqual([{ view: 'FINANCE.GL.FINANCE_SV', table: 'FINANCE.GL.LEDGER' }]);
    // The list marks what was imported; importing again without a view removes it from the model, and says so.
    expect((await listSemanticViews({ executeQuery: metadata(), projectRoot: root })).views.filter((view) => view.imported).map((view) => view.name)).toEqual(['FINANCE_SV', 'ORDERS_SV']);
    const again = await importSemanticViews({ executeQuery: metadata(), projectRoot: root, views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV' }] });
    expect(again.removedViews).toEqual(['FINANCE.GL.FINANCE_SV']);
    expect(again.counts.metric).toBe(1);
  });

  it('a view whose files would replace the project\'s own files is left out whole', async () => {
    const root = project();
    mkdirSync(join(root, 'semantic-layer', 'metrics', 'gl'), { recursive: true });
    writeFileSync(join(root, 'semantic-layer', 'metrics', 'gl', 'booked.yaml'), 'name: booked\n');
    const result = await importSemanticViews({
      executeQuery: metadata(), projectRoot: root,
      views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV' }, { database: 'FINANCE', schema: 'GL', name: 'FINANCE_SV' }],
    });
    expect(result.skippedViews).toEqual([{ view: 'FINANCE.GL.FINANCE_SV', filePath: 'semantic-layer/metrics/gl/booked.yaml' }]);
    expect(result.counts.metric).toBe(1);
  });
});

/** A warehouse that answers the semantic view metadata through the app's connection. */
function appWarehouse() {
  const statements: string[] = [];
  const answer = metadata(statements);
  const run = async (sql: string): Promise<QueryResult> => {
    if (sql.includes('CURRENT_ACCOUNT()')) return { columns: [], rows: [{ DQL_ACCOUNT: 'ORG-TEST', DQL_DATABASE: 'SALES', DQL_ROLE: 'APP', DQL_WAREHOUSE: 'WH' }], rowCount: 1, executionTimeMs: 1 };
    try {
      const rows = (await answer(sql)).rows;
      return { columns: [], rows, rowCount: rows.length, executionTimeMs: 1 };
    } catch {
      return { columns: [], rows: [], rowCount: 0, executionTimeMs: 1 };
    }
  };
  const executor = {
    executePositional: (sql: string) => run(sql),
    executeQuery: (sql: string) => run(sql),
    disconnect: async () => undefined,
  } as unknown as QueryExecutor;
  return { executor, statements };
}

const appSettings: SnowflakeAppQuery = (async (sql: string) => {
  if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'jsmith' }];
  if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
  if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'PUBLIC' }];
  if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'ORDERS' }];
  return [];
}) as SnowflakeAppQuery;

async function start(options: { snowflakeApp: boolean }) {
  const root = project();
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify(options.snowflakeApp
    ? { project: 'sf', connections: { default: { driver: 'snowflake', account: 'test-account', username: 'app', database: 'SALES' } } }
    : { project: 'laptop', connections: { default: { driver: 'duckdb', filepath: ':memory:' } } }));
  const warehouse = appWarehouse();
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: warehouse.executor, preferredPort: 0, host: '127.0.0.1',
    ...(options.snowflakeApp
      ? { snowflakeIngress: {}, snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 }, snowflakeAppQuery: appSettings }
      : {}),
    captureServer: (created) => { servers.push(created); },
  });
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'Sf-Context-Current-User': 'JSMITH', 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  return { call, warehouse };
}

describe('the routes: the Snowflake app only', () => {
  it('a laptop install answers 404 and sends nothing to the warehouse (standard OSS unchanged)', async () => {
    const laptop = await start({ snowflakeApp: false });
    const listed = await laptop.call('/api/snowflake-app/semantic-views');
    expect(listed.status).toBe(404);
    expect(await listed.json()).toMatchObject({ managed: false });
    const imported = await laptop.call('/api/snowflake-app/semantic-views/import', { method: 'POST', body: JSON.stringify({ views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV' }] }) });
    expect(imported.status).toBe(404);
    expect(laptop.warehouse.statements.filter((sql) => /SEMANTIC/.test(sql))).toEqual([]);
  });

  it('the app lists the views, imports the chosen one, and the model answers with its metric', async () => {
    const app = await start({ snowflakeApp: true });
    const listed = await (await app.call('/api/snowflake-app/semantic-views')).json() as { views: Array<{ name: string }>; grant: string };
    expect(listed.views.map((view) => view.name)).toEqual(['FINANCE_SV', 'ORDERS_SV']);
    expect(listed.grant).toBe('GRANT SELECT ON ALL SEMANTIC VIEWS IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ZLENS_APP;');
    expect((await app.call('/api/snowflake-app/semantic-views/import', { method: 'POST', body: JSON.stringify({ views: [] }) })).status).toBe(400);
    const response = await app.call('/api/snowflake-app/semantic-views/import', { method: 'POST', body: JSON.stringify({ views: [{ database: 'SALES', schema: 'PUBLIC', name: 'ORDERS_SV' }] }) });
    expect(response.status).toBe(200);
    const imported = await response.json() as { counts: Record<string, number>; views: Array<{ view: string; leftOut: unknown[] }>; unreadableBaseTables: unknown[] };
    expect(imported.counts.metric).toBe(1);
    expect(imported.views[0]).toMatchObject({ view: 'SALES.PUBLIC.ORDERS_SV', leftOut: [{ name: 'REVENUE_7D' }] });
    expect(imported.unreadableBaseTables).toEqual([]);
    const layer = await (await app.call('/api/semantic-layer')).json() as { metrics?: Array<{ name: string }> };
    expect(JSON.stringify(layer)).toContain('revenue');
  }, 30_000);
});
