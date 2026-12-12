import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentMessage, AgentProvider } from '@zlens/agent';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';

/**
 * C3 and C4 of the end-to-end run on the Snowflake app (V18 patch 25): two certified saved queries made from From
 * Metrics answers, whose period, filter and row count are inputs (`parameterPolicy` dynamic, `filterBindings`).
 *
 *  - C3: "Total net sales" (the first quarter of 2025, inputs order_date_gte and order_date_lt) was asked "net sales in
 *    the first quarter of 2024". It came back From Metrics with the saved query "Not used": "the block is fixed to
 *    order_date from 2025-01-01 up to 2025-04-01 and has no filter for another period", while its page lists the two
 *    dates as dynamic inputs.
 *  - C4: "Total net sales by store name, Reseller" (top 5 stores in the Reseller channel in 2024, inputs channel,
 *    order_date_gte, order_date_lt and top_n) was asked "top 3 reseller stores in 2024". It said "No certified saved
 *    query matches this question".
 *
 * Both now run the saved query with the question's values and are labelled Certified. A question for a measure, a
 * channel or a shape the saved query does not take is still never labelled Certified.
 */

const DRAFTER = 'You write exactly ONE read-only SQL statement';

/** C3, as the run's screenshot shows it: saved from Ask with its question, certified, no examples line. */
const NET_SALES = `// dql-format: 1

block "Total net sales" {
  pattern = "custom"
  source_question = "What was net sales in the first quarter of 2025?"
  domain = "uncategorized"
  type = "semantic"
  status = "certified"
  description = "Total net sales for the first quarter of 2025 (January through March 2025), as a single number."
  owner = "sales_analyst"
  parameterPolicy {
    order_date_gte = "dynamic"
    order_date_lt = "dynamic"
  }
  filterBindings {
    order_date_gte = "erp_tool_d_sales.order_date"
    order_date_lt = "erp_tool_d_sales.order_date"
  }
  metrics = ["total_net_sales"]
  dimensions = []
  requested_filters = []
  params {
    order_date_gte: string = "2025-01-01"
    order_date_lt: string = "2025-04-01"
  }
}
`;

/** C4: B4's From Metrics answer saved as it is written from Ask (a ranking with its row count as an input), certified. */
const TOP_STORES = `// dql-format: 1

block "Total net sales by store name, Reseller" {
  pattern = "custom"
  source_question = "What were the top 5 stores by net sales in the Reseller channel in 2024?"
  domain = "uncategorized"
  type = "semantic"
  status = "certified"
  description = "Top 5 stores in the Reseller channel ranked by total net sales in 2024."
  owner = "sales_analyst"
  metrics = ["total_net_sales"]
  dimensions = ["erp_tool_d_sales.store_name"]
  order_by = ["total_net_sales desc"]
  limit = 5
  params {
    channel: string = "Reseller"
    order_date_gte: string = "2024-01-01"
    order_date_lt: string = "2025-01-01"
    top_n: number = 5
  }
  parameterPolicy {
    channel = "dynamic"
    order_date_gte = "dynamic"
    order_date_lt = "dynamic"
    top_n = "dynamic"
  }
  filterBindings {
    channel = "erp_tool_d_sales.channel"
    order_date_gte = "erp_tool_d_sales.order_date"
    order_date_lt = "erp_tool_d_sales.order_date"
    top_n = "limit"
  }
}
`;

const Q1_2025 = 12_830_208.58;
const Q1_2024 = 7_838_170.11;
const STORES_2024 = [
  { store_name: 'Westside Plaza', total_net_sales: 418_802.45 },
  { store_name: 'Field Trip Store', total_net_sales: 416_854.13 },
  { store_name: 'Brakes and Gears', total_net_sales: 382_337.58 },
  { store_name: 'Fitness Toy Store', total_net_sales: 351_220.07 },
  { store_name: 'Thorough Parts and Repair Services', total_net_sales: 326_364.42 },
];

/** A period as the composed SQL bounds it, on the order date. */
const bounded = (start: string, end: string) => new RegExp(`order_date\\W*\\s*>=\\s*'${start}'[\\s\\S]*order_date\\W*\\s*<\\s*'${end}'`, 'i');

