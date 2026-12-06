import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import type { AgentMessage, AgentProvider, AgentRunRequest, AnalyticalIntentV1, VocabularyIndex } from '@zlens/agent';
import { createAskPipelineHost, type AskPipelineHostDeps } from './host.js';

/**
 * Snowflake test 1, B17: "Why did cancellations in Flights live change?" measured its headline on the Flight table
 * while the rest of the answer read the view the question named. The headline's reading ("cancelled flights by month
 * from November 2021 to December 2022") names no table, the view holds no 2021 rows, and the draft was offered the
 * Flight table too, so the AI read the table that holds them.
 *
 * A research reading whose fields are on a table the user's own question names now reads only the reading's tables.
 * A question that names no table, and a plain Ask question, choose their tables as before.
 */

const connection = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
const COLUMNS = { flight_date: { name: 'flight_date', type: 'date' }, cancelled: { name: 'cancelled', type: 'integer' }, airline_code: { name: 'airline_code', type: 'varchar' } };
const manifest = {
  sources: {
    flights: { name: 'flights', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.flights', schema: 'aa_flights', columns: COLUMNS } },
    flights_live: { name: 'flights_live', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.flights_live', schema: 'aa_flights', columns: COLUMNS } },
  },
};
const DRAFTER = 'You write exactly ONE read-only SQL statement';
const statementOn = (table: string) => `SELECT DATE_TRUNC('month', flight_date) AS month, SUM(cancelled) AS cancelled FROM ${table} WHERE flight_date >= DATE '2021-11-01' AND flight_date < DATE '2023-01-01' GROUP BY 1`;
const ON_THE_TABLE = statementOn('aa_flights.flights');
const ON_THE_VIEW = statementOn('aa_flights.flights_live');

function fixture(draft: () => string, reading?: () => string) {
  const statements: string[] = [];
  const draftPrompts: string[] = [];
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      if (messages[0]!.content.startsWith(DRAFTER)) { draftPrompts.push(messages[1]!.content); return draft(); }
      return reading?.() ?? '{}';
    },
  };
  const deps: AskPipelineHostDeps = {
    projectRoot: '/tmp/ask-named-relation',
    executor: { executeQuery: vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes('information_schema.columns')) {
        const rows = ['flights', 'flights_live'].flatMap((table) => Object.keys(COLUMNS).map((column) => ({
          table_schema: 'aa_flights', table_name: table, column_name: column, data_type: column === 'flight_date' ? 'DATE' : column === 'cancelled' ? 'INTEGER' : 'VARCHAR',
        })));
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }
      return { columns: ['month', 'cancelled'], rowCount: 2, executionTimeMs: 1, rows: [{ month: '2022-11-01', cancelled: 40 }, { month: '2022-12-01', cancelled: 75 }] };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:named-relation', manifest: manifest as never }),
    selectProvider: async () => provider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
  };
  return { host: createAskPipelineHost(deps), statements, draftPrompts };
}

const context = (question: string, route: 'research' | 'generated_answer' = 'research') => ({
  runId: 'run:named-relation', route, maxRepairAttempts: 0, attempt: 0, emit: () => undefined,
  request: { question, requestedMode: route === 'research' ? 'research' : 'ask' } as AgentRunRequest,
});

/** A field of the view (flights_live), not of the Flight table. */
const onTheView = (vocabulary: VocabularyIndex, name: string): string => {
  const found = vocabulary.entries.find((entry) => entry.kind === 'column' && entry.name === name && /flights_live/i.test(entry.physical?.relation ?? ''));
  if (!found) throw new Error(`no ${name} on flights_live`);
  return found.ref;
};

