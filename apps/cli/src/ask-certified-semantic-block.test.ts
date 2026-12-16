import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentMessage, AgentProvider } from '@zlens/agent';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';

/**
 * B26, on a public ERP sample: "What was net sales in the first quarter of 2025?" answered From Metrics, was saved
 * as "Net sales, first quarter of 2025" and certified. Asked again in a new chat, Ask refused the certified query
 * ("Semantic block requires a semantic-layer/ configuration") and wrote its own SQL, at two model calls. The saved
 * query's own Run read its two date parameters as `order_date = 2025-01-01 AND order_date = 2025-04-01` and showed
 * no net sales at all.
 *
 * The saved query now runs its period, on its page and in Ask, and Ask answers the question from it, certified, with
 * one model call: the reading.
 */

const NAME = 'Net sales, first quarter of 2025';
const Q1_NET_SALES = 12_830_208.58;
const DRAFTER = 'You write exactly ONE read-only SQL statement';

/** The query as the app saves a From Metrics answer, then certified. */
const SAVED = `block "${NAME}" {
  type = "semantic"
  status = "certified"
  description = "Total net sales for the first quarter of 2025 (January through March 2025)."
  owner = "data-lead"
  parameterPolicy {
    order_date = "dynamic"
    order_date_2 = "dynamic"
  }
  filterBindings {
    order_date = "sales_lines.order_date"
    order_date_2 = "sales_lines.order_date"
  }
  metrics = ["net_sales"]
  dimensions = []
  requested_filters = ["sales_lines.order_date gte 2025-01-01", "sales_lines.order_date lt 2025-04-01"]
  params {
    order_date: string = "2025-01-01"
    order_date_2: string = "2025-04-01"
  }
}
`;

/** The first quarter, as the composed SQL must bound it. */
const FIRST_QUARTER = /order_date\W*\s*>=\s*'2025-01-01'[\s\S]*order_date\W*\s*<\s*'2025-04-01'/i;
/** The second quarter, which the query's own date inputs can run too. */
const SECOND_QUARTER = /order_date\W*\s*>=\s*'2025-04-01'[\s\S]*order_date\W*\s*<\s*'2025-07-01'/i;
const Q2_NET_SALES = 14_027_550.77;

interface Harness { base: string; root: string; statements: string[]; prompts: string[]; server?: Server; reading: (ref: string, prompt: string) => Record<string, unknown> }

/** The same question's AI-written SQL, saved and certified too. */
const SQL_QUERY = `block "Net sales Q1 2025 (SQL)" {
  type = "custom"
  status = "certified"
  description = "Net sales for January to March 2025."
  owner = "data-lead"
  query = \"\"\"
    SELECT SUM(net_sales) AS net_sales FROM erp.sales_lines WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'
  \"\"\"
}
`;

function project(blocks: Record<string, string> = { 'net_sales_first_quarter_of_2025.dql': SAVED }): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-certified-semantic-'));
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'erp-sample', semanticLayer: { provider: 'dql', path: 'semantic-layer' } }, null, 2));
  mkdirSync(join(root, 'semantic-layer', 'cubes'), { recursive: true });
  mkdirSync(join(root, 'semantic-layer', 'metrics'), { recursive: true });
  writeFileSync(join(root, 'semantic-layer', 'cubes', 'sales_lines.yaml'), [
    'name: sales_lines', 'label: Sales lines', 'table: erp.sales_lines', 'sql: SELECT * FROM erp.sales_lines',
    'measures:',
    '  - { name: net_sales, label: Net sales, sql: SUM(net_sales), type: sum, aggregation: sum, agg_time_dimension: order_date }',
    'time_dimensions:', '  - { name: order_date, label: Order date, sql: order_date, granularities: [day, month, quarter, year], primary_time: true }', '',
  ].join('\n'));
  writeFileSync(join(root, 'semantic-layer', 'metrics', 'sales.yaml'), [
    'metrics:',
    '  - { name: net_sales, label: Net sales, cube: sales_lines, table: erp.sales_lines, sql: SUM(net_sales), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: net_sales }, agg_time_dimension: order_date }', '',
  ].join('\n'));
  mkdirSync(join(root, 'blocks'), { recursive: true });
  for (const [file, source] of Object.entries(blocks)) writeFileSync(join(root, 'blocks', file), source);
  return root;
}

