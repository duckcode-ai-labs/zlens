import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import { resolveSemanticLayer } from '@zlens/core';
import type { AgentMessage, AgentProvider, AgentRunRequest, AnalyticalIntentV1, VocabularyIndex } from '@zlens/agent';
import { createAskPipelineHost, type AskPipelineHostDeps } from '../ask-pipeline-host/host.js';
import { importSemanticViews } from '../snowflake-semantic-views.js';
import { createInvestigationExecutor } from './investigation-executor.js';

/**
 * D5 on the shape the re-test had: "What goes with orders that have a discount?" over an imported semantic view whose
 * discount amount is a fact (a column of the table, not a dimension), so the scan reads the table's columns and the AI
 * writes each statement from the reading's words. The scan used one sentence for both of a segment's readings ("Count
 * of orders and those with discount amount above 0 by CHANNEL"): the statement counted both in one SELECT with no
 * WHERE, and the answer said every order had a discount ("31,465 of 31,465"). Most orders have none.
 *
 * Each reading now says what it counts, and a statement that returns two counts is not used.
 */

const connection = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
const DRAFTER = 'You write exactly ONE read-only SQL statement';
const QUESTION = 'What goes with orders that have a discount?';
const COLUMNS = ['SALES_ORDER_ID:number', 'ORDER_DATE:date', 'CHANNEL:varchar', 'COUNTRY_CODE:varchar', 'DISCOUNT_AMOUNT:number', 'NET_SALES:number']
  .map((spec) => { const [name, type] = spec.split(':'); return { name: name!, type: type! }; });
/** Orders by segment: all of them, and the few with a discount. */
const ORDERS: Record<string, Array<[string | null, number, number]>> = {
  CHANNEL: [['Online', 20_000, 100], ['Reseller', 11_465, 900]],
  COUNTRY_CODE: [['US', 15_000, 600], ['DE', 8_000, 200], ['FR', 8_465, 200]],
  '': [[null, 31_465, 1_000]],
};

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

async function importedView(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'zlens-pattern-condition-'));
  roots.push(root);
  const row = (object_kind: string, object_name: string, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
  const DESC = [
    row('TABLE', 'SALES', null, 'BASE_TABLE_DATABASE_NAME', 'ANALYTICS'),
    row('TABLE', 'SALES', null, 'BASE_TABLE_SCHEMA_NAME', 'ERP'),
    row('TABLE', 'SALES', null, 'BASE_TABLE_NAME', 'SALES'),
    row('FACT', 'LINE_DISCOUNT_AMOUNT', 'SALES', 'EXPRESSION', 'DISCOUNT_AMOUNT'),
    row('FACT', 'LINE_DISCOUNT_AMOUNT', 'SALES', 'DATA_TYPE', 'NUMBER(38,12)'),
    row('FACT', 'LINE_SALES_ORDER_ID', 'SALES', 'EXPRESSION', 'SALES_ORDER_ID'),
    row('FACT', 'LINE_SALES_ORDER_ID', 'SALES', 'DATA_TYPE', 'NUMBER(38,0)'),
    row('DIMENSION', 'ORDER_DATE', 'SALES', 'EXPRESSION', 'ORDER_DATE'),
    row('DIMENSION', 'ORDER_DATE', 'SALES', 'DATA_TYPE', 'DATE'),
    row('DIMENSION', 'CHANNEL', 'SALES', 'EXPRESSION', 'CHANNEL'),
    row('DIMENSION', 'CHANNEL', 'SALES', 'DATA_TYPE', 'VARCHAR(16777216)'),
    row('DIMENSION', 'COUNTRY_CODE', 'SALES', 'EXPRESSION', 'COUNTRY_CODE'),
    row('DIMENSION', 'COUNTRY_CODE', 'SALES', 'DATA_TYPE', 'VARCHAR(16777216)'),
    row('METRIC', 'ORDERS', 'SALES', 'EXPRESSION', 'COUNT(DISTINCT sales.line_sales_order_id)'),
    row('METRIC', 'TOTAL_DISCOUNT_AMOUNT', 'SALES', 'EXPRESSION', 'SUM(sales.line_discount_amount)'),
    row('METRIC', 'TOTAL_DISCOUNT_AMOUNT', 'SALES', 'SYNONYMS', '["discount amount","discount_amount"]'),
  ];
  await importSemanticViews({
    projectRoot: root, views: [{ database: 'ANALYTICS', schema: 'ERP', name: 'ORDERS_VIEW' }],
    executeQuery: async (sql) => {
      if (sql.startsWith('DESC SEMANTIC VIEW')) return { rows: DESC };
      if (sql.startsWith('SELECT SYSTEM$READ_YAML')) return { rows: [{ VIEW_YAML: 'name: ORDERS_VIEW\ntables: []\n' }] };
      if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) return { rows: [] };
      throw new Error(`unexpected: ${sql}`);
    },
  });
  return root;
}

/**
 * The AI, as the re-test showed it: words asking for "orders and those with" a discount get both counts in one SELECT
 * (the filter column is read, so the filter check passes) and no WHERE; words asking for one count get the reading's
 * filter as a WHERE. `twoCounts` writes both counts whatever the words say.
 */
