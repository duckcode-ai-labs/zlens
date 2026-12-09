/**
 * AW2: an Athena workgroup that Athena reported running on its DuckDB engine is drafted for as DuckDB SQL (the
 * model is told so); with no engine reported, or engine version 3, nothing changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordObservedSqlEngine, resetObservedSqlEngines, type ConnectionConfig, type QueryExecutor } from '@zlens/connectors';
import type { AgentMessage, AgentProvider, AgentRunRequest, AnalyticalIntentV1, VocabularyIndex } from '@zlens/agent';
import { createAskPipelineHost, toExecutorResult, type AskPipelineHostDeps } from './host.js';

const manifest = { sources: { opportunities: { name: 'opportunities', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.opportunities', schema: 'sales', columns: { opportunity_id: { name: 'opportunity_id' }, stage: { name: 'stage' }, amount: { name: 'amount' } } } } } };
const DRAFTER = 'You write exactly ONE read-only SQL statement';

function fixture(connection: ConnectionConfig, stats?: Record<string, unknown>) {
  const systemPrompts: string[] = [];
  // Athena's catalog names are case-insensitive on either engine: a draft that quotes them in upper case still reads the inspected table.
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      if (messages[0]!.content.startsWith(DRAFTER)) { systemPrompts.push(messages[0]!.content); return 'SELECT stage, SUM(amount) AS amount FROM "SALES"."OPPORTUNITIES" GROUP BY stage'; }
      return '{}';
    },
  };
  const deps: AskPipelineHostDeps = {
    projectRoot: '/tmp/ask-athena-flavor',
    executor: { executeQuery: vi.fn(async (sql: string) => {
      if (sql.includes('information_schema.columns')) {
        return { columns: [], rowCount: 3, executionTimeMs: 1, rows: ['opportunity_id', 'stage', 'amount'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: column === 'amount' ? 'double' : 'varchar' })) };
      }
      return { columns: ['stage', 'amount'], rowCount: 2, executionTimeMs: 1, rows: [{ stage: 'won', amount: 5 }, { stage: 'lost', amount: 3 }], ...(stats ? { queryId: 'q-answer', warehouseStats: stats } : {}) };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:athena-flavor', manifest: manifest as never }),
    selectProvider: async () => provider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
    buildContextPack: vi.fn(async () => undefined),
    dispatchOptions: () => ({ options: {}, settle: () => undefined }),
  };
  return { host: createAskPipelineHost(deps), systemPrompts };
}

const context = (emit: (event: unknown) => void = () => undefined) => ({
  runId: 'run:scope', route: 'research' as const, maxRepairAttempts: 0, attempt: 0, emit,
  request: { question: 'Why did the amount change by stage?', requestedMode: 'research' } as AgentRunRequest,
});

const refNamed = (vocabulary: VocabularyIndex, name: string) => vocabulary.entries.find((entry) => (entry.kind === 'column' || entry.kind === 'dimension') && entry.name === name)?.ref;

const amountByStage = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
  version: 1, kind: 'analytics', reading: 'Amount by stage.',
  measures: [{ ref: refNamed(vocabulary, 'amount')!, aggregation: 'sum' }],
  groupBy: [{ ref: refNamed(vocabulary, 'stage')!, role: 'categorical' }],
  display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped',
} as AnalyticalIntentV1);

async function draft(connection: ConnectionConfig): Promise<{ prompt?: string; outcome: string }> {
  const { host, systemPrompts } = fixture(connection);
  const opened = await host.openScope(context());
  if (!('scope' in opened)) throw new Error('the scope should open');
  const outcome = await opened.scope.runIntent(amountByStage(opened.scope.vocabulary()), { allowAiSql: true });
  return { prompt: systemPrompts[0], outcome: outcome.kind };
}

const athena = { driver: 'athena', region: 'us-east-1', workgroup: 'example-wg', database: 'sales' } as ConnectionConfig;

describe('Ask drafts for the engine an Athena workgroup runs (AW2)', () => {
  afterEach(() => resetObservedSqlEngines());

  it('tells the model it writes DuckDB SQL for Athena\'s DuckDB engine', async () => {
    recordObservedSqlEngine(athena, 'duckdb');
    const { prompt, outcome } = await draft(athena);
    expect(prompt).toContain("read-only SQL statement for Amazon Athena's DuckDB engine (DuckDB SQL");
    expect(prompt).toMatch(/dividing two whole numbers gives a fraction/);
    // The drafted SQL is checked against the inspected tables as DuckDB SQL over Athena's catalog, and answers.
    expect(outcome).toBe('answered');
  });

  it('keeps today\'s wording with no engine reported and on engine version 3', async () => {
    const before = await draft(athena);
    expect(before.prompt).toContain('read-only SQL statement for athena that answers');
    expect(before.outcome).toBe('answered');
    recordObservedSqlEngine(athena, 'trino');
    const v3 = await draft(athena);
    expect(v3.prompt).toContain('read-only SQL statement for athena that answers');
    expect(v3.outcome).toBe('answered');
  });
});

describe('an Ask answer on Athena says what its statement used (AW2 part D)', () => {
  afterEach(() => resetObservedSqlEngines());

  async function answer(connection: ConnectionConfig, stats?: Record<string, unknown>) {
    const { host } = fixture(connection, stats);
    const opened = await host.openScope(context());
    if (!('scope' in opened)) throw new Error('the scope should open');
    const outcome = await opened.scope.runIntent(amountByStage(opened.scope.vocabulary()), { allowAiSql: true });
    return toExecutorResult('run:stats', outcome, Date.now()) as { result?: Record<string, unknown> };
  }

  it('carries the engine, time and query id into the answer\'s result', async () => {
    const run = await answer(athena, { engine: 'duckdb', engineMs: 13_100 });
    expect(run.result?.warehouseStats).toEqual({ engine: 'duckdb', engineMs: 13_100, queryId: 'q-answer' });
  });

  it('carries nothing when the warehouse said nothing', async () => {
    // A warehouse that reports nothing about its statements (DuckDB here: its names match the draft's quoted spelling).
    const run = await answer({ driver: 'duckdb', path: ':memory:' } as ConnectionConfig);
    expect(run.result).toBeDefined();
    expect(run.result).not.toHaveProperty('warehouseStats');
  });
});
