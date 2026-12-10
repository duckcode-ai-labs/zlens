import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import type { AgentMessage, AgentProvider, AgentRunRequest } from '@zlens/agent';
import { buildManifest } from '@zlens/core';
import { createAskPipelineRouteExecutor } from './host.js';

/**
 * A certified saved query whose period and row count are its inputs, in a
 * warehouse-first project with four tables and AI-written SQL on, as it runs
 * live. The saved query lists no `examples`. The model reads these questions
 * in two ways, both seen live (10 Dec 2026):
 *  - it names the saved query, with the period as a window on the order date
 *    column and the row count as a limit, and says so in its reading;
 *  - it reads the question over the table columns: a count of order keys by
 *    customer key, with the customer's name, ranked, with a limit and a
 *    window on the order date column.
 * Either reading names a table column, which sent the run straight to
 * AI-written SQL: the certified saved query was never tried.
 */

const BLOCK_NAME = 'Top customers by number of orders';
const REF = `block:uncategorized.${BLOCK_NAME}`;
const blockSource = `block "${BLOCK_NAME}" {
  pattern = "custom"
  source_question = "Which 5 customers placed the most orders in 1997?"
  domain = "uncategorized"
  type = "custom"
  status = "certified"
  description = "Top customers by number of orders placed in a year or a range of years. The years and the number of rows are inputs."
  owner = "data_lead"
  query = """
SELECT c.CUST_KEY AS CUSTOMER_KEY, c.CUST_NAME AS CUSTOMER, COUNT(o.ORDER_KEY) AS ORDER_COUNT
FROM DEMO_DB.SALES.ORDERS o
JOIN DEMO_DB.SALES.CUSTOMER c ON o.ORDER_CUSTKEY = c.CUST_KEY
WHERE YEAR(o.ORDER_DATE) BETWEEN \${from_year} AND \${to_year}
GROUP BY c.CUST_KEY, c.CUST_NAME
ORDER BY ORDER_COUNT DESC NULLS LAST, c.CUST_KEY
LIMIT \${top_n}
  """
  params {
    from_year = 1997
    to_year = 1997
    top_n = 5
  }
  parameterPolicy {
    from_year = "dynamic"
    to_year = "dynamic"
    top_n = "dynamic"
  }
}
`;

const TABLES: Record<string, Array<[string, string]>> = {
  ORDERS: [['ORDER_KEY', 'INTEGER'], ['ORDER_CUSTKEY', 'INTEGER'], ['ORDER_DATE', 'DATE'], ['ORDER_TOTAL', 'DOUBLE']],
  CUSTOMER: [['CUST_KEY', 'INTEGER'], ['CUST_NAME', 'VARCHAR'], ['CUST_NATIONKEY', 'INTEGER']],
  NATION: [['NATION_KEY', 'INTEGER'], ['NATION_NAME', 'VARCHAR'], ['NATION_REGIONKEY', 'INTEGER']],
  REGION: [['REGION_KEY', 'INTEGER'], ['REGION_NAME', 'VARCHAR']],
};
const column = (table: string, name: string) => `column:SALES.${table}.${name}`;

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function project() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'dql-certified-live-'));
  roots.push(projectRoot);
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'certified_live', modeling: { mode: 'warehouse-first' } }));
  mkdirSync(join(projectRoot, 'blocks'), { recursive: true });
  writeFileSync(join(projectRoot, 'blocks', 'top_customers_by_orders.dql'), blockSource);
  mkdirSync(join(projectRoot, '.dql'), { recursive: true });
  const relations = Object.entries(TABLES).map(([name, columns]) => ({
    id: `warehouse.SALES.${name}`, database: 'DEMO_DB', schema: 'SALES', name, relation: `DEMO_DB.SALES.${name}`, kind: 'table',
    columns: columns.map(([columnName, type]) => ({ name: columnName, type })),
  }));
  writeFileSync(join(projectRoot, '.dql', 'warehouse-catalog.json'), JSON.stringify({ version: 1, driver: 'snowflake', connectionId: 'default', scopes: [{ catalogOrDatabase: 'DEMO_DB', schemas: ['SALES'] }], relations, capturedAt: '2026-12-01T00:00:00.000Z', fingerprint: 'sha256:test' }));
  const manifest = {
    ...buildManifest({ projectRoot }),
    dbtProvenance: {
      manifestPath: '', manifestFingerprint: 'none', metricFlow: {},
      warehouseCatalogPath: '.dql/warehouse-catalog.json', warehouseCatalogFingerprint: 'sha256:test',
      nodes: Object.fromEntries(relations.map((relation) => [relation.id, { uniqueId: relation.id, resourceType: 'warehouse', name: relation.name, relation: relation.relation, identityFingerprint: relation.id, available: { description: false, columns: true, tests: false, catalogTypes: true, dqlMeta: false } }])),
    },
  };
  return { projectRoot, manifest };
}

