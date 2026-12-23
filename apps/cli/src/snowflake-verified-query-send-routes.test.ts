import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor, QueryResult } from '@zlens/connectors';
import { certifiedSourceSha256, setCertifiedAnswerHolds } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';
import { entryYaml } from './snowflake-verified-query-send.js';

/**
 * The send-back routes: the ZLens app for Snowflake only. A laptop install answers 404 and sends nothing to the
 * warehouse. In the app, a certified saved query is prepared for a semantic view the app imported: the view's YAML is
 * read, the answer is written in the view's names and tested, and a script (or a Git snippet) comes back. The view
 * itself is never changed: the only statements sent are the YAML read and the two read-only test runs. Made-up names;
 * no live account.
 */
const VIEW_YAML = `name: RETAIL_SV
description: 'Store sales'
tables:
- name: STORE_SALES
  base_table:
    database: SALES
    schema: RETAIL
    table: STORE_SALES
  primary_key:
    columns:
    - SALE_ID
  dimensions:
  - name: STORE
    expr: STORE_NAME
    data_type: VARCHAR(16777216)
    access_modifier: public_access
  facts:
  - name: SALE_AMOUNT
    expr: AMOUNT
    data_type: NUMBER(12,2)
    access_modifier: public_access
tags:
- name:
    database: SALES
    schema: RETAIL
    tag: OWNER_TEAM
  value: retail
verified_queries:
- name: THEIR_SALES
  sql: SELECT SUM(sale_amount) AS sales FROM __store_sales
  question: What were sales?
  verified_at: 1765000000
  use_as_onboarding_question: false
`;

/** The view with the sale date as a time dimension, for a From Metrics answer filtered by dates. */
const VIEW_YAML_WITH_DATES = VIEW_YAML.replace('  facts:\n', '  time_dimensions:\n  - name: SOLD_AT\n    expr: SOLD_AT\n    data_type: DATE\n    access_modifier: public_access\n  facts:\n');

/** A From Metrics answer saved from Ask and certified, its dates dynamic inputs with saved values (run 25's shape). */
const TOTAL_NET_SALES = [
  'block "Total net sales" {',
  '  source_question = "What was net sales in the first quarter of 2025?"',
  '  domain = "retail"',
  '  type = "semantic"',
  '  status = "certified"',
  '  owner = "jsmith"',
  '  parameterPolicy {',
  '    order_date_gte = "dynamic"',
  '    order_date_lt = "dynamic"',
  '  }',
  '  filterBindings {',
  '    order_date_gte = "store_sales.sold_at"',
  '    order_date_lt = "store_sales.sold_at"',
  '  }',
  '  metrics = ["total_sales"]',
  '  dimensions = []',
  '  params {',
  '    order_date_gte: string = "2025-01-01"',
  '    order_date_lt: string = "2025-04-01"',
  '  }',
  '}',
  '',
].join('\n');

/** The saved query, its approval, and the model it is built from. */
function semanticFiles(source: string): Record<string, string> {
  return {
    'blocks/total_net_sales.dql': source,
    'semantic-layer/blocks/total_net_sales.yaml': COMPANION.replace(/sales_by_store/g, 'Total net sales').replace(/sourceSha256: .*/, `sourceSha256: ${certifiedSourceSha256(source)}`),
    'semantic-layer/cubes/store_sales.yaml': [
      'name: store_sales', 'label: Store sales', 'table: SALES.RETAIL.STORE_SALES', 'sql: SELECT * FROM SALES.RETAIL.STORE_SALES',
      'measures:',
      '  - { name: total_sales, label: Total sales, sql: SUM(amount), type: sum, aggregation: sum, agg_time_dimension: sold_at }',
      'time_dimensions:', '  - { name: sold_at, label: Sold at, sql: sold_at, granularities: [day, month, quarter, year], primary_time: true }', '',
    ].join('\n'),
    'semantic-layer/metrics/sales.yaml': [
      'metrics:',
      '  - { name: total_sales, label: Total sales, cube: store_sales, table: SALES.RETAIL.STORE_SALES, sql: SUM(amount), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: total_sales }, agg_time_dimension: sold_at }', '',
    ].join('\n'),
  };
}