function project(blocks: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-certified-semantic-inputs-'));
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'erp-sample', semanticLayer: { provider: 'dql', path: 'semantic-layer' } }, null, 2));
  mkdirSync(join(root, 'semantic-layer', 'cubes'), { recursive: true });
  mkdirSync(join(root, 'semantic-layer', 'metrics'), { recursive: true });
  writeFileSync(join(root, 'semantic-layer', 'cubes', 'erp_tool_d_sales.yaml'), [
    'name: erp_tool_d_sales', 'label: Sales', 'table: erp.sales_lines', 'sql: SELECT * FROM erp.sales_lines',
    'measures:',
    '  - { name: total_net_sales, label: Total net sales, sql: SUM(net_sales), type: sum, aggregation: sum, agg_time_dimension: order_date }',
    '  - { name: gross_margin, label: Gross margin, sql: SUM(margin), type: sum, aggregation: sum, agg_time_dimension: order_date }',
    'dimensions:',
    '  - { name: store_name, label: Store name, sql: store_name, type: string }',
    '  - { name: channel, label: Channel, sql: channel, type: string }',
    'time_dimensions:', '  - { name: order_date, label: Order date, sql: order_date, granularities: [day, month, quarter, year], primary_time: true }', '',
  ].join('\n'));
  writeFileSync(join(root, 'semantic-layer', 'metrics', 'sales.yaml'), [
    'metrics:',
    '  - { name: total_net_sales, label: Total net sales, cube: erp_tool_d_sales, table: erp.sales_lines, sql: SUM(net_sales), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: total_net_sales }, agg_time_dimension: order_date }',
    '  - { name: gross_margin, label: Gross margin, cube: erp_tool_d_sales, table: erp.sales_lines, sql: SUM(margin), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: gross_margin }, agg_time_dimension: order_date }', '',
  ].join('\n'));
  mkdirSync(join(root, 'blocks'), { recursive: true });
  for (const [file, source] of Object.entries(blocks)) writeFileSync(join(root, 'blocks', file), source);
  return root;
}

/** The sample's sales lines: net sales for the two first quarters, the Reseller stores of 2024 ranked, as many as the LIMIT asks. */
function warehouse(statements: string[]): QueryExecutor {
  const answer = (rows: Array<Record<string, unknown>>) => ({ columns: Object.keys(rows[0] ?? {}), rows, rowCount: rows.length, executionTimeMs: 1 });
  return {
    executeQuery: async (sql: string) => {
      statements.push(sql);
      if (/information_schema\.columns/i.test(sql)) {
        return answer(['net_sales', 'margin', 'order_date', 'store_name', 'channel', 'sales_order_id'].map((column) => ({
          table_catalog: 'erp_sample', table_schema: 'erp', table_name: 'sales_lines', column_name: column,
          data_type: column === 'order_date' ? 'DATE' : column === 'net_sales' || column === 'margin' ? 'DOUBLE' : column === 'sales_order_id' ? 'BIGINT' : 'VARCHAR',
        })));
      }
      if (/information_schema\.tables/i.test(sql)) return answer([{ table_catalog: 'erp_sample', table_schema: 'erp', table_name: 'sales_lines', table_type: 'BASE TABLE' }]);
      if (!/sales_lines/i.test(sql)) return answer([]);
      if (/store_name/i.test(sql)) {
        const reseller = /channel\W*\s*=\s*'Reseller'/i.test(sql);
        const limit = Number(/\blimit\s+(\d+)/i.exec(sql)?.[1] ?? STORES_2024.length);
        return answer(reseller && bounded('2024-01-01', '2025-01-01').test(sql) ? STORES_2024.slice(0, limit) : []);
      }
      if (/net_sales/i.test(sql)) {
        const value = bounded('2025-01-01', '2025-04-01').test(sql) ? Q1_2025 : bounded('2024-01-01', '2024-04-01').test(sql) ? Q1_2024 : null;
        return answer([{ total_net_sales: value }]);
      }
      return answer([]);
    },
  } as unknown as QueryExecutor;
}

type Reading = (prompt: string) => Record<string, unknown>;
interface Harness { base: string; root: string; statements: string[]; prompts: string[]; server?: Server; reading: Reading }

async function start(blocks: Record<string, string>): Promise<Harness> {
  const root = project(blocks);
  const statements: string[] = [];
  const prompts: string[] = [];
  const harness: Harness = { base: '', root, statements, prompts, reading: () => ({}) };
  const provider: AgentProvider = {
    name: 'ollama',
    available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      const prompt = messages.map((message) => message.content).join('\n');
      prompts.push(prompt);
      if (messages[0]!.content.startsWith(DRAFTER)) return 'SELECT SUM(net_sales) AS total_net_sales FROM erp.sales_lines';
      return JSON.stringify(harness.reading(prompt));
    },
  };
  const port = await startLocalServer({
    rootDir: root,
    projectRoot: root,
    executor: warehouse(statements),
    connection: { driver: 'file' },
    askAnalyticalPlannerProviderFactory: () => provider,
    preferredPort: 0,
    captureServer: (created) => { harness.server = created; },
  });
  harness.base = `http://127.0.0.1:${port}`;
  return harness;
}