interface Reading { reading: string; limit?: number; start: string; end: string; expression: string; named: boolean }

/** The two shapes the model wrote live, with the prose that restates the values. */
function intentFor(read: Reading): Record<string, unknown> {
  const time = { ref: column('ORDERS', 'ORDER_DATE'), window: { start: read.start, end: read.end, expression: read.expression } };
  const shared = { version: 1, kind: 'analytics', reading: read.reading, filters: [], unresolved: [], expectedShape: 'ranking', time, ...(read.limit !== undefined ? { limit: read.limit } : {}) };
  if (read.named) {
    return { ...shared, measures: [{ ref: REF }], groupBy: [], display: [], ordering: { ref: REF, direction: 'desc' }, provenance: { [REF]: 'q:customers by number of orders' } };
  }
  const orders = column('ORDERS', 'ORDER_KEY');
  return {
    ...shared,
    measures: [{ ref: orders, aggregation: 'count' }],
    groupBy: [{ ref: column('CUSTOMER', 'CUST_KEY'), role: 'key' }],
    display: [column('CUSTOMER', 'CUST_NAME')],
    ordering: { ref: orders, direction: 'desc' },
    provenance: { [orders]: 'q:number of orders', [column('CUSTOMER', 'CUST_KEY')]: 'q:customers', [column('CUSTOMER', 'CUST_NAME')]: 'q:customers' },
  };
}

const READINGS: Record<string, Reading> = {
  'Which 5 customers placed the most orders in 1997?': { named: false, reading: 'Top 5 customers by number of orders placed in 1997.', limit: 5, start: '1997-01-01', end: '1998-01-01', expression: 'in 1997' },
  'Which 5 customers placed the most orders in 1996?': { named: false, reading: 'Top 5 customers by number of orders placed in 1996.', limit: 5, start: '1996-01-01', end: '1997-01-01', expression: 'in 1996' },
  'Which 5 customers placed the most orders in 1995?': { named: false, reading: 'Top 5 customers by number of orders placed in 1995.', limit: 5, start: '1995-01-01', end: '1996-01-01', expression: 'in 1995' },
  'Top 10 customers by number of orders from 1995 to 1996': { named: false, reading: 'Top 10 customers by number of orders placed from 1995 to 1996.', limit: 10, start: '1995-01-01', end: '1997-01-01', expression: 'from 1995 to 1996' },
  'Top 3 customers by number of orders in 1993': { named: true, reading: 'Top 3 customers by number of orders placed in 1993, using the certified top-customers-by-orders block with the year range 1993 to 1993 and 3 rows.', limit: 3, start: '1993-01-01', end: '1994-01-01', expression: 'in 1993' },
  'Show me the 5 customers with the most orders in 1994': { named: false, reading: 'The 5 customers with the most orders in 1994.', limit: 5, start: '1994-01-01', end: '1995-01-01', expression: 'in 1994' },
  'Which 10 customers placed the most orders in 1996?': { named: false, reading: 'The customers who placed the most orders in 1996.', start: '1996-01-01', end: '1997-01-01', expression: 'in 1996' },
  'Which 5 customers placed the most orders in the first quarter of 1996?': { named: false, reading: 'Top 5 customers by number of orders placed in the first quarter of 1996.', limit: 5, start: '1996-01-01', end: '1996-04-01', expression: 'first quarter of 1996' },
  'Which 5 customers placed the most orders in Q2 1995?': { named: true, reading: 'Top 5 customers by number of orders in the second quarter of 1995, using the certified block.', limit: 5, start: '1995-04-01', end: '1995-07-01', expression: 'Q2 1995' },
};

const DRAFT = 'SELECT c.CUST_KEY, c.CUST_NAME, COUNT(o.ORDER_KEY) AS ORDER_COUNT FROM DEMO_DB.SALES.ORDERS o JOIN DEMO_DB.SALES.CUSTOMER c ON o.ORDER_CUSTKEY = c.CUST_KEY GROUP BY c.CUST_KEY, c.CUST_NAME ORDER BY ORDER_COUNT DESC LIMIT 5';

interface Statement { sql: string; params: unknown[] }
interface Pipeline { tiers: Array<{ tier: string; outcome: string; round?: number; detail?: string }>; refusals?: Array<{ tier: string; code: string; message: string }> }
interface Run { trustState?: string; answer?: string; artifacts: Array<{ payload: { askPipeline?: Pipeline } }> }