function draft(prompt: string, twoCounts: boolean): string {
  const by = /"groupBy":\[\{"ref":"column:[\w.]*\.(\w+)"/.exec(prompt)?.[1];
  const words = /^QUESTION: (.*)$/m.exec(prompt)?.[1] ?? '';
  const both = twoCounts || / and those with /.test(words);
  const where = !both && /"filters":\[[^\]]*DISCOUNT_AMOUNT/.test(prompt) ? ' WHERE DISCOUNT_AMOUNT > 0' : '';
  const second = both ? ', COUNT(DISTINCT CASE WHEN DISCOUNT_AMOUNT > 0 THEN SALES_ORDER_ID END) AS orders_with_discount' : '';
  return `SELECT ${by ? `${by}, ` : ''}COUNT(DISTINCT SALES_ORDER_ID) AS orders${second} FROM ERP.SALES${where}${by ? ` GROUP BY ${by}` : ''}`;
}

async function ask(twoCounts = false) {
  const root = await importedView();
  const semanticLayer = resolveSemanticLayer({ provider: 'dql', path: 'semantic-layer' } as never, root);
  if (!semanticLayer) throw new Error('The imported semantic view did not load.');
  const statements: string[] = [];
  const questions: string[] = [];
  let vocabulary: VocabularyIndex | undefined;
  // The reading: the governed metric Orders, on the rows whose discount amount (a column of the table) is above 0.
  const reading = (): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Orders that have a discount amount above 0, and what goes with them.',
    measures: [{ ref: vocabulary!.entries.find((entry) => entry.kind === 'metric' && entry.name === 'orders')!.ref }],
    groupBy: [], display: [], unresolved: [], provenance: {}, expectedShape: 'scalar',
    filters: [{ ref: vocabulary!.entries.find((entry) => entry.kind === 'column' && entry.name === 'DISCOUNT_AMOUNT')!.ref, op: 'gt', values: [0], source: 'question' }],
  } as unknown as AnalyticalIntentV1);
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      if (!messages[0]!.content.startsWith(DRAFTER)) return JSON.stringify(reading());
      questions.push(/^QUESTION: (.*)$/m.exec(messages[1]!.content)?.[1] ?? '');
      return draft(messages[1]!.content, twoCounts);
    },
  };
  const deps: AskPipelineHostDeps = {
    projectRoot: root,
    executor: { executeQuery: vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes('information_schema.columns')) {
        const rows = COLUMNS.map((column) => ({ table_schema: 'ERP', table_name: 'SALES', column_name: column.name, data_type: column.type.toUpperCase() }));
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }
      const by = /GROUP BY (\w+)/i.exec(sql)?.[1] ?? '';
      const discounted = /WHERE DISCOUNT_AMOUNT > 0/.test(sql);
      const both = /orders_with_discount/.test(sql);
      const rows = (ORDERS[by] ?? []).map(([member, all, some]) => ({ ...(by ? { [by]: member } : {}), orders: discounted ? some : all, ...(both ? { orders_with_discount: some } : {}) }));
      return { columns: Object.keys(rows[0] ?? {}), rowCount: rows.length, executionTimeMs: 1, rows };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => semanticLayer,
    getManifest: () => ({ snapshotId: 'snapshot:pattern-condition', manifest: { sources: { sales: { name: 'SALES', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.sales', schema: 'ERP', columns: Object.fromEntries(COLUMNS.map((column) => [column.name, column])) } } } } as never }),
    selectProvider: async () => provider,
    semanticEngine: async () => 'native' as const,
    compileSemantic: async (request) => {
      const composed = semanticLayer.composeQuery({ ...request, driver: 'duckdb' } as never);
      if (!composed) throw new Error('no semantic compose');
      return { sql: composed.sql, engine: 'native' } as never;
    },
    priorIntent: () => undefined,
  };
  const host = createAskPipelineHost(deps);
  const context = { runId: 'run:pattern-condition', route: 'research', maxRepairAttempts: 0, attempt: 0, emit: () => undefined, request: { question: QUESTION, requestedMode: 'ask' } as AgentRunRequest };
  const scoped = await host.openScope(context as never);
  if (!('scope' in scoped)) throw new Error('the scope should open');
  vocabulary = scoped.scope.vocabulary();
  const executor = createInvestigationExecutor({ host, loadRun: async () => undefined, advancedAnalytics: true, now: () => new Date('2026-12-12T00:00:00Z') });
  const result = await executor(context as never);
  return { result, questions, reads: statements.filter((sql) => !sql.includes('information_schema')) };
}

describe('what goes with orders that have a discount, read from the table by AI-written SQL (D5)', () => {
  it('each statement is drafted from words that ask for one count, so the condition is a WHERE and most orders have no discount', async () => {
    const { result, questions, reads } = await ask();
    expect(questions.length).toBeGreaterThan(0);
    for (const words of questions) {
      expect(words).not.toContain('and those with');
      expect(words).toMatch(/^Count of orders( with discount amount above 0)?( by [^.]+)?\.$/);
    }
    expect(questions.some((words) => words.startsWith('Count of orders with discount amount above 0'))).toBe(true);
    expect(reads.filter((sql) => sql.includes('DISCOUNT_AMOUNT')).every((sql) => sql.includes('WHERE DISCOUNT_AMOUNT > 0'))).toBe(true);
    expect(result.answer).toContain('Overall, 1,000 of 31,465 orders had discount amount above 0 (3.2%).');
    expect(result.answer).toMatch(/CHANNEL is Reseller/);
  }, 60_000);

  it('a statement that returns two counts is not read as the condition\'s count: the answer never says every order had a discount', async () => {
    const { result } = await ask(true);
    expect(result.answer).not.toMatch(/31,465 of 31,465|\(100\.0%\)/);
    expect(result.answer).toContain('returned more than one count');
  }, 60_000);
});
