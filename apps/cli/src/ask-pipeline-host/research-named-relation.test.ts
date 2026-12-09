import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import { resolveSemanticLayer } from '@zlens/core';
import type { AgentMessage, AgentProvider, AgentRunRequest, AnalyticalIntentV1, ForecastLedgerEntryV1, VocabularyIndex } from '@zlens/agent';
import { createAskPipelineHost, type AskPipelineHostDeps } from './host.js';
import { createInvestigationExecutor } from '../research/investigation-executor.js';
import { importSemanticViews } from '../snowflake-semantic-views.js';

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

type Project = {
  manifest: unknown; tables: string[]; schema?: string; columns?: Record<string, Record<string, { name: string; type: string }>>; rows?: Array<Record<string, unknown>>;
  /** Rows for a check the host runs (a key probe, say), or undefined for the answer's rows. */
  probe?: (sql: string) => Array<Record<string, unknown>> | undefined;
  /** A project folder and its semantic layer (imported governed metrics), when the test has one. */
  root?: string;
  semanticLayer?: ReturnType<typeof resolveSemanticLayer>;
  /** The thread's earlier turn, when the question is not the first of its chat. */
  prior?: { intent: AnalyticalIntentV1; executed: boolean };
};
function fixture(draft: () => string, reading?: () => string, project: Project = { manifest, tables: ['flights', 'flights_live'] }) {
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
    projectRoot: project.root ?? '/tmp/ask-named-relation',
    executor: { executeQuery: vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes('information_schema.columns')) {
        const rows = project.tables.flatMap((table) => Object.values(project.columns?.[table] ?? COLUMNS).map((column) => ({
          table_schema: project.schema ?? 'aa_flights', table_name: table, column_name: column.name, data_type: column.type.toUpperCase(),
        })));
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }
      const rows = project.probe?.(sql) ?? project.rows ?? [{ month: '2022-11-01', cancelled: 40 }, { month: '2022-12-01', cancelled: 75 }];
      if (rows.length === 0) return { columns: [], rowCount: 0, executionTimeMs: 1, rows };
      return { columns: Object.keys(rows[0]!), rowCount: rows.length, executionTimeMs: 1, rows };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => project.semanticLayer ?? undefined,
    getManifest: () => ({ snapshotId: 'snapshot:named-relation', manifest: project.manifest as never }),
    selectProvider: async () => provider,
    // A project with a semantic layer compiles its governed metrics as the app does (B24); the others have none.
    ...(project.semanticLayer ? { semanticEngine: async () => 'native' as const } : {}),
    compileSemantic: async (request) => {
      const composed = project.semanticLayer?.composeQuery({ ...request, driver: 'duckdb' } as never);
      if (!composed) throw new Error('no semantic layer');
      return { sql: composed.sql, engine: 'native' } as never;
    },
    priorIntent: () => project.prior,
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

/** The headline's reading in the test: it names no table. On the view unless another table is named. */
const cancelledByMonthOn = (table: string) => (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
  version: 1, kind: 'analytics', reading: 'Cancelled flights by month from November 2021 to December 2022.',
  measures: [{ ref: fieldOf(vocabulary, 'cancelled', table), aggregation: 'sum' }],
  groupBy: [{ ref: fieldOf(vocabulary, 'flight_date', table), role: 'time', grain: 'month' }],
  display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
  time: { ref: fieldOf(vocabulary, 'flight_date', table), grain: 'month', window: { start: '2021-11-01', end: '2023-01-01', expression: 'from November 2021 to December 2022' } },
} as AnalyticalIntentV1);
const cancelledByMonth = cancelledByMonthOn('flights_live');

/** The tables a draft prompt offered, in order. */
const offered = (prompt: string | undefined): string[] => [...(prompt ?? '').matchAll(/executable relation:([^\s\]]+)/g)].map((match) => match[1]!.replace(/"/g, '').toLowerCase());

async function research(question: string, draft: () => string, options: { project?: Project; reading?: (vocabulary: VocabularyIndex) => AnalyticalIntentV1 } = {}) {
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

/**
 * Names, not keys, under the hold. On main a drill on the named view shows names beside codes ("Southwest (WN)"): the
 * table that names a key's rows is added to the draft. Held to the view, that table stays allowed for the names and
 * the column they join on. Nothing can stand in for the view: a statement that reads another table, or only the
 * names table, is refused, and so is one that takes a figure from the names table.
 */
describe('a table that names the keys of the named table still labels its rows (B17)', () => {
  const FLIGHT = { flight_date: { name: 'flight_date', type: 'date' }, cancelled: { name: 'cancelled', type: 'integer' }, airline_id: { name: 'airline_id', type: 'varchar' } };
  const AIRLINE = { airline_id: { name: 'airline_id', type: 'varchar' }, airline_name: { name: 'airline_name', type: 'varchar' }, fleet_size: { name: 'fleet_size', type: 'integer' } };
  const withColumns = (name: string, columns: Record<string, { name: string; type: string }>) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'aa_flights', columns } });
  const airlines: Project = {
    manifest: { sources: { flights: withColumns('flights', FLIGHT), flights_live: withColumns('flights_live', FLIGHT), airlines: withColumns('airlines', AIRLINE) } },
    tables: ['flights', 'flights_live', 'airlines'],
    columns: { flights: FLIGHT, flights_live: FLIGHT, airlines: AIRLINE },
    rows: [{ airline_name: 'Southwest', airline_id: 'WN', cancelled: 30 }, { airline_name: 'Delta', airline_id: 'DL', cancelled: 12 }],
    // One row per airline in the names table; many flights per airline; no empty keys.
    probe: (sql) => {
      if (/HAVING COUNT\(\*\) > 1/.test(sql)) return sql.includes('FROM aa_flights.airlines') ? [] : [{ airline_id: 'WN' }];
      if (sql.includes('AS key_rows')) return [{ key_rows: 20, key_empty: 0 }];
      return undefined;
    },
  };
  /** The drill: cancellations by airline on the view, in December 2022 (or over all its dates). */
  const byAirline = (vocabulary: VocabularyIndex, allDates = false): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: allDates ? 'Cancelled flights by airline.' : 'Cancelled flights by airline in December 2022.',
    measures: [{ ref: onTheView(vocabulary, 'cancelled'), aggregation: 'sum' }],
    groupBy: [{ ref: onTheView(vocabulary, 'airline_id'), role: 'key' }],
    display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped',
    ...(allDates ? {} : { time: { ref: onTheView(vocabulary, 'flight_date'), window: { start: '2022-12-01', end: '2023-01-01', expression: 'in December 2022' } } }),
  } as AnalyticalIntentV1);
  const december = `WHERE f.flight_date >= DATE '2022-12-01' AND f.flight_date < DATE '2023-01-01'`;
  const named = (facts: string, where = december) => `SELECT a.airline_name, f.airline_id, SUM(f.cancelled) AS cancelled FROM ${facts} f JOIN aa_flights.airlines a ON a.airline_id = f.airline_id ${where} GROUP BY a.airline_name, f.airline_id`;
  const QUESTION = 'Why did cancellations in Flights live change in December 2022?';

  it('pin: a drill on the named view shows names, as on main', async () => {
    const { outcome, draftPrompts, statements } = await research(QUESTION, () => named('aa_flights.flights_live'), { project: airlines, reading: byAirline });
    expect(offered(draftPrompts[0])).toEqual(expect.arrayContaining(['aa_flights.flights_live', 'aa_flights.airlines']));
    expect(draftPrompts[0]).toContain('airline_name');
    expect(outcome.kind).toBe('answered');
    expect(statements.some((sql) => sql.includes('FROM aa_flights.flights_live f JOIN aa_flights.airlines a'))).toBe(true);
    expect(JSON.stringify(outcome)).toContain('shows airline_name for the ids it shows');
  });

  it('held to the view, the drill is offered the view and its names table, and a statement on the Flight table is refused', async () => {
    const { outcome, draftPrompts, statements } = await research(QUESTION, () => named('aa_flights.flights'), { project: airlines, reading: byAirline });
    for (const prompt of draftPrompts) expect(offered(prompt)).toEqual(['aa_flights.flights_live', 'aa_flights.airlines']);
    expect(statements.filter((sql) => /\baa_flights\.flights\b(?!_)/i.test(sql))).toEqual([]);
    expect(outcome.kind).not.toBe('answered');
    expect(JSON.stringify(outcome)).toContain('the drafted SQL reads aa_flights.flights; the question named aa_flights.flights_live, so this reading reads only aa_flights.flights_live, and aa_flights.airlines for the names of its keys');
  });

  it('a statement that reads only the names table is refused', async () => {
    const onlyNames = 'SELECT airline_name, airline_id, COUNT(*) AS cancelled FROM aa_flights.airlines GROUP BY airline_name, airline_id';
    const { outcome, statements } = await research('Why did cancellations in Flights live change?', () => onlyNames, { project: airlines, reading: (vocabulary) => byAirline(vocabulary, true) });
    expect(statements.filter((sql) => sql.includes('FROM aa_flights.airlines GROUP BY'))).toEqual([]);
    expect(outcome.kind).not.toBe('answered');
    expect(JSON.stringify(outcome)).toContain('the drafted SQL does not read aa_flights.flights_live; the question named it, so this reading takes its figures, dates and filters from aa_flights.flights_live');
  });

  it('a statement that filters on a column of the names table other than its key and name is refused', async () => {
    const bigFleets = named('aa_flights.flights_live', `${december} AND a.fleet_size > 100`);
    const { outcome, statements } = await research(QUESTION, () => bigFleets, { project: airlines, reading: byAirline });
    expect(statements.filter((sql) => sql.includes('fleet_size'))).toEqual([]);
    expect(outcome.kind).not.toBe('answered');
    expect(JSON.stringify(outcome)).toContain('the drafted SQL uses fleet_size of aa_flights.airlines, which this reading reads only for the names of the keys of aa_flights.flights_live; its figures, dates and filters come from aa_flights.flights_live');
  });
});