/** A warehouse with the sample's sales lines: each of the first two quarters' net sales for a statement bounded to it, nothing for any other. */
function warehouse(statements: string[]): QueryExecutor {
  const answer = (rows: Array<Record<string, unknown>>) => ({ columns: Object.keys(rows[0] ?? {}), rows, rowCount: rows.length, executionTimeMs: 1 });
  return {
    executeQuery: async (sql: string) => {
      statements.push(sql);
      if (/information_schema\.columns/i.test(sql)) {
        return answer(['net_sales', 'order_date', 'sales_order_id', 'customer_id'].map((column) => ({
          table_catalog: 'erp_sample', table_schema: 'erp', table_name: 'sales_lines', column_name: column, data_type: column === 'order_date' ? 'DATE' : column === 'net_sales' ? 'DOUBLE' : 'BIGINT',
        })));
      }
      if (/information_schema\.tables/i.test(sql)) return answer([{ table_catalog: 'erp_sample', table_schema: 'erp', table_name: 'sales_lines', table_type: 'BASE TABLE' }]);
      if (/net_sales/i.test(sql) && /sales_lines/i.test(sql)) return answer([{ net_sales: FIRST_QUARTER.test(sql) ? Q1_NET_SALES : SECOND_QUARTER.test(sql) ? Q2_NET_SALES : null }]);
      return answer([]);
    },
  } as unknown as QueryExecutor;
}