async function stop(harness: Harness | undefined): Promise<void> {
  await new Promise<void>((done) => harness?.server ? harness.server.close(() => done()) : done());
  if (harness) rmSync(harness.root, { recursive: true, force: true });
}

async function ask(harness: Harness, question: string) {
  harness.prompts.length = 0;
  harness.statements.length = 0;
  const response = await fetch(`${harness.base}/api/agent-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question, requestedMode: 'ask' }) });
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  expect(response.status, JSON.stringify(body).slice(0, 800)).toBe(201);
  return body.run;
}

const text = (run: any): string => [run?.answer, run?.summary, run?.businessAnswer?.headline, run?.businessAnswer?.narrative].filter((value) => typeof value === 'string').join('\n');
const receipt = (run: any) => run?.diagnosticReceiptV9 ?? run?.artifacts?.find((artifact: any) => artifact?.payload?.askPipeline)?.payload?.askPipeline;
const evidence = (run: any) => JSON.stringify({ route: run?.route, trust: run?.trustState, text: text(run).slice(0, 500), refusals: receipt(run)?.refusals, tiers: receipt(run)?.tiers }, null, 2);
const ranOnSales = (harness: Harness) => harness.statements.filter((sql) => /sales_lines/i.test(sql) && !/information_schema/i.test(sql));

/** The refs the reading prompt shows, as a model would copy them. */
const refIn = (prompt: string, pattern: RegExp): string => pattern.exec(prompt)?.[0] ?? 'missing';
const metricRef = (prompt: string, name = 'total_net_sales') => refIn(prompt, new RegExp(`metric:[^\\s"\`|\\]]*\\b${name}\\b`));
const fieldRef = (prompt: string, name: string) => refIn(prompt, new RegExp(`(?:dimension|time):[^\\s"\`|\\]]*\\b${name}\\b`));
const blockRef = (prompt: string, name: string) => refIn(prompt, new RegExp(`block:[^\\s"\`|\\]]*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

const base = (reading: string) => ({ version: 1, kind: 'analytics', reading, unresolved: [], filters: [], groupBy: [], display: [] });
const quarter = (year: number, prompt: string) => ({ ref: fieldRef(prompt, 'order_date'), window: { start: `${year}-01-01`, end: `${year}-04-01`, expression: `the first quarter of ${year}` } });
const year2024 = (prompt: string) => ({ ref: fieldRef(prompt, 'order_date'), window: { start: '2024-01-01', end: '2025-01-01', expression: '2024' } });

describe('C3: a certified semantic query whose dates are inputs answers another quarter', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await start({ 'total_net_sales.dql': NET_SALES }); }, 120_000);
  afterAll(async () => { await stop(harness); });

  it('the reading over the metric and the period (as in the run) runs the saved query for 2024, labelled Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales for the first quarter of 2024 (January through March 2024), as a single number.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'scalar', time: quarter(2024, prompt),
      provenance: { [metricRef(prompt)]: 'q:net sales' },
    });
    const run = await ask(harness, 'net sales in the first quarter of 2024');
    expect(run.route, evidence(run)).toBe('certified_answer');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('7,838,170.11');
    expect(text(run), evidence(run)).not.toContain('12,830,208.58');
    expect(ranOnSales(harness), evidence(run)).toEqual([expect.stringMatching(bounded('2024-01-01', '2024-04-01'))]);
    // The answer says which values it ran with.
    expect(text(run), evidence(run)).toMatch(/order_date_gte = 2024-01-01/);
    expect(JSON.stringify(receipt(run)?.refusals ?? [])).not.toMatch(/fixed to order_date/);
    expect(harness.prompts.some((prompt) => prompt.startsWith(DRAFTER))).toBe(false);
  });

  it('a reading that names the saved query with the 2024 quarter runs it for 2024, labelled Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales for the first quarter of 2024.'),
      measures: [{ ref: blockRef(prompt, 'Total net sales') }], expectedShape: 'scalar', time: quarter(2024, prompt),
      provenance: { [blockRef(prompt, 'Total net sales')]: 'q:net sales in the first quarter of 2024' },
    });
    const run = await ask(harness, 'What was net sales in the first quarter of 2024?');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('7,838,170.11');
    expect(ranOnSales(harness), evidence(run)).toEqual([expect.stringMatching(bounded('2024-01-01', '2024-04-01'))]);
  });

  it('its own quarter still runs with its own dates, Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales for the first quarter of 2025.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'scalar', time: quarter(2025, prompt),
      provenance: { [metricRef(prompt)]: 'q:net sales' },
    });
    const run = await ask(harness, 'What was net sales in the first quarter of 2025?');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('12,830,208.58');
  });

  it('another measure (gross margin) is never labelled Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Gross margin for the first quarter of 2025.'),
      measures: [{ ref: metricRef(prompt, 'gross_margin') }], expectedShape: 'scalar', time: quarter(2025, prompt),
      provenance: { [metricRef(prompt, 'gross_margin')]: 'q:gross margin' },
    });
    const run = await ask(harness, 'What was gross margin in the first quarter of 2025?');
    expect(run.trustState, evidence(run)).not.toBe('certified');
    expect(run.route, evidence(run)).not.toBe('certified_answer');
  });

  it('a filter the saved query does not take (one store) is never labelled Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales of Westside Plaza for the first quarter of 2024.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'scalar', time: quarter(2024, prompt),
      filters: [{ ref: fieldRef(prompt, 'store_name'), op: 'eq', values: ['Westside Plaza'] }],
      provenance: { [metricRef(prompt)]: 'q:net sales', [fieldRef(prompt, 'store_name')]: 'q:Westside Plaza' },
    });
    const run = await ask(harness, 'net sales at Westside Plaza in the first quarter of 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });

  it('a breakdown the saved query does not return (by store) is never labelled Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales by store for the first quarter of 2024.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'table', time: quarter(2024, prompt),
      groupBy: [{ ref: fieldRef(prompt, 'store_name'), role: 'categorical' }],
      provenance: { [metricRef(prompt)]: 'q:net sales', [fieldRef(prompt, 'store_name')]: 'q:by store' },
    });
    const run = await ask(harness, 'net sales by store in the first quarter of 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });

  it('a question with no period is not answered with the saved query\'s own quarter under a Certified label', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'scalar',
      provenance: { [metricRef(prompt)]: 'q:net sales' },
    });
    const run = await ask(harness, 'What is our total net sales?');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });
});

describe('C4: a certified top 5 whose row count is an input answers a top 3', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await start({ 'total_net_sales_by_store_name_reseller.dql': TOP_STORES }); }, 120_000);
  afterAll(async () => { await stop(harness); });

  const topStores = (rows: number, channel = 'Reseller') => (prompt: string) => ({
    ...base(`Top ${rows} stores in the ${channel} channel ranked by total net sales in 2024.`),
    measures: [{ ref: metricRef(prompt) }], expectedShape: 'ranking', time: year2024(prompt),
    groupBy: [{ ref: fieldRef(prompt, 'store_name'), role: 'categorical' }],
    filters: [{ ref: fieldRef(prompt, 'channel'), op: 'eq', values: [channel] }],
    ordering: { ref: metricRef(prompt), direction: 'desc' }, limit: rows,
    provenance: { [metricRef(prompt)]: 'q:sales', [fieldRef(prompt, 'store_name')]: 'q:stores', [fieldRef(prompt, 'channel')]: `q:${channel.toLowerCase()}` },
  });

  it('"top 3 reseller stores in 2024" runs the saved query with top_n = 3, labelled Certified', async () => {
    harness.reading = topStores(3);
    const run = await ask(harness, 'top 3 reseller stores in 2024');
    expect(run.route, evidence(run)).toBe('certified_answer');
    expect(run.trustState, evidence(run)).toBe('certified');
    const sql = ranOnSales(harness);
    expect(sql, evidence(run)).toHaveLength(1);
    expect(sql[0]).toMatch(/\blimit\s+3\b/i);
    expect(sql[0]).toMatch(bounded('2024-01-01', '2025-01-01'));
    expect(text(run), evidence(run)).toMatch(/top_n = 3/);
    expect(harness.prompts.some((prompt) => prompt.startsWith(DRAFTER))).toBe(false);
  });

  it('its own top 5 still runs as saved, Certified', async () => {
    harness.reading = topStores(5);
    const run = await ask(harness, 'top 5 reseller stores in 2024');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(ranOnSales(harness)[0]).toMatch(/\blimit\s+5\b/i);
  });

  it('a reading that names the saved query with 3 rows runs it with top_n = 3, Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Top 3 stores in the Reseller channel ranked by total net sales in 2024.'),
      measures: [{ ref: blockRef(prompt, 'Total net sales by store name, Reseller') }], expectedShape: 'ranking', time: year2024(prompt), limit: 3,
      provenance: { [blockRef(prompt, 'Total net sales by store name, Reseller')]: 'q:top 3 reseller stores in 2024' },
    });
    const run = await ask(harness, 'Which 3 reseller stores sold the most in 2024?');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(ranOnSales(harness)[0]).toMatch(/\blimit\s+3\b/i);
  });

  it('another channel (a text input) is never set from the question nor labelled Certified', async () => {
    harness.reading = topStores(3, 'Online');
    const run = await ask(harness, 'top 3 online stores in 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });

  it('the stores with no channel asked for are never answered with the Reseller rows under a Certified label', async () => {
    harness.reading = (prompt) => ({
      ...topStores(3)(prompt), filters: [], reading: 'Top 3 stores ranked by total net sales in 2024.',
    });
    const run = await ask(harness, 'top 3 stores in 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });

  it('another measure ranked the same way is never labelled Certified', async () => {
    harness.reading = (prompt) => ({
      ...topStores(3)(prompt), measures: [{ ref: metricRef(prompt, 'gross_margin') }], ordering: { ref: metricRef(prompt, 'gross_margin'), direction: 'desc' },
      reading: 'Top 3 stores in the Reseller channel ranked by gross margin in 2024.',
    });
    const run = await ask(harness, 'top 3 reseller stores by gross margin in 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });

  it('the bottom 3 (another ordering) is never labelled Certified', async () => {
    harness.reading = (prompt) => ({ ...topStores(3)(prompt), ordering: { ref: metricRef(prompt), direction: 'asc' }, reading: 'Bottom 3 stores in the Reseller channel by total net sales in 2024.' });
    const run = await ask(harness, 'bottom 3 reseller stores in 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
  });
});

describe('a certified semantic query whose period or row count is not an input', () => {
  // The same two queries, with their dates `static` and their row count fixed: nothing a question asks can change them.
  const FIXED_QUARTER = NET_SALES.replace('order_date_gte = "dynamic"\n    order_date_lt = "dynamic"', 'order_date_gte = "static"\n    order_date_lt = "static"');
  const FIXED_FIVE = TOP_STORES.replace('    top_n: number = 5\n', '').replace('    top_n = "dynamic"\n', '').replace('    top_n = "limit"\n', '');
  let harness: Harness;
  beforeAll(async () => { harness = await start({ 'total_net_sales.dql': FIXED_QUARTER, 'total_net_sales_by_store_name_reseller.dql': FIXED_FIVE }); }, 120_000);
  afterAll(async () => { await stop(harness); });

  it('another quarter is refused as fixed, and never answered with its own quarter', async () => {
    expect(FIXED_QUARTER).toContain('order_date_lt = "static"');
    harness.reading = (prompt) => ({
      ...base('Total net sales for the first quarter of 2024.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'scalar', time: quarter(2024, prompt),
      provenance: { [metricRef(prompt)]: 'q:net sales' },
    });
    const run = await ask(harness, 'net sales in the first quarter of 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
    expect(text(run), evidence(run)).not.toContain('12,830,208.58');
    expect(JSON.stringify(receipt(run)?.refusals ?? [])).toMatch(/fixed to order_date from 2025-01-01 up to 2025-04-01 and has no input for another period/);
  });

  it('its own quarter is still Certified', async () => {
    harness.reading = (prompt) => ({
      ...base('Total net sales for the first quarter of 2025.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'scalar', time: quarter(2025, prompt),
      provenance: { [metricRef(prompt)]: 'q:net sales' },
    });
    const run = await ask(harness, 'What was net sales in the first quarter of 2025?');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('12,830,208.58');
  });

  it('a top 3 of a query fixed to 5 rows is never labelled Certified', async () => {
    expect(FIXED_FIVE).not.toContain('top_n');
    harness.reading = (prompt) => ({
      ...base('Top 3 stores in the Reseller channel ranked by total net sales in 2024.'),
      measures: [{ ref: metricRef(prompt) }], expectedShape: 'ranking', time: year2024(prompt),
      groupBy: [{ ref: fieldRef(prompt, 'store_name'), role: 'categorical' }],
      filters: [{ ref: fieldRef(prompt, 'channel'), op: 'eq', values: ['Reseller'] }],
      ordering: { ref: metricRef(prompt), direction: 'desc' }, limit: 3,
      provenance: { [metricRef(prompt)]: 'q:sales', [fieldRef(prompt, 'store_name')]: 'q:stores', [fieldRef(prompt, 'channel')]: 'q:reseller' },
    });
    const run = await ask(harness, 'top 3 reseller stores in 2024');
    expect(run.trustState, evidence(run)).not.toBe('certified');
    expect(JSON.stringify(receipt(run)?.refusals ?? [])).toMatch(/returns 5 rows; the question asks for 3/);
  });
});
