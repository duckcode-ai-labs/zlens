import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import type { AgentProvider, AgentRunRequest } from '@zlens/agent';
import { buildManifest } from '@zlens/core';
import { createAskPipelineRouteExecutor } from './host.js';

/**
 * A certified saved query with inputs answers the questions it lists in its
 * `examples`, each with the inputs that question states. Live (10 Dec 2026):
 * "Top 5 customers by number of orders in 1997" was answered Certified; asked
 * next in a new chat, "Top 5 customers by number of orders in 1996" was
 * answered Certified with the 1997 rows. The listed-question reading names
 * only the block, so both questions had the same reading, and the second run
 * reused the first run's prepared statement, values and all.
 */

const BLOCK_NAME = 'Top customers by number of orders';
const blockSource = `block "${BLOCK_NAME}" {
  pattern = "custom"
  domain = "uncategorized"
  type = "custom"
  status = "certified"
  description = "Top customers by number of orders placed in a year or a range of years. The years and the number of rows are inputs."
  owner = "data_lead"
  examples = [
    { question = "Top 5 customers by number of orders in 1997" },
    { question = "Top 5 customers by number of orders in 1996" },
    { question = "Top 10 customers by number of orders from 1995 to 1996" }
  ]
  outputs = ["customer_key", "customer", "order_count"]
  query = """
SELECT c.customer_key AS customer_key, c.customer_name AS customer, COUNT(o.order_key) AS order_count
FROM main.orders o
JOIN main.customers c ON o.customer_key = c.customer_key
WHERE EXTRACT(YEAR FROM o.order_date) BETWEEN \${from_year} AND \${to_year}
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

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function project(source = blockSource): string {
  const projectRoot = mkdtempSync(join(tmpdir(), 'dql-certified-inputs-'));
  roots.push(projectRoot);
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'certified_inputs' }));
  mkdirSync(join(projectRoot, 'blocks'), { recursive: true });
  writeFileSync(join(projectRoot, 'blocks', 'top_customers_by_orders.dql'), source);
  return projectRoot;
}

interface Statement { sql: string; params: unknown[] }

/** The warehouse answers with rows that name the years and row count it was bound to. */
function warehouse() {
  const statements: Statement[] = [];
  const empty = { columns: [], rows: [], rowCount: 0, executionTime: 1, executionTimeMs: 1 };
  const answer = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params });
    if (/information_schema|SHOW\s/i.test(sql) || !/order_count/i.test(sql)) return empty;
    // A statement with its period written in (no inputs) answers for that period.
    const [from, to, top] = params.length === 3 ? params as [number, number, number] : ['fixed', 'fixed', 5];
    const rows = Array.from({ length: Number(top) }, (_, index) => ({ customer_key: index + 1, customer: `customer ${from}-${to} #${index + 1}`, order_count: 100 - index }));
    return { columns: ['customer_key', 'customer', 'order_count'], rows, rowCount: rows.length, executionTime: 1, executionTimeMs: 1 };
  };
  const executor = { executeQuery: (sql: string) => answer(sql), executePositional: (sql: string, params: unknown[]) => answer(sql, params) } as unknown as QueryExecutor;
  return { statements, executor };
}

interface Pipeline { tiers: Array<{ tier: string; outcome: string; detail?: string }>; candidates?: Array<{ tier: string; proof: string[] }> }
interface Run { trustState?: string; answer?: string; artifacts: Array<{ payload: { askPipeline?: Pipeline } }> }

