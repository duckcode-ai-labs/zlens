import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import type { AgentMessage, AgentProvider, AgentRunRequest, AnalyticalIntentV1, VocabularyIndex } from '@zlens/agent';
import { createAskPipelineHost, createAskPipelineRouteExecutor, type AskPipelineHostDeps } from './host.js';

/**
 * B38: plain Ask, on a public ERP sample. "How many online orders were there per day?" was read as orders per day with
 * the flag "online order flag is true", a flag on the order header table, and answered from the order lines alone
 * under "I read this as: Online orders per day.": a number for every order. The stated-values check leaves a
 * true/false value out on purpose, and the execution proofs drop the reading's filters, so nothing checked the flag.
 *
 * A plain Ask statement that does not test a true/false filter's column is now sent back once with what to change, and
 * refused, naming the filter, if the redraft still leaves it out. A statement that applies it, a reading without one,
 * and a text filter run as before, with no extra AI call. The host, its checks and the pipeline are the app's own; the
 * reading and the drafter are stand-ins that answer as the AI did.
 */

const connection = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
const DRAFTER = 'You write exactly ONE read-only SQL statement';
const LINES = { order_date: { name: 'order_date', type: 'date' }, sales_order_id: { name: 'sales_order_id', type: 'integer' }, channel: { name: 'channel', type: 'varchar' } };
const HEADER = { sales_order_id: { name: 'sales_order_id', type: 'integer' }, online_order_flag: { name: 'online_order_flag', type: 'boolean' } };
const erpSource = (name: string, columns: object) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'erp', columns } });
const manifest = { sources: { sales_lines: erpSource('sales_lines', LINES), sales_order_header: erpSource('sales_order_header', HEADER) } };
const COLUMNS: Record<string, object> = { sales_lines: LINES, sales_order_header: HEADER };
const DAYS = ['2025-06-26', '2025-06-27', '2025-06-28'];
/** Online orders on each day: 31, 46, 28. Every order: 60 more a day. */
const ONLINE = [31, 46, 28];

/** The warehouse: orders by day, online only when the statement applies a filter for it. */
const rowsOf = (sql: string): Array<Record<string, unknown>> => {
  if (!/\bFROM erp\.sales_lines\b/i.test(sql)) return [];
  const online = /\bJOIN erp\.sales_order_header\b[\s\S]*\bonline_order_flag\b/i.test(sql) || /\bchannel\b\s*=\s*'Online'/i.test(sql);
  return DAYS.map((day, index) => ({ order_date: day, orders: ONLINE[index]! + (online ? 0 : 60) }));
};

/** How the stand-in drafter treats the flag: applies it at once, only when sent back for it, or never; or a text filter. */
type Drafter = 'applies' | 'sentBack' | 'never' | 'channel';
const statementFor = (prompt: string, how: Drafter): string => {
  const sentBack = /WAREHOUSE ERROR: [^\n]*online_order_flag/i.test(prompt);
  const flag = how === 'applies' || (how === 'sentBack' && sentBack);
  const join = flag ? ' JOIN erp.sales_order_header h ON h.sales_order_id = l.sales_order_id WHERE h.online_order_flag' : how === 'channel' ? " WHERE l.channel = 'Online'" : '';
  return `SELECT l.order_date, COUNT(DISTINCT l.sales_order_id) AS orders FROM erp.sales_lines l${join} GROUP BY 1 ORDER BY 1`;
};

/** The reading run 1's question got: orders per day, the flag (or the channel) a restriction of the measure. */
const field = (vocabulary: VocabularyIndex, name: string, table: string) => {
  const found = vocabulary.entries.find((entry) => entry.kind === 'column' && entry.name === name && new RegExp(`\\.${table}$`, 'i').test(entry.physical?.relation ?? ''));
  if (!found) throw new Error(`no ${name} on ${table}`);
  return found.ref;
};
const readingOf = (vocabulary: VocabularyIndex, filter: 'flag' | 'channel' | 'none'): AnalyticalIntentV1 => ({
  version: 1, kind: 'analytics', reading: filter === 'channel' ? 'Orders in the Online channel per day.' : filter === 'flag' ? 'Online orders per day.' : 'Orders per day.',
  measures: [{
    ref: field(vocabulary, 'sales_order_id', 'sales_lines'), aggregation: 'count_distinct', alias: 'Orders',
    ...(filter === 'none' ? {} : {
      scope: [filter === 'channel'
        ? { ref: field(vocabulary, 'channel', 'sales_lines'), op: 'eq', values: ['Online'], source: 'question' }
        : { ref: field(vocabulary, 'online_order_flag', 'sales_order_header'), op: 'eq', values: ['true'], source: 'question' }],
    }),
  }],
  groupBy: [{ ref: field(vocabulary, 'order_date', 'sales_lines'), role: 'time', grain: 'day' }],
  display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
} as AnalyticalIntentV1);

