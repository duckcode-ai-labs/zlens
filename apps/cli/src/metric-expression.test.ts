/**
 * Modeling → New metric → "A calculation over columns", end to end on the
 * UCI Online Retail II shape (one row per invoice line, with quantity and
 * price). The rows are generated here; the real file is never read.
 *
 * Phase 0 found that a person could not define revenue = quantity × price,
 * so Research fell back to AI-written SQL, measured units instead of money,
 * and in one wording read the product as a ratio. This proves the opt-in
 * calculated metric closes that: the server checks the calculation against
 * the table and saves the same kind of metric file as before, the semantic
 * engine measures money, Ask binds it as a governed sum, and Research frames
 * "why did revenue change" on it as an additive metric, never as a ratio.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { QueryExecutor, type ConnectionConfig } from '@zlens/connectors';
import { buildManifest, resolveSemanticLayer } from '@zlens/core';
import { planInvestigationFrame, type AgentProvider, type AgentRunRequest, type AnalyticalIntentV1 } from '@zlens/agent';
import { startLocalServer } from './local-runtime.js';
import { createAskPipelineRouteExecutor } from './ask-pipeline-host/host.js';
import { buildProjectVocabulary, embeddedManifestRelations } from './ask-pipeline-host/vocabulary-source.js';

const COUNTRIES = ['United Kingdom', 'Germany', 'France'];

/** Invoice lines for 1 Nov to 9 Dec 2011 (the data ends on 9 Dec, as the real file does), with exact totals in cents. */
function invoiceLines() {
  const rows: Array<{ invoice: string; stock_code: string; description: string; quantity: number; invoice_date: string; price: number; customer_id: number; country: string }> = [];
  const cents: Record<string, number> = {};
  const units: Record<string, number> = {};
  let seed = 7;
  const next = () => { seed = (seed * 48271) % 2147483647; return seed; };
  for (let day = new Date(Date.UTC(2011, 10, 1)); day < new Date(Date.UTC(2011, 11, 10)); day = new Date(day.getTime() + 86_400_000)) {
    const date = day.toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    for (let line = 0; line < 6; line += 1) {
      const quantity = 1 + (next() % 12);
      const priceCents = 85 + (next() % 1165);
      rows.push({
        invoice: `${date.replace(/-/g, '')}${line}`, stock_code: `SKU${next() % 40}`, description: 'GENERATED ITEM',
        quantity, invoice_date: date, price: priceCents / 100, customer_id: 12000 + (next() % 300), country: COUNTRIES[line % COUNTRIES.length]!,
      });
      cents[month] = (cents[month] ?? 0) + quantity * priceCents;
      units[month] = (units[month] ?? 0) + quantity;
    }
  }
  return { rows, cents, units };
}

function retailProject() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-metric-expression-'));
  const db = new Database(join(projectRoot, 'retail.sqlite'));
  db.exec('CREATE TABLE online_retail_lines (invoice TEXT, stock_code TEXT, description TEXT, quantity INTEGER, invoice_date TEXT, price REAL, customer_id INTEGER, country TEXT)');
  const generated = invoiceLines();
  const insert = db.prepare('INSERT INTO online_retail_lines VALUES (@invoice, @stock_code, @description, @quantity, @invoice_date, @price, @customer_id, @country)');
  db.transaction(() => { for (const row of generated.rows) insert.run(row); })();
  db.close();
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({
    project: 'retail', manifestVersion: 3, modeling: { mode: 'warehouse-first' },
    connections: { default: { driver: 'sqlite', filepath: './retail.sqlite' } },
  }));
  // The month and the country, as a person would declare them in the semantic layer.
  mkdirSync(join(projectRoot, 'semantic-layer', 'dimensions'), { recursive: true });
  writeFileSync(join(projectRoot, 'semantic-layer', 'dimensions', 'invoice_date.yaml'), 'name: invoice_date\nlabel: Invoice date\ndescription: Day of the invoice\nsql: invoice_date\ntype: date\ntable: main.online_retail_lines\n');
  writeFileSync(join(projectRoot, 'semantic-layer', 'dimensions', 'country.yaml'), 'name: country\nlabel: Country\ndescription: Customer country\nsql: country\ntype: string\ntable: main.online_retail_lines\n');
  return { projectRoot, ...generated };
}

