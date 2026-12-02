import { describe, expect, it } from 'vitest';
import {
  buildVocabularyIndex,
  type AgentRouteExecutorResult,
  type AgentRunRequest,
  type AnalyticalIntentV1,
  type AskStoryStepV1,
  type InvestigationReportV1,
  type PipelineOutcome,
  type PipelineReceipt,
} from '@zlens/agent';
import type { AskPipelineHost, AskRequestScope } from '../ask-pipeline-host/host.js';
import { createInvestigationExecutor, snapshotRefusal, snowflakeValidDimensionRefs } from './investigation-executor.js';

/**
 * WHAT SNOWFLAKE SAYS ABOUT AN IMPORTED METRIC (the semantic view importer keeps it in the metric's `typeParams`):
 * with the `advancedAnalytics` switch on, Research breaks a metric down only by the dimensions Snowflake lists for
 * it, and never adds a snapshot metric up across a dimension Snowflake marks NON ADDITIVE BY. Off: as before.
 */
const TIME = 'dimension:flight_ops_flights.flight_date';
const CANCELLED = 'metric:flight_ops_flights.cancelled_flights';
const ON_LAST_DAY = 'metric:flight_ops_flights.flights_on_last_day';
const AIRLINE = 'dimension:flight_ops_flights.airline_name';
const STATE = 'dimension:flight_ops_flights.origin_state';
const vocabulary = buildVocabularyIndex({
  metrics: [
    { name: 'cancelled_flights', model: 'flight_ops_flights', label: 'Cancelled flights', aggregation: 'sum' },
    { name: 'flights_on_last_day', model: 'flight_ops_flights', label: 'Flights on the last day', aggregation: 'sum' },
  ],
  dimensions: [
    { name: 'flight_date', model: 'flight_ops_flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'] },
    { name: 'airline_name', model: 'flight_ops_flights', label: 'Airline', dataType: 'string' },
    { name: 'origin_state', model: 'flight_ops_flights', label: 'Origin state', dataType: 'string' },
  ],
});

const PARAMS: Record<string, Record<string, unknown>> = {
  cancelled_flights: { valid_dimensions: ['flight_ops_flights.airline_name', 'flight_ops_flights.flight_date'] },
  flights_on_last_day: { valid_dimensions: ['flight_ops_flights.airline_name'], non_additive_by: [{ dimension: 'flight_ops_flights.flight_date', snowflake_name: 'FLIGHT_DATE', sort: 'desc' }] },
};
const layer = { getMetric: (name: string) => (PARAMS[name] ? { name, typeParams: PARAMS[name] } : undefined), explainCompatibleDimensions: () => { throw new Error('not a semantic layer test'); } };
const scope = { vocabulary: () => vocabulary, semanticLayer: () => layer } as unknown as Pick<AskRequestScope, 'semanticLayer' | 'vocabulary'>;