/**
 * The longest name wins in the user's words. "Flights live" also matches the shorter name FLIGHTS; read that way, a
 * reading the planner bound to the Flight table was held to it, and the answer said the question named it.
 */
describe('a table name inside a longer one the question names (B17)', () => {
  it('"Flights live" names the view only: a reading on the Flight table is not held, and is offered the view as well', async () => {
    const { outcome, draftPrompts, steps } = await research('Why did cancellations in Flights live change?', () => ON_THE_TABLE, { reading: cancelledByMonthOn('flights') });
    expect(steps.some((title) => title.startsWith('Read only'))).toBe(false);
    expect(offered(draftPrompts[0])).toEqual(['aa_flights.flights', 'aa_flights.flights_live']);
    expect(outcome.kind).toBe('answered');
  });

  it('"flights and flights live" names both: a reading on the Flight table is held to it', async () => {
    const { draftPrompts, steps } = await research('Why did cancellations in flights and flights live change?', () => ON_THE_TABLE, { reading: cancelledByMonthOn('flights') });
    expect(steps).toContain('Read only aa_flights.flights: the question named aa_flights.flights');
    expect(offered(draftPrompts[0])).toEqual(['aa_flights.flights']);
  });
});

/**
 * A reading whose fields are on two tables joined through a third (order lines, orders, customers). Held to the
 * table the question named, the table between them is still offered with its modeled joins, for the join only.
 */
describe('a table between two of the reading\'s tables still joins them (B17)', () => {
  const column = (name: string, type = 'varchar') => ({ name, type });
  const SHOP: Record<string, Record<string, { name: string; type: string }>> = {
    order_lines: { order_id: column('order_id'), ordered_on: column('ordered_on', 'date'), line_amount: column('line_amount', 'integer') },
    orders: { order_id: column('order_id'), customer_id: column('customer_id'), channel: column('channel') },
    customers: { customer_id: column('customer_id'), region: column('region') },
    promotions: { order_id: column('order_id'), discount: column('discount', 'integer') },
  };
  const model = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'shop', columns: SHOP[name] } });
  const relationship = (id: string, from: string, to: string, key: string) => ({ id, from, to, keys: [{ from: key, to: key }], cardinality: 'many_to_one', status: 'draft' });
  const shop: Project = {
    schema: 'shop',
    manifest: {
      sources: Object.fromEntries(Object.keys(SHOP).map((name) => [name, model(name)])),
      dbtProvenance: { nodes: Object.fromEntries(Object.keys(SHOP).map((name) => [`model.${name}`, { relation: `shop.${name}` }])) },
      modeling: {
        entities: Object.fromEntries(Object.keys(SHOP).map((name) => [name, { id: name, dbtUniqueId: `model.${name}` }])),
        relationships: { a: relationship('lines_to_order', 'order_lines', 'orders', 'order_id'), b: relationship('order_to_customer', 'orders', 'customers', 'customer_id') },
      },
    },
    tables: Object.keys(SHOP),
    columns: SHOP,
    rows: [{ region: 'West', line_amount: 120 }, { region: 'East', line_amount: 80 }],
    // One row per order and per customer; many lines per order; no empty keys.
    probe: (sql) => {
      if (/HAVING COUNT\(\*\) > 1/.test(sql)) return /FROM shop\.(orders|customers)\b/.test(sql) ? [] : [{ order_id: 'o1' }];
      if (sql.includes('AS key_rows')) return [{ key_rows: 20, key_empty: 0 }];
      return undefined;
    },
  };
  /** Line amount (on the order lines) by region (on the customers), in December 2022. */
  const byRegion = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Line amount by region in December 2022.',
    measures: [{ ref: fieldOf(vocabulary, 'line_amount', 'order_lines'), aggregation: 'sum' }],
    groupBy: [{ ref: fieldOf(vocabulary, 'region', 'customers'), role: 'categorical' }],
    display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped',
    time: { ref: fieldOf(vocabulary, 'ordered_on', 'order_lines'), window: { start: '2022-12-01', end: '2023-01-01', expression: 'in December 2022' } },
  } as AnalyticalIntentV1);
  const joined = (extra = '', where = '') => `SELECT c.region, SUM(l.line_amount) AS line_amount FROM shop.order_lines l JOIN shop.orders o ON o.order_id = l.order_id JOIN shop.customers c ON c.customer_id = o.customer_id${extra} WHERE l.ordered_on >= DATE '2022-12-01' AND l.ordered_on < DATE '2023-01-01'${where} GROUP BY c.region`;
  const QUESTION = 'Why did line amounts in Order lines change in December 2022?';
  const opts = { project: shop, reading: byRegion };

  it('pin: the orders table between them is offered with its modeled joins, and a statement that joins through it is answered, as on main', async () => {
    const { outcome, draftPrompts, statements } = await research(QUESTION, () => joined(), opts);
    expect(offered(draftPrompts[0])).toEqual(expect.arrayContaining(['shop.order_lines', 'shop.customers', 'shop.orders']));
    expect(draftPrompts[0]).toContain('preferred join (declared, not validated: lines_to_order)');
    expect(draftPrompts[0]).toContain('preferred join (declared, not validated: order_to_customer)');
    expect(outcome.kind).toBe('answered');
    expect(statements.some((sql) => sql.includes('JOIN shop.orders o ON o.order_id = l.order_id'))).toBe(true);
  });

  it('held to the order lines, the draft is offered the reading\'s tables and the one between, and a statement that reads a fourth table is refused', async () => {
    const { outcome, draftPrompts, statements, steps } = await research(QUESTION, () => joined(' JOIN shop.promotions p ON p.order_id = o.order_id', ' AND p.discount > 0'), opts);
    expect(steps).toContain('Read only shop.order_lines, shop.customers: the question named shop.order_lines');
    for (const prompt of draftPrompts) expect(offered(prompt)).toEqual(['shop.order_lines', 'shop.customers', 'shop.orders']);
    expect(statements.filter((sql) => sql.includes('promotions'))).toEqual([]);
    expect(outcome.kind).not.toBe('answered');
    expect(JSON.stringify(outcome)).toContain('the drafted SQL reads shop.promotions; the question named shop.order_lines, so this reading reads only shop.order_lines, shop.customers, and shop.orders to join them, and a period they hold no rows for has no data');
  });

  it('a statement that filters on a column of the table between, other than its join keys, is refused', async () => {
    const { outcome, statements } = await research(QUESTION, () => joined('', " AND o.channel = 'web'"), opts);
    expect(statements.filter((sql) => sql.includes('channel'))).toEqual([]);
    expect(outcome.kind).not.toBe('answered');
    expect(JSON.stringify(outcome)).toContain('the drafted SQL uses channel of shop.orders, which this reading reads only to join shop.order_lines, shop.customers; its figures, dates and filters come from shop.order_lines, shop.customers');
  });
});