const BLOCK = 'block "sales_by_store" {\n    domain = "retail"\n    type = "custom"\n    status = "certified"\n    owner = "jsmith"\n    description = "Sales by store"\n    examples = [{ question = "What were sales by store?" }]\n    query = """\nSELECT STORE_NAME, SUM(AMOUNT) AS total FROM SALES.RETAIL.STORE_SALES GROUP BY STORE_NAME\n"""\n}\n';
const COMPANION = `name: sales_by_store
block: sales_by_store
reviewStatus: certified
certification:
  certifiedBy: jsmith
  certifiedByName: Jo Smith
  certifiedAt: '2026-12-09T08:00:00.000Z'
  via: block-studio
  rules: oss
  sourceSha256: ${certifiedSourceSha256(BLOCK)}
`;
const IMPORT_MANIFEST = JSON.stringify({
  version: 1,
  mode: 'imported',
  provider: 'snowflake',
  importedAt: '2026-12-09T07:00:00.000Z',
  source: { views: [{ database: 'SALES', schema: 'RETAIL', name: 'RETAIL_SV' }] },
  warnings: [],
  generatedFiles: [],
  objects: [],
});

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const root of roots) setCertifiedAnswerHolds(root, {});
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const column = (name: string, type: 'string' | 'number') => ({ name, type, driverType: type === 'string' ? 'TEXT' : 'NUMBER' });

/**
 * The warehouse the app reads: the view's YAML, and the two runs of the before-send test. Anything else is noted.
 * `oneTotal` answers both runs with one total (a From Metrics answer's single number).
 */
function appWarehouse(options: { viewTotals?: number[]; viewYaml?: string; oneTotal?: number } = {}) {
  const statements: string[] = [];
  // The view as Snowflake has it now: the owner may apply a script between two prepares.
  let viewYaml = options.viewYaml ?? VIEW_YAML;
  const run = async (sql: string): Promise<QueryResult> => {
    if (sql.includes('CURRENT_ACCOUNT()')) return { columns: [], rows: [{ DQL_ACCOUNT: 'ORG-TEST', DQL_DATABASE: 'SALES', DQL_ROLE: 'APP', DQL_WAREHOUSE: 'WH' }], rowCount: 1, executionTimeMs: 1 };
    if (sql.startsWith('SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW(')) {
      statements.push(sql);
      return { columns: [column('VIEW_YAML', 'string')], rows: [{ VIEW_YAML: viewYaml }], rowCount: 1, executionTimeMs: 1 };
    }
    if (options.oneTotal !== undefined && /\bSALES\.RETAIL\.STORE_SALES\b|^WITH __store_sales AS \(/.test(sql)) {
      statements.push(sql);
      return { columns: [column('TOTAL_SALES', 'number')], rows: [{ TOTAL_SALES: options.oneTotal }], rowCount: 1, executionTimeMs: 1 };
    }
    if (sql.startsWith('WITH __store_sales AS (')) {
      statements.push(sql);
      const [north, south] = options.viewTotals ?? [120, 80];
      return { columns: [column('STORE_NAME', 'string'), column('TOTAL', 'number')], rows: [{ STORE_NAME: 'North', TOTAL: north }, { STORE_NAME: 'South', TOTAL: south }], rowCount: 2, executionTimeMs: 1 };
    }
    if (sql.includes('FROM SALES.RETAIL.STORE_SALES GROUP BY STORE_NAME')) {
      statements.push(sql);
      return { columns: [column('STORE_NAME', 'string'), column('TOTAL', 'number')], rows: [{ STORE_NAME: 'South', TOTAL: 80 }, { STORE_NAME: 'North', TOTAL: 120 }], rowCount: 2, executionTimeMs: 1 };
    }
    if (/SEMANTIC|CREATE|ALTER|EXECUTE IMMEDIATE|CALL /i.test(sql)) statements.push(sql);
    return { columns: [], rows: [], rowCount: 0, executionTimeMs: 1 };
  };
  const executor = {
    executePositional: (sql: string) => run(sql),
    executeQuery: (sql: string) => run(sql),
    disconnect: async () => undefined,
  } as unknown as QueryExecutor;
  return { executor, statements, setViewYaml: (text: string) => { viewYaml = text; } };
}

const appSettings: SnowflakeAppQuery = (async (sql: string) => {
  if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'jsmith' }];
  if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
  if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'RETAIL' }];
  if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'STORE_SALES' }];
  return [];
}) as SnowflakeAppQuery;

