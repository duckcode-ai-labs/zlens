import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { loadSemanticLayerFromDir, type SnowflakeQueryExecutor } from '@zlens/core';
import { performSemanticImport } from './semantic-import.js';
import { startLocalServer } from './local-runtime.js';

/**
 * Run 27, gap 5: two semantic views were imported ("Imported 10 metrics and 18 dimensions from 2 views"), yet Add
 * data's Metrics tab offered one entry, "Sv Quota". The cause: the importer added each DATE dimension to the model
 * as a plain dimension, and only the table's own copy had time grains. The plain one won, a time dimension with no
 * grains has no time breakdown, so no metric of a table with a date got the capability Add data needs, and every
 * such table was left out. "Sv Quota" was the only table with no date. A metric name in two views was not the
 * cause. Views shaped like the run's, from Snowflake's documented DESC format: made-up names, no live account.
 */
const row = (object_kind: string | null, object_name: string | null, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
const table = (schema: string, name: string, base: string, primaryKey?: string[]) => [
  row('TABLE', name, null, 'BASE_TABLE_DATABASE_NAME', 'SAMPLE_DB'),
  row('TABLE', name, null, 'BASE_TABLE_SCHEMA_NAME', schema),
  row('TABLE', name, null, 'BASE_TABLE_NAME', base),
  ...(primaryKey ? [row('TABLE', name, null, 'PRIMARY_KEY', JSON.stringify(primaryKey))] : []),
];
const dimension = (owner: string, name: string, expression: string, dataType = 'VARCHAR(16777216)') => [
  row('DIMENSION', name, owner, 'TABLE', owner), row('DIMENSION', name, owner, 'EXPRESSION', expression), row('DIMENSION', name, owner, 'DATA_TYPE', dataType),
];
const fact = (owner: string, name: string, expression: string) => [
  row('FACT', name, owner, 'TABLE', owner), row('FACT', name, owner, 'EXPRESSION', expression), row('FACT', name, owner, 'DATA_TYPE', 'NUMBER(38,6)'),
];
const metric = (owner: string, name: string, expression: string) => [
  row('METRIC', name, owner, 'TABLE', owner), row('METRIC', name, owner, 'EXPRESSION', expression), row('METRIC', name, owner, 'DATA_TYPE', 'NUMBER(38,6)'), row('METRIC', name, owner, 'ACCESS_MODIFIER', 'PUBLIC'),
];

/** The ERP view: purchases and sales, 8 metrics, a date on each table. */
const ERP_VIEW = [
  ...table('ERP', 'PURCHASES', 'PURCHASE_LINES', ['PURCHASE_ORDER_DETAIL_ID']),
  ...dimension('PURCHASES', 'PURCHASE_ORDER_DATE', 'ORDER_DATE', 'DATE'),
  ...dimension('PURCHASES', 'VENDOR_NAME', 'VENDOR_NAME'),
  ...fact('PURCHASES', 'LINE_PURCHASE_AMOUNT', 'PURCHASE_AMOUNT'),
  ...fact('PURCHASES', 'LINE_RECEIVED_QTY', 'RECEIVED_QTY'),
  ...fact('PURCHASES', 'LINE_REJECTED_QTY', 'REJECTED_QTY'),
  ...metric('PURCHASES', 'TOTAL_PURCHASE_AMOUNT', 'SUM(purchases.line_purchase_amount)'),
  ...metric('PURCHASES', 'UNITS_RECEIVED', 'SUM(purchases.line_received_qty)'),
  ...metric('PURCHASES', 'UNITS_REJECTED', 'SUM(purchases.line_rejected_qty)'),
  ...table('ERP', 'SALES', 'SALES_LINES', ['SALES_ORDER_DETAIL_ID']),
  ...dimension('SALES', 'CHANNEL', 'CHANNEL', 'VARCHAR(8)'),
  ...dimension('SALES', 'ORDER_DATE', 'ORDER_DATE', 'DATE'),
  ...fact('SALES', 'LINE_NET_SALES', 'NET_SALES'),
  ...fact('SALES', 'LINE_DISCOUNT_AMOUNT', 'DISCOUNT_AMOUNT'),
  ...fact('SALES', 'LINE_GROSS_MARGIN', 'GROSS_MARGIN'),
  ...fact('SALES', 'LINE_ORDER_QTY', 'ORDER_QTY'),
  ...fact('SALES', 'LINE_SALES_ORDER_ID', 'SALES_ORDER_ID'),
  ...metric('SALES', 'ORDERS', 'COUNT(DISTINCT sales.line_sales_order_id)'),
  ...metric('SALES', 'TOTAL_DISCOUNT_AMOUNT', 'SUM(sales.line_discount_amount)'),
  ...metric('SALES', 'TOTAL_GROSS_MARGIN', 'SUM(sales.line_gross_margin)'),
  ...metric('SALES', 'TOTAL_NET_SALES', 'SUM(sales.line_net_sales)'),
  ...metric('SALES', 'UNITS_SOLD', 'SUM(sales.line_order_qty)'),
];
/** A small view over copies of the same data: a quota table with no dimension, and sales with the same metric name. */
const COPY_VIEW = [
  ...table('COPIES', 'QUOTA', 'QUOTA'),
  ...fact('QUOTA', 'QUOTA_AMOUNT', 'SALES_QUOTA'),
  ...metric('QUOTA', 'TOTAL_QUOTA', 'SUM(quota.quota_amount)'),
  ...table('COPIES', 'SALES', 'SALES_COPY', ['SALES_ORDER_DETAIL_ID']),
  ...dimension('SALES', 'CHANNEL', 'CHANNEL', 'VARCHAR(8)'),
  ...dimension('SALES', 'ORDER_DATE', 'ORDER_DATE', 'DATE'),
  ...fact('SALES', 'LINE_NET_SALES', 'NET_SALES'),
  ...metric('SALES', 'TOTAL_NET_SALES', 'SUM(sales.line_net_sales)'),
];
const DIMENSIONS_OF: Record<string, Array<{ table_name: string; name: string; required: string }>> = {
  PURCHASES: [{ table_name: 'PURCHASES', name: 'PURCHASE_ORDER_DATE', required: 'false' }, { table_name: 'PURCHASES', name: 'VENDOR_NAME', required: 'false' }],
  SALES: [{ table_name: 'SALES', name: 'CHANNEL', required: 'false' }, { table_name: 'SALES', name: 'ORDER_DATE', required: 'false' }],
};
const snowflake: SnowflakeQueryExecutor = async (sql) => {
  if (sql.startsWith('DESC SEMANTIC VIEW "SAMPLE_DB"."ERP"."ERP_VIEW"')) return { rows: ERP_VIEW };
  if (sql.startsWith('DESC SEMANTIC VIEW "SAMPLE_DB"."COPIES"."COPY_VIEW"')) return { rows: COPY_VIEW };
  if (sql.startsWith('SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW')) throw new Error('not read in this test');
  if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) {
    if (/QUOTA/.test(sql)) return { rows: [] };
    return { rows: /PURCHASE|UNITS_RECEIVED|UNITS_REJECTED/.test(sql) ? DIMENSIONS_OF.PURCHASES! : DIMENSIONS_OF.SALES! };
  }
  throw new Error(`unexpected: ${sql}`);
};
const VIEWS = [{ database: 'SAMPLE_DB', schema: 'ERP', name: 'ERP_VIEW' }, { database: 'SAMPLE_DB', schema: 'COPIES', name: 'COPY_VIEW' }];
const ALL_METRICS = [
  'copy_view_total_net_sales', 'orders', 'total_discount_amount', 'total_gross_margin', 'total_net_sales',
  'total_purchase_amount', 'total_quota', 'units_received', 'units_rejected', 'units_sold',
];

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const noWarehouse = {
  executeQuery: async () => ({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1 }),
  executePositional: async () => ({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1 }),
  disconnect: async () => undefined,
} as unknown as QueryExecutor;