/**
 * B21 end to end: the re-test's question, through the Ask host and the series code together. The chat asked
 * "Forecast daily cancelled flights in Flights live for the next 7 days." on 5 Dec 2026. The view the question names
 * holds cancellations from 1 September to 22 December 2022, and its drafted model prefers the Flight table. The
 * forecast read the Flight table cut at today's date and answered "The data holds no cancelled flights before
 * 2026-12-05", though its query had returned rows.
 *
 * The host now keeps the view the question named (B17, above), and the series ends where the data does, also when
 * the check of how far the data runs fails (B21).
 */
describe('B21 end to end: the re-test\'s forecast reads the view it names, up to where its data ends', () => {
  const QUESTION = 'Forecast daily cancelled flights in Flights live for the next 7 days.';
  const TODAY = new Date('2026-12-05T12:00:00Z');
  const project: Project = {
    manifest: {
      sources: { flight_history: source('flight_history'), flights_live: source('flights_live') },
      dbtProvenance: { nodes: { 'model.flight_history': { relation: 'aa_flights.flight_history' }, 'model.flights_live': { relation: 'aa_flights.flights_live' } } },
      modeling: { entities: {
        flight_history: { dbtUniqueId: 'model.flight_history', status: 'draft' },
        flights_live: { dbtUniqueId: 'model.flights_live', status: 'draft', useInstead: { entity: 'flight_history', reason: 'it holds every year' } },
      } },
    },
    tables: ['flight_history', 'flights_live'],
  };
  /** Cancelled flights per day on the view, 1 September to 22 December 2022: a weekly pattern and a little wander. */
  const cancelledOn = (at: number) => 300 + [40, -30, 20, 10, 50, -60, 30][new Date(at).getUTCDay()]! + Math.round(12 * Math.sin((at / 86_400_000) * 2.3));
  const viewRows = (sql: string): Array<Record<string, unknown>> => {
    const monthly = /DATE_TRUNC\('month'/.test(sql);
    const window = /flight_date >= DATE '(\d{4}-\d{2}-\d{2})' AND flight_date < DATE '(\d{4}-\d{2}-\d{2})'/.exec(sql);
    const totals = new Map<string, number>();
    for (let at = Date.UTC(2022, 8, 1); at < Date.UTC(2022, 11, 23); at += 86_400_000) {
      const day = new Date(at).toISOString().slice(0, 10);
      if (window && (day < window[1]! || day >= window[2]!)) continue;
      const key = monthly ? `${day.slice(0, 7)}-01` : day;
      totals.set(key, (totals.get(key) ?? 0) + cancelledOn(at));
    }
    return [...totals.entries()].map(([period, cancelled]) => ({ period, cancelled }));
  };
  /**
   * The AI's statement for each reading: by the reading's grain, over its window when it has one, on the view. With
   * `monthsOn`, a reading by month (the first read of the check of how far the data runs) is written on that table.
   */
  const statementFor = (prompt: string, monthsOn = 'flights_live'): string => {
    const intent = JSON.parse(/^INTENT: (\{.*\})$/m.exec(prompt)![1]!) as { time?: { grain?: string; window?: { start: string; end: string } } };
    const monthly = intent.time?.grain === 'month';
    const window = intent.time?.window;
    return `SELECT ${monthly ? "DATE_TRUNC('month', flight_date)" : 'flight_date'} AS period, SUM(cancelled) AS cancelled FROM aa_flights.${monthly ? monthsOn : 'flights_live'}${window ? ` WHERE flight_date >= DATE '${window.start}' AND flight_date < DATE '${window.end}'` : ''} GROUP BY 1`;
  };
  /** The forecast's reading of the question: the view's cancelled flights by day. */
  const daily = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'CANCELLED by day over all periods.',
    measures: [{ ref: fieldOf(vocabulary, 'cancelled'), aggregation: 'sum' }],
    groupBy: [{ ref: fieldOf(vocabulary, 'flight_date'), role: 'time', grain: 'day' }],
    display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
  } as AnalyticalIntentV1);

  async function forecast(how: { freshnessFails?: boolean } = {}) {
    let vocabulary: VocabularyIndex | undefined;
    let prompts: string[] = [];
    // The check of how far the data runs reads by month first. In the re-test its AI-written SQL failed; here the AI
    // writes it on the Flight table, the table the view's drafted model prefers, and the host refuses it (B17).
    const opened = fixture(() => statementFor(prompts.at(-1)!, how.freshnessFails ? 'flight_history' : undefined), () => JSON.stringify(daily(vocabulary!)), {
      ...project,
      probe: (sql) => (/\bFROM aa_flights\.flights_live\b/.test(sql) ? viewRows(sql) : []),
    });
    prompts = opened.draftPrompts;
    const scoped = await opened.host.openScope(context(QUESTION));
    if (!('scope' in scoped)) throw new Error('the scope should open');
    vocabulary = scoped.scope.vocabulary();
    const executor = createInvestigationExecutor({ host: opened.host, loadRun: async () => undefined, advancedAnalytics: true, now: () => TODAY });
    const steps: string[] = [];
    const result = await executor({ ...context(QUESTION), emit: (event: { message: string }) => { steps.push(event.message); }, request: { question: QUESTION, requestedMode: 'ask' } as AgentRunRequest });
    const reads = opened.statements.filter((sql) => !sql.includes('information_schema'));
    return { result, reads, steps };
  }

  it('the forecast reads only the view, finds where its data ends, and forecasts the next day from its rows', async () => {
    const { result, reads } = await forecast();
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) expect(sql).toMatch(/\bFROM aa_flights\.flights_live\b/);
    expect(reads.join('\n')).not.toContain('2026-');
    // The check finds the view's last row on 22 December, so that day is complete and the forecast starts the next.
    expect(result.answer).toMatch(/^Cancelled in 2022-12-23: about \d/);
    expect(result.answer).not.toMatch(/holds no/);
  });

  it('when the check of how far the data runs fails, the series reads every day of the view and still forecasts from its rows', async () => {
    const { result, reads, steps } = await forecast({ freshnessFails: true });
    expect(steps).toContain('Could not read how far the data runs, so the current period is left out');
    // Only the series read ran, on the view, by day, with no window (before B21 it was cut at today's date, and the
    // view's 2022 rows fell outside it). The check's statements on the Flight table were refused, never run.
    expect(reads).toEqual([expect.stringMatching(/^SELECT flight_date AS period, SUM\(cancelled\) AS cancelled FROM aa_flights\.flights_live GROUP BY 1/)]);
    expect(reads.join('\n')).not.toContain('2026-');
    // With no known end, the latest day returned (22 December) is left out as still filling in, and forecast.
    expect(result.answer).toMatch(/^Cancelled in 2022-12-22: about \d/);
    expect(result.answer).not.toMatch(/holds no|2026-12-05/);
  });
});

/**
 * B24 end to end: the second re-test asked the same question with an imported governed metric "Cancelled flights" on
 * the Flight table (the case B21's test above does not have). The reading settled on that metric, so the forecast read
 * the Flight table, not the view the question names, and refused for its months with no row.
 *
 * A series question that names a table holding the metric's column and date now reads that table: the view's column,
 * by the view's date, AI-generated, with both facts said. A metric the view cannot be read for (a count of a constant
 * 1 per flight) keeps the governed metric.
 */
