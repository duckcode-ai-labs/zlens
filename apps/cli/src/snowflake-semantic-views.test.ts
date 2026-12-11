import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** A view with two verified queries (the ZLens app for Snowflake drafts them; the standard import leaves them out). */
const RETAIL_DESC = [
  row('TABLE', 'STORE_SALES', null, 'BASE_TABLE_DATABASE_NAME', 'SALES'),
  row('TABLE', 'STORE_SALES', null, 'BASE_TABLE_SCHEMA_NAME', 'RETAIL'),
  row('TABLE', 'STORE_SALES', null, 'BASE_TABLE_NAME', 'STORE_SALES'),
  row('TABLE', 'STORE_SALES', null, 'PRIMARY_KEY', '["SALE_ID"]'),
  row('DIMENSION', 'STORE', 'STORE_SALES', 'EXPRESSION', 'STORE_NAME'),
  row('FACT', 'SALE_AMOUNT', 'STORE_SALES', 'EXPRESSION', 'AMOUNT'),
  row('METRIC', 'TOTAL_SALES', 'STORE_SALES', 'EXPRESSION', 'SUM(store_sales.sale_amount)'),
  row('AI_VERIFIED_QUERY', 'SALES_BY_STORE', null, 'QUESTION', 'What were sales by store?'),
  row('AI_VERIFIED_QUERY', 'SALES_BY_STORE', null, 'SQL', 'SELECT store, SUM(sale_amount) AS sales FROM __store_sales GROUP BY store'),
  row('AI_VERIFIED_QUERY', 'SALES_BY_STORE', null, 'VERIFIED_AT', '1796912699'),
  row('AI_VERIFIED_QUERY', 'SALES_BY_STORE', null, 'VERIFIED_BY', 'Retail analyst'),
  row('AI_VERIFIED_QUERY', 'SALES_BY_STORE', null, 'ONBOARDING_QUESTION', 'TRUE'),
  row('AI_VERIFIED_QUERY', 'MADE_UP_COLUMN', null, 'QUESTION', 'What was the margin?'),
  row('AI_VERIFIED_QUERY', 'MADE_UP_COLUMN', null, 'SQL', 'SELECT SUM(margin) AS margin FROM __store_sales'),
  row('AI_VERIFIED_QUERY', 'MADE_UP_COLUMN', null, 'VERIFIED_AT', '1700000000'),
];