const intent = (over: Partial<AnalyticalIntentV1>): AnalyticalIntentV1 => ({
  version: 1, kind: 'analytics', reading: 'r', measures: [{ ref: ON_LAST_DAY }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
  time: { ref: TIME, grain: 'month', window: { start: '2022-12-01', end: '2023-01-01' } }, ...over,
} as AnalyticalIntentV1);

describe('the facts, read from the imported metric', () => {
  it('maps the dimensions Snowflake lists to the vocabulary, and nothing for a metric without them', () => {
    expect(snowflakeValidDimensionRefs(scope, ON_LAST_DAY)).toEqual([AIRLINE]);
    expect(snowflakeValidDimensionRefs(scope, CANCELLED)).toEqual([AIRLINE, TIME]);
    expect(snowflakeValidDimensionRefs({ ...scope, semanticLayer: () => undefined } as never, CANCELLED)).toBeUndefined();
  });

  it('refuses to add a snapshot up across its NON ADDITIVE BY dimension, in plain words', () => {
    const refused = snapshotRefusal(scope, intent({ groupBy: [{ ref: TIME, role: 'time', grain: 'month' }] }));
    expect(refused).toMatchObject({ kind: 'gap', gap: 'not_modeled' });
    expect((refused as { message: string }).message).toBe('Flights on the last day is a snapshot: it does not add up across flight date (Snowflake marks it NON ADDITIVE BY), so Research does not add it up over a period. Ask for it on one flight date instead');
  });

  it('lets it run on one value of that dimension, by day, or for a metric that adds up', () => {
    expect(snapshotRefusal(scope, intent({ groupBy: [{ ref: TIME, role: 'time', grain: 'day' }] }))).toBeUndefined();
    expect(snapshotRefusal(scope, intent({ filters: [{ ref: TIME, op: 'eq', values: ['2022-12-31'] }] as never }))).toBeUndefined();
    expect(snapshotRefusal(scope, intent({ measures: [{ ref: CANCELLED }] }))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Through the Research executor, switch off and on.
// ---------------------------------------------------------------------------

const ROWS: Array<{ month: string; airline: string; state: string; value: number }> = [];
for (const month of ['2021-11-01', '2021-12-01', '2022-11-01', '2022-12-01']) {
  for (const airline of ['Southwest', 'Delta']) for (const state of ['TX', 'CA']) {
    ROWS.push({ month, airline, state, value: month === '2022-12-01' && airline === 'Southwest' ? 300 : 100 });
  }
}
const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0, executions: 1 } } as PipelineReceipt);
const columnFor: Record<string, 'airline' | 'state'> = { [AIRLINE]: 'airline', [STATE]: 'state' };

function answer(query: AnalyticalIntentV1): PipelineOutcome {
  const window = query.time?.window;
  let rows = ROWS.filter((row) => !window || (row.month >= window.start && row.month < window.end));
  for (const filter of query.filters) { const column = columnFor[filter.ref]; if (column && filter.op === 'eq') rows = rows.filter((row) => row[column] === filter.values[0]); }
  const name = (group: AnalyticalIntentV1['groupBy'][number]) => (group.role === 'time' ? `flight_date__${group.grain}` : columnFor[group.ref]!);
  const groups = new Map<string, { key: Record<string, unknown>; value: number }>();
  for (const row of rows) {
    const key = Object.fromEntries(query.groupBy.map((group) => [name(group), group.role === 'time' ? row.month : row[columnFor[group.ref]!]]));
    const id = JSON.stringify(key);
    const entry = groups.get(id) ?? { key, value: 0 };
    entry.value += row.value;
    groups.set(id, entry);
  }
  return {
    kind: 'answered', intent: query, text: '',
    result: {
      columns: [...query.groupBy.map(name), 'value'], rows: [...groups.values()].map((entry) => ({ ...entry.key, value: entry.value })), rowCount: groups.size, executionTimeMs: 1,
      columnsMeta: [...query.groupBy.map((group) => (group.role === 'time' ? { name: name(group), kind: 'date' as const, ref: TIME } : { name: name(group), kind: 'text' as const, ref: group.ref })), { name: 'value', kind: 'number' as const, ref: query.measures[0]!.ref }] as never,
    },
    candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } as never,
    receipt: receipt(),
  } as PipelineOutcome;
}

async function research(metric: string, advancedAnalytics: boolean) {
  const ran: AnalyticalIntentV1[] = [];
  const executorScope = {
    route: 'research', contextMs: 1, hasConnection: true, contextSteps: [] as AskStoryStepV1[],
    vocabulary: () => vocabulary, semanticLayer: () => layer, manifest: () => undefined,
    read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
    runIntent: async (query: AnalyticalIntentV1) => { ran.push(query); return answer(query); },
    dispatch: async () => '',
  } as unknown as AskRequestScope;
  const host: Pick<AskPipelineHost, 'openScope'> = { openScope: async () => ({ scope: executorScope }) };
  const source = intent({ measures: [{ ref: metric }] });
  const executor = createInvestigationExecutor({
    host,
    loadRun: async () => ({ id: 'run-source', question: 'q', requestedMode: 'ask', route: 'semantic_answer', status: 'completed', trustState: 'governed', stopReason: 'governed_semantic_answer', startedAt: '', completedAt: '', steps: [], summary: '', events: [], evaluations: [], nextActions: [], repairAttempts: 0, artifacts: [{ id: 'a', kind: 'answer', title: 't', trustState: 'governed', payload: { askIntentV1: source } }] }) as never,
    advancedAnalytics,
    now: () => new Date('2023-01-12T12:00:00Z'),
  });
  const result = await executor({
    runId: 'run-research', route: 'research', maxRepairAttempts: 0, attempt: 0, emit: () => undefined,
    request: { question: 'Why did it change?', requestedMode: 'research', workspaceContext: { researchSource: { runId: 'run-source' } } } as AgentRunRequest,
  } as never) as AgentRouteExecutorResult;
  const report = (result.artifacts![0]!.payload as { investigation: InvestigationReportV1 }).investigation;
  return { result, report, ran };
}

describe('Research over an imported Snowflake metric', () => {
  it('off: the listed dimensions and the snapshot marker are not read, exactly as before (Standard OSS impact: none)', async () => {
    const snapshot = await research(ON_LAST_DAY, false);
    expect(snapshot.ran.length).toBeGreaterThan(0);
    expect(snapshot.report.status).toBe('answered');
    const listed = await research(CANCELLED, false);
    expect(listed.report.breakdowns?.map((entry) => entry.dimension.label)).toEqual(expect.arrayContaining(['Airline', 'Origin state']));
  });

  it('on: a snapshot metric is never added up over a month; Research says why instead', async () => {
    const { report, ran } = await research(ON_LAST_DAY, true);
    expect(ran).toEqual([]);
    expect(report.status).toBe('no_data');
    expect(report.text).toMatch(/Flights on the last day is a snapshot: it does not add up across flight date/);
  });

  it('on: a metric is broken down only by the dimensions Snowflake lists for it', async () => {
    const { report } = await research(CANCELLED, true);
    expect(report.breakdowns?.filter((entry) => !entry.within).map((entry) => entry.dimension.label)).toEqual(['Airline']);
  });
});