describe('a metric defined as a calculation over one table (revenue = quantity × price)', () => {
  let server: Server | undefined;
  const roots: string[] = [];
  afterEach(() => {
    server?.close();
    server = undefined;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('is checked against the table, saved as an ordinary metric file, measures money, and Research frames it as additive', async () => {
    const { projectRoot, cents, units } = retailProject();
    roots.push(projectRoot);
    const executor = new QueryExecutor();
    const port = await startLocalServer({ rootDir: projectRoot, projectRoot, executor, preferredPort: 0, captureServer: (created) => { server = created; } });
    const base = `http://127.0.0.1:${port}`;
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    await fetch(`${base}/api/connections/default/metadata-sync`, { method: 'POST' });
    const modeling = await (await fetch(`${base}/api/modeling/dbt-first`)).json() as any;
    const node = Object.values(modeling.dbtProvenance.nodes as Record<string, { uniqueId: string; relation?: string }>).find((item) => item.relation?.endsWith('online_retail_lines'))!;
    expect(node.relation).toBe('main.online_retail_lines');

    // What the form sends for "A calculation over columns".
    const revenue = (expression: string, extra: Record<string, unknown> = {}) => ({
      name: 'revenue', label: 'Revenue', description: 'Quantity times price, every invoice line.', domain: 'retail',
      sql: expression, type: 'sum', table: node.relation, ifAbsent: true,
      calculation: { aggregation: 'sum', expression, nodeId: node.uniqueId }, ...extra,
    });

    // Refused with a plain message, and nothing written.
    for (const [expression, message] of [
      ['quantity * unit_price', '"unit_price" is not a column of the table main.online_retail_lines.'],
      ['quantity * price; drop table online_retail_lines', 'A calculation is one expression; it cannot contain ";".'],
      ['quantity * (select max(price) from online_retail_lines)', 'A calculation cannot contain SQL words such as SELECT. Use columns of the table main.online_retail_lines, numbers and + - * /.'],
      ['quantity * products.price', '"products.…" names another table or schema. A calculation reads only columns of the table main.online_retail_lines, written without a table name.'],
    ] as const) {
      const refused = await post('/api/semantic-layer/metric', revenue(expression));
      expect(refused, expression).toMatchObject({ status: 400, body: { code: 'METRIC_CALCULATION_INVALID', error: message } });
    }
    // The table must be the one whose columns were checked.
    const otherTable = await post('/api/semantic-layer/metric', revenue('quantity * price', { table: 'main.other_lines' }));
    expect(otherTable).toMatchObject({ status: 400, body: { code: 'METRIC_CALCULATION_INVALID' } });
    const missing = await post('/api/semantic-layer/metric', revenue('quantity * price', { calculation: { aggregation: 'sum', expression: 'quantity * price' } }));
    expect(missing).toMatchObject({ status: 400, body: { error: 'A calculated metric needs its table, its aggregation and its calculation.' } });

    // Saved from the parse, not from the text the request carried, as the same fields as a one-column metric.
    const saved = await post('/api/semantic-layer/metric', revenue('QUANTITY*Price', { sql: 'anything', type: 'avg' }));
    expect(saved).toMatchObject({ status: 201, body: { ok: true, path: 'semantic-layer/metrics/revenue.yaml' } });
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'metrics', 'revenue.yaml'), 'utf-8')).toBe([
      'name: revenue',
      'label: Revenue',
      'description: Quantity times price, every invoice line.',
      'domain: retail',
      'sql: quantity * price',
      'type: sum',
      'table: main.online_retail_lines',
      '',
    ].join('\n'));
    expect((await post('/api/semantic-layer/metric', revenue('quantity * price'))).status).toBe(409);
    // An average of the same calculation, for the additivity check below.
    expect((await post('/api/semantic-layer/metric', { ...revenue('quantity * price'), name: 'average_line_value', label: 'Average line value', calculation: { aggregation: 'avg', expression: 'quantity * price', nodeId: node.uniqueId } })).status).toBe(201);
    // The allowed functions are written back in capitals, around the table's own columns.
    expect((await post('/api/semantic-layer/metric', { ...revenue('round(coalesce(price, 0) * abs(quantity), 2)'), name: 'rounded_line_value', label: 'Rounded line value' })).status).toBe(201);
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'metrics', 'rounded_line_value.yaml'), 'utf-8')).toContain('sql: ROUND(COALESCE(price, 0) * ABS(quantity), 2)\n');
    // A one-column metric is saved exactly as before: no calculation, no check.
    expect((await post('/api/semantic-layer/metric', { name: 'units', label: 'Units', description: '', domain: 'retail', sql: 'quantity', type: 'sum', table: node.relation, ifAbsent: true })).status).toBe(201);
    expect(readFileSync(join(projectRoot, 'semantic-layer', 'metrics', 'units.yaml'), 'utf-8')).toBe('name: units\nlabel: Units\ndescription: \'\'\ndomain: retail\nsql: quantity\ntype: sum\ntable: main.online_retail_lines\n');
    await post('/api/semantic-layer/reload', {});

    // The semantic engine measures money: SUM(quantity * price) by month equals the generated invoice lines' totals.
    const byMonth = await post('/api/semantic-query', { metrics: ['revenue', 'units'], dimensions: [], timeDimension: { name: 'invoice_date', granularity: 'month' } });
    expect(byMonth.status, JSON.stringify(byMonth.body)).toBe(200);
    expect(byMonth.body.sql).toContain('SUM(quantity * price)');
    const rows = byMonth.body.result.rows as Array<Record<string, unknown>>;
    const month = (row: Record<string, unknown>) => String(row.invoice_date_month).slice(0, 7);
    const money = Object.fromEntries(rows.map((row) => [month(row), Number(row.revenue)]));
    expect(money['2011-11']).toBeCloseTo(cents['2011-11']! / 100, 2);
    expect(money['2011-12']).toBeCloseTo(cents['2011-12']! / 100, 2);
    expect(Object.fromEntries(rows.map((row) => [month(row), Number(row.units)]))).toEqual({ '2011-11': units['2011-11'], '2011-12': units['2011-12'] });
    expect(money['2011-12']).not.toBeCloseTo(units['2011-12']!, 0);
    await executor.disconnect();

    // Ask: the governed metric binds as a sum of quantity × price on the table, never as a ratio or a formula of aggregates.
    const semanticLayer = resolveSemanticLayer(undefined, projectRoot)!;
    expect(semanticLayer.getMetric('revenue')).toMatchObject({ sql: 'quantity * price', type: 'sum', table: 'main.online_retail_lines' });
    // As the Ask host builds it: the semantic layer, the manifest, and the tables the synced catalog lists.
    const manifest = buildManifest({ projectRoot });
    const vocabulary = buildProjectVocabulary({ semanticLayer, manifest, driver: 'sqlite', relations: embeddedManifestRelations(manifest, projectRoot) });
    const entry = vocabulary.entries.find((item) => item.kind === 'metric' && item.name === 'revenue')!;
    expect(entry).toBeDefined();
    expect(entry.aggregation).toBe('sum');
    expect(entry.metricType).toBeUndefined();
    expect(entry.derived).toBeUndefined();
    expect(entry.physical).toMatchObject({ relation: 'main.online_retail_lines', aggregate: 'sum' });
    expect(entry.physical!.expr).toMatch(/quantity"? \* .*price/);
    // Function names stay functions; only the columns are qualified with the table.
    const rounded = vocabulary.entries.find((item) => item.kind === 'metric' && item.name === 'rounded_line_value')!;
    expect(rounded.physical).toMatchObject({ aggregate: 'sum', expr: 'ROUND(COALESCE("main"."online_retail_lines"."price", 0) * ABS("main"."online_retail_lines"."quantity"), 2)' });

    // Research: "Why did revenue fall in December 2011?" is framed on the governed metric, additive, not a ratio.
    const timeRef = vocabulary.entries.find((item) => item.kind === 'dimension' && item.name === 'invoice_date')?.ref;
    expect(timeRef).toBeDefined();
    const why = (metricRef: string): AnalyticalIntentV1 => ({
      version: 1, kind: 'analytics', reading: 'Why did revenue fall in December 2011?',
      measures: [{ ref: metricRef }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
      time: { ref: timeRef!, grain: 'month', window: { start: '2011-12-01', end: '2012-01-01' } },
    } as AnalyticalIntentV1);
    const framed = planInvestigationFrame({ reading: why(entry.ref), vocabulary, lane: 'governed', question: 'Why did revenue fall in December 2011?' });
    if (framed.status !== 'planned') throw new Error(`expected a plan, got ${JSON.stringify(framed)}`);
    expect(framed.plan.metric).toMatchObject({ ref: entry.ref, additivity: 'additive' });
    expect(framed.plan.metric.ratio).toBeUndefined();
    expect(framed.plan.lane).toBe('governed');

    // An average of the same calculation does not add up, so Research never sums it across members.
    const average = vocabulary.entries.find((item) => item.kind === 'metric' && item.name === 'average_line_value')!;
    const averaged = planInvestigationFrame({ reading: why(average.ref), vocabulary, lane: 'governed' });
    if (averaged.status !== 'planned') throw new Error(`expected a plan, got ${JSON.stringify(averaged)}`);
    expect(averaged.plan.metric).toMatchObject({ additivity: 'non_additive' });
    expect(averaged.plan.metric.ratio).toBeUndefined();
  }, 60_000);

  it('Ask answers "revenue in December 2011" from the calculated metric, in money, as From Metrics', async () => {
    const { projectRoot, cents, units } = retailProject();
    roots.push(projectRoot);
    const executor = new QueryExecutor();
    const port = await startLocalServer({ rootDir: projectRoot, projectRoot, executor, preferredPort: 0, captureServer: (created) => { server = created; } });
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/api/connections/default/metadata-sync`, { method: 'POST' });
    const modeling = await (await fetch(`${base}/api/modeling/dbt-first`)).json() as any;
    const node = Object.values(modeling.dbtProvenance.nodes as Record<string, { uniqueId: string; relation?: string }>).find((item) => item.relation?.endsWith('online_retail_lines'))!;
    const created = await fetch(`${base}/api/semantic-layer/metric`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      name: 'revenue', label: 'Revenue', description: 'Quantity times price, every invoice line.', domain: 'retail', sql: 'quantity * price', type: 'sum', table: node.relation, ifAbsent: true,
      calculation: { aggregation: 'sum', expression: 'quantity * price', nodeId: node.uniqueId },
    }) });
    expect(created.status).toBe(201);
    server?.close();
    server = undefined;

    // The question as Ask's reader would read it, naming the governed metric and the month.
    const semanticLayer = resolveSemanticLayer(undefined, projectRoot)!;
    const manifest = buildManifest({ projectRoot });
    const reading = JSON.stringify({
      version: 1, kind: 'analytics', reading: 'Revenue in December 2011.',
      measures: [{ ref: 'metric:revenue' }], groupBy: [], display: [], unresolved: [], provenance: { 'metric:revenue': 'q:revenue' }, expectedShape: 'scalar',
      filters: [
        { ref: 'dimension:online_retail_lines.invoice_date', op: 'gte', values: ['2011-12-01'] },
        { ref: 'dimension:online_retail_lines.invoice_date', op: 'lt', values: ['2012-01-01'] },
      ],
    });
    const provider: AgentProvider = { name: 'ollama', available: async () => true, generate: async () => reading };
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
    const result = await run({ runId: 'run:revenue-dec-2011', request: { question: 'What was revenue in December 2011?', requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => undefined }) as any;
    await executor.disconnect();

    // From Metrics is the governed tier; nothing here is certified.
    expect(result.trustState, JSON.stringify(result.artifacts?.[0]?.payload?.askPipeline?.refusals ?? result)).toBe('governed');
    const answered = executed.find((sql) => /quantity/i.test(sql) && /price/i.test(sql));
    expect(answered, executed.join('\n---\n')).toMatch(/SUM\(.*quantity.*\*.*price.*\)/is);
    const payload = JSON.stringify(result.artifacts);
    const december = Math.round(cents['2011-12']!) / 100;
    // The December figure Ask returned is money (quantity × price), not units.
    expect(payload).toContain(String(december));
    expect(december).not.toBe(units['2011-12']);
  }, 60_000);
});
