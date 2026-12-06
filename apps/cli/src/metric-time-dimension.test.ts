/**
 * B6 (a), internal test 1: a calculated metric saved from Modeling → New metric was in the semantic layer, but its
 * table had no semantic date. "Revenue by month" could only read the raw date column, so it went to SQL the AI wrote
 * and was labelled AI-generated, though the form had promised From Metrics.
 *
 * The form now lets the person pick the table's date column, and saving the metric also saves a time dimension for
 * it (or uses the table's own one on that column). Routing and labels are unchanged: the reading now names a
 * semantic date, so it stays on the semantic tier.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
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

const TABLE = 'main.online_retail_lines';

/** Invoice lines in November and December 2011, with each month's money in cents. */
function retailProject(dimensions: Record<string, string> = {}) {
  const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-metric-date-'));
  const db = new Database(join(projectRoot, 'retail.sqlite'));
  db.exec('CREATE TABLE online_retail_lines (invoice TEXT, quantity INTEGER, invoice_date TEXT, price REAL, country TEXT)');
  // A table with no date column at all.
  db.exec('CREATE TABLE price_list (stock_code TEXT, price REAL)');
  // Orders with a date column whose name needs quotes in SQL, and one named just "date".
  db.exec('CREATE TABLE orders ("Order Date" DATE, date TEXT, amount REAL)');
  const order = db.prepare('INSERT INTO orders VALUES (?, ?, ?)');
  for (const [day, amount] of [['2011-11-02', 10], ['2011-12-05', 7.5], ['2011-12-20', 4]] as const) order.run(day, day, amount);
  const insert = db.prepare('INSERT INTO online_retail_lines VALUES (?, ?, ?, ?, ?)');
  const cents: Record<string, number> = {};
  const lines: Array<[string, number, string, number, string]> = [
    ['1', 2, '2011-11-03', 1.5, 'United Kingdom'], ['2', 5, '2011-11-20', 2.25, 'Germany'],
    ['3', 3, '2011-12-04', 2, 'United Kingdom'], ['4', 1, '2011-12-09', 4, 'France'],
  ];
  for (const line of lines) {
    insert.run(...line);
    const month = line[2].slice(0, 7);
    cents[month] = (cents[month] ?? 0) + line[1] * Math.round(line[3] * 100);
  }
  db.close();
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({
    project: 'retail', manifestVersion: 3, modeling: { mode: 'warehouse-first' },
    connections: { default: { driver: 'sqlite', filepath: './retail.sqlite' } },
  }));
  if (Object.keys(dimensions).length) {
    mkdirSync(join(projectRoot, 'semantic-layer', 'dimensions'), { recursive: true });
    for (const [file, yaml] of Object.entries(dimensions)) writeFileSync(join(projectRoot, 'semantic-layer', 'dimensions', file), yaml);
  }
  return { projectRoot, cents };
}