describe('B24 end to end: an imported governed metric on another table does not take the view the question names', () => {
  const QUESTION = 'Forecast daily cancelled flights in Flights live for the next 7 days.';
  const TODAY = new Date('2026-12-06T12:00:00Z');
  const roots: string[] = [];
  afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
  /** A project with the view, the Flight table, and two imported governed metrics defined on the Flight table. */
  function project(): Project {
    const root = mkdtempSync(join(tmpdir(), 'zlens-named-table-'));
    roots.push(root);
    mkdirSync(join(root, 'semantic-layer', 'cubes'), { recursive: true });
    mkdirSync(join(root, 'semantic-layer', 'metrics'), { recursive: true });
    writeFileSync(join(root, 'semantic-layer', 'cubes', 'flight_history.yaml'), [
      'name: flight_history', 'label: Flight history', 'table: aa_flights.flight_history', 'sql: SELECT * FROM aa_flights.flight_history',
      'measures:',
      '  - { name: cancelled_flights, label: Cancelled flights, sql: SUM(cancelled), type: sum, aggregation: sum, agg_time_dimension: flight_date }',
      '  - { name: flight_count, label: Flight count, sql: SUM(1), type: sum, aggregation: sum, agg_time_dimension: flight_date }',
      'dimensions:', '  - { name: airline_code, label: Airline, sql: airline_code, type: string }',
      'time_dimensions:', '  - { name: flight_date, label: Flight date, sql: flight_date, granularities: [day, week, month], primary_time: true }', '',
    ].join('\n'));
    writeFileSync(join(root, 'semantic-layer', 'metrics', 'flight_ops.yaml'), [
      'metrics:',
      '  - { name: cancelled_flights, label: Cancelled flights, cube: flight_history, table: aa_flights.flight_history, sql: SUM(cancelled), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: cancelled_flights }, agg_time_dimension: flight_date }',
      '  - { name: flight_count, label: Flight count, cube: flight_history, table: aa_flights.flight_history, sql: SUM(1), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: flight_count }, agg_time_dimension: flight_date }', '',
    ].join('\n'));
    return {
      root,
      semanticLayer: resolveSemanticLayer({ provider: 'dql', path: 'semantic-layer' } as never, root),
      manifest: {
        sources: { flight_history: source('flight_history'), flights_live: source('flights_live') },
        dbtProvenance: { nodes: { 'model.flight_history': { relation: 'aa_flights.flight_history' }, 'model.flights_live': { relation: 'aa_flights.flights_live' } } },
        modeling: { entities: {
          flight_history: { dbtUniqueId: 'model.flight_history', status: 'draft' },
          flights_live: { dbtUniqueId: 'model.flights_live', status: 'draft', useInstead: { entity: 'flight_history', reason: 'it holds every year' } },
        } },
      },
      tables: ['flight_history', 'flights_live'],
    };
  }
  /** Cancelled flights per day: on the view 1 September to 22 December 2022 (the view holds no 2021 rows). */
  const cancelledOn = (at: number) => 300 + [40, -30, 20, 10, 50, -60, 30][new Date(at).getUTCDay()]! + Math.round(12 * Math.sin((at / 86_400_000) * 2.3));
  const VIEW_DAYS: Array<[number, number]> = [[Date.UTC(2022, 8, 1), Date.UTC(2022, 11, 23)]];
  /** The Flight table, as in the re-test: December 2021, then November and December 2022, nothing between. */
  const TABLE_DAYS: Array<[number, number]> = [[Date.UTC(2021, 11, 1), Date.UTC(2022, 0, 1)], [Date.UTC(2022, 10, 1), Date.UTC(2022, 11, 23)]];
  /**
   * The rows for a statement, by day or month, within its window: the view's for the AI's statement, the Flight
   * table's for the governed metric's compiled one (its columns named as compiled: the date by its grain, the metric).
   */
  const rowsFor = (viewDays: Array<[number, number]>) => (sql: string): Array<Record<string, unknown>> => {
    const onView = /\bFROM aa_flights\.flights_live\b/.test(sql);
    // The Flight table, as the imported metric compiles it too (ANALYTICS.AA_FLIGHTS.FLIGHT_HISTORY).
    if (!onView && !/\baa_flights\.flight_history\b/i.test(sql)) return [];
    const monthly = /DATE_TRUNC\('month'/i.test(sql);
    const from = /flight_date\s*>=\s*(?:DATE\s*)?'(\d{4}-\d{2}-\d{2})/i.exec(sql)?.[1];
    const until = /flight_date\s*<\s*(?:DATE\s*)?'(\d{4}-\d{2}-\d{2})/i.exec(sql)?.[1];
    const periodKey = onView ? 'period' : /\bAS\s+(flight_date_\w+)/i.exec(sql)?.[1] ?? 'period';
    const valueKey = onView ? 'cancelled' : /\bAS\s+(cancelled_flights|flight_count)\b/i.exec(sql)?.[1] ?? 'cancelled';
    const totals = new Map<string, number>();
    for (const [start, end] of onView ? viewDays : TABLE_DAYS) {
      for (let at = start; at < end; at += 86_400_000) {
        const day = new Date(at).toISOString().slice(0, 10);
        if ((from && day < from) || (until && day >= until)) continue;
        const key = monthly ? `${day.slice(0, 7)}-01` : day;
        totals.set(key, (totals.get(key) ?? 0) + (valueKey === 'flight_count' ? 2_500 + cancelledOn(at) : cancelledOn(at)));
      }
    }
    return [...totals.entries()].map(([period, value]) => ({ [periodKey]: period, [valueKey]: value }));
  };
  /** The AI's statement for a reading of the view's column: by its grain, over its window when it has one. */
  const statementFor = (prompt: string): string => {
    const intent = JSON.parse(/^INTENT: (\{.*\})$/m.exec(prompt)![1]!) as { time?: { grain?: string; window?: { start: string; end: string } } };
    const monthly = intent.time?.grain === 'month';
    const window = intent.time?.window;
    return `SELECT ${monthly ? "DATE_TRUNC('month', flight_date)" : 'flight_date'} AS period, SUM(cancelled) AS cancelled FROM aa_flights.flights_live${window ? ` WHERE flight_date >= DATE '${window.start}' AND flight_date < DATE '${window.end}'` : ''} GROUP BY 1`;
  };
  /** The reading settles on the imported governed metric, by its own date (as in the re-test). */
  const onTheMetric = (metric: string) => (vocabulary: VocabularyIndex): AnalyticalIntentV1 => {
    const ref = vocabulary.entries.find((entry) => entry.kind === 'metric' && entry.name === metric)!.ref;
    const date = vocabulary.entries.find((entry) => entry.kind === 'dimension' && entry.name === 'flight_date')!.ref;
    return {
      version: 1, kind: 'analytics', reading: `${metric} by day over all periods.`, measures: [{ ref }], groupBy: [{ ref: date, role: 'time', grain: 'day' }],
      display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend', time: { ref: date, grain: 'day' },
    } as AnalyticalIntentV1;
  };

  /**
   * Snowflake re-test 3: the governed metric comes from the semantic view FLIGHT_OPS, imported as the app imports it.
   * Its metric sums a fact (`SUM(flights.cancelled_flag)`), and the fact is `factExpression` on the Flight table.
   */
  async function importedProject(factExpression: string): Promise<Project> {
    const root = mkdtempSync(join(tmpdir(), 'zlens-named-table-view-'));
    roots.push(root);
    const row = (object_kind: string, object_name: string, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
    const DESC = [
      row('TABLE', 'FLIGHTS', null, 'BASE_TABLE_DATABASE_NAME', 'ANALYTICS'),
      row('TABLE', 'FLIGHTS', null, 'BASE_TABLE_SCHEMA_NAME', 'AA_FLIGHTS'),
      row('TABLE', 'FLIGHTS', null, 'BASE_TABLE_NAME', 'FLIGHT_HISTORY'),
      row('TABLE', 'FLIGHTS', null, 'PRIMARY_KEY', '["FLIGHT_ID"]'),
      row('FACT', 'CANCELLED_FLAG', 'FLIGHTS', 'TABLE', 'FLIGHTS'),
      row('FACT', 'CANCELLED_FLAG', 'FLIGHTS', 'EXPRESSION', factExpression),
      row('FACT', 'CANCELLED_FLAG', 'FLIGHTS', 'DATA_TYPE', 'NUMBER(3,0)'),
      row('DIMENSION', 'FLIGHT_DATE', 'FLIGHTS', 'EXPRESSION', 'FLIGHT_DATE'),
      row('DIMENSION', 'FLIGHT_DATE', 'FLIGHTS', 'DATA_TYPE', 'DATE'),
      row('METRIC', 'CANCELLED_FLIGHTS', 'FLIGHTS', 'EXPRESSION', 'SUM(flights.cancelled_flag)'),
      row('METRIC', 'CANCELLED_FLIGHTS', 'FLIGHTS', 'SYNONYMS', '["cancellations"]'),
    ];
    await importSemanticViews({
      projectRoot: root, views: [{ database: 'ANALYTICS', schema: 'AA_FLIGHTS', name: 'FLIGHT_OPS' }],
      executeQuery: async (sql) => {
        if (sql.startsWith('DESC SEMANTIC VIEW')) return { rows: DESC };
        if (sql.startsWith('SELECT SYSTEM$READ_YAML')) return { rows: [{ VIEW_YAML: 'name: FLIGHT_OPS\ntables: []\n' }] };
        if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) return { rows: [] };
        throw new Error(`unexpected: ${sql}`);
      },
    });
    // The same tables as `project()`, with the imported semantic layer in place of the modeled one.
    return { ...project(), root, semanticLayer: resolveSemanticLayer({ provider: 'dql', path: 'semantic-layer' } as never, root) };
  }

  async function forecast(question: string, metric: string, viewDays: Array<[number, number]> = VIEW_DAYS, setup: { project?: Project; prior?: (vocabulary: VocabularyIndex) => AnalyticalIntentV1; reading?: (vocabulary: VocabularyIndex) => AnalyticalIntentV1 } = {}) {
    let vocabulary: VocabularyIndex | undefined;
    let prompts: string[] = [];
    const chosen: Project = { ...(setup.project ?? project()), probe: rowsFor(viewDays) };
    const read = () => {
      const intent = (setup.reading ?? onTheMetric(metric))(vocabulary!);
      // A new question in the chat: the reading lets go of the earlier one's fields, and says so, as the AI does.
      for (const ref of [...(chosen.prior?.intent.measures.map((measure) => measure.ref) ?? []), ...(chosen.prior?.intent.groupBy.map((group) => group.ref) ?? [])]) {
        intent.provenance[ref] = 'removed:a new question about another measure';
      }
      return JSON.stringify(intent);
    };
    const opened = fixture(() => statementFor(prompts.at(-1)!), read, chosen);
    prompts = opened.draftPrompts;
    const scoped = await opened.host.openScope(context(question));
    if (!('scope' in scoped)) throw new Error('the scope should open');
    vocabulary = scoped.scope.vocabulary();
    // The second question of a chat: the thread's earlier turn is there for the reading (B21).
    if (setup.prior) chosen.prior = { intent: setup.prior(vocabulary), executed: true };
    const ledger: ForecastLedgerEntryV1[] = [];
    const recipesAskedFor: string[] = [];
    const executor = createInvestigationExecutor({
      host: opened.host, loadRun: async () => undefined, advancedAnalytics: true, now: () => TODAY,
      forecastLedger: { entries: () => [], record: (entries) => { ledger.push(...entries); } },
      analysisRecords: { recipeFor: () => undefined, signedFindingFor: () => undefined, forecastRecipeFor: (ref) => { recipesAskedFor.push(ref); return undefined; } },
    });
    const result = await executor({ ...context(question), request: { question, requestedMode: 'ask', ...(setup.prior ? { threadId: 'thread:named-table' } : {}) } as AgentRunRequest });
    const reads = opened.statements.filter((sql) => !sql.includes('information_schema'));
    return { result, reads, ledger, recipesAskedFor, vocabulary };
  }

  it('the re-test\'s question reads the view\'s column, forecasts from the view\'s rows, is AI-generated, and says both facts', async () => {
    const { result, reads, ledger, recipesAskedFor, vocabulary } = await forecast(QUESTION, 'cancelled_flights');
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) expect(sql).toMatch(/\bFROM aa_flights\.flights_live\b/);
    expect(result.trustState).toBe('review_required');
    expect(result.answer).toMatch(/^Cancelled in 2022-12-23: about \d/);
    expect(result.answer).toContain('This reads cancelled in flights live, the table the question names. The governed metric Cancelled flights is defined on flight history.');
    expect(result.answer).not.toMatch(/inside the series have no value|holds no/);
    const title = result.artifacts?.[0]?.title;
    expect(title).toBeTruthy();
    expect(String(title)).not.toMatch(/Cancelled flights/);
    // What is kept is keyed by the view's column, never by the governed metric.
    const viewColumn = vocabulary!.entries.find((entry) => entry.kind === 'column' && entry.name === 'cancelled' && /flights_live$/.test(entry.physical?.relation ?? ''))!.ref;
    expect(ledger.length).toBeGreaterThan(0);
    for (const entry of ledger) expect(entry.metric.ref).toBe(viewColumn);
    expect(recipesAskedFor).toEqual([viewColumn]);
    const reading = result.askPipelineReceipt?.intent;
    expect(reading?.measures.map((measure) => measure.ref)).toEqual([viewColumn]);
    expect(reading?.reading).toBe('Cancelled in flights live by day.');
    expect(JSON.stringify(reading)).not.toContain('cancelled_flights');
  });

  /** How many times a sentence is said in an answer. */
  const times = (text: string | undefined, sentence: string) => (text ?? '').split(sentence).length - 1;
  const HISTORY_START = 'The history starts on 2022-11-01: the 304 days before it have no rows.';

  it('flight_count, the sum of a constant 1, keeps the governed metric and B20\'s sentence, and forecasts from after the Flight table\'s long gap', async () => {
    const { result, reads } = await forecast('How many flights will there be each day over the next 7 days in Flights live?', 'flight_count');
    expect(reads.some((sql) => /\bflights_live\b/.test(sql))).toBe(false);
    // The Flight table skips January to October 2022: the forecast reads 1 November onwards and says so (main refused
    // it: "304 days inside the series have no value"). B20's sentence and the history start are each said once.
    expect(result.answer).toBe([
      'Flight count in 2022-12-23: about 2,740 (most likely between 2,730 and 2,750, an 80% range); 2022-12-24: about 2,830 (most likely between 2,820 and 2,850, an 80% range); 2022-12-25: about 2,840 (most likely between 2,830 and 2,850, an 80% range); 2022-12-26: about 2,770 (most likely between 2,760 and 2,790, an 80% range); 2022-12-27: about 2,820 (most likely between 2,800 and 2,830, an 80% range); 2022-12-28: about 2,810 (most likely between 2,800 and 2,830, an 80% range); 2022-12-29: about 2,850 (most likely between 2,840 and 2,860, an 80% range). In 149 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 0.3% on average, against 0.5% for the same period last season. The history starts on 2022-11-01: the 304 days before it have no rows.',
      'Flight count is defined on flight history, not on flights live, which the question names, so this reads flight history.',
      'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
    ].join('\n\n'));
    expect(times(result.answer, 'Flight count is defined on flight history')).toBe(1);
    expect(times(result.answer, HISTORY_START)).toBe(1);
  });

  it('B24 and the long-gap rule together: the view the question names, with a long gap of its own, is read after it, and both facts are said once each', async () => {
    // The view as the Flight table is: December 2021, then November and December 2022.
    const { result, reads } = await forecast(QUESTION, 'cancelled_flights', TABLE_DAYS);
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) expect(sql).toMatch(/\bFROM aa_flights\.flights_live\b/);
    expect(result.trustState).toBe('review_required');
    expect(result.answer).toBe([
      'Cancelled in 2022-12-23: about 240 (most likely between 230 and 250, an 80% range); 2022-12-24: about 330 (most likely between 320 and 350, an 80% range); 2022-12-25: about 340 (most likely between 330 and 350, an 80% range); 2022-12-26: about 270 (most likely between 260 and 290, an 80% range); 2022-12-27: about 320 (most likely between 300 and 330, an 80% range); 2022-12-28: about 310 (most likely between 300 and 330, an 80% range); 2022-12-29: about 350 (most likely between 340 and 360, an 80% range). In 149 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 3% on average, against 4.8% for the same period last season. The history starts on 2022-11-01: the 304 days before it have no rows.',
      'This reads cancelled in flights live, the table the question names. The governed metric Cancelled flights is defined on flight history.',
      'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
    ].join('\n\n'));
    expect(times(result.answer, 'This reads cancelled in flights live, the table the question names.')).toBe(1);
    expect(times(result.answer, 'The governed metric Cancelled flights is defined on flight history.')).toBe(1);
    expect(times(result.answer, HISTORY_START)).toBe(1);
  });

  /** The chat's earlier question: a daily forecast of another measure (re-test 3 asked a daily retail forecast first). */
  const earlierAnswer = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Flights by day.', measures: [{ ref: fieldOf(vocabulary, 'airline_code', 'flight_history'), aggregation: 'count' }],
    groupBy: [{ ref: fieldOf(vocabulary, 'flight_date', 'flight_history'), role: 'time', grain: 'day' }], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
    time: { ref: fieldOf(vocabulary, 'flight_date', 'flight_history'), grain: 'day' },
  } as AnalyticalIntentV1);

  it('re-test 3: a metric imported from a Snowflake semantic view, over a fact that is the column CANCELLED, reads the view the question names, also as the second question of a chat (B21)', async () => {
    // The import binds the metric as the sum of "(CANCELLED)": the fact, in brackets. Main read the Flight table here.
    const said = [
      'Cancelled in 2022-12-23: about 240 (most likely between 230 and 250, an 80% range); 2022-12-24: about 330 (most likely between 320 and 340, an 80% range); 2022-12-25: about 340 (most likely between 330 and 350, an 80% range); 2022-12-26: about 270 (most likely between 260 and 280, an 80% range); 2022-12-27: about 320 (most likely between 310 and 330, an 80% range); 2022-12-28: about 310 (most likely between 300 and 320, an 80% range); 2022-12-29: about 350 (most likely between 340 and 360, an 80% range). In 159 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 2.8% on average, against 4.8% for the same period last season.',
      'This reads cancelled in flights live, the table the question names. The governed metric Cancelled flights is defined on flight history.',
      'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
    ].join('\n\n');
    for (const prior of [undefined, earlierAnswer]) {
      const { result, reads } = await forecast(QUESTION, 'cancelled_flights', VIEW_DAYS, { project: await importedProject('CANCELLED'), ...(prior ? { prior } : {}) });
      expect(reads.length).toBeGreaterThan(0);
      for (const sql of reads) expect(sql).toMatch(/\bFROM aa_flights\.flights_live\b/);
      expect(result.trustState).toBe('review_required');
      expect(result.answer).toBe(said);
    }
  });

  /** Snowflake re-test 4, a new chat: the reading settles on the view's column itself, by the view's date. */
  const onTheViewDaily = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Cancelled in flights live by day.', measures: [{ ref: onTheView(vocabulary, 'cancelled'), aggregation: 'sum' }],
    groupBy: [{ ref: onTheView(vocabulary, 'flight_date'), role: 'time', grain: 'day' }], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
    time: { ref: onTheView(vocabulary, 'flight_date'), grain: 'day' },
  } as AnalyticalIntentV1);

  it('B41: a reading on the view\'s column itself (a new chat) gives the same answer as one on the governed metric, with both facts said once', async () => {
    for (const make of [() => project(), () => importedProject('CANCELLED')]) {
      const onTheMetricRoute = await forecast(QUESTION, 'cancelled_flights', VIEW_DAYS, { project: await make() });
      const { result, reads } = await forecast(QUESTION, 'cancelled_flights', VIEW_DAYS, { project: await make(), reading: onTheViewDaily });
      expect(reads.length).toBeGreaterThan(0);
      for (const sql of reads) expect(sql).toMatch(/\bFROM aa_flights\.flights_live\b/);
      expect(result.trustState).toBe('review_required');
      expect(times(result.answer, 'This reads cancelled in flights live, the table the question names. The governed metric Cancelled flights is defined on flight history.')).toBe(1);
      expect(result.answer).toBe(onTheMetricRoute.result.answer);
    }
  });

  it('a metric imported over a fact that is not one plain column keeps the governed metric, with B20\'s sentence', async () => {
    const { result, reads } = await forecast(QUESTION, 'cancelled_flights', VIEW_DAYS, { project: await importedProject('CASE WHEN CANCELLED = 1 THEN 1 ELSE 0 END') });
    expect(reads.some((sql) => /\bflights_live\b/.test(sql))).toBe(false);
    // As main reads the Flight table for every imported metric over a fact: from after its long gap, with B20's sentence.
    expect(result.answer).toBe([
      'Cancelled flights in 2022-12-23: about 240 (most likely between 230 and 250, an 80% range); 2022-12-24: about 330 (most likely between 320 and 350, an 80% range); 2022-12-25: about 340 (most likely between 330 and 350, an 80% range); 2022-12-26: about 270 (most likely between 260 and 290, an 80% range); 2022-12-27: about 320 (most likely between 300 and 330, an 80% range); 2022-12-28: about 310 (most likely between 300 and 330, an 80% range); 2022-12-29: about 350 (most likely between 340 and 360, an 80% range). In 149 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 3% on average, against 4.8% for the same period last season. The history starts on 2022-11-01: the 304 days before it have no rows.',
      'Cancelled flights is defined on flight history, not on flights live, which the question names, so this reads flight history.',
      'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
    ].join('\n\n'));
  });
});