/** The headline's reading in the test: it names no table. */
const cancelledByMonth = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
  version: 1, kind: 'analytics', reading: 'Cancelled flights by month from November 2021 to December 2022.',
  measures: [{ ref: onTheView(vocabulary, 'cancelled'), aggregation: 'sum' }],
  groupBy: [{ ref: onTheView(vocabulary, 'flight_date'), role: 'time', grain: 'month' }],
  display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
  time: { ref: onTheView(vocabulary, 'flight_date'), grain: 'month', window: { start: '2021-11-01', end: '2023-01-01', expression: 'from November 2021 to December 2022' } },
} as AnalyticalIntentV1);

/** The tables a draft prompt offered, in order. */
const offered = (prompt: string | undefined): string[] => [...(prompt ?? '').matchAll(/executable relation:([^\s\]]+)/g)].map((match) => match[1]!.replace(/"/g, '').toLowerCase());

async function research(question: string, draft: () => string) {
  const opened = fixture(draft);
  const scoped = await opened.host.openScope(context(question));
  if (!('scope' in scoped)) throw new Error('the scope should open');
  const steps: string[] = [];
  const outcome = await scoped.scope.runIntent(cancelledByMonth(scoped.scope.vocabulary()), { allowAiSql: true, onStep: (step) => steps.push(step.title) });
  return { ...opened, outcome, steps };
}

describe('a research reading on the table the question named reads only that table (B17)', () => {
  it('the draft is offered only the view, and a statement that reads the Flight table is refused in plain words', async () => {
    const { outcome, draftPrompts, statements, steps } = await research('Why did cancellations in Flights live change?', () => ON_THE_TABLE);
    // Refused, never run: no statement over the Flight table reached the warehouse.
    expect(statements.filter((sql) => /\baa_flights\.flights\b(?!_)/i.test(sql))).toEqual([]);
    expect(outcome.kind).not.toBe('answered');
    expect(draftPrompts.length).toBeGreaterThan(0);
    for (const prompt of draftPrompts) expect(offered(prompt)).toEqual(['aa_flights.flights_live']);
    expect(steps).toContain('Read only aa_flights.flights_live: the question named aa_flights.flights_live');
    expect(JSON.stringify(outcome)).toContain('the drafted SQL reads aa_flights.flights; the question named aa_flights.flights_live, so this reading reads only aa_flights.flights_live, and a period it holds no rows for has no data');
  });

  it('a statement over the view alone is answered as before', async () => {
    const { outcome, draftPrompts } = await research('Why did cancellations in Flights live change?', () => ON_THE_VIEW);
    expect(offered(draftPrompts[0])).toEqual(['aa_flights.flights_live']);
    expect(outcome.kind).toBe('answered');
  });
});

describe('what B17 does not change', () => {
  it('a research question that names no table is drafted as before: the same tables offered, the same statement accepted', async () => {
    const { outcome, draftPrompts, steps } = await research('Why did cancellations change?', () => ON_THE_TABLE);
    expect(offered(draftPrompts[0])).toEqual(['aa_flights.flights_live', 'aa_flights.flights']);
    expect(outcome.kind).toBe('answered');
    expect(steps.some((title) => title.startsWith('Read only'))).toBe(false);
  });

  it('a plain Ask question that names the view chooses its tables as before', async () => {
    let vocabulary: VocabularyIndex | undefined;
    const question = 'Cancellations in Flights live by month from November 2021 to December 2022';
    const opened = fixture(() => ON_THE_TABLE, () => JSON.stringify(cancelledByMonth(vocabulary!)));
    const scoped = await opened.host.openScope(context(question, 'generated_answer'));
    if (!('scope' in scoped)) throw new Error('the scope should open');
    vocabulary = scoped.scope.vocabulary();
    const result = await opened.host.execute(context(question, 'generated_answer')) as { status?: string; trustState?: string };
    expect(offered(opened.draftPrompts[0])).toEqual(['aa_flights.flights_live', 'aa_flights.flights']);
    expect(opened.statements.some((sql) => sql.includes('FROM aa_flights.flights WHERE'))).toBe(true);
    expect(result.status).not.toBe('failed');
  });
});