async function ask(question: string, how: Drafter, filter: 'flag' | 'channel' | 'none' = how === 'channel' ? 'channel' : 'flag') {
  const drafts: string[] = [];
  let readings = 0;
  const statements: string[] = [];
  let vocabulary: VocabularyIndex | undefined;
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      if (messages[0]!.content.startsWith(DRAFTER)) { drafts.push(messages[1]!.content); return statementFor(messages[1]!.content, how); }
      readings += 1;
      return JSON.stringify(readingOf(vocabulary!, filter));
    },
  };
  const deps: AskPipelineHostDeps = {
    projectRoot: '/tmp/ask-flag-filter',
    executor: { executeQuery: vi.fn(async (sql: string) => {
      statements.push(sql);
      const rows = sql.includes('information_schema.columns')
        ? Object.entries(COLUMNS).flatMap(([table, columns]) => Object.values(columns).map((column: { name: string; type: string }) => ({ table_schema: 'erp', table_name: table, column_name: column.name, data_type: column.type.toUpperCase() })))
        : rowsOf(sql);
      return { columns: Object.keys(rows[0] ?? {}), rowCount: rows.length, executionTimeMs: 1, rows };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:ask-flag-filter', manifest: manifest as never }),
    selectProvider: async () => provider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
  };
  const request = { question, requestedMode: 'ask' } as AgentRunRequest;
  const context = { runId: `run:${question}`, request, route: 'generated_answer' as const, maxRepairAttempts: 0, attempt: 0, emit: () => undefined };
  const scoped = await createAskPipelineHost(deps).openScope(context);
  if (!('scope' in scoped)) throw new Error('the scope should open');
  vocabulary = scoped.scope.vocabulary();
  const result = await createAskPipelineRouteExecutor(deps)(context);
  const reads = statements.filter((sql) => /\bFROM erp\.sales_lines l\b/.test(sql)).map((sql) => sql.replace(/\s+/g, ' '));
  return { result, reads, drafts, readings };
}

// Every provider and executor here answers at once: let the worker read Vitest's own messages between tests.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const QUESTION = 'How many online orders were there per day?';
const FLAGGED = /\bJOIN erp\.sales_order_header h ON h\.sales_order_id = l\.sales_order_id WHERE h\.online_order_flag\b/;

/** The AI calls a run made, from its receipt: one reading, then each draft. */
const calls = (result: unknown) => ((result as { askPipelineReceipt?: { dispatches: Array<{ label?: string }> } }).askPipelineReceipt?.dispatches ?? []).map((dispatch) => dispatch.label);
const SOURCE = 'Source: SQL written by AI from the sales_lines and sales_order_header tables, because no certified saved query or metric answers this; review it before relying on the numbers.';
const ONLINE_ANSWER = ['3 rows, starting with 2025-06-26 · 31; 2025-06-27 · 46; 2025-06-28 · 28.', 'I read this as: Online orders per day.', SOURCE].join('\n\n');
const REFUSED = "No query was run because the SQL the AI wrote did not apply the question's filter (online order flag is true): without it the answer would count every row.";

describe('B38: plain Ask applies a true/false filter, or says it could not', () => {
  it('a statement that leaves the flag out is sent back once, and the redraft that applies it answers (one more AI call)', async () => {
    const { result, reads, drafts } = await ask(QUESTION, 'sentBack');
    // Main ran the first statement, over the order lines alone, and answered 91, 106 and 88: every order.
    expect(calls(result)).toEqual(['read', 'draft', 'redraft']);
    expect(drafts[1]).toContain("WAREHOUSE ERROR: the statement does not apply the reading's filter online_order_flag is true (online_order_flag is on erp.sales_order_header): it never filters on that column.");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(FLAGGED);
    expect(result.status).toBe('completed');
    expect(result.answer).toBe(ONLINE_ANSWER);
  });

  it('a statement that never applies the flag is not run, and the answer names the filter', async () => {
    const { result, reads } = await ask(QUESTION, 'never');
    // Main ran it and answered 91, 106 and 88 under "I read this as: Online orders per day.", with two AI calls.
    expect(calls(result)).toEqual(['read', 'draft', 'redraft']);
    expect(reads).toEqual([]);
    expect(result.status).toBe('blocked');
    expect(result.answer).toBe(REFUSED);
  });

  it('pin: a statement that applies the flag at once answers as on main, with no extra AI call', async () => {
    const { result, reads } = await ask(QUESTION, 'applies');
    expect(calls(result)).toEqual(['read', 'draft']);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(FLAGGED);
    expect(result.answer).toBe(ONLINE_ANSWER);
  });

  it('pin: a text filter stays with the stated-values check, as on main, with no extra AI call', async () => {
    const { result, reads } = await ask('How many orders were there per day in the Online channel?', 'channel');
    expect(calls(result)).toEqual(['read', 'draft']);
    expect(reads).toEqual(["SELECT l.order_date, COUNT(DISTINCT l.sales_order_id) AS orders FROM erp.sales_lines l WHERE l.channel = 'Online' GROUP BY 1 ORDER BY 1 LIMIT 501"]);
    expect(result.answer).toBe([
      '3 rows, starting with 2025-06-26 · 31; 2025-06-27 · 46; 2025-06-28 · 28.',
      'I read this as: Orders in the Online channel per day.',
      'Source: SQL written by AI from the sales_lines table, because no certified saved query or metric answers this; review it before relying on the numbers.',
    ].join('\n\n'));
  });

  it('pin: a reading with no true/false filter is drafted and run as on main, with no extra AI call', async () => {
    const { result, reads } = await ask('How many orders were there per day?', 'never', 'none');
    expect(calls(result)).toEqual(['read', 'draft']);
    expect(reads).toHaveLength(1);
    expect(result.answer).toBe([
      '3 rows, starting with 2025-06-26 · 91; 2025-06-27 · 106; 2025-06-28 · 88.',
      'I read this as: Orders per day.',
      'Source: SQL written by AI from the sales_lines table, because no certified saved query or metric answers this; review it before relying on the numbers.',
    ].join('\n\n'));
  });
});