function asker() {
  const { projectRoot, manifest } = project();
  const statements: Statement[] = [];
  const answer = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params });
    if (!/ORDER_COUNT/i.test(sql)) return { columns: [], rows: [], rowCount: 0, executionTime: 1, executionTimeMs: 1 };
    const top = params.length === 3 ? Number(params[2]) : 5;
    const rows = Array.from({ length: top }, (_, index) => ({ CUSTOMER_KEY: index + 1, CUSTOMER: `customer ${params[0] ?? 'drafted'}-${params[1] ?? 'drafted'} #${index + 1}`, ORDER_COUNT: 100 - index }));
    return { columns: ['CUSTOMER_KEY', 'CUSTOMER', 'ORDER_COUNT'], rows, rowCount: rows.length, executionTime: 1, executionTimeMs: 1 };
  };
  const executor = { executeQuery: (sql: string) => answer(sql), executePositional: (sql: string, params: unknown[]) => answer(sql, params) } as unknown as QueryExecutor;
  const prompts: string[] = [];
  let drafts = 0;
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      const system = messages[0]?.content ?? '';
      if (system.startsWith('You write exactly ONE read-only SQL statement')) { drafts += 1; return DRAFT; }
      if (system.startsWith('You check one query result')) return '{"answers": true}';
      const question = messages.find((message) => message.role === 'user' && message.content.startsWith('QUESTION: '))?.content.slice('QUESTION: '.length).trim() ?? '';
      const read = READINGS[question];
      if (!read || !system.startsWith('You are the interpreter')) return 'NO_SQL';
      prompts.push(system);
      return JSON.stringify(intentFor(read));
    },
  };
  const run = createAskPipelineRouteExecutor({
    projectRoot,
    executor,
    resolveConnection: async () => ({ driver: 'snowflake' } as ConnectionConfig),
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:fixed', manifest: manifest as never }),
    selectProvider: async () => provider,
    priorIntent: () => undefined,
    compileSemantic: async () => { throw new Error('no semantic layer is loaded'); },
  });
  return {
    prompts,
    drafts: () => drafts,
    ask: async (question: string) => {
      const before = statements.length;
      const result = await run({ runId: `run:${Math.random().toString(36).slice(2)}`, request: { question, requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => undefined }) as unknown as Run;
      const ran = statements.slice(before).filter((statement) => statement.params.length === 3);
      const pipeline = result.artifacts[0]?.payload.askPipeline;
      return { trust: result.trustState, answer: result.answer ?? '', pipeline, ran, certified: pipeline?.tiers.filter((tier) => tier.tier === 'certified') ?? [] };
    },
  };
}

describe('live readings of questions a certified saved query with period inputs answers', () => {
  it.each([
    ['Which 5 customers placed the most orders in 1997?', [1997, 1997, 5]],
    ['Which 5 customers placed the most orders in 1996?', [1996, 1996, 5]],
    ['Which 5 customers placed the most orders in 1995?', [1995, 1995, 5]],
    ['Top 10 customers by number of orders from 1995 to 1996', [1995, 1996, 10]],
    ['Top 3 customers by number of orders in 1993', [1993, 1993, 3]],
    ['Show me the 5 customers with the most orders in 1994', [1994, 1994, 5]],
    ['Which 10 customers placed the most orders in 1996?', [1996, 1996, 10]],
  ])('"%s" is Certified with %j', async (question, bound) => {
    const { ask, prompts } = asker();
    const answered = await ask(question);
    expect(answered.trust).toBe('certified');
    expect(answered.ran.at(-1)?.params).toEqual(bound);
    expect(answered.answer).toContain(`The saved query ran with from_year = ${bound[0]}, to_year = ${bound[1]} and top_n = ${bound[2]} (from the question).`);
    // The saved query's card, with its inputs, is in the reading's prompt.
    expect(prompts[0]).toContain('period set by inputs: year of ORDER_DATE from from_year to to_year; rows set by input top_n');
  }, 60_000);

  it.each([
    ['Which 5 customers placed the most orders in the first quarter of 1996?', 'from_year and to_year hold whole years, and 1996-01-01 up to 1996-04-01 is not whole years'],
    ['Which 5 customers placed the most orders in Q2 1995?', 'from_year and to_year hold whole years, and 1995-04-01 up to 1995-07-01 is not whole years'],
  ])('"%s" is not Certified, and the run says which saved query was not used and why', async (question, why) => {
    const { ask, drafts } = asker();
    const answered = await ask(question);
    expect(answered.trust).not.toBe('certified');
    expect(answered.ran).toEqual([]);
    expect(drafts()).toBeGreaterThan(0);
    expect(answered.certified).toEqual([expect.objectContaining({ outcome: 'refused', detail: expect.stringContaining(why) })]);
    expect(answered.certified[0]!.detail).toContain(BLOCK_NAME);
    expect(answered.pipeline?.refusals).toContainEqual(expect.objectContaining({ tier: 'certified', code: 'block_not_applicable', message: expect.stringContaining(why) }));
  }, 60_000);
});
