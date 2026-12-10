import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import type { AgentMessage, AgentProvider, AgentRunRequest } from '@zlens/agent';
import { buildManifest } from '@zlens/core';
import { createAskPipelineRouteExecutor } from './host.js';

/**
 * A certified saved query whose period is set by its inputs answers another
 * year, a range of years and another top N in Ask, Certified, for wordings
 * it does not list: its period inputs are read from its SQL, the reading's
 * period is set on them exactly, and the answer says the values it ran with.
 * The block lists only its own 1997 question; every other wording goes
 * through the reading (a recorded reading here, no live model).
 */

const BLOCK_NAME = 'Top customers by number of orders';
const REF = `block:uncategorized.${BLOCK_NAME}`;
const blockSource = `block "${BLOCK_NAME}" {
  pattern = "custom"
  domain = "uncategorized"
  type = "custom"
  status = "certified"
  description = "Top customers by number of orders placed in a year or a range of years."
  owner = "data_lead"
  examples = [
    { question = "Top 5 customers by number of orders in 1997" }
  ]
  outputs = ["customer_key", "customer", "order_count"]
  query = """
SELECT c.customer_key AS customer_key, c.customer_name AS customer, COUNT(o.order_key) AS order_count
FROM main.orders o
JOIN main.customers c ON o.customer_key = c.customer_key
WHERE YEAR(o.order_date) BETWEEN \${from_year} AND \${to_year}
GROUP BY c.customer_key, c.customer_name
ORDER BY order_count DESC NULLS LAST, c.customer_key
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

/** The recorded reading for each unlisted wording: the block, the period as a window, the row count as a limit. */
const READINGS: Record<string, { reading: string; limit?: number; start: string; end: string; expression: string }> = {
  'Top 5 customers by number of orders in 1996': { reading: 'Top 5 customers by number of orders in 1996', limit: 5, start: '1996-01-01', end: '1997-01-01', expression: 'in 1996' },
  'Top 10 customers by number of orders from 1995 to 1996': { reading: 'Top 10 customers by number of orders from 1995 to 1996', limit: 10, start: '1995-01-01', end: '1997-01-01', expression: 'from 1995 to 1996' },
  'Which 5 customers placed the most orders in 1994?': { reading: 'The 5 customers who placed the most orders in 1994', limit: 5, start: '1994-01-01', end: '1995-01-01', expression: 'in 1994' },
  // A reading that drops the count the question states: the question's 10 still runs.
  'Which 10 customers placed the most orders in 1996?': { reading: 'The customers who placed the most orders in 1996', start: '1996-01-01', end: '1997-01-01', expression: 'in 1996' },
  'Which 5 customers placed the most orders in the first quarter of 1996?': { reading: 'The 5 customers who placed the most orders in Q1 1996', limit: 5, start: '1996-01-01', end: '1996-04-01', expression: 'first quarter of 1996' },
};

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function project(): string {
  const projectRoot = mkdtempSync(join(tmpdir(), 'dql-certified-period-'));
  roots.push(projectRoot);
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'certified_period' }));
  mkdirSync(join(projectRoot, 'blocks'), { recursive: true });
  writeFileSync(join(projectRoot, 'blocks', 'top_customers_by_orders.dql'), blockSource);
  return projectRoot;
}

interface Statement { sql: string; params: unknown[] }
interface Pipeline { tiers: Array<{ tier: string; outcome: string; detail?: string }> }
interface Run { trustState?: string; answer?: string; artifacts: Array<{ payload: { askPipeline?: Pipeline } }> }

function asker(projectRoot: string) {
  const manifest = buildManifest({ projectRoot });
  const statements: Statement[] = [];
  const empty = { columns: [], rows: [], rowCount: 0, executionTime: 1, executionTimeMs: 1 };
  const answer = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params });
    if (/information_schema|SHOW\s/i.test(sql) || !/order_count/i.test(sql)) return empty;
    const [from, to, top] = params as [number, number, number];
    const rows = Array.from({ length: Number(top) }, (_, index) => ({ customer_key: index + 1, customer: `customer ${from}-${to} #${index + 1}`, order_count: 100 - index }));
    return { columns: ['customer_key', 'customer', 'order_count'], rows, rowCount: rows.length, executionTime: 1, executionTimeMs: 1 };
  };
  const executor = { executeQuery: (sql: string) => answer(sql), executePositional: (sql: string, params: unknown[]) => answer(sql, params) } as unknown as QueryExecutor;
  const prompts: string[] = [];
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      const question = messages.find((message) => message.role === 'user' && message.content.startsWith('QUESTION: '))?.content.slice('QUESTION: '.length).trim() ?? '';
      const read = READINGS[question];
      if (!read) return 'NO_SQL';
      prompts.push(messages[0]?.content ?? '');
      return JSON.stringify({
        version: 1, kind: 'analytics', reading: read.reading, measures: [{ ref: REF }], groupBy: [], display: [], filters: [], unresolved: [],
        provenance: { [REF]: 'q:customers by number of orders' }, expectedShape: 'ranking', ...(read.limit !== undefined ? { limit: read.limit } : {}),
        time: { window: { start: read.start, end: read.end, expression: read.expression } },
      });
    },
  };
  const run = createAskPipelineRouteExecutor({
    projectRoot,
    executor,
    resolveConnection: async () => ({ driver: 'duckdb', path: ':memory:' } as ConnectionConfig),
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:fixed', manifest }),
    selectProvider: async () => provider,
    priorIntent: () => undefined,
    compileSemantic: async () => { throw new Error('no semantic layer is loaded'); },
    autoExploration: false,
  });
  return {
    prompts,
    ask: async (question: string) => {
      const before = statements.length;
      const result = await run({ runId: `run:${Math.random().toString(36).slice(2)}`, request: { question, requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => undefined }) as unknown as Run;
      const ran = statements.slice(before).filter((statement) => statement.params.length === 3);
      return { trust: result.trustState, answer: result.answer ?? '', pipeline: result.artifacts[0]?.payload.askPipeline, ran };
    },
  };
}