/** The local server, with the catalog synced, and the table's node as the form finds it. */
async function modeling(projectRoot: string, executor: QueryExecutor, keep: (server: Server) => void) {
  const port = await startLocalServer({ rootDir: projectRoot, projectRoot, executor, preferredPort: 0, captureServer: keep });
  const base = `http://127.0.0.1:${port}`;
  await fetch(`${base}/api/connections/default/metadata-sync`, { method: 'POST' });
  const nodes = (await (await fetch(`${base}/api/modeling/dbt-first`)).json() as any).dbtProvenance.nodes as Record<string, { uniqueId: string; relation?: string }>;
  const node = (table: string) => Object.values(nodes).find((item) => item.relation === table)!;
  const post = async (body: unknown) => {
    const response = await fetch(`${base}/api/semantic-layer/metric`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  return { node, post };
}

/** What the form sends for revenue = SUM(quantity * price), with or without a date. */
function revenue(nodeId: string, dateColumn?: string) {
  return {
    name: 'revenue', label: 'Revenue', description: 'Quantity times price, every invoice line.', domain: 'retail',
    sql: 'quantity * price', type: 'sum', table: TABLE, ifAbsent: true,
    calculation: { aggregation: 'sum', expression: 'quantity * price', nodeId },
    ...(dateColumn ? { dateColumn: { column: dateColumn, nodeId } } : {}),
  };
}

/**
 * Ask "What was revenue by month in 2011?". The reader names the semantic date when the project has one on the
 * table, and the raw column when it has none, as Ask's reader does.
 */
async function revenueByMonth(projectRoot: string, { metric = 'revenue', table = TABLE, column = 'invoice_date' } = {}) {
  const semanticLayer = resolveSemanticLayer(undefined, projectRoot)!;
  const manifest = buildManifest({ projectRoot });
  const vocabulary = buildProjectVocabulary({ semanticLayer, manifest, driver: 'sqlite', relations: embeddedManifestRelations(manifest, projectRoot) });
  const semanticDate = vocabulary.entries.find((entry) => entry.kind === 'dimension' && entry.physical?.relation === table && entry.physical?.column === column);
  const timeRef = semanticDate?.ref ?? `column:${table}.${column}`;
  const reading = JSON.stringify({
    version: 1, kind: 'analytics', reading: `${metric} by month in 2011.`,
    measures: [{ ref: `metric:${metric}` }], groupBy: [{ ref: timeRef, role: 'time', grain: 'month' }], display: [], filters: [], unresolved: [],
    provenance: { [`metric:${metric}`]: `q:${metric}` }, expectedShape: 'trend',
    time: { ref: timeRef, grain: 'month', window: { start: '2011-11-01', end: '2012-01-01' } },
  });
  const provider: AgentProvider = { name: 'ollama', available: async () => true, generate: async () => reading };
  const executor = new QueryExecutor();
  const connection = { driver: 'sqlite', filepath: join(projectRoot, 'retail.sqlite') } as ConnectionConfig;
  const executed: string[] = [];
  const run = createAskPipelineRouteExecutor({
    projectRoot,
    executor: { executeQuery: async (sql: string, params: unknown[], vars: Record<string, unknown>, target: ConnectionConfig) => { executed.push(sql); return executor.executeQuery(sql, params as never, vars as never, target); } } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => semanticLayer,
    getManifest: () => ({ snapshotId: 'snapshot:retail', manifest }),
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
    const result = await run({ runId: 'run:revenue-by-month', request: { question: 'What was revenue by month in 2011?', requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => undefined }) as any;
    return { result, timeRef, executed };
  } finally {
    await executor.disconnect();
  }
}

/** The answer's months and money, as Ask returned them. */
function monthlyMoney(result: any, metric = 'revenue'): Record<string, number> {
  const rows = (result.artifacts?.[0]?.payload?.result?.rows ?? []) as Array<Record<string, unknown>>;
  return Object.fromEntries(rows.map((row) => [String(Object.values(row)[0]).slice(0, 7), Number(row[metric])]));
}

describe('B6 (a): a new metric is saved with its date, so questions by period are From Metrics', () => {
  let server: Server | undefined;
  const roots: string[] = [];
  const executors: QueryExecutor[] = [];
  afterEach(async () => {
    server?.close();
    server = undefined;
    for (const executor of executors.splice(0)) await executor.disconnect();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const open = async (dimensions?: Record<string, string>) => {
    const project = retailProject(dimensions);
    roots.push(project.projectRoot);
    const executor = new QueryExecutor();
    executors.push(executor);
    return { ...project, ...(await modeling(project.projectRoot, executor, (created) => { server = created; })) };
  };

  it('a calculated metric saved with its date column: revenue by month is answered on the semantic tier, From Metrics', async () => {
    const { projectRoot, cents, node, post } = await open();
    const saved = await post(revenue(node(TABLE).uniqueId, 'invoice_date'));
    expect(saved).toMatchObject({ status: 201, body: { ok: true, path: 'semantic-layer/metrics/revenue.yaml', timeDimension: { name: 'invoice_date', created: true, path: 'semantic-layer/dimensions/invoice_date.yaml' } } });
    // The metric file is as before; the date is its own reviewable dimension file.
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'metrics', 'revenue.yaml'), 'utf-8')).toBe('name: revenue\nlabel: Revenue\ndescription: Quantity times price, every invoice line.\ndomain: retail\nsql: quantity * price\ntype: sum\ntable: main.online_retail_lines\n');
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'dimensions', 'invoice_date.yaml'), 'utf-8')).toBe([
      'name: invoice_date',
      'label: Invoice date',
      'description: The date of each row of main.online_retail_lines, saved with the metric revenue for questions by day, week, month or year.',
      'domain: retail',
      'sql: invoice_date',
      'type: date',
      'table: main.online_retail_lines',
      'isTimeDimension: true',
      '',
    ].join('\n'));
    // A second metric on the same table and date uses that dimension: no second one for the same column.
    const units = await post({ name: 'units', label: 'Units', description: '', domain: 'retail', sql: 'quantity', type: 'sum', table: TABLE, ifAbsent: true, dateColumn: { column: 'INVOICE_DATE', nodeId: node(TABLE).uniqueId } });
    expect(units).toMatchObject({ status: 201, body: { timeDimension: { name: 'invoice_date', created: false } } });
    expect(readdirSync(join(projectRoot, 'semantic-layer', 'dimensions'))).toEqual(['invoice_date.yaml']);
    server?.close();
    server = undefined;

    const { result, timeRef, executed } = await revenueByMonth(projectRoot);
    expect(timeRef).toBe('dimension:online_retail_lines.invoice_date');
    // From Metrics is the governed tier: the semantic layer's SQL, not the AI's.
    expect(result.trustState, JSON.stringify(result.artifacts?.[0]?.payload?.askPipeline?.refusals ?? result)).toBe('governed');
    expect(result.artifacts?.[0]?.payload?.sourceTier).toBe('semantic_layer');
    expect(executed.find((sql) => /SUM\(quantity \* price\)/i.test(sql)), executed.join('\n---\n')).toBeDefined();
    const money = monthlyMoney(result);
    expect(money['2011-11']).toBeCloseTo(cents['2011-11']! / 100, 2);
    expect(money['2011-12']).toBeCloseTo(cents['2011-12']! / 100, 2);
  }, 60_000);

  it('the table already has a time dimension on that column: that one is used, and the answer is From Metrics through it', async () => {
    const { projectRoot, node, post } = await open({
      'order_day.yaml': 'name: order_day\nlabel: Order day\ndescription: Day of the invoice\nsql: invoice_date\ntype: date\ntable: main.online_retail_lines\nisTimeDimension: true\n',
      'country.yaml': 'name: country\nlabel: Country\ndescription: Customer country\nsql: country\ntype: string\ntable: main.online_retail_lines\n',
    });
    const saved = await post(revenue(node(TABLE).uniqueId, 'invoice_date'));
    expect(saved).toMatchObject({ status: 201, body: { ok: true, timeDimension: { name: 'order_day', created: false } } });
    expect(saved.body.timeDimension.path).toBeUndefined();
    expect(readdirSync(join(projectRoot, 'semantic-layer', 'dimensions')).sort()).toEqual(['country.yaml', 'order_day.yaml']);
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'dimensions', 'order_day.yaml'), 'utf-8')).toContain('name: order_day\n');
    server?.close();
    server = undefined;

    const { result, timeRef } = await revenueByMonth(projectRoot);
    expect(timeRef).toBe('dimension:online_retail_lines.order_day');
    expect(result.trustState, JSON.stringify(result.artifacts?.[0]?.payload?.askPipeline?.refusals ?? result)).toBe('governed');
    expect(result.artifacts?.[0]?.payload?.sourceTier).toBe('semantic_layer');
  }, 60_000);

  it('no date column, or none chosen: the metric is saved as before and no dimension is written; a column that is not a date is refused', async () => {
    const { projectRoot, node, post } = await open();
    // A table with no date column: the form sends no date.
    const prices = await post({ name: 'list_price', label: 'List price', description: '', domain: 'retail', sql: 'price', type: 'avg', table: 'main.price_list', ifAbsent: true });
    expect(prices).toEqual({ status: 201, body: { ok: true, path: 'semantic-layer/metrics/list_price.yaml' } });
    // A date column the person left at None.
    const none = await post(revenue(node(TABLE).uniqueId));
    expect(none).toEqual({ status: 201, body: { ok: true, path: 'semantic-layer/metrics/revenue.yaml' } });
    expect(existsSync(join(projectRoot, 'semantic-layer', 'dimensions'))).toBe(false);

    // A column that holds no dates, or none of the table's, is refused, and nothing is written.
    for (const [dateColumn, table, error] of [
      [{ column: 'quantity', nodeId: node(TABLE).uniqueId }, TABLE, 'quantity does not hold dates. Choose a date column of main.online_retail_lines, or none.'],
      [{ column: 'shipped_on', nodeId: node(TABLE).uniqueId }, TABLE, '"shipped_on" is not a column of the table main.online_retail_lines.'],
      [{ column: 'invoice_date', nodeId: node('main.price_list').uniqueId }, TABLE, 'ZLens cannot read the columns of main.online_retail_lines. Choose the table again.'],
      [{ column: '', nodeId: node(TABLE).uniqueId }, TABLE, 'Choose a date column of the table, or none.'],
    ] as const) {
      const refused = await post({ name: 'units', label: 'Units', description: '', domain: 'retail', sql: 'quantity', type: 'sum', table, ifAbsent: true, dateColumn });
      expect(refused, JSON.stringify(dateColumn)).toEqual({ status: 400, body: { code: 'METRIC_DATE_COLUMN_INVALID', error } });
    }
    expect(existsSync(join(projectRoot, 'semantic-layer', 'metrics', 'units.yaml'))).toBe(false);
    expect(existsSync(join(projectRoot, 'semantic-layer', 'dimensions'))).toBe(false);
  }, 60_000);

  it('a date column whose name needs quotes is not saved as the date; a column named date is, and answers by month From Metrics', async () => {
    const { projectRoot, node, post } = await open();
    const sales = (dateColumn: string) => ({
      name: 'sales', label: 'Sales', description: '', domain: 'retail', sql: 'amount', type: 'sum', table: 'main.orders', ifAbsent: true,
      dateColumn: { column: dateColumn, nodeId: node('main.orders').uniqueId },
    });
    // The semantic layer would put "Order Date" into SQL unquoted, so it is refused, and neither file is written.
    expect(await post(sales('Order Date'))).toEqual({ status: 400, body: { code: 'METRIC_DATE_COLUMN_INVALID', error: 'Order Date needs quotes in SQL, so it cannot be the metric\'s date. Choose another date column of main.orders, or none.' } });
    expect(existsSync(join(projectRoot, 'semantic-layer', 'metrics', 'sales.yaml'))).toBe(false);
    expect(existsSync(join(projectRoot, 'semantic-layer', 'dimensions'))).toBe(false);

    // A column named exactly "date" is a plain name: offered, saved, and read by month.
    expect(await post(sales('date'))).toMatchObject({ status: 201, body: { ok: true, timeDimension: { name: 'date', created: true, path: 'semantic-layer/dimensions/date.yaml' } } });
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'dimensions', 'date.yaml'), 'utf-8')).toContain('sql: date\ntype: date\ntable: main.orders\nisTimeDimension: true\n');
    server?.close();
    server = undefined;

    const { result, timeRef } = await revenueByMonth(projectRoot, { metric: 'sales', table: 'main.orders', column: 'date' });
    expect(timeRef).toBe('dimension:orders.date');
    expect(result.trustState, JSON.stringify(result.artifacts?.[0]?.payload?.askPipeline?.refusals ?? result)).toBe('governed');
    expect(result.artifacts?.[0]?.payload?.sourceTier).toBe('semantic_layer');
    const money = monthlyMoney(result, 'sales');
    expect(money['2011-11']).toBeCloseTo(10, 6);
    expect(money['2011-12']).toBeCloseTo(11.5, 6);
  }, 60_000);
});