async function start(options: { snowflakeApp: boolean; viewTotals?: number[]; viewYaml?: string; oneTotal?: number; files?: Record<string, string> }) {
  const root = mkdtempSync(join(tmpdir(), 'zlens-send-back-routes-'));
  roots.push(root);
  const files: Record<string, string> = {
    'blocks/sales_by_store.dql': BLOCK,
    'semantic-layer/blocks/sales_by_store.yaml': COMPANION,
    'semantic-layer/imports/manifest.json': IMPORT_MANIFEST,
    ...options.files,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify(options.snowflakeApp
    ? { project: 'sf', connections: { default: { driver: 'snowflake', account: 'test-account', username: 'app', database: 'SALES' } } }
    : { project: 'laptop', connections: { default: { driver: 'duckdb', filepath: ':memory:' } } }));
  const warehouse = appWarehouse({
    ...(options.viewTotals ? { viewTotals: options.viewTotals } : {}),
    ...(options.viewYaml ? { viewYaml: options.viewYaml } : {}),
    ...(options.oneTotal !== undefined ? { oneTotal: options.oneTotal } : {}),
  });
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: warehouse.executor, preferredPort: 0, host: '127.0.0.1',
    ...(options.snowflakeApp
      ? { snowflakeIngress: {}, snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 }, snowflakeAppQuery: appSettings }
      : {}),
    captureServer: (created) => { servers.push(created); },
  });
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'Sf-Context-Current-User': 'JSMITH', 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const prepare = async (body: Record<string, unknown>) => {
    const response = await call('/api/snowflake-app/verified-queries/send-back/prepare', { method: 'POST', body: JSON.stringify({ path: 'blocks/sales_by_store.dql', view: 'SALES.RETAIL.RETAIL_SV', ...body }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { root, call, prepare, warehouse };
}

describe('sending a certified answer back to a semantic view: the routes', () => {
  it('a laptop install answers 404, writes nothing and sends nothing to the warehouse (standard OSS unchanged)', async () => {
    const laptop = await start({ snowflakeApp: false });
    const listed = await laptop.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql');
    expect(listed.status).toBe(404);
    expect(await listed.json()).toMatchObject({ managed: false });
    const prepared = await laptop.prepare({ deployment: 'snowflake' });
    expect(prepared.status).toBe(404);
    expect(prepared.body).toMatchObject({ managed: false });
    expect(laptop.warehouse.statements).toEqual([]);
    expect(existsSync(join(laptop.root, '.dql', 'local', 'snowflake-send-back.json'))).toBe(false);
  });

  it('asks once how the view is kept, then prepares the script: the YAML read and two read-only runs, nothing else', async () => {
    const app = await start({ snowflakeApp: true });
    const overview = await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql')).json() as Record<string, unknown>;
    expect(overview).toMatchObject({
      managed: true,
      answer: { path: 'blocks/sales_by_store.dql', name: 'sales_by_store', entryName: 'ZLENS_SALES_BY_STORE', certified: true, question: 'What were sales by store?' },
      views: [{ view: 'SALES.RETAIL.RETAIL_SV', deployment: null, last: null, canRemove: false }],
    });

    expect(await app.prepare({})).toEqual({ status: 200, body: { managed: true, status: 'needs_deployment', view: 'SALES.RETAIL.RETAIL_SV' } });
    expect(app.warehouse.statements).toEqual([]);

    const prepared = await app.prepare({ deployment: 'snowflake' });
    expect(prepared.status).toBe(200);
    expect(prepared.body).toMatchObject({
      managed: true,
      status: 'ready',
      view: 'SALES.RETAIL.RETAIL_SV',
      deployment: 'snowflake',
      action: 'add',
      entryName: 'ZLENS_SALES_BY_STORE',
      entry: {
        name: 'ZLENS_SALES_BY_STORE',
        question: 'What were sales by store?',
        // The Certified line rides along as a constant column (D18 a); the test ran the answer without it.
        sql: "SELECT store AS STORE_NAME, SUM(sale_amount) AS total, 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.' AS certified FROM __store_sales GROUP BY store",
        verified_at: 1796803200,
        verified_by: 'Jo Smith via ZLens, Certified v1',
      },
      test: { same: true, detail: 'Both return the same 2 rows.' },
    });
    const script = prepared.body.script as string;
    expect(script).toContain('EXECUTE IMMEDIATE $$');
    expect(script).toContain('SELECT SHA2(SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW(\'"SALES"."RETAIL"."RETAIL_SV"\'), 256) INTO :read_hash;');
    expect(script).toContain("CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_YAML('SALES.RETAIL', 'name: RETAIL_SV");
    expect(script).not.toContain('OWNER_TEAM');
    // The view is never changed by ZLens: the statements are the YAML read and the two test runs.
    expect(app.warehouse.statements).toEqual([
      'SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW(\'"SALES"."RETAIL"."RETAIL_SV"\') AS VIEW_YAML',
      expect.stringMatching(/^WITH __store_sales AS \(\n {2}SELECT\n {4}AMOUNT AS sale_amount,\n {4}STORE_NAME AS store,\n {4}SALE_ID\n {2}FROM SALES\.RETAIL\.STORE_SALES\n\)\nSELECT store AS STORE_NAME, SUM\(sale_amount\) AS total FROM __store_sales GROUP BY store$/),
      expect.stringMatching(/^SELECT STORE_NAME, SUM\(AMOUNT\) AS total FROM SALES\.RETAIL\.STORE_SALES GROUP BY STORE_NAME/),
    ]);
    expect(app.warehouse.statements).toHaveLength(3);
    expect(app.warehouse.statements.some((sql) => /CREATE|ALTER|CALL |EXECUTE IMMEDIATE/i.test(sql))).toBe(false);

    // The choice is remembered for the view; the send is recorded in the app's own state.
    const record = JSON.parse(readFileSync(join(app.root, '.dql', 'local', 'snowflake-send-back.json'), 'utf-8')) as { views: Record<string, unknown>; sends: Array<Record<string, unknown>> };
    expect(record.views['SALES.RETAIL.RETAIL_SV']).toMatchObject({ deployment: 'snowflake', chosenBy: 'JSMITH' });
    expect(record.sends).toMatchObject([{ view: 'SALES.RETAIL.RETAIL_SV', entry: 'ZLENS_SALES_BY_STORE', action: 'add', mode: 'script', answer: { path: 'blocks/sales_by_store.dql', version: 1 }, preparedBy: 'JSMITH', certifiedLine: 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.' }]);
    expect(record.sends[0]!.lineLeftOut).toBeUndefined();
    const again = await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql')).json() as { views: Array<Record<string, unknown>> };
    expect(again.views[0]).toMatchObject({ deployment: 'snowflake', last: { action: 'add', mode: 'script' } });
    // The model files are untouched: the choice is not written there.
    expect(readFileSync(join(app.root, 'semantic-layer', 'imports', 'manifest.json'), 'utf-8')).toBe(IMPORT_MANIFEST);
  }, 30_000);

  it('after an import reads the view, the answer\'s page and the check-up list say whether the view holds it', async () => {
    const app = await start({ snowflakeApp: true });
    const prepared = await app.prepare({ deployment: 'snowflake' });
    const entry = prepared.body.entry as { name: string; question: string; sql: string; verified_at: number; verified_by: string };
    const writeRead = (entries: unknown[], readAt: string) => {
      mkdirSync(join(app.root, '.dql', 'local'), { recursive: true });
      writeFileSync(join(app.root, '.dql', 'local', 'snowflake-zlens-entries.json'), JSON.stringify({ version: 1, views: { 'SALES.RETAIL.RETAIL_SV': { readAt, entries, lastSeen: {} } } }));
    };
    const page = async () => (await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql')).json() as { sync: Array<Record<string, unknown>> }).sync;

    // No import read the view since: nothing to say yet.
    expect(await page()).toEqual([]);
    // An import before the script ran: not applied yet.
    writeRead([], '2026-12-09T07:30:00.000Z');
    expect(await page()).toEqual([expect.objectContaining({ view: 'SALES.RETAIL.RETAIL_SV', entry: 'ZLENS_SALES_BY_STORE', status: 'not_applied', certifiedVersion: 1 })]);
    // The owner ran the script; the next import finds the entry as sent.
    writeRead([{ name: entry.name, question: entry.question, sql: entry.sql, verifiedBy: entry.verified_by, verifiedAt: entry.verified_at }], '2026-12-31T00:00:00.000Z');
    expect(await page()).toEqual([expect.objectContaining({ status: 'in_sync', viewVersion: 1, certifiedVersion: 1, answer: { path: 'blocks/sales_by_store.dql', name: 'sales_by_store' } })]);
    const list = await (await app.call('/api/snowflake-app/verified-queries')).json() as { sync: Array<Record<string, unknown>>; syncSummary: Record<string, number> };
    expect(list.sync).toEqual([expect.objectContaining({ entry: 'ZLENS_SALES_BY_STORE', status: 'in_sync' })]);
    expect(list.syncSummary).toMatchObject({ total: 1, inSync: 1 });
    // Someone edits it in Snowflake.
    writeRead([{ name: entry.name, question: entry.question, sql: `${entry.sql} HAVING SUM(sale_amount) > 0`, verifiedBy: entry.verified_by, verifiedAt: entry.verified_at }], '2026-12-31T00:00:00.000Z');
    expect(await page()).toEqual([expect.objectContaining({ status: 'changed_in_snowflake', differences: [expect.objectContaining({ field: 'sql' })] })]);

    // An entry sent before ZLens wrote the Certified line (its record has none, its SQL no column): out of date.
    const before = entry.sql.replace(", 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.' AS certified", '');
    const recordPath = join(app.root, '.dql', 'local', 'snowflake-send-back.json');
    const record = JSON.parse(readFileSync(recordPath, 'utf-8')) as { sends: Array<Record<string, unknown>> };
    const withLine = readFileSync(recordPath, 'utf-8');
    writeFileSync(recordPath, JSON.stringify({ ...record, sends: record.sends.map(({ certifiedLine: _line, ...send }) => ({ ...send, sql: before })) }));
    writeRead([{ name: entry.name, question: entry.question, sql: before, verifiedBy: entry.verified_by, verifiedAt: entry.verified_at }], '2026-12-31T00:00:00.000Z');
    expect(await page()).toEqual([expect.objectContaining({ status: 'line_out_of_date', viewVersion: 1, certifiedLine: 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.' })]);
    expect((await page())[0]!.sentLine).toBeUndefined();

    // Sent with the line and applied; then certified again by someone else on another day, at the same version.
    writeFileSync(recordPath, withLine);
    writeRead([{ name: entry.name, question: entry.question, sql: entry.sql, verifiedBy: entry.verified_by, verifiedAt: entry.verified_at }], '2026-12-31T00:00:00.000Z');
    expect(await page()).toEqual([expect.objectContaining({ status: 'in_sync' })]);
    writeFileSync(join(app.root, 'semantic-layer', 'blocks', 'sales_by_store.yaml'), COMPANION.replace('certifiedByName: Jo Smith', 'certifiedByName: Ana Diaz').replace("'2026-12-09T08:00:00.000Z'", "'2026-12-12T08:00:00.000Z'"));
    expect(await page()).toEqual([expect.objectContaining({
      status: 'line_out_of_date',
      sentLine: 'Certified: sales_by_store (v1). Approved by Jo Smith, 9 Dec 2026.',
      certifiedLine: 'Certified: sales_by_store (v1). Approved by Ana Diaz, 12 Dec 2026.',
    })]);
    // Reading what the imports found asks nothing of the warehouse.
    expect(app.warehouse.statements).toHaveLength(3);
  }, 30_000);

  it('refuses when the answer in the view\'s names returns something else, and shows both', async () => {
    const app = await start({ snowflakeApp: true, viewTotals: [125, 80] });
    const prepared = await app.prepare({ deployment: 'git' });
    expect(prepared.body).toMatchObject({
      status: 'refused',
      reason: 'The test before sending did not pass: in the view\'s names it does not return what the certified answer returns.',
      test: { same: false, view: { rows: [{ STORE_NAME: 'North', TOTAL: 125 }, { STORE_NAME: 'South', TOTAL: 80 }] }, certified: { rowCount: 2 } },
    });
    expect(prepared.body.script).toBeUndefined();
  }, 30_000);

  it('a view kept in Git gets the entry and the DDL clause; a view the app did not import is refused', async () => {
    const app = await start({ snowflakeApp: true });
    const prepared = await app.prepare({ deployment: 'git' });
    expect(prepared.body).toMatchObject({ status: 'ready', deployment: 'git', git: { fileName: 'zlens_sales_by_store.yaml' } });
    expect((prepared.body.git as { ddl: string }).ddl).toContain("QUESTION 'What were sales by store?'");
    expect(prepared.body.script).toBeUndefined();
    const other = await app.prepare({ view: 'SALES.PUBLIC.OTHER_SV', deployment: 'git' });
    expect(other).toEqual({ status: 400, body: { error: 'Choose one of the semantic views this app imported.' } });
  }, 30_000);

  it('sends an answer saved from Ask with the question Ask answered (source_question), when it has no example question', async () => {
    // As Ask's save writes it: the question it answered, and no examples line.
    const fromAsk = BLOCK.replace('    examples = [{ question = "What were sales by store?" }]\n', '    source_question = "What were sales by store?"\n');
    expect(fromAsk).not.toContain('examples');
    const app = await start({ snowflakeApp: true, files: { 'blocks/sales_by_store.dql': fromAsk, 'semantic-layer/blocks/sales_by_store.yaml': COMPANION.replace(/sourceSha256: .*/, `sourceSha256: ${certifiedSourceSha256(fromAsk)}`) } });
    const overview = await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql')).json() as Record<string, unknown>;
    expect(overview).toMatchObject({ answer: { certified: true, question: 'What were sales by store?' } });
    const prepared = await app.prepare({ deployment: 'git' });
    expect(prepared.body).toMatchObject({ status: 'ready', entry: { name: 'ZLENS_SALES_BY_STORE', question: 'What were sales by store?' }, test: { same: true } });
  }, 30_000);

  it('sends a From Metrics answer whose dates are inputs as it was certified: its saved dates, for its question', async () => {
    const app = await start({ snowflakeApp: true, viewYaml: VIEW_YAML_WITH_DATES, oneTotal: 200, files: semanticFiles(TOTAL_NET_SALES) });
    const overview = await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/total_net_sales.dql')).json() as Record<string, unknown>;
    expect(overview).toMatchObject({ answer: { certified: true, question: 'What was net sales in the first quarter of 2025?' } });
    const prepared = await app.prepare({ path: 'blocks/total_net_sales.dql', deployment: 'git' });
    expect(prepared.body).toMatchObject({ status: 'ready', entry: { name: 'ZLENS_TOTAL_NET_SALES', question: 'What was net sales in the first quarter of 2025?' }, test: { same: true } });
    // The certified SQL it runs before sending is fixed to the saved period: no input places.
    const certifiedRun = app.warehouse.statements.find((sql) => sql.includes('FROM SALES.RETAIL.STORE_SALES') && !sql.startsWith('WITH '));
    expect(certifiedRun).toMatch(/sold_at >= '2025-01-01'/i);
    expect(certifiedRun).toMatch(/sold_at < '2025-04-01'/i);
    expect(certifiedRun).not.toMatch(/\$\{/);
    const entrySql = (prepared.body.entry as { sql: string }).sql;
    expect(entrySql).toContain("'2025-01-01'");
    expect(entrySql).toContain("'2025-04-01'");
  }, 30_000);

  it('refuses a From Metrics answer with an input that has no saved value: it cannot be sent as it was certified', async () => {
    const noStart = TOTAL_NET_SALES.replace('    order_date_gte: string = "2025-01-01"', '    order_date_gte: string');
    const app = await start({ snowflakeApp: true, viewYaml: VIEW_YAML_WITH_DATES, oneTotal: 200, files: semanticFiles(noStart) });
    const overview = await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/total_net_sales.dql')).json() as Record<string, unknown>;
    expect(overview).toMatchObject({ answer: { question: 'What was net sales in the first quarter of 2025?' } });
    const prepared = await app.prepare({ path: 'blocks/total_net_sales.dql', deployment: 'git' });
    expect(prepared.body).toMatchObject({ status: 'refused', reason: 'It cannot be run as it stands: it has no saved value for order_date_gte, and it is sent only for the period it was certified for.' });
    expect(app.warehouse.statements).toEqual([]);
  }, 30_000);
});

describe('removing an entry ZLens sent (run 26: I12, I1r)', () => {
  type Overview = {
    answer: { certified: boolean };
    views: Array<{ view: string; canRemove: boolean; last: Record<string, unknown> | null; prepared?: Record<string, unknown>; seenAppliedAt?: string }>;
    sync: Array<Record<string, unknown>>;
  };
  type Entry = { name: string; question: string; sql: string; verified_at: number; verified_by: string };
  const overviewOf = async (app: Awaited<ReturnType<typeof start>>) => await (await app.call('/api/snowflake-app/verified-queries/send-back?path=blocks/sales_by_store.dql')).json() as Overview;
  /** What an import found in the view: its ZLENS_ entries, read at a time. */
  const importRead = (root: string, entries: Entry[], readAt: string) => {
    mkdirSync(join(root, '.dql', 'local'), { recursive: true });
    writeFileSync(join(root, '.dql', 'local', 'snowflake-zlens-entries.json'), JSON.stringify({ version: 1, views: { 'SALES.RETAIL.RETAIL_SV': {
      readAt,
      entries: entries.map((entry) => ({ name: entry.name, question: entry.question, sql: entry.sql, verifiedBy: entry.verified_by, verifiedAt: entry.verified_at })),
      lastSeen: {},
    } } }));
  };
  const minuteAfter = (iso: unknown) => new Date(Date.parse(String(iso)) + 60_000).toISOString();

  /** The certified answer is sent, the owner runs the script, and an import reads the view with the entry in it. */
  async function sentAndApplied() {
    const app = await start({ snowflakeApp: true });
    const sent = await app.prepare({ deployment: 'snowflake' });
    expect(sent.body).toMatchObject({ status: 'ready', action: 'add' });
    const entry = sent.body.entry as Entry;
    // Until ZLens sees it applied, the page serves the send script again (a reload no longer loses it).
    const pending = await overviewOf(app);
    expect(pending.views[0]).toMatchObject({ prepared: { status: 'ready', action: 'add', script: sent.body.script } });
    app.warehouse.setViewYaml(`${VIEW_YAML}${entryYaml(entry)}`);
    importRead(app.root, [entry], minuteAfter(sent.body.preparedAt));
    const applied = await overviewOf(app);
    expect(applied.views[0]!.prepared).toBeUndefined();
    return { app, entry };
  }

  /** Prepare removal, then the page reads again (as it does at once) and once more (a reload). */
  async function removalStaysOnThePage(app: Awaited<ReturnType<typeof start>>, words: string) {
    const removal = await app.prepare({ action: 'remove' });
    expect(removal.body).toMatchObject({ status: 'ready', action: 'remove', entryName: 'ZLENS_SALES_BY_STORE', scriptFileName: 'zlens_remove_zlens_sales_by_store.sql' });
    const script = removal.body.script as string;
    expect(script).toContain(words);
    for (let read = 0; read < 2; read += 1) {
      const page = await overviewOf(app);
      expect(page.views).toEqual([expect.objectContaining({
        view: 'SALES.RETAIL.RETAIL_SV',
        canRemove: true,
        last: expect.objectContaining({ action: 'remove', entry: 'ZLENS_SALES_BY_STORE' }),
        prepared: expect.objectContaining({ status: 'ready', action: 'remove', deployment: 'snowflake', entryName: 'ZLENS_SALES_BY_STORE', script, scriptFileName: 'zlens_remove_zlens_sales_by_store.sql' }),
      })]);
      // The script comes once, as prepared, not again inside the last send.
      expect(page.views[0]!.last!.shown).toBeUndefined();
    }
    // It can be prepared again (the view may have changed since): ZLens still knows the entry.
    expect((await app.prepare({ action: 'remove' })).body).toMatchObject({ status: 'ready', action: 'remove' });
    return { script, preparedAt: removal.body.preparedAt };
  }

  it('a held answer keeps its removal script on the page after Prepare removal and after a reload, until the entry is gone', async () => {
    const { app } = await sentAndApplied();
    setCertifiedAnswerHolds(app.root, { sales_by_store: { reason: 'It returns nothing now, where it returned rows when it was approved.', foundAt: '2026-12-11T04:29:31.000Z', version: 1 } });
    expect(await overviewOf(app)).toMatchObject({ answer: { certified: false }, views: [{ canRemove: true }] });
    expect((await overviewOf(app)).views[0]!.prepared).toBeUndefined();
    const { preparedAt } = await removalStaysOnThePage(app, 'removes verified query ZLENS_SALES_BY_STORE (the answer "sales_by_store" is held: It returns nothing now, where it returned rows when it was approved)');
    // An import before the owner ran it still finds the entry: the script stays.
    importRead(app.root, [(await overviewOf(app)).views[0]!.last as unknown as Entry].map(() => ({ name: 'ZLENS_SALES_BY_STORE', question: 'q', sql: 's', verified_at: 0, verified_by: 'b' })), minuteAfter(preparedAt));
    expect((await overviewOf(app)).views[0]).toMatchObject({ canRemove: true, prepared: { action: 'remove' } });
    // The owner ran it; the next import no longer finds the entry: nothing is left to remove or show.
    importRead(app.root, [], minuteAfter(minuteAfter(preparedAt)));
    const done = await overviewOf(app);
    expect(done.views[0]).toMatchObject({ canRemove: false });
    expect(done.views[0]!.prepared).toBeUndefined();
  }, 30_000);

  it('a deprecated answer keeps its removal script on the page after Prepare removal and after a reload', async () => {
    const { app } = await sentAndApplied();
    const deprecated = await app.call('/api/blocks/status', { method: 'POST', body: JSON.stringify({ path: 'blocks/sales_by_store.dql', newStatus: 'deprecated' }) });
    expect(deprecated.status).toBe(200);
    const page = await overviewOf(app);
    expect(page).toMatchObject({ answer: { certified: false }, views: [{ canRemove: true }] });
    expect(page.sync).toEqual([expect.objectContaining({ status: 'not_certified' })]);
    await removalStaysOnThePage(app, 'removes verified query ZLENS_SALES_BY_STORE (the answer "sales_by_store" is no longer certified)');
  }, 30_000);

  it('a certified answer in a view can have its entry removed, with the same script flow, and stays certified', async () => {
    const { app } = await sentAndApplied();
    expect(await overviewOf(app)).toMatchObject({ answer: { certified: true }, views: [{ canRemove: true }] });
    await removalStaysOnThePage(app, 'removes verified query ZLENS_SALES_BY_STORE (the certified answer "sales_by_store" is taken out of this view only; it stays certified in ZLens)');
    const page = await overviewOf(app);
    expect(page.answer.certified).toBe(true);
    // As the last import read the view, the entry is there and its removal is not applied yet.
    expect(page.sync).toEqual([expect.objectContaining({ status: 'not_applied', lastSend: expect.objectContaining({ action: 'remove' }) })]);
    // Sending it again instead: the view already holds what it sends, so the removal is no longer shown and nothing
    // is left to apply.
    const again = await app.prepare({});
    expect(again.body).toMatchObject({ status: 'ready', action: 'replace' });
    const resent = await overviewOf(app);
    expect(resent.views[0]!.prepared).toBeUndefined();
    expect(resent.sync).toEqual([expect.objectContaining({ status: 'in_sync' })]);
  }, 30_000);

  it('says when an import saw the add, and then the removal, applied, and not before (run 27, gap 3)', async () => {
    const app = await start({ snowflakeApp: true });
    const sent = await app.prepare({ deployment: 'snowflake' });
    const entry = sent.body.entry as Entry;
    expect((await overviewOf(app)).views[0]).toMatchObject({ last: { action: 'add' } });
    expect((await overviewOf(app)).views[0]!.seenAppliedAt).toBeUndefined();
    // An import before the owner ran it: the entry is not there, so it is not seen applied.
    const before = minuteAfter(sent.body.preparedAt);
    importRead(app.root, [], before);
    expect((await overviewOf(app)).views[0]!.seenAppliedAt).toBeUndefined();
    // The owner ran it; the next import finds the entry as sent.
    app.warehouse.setViewYaml(`${VIEW_YAML}${entryYaml(entry)}`);
    const added = minuteAfter(before);
    importRead(app.root, [entry], added);
    expect((await overviewOf(app)).views[0]).toMatchObject({ last: { action: 'add' }, seenAppliedAt: added });

    // The certified answer is taken out of this view. Until an import finds it gone, the removal is only prepared.
    expect((await app.prepare({ action: 'remove' })).body).toMatchObject({ status: 'ready', action: 'remove' });
    const pending = await overviewOf(app);
    expect(pending.views[0]).toMatchObject({ last: { action: 'remove' }, canRemove: true });
    expect(pending.views[0]!.seenAppliedAt).toBeUndefined();
    const stillThere = minuteAfter(added);
    importRead(app.root, [entry], stillThere);
    expect((await overviewOf(app)).views[0]!.seenAppliedAt).toBeUndefined();
    // Applied: the next import no longer finds it.
    app.warehouse.setViewYaml(VIEW_YAML);
    const removed = minuteAfter(stillThere);
    importRead(app.root, [], removed);
    const done = await overviewOf(app);
    expect(done).toMatchObject({ answer: { certified: true }, views: [{ last: { action: 'remove', entry: 'ZLENS_SALES_BY_STORE' }, canRemove: false, seenAppliedAt: removed }] });
    expect(done.views[0]!.prepared).toBeUndefined();
  }, 30_000);
});