/**
 * B28 end to end: a public ERP sample holds orders every day from 30 May 2022 to 29 June 2025. "Since when have orders
 * per day been higher?" and "Forecast orders per day for the next 7 days" were refused: "The history of Orders has more
 * days than one query returns, so it was not read in full." The history's reading said "by day up to 2025-06-29", and
 * the AI-written statement bounded only the end. The drafter here writes its statement from the words it is given, as
 * the AI did; the stated-values check, the row cap and the series are the app's own.
 */
describe('B28 end to end: about three years of days answer from the last 400, read bounded on both sides', () => {
  const TODAY = new Date('2026-12-08T12:00:00Z');
  const ERP_COLUMNS = { order_date: { name: 'order_date', type: 'date' }, sales_order_id: { name: 'sales_order_id', type: 'integer' } };
  const erpSource = { name: 'sales_lines', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.sales_lines', schema: 'erp', columns: ERP_COLUMNS } };
  const project: Project = { manifest: { sources: { sales_lines: erpSource } }, tables: ['sales_lines'], schema: 'erp', columns: { sales_lines: ERP_COLUMNS } };
  /** Orders a day: about 18 until 28 June 2024, about 45 from 29 June 2024. */
  const ordersOn = (day: string) => {
    const at = Date.parse(`${day}T00:00:00Z`);
    return (day >= '2024-06-29' ? 45 : 18) + [3, -4, 1, 5, -2, 0, -3][new Date(at).getUTCDay()]! + Math.round(4 * Math.sin((at / 86_400_000) * 2.3));
  };
  /** The statement for the words the drafter is given, bounded as they say: "from A to B", "up to B", or not at all. */
  const fromTheWords = (prompt: string): string => {
    const question = /^QUESTION: (.*)$/m.exec(prompt)![1]!;
    const monthly = / by month /.test(question);
    const both = / from (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\.$/.exec(question);
    const end = / up to (\d{4}-\d{2}-\d{2})\.$/.exec(question);
    const where = both ? ` WHERE order_date >= '${both[1]}' AND order_date <= '${both[2]}'` : end ? ` WHERE order_date <= '${end[1]}'` : '';
    return `SELECT ${monthly ? "DATE_TRUNC('month', order_date)" : 'order_date'} AS period, COUNT(DISTINCT sales_order_id) AS orders FROM erp.sales_lines${where} GROUP BY 1 ORDER BY 1`;
  };
  /** The warehouse: the statement's days, oldest first, by day or month. */
  const rowsOf = (sql: string): Array<Record<string, unknown>> => {
    if (!/\bFROM erp\.sales_lines\b/.test(sql)) return [];
    const from = /order_date >= '(\d{4}-\d{2}-\d{2})'/.exec(sql)?.[1];
    const through = /order_date <= '(\d{4}-\d{2}-\d{2})'/.exec(sql)?.[1];
    const monthly = /DATE_TRUNC\('month'/.test(sql);
    const totals = new Map<string, number>();
    for (let at = Date.UTC(2022, 4, 30); at < Date.UTC(2025, 5, 30); at += 86_400_000) {
      const day = new Date(at).toISOString().slice(0, 10);
      if ((from && day < from) || (through && day > through)) continue;
      const key = monthly ? `${day.slice(0, 7)}-01` : day;
      totals.set(key, (totals.get(key) ?? 0) + ordersOn(day));
    }
    return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, orders]) => ({ period, orders }));
  };
  const daily = (vocabulary: VocabularyIndex): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Orders per day.',
    measures: [{ ref: fieldOf(vocabulary, 'sales_order_id', 'sales_lines'), aggregation: 'count_distinct', alias: 'Orders' }],
    groupBy: [{ ref: fieldOf(vocabulary, 'order_date', 'sales_lines'), role: 'time', grain: 'day' }],
    display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
  } as AnalyticalIntentV1);

  async function ask(question: string) {
    let vocabulary: VocabularyIndex | undefined;
    let prompts: string[] = [];
    const opened = fixture(() => fromTheWords(prompts.at(-1)!), () => JSON.stringify(daily(vocabulary!)), { ...project, probe: rowsOf });
    prompts = opened.draftPrompts;
    const scoped = await opened.host.openScope(context(question));
    if (!('scope' in scoped)) throw new Error('the scope should open');
    vocabulary = scoped.scope.vocabulary();
    const executor = createInvestigationExecutor({ host: opened.host, loadRun: async () => undefined, advancedAnalytics: true, now: () => TODAY });
    const result = await executor({ ...context(question), request: { question, requestedMode: 'ask' } as AgentRunRequest });
    const reads = opened.statements.filter((sql) => !sql.includes('information_schema'));
    return { result, reads, prompts };
  }

  it('since when and forecast read the 400 days from 2024-05-26 to 2025-06-29, and answer', async () => {
    const answers: Record<string, string> = {
      'Since when have orders per day been higher?': [
        'The level of sales order id shifted up around 2024-07-05, by about 23: 5.4 times the typical noise of about 4.',
        'A step this size stands out from the period-to-period noise; the test is set so that pure noise shows a step about once in 100 series.',
      ].join('\n\n'),
      'Forecast orders per day for the next 7 days.': [
        'Sales order id in 2025-06-30: about 41 (most likely between 37 and 46, an 80% range); 2025-07-01: about 46 (most likely between 42 and 50, an 80% range); 2025-07-02: about 50 (most likely between 46 and 54, an 80% range); 2025-07-03: about 43 (most likely between 39 and 48, an 80% range); 2025-07-04: about 45 (most likely between 41 and 49, an 80% range); 2025-07-05: about 42 (most likely between 38 and 46, an 80% range); 2025-07-06: about 48 (most likely between 44 and 53, an 80% range). In 164 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 6% on average, against 11.2% for the same period last season.',
        'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
      ].join('\n\n'),
    };
    for (const [question, said] of Object.entries(answers)) {
      const { result, reads, prompts } = await ask(question);
      // The history's words name both ends, so the statement bounds both: 400 rows, under the cap of one query.
      expect(prompts.map((prompt) => /^QUESTION: (.*)$/m.exec(prompt)?.[1]).at(-1)).toBe('sales order id by day from 2024-05-26 to 2025-06-29.');
      expect(reads.at(-1)!.replace(/\s+/g, ' ')).toBe("SELECT order_date AS period, COUNT(DISTINCT sales_order_id) AS orders FROM erp.sales_lines WHERE order_date >= '2024-05-26' AND order_date <= '2025-06-29' GROUP BY 1 ORDER BY 1 LIMIT 501");
      expect(result.answer).toBe(said);
    }
  });
});