async function start(reading: Harness['reading'], blocks?: Record<string, string>): Promise<Harness> {
  const root = project(blocks);
  const statements: string[] = [];
  const prompts: string[] = [];
  const harness: Harness = { base: '', root, statements, prompts, reading };
  const provider: AgentProvider = {
    name: 'ollama',
    available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      const prompt = messages.map((message) => message.content).join('\n');
      prompts.push(prompt);
      if (messages[0]!.content.startsWith(DRAFTER)) return 'SELECT SUM(net_sales) AS net_sales FROM erp.sales_lines';
      const ref = /block:[^\s"`|]*Net sales, first quarter of 2025/.exec(prompt)?.[0];
      return JSON.stringify(harness.reading(ref ?? 'block:missing', prompt));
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

async function post(harness: Harness, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${harness.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const ask = async (harness: Harness, question: string) => {
  harness.prompts.length = 0;
  harness.statements.length = 0;
  const { status, body } = await post(harness, '/api/agent-runs', { question, requestedMode: 'ask' });
  expect(status, JSON.stringify(body).slice(0, 800)).toBe(201);
  return body.run;
};

const text = (run: any): string => [run?.answer, run?.summary, run?.businessAnswer?.headline, run?.businessAnswer?.narrative].filter((value) => typeof value === 'string').join('\n');
const receipt = (run: any) => run?.diagnosticReceiptV9 ?? run?.artifacts?.find((artifact: any) => artifact?.payload?.askPipeline)?.payload?.askPipeline;
const evidence = (run: any) => JSON.stringify({ route: run?.route, trust: run?.trustState, text: text(run).slice(0, 400), refusals: receipt(run)?.refusals, tiers: receipt(run)?.tiers }, null, 2);

/** The reading the model gave in the run: the saved query, named, with no period of its own. */
const namesTheQuery = (reading: string) => (ref: string) => ({
  version: 1, kind: 'analytics', reading, measures: [{ ref }], expectedShape: 'scalar', unresolved: [], filters: [], groupBy: [], display: [],
  provenance: { [ref]: 'q:net sales in the first quarter of 2025' },
});

describe('a certified query saved from a From Metrics answer (B26)', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await start(namesTheQuery('Total net sales for the first quarter of 2025 (January through March 2025).')); }, 120_000);
  afterAll(async () => {
    await new Promise<void>((done) => harness?.server ? harness.server.close(() => done()) : done());
    rmSync(harness.root, { recursive: true, force: true });
  });

  it('runs its period on its own page: the two dates are its from and before, not two equal days', async () => {
    harness.statements.length = 0;
    const { status, body } = await post(harness, '/api/block-studio/run', { source: SAVED });
    expect(status, JSON.stringify(body).slice(0, 600)).toBe(200);
    expect(body.sql).toMatch(FIRST_QUARTER);
    expect(body.sql).not.toMatch(/order_date\s*=\s*'2025-0[14]-01'/i);
    expect(body.result.rows).toEqual([{ net_sales: Q1_NET_SALES }]);
  });

  it('runs the period a person set on its page, for a query saved with its bounds named for their comparison', async () => {
    // Saved after this fix for the last quarter of 2024, then moved to the first quarter of 2025 on the page:
    // the requested filters still name the old dates, the bounds' names keep their comparison.
    const moved = SAVED
      .replace(/order_date = "sales_lines.order_date"\n    order_date_2 = "sales_lines.order_date"/, 'order_date_gte = "sales_lines.order_date"\n    order_date_lt = "sales_lines.order_date"')
      .replace(/order_date = "dynamic"\n    order_date_2 = "dynamic"/, 'order_date_gte = "dynamic"\n    order_date_lt = "dynamic"')
      .replace('requested_filters = ["sales_lines.order_date gte 2025-01-01", "sales_lines.order_date lt 2025-04-01"]', 'requested_filters = ["sales_lines.order_date gte 2024-10-01", "sales_lines.order_date lt 2025-01-01"]')
      .replace('order_date: string = "2025-01-01"\n    order_date_2: string = "2025-04-01"', 'order_date_gte: string = "2025-01-01"\n    order_date_lt: string = "2025-04-01"');
    expect(moved).toContain('order_date_lt: string = "2025-04-01"');
    expect(moved).toContain('gte 2024-10-01');
    const { status, body } = await post(harness, '/api/block-studio/run', { source: moved });
    expect(status, JSON.stringify(body).slice(0, 600)).toBe(200);
    expect(body.sql).toMatch(FIRST_QUARTER);
    expect(body.result.rows).toEqual([{ net_sales: Q1_NET_SALES }]);
  });

  it('answers the question in a new chat, certified from the saved query, with one model call', async () => {
    const run = await ask(harness, 'What was net sales in the first quarter of 2025?');
    expect(run.route, evidence(run)).toBe('certified_answer');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('12,830,208.58');
    expect(JSON.stringify(receipt(run)?.refusals ?? [])).not.toMatch(/semantic-layer\/ configuration/);
    // The reading is the only model call; no SQL was written by AI.
    expect(harness.prompts).toHaveLength(1);
    expect(harness.prompts[0]).not.toMatch(new RegExp(`^${DRAFTER}`));
    expect(harness.statements.filter((sql) => /net_sales/i.test(sql) && /sales_lines/i.test(sql))).toEqual([expect.stringMatching(FIRST_QUARTER)]);
  });

  // Its two dates are `dynamic` inputs, so another quarter runs through them (C3 of the run on V18 p25). This test
  // once expected a refusal ("fixed to order_date from 2025-01-01 up to 2025-04-01"): that refusal was the bug. A query
  // whose dates are not inputs is still refused (ask-certified-semantic-inputs.test.ts).
  it('a reading of another quarter that names it runs it for that quarter, never with the first quarter', async () => {
    harness.reading = (ref) => ({
      ...namesTheQuery('Total net sales for the second quarter of 2025.')(ref),
      time: { ref: 'dimension:sales_lines.order_date', window: { start: '2025-04-01', end: '2025-07-01', expression: 'the second quarter of 2025' } },
    });
    const run = await ask(harness, 'What was net sales in the second quarter of 2025?');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('14,027,550.77');
    expect(text(run), evidence(run)).not.toContain('12,830,208.58');
    expect(harness.statements.filter((sql) => /net_sales/i.test(sql) && /sales_lines/i.test(sql))).toEqual([expect.stringMatching(SECOND_QUARTER)]);
  });
});

describe('a named certified query that cannot be prepared (B26)', () => {
  // Its metric is not in the semantic layer, so it cannot be composed; the SQL query certified for the same question can.
  const UNPREPARABLE = SAVED.replace('metrics = ["net_sales"]', 'metrics = ["net_sales_retired"]');
  let harness: Harness;
  beforeAll(async () => {
    harness = await start((ref, prompt) => {
      // The one re-read, told the query cannot be used, reads the question with the metric and the period.
      if (!/The previous interpretation could not be prepared/.test(prompt)) return namesTheQuery('Total net sales for the first quarter of 2025.')(ref);
      const metric = /metric:[^\s"`|]*net_sales\b/.exec(prompt)?.[0] ?? 'metric:missing';
      const day = /(?:dimension|time):[^\s"`|]*order_date\b/.exec(prompt)?.[0] ?? 'dimension:missing';
      return {
        version: 1, kind: 'analytics', reading: 'Total net sales for the first quarter of 2025.', measures: [{ ref: metric }], expectedShape: 'scalar',
        unresolved: [], filters: [], groupBy: [], display: [], provenance: { [metric]: 'q:net sales' },
        time: { ref: day, window: { start: '2025-01-01', end: '2025-04-01', expression: 'the first quarter of 2025' } },
      };
    }, { 'net_sales_first_quarter_of_2025.dql': UNPREPARABLE, 'net_sales_q1_2025_sql.dql': SQL_QUERY });
  }, 120_000);
  afterAll(async () => {
    await new Promise<void>((done) => harness?.server ? harness.server.close(() => done()) : done());
    rmSync(harness.root, { recursive: true, force: true });
  });

  it('the other certified query answers it, after the one re-read', async () => {
    const run = await ask(harness, 'What was net sales in the first quarter of 2025?');
    expect(run.route, evidence(run)).toBe('certified_answer');
    expect(run.trustState, evidence(run)).toBe('certified');
    expect(text(run), evidence(run)).toContain('12,830,208.58');
    expect(JSON.stringify(receipt(run)?.candidates ?? []), evidence(run)).toMatch(/Net sales Q1 2025 \(SQL\)/);
    // The reading and the re-read; no SQL was written by AI.
    expect(harness.prompts).toHaveLength(2);
    expect(harness.prompts.some((prompt) => prompt.startsWith(DRAFTER))).toBe(false);
  });
});