/** The same view after a ZLens send-back was applied: a ZLENS_ entry, and the CA extension Snowflake adds on that apply. */
const RETAIL_AFTER_SEND_DESC = [
  ...RETAIL_DESC.filter((item) => item.object_name !== 'MADE_UP_COLUMN'),
  row('EXTENSION', 'CA', null, 'VALUE', '{"tables":[{"name":"STORE_SALES","dimensions":[{"name":"STORE"}],"facts":[{"name":"SALE_AMOUNT"}],"metrics":[{"name":"TOTAL_SALES"}]}]}'),
  row('AI_VERIFIED_QUERY', 'ZLENS_SALES_BY_STORE', null, 'QUESTION', 'What were sales by store'),
  row('AI_VERIFIED_QUERY', 'ZLENS_SALES_BY_STORE', null, 'SQL', "SELECT store AS store_name, SUM(sale_amount) AS total, 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.' AS certified FROM __store_sales GROUP BY store"),
  row('AI_VERIFIED_QUERY', 'ZLENS_SALES_BY_STORE', null, 'VERIFIED_AT', '1796803200'),
  row('AI_VERIFIED_QUERY', 'ZLENS_SALES_BY_STORE', null, 'VERIFIED_BY', 'Jo Smith via ZLens, Certified v1'),
  row('AI_VERIFIED_QUERY', 'ZLENS_SALES_BY_STORE', null, 'ONBOARDING_QUESTION', 'FALSE'),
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
    if (sql.startsWith('DESC SEMANTIC VIEW "SALES"."RETAIL"."RETAIL_SV"')) return { rows: RETAIL_DESC };
    if (sql.startsWith('DESC SEMANTIC VIEW "SALES"."RETAIL"."RETAIL_SENT_SV"')) return { rows: RETAIL_AFTER_SEND_DESC };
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
    // Verified queries, run as Cortex Analyst runs them: one answers, one reads a column the table does not have.
    if (sql.startsWith('WITH __store_sales AS (')) {
      statements.push(sql);
      if (sql.includes('SUM(margin)')) throw new Error("SQL compilation error: error line 8 at position 4\ninvalid identifier 'MARGIN'");
      return { columns: [{ name: 'STORE', type: 'string', driverType: 'TEXT' }, { name: 'SALES', type: 'number', driverType: 'NUMBER' }], rows: [{ STORE: 'North', SALES: 120 }, { STORE: 'South', SALES: 80 }], rowCount: 2, executionTimeMs: 1 };
    }
    // The project's certified saved query for the same question.
    if (sql.includes('FROM SALES.RETAIL.STORE_SALES GROUP BY store_name')) {
      statements.push(sql);
      return { columns: [{ name: 'STORE_NAME', type: 'string', driverType: 'TEXT' }, { name: 'TOTAL', type: 'number', driverType: 'NUMBER' }], rows: [{ STORE_NAME: 'South', TOTAL: 80 }, { STORE_NAME: 'North', TOTAL: 120 }], rowCount: 2, executionTimeMs: 1 };
    }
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

async function start(options: { snowflakeApp: boolean; files?: Record<string, string> }) {
  const root = project();
  for (const [path, content] of Object.entries(options.files ?? {})) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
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

describe('verified queries: drafted with a check-up in the app only', () => {
  const RETAIL = { database: 'SALES', schema: 'RETAIL', name: 'RETAIL_SV' };

  it('switched off (the standard import, and the app import without the option): listed as left out with today\'s words, nothing drafted', async () => {
    const root = project();
    const sent: string[] = [];
    const result = await importSemanticViews({ executeQuery: metadata(sent), projectRoot: root, views: [RETAIL] });
    expect(result.views[0]!.leftOut).toEqual([{ kind: 'verified_query', name: '2 verified queries', reason: 'verified queries are not imported yet' }]);
    expect(result.views[0]!.notes).toContain('2 verified queries not imported: verified queries are not imported yet');
    expect('verifiedQueries' in result).toBe(false);
    expect('verifiedQueries' in result.views[0]!).toBe(false);
    expect(existsSync(join(root, 'blocks'))).toBe(false);
    expect(existsSync(join(root, '.dql', 'local', 'snowflake-verified-queries.json'))).toBe(false);
    expect(sent.filter((sql) => sql.startsWith('WITH '))).toEqual([]);
    // The manifest the standard import writes has no verified queries either.
    expect(readFileSync(join(root, 'semantic-layer', 'imports', 'manifest.json'), 'utf-8')).not.toContain('verifiedQueries');
  });

  it('switched on: each verified query drafted and run once; the manifest still holds no verified query', async () => {
    const root = project();
    const ran: string[] = [];
    const result = await importSemanticViews({
      executeQuery: metadata(), projectRoot: root, views: [RETAIL],
      verifiedQueries: {
        now: new Date('2026-12-10T12:00:00Z'),
        run: async (sql) => {
          ran.push(sql);
          if (sql.includes('SUM(margin)')) throw new Error("invalid identifier 'MARGIN'");
          return { columns: ['STORE', 'SALES'], rows: [{ STORE: 'North', SALES: 120 }] };
        },
      },
    });
    expect(result.views[0]!.leftOut).toEqual([]);
    expect(result.verifiedQueries!.summary).toMatchObject({ total: 2, drafted: 2, runs: 1, broken: 1, noOwner: 1, old: 1 });
    expect(result.verifiedQueries!.queries.map((entry) => [entry.path, entry.statuses])).toEqual([
      ['blocks/_drafts/sales_by_store.dql', ['runs']],
      ['blocks/_drafts/made_up_column.dql', ['broken', 'no_owner', 'old']],
    ]);
    expect(ran[0]).toBe('WITH __store_sales AS (\n  SELECT\n    STORE_NAME AS store,\n    AMOUNT AS sale_amount,\n    SALE_ID\n  FROM SALES.RETAIL.STORE_SALES\n)\nSELECT store, SUM(sale_amount) AS sales FROM __store_sales GROUP BY store');
    expect(readFileSync(join(root, 'semantic-layer', 'imports', 'manifest.json'), 'utf-8')).not.toContain('verifiedQueries');
  });

  it('a view that could not be described was not read: the drafts of its verified queries stay', async () => {
    const root = project();
    const verifiedQueries = { now: new Date('2026-12-10T12:00:00Z'), run: async () => ({ columns: ['STORE', 'SALES'], rows: [{ STORE: 'North', SALES: 120 }] }) };
    const first = await importSemanticViews({ executeQuery: metadata(), projectRoot: root, views: [RETAIL], verifiedQueries });
    expect(first.verifiedQueries!.queries.map((entry) => entry.path)).toEqual(['blocks/_drafts/sales_by_store.dql', 'blocks/_drafts/made_up_column.dql']);
    // The next import cannot describe the view (a grant was taken away): it gives no verified queries, which does not
    // mean the view has none.
    const answer = metadata();
    const undescribed: SnowflakeQueryExecutor = async (sql) => {
      if (sql.startsWith('DESC SEMANTIC VIEW "SALES"."RETAIL"."RETAIL_SV"')) throw new Error('Insufficient privileges to operate on semantic view');
      return answer(sql);
    };
    const second = await importSemanticViews({ executeQuery: undescribed, projectRoot: root, views: [RETAIL], verifiedQueries });
    expect(second.views[0]!.leftOut[0]).toMatchObject({ kind: 'view' });
    expect(second.verifiedQueries!.removed).toEqual([]);
    expect(existsSync(join(root, 'blocks', '_drafts', 'sales_by_store.dql'))).toBe(true);
    expect(existsSync(join(root, 'blocks', '_drafts', 'made_up_column.dql'))).toBe(true);
  });

  it('the app route drafts them, answers their check-ups, and lists the drafts as from Snowflake; a laptop answers 404', async () => {
    const app = await start({
      snowflakeApp: true,
      files: {
        'blocks/sales_by_store.dql': 'block "sales_by_store" {\n    domain = "retail"\n    type = "custom"\n    status = "certified"\n    owner = "jsmith"\n    description = "Sales by store"\n    examples = [{ question = "What were sales by store" }]\n    query = """\nSELECT store_name, SUM(amount) AS total FROM SALES.RETAIL.STORE_SALES GROUP BY store_name\n"""\n}\n',
      },
    });
    const response = await app.call('/api/snowflake-app/semantic-views/import', { method: 'POST', body: JSON.stringify({ views: [RETAIL] }) });
    expect(response.status).toBe(200);
    const imported = await response.json() as { verifiedQueries: { summary: Record<string, number>; queries: Array<{ name: string; statuses: string[]; error?: string; path?: string; certified?: unknown }> } };
    expect(imported.verifiedQueries.summary).toMatchObject({ total: 2, drafted: 2, runs: 1, broken: 1, noOwner: 1, old: 1, sameAsCertified: 1 });
    // The certified saved query records the same question: their answers are compared, and match.
    expect(imported.verifiedQueries.queries[0]).toMatchObject({
      name: 'SALES_BY_STORE', path: 'blocks/_drafts/sales_by_store_2.dql', statuses: ['runs', 'same_as_certified'],
      certified: { name: 'sales_by_store', path: 'blocks/sales_by_store.dql', detail: 'Both return the same 2 rows.' },
    });
    expect(imported.verifiedQueries.queries[1]).toMatchObject({ name: 'MADE_UP_COLUMN', statuses: ['broken', 'no_owner', 'old'], error: 'SQL compilation error: error line 8 at position 4' });
    expect(app.warehouse.statements.filter((sql) => sql.startsWith('WITH __store_sales'))).toHaveLength(2);
    expect(app.warehouse.statements.filter((sql) => sql.includes('GROUP BY store_name'))).toHaveLength(1);

    const all = await (await app.call('/api/snowflake-app/verified-queries')).json() as { queries: unknown[]; summary: Record<string, number> };
    expect(all.queries).toHaveLength(2);
    expect(all.summary).toMatchObject({ broken: 1 });
    const one = await (await app.call('/api/snowflake-app/verified-queries?path=blocks/_drafts/sales_by_store_2.dql')).json() as { entry: { verifiedBy: string; verifiedAt: string; statuses: string[] } };
    expect(one.entry).toMatchObject({ verifiedBy: 'Retail analyst', verifiedAt: '2026-12-10T14:24:59.000Z', statuses: ['runs', 'same_as_certified'] });
    expect((await (await app.call('/api/snowflake-app/verified-queries?path=blocks/nothing.dql')).json() as { entry: unknown }).entry).toBeNull();

    const library = await (await app.call('/api/blocks/library')).json() as { blocks: Array<{ path: string; status: string; importedFrom?: { kind: string; path?: string } }> };
    expect(library.blocks.find((block) => block.path === 'blocks/_drafts/sales_by_store_2.dql')).toMatchObject({
      status: 'draft', importedFrom: { kind: 'snowflake-verified-query', path: '"SALES"."RETAIL"."RETAIL_SV".SALES_BY_STORE' },
    });

    const laptop = await start({ snowflakeApp: false });
    const refused = await laptop.call('/api/snowflake-app/verified-queries');
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ managed: false });
  }, 30_000);

  it('the app route: a ZLENS_ entry is the answer ZLens sent, not a draft, and the import says it is in sync', async () => {
    const block = 'block "sales_by_store" {\n    domain = "retail"\n    type = "custom"\n    status = "certified"\n    owner = "jsmith"\n    description = "Sales by store"\n    examples = [{ question = "What were sales by store" }]\n    query = """\nSELECT store_name, SUM(amount) AS total FROM SALES.RETAIL.STORE_SALES GROUP BY store_name\n"""\n}\n';
    const sent = {
      version: 1,
      views: { 'SALES.RETAIL.RETAIL_SENT_SV': { deployment: 'snowflake', chosenAt: '2026-12-09T08:30:00.000Z' } },
      sends: [{
        view: 'SALES.RETAIL.RETAIL_SENT_SV', entry: 'ZLENS_SALES_BY_STORE', action: 'add', mode: 'script',
        answer: { path: 'blocks/sales_by_store.dql', name: 'sales_by_store', question: 'What were sales by store', version: 1, certifiedAt: '2026-12-09T08:00:00.000Z' },
        preparedAt: '2026-12-09T09:00:00.000Z', preparedBy: 'JSMITH', yamlSha256: 'a'.repeat(64), sentYamlSha256: 'b'.repeat(64),
        sql: "SELECT store AS store_name, SUM(sale_amount) AS total, 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.' AS certified FROM __store_sales GROUP BY store",
        verifiedBy: 'Jo Smith via ZLens, Certified v1', verifiedAt: 1796803200, certifiedLine: 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.',
      }],
    };
    const app = await start({ snowflakeApp: true, files: { 'blocks/sales_by_store.dql': block, '.dql/local/snowflake-send-back.json': JSON.stringify(sent) } });
    const response = await app.call('/api/snowflake-app/semantic-views/import', { method: 'POST', body: JSON.stringify({ views: [{ database: 'SALES', schema: 'RETAIL', name: 'RETAIL_SENT_SV' }] }) });
    expect(response.status).toBe(200);
    const imported = await response.json() as {
      views: Array<{ leftOut: unknown[] }>;
      verifiedQueries: { summary: Record<string, number>; queries: Array<{ name: string }> };
      sync: { rows: Array<Record<string, unknown>>; summary: Record<string, number> };
    };
    // Only their entry is drafted and run; the CA extension is not something left out.
    expect(imported.verifiedQueries.queries.map((entry) => entry.name)).toEqual(['SALES_BY_STORE']);
    expect(imported.verifiedQueries.summary).toMatchObject({ total: 1, drafted: 1 });
    expect(imported.views[0]!.leftOut).toEqual([]);
    expect(app.warehouse.statements.filter((sql) => sql.startsWith('WITH __store_sales'))).toHaveLength(1);
    expect(app.warehouse.statements.some((sql) => sql.includes('store AS store_name'))).toBe(false);
    expect(imported.sync.rows).toEqual([expect.objectContaining({ view: 'SALES.RETAIL.RETAIL_SENT_SV', entry: 'ZLENS_SALES_BY_STORE', status: 'in_sync', viewVersion: 1 })]);
    expect(imported.sync.summary).toMatchObject({ total: 1, inSync: 1 });
    const page = await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql')).json() as { sync: Array<Record<string, unknown>> };
    expect(page.sync).toEqual([expect.objectContaining({ status: 'in_sync' })]);
  }, 30_000);
});