/**
 * B34 end to end: a public ERP sample. "Forecast online orders per day for the next 7 days" was read with the filter
 * "online order flag is true", a flag on the order header table. The AI-written statements read the sales lines
 * alone, so the answer counted every order, and nothing said so. The drafter here writes its statement as the AI did:
 * it joins the header and applies the flag only when its words ask for the filter (`asks`), or when it is sent back
 * for it (`sentBack`); `never` never does. The host, the checks, the row cap and the series code are the app's own.
 */
describe('B34 end to end: a series question keeps the question\'s filter, or says it could not', () => {
  const TODAY = new Date('2026-12-09T12:00:00Z');
  const LINES = { order_date: { name: 'order_date', type: 'date' }, sales_order_id: { name: 'sales_order_id', type: 'integer' }, channel: { name: 'channel', type: 'varchar' } };
  const HEADER = { sales_order_id: { name: 'sales_order_id', type: 'integer' }, online_order_flag: { name: 'online_order_flag', type: 'boolean' } };
  const erpSource = (name: string, columns: object) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'erp', columns } });
  const project: Project = {
    manifest: { sources: { sales_lines: erpSource('sales_lines', LINES), sales_order_header: erpSource('sales_order_header', HEADER) } },
    tables: ['sales_lines', 'sales_order_header'], schema: 'erp', columns: { sales_lines: LINES, sales_order_header: HEADER },
  };
  /** Online orders a day: about 18 until 28 June 2024, about 45 from 29 June 2024. Other orders: 60 every day. */
  const onlineOn = (day: string) => {
    const at = Date.parse(`${day}T00:00:00Z`);
    return (day >= '2024-06-29' ? 45 : 18) + [3, -4, 1, 5, -2, 0, -3][new Date(at).getUTCDay()]! + Math.round(4 * Math.sin((at / 86_400_000) * 2.3));
  };
  /** The warehouse: orders by day or month within the statement's dates, online only when it applies a filter for it. */
  const rowsOf = (sql: string): Array<Record<string, unknown>> => {
    if (/'Closed'/.test(sql)) throw new Error('Conversion Error: the warehouse could not run this statement');
    if (!/\bFROM erp\.sales_lines\b/i.test(sql)) return [];
    const online = /\bJOIN erp\.sales_order_header\b[\s\S]*\bonline_order_flag\b/i.test(sql) || /\bchannel\b\s*=\s*'Online'/i.test(sql);
    const from = /order_date >= '(\d{4}-\d{2}-\d{2})'/.exec(sql)?.[1];
    const through = /order_date <= '(\d{4}-\d{2}-\d{2})'/.exec(sql)?.[1];
    const monthly = /DATE_TRUNC\('month'/.test(sql);
    const totals = new Map<string, number>();
    for (let at = Date.UTC(2022, 4, 30); at < Date.UTC(2025, 5, 30); at += 86_400_000) {
      const day = new Date(at).toISOString().slice(0, 10);
      if ((from && day < from) || (through && day > through)) continue;
      const key = monthly ? `${day.slice(0, 7)}-01` : day;
      totals.set(key, (totals.get(key) ?? 0) + onlineOn(day) + (online ? 0 : 60));
    }
    return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, orders]) => ({ period, orders }));
  };
  type Drafter = 'asks' | 'sentBack' | 'never' | 'channel' | 'sentBackUnknown' | 'sentBackFails' | 'computed';
  /** The statement for a draft prompt, bounded as its words say; filtered as `how` says. */
  const statementFor = (prompt: string, how: Drafter): string => {
    const question = /^QUESTION: (.*)$/m.exec(prompt)![1]!;
    const sentBack = /WAREHOUSE ERROR: [^\n]*online_order_flag/i.test(prompt);
    const flag = (how === 'asks' && / where online order flag is true,/.test(question)) || (how !== 'never' && how !== 'channel' && sentBack);
    const both = / from (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\.$/.exec(question);
    const dates = both ? [`l.order_date >= '${both[1]}'`, `l.order_date <= '${both[2]}'`] : [];
    const where = [...dates, ...(flag ? ['h.online_order_flag'] : []), ...(flag && how === 'sentBackUnknown' ? ['h.no_such_column > 0'] : []), ...(flag && how === 'sentBackFails' ? ["l.channel <> 'Closed'"] : []), ...(how === 'channel' ? ["l.channel = 'Online'"] : []), ...(how === 'computed' ? ["CASE WHEN h.online_order_flag THEN 'Online' ELSE 'Store' END = 'Online'"] : [])];
    const period = / by month /.test(question) ? "DATE_TRUNC('month', l.order_date)" : 'l.order_date';
    const joined = flag || how === 'computed';
    return `SELECT ${period} AS period, COUNT(DISTINCT l.sales_order_id) AS orders FROM erp.sales_lines l${joined ? ' JOIN erp.sales_order_header h ON h.sales_order_id = l.sales_order_id' : ''}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} GROUP BY 1 ORDER BY 1`;
  };
  /** The question read as run 1 read it: orders per day, the online flag a restriction of the measure. */
  const online = (vocabulary: VocabularyIndex, how: Drafter): AnalyticalIntentV1 => ({
    version: 1, kind: 'analytics', reading: 'Online orders per day.',
    measures: [{
      ref: fieldOf(vocabulary, 'sales_order_id', 'sales_lines'), aggregation: 'count_distinct', alias: 'Orders',
      scope: [how === 'channel'
        ? { ref: fieldOf(vocabulary, 'channel', 'sales_lines'), op: 'eq', values: ['Online'], source: 'question' }
        : how === 'computed'
          ? { ref: vocabulary.entries.find((entry) => entry.kind === 'dimension' && entry.name === 'sales_channel')!.ref, op: 'eq', values: ['Online'], source: 'question' }
          : { ref: fieldOf(vocabulary, 'online_order_flag', 'sales_order_header'), op: 'eq', values: ['true'], source: 'question' }],
    }],
    groupBy: [{ ref: fieldOf(vocabulary, 'order_date', 'sales_lines'), role: 'time', grain: 'day' }],
    display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'trend',
  } as AnalyticalIntentV1);

  async function ask(question: string, how: Drafter, chosen: Project = project) {
    let vocabulary: VocabularyIndex | undefined;
    let prompts: string[] = [];
    const opened = fixture(() => statementFor(prompts.at(-1)!, how), () => JSON.stringify(online(vocabulary!, how)), { ...chosen, probe: rowsOf });
    prompts = opened.draftPrompts;
    const scoped = await opened.host.openScope(context(question));
    if (!('scope' in scoped)) throw new Error('the scope should open');
    vocabulary = scoped.scope.vocabulary();
    const executor = createInvestigationExecutor({ host: opened.host, loadRun: async () => undefined, advancedAnalytics: true, now: () => TODAY });
    const result = await executor({ ...context(question), request: { question, requestedMode: 'ask' } as AgentRunRequest });
    const reads = opened.statements.filter((sql) => !sql.includes('information_schema')).map((sql) => sql.replace(/\s+/g, ' '));
    return { result, reads, prompts };
  }

  const FORECAST = 'Forecast online orders per day for the next 7 days.';
  const SINCE = 'Since when have online orders per day been higher?';
  const UNUSUAL = 'Is the latest day of online orders unusual?';
  const KEPT = "Keeps the question's filter: online order flag is true.";
  const ASSUMES = 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.';
  /** The online forecast: about 41 to 50 a day. Every order would be about 60 more. */
  const ONLINE_FORECAST = 'Sales order id in 2025-06-30: about 41 (most likely between 37 and 46, an 80% range); 2025-07-01: about 46 (most likely between 42 and 50, an 80% range); 2025-07-02: about 50 (most likely between 46 and 54, an 80% range); 2025-07-03: about 43 (most likely between 39 and 48, an 80% range); 2025-07-04: about 45 (most likely between 41 and 49, an 80% range); 2025-07-05: about 42 (most likely between 38 and 46, an 80% range); 2025-07-06: about 48 (most likely between 44 and 53, an 80% range). In 164 of 182 past forecasts tested, the actual value fell inside a range this wide. This method missed by 6% on average, against 11.2% for the same period last season.';
  /** The statements that read the orders (not the host's key checks). */
  const orderReads = (reads: string[]) => reads.filter((sql) => /\bFROM erp\.sales_lines l\b/.test(sql));
  const FLAGGED = /\bJOIN erp\.sales_order_header h ON h\.sales_order_id = l\.sales_order_id WHERE .*\bh\.online_order_flag\b/;

  it('the readings ask for the flag on the header table, every statement applies it, and each answer says it was kept', async () => {
    const answers: Record<string, string> = {
      [FORECAST]: [ONLINE_FORECAST, KEPT, ASSUMES].join('\n\n'),
      [SINCE]: [
        'The level of sales order id shifted up around 2024-07-05, by about 23: 5.4 times the typical noise of about 4.',
        KEPT,
        'A step this size stands out from the period-to-period noise; the test is set so that pure noise shows a step about once in 100 series.',
      ].join('\n\n'),
      [UNUSUAL]: [
        'Sales order id in 2025-06-29 was 52, inside the range expected from the last 56 days (30 to 60, a 99% range). A range built this way held for 52 of the 52 earlier days checked.',
        KEPT,
      ].join('\n\n'),
    };
    for (const [question, said] of Object.entries(answers)) {
      const { result, reads, prompts } = await ask(question, 'asks');
      // Main asked for "sales order id by day from 2024-05-26 to 2025-06-29.", read the sales lines alone and
      // answered for every order (about 60 a day more), saying nothing about the filter.
      expect(prompts.map((prompt) => /^QUESTION: (.*)$/m.exec(prompt)?.[1])).toEqual([
        'sales order id where online order flag is true, by month over all periods.',
        'sales order id where online order flag is true, by day from 2025-05-01 to 2025-07-01.',
        'sales order id where online order flag is true, by day from 2024-05-26 to 2025-06-29.',
      ]);
      expect(orderReads(reads)).toHaveLength(3);
      for (const sql of orderReads(reads)) expect(sql).toMatch(FLAGGED);
      expect(result.answer).toBe(said);
    }
  });

  it('a statement that leaves the flag out is sent back once, and the redraft that applies it answers', async () => {
    const { result, reads, prompts } = await ask(FORECAST, 'sentBack');
    // Each read was drafted twice: the first statement read the sales lines alone and was not run.
    expect(prompts).toHaveLength(6);
    for (const prompt of prompts.filter((_prompt, index) => index % 2 === 1)) {
      expect(prompt).toContain("WAREHOUSE ERROR: the statement does not apply the reading's filter online_order_flag is true");
    }
    expect(orderReads(reads)).toHaveLength(3);
    for (const sql of orderReads(reads)) expect(sql).toMatch(FLAGGED);
    expect(result.answer).toBe([ONLINE_FORECAST, KEPT, ASSUMES].join('\n\n'));
  });

  it('a statement that never applies the flag is not run, and each answer names the filter it could not keep', async () => {
    for (const question of [FORECAST, SINCE, UNUSUAL]) {
      const { result, reads } = await ask(question, 'never');
      // Main ran these statements and answered for every order as if they were online orders.
      expect(orderReads(reads)).toEqual([]);
      expect(result.answer).toBe("The history of sales order id was not read: the SQL the AI wrote did not apply the question's filter (online order flag is true), so it was not run.");
    }
  });

  /** One series read run through Ask's own pipeline, as the series program runs it. */
  async function oneRead(how: Drafter) {
    let prompts: string[] = [];
    const opened = fixture(() => statementFor(prompts.at(-1)!, how), undefined, { ...project, probe: rowsOf });
    prompts = opened.draftPrompts;
    const scoped = await opened.host.openScope(context(FORECAST));
    if (!('scope' in scoped)) throw new Error('the scope should open');
    const read = online(scoped.scope.vocabulary(), how);
    const outcome = await scoped.scope.runIntent({
      ...read, reading: 'sales order id where online order flag is true, by day from 2024-05-26 to 2025-06-29.',
      filters: read.measures[0]!.scope!, measures: [{ ...read.measures[0]!, scope: undefined }],
    } as AnalyticalIntentV1, { allowAiSql: true });
    return { outcome: outcome as { kind: string; message?: string; text?: string }, reads: orderReads(opened.statements.map((sql) => sql.replace(/\s+/g, ' '))), prompts };
  }

  it('a redraft that is not accepted for another reason is refused naming the filter and that reason', async () => {
    const { outcome, reads, prompts } = await oneRead('sentBackUnknown');
    // The first statement, sent back for the filter; its redraft, sent back by the host for the unknown column; and
    // that one's fix, which names it again.
    expect(prompts).toHaveLength(3);
    expect(reads).toEqual([]);
    expect(outcome.kind).toBe('gap');
    expect(outcome.message).toBe('the SQL the AI wrote did not apply the question\'s filter (online order flag is true), so it was not run; the redraft asked to apply it was not accepted (the drafted SQL was not accepted: SQL references column "no_such_column" outside the inspected columns for erp.sales_order_header)');
  });

  it('a redraft that applies the filter and then fails in the warehouse is that failure, not a missing filter', async () => {
    const { outcome, reads } = await oneRead('sentBackFails');
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) expect(sql).toMatch(FLAGGED);
    expect(outcome.kind).toBe('failed');
    expect(outcome.message).toContain('the warehouse could not run this statement');
    expect(JSON.stringify(outcome)).not.toContain('did not apply the question');
  });

  it('a text filter on the table read (channel is Online) is applied as before, and the answer says it was kept', async () => {
    const { result, reads } = await ask(FORECAST, 'channel');
    expect(orderReads(reads)).toHaveLength(3);
    for (const sql of orderReads(reads)) expect(sql).toMatch(/ WHERE .*\bl\.channel = 'Online'/);
    expect(result.answer).toBe([ONLINE_FORECAST, "Keeps the question's filter: channel is Online.", ASSUMES].join('\n\n'));
  });

  it('a filter on a computed field, which the check cannot judge, is said as asked for, never as kept', async () => {
    // A governed "sales channel" computed from the flag: its column is not known, so nothing checks that the SQL the AI
    // wrote applies it. The answer before this said "Keeps the question's filter: sales channel is Online." for it.
    const root = mkdtempSync(join(tmpdir(), 'zlens-computed-filter-'));
    try {
      mkdirSync(join(root, 'semantic-layer', 'cubes'), { recursive: true });
      writeFileSync(join(root, 'semantic-layer', 'cubes', 'sales_order_header.yaml'), [
        'name: sales_order_header', 'label: Sales order header', 'table: erp.sales_order_header', 'sql: SELECT * FROM erp.sales_order_header',
        'dimensions:', "  - { name: sales_channel, label: Sales channel, sql: \"CASE WHEN online_order_flag THEN 'Online' ELSE 'Store' END\", type: string }", '',
      ].join('\n'));
      const { result, reads } = await ask(FORECAST, 'computed', { ...project, root, semanticLayer: resolveSemanticLayer({ provider: 'dql', path: 'semantic-layer' } as never, root) });
      expect(orderReads(reads)).toHaveLength(3);
      expect(result.answer).toBe([
        ONLINE_FORECAST,
        "The question's filter (sales channel is Online) was asked for, but it could not be checked that the SQL the AI wrote applied it.",
        ASSUMES,
      ].join('\n\n'));
      expect(result.answer).not.toContain('Keeps the question');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