async function importBothViews(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'zlens-two-views-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'two-views' }, null, 2));
  const result = await performSemanticImport({
    targetProjectRoot: root, provider: 'snowflake', sourceConfig: { provider: 'snowflake' },
    executeQuery: snowflake, snowflake: { views: VIEWS, fresh: true },
  });
  expect(result.manifest.snowflake?.views.map((view) => view.imported.metrics)).toEqual([8, 2]);
  return root;
}

describe('Add data lists every metric of the imported semantic views (run 27, gap 5)', () => {
  it('keeps a date dimension a time dimension, with its grains, after the import is read back (the cause)', async () => {
    const root = await importBothViews();
    const layer = loadSemanticLayerFromDir(join(root, 'semantic-layer'));
    // Every record of a date is a time one: before the fix the model's own record was a plain dimension with no
    // grains, and it shadowed the table's time copy.
    for (const name of ['order_date', 'purchase_order_date', 'copy_view_order_date']) {
      const records = layer.listDimensions(undefined, { includeVariants: true }).filter((dimension) => dimension.name === name);
      expect(records.length, name).toBeGreaterThan(0);
      for (const record of records) {
        expect(layer.listTimeDimensions(undefined, { includeVariants: true }), name).toContain(record);
        expect((record as { granularities?: string[] }).granularities, name).toEqual(['day', 'week', 'month', 'quarter', 'year']);
      }
    }
    // The second view's date had its view's name put in front, as its metric did.
    expect(layer.getTimeDimension('copy_view_order_date')?.cube).toBe('copy_view_sales');
  });

  it('offers all 10 metrics as Metrics, one entry per table, none dropped', async () => {
    const root = await importBothViews();
    const port = await startLocalServer({
      rootDir: root, projectRoot: root, executor: noWarehouse, preferredPort: 0, host: '127.0.0.1',
      captureServer: (created) => { servers.push(created); },
    });
    const base = `http://127.0.0.1:${port}`;
    const created = await fetch(`${base}/api/app-builds`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Sales review', goal: 'Sales.', authoringMode: 'manual', template: 'blank', entrypoint: 'ask' }),
    });
    expect(created.status).toBe(201);
    const draftId = ((await created.json()) as { draft: { id: string } }).draft.id;
    type Item = { name: string; kind?: string; domain?: string; capabilities?: { dataset?: { fields?: Array<{ name: string; kind: string }> } } };
    const list = async (query = '') => {
      const response = await fetch(`${base}/api/app-builds/${encodeURIComponent(draftId)}/source-candidates?limit=100${query ? `&q=${encodeURIComponent(query)}` : ''}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { items: Item[] }).items.filter((item) => item.kind === 'semantic');
    };
    const metrics = await list();
    // Before the fix: only the quota table (no date) was listed, with 1 of the 10 metrics.
    expect(metrics.map((item) => item.name).sort()).toEqual(['copy_view_quota', 'copy_view_sales', 'erp_view_purchases', 'erp_view_sales']);
    const measures = metrics.flatMap((item) => (item.capabilities?.dataset?.fields ?? []).filter((field) => field.kind === 'measure').map((field) => field.name));
    expect(measures.sort()).toEqual(ALL_METRICS);
    // The search the tester typed finds both sales tables.
    expect((await list('net sales')).map((item) => item.name).sort()).toEqual(expect.arrayContaining(['copy_view_sales', 'erp_view_sales']));
  });
});