/** One host for the whole session, as the app keeps one: its preparation cache lives across chats. */
function asker(projectRoot: string, reading?: (question: string) => string) {
  const manifest = buildManifest({ projectRoot });
  const { statements, executor } = warehouse();
  const provider: AgentProvider & { calls: number } = {
    name: 'ollama', calls: 0, available: async () => true,
    generate: async () => {
      provider.calls += 1;
      return reading ? reading('') : JSON.stringify({ version: 1, kind: 'analytics', reading: 'unreadable', measures: [], groupBy: [], display: [], filters: [], unresolved: [{ clause: 'everything', kind: 'not_modeled', material: true, options: [] }], provenance: {}, expectedShape: 'grouped' });
    },
  };
  const snapshotId = 'snapshot:fixed';
  const run = createAskPipelineRouteExecutor({
    projectRoot,
    executor,
    resolveConnection: async () => ({ driver: 'duckdb', path: ':memory:' } as ConnectionConfig),
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId, manifest }),
    selectProvider: async () => provider,
    priorIntent: () => undefined,
    compileSemantic: async () => { throw new Error('no semantic layer is loaded'); },
    autoExploration: false,
  });
  return {
    provider,
    statements,
    ask: async (question: string) => {
      const before = statements.length;
      const result = await run({ runId: `run:${Math.random().toString(36).slice(2)}`, request: { question, requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => undefined }) as unknown as Run;
      const ran = statements.slice(before).filter((statement) => statement.params.length === 3);
      return { trust: result.trustState, answer: result.answer ?? '', pipeline: result.artifacts[0]?.payload.askPipeline, ran };
    },
  };
}

describe('a certified saved query answers each listed question with the inputs that question states', () => {
  it('"in 1996" asked after "in 1997" runs 1996, not the 1997 rows of the earlier chat', async () => {
    const { ask } = asker(project());
    const first = await ask('Top 5 customers by number of orders in 1997');
    expect(first.trust).toBe('certified');
    expect(first.ran.at(-1)?.params).toEqual([1997, 1997, 5]);

    const second = await ask('Top 5 customers by number of orders in 1996');
    expect(second.trust).toBe('certified');
    expect(second.ran.at(-1)?.params).toEqual([1996, 1996, 5]);
    expect(second.answer).toContain('customer 1996-1996');
    expect(second.answer).not.toContain('customer 1997-1997');

    const third = await ask('Top 10 customers by number of orders from 1995 to 1996');
    expect(third.trust).toBe('certified');
    expect(third.ran.at(-1)?.params).toEqual([1995, 1996, 10]);

    // The answer says the values it ran with, beside the reading.
    expect(second.answer).toContain('The saved query ran with from_year = 1996, to_year = 1996 and top_n = 5 (from the question).');
  }, 60_000);

  it('a range with no "top N" keeps the declared row count: top_n is never filled with a year', async () => {
    const question = 'Customers by number of orders from 1995 to 1996';
    const { ask } = asker(project(blockSource.replace('{ question = "Top 10 customers by number of orders from 1995 to 1996" }', `{ question = "${question}" }`)));
    const ranged = await ask(question);
    expect(ranged.trust).toBe('certified');
    expect(ranged.ran.at(-1)?.params).toEqual([1995, 1996, 5]);
  }, 60_000);

  it('a saved query fixed to 1997 answers its own "in 1997" Certified and is not used for "in 1996"', async () => {
    const fixed = `block "Top customers by number of orders in 1997" {
  domain = "uncategorized"
  type = "custom"
  status = "certified"
  description = "Top five customers by number of orders placed in 1997."
  owner = "data_lead"
  examples = [
    { question = "Top 5 customers by number of orders in 1997" },
    { question = "Top 5 customers by number of orders in 1996" }
  ]
  outputs = ["customer_key", "customer", "order_count"]
  query = """
SELECT c.customer_key AS customer_key, c.customer_name AS customer, COUNT(o.order_key) AS order_count
FROM main.orders o
JOIN main.customers c ON o.customer_key = c.customer_key
WHERE o.order_date >= '1997-01-01' AND o.order_date < '1998-01-01'
GROUP BY c.customer_key, c.customer_name
ORDER BY order_count DESC NULLS LAST, c.customer_key
LIMIT 5
  """
}
`;
    const { ask } = asker(project(fixed));
    const own = await ask('Top 5 customers by number of orders in 1997');
    expect(own.trust).toBe('certified');
    const other = await ask('Top 5 customers by number of orders in 1996');
    expect(other.trust).not.toBe('certified');
    const certifiedTier = other.pipeline?.tiers.find((tier) => tier.tier === 'certified');
    expect(certifiedTier?.outcome).toBe('refused');
    expect(certifiedTier?.detail).toContain('the question asks for 1996');
  }, 60_000);
});
