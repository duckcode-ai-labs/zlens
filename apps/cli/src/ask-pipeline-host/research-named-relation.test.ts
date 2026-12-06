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
const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'aa_flights', columns: COLUMNS } });
const manifest = { sources: { flights: source('flights'), flights_live: source('flights_live') } };
const DRAFTER = 'You write exactly ONE read-only SQL statement';
// What main offers a question that names no table, on the modeled project below (read from main 206fb5da1).
const SWAPPED_ON_MAIN = ['aa_flights.flight_history'];
const FILTERED_ON_MAIN = ['aa_flights.flight_history'];
const statementOn = (table: string) => `SELECT DATE_TRUNC('month', flight_date) AS month, SUM(cancelled) AS cancelled FROM ${table} WHERE flight_date >= DATE '2021-11-01' AND flight_date < DATE '2023-01-01' GROUP BY 1`;
const ON_THE_TABLE = statementOn('aa_flights.flights');
const ON_THE_VIEW = statementOn('aa_flights.flights_live');

function fixture(draft: () => string, reading?: () => string, project: { manifest: unknown; tables: string[] } = { manifest, tables: ['flights', 'flights_live'] }) {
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
        const rows = project.tables.flatMap((table) => Object.keys(COLUMNS).map((column) => ({
          table_schema: 'aa_flights', table_name: table, column_name: column, data_type: column === 'flight_date' ? 'DATE' : column === 'cancelled' ? 'INTEGER' : 'VARCHAR',
        })));
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }
      return { columns: ['month', 'cancelled'], rowCount: 2, executionTimeMs: 1, rows: [{ month: '2022-11-01', cancelled: 40 }, { month: '2022-12-01', cancelled: 75 }] };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:named-relation', manifest: project.manifest as never }),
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

/** A field of one table: the view (flights_live) unless another is named. */
const fieldOf = (vocabulary: VocabularyIndex, name: string, table = 'flights_live'): string => {
  const found = vocabulary.entries.find((entry) => entry.kind === 'column' && entry.name === name && new RegExp(`\\.${table}$`, 'i').test(entry.physical?.relation ?? ''));
  if (!found) throw new Error(`no ${name} on ${table}`);
  return found.ref;
};
const onTheView = (vocabulary: VocabularyIndex, name: string) => fieldOf(vocabulary, name);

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

async function research(question: string, draft: () => string, options: { project?: { manifest: unknown; tables: string[] }; reading?: (vocabulary: VocabularyIndex) => AnalyticalIntentV1 } = {}) {
  const opened = fixture(draft, undefined, options.project);
  const scoped = await opened.host.openScope(context(question));
  if (!('scope' in scoped)) throw new Error('the scope should open');
  const steps: string[] = [];
  const outcome = await scoped.scope.runIntent((options.reading ?? cancelledByMonth)(scoped.scope.vocabulary()), { allowAiSql: true, onStep: (step) => steps.push(step.title) });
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

/**
 * B21's shape: a forecast reads its series with the program's own words ("CANCELLED by day over all periods."), which
 * name no table. With the drafted models saved, the view's drafted model says to answer from the Flight table
 * instead (a `use_instead` pick, RFC 0012), or the view is marked deprecated; both used to be decided from the
 * program's words alone, so the view the user named was swapped or left out in every series query.
 */
describe('a research or series reading counts the user\'s own question as naming a table (B17, B21)', () => {
  const modeled = (view: { status?: string; useInstead?: { entity: string; reason?: string } }) => ({
    manifest: {
      sources: { flight_history: source('flight_history'), flights_live: source('flights_live') },
      dbtProvenance: { nodes: { 'model.flight_history': { relation: 'aa_flights.flight_history' }, 'model.flights_live': { relation: 'aa_flights.flights_live' } } },
      modeling: { entities: {
        flight_history: { dbtUniqueId: 'model.flight_history', status: 'draft' },
        flights_live: { dbtUniqueId: 'model.flights_live', status: 'draft', ...view },
      } },
    },
    tables: ['flight_history', 'flights_live'],
  });
  const useHistory = modeled({ useInstead: { entity: 'flight_history', reason: 'it holds every year' } });
  const deprecatedView = modeled({ status: 'deprecated' });
  /** A forecast's series reading, on one table's fields. */
  const dailySeries = (table: string) => (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'CANCELLED by day over all periods.',
    measures: [{ ref: fieldOf(vocabulary, 'cancelled', table), aggregation: 'sum' }],
    groupBy: [{ ref: fieldOf(vocabulary, 'flight_date', table), role: 'time', grain: 'day' }],
    display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
  } as AnalyticalIntentV1);
  const daily = (table: string) => `SELECT flight_date, SUM(cancelled) AS cancelled FROM aa_flights.${table} GROUP BY 1`;
  const NAMED = 'Forecast daily cancelled flights in Flights live for the next 7 days.';
  const UNNAMED = 'Forecast daily cancelled flights for the next 7 days.';

  it('a forecast on the view the user named is not swapped for the table its drafted model prefers', async () => {
    const { outcome, draftPrompts, statements } = await research(NAMED, () => daily('flights_live'), { project: useHistory, reading: dailySeries('flights_live') });
    expect(offered(draftPrompts[0])).toEqual(['aa_flights.flights_live']);
    expect(outcome.kind).toBe('answered');
    expect(statements.some((sql) => sql.includes('FROM aa_flights.flights_live GROUP BY'))).toBe(true);
  });

  it('a deprecated view the user named is not left out', async () => {
    const { outcome, draftPrompts } = await research(NAMED, () => daily('flights_live'), { project: deprecatedView, reading: dailySeries('flights_live') });
    expect(offered(draftPrompts[0])).toEqual(['aa_flights.flights_live']);
    expect(outcome.kind).toBe('answered');
  });

  it('on a reading over another table, the view the user named is offered, and kept by the filter and the swap', async () => {
    for (const project of [useHistory, deprecatedView]) {
      const { draftPrompts } = await research(NAMED, () => daily('flight_history'), { project, reading: dailySeries('flight_history') });
      expect(offered(draftPrompts[0])).toEqual(['aa_flights.flight_history', 'aa_flights.flights_live']);
    }
  });

  it('pin: a question that names no table is swapped as before, and its statement accepted', async () => {
    const { outcome, draftPrompts, statements } = await research(UNNAMED, () => daily('flight_history'), { project: useHistory, reading: dailySeries('flights_live') });
    expect(offered(draftPrompts[0])).toEqual(SWAPPED_ON_MAIN);
    expect(outcome.kind).toBe('answered');
    expect(statements.some((sql) => sql.includes('FROM aa_flights.flight_history GROUP BY'))).toBe(true);
  });

  it('pin: a question that names no table leaves the deprecated view out as before', async () => {
    const { outcome, draftPrompts } = await research(UNNAMED, () => daily('flight_history'), { project: deprecatedView, reading: dailySeries('flights_live') });
    expect(offered(draftPrompts[0])).toEqual(FILTERED_ON_MAIN);
    expect(outcome.kind).toBe('answered');
  });
});