describe('a certified saved query answers another year, range and top N through its inputs', () => {
  it('one session: the listed 1997 question, then 1996, top 10 from 1995 to 1996, an unlisted rewording for 1994 and "Which 10 …" read with no limit, each Certified with its own values', async () => {
    const { ask, prompts } = asker(project());

    const own = await ask('Top 5 customers by number of orders in 1997');
    expect(own.trust).toBe('certified');
    expect(own.ran.at(-1)?.params).toEqual([1997, 1997, 5]);

    const year = await ask('Top 5 customers by number of orders in 1996');
    expect(year.trust).toBe('certified');
    expect(year.ran.at(-1)?.params).toEqual([1996, 1996, 5]);
    expect(year.ran.at(-1)?.sql).toMatch(/BETWEEN \$1 AND \$2/);
    expect(year.answer).toContain('customer 1996-1996 #1');
    expect(year.answer).toContain('The saved query ran with from_year = 1996, to_year = 1996 and top_n = 5 (from the question).');

    const range = await ask('Top 10 customers by number of orders from 1995 to 1996');
    expect(range.trust).toBe('certified');
    expect(range.ran.at(-1)?.params).toEqual([1995, 1996, 10]);
    expect(range.answer).toContain('The saved query ran with from_year = 1995, to_year = 1996 and top_n = 10 (from the question).');

    const reworded = await ask('Which 5 customers placed the most orders in 1994?');
    expect(reworded.trust).toBe('certified');
    expect(reworded.ran.at(-1)?.params).toEqual([1994, 1994, 5]);
    expect(reworded.answer).toContain('The saved query ran with from_year = 1994, to_year = 1994 and top_n = 5 (from the question).');

    const counted = await ask('Which 10 customers placed the most orders in 1996?');
    expect(counted.trust).toBe('certified');
    expect(counted.ran.at(-1)?.params).toEqual([1996, 1996, 10]);
    expect(counted.answer).toContain('The saved query ran with from_year = 1996, to_year = 1996 and top_n = 10 (from the question).');

    // The reading was told the block's period is set by its inputs; the listed question needed no reading.
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain('period set by inputs: year of order_date from from_year to to_year; rows set by input top_n');
  }, 60_000);

  it('a quarter cannot be set on year inputs: the answer is not Certified and says why', async () => {
    const { ask } = asker(project());
    const quarter = await ask('Which 5 customers placed the most orders in the first quarter of 1996?');
    expect(quarter.trust).not.toBe('certified');
    expect(quarter.ran).toEqual([]);
    const certifiedTier = quarter.pipeline?.tiers.find((tier) => tier.tier === 'certified');
    expect(certifiedTier?.outcome).toBe('refused');
    expect(certifiedTier?.detail).toContain('from_year and to_year hold whole years, and 1996-01-01 up to 1996-04-01 is not whole years');
  }, 60_000);
});
