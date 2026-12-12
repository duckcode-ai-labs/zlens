import { answeredArtifactTitle } from './host.js';
import { describe, expect, it, vi } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import type { AgentMessage, AgentProvider, AgentRunRequest } from '@zlens/agent';
import type { ConnectionConfig } from '@zlens/connectors';
import { buildVocabularyIndex, classifyWarehouseError, createAgentRunBudget, parseIntent, physicalRelationBinding, type AnalyticalIntentV1 } from '@zlens/agent';
import { SemanticLayer, type DQLManifest } from '@zlens/core';
import { modeledMeaning, preferredJoinHints, resultShapeForReview, preferredJoinLine, skillsForDraft, mentionsName, joinHintUsed, hintsForQuestion, joinsAnyRelation, sharedKeyPair, relationsFromCatalogHits, missingFieldWords, relationsWithColumnWords, columnProbeBudgetMs, columnsForPhysicalEntry, connectionKey, physicalRelationName, relationColumnsProbeSql, relationDatabases, relationsFromProbeRows, relevantRelationsForQuestion, snowflakeShowColumnsRows, underAskedNames, coverageEvaluations, governedCoverageDoubt, effectiveAnsweredTrust, withJoinTrust, createAskPipelineRouteExecutor, explainOutOfScope, explainOutOfScopeWords, gapPresentation, groundIntentLiterals, knownMissingRelation, memberCandidatesSql, normalizeExecutedRow, prepareBlockForAsk, recordRelationEvidence, resetRelationEvidence, runtimeSchemaForVocabulary, toExecutorResult, tracedProbes, vocabularyViewKey } from './host.js';

function scripted(replies: string[]): AgentProvider & { calls: AgentMessage[][] } {
  const calls: AgentMessage[][] = [];
  return {
    name: 'ollama',
    calls,
    available: async () => true,
    generate: async (messages) => { calls.push(messages); return replies[Math.min(calls.length - 1, replies.length - 1)] ?? ''; },
  };
}

const conversation = JSON.stringify({
  version: 1, kind: 'conversation', reading: 'A greeting.', reply: 'Hello! Ask me about the governed data.',
  measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'scalar',
});
const analytics = JSON.stringify({
  version: 1, kind: 'analytics', reading: 'Total revenue.', measures: [{ ref: 'metric:order_item.revenue' }],
  groupBy: [], display: [], filters: [], unresolved: [], provenance: { 'metric:order_item.revenue': 'q:revenue' }, expectedShape: 'scalar',
});

function executorFor(provider: AgentProvider, manifest: unknown) {
  return createAskPipelineRouteExecutor({
    projectRoot: '/tmp/none',
    executor: {} as QueryExecutor,
    resolveConnection: async () => { throw new Error('No database connection is configured yet. Open Connections, add a warehouse or local DuckDB/file connection, then retry.'); },
    getSemanticLayer: () => undefined,
    getManifest: () => ({ manifest: manifest as never, snapshotId: 'snapshot:test' }),
    selectProvider: async () => provider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
  });
}

const run = (executor: ReturnType<typeof createAskPipelineRouteExecutor>, question: string) => executor({
  runId: 'run-1', request: { question, requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
});

describe('a ref outside the envelope is explained as out of scope, never as nonexistent (Codex E02)', () => {
  const inventory = buildVocabularyIndex({
    relations: [
      { schema: 'TRANSFORMED', name: 'team_directory', columns: [{ name: 'team_id', dataType: 'INTEGER' }, { name: 'city', dataType: 'VARCHAR' }], domain: 'nba.games', domains: ['nba.games'] },
      { schema: 'TRANSFORMED', name: 'player_game_facts', columns: [{ name: 'points', dataType: 'INTEGER' }], domain: 'nba.performance', domains: ['nba.performance'] },
    ],
  });
  const problems = [{ path: 'display[0]', message: 'column:TRANSFORMED.team_directory.city is not in the vocabulary' }];
  it('names the owning domain, the scope that lacks it and what admits it — and nothing of its data', () => {
    const explained = explainOutOfScope(problems, inventory, { activeDomain: 'nba.performance', purpose: undefined })!;
    expect(explained.refs).toEqual([{ ref: 'column:TRANSFORMED.team_directory.city', domain: 'nba.games' }]);
    expect(explained.message).toContain('owned by nba.games');
    expect(explained.message).toContain('the nba.performance scope (no purpose given)');
    expect(explained.message).toContain('purpose whose import carries it');
    expect(explained.message).toContain('Nothing outside the scope was read');
    expect(explainOutOfScope(problems, inventory, { activeDomain: 'nba.performance', purpose: 'player_team_reporting' })!.message).toContain('for purpose player_team_reporting');
  });
  it('a word of the question or of the gap that names an object another domain owns is explained the same way; words in scope are not', () => {
    const scoped = buildVocabularyIndex({ relations: [{ schema: 'TRANSFORMED', name: 'player_game_facts', columns: [{ name: 'points', dataType: 'INTEGER' }], domain: 'nba.performance' }] });
    const explained = explainOutOfScopeWords('show the top five team cities by total player points; no city label or dimension is defined for it', inventory, scoped, { activeDomain: 'nba.performance' })!;
    expect(explained.refs).toEqual([{ ref: 'column:TRANSFORMED.team_directory.city', domain: 'nba.games' }]);
    expect(explained.message).toContain('"city" (column:TRANSFORMED.team_directory.city, owned by nba.games)');
    expect(explained.message).toContain('not in the nba.performance scope (no purpose given)');
    expect(explainOutOfScopeWords('total player points by team', inventory, scoped, { activeDomain: 'nba.performance' })).toBeUndefined();
  });
  it('a word of the question or of the gap that names an object another domain owns is explained the same way; words in scope are not', () => {
    const scoped = buildVocabularyIndex({ relations: [{ schema: 'TRANSFORMED', name: 'player_game_facts', columns: [{ name: 'points', dataType: 'INTEGER' }], domain: 'nba.performance' }] });
    const explained = explainOutOfScopeWords('show the top five team cities by total player points; no city label or dimension is defined for it', inventory, scoped, { activeDomain: 'nba.performance' })!;
    expect(explained.refs).toEqual([{ ref: 'column:TRANSFORMED.team_directory.city', domain: 'nba.games' }]);
    expect(explained.message).toContain('"city" (column:TRANSFORMED.team_directory.city, owned by nba.games)');
    expect(explained.message).toContain('not in the nba.performance scope (no purpose given)');
    expect(explainOutOfScopeWords('total player points by team', inventory, scoped, { activeDomain: 'nba.performance' })).toBeUndefined();
  });
  it('a ref the whole inventory does not hold stays an unknown ref', () => {
    expect(explainOutOfScope([{ path: 'measures[0]', message: 'metric:nowhere.thing is not in the vocabulary' }], inventory, { activeDomain: 'nba.performance' })).toBeUndefined();
    expect(explainOutOfScope([{ path: 'groupBy', message: 'the question asks for a total, not a breakdown' }], inventory, { activeDomain: null as never })).toBeUndefined();
  });
  it('coverage evaluations: an unapplied restriction warns, a mentioned word informs, neither passes', () => {
    const evaluations = coverageEvaluations({ uncovered: ['team_won', 'losses'], coverage: [{ word: 'team_won', state: 'unsatisfied' }, { word: 'losses', state: 'uncertain' }] });
    expect(evaluations.map((item) => [item.id, item.severity, item.passed])).toEqual([['pipeline-coverage', 'warning', false], ['pipeline-coverage-uncertain', 'info', false]]);
    expect(evaluations[0]!.message).toContain('restricts on "team_won"');
    expect(evaluations[1]!.message).toContain('may cover it under another');
    expect(coverageEvaluations({ uncovered: ['x'] })[0]!.severity).toBe('info');
    expect(coverageEvaluations({})).toEqual([]);
  });

  it('a governed label needs every thing and condition the question names, not every measure name', () => {
    // A thing the reading left out: the label goes.
    expect(governedCoverageDoubt({ coverage: [{ word: 'premium', state: 'uncertain', names: ['relation', 'entity'] }] }).reasons).toEqual(['"premium"']);
    // A restriction the reading did not apply: the label goes.
    expect(governedCoverageDoubt({ coverage: [{ word: 'team_won', state: 'unsatisfied', names: ['column'] }] }).reasons).toEqual(['"team_won"']);
    // A competing measure the reading chose not to use, and a listed facet: the label stays.
    expect(governedCoverageDoubt({ coverage: [{ word: 'revenue', state: 'uncertain', names: ['metric'] }], unmet: [{ obligation: 'coverage', message: 'this answer carries nothing for "tax"' }] }).reasons).toEqual([]);
    // A requested identity the answer could not carry: the label goes.
    expect(governedCoverageDoubt({ unmet: [{ obligation: 'display_label', message: 'the rows carry no team name' }] }).reasons).toEqual(['the rows carry no team name']);
  });

  it('downgrades every answer trust field when governed coverage is incomplete', () => {
    expect(effectiveAnsweredTrust({ certified: false, reviewRequired: false, coverageDoubt: true })).toEqual({
      trustState: 'review_required',
      certification: 'review_required',
      reviewStatus: 'review_required',
      stopReason: 'generated_review_required',
    });
    expect(effectiveAnsweredTrust({ certified: false, reviewRequired: false, coverageDoubt: false }).certification).toBe('governed');
    expect(effectiveAnsweredTrust({ certified: true, reviewRequired: false, coverageDoubt: true }).trustState).toBe('certified');
  });

  it('a gap declared after the statement ran keeps that statement on the refused answer, for the audit', () => {
    const intent = { version: 1, kind: 'analytics', reading: 'Total claimed amount by product.', measures: [{ ref: 'metric:claims.claimed_amount' }], groupBy: [{ ref: 'dimension:claims.product', role: 'key' }], display: [], filters: [], expectedShape: 'grouped', unresolved: [], provenance: {} } as unknown as AnalyticalIntentV1;
    const receipt = { version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, executed: { tier: 'semantic', sqlFingerprint: 'd485a8ae', rowCount: 0, ms: 17, proofs: [] } };
    const sql = 'SELECT product, SUM(claimed_amount) AS claimed_amount FROM claims GROUP BY product';
    const gap = toExecutorResult('run:gap', { kind: 'gap', gap: 'not_retrieved', message: 'no rows matched the restriction on dimension:claims.product; the aggregate was empty', nearest: [], text: 'The governed query ran, but no rows matched the restriction on dimension:claims.product; the aggregate was empty.', receipt, intent, offerExploration: false, executedSql: sql } as unknown as Parameters<typeof toExecutorResult>[1], Date.now());
    expect(gap).toMatchObject({ status: 'blocked', stopReason: 'blocked', answerRefusalCode: 'no_data' });
    expect(gap.artifacts![0]!.payload).toMatchObject({ kind: 'no_answer', executedSql: sql });
    // A gap declared before anything ran carries no statement.
    const unrun = toExecutorResult('run:unrun', { kind: 'gap', gap: 'not_modeled', message: 'nothing models it', nearest: [], text: 'Nothing models it.', receipt: { ...receipt, executed: undefined }, intent, offerExploration: false } as unknown as Parameters<typeof toExecutorResult>[1], Date.now());
    expect(unrun.artifacts![0]!.payload).not.toHaveProperty('executedSql');
  });

  it('a governed answer downgraded for coverage says review required in the payload, the run and the result alike', () => {
    const intent = { version: 1, kind: 'analytics', reading: 'Total amount.', measures: [{ ref: 'metric:ins.amount' }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {} } as unknown as AnalyticalIntentV1;
    const outcome = (uncovered: string[]) => ({
      kind: 'answered', intent, text: 'Total amount is 10.',
      result: { columns: ['amount'], rows: [{ amount: 10 }], rowCount: 1, executionTimeMs: 1 },
      candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT SUM(amount) AS amount FROM ins.claims', proof: [] },
      receipt: { version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, uncovered, coverage: uncovered.map((word) => ({ word, state: 'unsatisfied' })) },
    }) as unknown as Parameters<typeof toExecutorResult>[1];
    const downgraded = toExecutorResult('run:coverage', outcome(['premium']), Date.now());
    const payload = downgraded.artifacts![0]!.payload as Record<string, unknown> & { result: { trustState: string } };
    expect(downgraded).toMatchObject({ trustState: 'review_required', stopReason: 'generated_review_required', resolvedRoute: 'semantic_answer' });
    // No field may go on calling it governed; the route still says where it came from.
    expect(payload).toMatchObject({ trustState: 'review_required', certification: 'review_required', reviewStatus: 'review_required', sourceTier: 'semantic_layer' });
    expect(payload.result.trustState).toBe('review_required');
    const governed = toExecutorResult('run:governed', outcome([]), Date.now());
    expect(governed).toMatchObject({ trustState: 'governed', stopReason: 'governed_semantic_answer' });
    expect(governed.artifacts![0]!.payload).toMatchObject({ trustState: 'governed', certification: 'governed', reviewStatus: 'governed' });
  });

  // From Metrics means certified joins (2026-10-23: "How many large orders did
  // each location get?" joined orders to locations through the draft
  // order_to_location and was labelled Governed).
  it('a semantic answer through an uncertified join is labelled for review, keeps its semantic source, and says which join', () => {
    const intent = { version: 1, kind: 'analytics', reading: 'Large orders by location.', measures: [{ ref: 'metric:orders.large_orders' }], groupBy: [], display: [], filters: [], expectedShape: 'grouped', unresolved: [], provenance: {} } as unknown as AnalyticalIntentV1;
    const caveat = 'Orders → locations joins through relationship "order_to_location", which is draft, not certified. Certify the relationship in Modeling, with warehouse validation, for a From Metrics answer.';
    const outcome = {
      kind: 'answered', intent, text: 'Large orders by location.',
      result: { columns: ['location_name', 'large_orders'], rows: [{ location_name: 'Philadelphia', large_orders: 12 }], rowCount: 1, executionTimeMs: 1 },
      candidate: { tier: 'semantic', trust: 'review_required', trustCaveat: caveat, sql: 'SELECT 1', proof: [`joins: ${caveat}`] },
      receipt: { version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, uncovered: [], coverage: [] },
    } as unknown as Parameters<typeof toExecutorResult>[1];
    const run = toExecutorResult('run:draft-join', outcome, Date.now());
    const card = run.artifacts![0]!;
    expect(run).toMatchObject({ trustState: 'review_required', resolvedRoute: 'semantic_answer' });
    expect(card).toMatchObject({ title: 'AI-generated answer · from Metrics definitions', trustState: 'review_required' });
    // No AI wrote this SQL: never routed or titled as AI-drafted.
    expect(card.payload).toMatchObject({ route: { tier: 'semantic_metric' }, sourceTier: 'semantic_layer', certification: 'review_required' });
    expect(run.evaluations?.find((evaluation) => evaluation.id === 'pipeline-governed-joins')?.message).toContain('order_to_location');
  });

  it('a semantic compile is judged on the joins it took against the DQL relationships', () => {
    const relationship = { id: 'r', localId: 'order_to_location', qualifiedId: 'commerce::relationship::order_to_location', from: 'order', to: 'location', keys: [{ from: 'location_id', to: 'location_id' }], cardinality: 'many_to_one', fanout: 'safe', status: 'draft' };
    const manifest = {
      dbtProvenance: { nodes: { 'model.j.orders': { relation: '"j"."dev"."orders"' }, 'model.j.locations': { relation: '"j"."dev"."locations"' } } },
      modeling: { entities: { order: { dbtUniqueId: 'model.j.orders' }, location: { dbtUniqueId: 'model.j.locations' } }, relationships: { r: relationship } },
    } as unknown as DQLManifest;
    const joinPath = [{ left: 'orders', right: 'locations', leftTable: '"j"."dev"."orders"', rightTable: '"j"."dev"."locations"', keys: [{ from: 'location_id', to: 'location_id' }] }];
    const judged = withJoinTrust({ sql: 'SELECT 1', engine: 'native', joinPath }, manifest);
    expect(judged.joinTrust?.certified).toBe(false);
    expect(judged.joinTrust?.caveat).toContain('order_to_location');
    expect(withJoinTrust({ sql: 'SELECT 1', engine: 'native', joinPath: [] }, manifest).joinTrust).toEqual({ certified: true });
    // An engine that reports no joins is not judged here.
    expect(withJoinTrust({ sql: 'SELECT 1', engine: 'metricflow-cli' }, manifest).joinTrust).toBeUndefined();
  });

  // Launch blocker: an App Ask ("What is beverage revenue by product?" on the
  // jaffle Growth Review App) served the certified beverage block as evidence.
  // The run said governed, the card said "Certified block answer" and the
  // heading said "AI-generated answer".
  it('a certified block served as evidence is titled by the same trust decision as the run, never "certified" unless the run is', () => {
    const intent = { version: 1, kind: 'analytics', reading: 'Beverage revenue by product.', measures: [{ ref: 'metric:commerce.revenue' }], groupBy: [], display: [], filters: [], expectedShape: 'table', unresolved: [], provenance: {} } as unknown as AnalyticalIntentV1;
    const outcome = (uncovered: string[]) => ({
      kind: 'answered', intent, text: 'Beverage revenue by product.',
      result: { columns: ['product_name', 'beverage_revenue'], rows: [{ product_name: 'vanilla ice', beverage_revenue: 84474 }], rowCount: 1, executionTimeMs: 1 },
      candidate: { tier: 'certified', trust: 'governed', sql: 'SELECT 1', sourceRef: 'block:commerce.beverage_revenue_by_product', proof: [] },
      receipt: { version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, uncovered, coverage: uncovered.map((word) => ({ word, state: 'unsatisfied' })) },
    }) as unknown as Parameters<typeof toExecutorResult>[1];
    const governed = toExecutorResult('run:evidence', outcome([]), Date.now());
    const governedCard = governed.artifacts![0]!;
    expect(governed.trustState).toBe('governed');
    expect(governedCard).toMatchObject({ title: 'Answer from Metrics · via a certified saved query', trustState: 'governed' });
    expect(governedCard.payload).toMatchObject({ route: { tier: 'certified_block' }, sourceTier: 'certified_artifact', certification: 'governed' });
    const doubted = toExecutorResult('run:evidence-doubt', outcome(['beverage']), Date.now());
    const doubtedCard = doubted.artifacts![0]!;
    expect(doubted.trustState).toBe('review_required');
    expect(doubtedCard).toMatchObject({ title: 'AI-generated answer · via a certified saved query', trustState: 'review_required' });
    // One trust vocabulary (V13): Certified, From Metrics, AI-generated. Neither is headed certified.
    for (const card of [governedCard, doubtedCard]) expect(card.title).not.toMatch(/^Certified/);
  });

  it('every answer title follows the trust decision', () => {
    expect(answeredArtifactTitle('certified', 'certified_block')).toBe('Certified answer');
    expect(answeredArtifactTitle('review_required', 'ai_sql')).toBe('AI-generated answer');
    expect(answeredArtifactTitle('governed', 'governed_definitions')).toBe('Answer from Metrics');
    expect(answeredArtifactTitle('review_required', 'governed_definitions')).toBe('AI-generated answer · from Metrics definitions');
    expect(answeredArtifactTitle('governed', 'block_as_evidence')).toBe('Answer from Metrics · via a certified saved query');
    expect(answeredArtifactTitle('review_required', 'block_as_evidence')).toBe('AI-generated answer · via a certified saved query');
  });
});

describe('a Snowflake relation is addressed with its database (Codex: the relational route dropped it)', () => {
  const manifest = { dbtProvenance: { nodes: { 'model.p.header': { relation: '"ANALYTICS"."CONSUMPTION_METRICS"."HEADER"' }, 'model.p.two': { relation: 'consumption_metrics.two' } } } };
  it('provenance names the database; the vocabulary name is completed only on Snowflake and only when known', () => {
    const databases = relationDatabases(manifest as never);
    expect(databases.get('consumption_metrics.header')).toBe('"ANALYTICS"');
    expect(physicalRelationName('consumption_metrics.header', databases, 'snowflake')).toBe('"ANALYTICS".consumption_metrics.header');
    expect(physicalRelationName('consumption_metrics.two', databases, 'snowflake')).toBe('consumption_metrics.two');
    expect(physicalRelationName('consumption_metrics.header', databases, 'duckdb')).toBe('consumption_metrics.header');
  });
});

describe('request-local runtime schema keeps same-tail Snowflake columns apart', () => {
  it('never gives DB_A.PUBLIC.EVENTS the columns admitted for DB_B.PUBLIC.EVENTS', () => {
    const relation = (database: string, column: string) => ({
      schema: 'PUBLIC', name: 'EVENTS', columns: [{ name: column, dataType: 'NUMBER' }], columnCompleteness: 'complete' as const,
      binding: physicalRelationBinding({
        logicalRelation: 'PUBLIC.EVENTS', physicalRelation: `${database}.PUBLIC.EVENTS`,
        source: 'warehouse_probe', columnCompleteness: 'complete', columns: [{ name: column, type: 'NUMBER' }],
      }),
    });
    const vocabulary = buildVocabularyIndex({ relations: [relation('DB_A', 'A_ONLY'), relation('DB_B', 'B_ONLY')] });
    const runtime = runtimeSchemaForVocabulary(vocabulary);
    expect(runtime.find((entry) => entry.relation === 'DB_A.PUBLIC.EVENTS')?.columns.map((column) => column.name)).toEqual(['A_ONLY']);
    expect(runtime.find((entry) => entry.relation === 'DB_B.PUBLIC.EVENTS')?.columns.map((column) => column.name)).toEqual(['B_ONLY']);
    const dbA = vocabulary.entries.find((entry) => entry.kind === 'relation' && entry.physical?.binding?.database?.value === 'DB_A');
    expect(columnsForPhysicalEntry(vocabulary, dbA).map((column) => column.name)).toEqual(['A_ONLY']);
  });

  it('hands semantic compilation the hydrated selected target binding and current vocabulary', async () => {
    const semanticLayer = new SemanticLayer({
      metrics: [{
        name: 'event_total', label: 'Event total', description: '', domain: 'events',
        sql: 'event_value', type: 'sum', metricType: 'simple', table: 'PUBLIC.EVENTS',
      }],
      dimensions: [],
    });
    const connection: ConnectionConfig = { driver: 'snowflake', account: 'acct', database: 'DB_B', schema: 'PUBLIC', role: 'ANALYST', warehouse: 'WH' };
    const provider = scripted([JSON.stringify({
      version: 1, kind: 'analytics', reading: 'Event total.', measures: [{ ref: 'metric:event_total' }],
      groupBy: [], display: [], filters: [], unresolved: [], provenance: { 'metric:event_total': 'q:event total' }, expectedShape: 'scalar',
    })]);
    const executeQuery = vi.fn(async (sql: string) => {
      if (sql.includes('information_schema.columns')) {
        return {
          columns: [], rowCount: 1, executionTimeMs: 1,
          rows: [{ table_catalog: 'DB_B', table_schema: 'PUBLIC', table_name: 'EVENTS', column_name: 'EVENT_VALUE', data_type: 'NUMBER', ordinal_position: 1, dql_column_total: 1 }],
        };
      }
      return { columns: ['event_total'], rowCount: 1, executionTimeMs: 1, rows: [{ event_total: 7 }] };
    });
    let context: { snapshotId: string; executionTargetFingerprint: string; vocabulary: ReturnType<typeof buildVocabularyIndex>; physicalBindings: Array<{ database?: { value: string }; table: { value: string }; columns: Array<{ name: string }> }> } | undefined;
    const executor = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-selected-target',
      executor: { executeQuery } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => semanticLayer,
      getManifest: () => ({
        snapshotId: 'snapshot:selected-db-b',
        manifest: {
          sources: {
            events: {
              name: 'EVENTS', origin: 'dbt', referencedBy: [],
              dbtModel: { uniqueId: 'model.events', schema: 'PUBLIC', columns: { EVENT_VALUE: { name: 'EVENT_VALUE', type: 'NUMBER' } } },
            },
          },
        } as never,
      }),
      selectProvider: async () => provider,
      semanticEngine: async () => 'native',
      compileSemantic: async (_request, _connection, compileContext) => {
        context = compileContext as typeof context;
        return { sql: 'SELECT 7 AS event_total', engine: 'native' };
      },
      priorIntent: () => undefined,
    });

    await executor({
      runId: 'run:selected-target', request: { question: 'What is event total?', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });

    expect(context?.snapshotId).toBe('snapshot:selected-db-b');
    expect(context?.vocabulary.entries.some((entry) => entry.kind === 'column' && entry.name === 'EVENT_VALUE')).toBe(true);
    expect(context?.physicalBindings).toHaveLength(1);
    expect(context?.physicalBindings[0]).toMatchObject({ database: { value: 'DB_B' }, table: { value: 'EVENTS' }, columns: [{ name: 'EVENT_VALUE' }] });
  });
});

describe('the column probe is bounded', () => {
  it('returns a probed relation under the name it asked for, so the warehouse spelling merges into the manifest relation', () => {
    const named = underAskedNames([{ schema: 'CONSUMPTION_METRICS', name: 'HEADER', columns: [{ name: 'TOTAL_BCM', dataType: 'NUMBER' }] }, { schema: 'OTHER', name: 'THING', columns: [] }], ['consumption_metrics.header']);
    expect(named[0]).toMatchObject({ schema: 'consumption_metrics', name: 'header' });
    expect(named[0]!.columns[0]!.name).toBe('TOTAL_BCM');
    expect(named[1]).toMatchObject({ schema: 'OTHER', name: 'THING' });
  });
  it('has a default budget and an override', () => {
    expect(columnProbeBudgetMs({})).toBe(12_000);
    expect(columnProbeBudgetMs({ ZLENS_ASK_COLUMN_PROBE_MS: '3000' })).toBe(3_000);
    expect(columnProbeBudgetMs({ ZLENS_ASK_COLUMN_PROBE_MS: 'nope' })).toBe(12_000);
  });
});

describe('question-directed relation discovery', () => {
  it('hydrates semantic filter and time homes instead of letting repeated wide-model prose consume all three slots', () => {
    const source = {
      relations: [
        {
          schema: 'TRANSFORMED', name: 'fct_player_journey', columnCompleteness: 'partial' as const,
          // A wide season table repeats these words across many descriptions.
          description: 'Player season totals: points scored and games played. Player points scored and games played.',
          columns: [
            { name: 'total_points', description: 'Points scored by the player in games played.' },
            { name: 'games_played', description: 'Games played by the player.' },
          ],
        },
        {
          schema: 'TRANSFORMED', name: 'local_player_season_facts', columnCompleteness: 'partial' as const,
          description: 'Player-season aggregate from participated player-game rows.',
          columns: [{ name: 'games_played' }],
        },
        {
          schema: 'TRANSFORMED', name: 'local_player_game_facts', columnCompleteness: 'partial' as const,
          // The manifest has only keys and participated. `player_name`,
          // `is_home`, and points must be discovered before Ask can bind them.
          description: 'Player-game fact; participated player rows.',
          columns: [{ name: 'game_id' }, { name: 'player_id' }, { name: 'participated' }],
        },
        {
          schema: 'TRANSFORMED', name: 'local_team_game_facts', columnCompleteness: 'partial' as const,
          description: 'Team-game fact with home and away rows.',
          columns: [{ name: 'game_id' }, { name: 'is_home' }],
        },
      ],
      dimensions: [
        {
          name: 'game_date', model: 'local_player_game_facts', label: 'Game date', dataType: 'date', isTime: true,
          physical: { relation: 'TRANSFORMED.local_player_game_facts', column: 'game_date' },
        },
        {
          name: 'is_home', model: 'local_team_game_facts', label: 'Home game', dataType: 'boolean',
          physical: { relation: 'TRANSFORMED.local_team_game_facts', column: 'is_home' },
        },
      ],
    };

    const selected = relevantRelationsForQuestion(
      source,
      'For Stephen Curry, show games played and points scored by month in calendar 2017, only home games in which he participated.',
    );

    expect(selected).toHaveLength(3);
    expect(selected).toEqual(expect.arrayContaining([
      'TRANSFORMED.local_player_game_facts',
      'TRANSFORMED.local_team_game_facts',
    ]));
  });

  it('keeps a partial physical metric home when a lexical decoy also matches', () => {
    const source = {
      relations: [
        {
          schema: 'PUBLIC', name: 'FACT', columnCompleteness: 'partial' as const,
          // The manifest only documented a key. `amount` and `event_date`
          // belong to this relation through the semantic layer and must cause
          // it to be hydrated even though its current text has no lexical hit.
          columns: [{ name: 'id' }],
          binding: physicalRelationBinding({
            logicalRelation: 'PUBLIC.FACT', physicalRelation: 'DB_A.PUBLIC.FACT',
            source: 'dbt_manifest', columnCompleteness: 'partial', columns: [{ name: 'id' }],
          }),
        },
        {
          schema: 'PUBLIC', name: 'DECOY', columnCompleteness: 'partial' as const,
          description: 'Revenue overview for a different operational feed.',
          columns: [{ name: 'id' }],
          binding: physicalRelationBinding({
            logicalRelation: 'PUBLIC.DECOY', physicalRelation: 'DB_A.PUBLIC.DECOY',
            source: 'dbt_manifest', columnCompleteness: 'partial', columns: [{ name: 'id' }],
          }),
        },
      ],
      metrics: [{
        name: 'revenue', model: 'fact', label: 'Revenue', description: '',
        physical: { relation: 'PUBLIC.FACT', column: 'amount' },
      }],
      dimensions: [{
        name: 'metric_time', model: 'fact', label: 'Metric time', description: '', dataType: 'date', isTime: true,
        physical: { relation: 'PUBLIC.FACT', column: 'event_date' },
      }],
    } as never;

    const selected = relevantRelationsForQuestion(source, 'Show revenue by month');

    expect(selected).toEqual(expect.arrayContaining([
      'DB_A.PUBLIC.FACT',
      'DB_A.PUBLIC.DECOY',
    ]));
  });
});

describe('a column is found by the words of its name', () => {
  it('COMPETITOR_C is found by the word competitor', () => {
    const source = {
      relations: [
        { schema: 'sales', name: 'opportunity_enhanced', columnCompleteness: 'partial' as const, columns: [{ name: 'OPPORTUNITY_ID' }, { name: 'AMOUNT' }] },
        { schema: 'sfdc', name: 'opportunity_history', columnCompleteness: 'partial' as const, columns: [{ name: 'ID' }, { name: 'COMPETITOR_C' }] },
      ],
    } as never;
    expect(relevantRelationsForQuestion(source, 'lost deals where the competitor involved is Splunk', 3, { splitNames: true })).toEqual(['sfdc.opportunity_history']);
    // The governed context keeps whole names, so its recorded prompts do not move.
    expect(relevantRelationsForQuestion(source, 'lost deals where the competitor involved is Splunk')).toEqual([]);
  });

  it('the wider look ranks words the question used above words only the decline used', () => {
    const source = {
      relations: [
        { schema: 'crm', name: 'deal_notes', columns: [{ name: 'deal_ref' }, { name: 'rival_vendor', description: 'the competitor named on the deal' }] },
        { schema: 'crm', name: 'accounts', columns: [{ name: 'primary_owner' }] },
        { schema: 'sales', name: 'opportunities', columns: [{ name: 'deal_ref' }] },
      ],
    } as never;
    expect(relationsWithColumnWords(source, missingFieldWords('No competitor column (such as PRIMARY_COMPETITOR) is available'), 'lost to a competitor', ['sales.opportunities'])).toEqual(['crm.deal_notes', 'crm.accounts']);
  });

  it('the wider look also reads what the team wrote about a table, below its columns', () => {
    const source = {
      relations: [
        { schema: 'crm', name: 'deal_party_role', columns: [{ name: 'deal_ref' }, { name: 'party_ref' }, { name: 'role_code' }] },
        { schema: 'crm', name: 'deals', columns: [{ name: 'deal_ref' }, { name: 'amount' }] },
      ],
    } as never;
    const words = missingFieldWords('No listed relation provides the sales rep who closed it');
    // Only the bridge's Modeling context says who closed the deal.
    expect(relationsWithColumnWords(source, words, 'amounts by sales rep', ['crm.deals'])).toEqual([]);
    expect(relationsWithColumnWords(source, words, 'amounts by sales rep', ['crm.deals'], 3, (name) => (name === 'crm.deal_party_role' ? 'Role code SR marks the sales rep who closed it' : undefined))).toEqual(['crm.deal_party_role']);
  });
});

describe('the key a warehouse join proof tests', () => {
  it('pairs a key named for its table with that table id, and keeps same-name keys first', () => {
    expect(sharedKeyPair(['OPPORTUNITY_ID', 'AMOUNT'], ['ID', 'COMPETITOR_C'], 'SFDC.OPPORTUNITY')).toEqual({ from: 'OPPORTUNITY_ID', to: 'ID' });
    expect(sharedKeyPair(['customer_id', 'amount'], ['id', 'name'], 'dev.customers')).toEqual({ from: 'customer_id', to: 'id' });
    expect(sharedKeyPair(['customer_id', 'amount'], ['customer_id', 'id'], 'dev.customers')).toEqual({ from: 'customer_id', to: 'customer_id' });
    expect(sharedKeyPair(['account_id'], ['id'], 'SFDC.OPPORTUNITY')).toBeUndefined();
    expect(sharedKeyPair(['opportunity_id'], ['name'], 'SFDC.OPPORTUNITY')).toBeUndefined();
  });
});

describe('an approved hint about one thing stays with that thing', () => {
  const capitalOne = { title: 'Capital One customer filter', guidance: 'For Capital One, filter NR_CUSTOMER_ID through fpa_netsuite2.customer COMPANYNAME.', lesson: { rule: "Resolve Capital One by UPPER(COMPANYNAME) = 'CAPITAL ONE'." } };
  const general = { title: 'Revenue is pretax', guidance: 'Unqualified revenue means pretax product revenue.', lesson: { rule: 'Use the revenue metric unless the question says gross.' } };
  it('leaves a hint that names a value out of a question that never mentions it, and keeps general hints', () => {
    expect(hintsForQuestion([capitalOne, general], 'what is the total ignored usage')).toEqual([general]);
    expect(hintsForQuestion([capitalOne, general], 'total ignored usage for Capital One')).toEqual([capitalOne, general]);
  });
});

describe('a restriction has to reach the facts', () => {
  const columns: Record<string, string[]> = {
    'sales.opportunity_enhanced': ['OPPORTUNITY_ID', 'AMOUNT', 'IS_WON'],
    'sfdc.opportunity': ['ID', 'COMPETITOR_C'],
    'nr_silver_nrdb_dl_stg.competitor_agent_analysis_v2': ['ANALYSIS_ID', 'COMPETITOR_NAME', 'WIN_RATE'],
    'raw.undocumented': [],
  };
  const columnsOf = (relation: string) => columns[relation] ?? [];
  it('keeps a table that shares a key with the reading, drops a look-alike that cannot join, and never rules out an undocumented one', () => {
    const anchors = ['sales.opportunity_enhanced'];
    expect(joinsAnyRelation('sfdc.opportunity', anchors, columnsOf)).toBe(true);
    expect(joinsAnyRelation('nr_silver_nrdb_dl_stg.competitor_agent_analysis_v2', anchors, columnsOf)).toBe(false);
    expect(joinsAnyRelation('raw.undocumented', anchors, columnsOf)).toBe(true);
    expect(joinsAnyRelation('nr_silver_nrdb_dl_stg.competitor_agent_analysis_v2', [], columnsOf)).toBe(true);
  });
});

describe('catalog hits are kept only inside the request scope', () => {
  it('maps a documented column to its admitted relation and drops a relation the scope does not admit', () => {
    const scoped = { relations: [
      { schema: 'sfdc', name: 'opportunity', columns: [{ name: 'COMPETITOR_C' }] },
      { schema: 'sales', name: 'opportunity_enhanced', columns: [{ name: 'AMOUNT' }] },
    ] } as never;
    expect(relationsFromCatalogHits([
      { objectType: 'dbt_column', name: 'COMPETITOR_C', relation: 'nr_silver.sfdc.opportunity' },
      { objectType: 'dbt_column', name: 'SECRET', relation: 'finance.payroll' },
      { objectType: 'dbt_model', name: 'opportunity_enhanced', relation: 'sales.opportunity_enhanced' },
    ], scoped, ['sales.opportunity_enhanced'])).toEqual(['sfdc.opportunity']);
  });
});

describe('a question that matches no relation hydrates none', () => {
  it('returns no candidates instead of the alphabetically first partial relations', () => {
    const source = {
      relations: [
        { schema: 'PUBLIC', name: 'AAA_FIRST', columnCompleteness: 'partial' as const, columns: [{ name: 'id' }] },
        { schema: 'PUBLIC', name: 'BBB_SECOND', columnCompleteness: 'partial' as const, columns: [{ name: 'id' }] },
      ],
    } as never;
    expect(relevantRelationsForQuestion(source, 'what is the % DOD ACM value?')).toEqual([]);
  });
});

describe('the Ask host uses AgentRunBudget remaining duration at every boundary', () => {
  it('hydrates metadata and reaches SQL with positive relative deadlines from a duration budget', async () => {
    const semanticLayer = new SemanticLayer({
      metrics: [{
        name: 'event_total', label: 'Event total', description: '', domain: 'events',
        sql: 'event_value', type: 'sum', metricType: 'simple', table: 'PUBLIC.EVENTS',
      }],
      dimensions: [],
    });
    const connection: ConnectionConfig = { driver: 'snowflake', account: 'acct', database: 'DB_B', schema: 'PUBLIC', role: 'ANALYST', warehouse: 'WH' };
    const provider = scripted([JSON.stringify({
      version: 1, kind: 'analytics', reading: 'Event total.', measures: [{ ref: 'metric:event_total' }],
      groupBy: [], display: [], filters: [], unresolved: [], provenance: { 'metric:event_total': 'q:event total' }, expectedShape: 'scalar',
    })]);
    const metadataDeadlines: number[] = [];
    const executionDeadlines: number[] = [];
    const executeQuery = vi.fn(async (
      sql: string,
      _params: unknown[],
      _variables: Record<string, unknown>,
      _connection: ConnectionConfig,
      options?: { deadlineMs?: number },
    ) => {
      // SHOW COLUMNS is asked first on Snowflake; this warehouse double does not answer it.
      if (/^SHOW COLUMNS IN /.test(sql)) {
        metadataDeadlines.push(options?.deadlineMs ?? 0);
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }
      if (sql.includes('information_schema.columns')) {
        metadataDeadlines.push(options?.deadlineMs ?? 0);
        return {
          columns: [], rowCount: 1, executionTimeMs: 1,
          rows: [{ table_catalog: 'DB_B', table_schema: 'PUBLIC', table_name: 'EVENTS', column_name: 'EVENT_VALUE', data_type: 'NUMBER', ordinal_position: 1, dql_column_total: 1 }],
        };
      }
      executionDeadlines.push(options?.deadlineMs ?? 0);
      return { columns: ['event_total'], rowCount: 1, executionTimeMs: 1, rows: [{ event_total: 7 }] };
    });
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-budget-duration',
      executor: { executeQuery } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => semanticLayer,
      getManifest: () => ({
        snapshotId: 'snapshot:budget-duration',
        manifest: {
          sources: {
            events: {
              name: 'EVENTS', origin: 'dbt', referencedBy: [],
              dbtModel: { uniqueId: 'model.events', schema: 'PUBLIC', columns: { EVENT_VALUE: { name: 'EVENT_VALUE', type: 'NUMBER' } } },
            },
          },
        } as never,
      }),
      selectProvider: async () => provider,
      semanticEngine: async () => 'native',
      compileSemantic: async () => ({ sql: 'SELECT 7 AS event_total', engine: 'native' }),
      priorIntent: () => undefined,
    });
    const budget = createAgentRunBudget({ requestedMode: 'ask' });
    expect(budget.hardDeadlineMs).toBeGreaterThan(0);
    expect(budget.remainingMs()).toBeGreaterThan(0);

    const result = await route({
      runId: 'run:budget-duration',
      request: { question: 'What is event total?', requestedMode: 'ask', runBudget: budget, signal: budget.hardSignal } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });

    expect(result.status).toBe('completed');
    expect(metadataDeadlines).toHaveLength(2);
    expect(metadataDeadlines.every((deadline) => deadline > 0)).toBe(true);
    expect(executionDeadlines).toHaveLength(1);
    expect(executionDeadlines[0]).toBeGreaterThan(0);
  });

  it('does not begin interpretation once the real run budget has expired and its hard signal is aborted', async () => {
    const expired = new AbortController();
    expired.abort(new Error('deadline elapsed'));
    const budget = createAgentRunBudget({
      requestedMode: 'ask',
      startedAtMs: 0,
      nowMs: () => 1_000_000,
      inheritedSignal: expired.signal,
      timeoutSignal: () => expired.signal,
    });
    const provider = scripted([conversation]);
    const result = await executorFor(provider, undefined)({
      runId: 'run:expired-budget',
      request: { question: 'hello', requestedMode: 'ask', runBudget: budget, signal: budget.hardSignal } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });

    expect(budget.remainingMs()).toBe(0);
    expect(provider.calls).toHaveLength(0);
    expect(result.status).toBe('blocked');
    expect(result.askPipelineReceipt?.failure).toMatchObject({ reason: 'cancelled' });
  });
});

describe('the projected vocabulary is keyed by the whole envelope selection', () => {
  const pack = { skills: [], appliedHints: [], eligible: undefined, domainBriefing: undefined };
  const envelope = (purpose: string | undefined, imports: Array<{ providerDomain: string; exportRef: string; purpose: string }>) => ({ activeDomain: 'consumer', purpose, modelAreaId: undefined, allowedImports: imports, descendants: [] });
  it('a different purpose, and therefore a different export, is a different key', () => {
    const identity = vocabularyViewKey('base', envelope('identity_lookup', [{ providerDomain: 'provider', exportRef: 'provider:provider_identity@1.0.0', purpose: 'identity_lookup' }]), pack);
    const orders = vocabularyViewKey('base', envelope('order_reporting', [{ providerDomain: 'provider', exportRef: 'provider:provider_orders@1.0.0', purpose: 'order_reporting' }]), pack);
    expect(identity).not.toBe(orders);
    expect(vocabularyViewKey('base', envelope('identity_lookup', [{ providerDomain: 'provider', exportRef: 'provider:provider_identity@1.0.0', purpose: 'identity_lookup' }]), pack)).toBe(identity);
    expect(vocabularyViewKey('base', envelope(undefined, []), pack)).not.toBe(identity);
  });
});

describe('the pipeline host without a warehouse', () => {
  it('answers a conversational turn with one interpreter send and no connection', async () => {
    const provider = scripted([conversation]);
    const result = await run(executorFor(provider, undefined), 'hi');
    expect(result.status).toBe('completed');
    expect(result.resolvedRoute).toBe('conversation');
    expect(result.answer).toBe('Hello! Ask me about the governed data.');
    expect(provider.calls).toHaveLength(1);
  });
  it('reports the missing connection verbatim only when a prepared query would execute', async () => {
    const manifest = {
      sources: [{ schema: 'dev', name: 'order_items', columns: [{ name: 'product_price', dataType: 'DOUBLE' }] }],
      blocks: [],
    };
    const provider = scripted([JSON.stringify({
      version: 1, kind: 'analytics', reading: 'Total product price.', measures: [{ ref: 'column:dev.order_items.product_price', aggregation: 'sum' }],
      groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'scalar',
    }), analytics]);
    const result = await run(executorFor(provider, manifest), 'total product price');
    // Either the relational tier prepared and execution named the missing
    // connection, or no tier could prepare without a semantic layer; in
    // neither case did interpretation itself need a warehouse.
    expect(result.status).toBe('blocked');
    expect(provider.calls.length).toBeGreaterThanOrEqual(1);
    const receipt = result.askPipelineReceipt;
    expect(receipt).toBeDefined();
    if (receipt?.failure?.stage === 'execute') expect(receipt.failure.message).toMatch(/No database connection is configured yet/);
  });
});

describe('a gap is headed by what it is', () => {
  it('no matching data is not a modeling gap', () => {
    expect(gapPresentation('not_retrieved')).toEqual({ title: 'No matching data for that period', code: 'no_data' });
    // The heading names what came back empty, not always the period.
    expect(gapPresentation('not_retrieved', 'no rows matched "Totally Imaginary Person" on the warehouse').title).toBe('No matching data for that name');
    expect(gapPresentation('not_retrieved', 'no rows matched the restriction on is_drink_item').title).toBe('No matching data under those filters');
    expect(gapPresentation('not_retrieved', 'no rows fell inside the window 2030-01-01..2031-01-01').title).toBe('No matching data for that period');
    // A certified saved query that returned nothing (run 25, I11) is headed as that, never as Certified.
    expect(gapPresentation('not_retrieved', 'the certified saved query "Reseller net sales in 2024" returned nothing for this question')).toEqual({ title: 'The certified saved query returned nothing', code: 'no_data' });
    expect(gapPresentation('not_modeled').code).toBe('modeling_gap');
    expect(gapPresentation('unsupported')).toEqual({ title: 'No answer', code: 'modeling_gap' });
    expect(gapPresentation('denied').code).toBe('policy_blocked');
    expect(gapPresentation('ambiguous').code).toBe('ambiguous');
  });
});

describe('member literal grounding', () => {
  const vocabulary = buildVocabularyIndex({
    metrics: [{ name: 'revenue', model: 'order_item', aggregation: 'sum', physical: { relation: 'dev.order_items', expr: '"dev"."order_items"."product_price"', aggregate: 'sum' } }],
    dimensions: [
      { name: 'customer_name', model: 'customers', dataType: 'string', physical: { relation: 'dev.customers', column: 'customer_name' } },
      { name: 'customer_type', model: 'customers', dataType: 'string', physical: { relation: 'dev.customers', column: 'customer_type' } },
    ],
    entities: [{ name: 'customer', model: 'customers', type: 'primary', physical: { relation: 'dev.customers', column: 'customer_id' } }],
  });
  const intent = (filters: AnalyticalIntentV1['filters']): AnalyticalIntentV1 => {
    const parsed = parseIntent({ version: 1, kind: 'analytics', reading: 'x', measures: [{ ref: 'metric:order_item.revenue' }], groupBy: [], display: [], filters, unresolved: [], provenance: {}, expectedShape: 'scalar' });
    if (!parsed.intent) throw new Error('bad intent');
    return parsed.intent;
  };
  const connection = { driver: 'duckdb' } as ConnectionConfig;
  const probes: string[] = [];
  const deps = {
    literalProbeAllowed: (relation: string, column: string) => `${relation}.${column}` === 'dev.customers.customer_name',
    probeLiteral: async (_relation: string, column: string, value: string) => {
      probes.push(`${column}=${value}`);
      return value.toLowerCase() === 'ryan byrd' ? ['Ryan Byrd'] : [];
    },
  };
  it('replaces a literal with its stored casing on an allowlisted column and says so', async () => {
    const grounded = await groundIntentLiterals(intent([{ ref: 'dimension:customers.customer_name', op: 'eq', values: ['Ryan byrd'], source: 'question' }]), vocabulary, connection, deps);
    expect(grounded.intent.filters[0]!.values).toEqual(['Ryan Byrd']);
    expect(grounded.notes).toEqual(['customer_name: "Ryan byrd" is stored as "Ryan Byrd"']);
  });
  it('records an absent member and never probes a column outside the allowlist', async () => {
    probes.length = 0;
    const grounded = await groundIntentLiterals(intent([
      { ref: 'dimension:customers.customer_name', op: 'eq', values: ['Nobody Here'], source: 'question' },
      { ref: 'dimension:customers.customer_type', op: 'eq', values: ['returning'], source: 'question' },
    ]), vocabulary, connection, deps);
    expect(grounded.intent.filters.map((filter) => filter.values)).toEqual([['Nobody Here'], ['returning']]);
    expect(grounded.notes).toEqual(['customer_name: no stored value matches "Nobody Here"']);
    expect(probes).toEqual(['customer_name=Nobody Here']);
  });
});

describe('identity behind a label', () => {
  const vocabulary = buildVocabularyIndex({
    metrics: [{ name: 'lifetime_spend', model: 'customers', aggregation: 'sum', physical: { relation: 'dev.customers', expr: '"dev"."customers"."lifetime_spend"', aggregate: 'sum' } }],
    dimensions: [{ name: 'customer_name', model: 'customers', dataType: 'string', physical: { relation: 'dev.customers', column: 'customer_name' } }],
    entities: [{ name: 'customer', model: 'customers', type: 'primary', physical: { relation: 'dev.customers', column: 'customer_id' } }],
  });
  const connection = { driver: 'duckdb' } as ConnectionConfig;
  const ask = (name: string): AnalyticalIntentV1 => parseIntent({ version: 1, kind: 'analytics', reading: 'x', measures: [{ ref: 'metric:customers.lifetime_spend' }], groupBy: [], display: [], filters: [{ ref: 'dimension:customers.customer_name', op: 'eq', values: [name], source: 'question' }], unresolved: [], provenance: {}, expectedShape: 'scalar' }).intent!;
  const members: Record<string, Array<{ key: string; label: string }>> = { 'jordan lee': [{ key: 'a', label: 'Jordan Lee' }, { key: 'b', label: 'Jordan Lee' }], 'ryan byrd': [{ key: 'r', label: 'Ryan Byrd' }] };
  const probed: string[] = [];
  const deps = {
    literalProbeAllowed: (relation: string, column: string) => `${relation}.${column}` === 'dev.customers.customer_name',
    probeLiteral: async (_relation: string, _column: string, value: string) => members[value.toLowerCase()]?.map((member) => member.label).slice(0, 1) ?? [],
    probeLabelKeys: async (_relation: string, key: string, label: string, value: string) => { probed.push(`${key}/${label}=${value}`); return members[value.toLowerCase()] ?? []; },
  };
  it('several keys behind one name make the answer one row per member, keyed, with the name displayed', async () => {
    const grounded = await groundIntentLiterals(ask('jordan lee'), vocabulary, connection, deps);
    expect(grounded.intent.groupBy).toEqual([{ ref: 'entity:customers.customer', role: 'key' }]);
    expect(grounded.intent.display).toEqual(['dimension:customers.customer_name']);
    expect(grounded.intent.expectedShape).toBe('grouped');
    expect(grounded.intent.filters[0]!.values).toEqual(['Jordan Lee']);
    expect(grounded.notes).toContain('identity: 2 customers share the name "Jordan Lee"; one row per customer, keyed by customer_id');
    expect(grounded.intent.provenance['entity:customers.customer']).toMatch(/host:2 customers share/);
  });
  it('one key leaves the scalar alone and says whom it identifies; a column outside the allowlist is never probed', async () => {
    probed.length = 0;
    const one = await groundIntentLiterals(ask('ryan byrd'), vocabulary, connection, deps);
    expect(one.intent.groupBy).toEqual([]);
    expect(one.notes).toContain('identity: "Ryan Byrd" identifies one customer');
    const closed = await groundIntentLiterals(ask('jordan lee'), vocabulary, connection, { ...deps, literalProbeAllowed: () => false });
    expect(closed.intent.groupBy).toEqual([]);
    expect(probed).toEqual(['customer_id/customer_name=Ryan Byrd']);
  });
});

describe('executed rows', () => {
  it('calendar cells become ISO instants so narration, persistence and the table read one value', () => {
    const row = normalizeExecutedRow({ month: new Date('2025-03-01T00:00:00.000Z'), revenue: 12.5, name: 'Ryan Byrd', empty: null });
    expect(row).toEqual({ month: '2025-03-01T00:00:00.000Z', revenue: 12.5, name: 'Ryan Byrd', empty: null });
    const untouched = { revenue: 1 };
    expect(normalizeExecutedRow(untouched)).toBe(untouched);
  });
});

describe('physical trace spans', () => {
  it('a value probe is one search_values tool span carrying fingerprints only, and a failed probe finishes as an error', async () => {
    const spans: string[] = [];
    const connection = { driver: 'duckdb' } as ConnectionConfig;
    const request = { question: 'q', requestedMode: 'ask' } as AgentRunRequest;
    const probes = tracedProbes({
      literalProbeAllowed: () => true,
      probeLiteral: async () => ['Ryan Byrd'],
      probeLabelKeys: async () => { throw new Error('boom'); },
      traceExecution: (_request, span) => { spans.push(span.name === 'tool.call' ? `${span.name}:${span.toolKind}:${span.inputFingerprint.length}` : span.name); return { finish: (outcome, extra) => { spans.push(`finish:${outcome}${extra?.safeErrorCode ? `:${extra.safeErrorCode}` : ''}`); } }; },
    }, request);
    expect(await probes.probeLiteral!('dev.customers', 'customer_name', 'ryan byrd', connection)).toEqual(['Ryan Byrd']);
    await expect(probes.probeLabelKeys!('dev.customers', 'customer_id', 'customer_name', 'ryan byrd', connection)).rejects.toThrow('boom');
    expect(spans).toEqual(['tool.call:search_values:24', 'finish:ok', 'tool.call:search_values:24', 'finish:error:probe_failure']);
    // Without a tracer the deps are handed through untouched.
    const plain = { literalProbeAllowed: () => true, probeLiteral: async () => [] };
    expect(tracedProbes(plain, request)).toBe(plain);
  });
});

describe('a certified block is compiled and bound like every other surface runs it', () => {
  const blockSource = `// dql-format: 1
block "top_players" {
  domain = "nba"
  type = "custom"
  status = "certified"
  description = "Top players by points between two calendar years."
  owner = "x"
  outputs = ["player_name", "total_points"]
  params {
    season_start = 2016
    season_end = 2017
    top_n = 5
  }
  query = """
    SELECT player_name, SUM(pts) AS total_points FROM dev.player_game_stats
    WHERE CAST(strftime('%Y', game_date) AS INTEGER) BETWEEN \${season_start} AND \${season_end}
    GROUP BY player_name ORDER BY total_points DESC LIMIT \${top_n}
  """
}
`;
  it('binds declared defaults and values the question states, in placeholder order, and leaves no template', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'dql-block-'));
    mkdirSync(join(root, 'blocks'), { recursive: true });
    writeFileSync(join(root, 'blocks', 'top_players.dql'), blockSource);
    const entry = { ref: 'block:nba.top_players', kind: 'block', name: 'top_players', aliases: [], roles: [], sourcePath: 'blocks/top_players.dql', contract: { outputs: ['player_name', 'total_points'], measures: [], groupBy: [], staticScope: [], allowedFilters: [], parameters: ['season_start', 'season_end', 'top_n'], structural: true } } as never;
    const prepared = prepareBlockForAsk(root, entry, { question: 'Top 3 players by points in 2016 and 2017' }, 'sqlite');
    expect(prepared && 'sql' in prepared ? prepared.sql : prepared).toMatch(/BETWEEN \$1 AND \$2[\s\S]*LIMIT \$3/);
    if (!prepared || !('sql' in prepared)) return;
    expect(prepared.sql).not.toMatch(/\$\{/);
    expect(prepared.params).toEqual([2016, 2017, 3]);
    expect(prepared.parameters.map((parameter) => `${parameter.name}:${parameter.source}`)).toEqual(['season_start:question', 'season_end:question', 'top_n:question']);
    const defaults = prepareBlockForAsk(root, entry, { question: 'who are the top players' }, 'sqlite');
    expect(defaults && 'params' in defaults ? defaults.params : defaults).toEqual([2016, 2017, 5]);
  });
  it('a block without a declaration on disk is usable only when it has no parameters', () => {
    const plain = { ref: 'block:x.plain', kind: 'block', name: 'plain', aliases: [], roles: [], sql: 'SELECT 1 AS one' } as never;
    expect(prepareBlockForAsk('/nowhere', plain, {})).toEqual({ sql: 'SELECT 1 AS one', params: [], parameters: [] });
    const templated = { ref: 'block:x.t', kind: 'block', name: 't', aliases: [], roles: [], sql: 'SELECT 1 WHERE y = ${limit}' } as never;
    expect(prepareBlockForAsk('/nowhere', templated, {})).toMatchObject({ error: expect.stringMatching(/not available/) });
  });
});

describe('a connection remembers what it cannot see', () => {
  const key = 'snowflake|acme|ANALYTICS';
  it('a relation the warehouse denied once is refused before the next query, and a success forgets it', () => {
    resetRelationEvidence();
    const sql = 'SELECT COUNT(*) FROM "ANALYTICS"."DEV"."FCT_PLAYER_JOURNEY" AS j JOIN "ANALYTICS"."DEV"."GAMES" g ON g.id = j.id';
    expect(knownMissingRelation(key, sql)).toBeUndefined();
    recordRelationEvidence(key, sql, classifyWarehouseError("Object 'ANALYTICS.DEV.FCT_PLAYER_JOURNEY' does not exist."), "Object 'ANALYTICS.DEV.FCT_PLAYER_JOURNEY' does not exist.");
    expect(knownMissingRelation(key, sql)).toBe('ANALYTICS.DEV.FCT_PLAYER_JOURNEY');
    // Another connection knows nothing about it.
    expect(knownMissingRelation('duckdb|jaffle', sql)).toBeUndefined();
    // The same table under a different qualifier is the same table.
    expect(knownMissingRelation(key, 'SELECT 1 FROM dev.fct_player_journey')).toBe('ANALYTICS.DEV.FCT_PLAYER_JOURNEY');
    recordRelationEvidence(key, 'SELECT 1 FROM dev.fct_player_journey');
    expect(knownMissingRelation(key, sql)).toBeUndefined();
  });
  it('a failure that names no single relation teaches nothing, and a syntax error is never a missing table', () => {
    resetRelationEvidence();
    recordRelationEvidence(key, 'SELECT 1 FROM a.b JOIN a.c ON TRUE', classifyWarehouseError('SQL compilation error: object does not exist'));
    expect(knownMissingRelation(key, 'SELECT 1 FROM a.b')).toBeUndefined();
    recordRelationEvidence(key, 'SELECT 1 FROM a.b', classifyWarehouseError('SQL compilation error: syntax error line 1 at position 7'));
    expect(knownMissingRelation(key, 'SELECT 1 FROM a.b')).toBeUndefined();
  });
  it('does not turn Snowflake’s ambiguous missing-or-not-authorized wording into cached absence', () => {
    resetRelationEvidence();
    const sql = 'SELECT 1 FROM "ANALYTICS"."DEV"."FCT_PLAYER_JOURNEY"';
    const message = "Object 'ANALYTICS.DEV.FCT_PLAYER_JOURNEY' does not exist or not authorized.";
    recordRelationEvidence(key, sql, classifyWarehouseError(message), message);
    expect(knownMissingRelation(key, sql)).toBeUndefined();
  });
  it('the key is the account and database, never a credential', () => {
    const config = { driver: 'snowflake', account: 'acme', database: 'ANALYTICS', schema: 'DEV', username: 'svc', password: 'secret', token: 'tok' } as ConnectionConfig;
    const composed = connectionKey(config);
    expect(composed).toContain('acme');
    expect(composed).toContain('ANALYTICS');
    expect(composed).not.toContain('secret');
    expect(composed).not.toContain('tok');
  });
});

describe('the members a name could mean', () => {
  it('reads the column the query already filtered, bounded and case-insensitively', () => {
    const sql = memberCandidatesSql('TRANSFORMED.local_player_game_facts', 'player_name', (name) => `"${name}"`);
    expect(sql).toContain('FROM "TRANSFORMED"."local_player_game_facts"');
    expect(sql).toContain('LOWER(CAST("player_name" AS VARCHAR)) LIKE ?');
    expect(sql).toContain('LIMIT 7');
    expect(sql).toContain('DISTINCT');
    // The exact spelling in other capitals comes first, inside the limit.
    expect(sql).toContain('ORDER BY LENGTH(CAST("player_name" AS VARCHAR)), 1');
  });
  it('keeps a quoted dot inside a physical database identifier', () => {
    const sql = memberCandidatesSql('"Db.With.Dot"."Public"."Events"', 'EventId', (name) => `"${name}"`);
    expect(sql).toContain('FROM "Db.With.Dot"."Public"."Events"');
    expect(sql).not.toContain('"Db"."With"."Dot"');
  });
});

describe('Snowflake physical metadata identity', () => {
  it('keeps quoted dotted databases separate in probes and never chooses an ambiguous short alias', () => {
    const sql = relationColumnsProbeSql([
      '"Db.With.Dot"."Public"."Events"',
      'DB_B.PUBLIC.EVENTS',
    ])!;
    expect(sql).toContain('FROM "Db.With.Dot".information_schema.columns');
    expect(sql).toContain('FROM DB_B.information_schema.columns');
    expect(sql).toContain('UNION ALL');
    expect(sql).toContain("table_catalog");

    const databases = relationDatabases({
      dbtProvenance: {
        nodes: {
          a: { relation: 'DB_A.PUBLIC.EVENTS' },
          b: { relation: 'DB_B.PUBLIC.EVENTS' },
        },
      },
    });
    expect(databases.size).toBe(0);
    expect(physicalRelationName('PUBLIC.EVENTS', databases, 'snowflake')).toBe('PUBLIC.EVENTS');
  });

  it('keeps the relation identity while using the local information schema for DuckDB', () => {
    const sql = relationColumnsProbeSql(['MAIN.PUBLIC.EVENTS'], 1, 0, 'duckdb')!;
    expect(sql).toContain('FROM information_schema.columns');
    expect(sql).not.toContain('FROM MAIN.information_schema.columns');
    expect(sql).toContain("'MAIN' AS table_catalog");
  });

  it('reads SQLite columns from its pragmas, for every attached schema, with no catalog', async () => {
    const sql = relationColumnsProbeSql(['main.cards', 'dev.orders'], 2, 0, 'sqlite')!;
    expect(sql).not.toContain('CURRENT_DATABASE');
    expect(sql).not.toContain('information_schema.columns');
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE cards (id INTEGER, name TEXT, type TEXT); ATTACH DATABASE ':memory:' AS dev; CREATE TABLE dev.orders (order_id INTEGER, amount REAL)`);
    const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
    expect(rows.map((row) => `${row.table_schema}.${row.table_name}.${row.column_name}`)).toEqual([
      'dev.orders.order_id', 'dev.orders.amount', 'main.cards.id', 'main.cards.name', 'main.cards.type',
    ]);
    expect(rows.every((row) => row.table_catalog === null && row.dql_column_total !== undefined)).toBe(true);
    const relations = relationsFromProbeRows(rows, true, 0);
    expect(relations.find((relation) => relation.name === 'cards')).toMatchObject({ columnCompleteness: 'complete' });
    db.close();
  });

  it('maps a probe result only to the exact requested database and keys cache evidence by role', () => {
    const [mapped] = underAskedNames([
      { database: 'DB_A', schema: 'PUBLIC', name: 'EVENTS', columns: [{ name: 'EVENT_ID', dataType: 'NUMBER' }], columnCompleteness: 'partial' },
    ], ['DB_A.PUBLIC.EVENTS', 'DB_B.PUBLIC.EVENTS']);
    expect(mapped?.binding?.database?.value).toBe('DB_A');
    expect(mapped?.binding?.table.value).toBe('EVENTS');
    const base = { driver: 'snowflake', account: 'acme', database: 'DB_A', schema: 'PUBLIC', warehouse: 'WH', username: 'analyst' } as ConnectionConfig;
    expect(connectionKey({ ...base, role: 'ROLE_A' })).not.toBe(connectionKey({ ...base, role: 'ROLE_B' }));
  });

  it('marks metadata completeness per relation and carries an exact page cursor', () => {
    const rows = [
      ...Array.from({ length: 800 }, (_, index) => ({ table_catalog: 'DB_A', table_schema: 'PUBLIC', table_name: 'EVENTS', column_name: `A_${index}`, data_type: 'NUMBER', dql_column_total: 801 })),
      { table_catalog: 'DB_B', table_schema: 'PUBLIC', table_name: 'EVENTS', column_name: 'B_ONLY', data_type: 'NUMBER', dql_column_total: 1 },
    ];
    const relations = relationsFromProbeRows(rows);
    expect(relations.find((relation) => relation.database === 'DB_A')).toMatchObject({ columnCompleteness: 'partial', truncated: true });
    expect(relations.find((relation) => relation.database === 'DB_B')).toMatchObject({ columnCompleteness: 'complete' });
    expect(relationColumnsProbeSql(['DB_A.PUBLIC.EVENTS'], 1, 800)).toContain('dql_column_page > 800');
  });
});

describe('the Snowflake column probe asks SHOW COLUMNS first', () => {
  it('maps SHOW COLUMNS rows, including JSON data types, into complete probe relations', () => {
    const rows = snowflakeShowColumnsRows([
      { table_name: 'OPPORTUNITIES', schema_name: 'SALES', column_name: 'AMOUNT', data_type: '{"type":"FIXED","precision":38,"scale":2,"nullable":true}', database_name: 'DB_A' },
      { table_name: 'OPPORTUNITIES', schema_name: 'SALES', column_name: 'STAGE', data_type: '{"type":"TEXT","length":16777216,"nullable":true}', database_name: 'DB_A' },
      { table_name: 'OPPORTUNITIES', schema_name: 'SALES', column_name: 'CLOSE_DATE', data_type: '{"type":"DATE","nullable":true}', database_name: 'DB_A' },
    ]);
    expect(rows.map((row) => [row.table_catalog, row.table_schema, row.table_name, row.column_name, row.data_type, row.dql_column_total])).toEqual([
      ['DB_A', 'SALES', 'OPPORTUNITIES', 'AMOUNT', 'NUMBER(38,2)', 3],
      ['DB_A', 'SALES', 'OPPORTUNITIES', 'STAGE', 'VARCHAR(16777216)', 3],
      ['DB_A', 'SALES', 'OPPORTUNITIES', 'CLOSE_DATE', 'DATE', 3],
    ]);
    const relations = relationsFromProbeRows(rows, true, 0);
    expect(relations).toHaveLength(1);
    expect(relations[0]).toMatchObject({ database: 'DB_A', schema: 'SALES', name: 'OPPORTUNITIES', columnCompleteness: 'complete' });
    expect(relations[0]!.columns.map((column) => column.dataType)).toEqual(['NUMBER(38,2)', 'VARCHAR(16777216)', 'DATE']);
  });

  it('hydrates a Snowflake relation with SHOW COLUMNS and never scans information_schema when it answers', async () => {
    const semanticLayer = new SemanticLayer({
      metrics: [{ name: 'event_total', label: 'Event total', description: '', domain: 'events', sql: 'event_value', type: 'sum', metricType: 'simple', table: 'PUBLIC.EVENTS' }],
      dimensions: [],
    });
    const connection: ConnectionConfig = { driver: 'snowflake', account: 'acct', database: 'DB_B', schema: 'PUBLIC', role: 'ANALYST', warehouse: 'WH' };
    const provider = scripted([JSON.stringify({
      version: 1, kind: 'analytics', reading: 'Event total.', measures: [{ ref: 'metric:event_total' }],
      groupBy: [], display: [], filters: [], unresolved: [], provenance: { 'metric:event_total': 'q:event total' }, expectedShape: 'scalar',
    })]);
    const statements: string[] = [];
    const executeQuery = vi.fn(async (sql: string) => {
      statements.push(sql);
      if (/^SHOW COLUMNS IN /.test(sql)) {
        return { columns: [], rowCount: 1, executionTimeMs: 1, rows: [{ table_name: 'EVENTS', schema_name: 'PUBLIC', column_name: 'EVENT_VALUE', data_type: '{"type":"FIXED","precision":38,"scale":0}', database_name: 'DB_B' }] };
      }
      if (sql.includes('information_schema.columns')) throw new Error('information_schema must not be scanned when SHOW COLUMNS answered');
      return { columns: ['event_total'], rowCount: 1, executionTimeMs: 1, rows: [{ event_total: 7 }] };
    });
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-show-columns',
      executor: { executeQuery } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => semanticLayer,
      getManifest: () => ({
        snapshotId: 'snapshot:show-columns',
        manifest: { sources: { events: { name: 'EVENTS', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.events', schema: 'PUBLIC', columns: { EVENT_VALUE: { name: 'EVENT_VALUE', type: 'NUMBER' } } } } } } as never,
      }),
      selectProvider: async () => provider,
      semanticEngine: async () => 'native',
      compileSemantic: async () => ({ sql: 'SELECT 7 AS event_total', engine: 'native' }),
      priorIntent: () => undefined,
    });
    const result = await route({
      runId: 'run:show-columns',
      request: { question: 'What is event total?', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(result.status).toBe('completed');
    // The connection's database qualifies the relation, so SHOW asks the exact object.
    expect(statements.filter((sql) => /^SHOW COLUMNS IN /.test(sql))).toEqual(['SHOW COLUMNS IN DB_B.PUBLIC.EVENTS']);
    expect(statements.some((sql) => sql.includes('information_schema.columns'))).toBe(false);
    expect(result.askPipelineReceipt?.physicalBindings?.find((binding) => /EVENTS$/i.test(binding.relation))?.completeness).toBe('complete');
  });
});

describe('an out-of-scope ref spelled with the wrong kind and a schema is still explained', () => {
  // The fixture holds the city as a DIMENSION of the team directory; the model
  // wrote it as a schema-qualified COLUMN. The owning domain is still known.
  const inventory = buildVocabularyIndex({
    dimensions: [{ name: 'city', model: 'team_directory', label: 'City', dataType: 'string', physical: { relation: 'TRANSFORMED.dim_teams_cleansed', column: 'city' } }],
    relations: [{ schema: 'TRANSFORMED', name: 'dim_teams_cleansed', columns: [], domain: 'nba.games', domains: ['nba.games'] }],
  });
  it('finds the dimension by its dotted tail and names its owning domain', () => {
    const explained = explainOutOfScope([{ path: 'display[0]', message: 'column:TRANSFORMED.team_directory.city is not in the vocabulary' }], inventory, { activeDomain: 'nba.performance', purpose: undefined })!;
    expect(explained.refs).toEqual([{ ref: 'column:TRANSFORMED.team_directory.city', domain: 'nba.games' }]);
    expect(explained.message).toContain('owned by nba.games');
  });
  it('never guesses from a bare field name on a relation nobody holds', () => {
    expect(explainOutOfScope([{ path: 'display[0]', message: 'column:TRANSFORMED.nowhere.city is not in the vocabulary' }], inventory, { activeDomain: 'nba.performance', purpose: undefined })).toBeUndefined();
  });
});

describe('a run that cannot reach an AI model says so, with its story', () => {
  it('keeps the specific reason and a failed step instead of a generic sentence', async () => {
    const executor = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/none', executor: {} as QueryExecutor,
      resolveConnection: async () => { throw new Error('unused'); },
      getSemanticLayer: () => undefined,
      getManifest: () => ({ manifest: {} as never, snapshotId: 'snapshot:no-provider' }),
      selectProvider: async () => undefined,
      compileSemantic: async () => { throw new Error('unused'); },
      priorIntent: () => undefined,
    });
    const result = await run(executor, 'total revenue');
    expect(result.answer).toContain('No AI model is configured');
    expect(result.askPipelineReceipt?.story).toEqual([expect.objectContaining({ title: 'No AI provider is connected', state: 'failed', detail: expect.stringContaining('No AI model is configured') })]);
    // No model ran, so the run says so: nothing may label it AI-generated (round 3).
    expect(result.artifacts?.[0]).toEqual(expect.objectContaining({ title: 'Ask needs an AI provider', payload: expect.objectContaining({ providerMissing: true, refusalCode: 'provider_error' }) }));
    expect((result.artifacts?.[0]?.payload as Record<string, unknown>).executionError).toBeUndefined();
  });
});

describe('the schema lane on the host: no governed reading, the AI drafts SQL from the tables it inspects', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const manifest = { sources: { opportunities: { name: 'opportunities', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.opportunities', schema: 'sales', columns: { opportunity_id: { name: 'opportunity_id' }, stage: { name: 'stage' }, competitor: { name: 'competitor' }, amount: { name: 'amount' } } } } } };
  const unreadable = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Lost deals to a competitor.', measures: [{ ref: 'metric:crm.lost_deal_count' }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'scalar' });
  const drafter = (draft: string): AgentProvider & { draftPrompts: string[] } => {
    const draftPrompts: string[] = [];
    return {
      name: 'ollama', draftPrompts, available: async () => true,
      generate: async (messages) => {
        if (messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) { draftPrompts.push(messages.map((message) => message.content).join('\n')); return draft; }
        return unreadable;
      },
    };
  };
  const routeFor = (provider: AgentProvider, statements: string[]) => createAskPipelineRouteExecutor({
    projectRoot: '/tmp/ask-schema-lane',
    executor: { executeQuery: vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes('information_schema.columns')) {
        return { columns: [], rowCount: 4, executionTimeMs: 1, rows: ['opportunity_id', 'stage', 'competitor', 'amount'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: column === 'amount' ? 'DOUBLE' : 'VARCHAR' })) };
      }
      return { columns: ['lost_deals'], rowCount: 1, executionTimeMs: 1, rows: [{ lost_deals: 12 }] };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:schema-lane', manifest: manifest as never }),
    selectProvider: async () => provider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
  });
  const ask = (route: ReturnType<typeof createAskPipelineRouteExecutor>) => route({
    runId: 'run:schema-lane',
    request: { question: 'How many opportunities did we lose to Splunk?', requestedMode: 'ask' } as AgentRunRequest,
    route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
  });

  it('drafts one statement over the inspected opportunities table, runs it, and labels the answer review-required', async () => {
    const provider = drafter("SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'");
    const statements: string[] = [];
    const result = await ask(routeFor(provider, statements));
    expect(provider.draftPrompts).toHaveLength(1);
    expect(provider.draftPrompts[0]).toContain('WHY NO GOVERNED ANSWER');
    expect(provider.draftPrompts[0]).toContain('competitor');
    expect(statements.some((sql) => sql.includes('FROM sales.opportunities WHERE'))).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.askPipelineReceipt?.executed?.tier).toBe('exploratory');
    expect(result.answer).toContain('Source: SQL written by AI from the opportunities table');
    expect(result.artifacts?.find((artifact) => artifact.kind === 'answer')?.title).toBe('AI-generated answer');
    expect(result.trustState).toBe('review_required');
  });

  it('a drafted statement that leaves out a value the question states is fixed once, then run (one row: no row guard)', async () => {
    const provider = drafter('');
    const prompts: string[] = [];
    provider.generate = async (messages) => {
      if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
      prompts.push(messages.map((message) => message.content).join('\n'));
      return prompts.length === 1
        ? "SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost'"
        : "SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'";
    };
    const statements: string[] = [];
    const result = await ask(routeFor(provider, statements));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('NOTE: The previous statement was not run because it does not apply "Splunk" from the question');
    // A COUNT(*) with no GROUP BY returns one row: no row guard, so a saved
    // query made from it is not read as a "Top 501" (V8 B5).
    expect(statements.filter((sql) => !sql.includes('information_schema'))).toEqual([
      "SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'",
    ]);
    expect(result.status).toBe('completed');
    // What it filters on stays with the answer's proof (How it was answered), never in the answer text (V13).
    expect(result.answer).not.toContain('filters on');
    expect(JSON.stringify(result.artifacts?.[0]?.payload)).toContain("applied on the data: LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'");
    // The run keeps what each drafting call was for and what it returned, and
    // the checks as verdicts: a failed stated-value check, then a passing one.
    const drafts = (result.askPipelineReceipt?.dispatches ?? []).filter((dispatch) => dispatch.purpose === 'intent:draft');
    expect(drafts.map((dispatch) => [dispatch.label, dispatch.outcome])).toEqual([['draft', 'sql'], ['fix', 'sql']]);
    expect(drafts[1]!.reply).toContain("LOWER(competitor) = 'splunk'");
    const stated = (result.askPipelineReceipt?.checks ?? []).filter((check) => check.id === 'stated_values');
    expect(stated.map((check) => [check.attempt, check.passed])).toEqual([[1, false], [2, true]]);
    expect(stated[0]!.message).toContain('"Splunk"');
  });

  it('a statement rejected for a column the table does not have is corrected once, with the reason', async () => {
    const provider = drafter('');
    const prompts: string[] = [];
    provider.generate = async (messages) => {
      if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
      prompts.push(messages.map((message) => message.content).join('\n'));
      return prompts.length === 1
        ? "SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(rival_vendor) = 'splunk'"
        : "SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'";
    };
    const statements: string[] = [];
    const result = await ask(routeFor(provider, statements));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('NOTE: The previous statement was rejected before running: the drafted SQL');
    expect(result.status).toBe('completed');
  });

  it('a value the draft keeps leaving out is refused, named, and never run', async () => {
    const provider = drafter("SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost'");
    const statements: string[] = [];
    const result = await ask(routeFor(provider, statements));
    expect(provider.draftPrompts).toHaveLength(2);
    expect(statements.every((sql) => sql.includes('information_schema'))).toBe(true);
    expect(result.status).not.toBe('completed');
    expect(JSON.stringify(result)).toContain('failed a check: it does not apply \\"Splunk\\" from the question');
  });

  it('a decline over the first tables searches every table for the missing field, adds it, and drafts again', async () => {
    const wide = { sources: {
      opportunities: { name: 'opportunities', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.opportunities', schema: 'sales', columns: { opportunity_id: { name: 'opportunity_id' }, deal_ref: { name: 'deal_ref' }, stage: { name: 'stage' } } } },
      deal_notes: { name: 'deal_notes', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.deal_notes', schema: 'crm', columns: { deal_ref: { name: 'deal_ref' }, rival_vendor: { name: 'rival_vendor', description: 'the competitor named on the deal' } } } },
    } };
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return prompts.length === 1
          ? 'NO_SQL: No competitor column is available in sales.opportunities.'
          : "SELECT COUNT(*) AS lost_deals FROM sales.opportunities o JOIN crm.deal_notes d ON d.deal_ref = o.deal_ref WHERE LOWER(o.stage) = 'closed lost' AND LOWER(d.rival_vendor) = 'splunk'";
      },
    };
    const statements: string[] = [];
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-schema-lane-wide',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        statements.push(sql);
        // A join key that does not repeat on either side: the probe returns no rows.
        if (/HAVING COUNT\(\*\) > 1/.test(sql)) return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
        if (sql.includes('information_schema.columns')) {
          const rows = [
            ...(/'opportunities'/.test(sql) ? ['opportunity_id', 'deal_ref', 'stage'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: 'VARCHAR' })) : []),
            ...(/'deal_notes'/.test(sql) ? ['deal_ref', 'rival_vendor'].map((column) => ({ table_schema: 'crm', table_name: 'deal_notes', column_name: column, data_type: 'VARCHAR' })) : []),
          ];
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: ['lost_deals'], rowCount: 1, executionTimeMs: 1, rows: [{ lost_deals: 4 }] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:schema-lane-wide', manifest: wide as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    const result = await ask(route);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain('crm.deal_notes');
    expect(prompts[1]).toContain('crm.deal_notes');
    expect(prompts[1]).toContain('NOTE: A first draft over sales.opportunities found no field for this');
    expect(result.status).toBe('completed');
    expect(result.askPipelineReceipt?.story?.some((entry) => entry.title === 'Searched every table for the missing field: found crm.deal_notes')).toBe(true);
    // The second call looked again with more tables; it did not fix a failed check.
    const drafts = (result.askPipelineReceipt?.dispatches ?? []).filter((dispatch) => dispatch.purpose === 'intent:draft');
    expect(drafts.map((dispatch) => [dispatch.label, dispatch.outcome])).toEqual([['draft', 'declined'], ['widen', 'sql']]);
  });

  describe('a statement that reads a total of every kind gets one second look (new-user test B1)', () => {
    const tables: Record<string, string[]> = {
      local_team_season_facts: ['team_name', 'season', 'wins'],
      local_team_game_facts: ['game_id', 'team_name', 'season', 'win'],
    };
    const nba = {
      sources: Object.fromEntries(Object.entries(tables).map(([name, columns]) => [name, { name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'nba', columns: Object.fromEntries(columns.map((column) => [column, { name: column }])) } }])),
      modeling: { rules: {
        'nba.team_season_sums_every_game_id': {
          localId: 'team_season_sums_every_game_id', domain: 'nba', status: 'draft',
          expression: "LOCAL_TEAM_SEASON_FACTS adds up every row of LOCAL_TEAM_GAME_FACTS, every first character of GAME_ID included: WINS totals 41,201, as WIN does in LOCAL_TEAM_GAME_FACTS. For one kind (one first character of GAME_ID), sum LOCAL_TEAM_GAME_FACTS filtered on it: CAST(GAME_ID AS VARCHAR) LIKE '2%' gives 36,288.",
        },
        'nba.game_id_first_character': {
          localId: 'game_id_first_character', domain: 'nba', status: 'draft',
          expression: "Every GAME_ID in LOCAL_TEAM_GAME_FACTS has 8 characters, and the first one takes 4 values: 1 (3,288 rows), 2 (45,948 rows), 4 (3,356 rows), 5 (26 rows). The first character is a code, such as a type: filter on it with CAST(GAME_ID AS VARCHAR) LIKE '2%'.",
        },
      } },
    };
    const totals = 'SELECT team_name, wins FROM nba.local_team_season_facts WHERE season = 2015 ORDER BY wins DESC LIMIT 1';
    const oneKind = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '2%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
    const askNba = async (question: string, second: string, first: string = totals, manifest: unknown = nba, prior?: { intent: unknown; reading?: string }) => {
      const prompts: string[] = [];
      const readings: string[] = [];
      const provider: AgentProvider = {
        name: 'ollama', available: async () => true,
        generate: async (messages) => {
          if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) { readings.push(messages[0]!.content); return prior?.reading ? unreadable.replace('Lost deals to a competitor.', prior.reading) : unreadable; }
          const prompt = messages.map((message) => message.content).join('\n');
          prompts.push(prompt);
          return /Read the question again|A first draft found no field for this|but the question asks about|by either of its parts/.test(prompt) ? second : first;
        },
      };
      const statements: string[] = [];
      const route = createAskPipelineRouteExecutor({
        projectRoot: '/tmp/ask-schema-lane-kinds',
        executor: { executeQuery: vi.fn(async (sql: string) => {
          statements.push(sql);
          if (sql.includes('information_schema.columns')) {
            const rows = Object.entries(tables).flatMap(([name, columns]) => new RegExp(`'${name}'`).test(sql)
              ? columns.map((column) => ({ table_schema: 'nba', table_name: name, column_name: column, data_type: /wins?$|season/.test(column) ? 'NUMBER' : 'VARCHAR' }))
              : []);
            return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
          }
          return { columns: ['team_name', 'wins'], rowCount: 1, executionTimeMs: 1, rows: [{ team_name: 'Golden State Warriors', wins: 73 }] };
        }) } as unknown as QueryExecutor,
        resolveConnection: async () => connection,
        getSemanticLayer: () => undefined,
        getManifest: () => ({ snapshotId: 'snapshot:schema-lane-kinds', manifest: manifest as never }),
        selectProvider: async () => provider,
        compileSemantic: async () => { throw new Error('no semantic layer'); },
        priorIntent: () => prior as never,
      });
      const result = await route({
        runId: 'run:schema-lane-kinds',
        request: { question, requestedMode: 'ask', ...(prior ? { threadId: 'thr:schema-lane-kinds' } : {}) } as AgentRunRequest,
        route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
      });
      return { prompts, readings, statements: statements.filter((sql) => !sql.includes('information_schema')), result };
    };

    it('a question about one kind is answered from the table the total adds up, filtered on that kind', async () => {
      const { prompts, readings, statements, result } = await askNba('Which team had the most regular season wins in 2015?', oneKind);
      // The reading step is not told about kinds: telling it made it treat "regular season" as a value to match.
      expect(readings[0]).not.toContain('KINDS OF GAME');
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain('model rule team_season_sums_every_game_id');
      expect(prompts[0]).toContain('- kinds of game: the first character of GAME_ID says what kind of game a row is (1, 2, 4, 5');
      expect(prompts[1]).toContain('the statement reads LOCAL_TEAM_SEASON_FACTS, which adds up all of LOCAL_TEAM_GAME_FACTS, every kind of GAME_ID together');
      expect(prompts[1]).toContain('the first character of GAME_ID codes kinds of game: 1 (3,288 rows), 2 (45,948 rows)');
      expect(prompts[1]).toContain('nba.local_team_game_facts');
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain("FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '2%'");
      expect(result.status).toBe('completed');
      expect(JSON.stringify(result)).not.toMatch(/it counts every kind of game together/i);
      expect(result.answer).toContain('It counts only games whose GAME_ID starts with 2, one kind of game');
      const story = result.askPipelineReceipt?.story ?? [];
      expect(story.some((entry) => entry.title.startsWith('The SQL reads LOCAL_TEAM_SEASON_FACTS, a total of every kind of GAME_ID'))).toBe(true);
    });

    it('a question about every kind keeps the total, and the answer says it counts every kind', async () => {
      const { prompts, statements, result } = await askNba('Which team had the most wins in 2015?', totals);
      expect(prompts).toHaveLength(2);
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain('FROM nba.local_team_season_facts WHERE season = 2015');
      expect(result.status).toBe('completed');
      expect(result.answer).toContain('It counts every kind of game together (GAME_ID starting with 1, 2, 4 or 5); to count one kind, name it in the question');
    });

    it('a drafter that finds no field for a named kind is shown the kinds before every table is searched', async () => {
      const playoffs = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '4%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
      const { prompts, statements, result } = await askNba('Which team won the most playoff games in 2015?', playoffs, 'NO_SQL: No column identifies playoff games.');
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain('A first draft found no field for this ("No column identifies playoff games.")');
      expect(prompts[1]).toContain('the first character of GAME_ID codes kinds of game');
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain("CAST(game_id AS VARCHAR) LIKE '4%'");
      expect(result.status).toBe('completed');
      expect(result.answer).toContain('It counts only games whose GAME_ID starts with 4, one kind of game');
      const drafts = (result.askPipelineReceipt?.dispatches ?? []).filter((dispatch) => dispatch.purpose === 'intent:draft');
      expect(drafts.map((dispatch) => [dispatch.label, dispatch.outcome])).toEqual([['draft', 'declined'], ['widen', 'sql']]);
    });

    it('says the game types in the names the rule gives them, without the column detail (V9 retest, V3 tester retest)', async () => {
      const namedRule = "Every GAME_ID in LOCAL_TEAM_GAME_FACTS has 8 characters, and the first one takes 4 values: 1 (preseason games, 3,288 rows), 2 (regular-season games, 45,948 rows), 4 (playoff games, 3,356 rows), 5 (play-in games, 26 rows).";
      const manifest = { ...nba, modeling: { rules: { ...nba.modeling.rules, 'nba.game_id_first_character': { ...nba.modeling.rules['nba.game_id_first_character'], expression: namedRule } } } };
      const playoffs = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '4%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
      const one = await askNba('Which team won the most playoff games in 2015?', playoffs, 'NO_SQL: No column identifies playoff games.', manifest);
      expect(one.result.answer).toContain('It counts only playoff games.');
      // The reading names the kind, never the column that codes it; the SQL keeps the filter.
      expect(one.result.answer).not.toMatch(/GAME_ID starting with|starts with 4/);
      const every = 'SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 GROUP BY team_name ORDER BY wins DESC LIMIT 1';
      const all = await askNba('Which team won the most games in 2015?', every, every, manifest);
      expect(all.result.answer).toContain('It counts every kind of game together: preseason, regular-season, playoff and play-in games; to count one kind, name it in the question');
      expect(all.result.answer).not.toContain('GAME_ID starting with');
    });

    it('a stated game type is applied by a statement that keeps that kind by its code (V10 retest)', async () => {
      const namedRule = "Every GAME_ID in LOCAL_TEAM_GAME_FACTS has 8 characters, and the first one takes 4 values: 1 (preseason games, 3,288 rows), 2 (regular-season games, 45,948 rows), 4 (playoff games, 3,356 rows), 5 (play-in games, 26 rows).";
      const manifest = { ...nba, modeling: { rules: { ...nba.modeling.rules, 'nba.game_id_first_character': { ...nba.modeling.rules['nba.game_id_first_character'], expression: namedRule } } } };
      const playoffs = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '4%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
      // "Playoffs" is a value the question states; the statement keeps the playoffs by GAME_ID, not by that word.
      const kept = await askNba('Which team won the most games in the 2015 Playoffs?', playoffs, playoffs, manifest);
      expect(kept.result.status).toBe('completed');
      expect(kept.result.answer).toContain('It counts only playoff games.');
      // Keeping another kind does not apply it.
      const regular = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '2%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
      const wrong = await askNba('Which team won the most games in the 2015 Playoffs?', regular, regular, manifest);
      expect(wrong.result.answer).toContain('does not apply "Playoffs"');
    });

    it('a follow-up keeps the kind its previous question named: a total of every kind is drafted again (V11 retest, N4)', async () => {
      const namedRule = "Every GAME_ID in LOCAL_TEAM_GAME_FACTS has 8 characters, and the first one takes 4 values: 1 (preseason games, 3,288 rows), 2 (regular-season games, 45,948 rows), 4 (playoff games, 3,356 rows), 5 (play-in games, 26 rows).";
      const manifest = { ...nba, modeling: { rules: { ...nba.modeling.rules, 'nba.game_id_first_character': { ...nba.modeling.rules['nba.game_id_first_character'], expression: namedRule } } } };
      const prior = { intent: { version: 1, kind: 'analytics', reading: 'The 5 teams with the most points per game in the 2015 regular season', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' } };
      // The follow-up's reading carries the previous question's kind.
      const { prompts, statements, result } = await askNba('Which of those had the most wins?', oneKind, totals, manifest, { ...prior, reading: 'Which of the 5 teams with the most points per game in the 2015 regular season had the most wins.' });
      expect(prompts[1]).toContain('it reads LOCAL_TEAM_SEASON_FACTS, which adds up every kind of game together, but the question asks about regular-season games only: compute that part from LOCAL_TEAM_GAME_FACTS, keeping the rows whose GAME_ID starts with 2');
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain("CAST(game_id AS VARCHAR) LIKE '2%'");
      expect(result.status).toBe('completed');
      expect(result.answer).toContain('It counts only regular-season games.');
      // A statement that keeps the kind on one table and reads a total of every kind beside it is drafted again too (V12 gate, N4).
      const mixed = "SELECT g.team_name, SUM(g.win) AS wins, MAX(s.wins) AS season_wins FROM nba.local_team_game_facts g JOIN nba.local_team_season_facts s ON s.team_name = g.team_name WHERE g.season = 2015 AND CAST(g.game_id AS VARCHAR) LIKE '2%' GROUP BY g.team_name";
      const both = await askNba('Which of those had the most wins?', oneKind, mixed, manifest, { ...prior, reading: 'Which of the 5 teams with the most points per game in the 2015 regular season had the most wins.' });
      expect(both.prompts[1]).toContain('it reads LOCAL_TEAM_SEASON_FACTS, which adds up every kind of game together, but the question asks about regular-season games only');
      // Probes of its keys (repeats, empty keys) are checks, not the answer.
      expect(both.statements.some((sql) => sql.includes('local_team_season_facts') && !/HAVING COUNT|AS key_empty FROM/.test(sql))).toBe(false);
      expect(both.statements.some((sql) => sql.includes("FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '2%'"))).toBe(true);
      // A follow-up reading that drops the kind ("the 2015 season") keeps the one its previous question named (V12 gate).
      const dropped = await askNba('Which of those had the most wins?', oneKind, totals, manifest, { ...prior, reading: 'Which of the 5 teams with the most points per game in the 2015 season had the most wins.' });
      expect(dropped.prompts[1]).toContain('but the question asks about regular-season games only');
      // A follow-up that names another kind is held to that kind alone.
      const playoffs = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '4%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
      const other = await askNba('Which of those had the most playoff wins?', playoffs, totals, manifest, { ...prior, reading: 'Which of the 5 teams had the most playoff wins in 2015.' });
      expect(other.prompts[1]).toContain('but the question asks about playoff games only');
      // Asked for every game, the follow-up is not held to the kind it carried.
      const every = await askNba('Which of those had the most wins over all games?', oneKind, totals, manifest, { ...prior, reading: 'Which of the 5 teams in the 2015 regular season had the most wins over all games.' });
      expect(every.prompts.some((prompt) => prompt.includes('but the question asks about'))).toBe(false);
    });

    it('names the game types beside the reading, once per connection, and the answer says them (V11 retest)', async () => {
      const gameTable = ['game_id', 'team_name', 'season', 'game_date', 'win'];
      const unnamed = { sources: { local_team_game_facts: { name: 'local_team_game_facts', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.local_team_game_facts', schema: 'nba', columns: Object.fromEntries(gameTable.map((column) => [column, { name: column }])) } } }, modeling: { rules: { 'nba.game_id_first_character': nba.modeling.rules['nba.game_id_first_character'] } } };
      const playoffs = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '4%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";
      const calls: string[] = [];
      const provider: AgentProvider = {
        name: 'ollama', available: async () => true,
        generate: async (messages) => {
          if (messages[0]!.content.startsWith('You name the kinds')) { calls.push('name'); return '{"1": ["preseason games"], "2": ["regular-season games"], "4": ["playoff games", "postseason"], "5": ["play-in games"]}'; }
          if (messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) { calls.push('draft'); return playoffs; }
          calls.push('read');
          return unreadable;
        },
      };
      const own = { driver: 'duckdb', database: 'kinds-beside-reading' } as ConnectionConfig;
      const route = createAskPipelineRouteExecutor({
        projectRoot: '/tmp/ask-kinds-beside-reading',
        executor: { executeQuery: vi.fn(async (sql: string) => {
          if (sql.includes('information_schema.columns')) {
            const rows = /'local_team_game_facts'/.test(sql) ? gameTable.map((column) => ({ table_schema: 'nba', table_name: 'local_team_game_facts', column_name: column, data_type: /win|season/.test(column) ? 'NUMBER' : column === 'game_date' ? 'DATE' : 'VARCHAR' })) : [];
            return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
          }
          if (sql.includes('first_day')) {
            const rows = [{ kind: '1', period: 2014, first_day: '2014-10-04', last_day: '2014-10-24' }, { kind: '2', period: 2014, first_day: '2014-10-28', last_day: '2015-04-15' }, { kind: '4', period: 2014, first_day: '2015-04-18', last_day: '2015-06-16' }];
            return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
          }
          return { columns: ['team_name', 'wins'], rowCount: 1, executionTimeMs: 1, rows: [{ team_name: 'Golden State Warriors', wins: 16 }] };
        }) } as unknown as QueryExecutor,
        resolveConnection: async () => own,
        getSemanticLayer: () => undefined,
        getManifest: () => ({ snapshotId: 'snapshot:kinds-beside-reading', manifest: unnamed as never }),
        selectProvider: async () => provider,
        compileSemantic: async () => { throw new Error('no semantic layer'); },
        priorIntent: () => undefined,
      });
      const ask = (question: string) => route({ runId: 'run:kinds-beside-reading', request: { question, requestedMode: 'ask' } as AgentRunRequest, route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {} });
      const first = await ask('Which team won the most playoff games in 2015?');
      expect(calls.filter((call) => call === 'name')).toHaveLength(1);
      expect(first.answer).toContain('It counts only playoff games.');
      // Named once for this connection: the next run, on any snapshot, does not ask again.
      calls.length = 0;
      const second = await ask('Which team won the most postseason games in 2015?');
      expect(calls).not.toContain('name');
      expect(second.answer).toContain('It counts only playoff games.');
    });

    it('a name matched by either of its parts is matched by both when one part alone picks other rows (V12 gate, G3)', async () => {
      const either = "SELECT SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND (team_name ILIKE '%Lakers%' OR team_name ILIKE '%Los Angeles%')";
      const both = "SELECT SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND team_name ILIKE '%Lakers%' AND team_name ILIKE '%Los Angeles%'";
      const { prompts, statements, result } = await askNba('How many games did the Los Angeles Lakers win in 2015?', 'SELECT 1 AS never_asked', either);
      // The host joins the parts itself, after the warehouse says either part alone picks other rows: the AI is not asked to.
      expect(prompts.some((prompt) => prompt.includes('The previous statement was not run because'))).toBe(false);
      expect(statements).toContain(`SELECT 1 FROM nba.local_team_game_facts WHERE (team_name ILIKE '%Los Angeles%') AND NOT (team_name ILIKE '%Lakers%')`);
      expect(statements.some((sql) => sql.includes("team_name ILIKE '%Lakers%' AND team_name ILIKE '%Los Angeles%'") && !/HAVING|NOT \(/.test(sql))).toBe(true);
      expect(result.status).toBe('completed');
      expect((result.askPipelineReceipt?.story ?? []).some((entry) => entry.title === 'Matched "Los Angeles Lakers" by both of its parts')).toBe(true);
      void both;
    });

    const namedRule = "Every GAME_ID in LOCAL_TEAM_GAME_FACTS has 8 characters, and the first one takes 4 values: 1 (preseason games, 3,288 rows), 2 (regular-season games, 45,948 rows), 4 (playoff games, 3,356 rows), 5 (play-in games, 26 rows).";
    const calendarRuleManifest = { ...nba, modeling: { rules: {
      ...nba.modeling.rules,
      'nba.game_id_first_character': { ...nba.modeling.rules['nba.game_id_first_character'], expression: namedRule },
      'nba.playoff_calendar_year': { localId: 'playoff_calendar_year', domain: 'nba', status: 'draft', expression: 'SEASON is the year a season starts. Rows whose GAME_ID starts with 4 (40,377 rows) or 5 (349 rows) all fall in the calendar year after their SEASON (SEASON 2012\'s 4 rows run 2013-04-20 to 2013-06-20): for those rows, calendar year Y is SEASON Y − 1.' },
    } } };
    const shifted = "SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 AND CAST(game_id AS VARCHAR) LIKE '4%' GROUP BY team_name ORDER BY wins DESC LIMIT 1";

    it('a year read through the model rule on calendar years is applied when the question says calendar year, and the answer says how it was read (V12 gate, K4)', async () => {
      const { result, statements } = await askNba('Which team won the most playoff games in calendar year 2016?', shifted, shifted, calendarRuleManifest);
      expect(result.status).toBe('completed');
      expect(statements.some((sql) => sql.includes('season = 2015'))).toBe(true);
      expect(result.answer).not.toContain('does not apply "2016"');
      expect(result.answer).toContain('It reads 2016 as SEASON 2015: playoff and play-in games are played in the calendar year after their SEASON, so those of 2016 are SEASON 2015; to count SEASON 2016 instead, say "the 2016 season"');
      // Another year is still not applied.
      const wrong = await askNba('Which team won the most playoff games in 2016?', shifted.replace('2015', '2013'), shifted.replace('2015', '2013'), calendarRuleManifest);
      expect(wrong.result.answer).toContain('does not apply "2016"');
    });

    it('without "calendar year", a stated year is the SEASON of that number in every Ask surface, and the answer says how to ask for the other reading (V2, tester V14 PO-2)', async () => {
      const { result, statements, prompts } = await askNba('Which team won the most playoff games in 2016?', shifted, shifted, calendarRuleManifest);
      // The drafter is told the rule, and the statement that set the year back is set to the year said.
      expect(prompts[0]).toContain('- a year the question states is SEASON of that number ("2016" is SEASON = 2016)');
      const ran = statements.find((sql) => sql.includes('SUM(win)'))!;
      expect(ran).toContain('season = 2016');
      expect(ran).not.toContain('season = 2015');
      expect(result.status).toBe('completed');
      expect(result.answer).toContain('It reads 2016 as SEASON 2016, whose playoff games are played in 2017; to count the playoff games played in 2016 (SEASON 2015) instead, say "calendar year 2016".');
      expect(result.answer).not.toContain('reads 2016 as SEASON 2015');
      expect((result.askPipelineReceipt?.story ?? []).some((entry) => entry.title === 'Read 2016 as SEASON 2016, the year the question states')).toBe(true);
      // Drafted as SEASON 2016 straight away, the answer says the same.
      const direct = await askNba('Which team won the most playoff games in 2016?', shifted.replace('2015', '2016'), shifted.replace('2015', '2016'), calendarRuleManifest);
      expect(direct.result.answer).toContain('It reads 2016 as SEASON 2016, whose playoff games are played in 2017; to count the playoff games played in 2016 (SEASON 2015) instead, say "calendar year 2016".');
      // Every kind together: nothing is played in another year, nothing to say.
      const every = await askNba('Counting every game together, how many games did the Warriors win in 2016?', 'SELECT SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2016', 'SELECT SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2016', calendarRuleManifest);
      expect(every.result.answer).not.toMatch(/played in 2017/);
    });

    it('a statement over the games themselves, with no kind named, says it counts every kind', async () => {
      const every = 'SELECT team_name, SUM(win) AS wins FROM nba.local_team_game_facts WHERE season = 2015 GROUP BY team_name ORDER BY wins DESC LIMIT 1';
      const { prompts, statements, result } = await askNba('Which team won the most games in 2015?', every, every);
      expect(prompts).toHaveLength(1);
      expect(statements[0]).toContain('FROM nba.local_team_game_facts WHERE season = 2015 GROUP BY');
      expect(result.answer).toContain('It counts every kind of game together (GAME_ID starting with 1, 2, 4 or 5); to count one kind, name it in the question');
    });
  });

  it('what the user said in the conversation chooses tables and reaches the draft', async () => {
    const wide = { sources: {
      opportunities: { name: 'opportunities', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.opportunities', schema: 'sales', columns: { deal_ref: { name: 'deal_ref' }, stage: { name: 'stage' } } } },
      deal_notes: { name: 'deal_notes', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.deal_notes', schema: 'crm', columns: { deal_ref: { name: 'deal_ref' }, rival_vendor: { name: 'rival_vendor' } } } },
    } };
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-schema-lane-context',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        const rows = sql.includes('information_schema.columns') ? [
          ...(/'opportunities'/.test(sql) ? ['deal_ref', 'stage'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: 'VARCHAR' })) : []),
          ...(/'deal_notes'/.test(sql) ? ['deal_ref', 'rival_vendor'].map((column) => ({ table_schema: 'crm', table_name: 'deal_notes', column_name: column, data_type: 'VARCHAR' })) : []),
        ] : [];
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:schema-lane-context', manifest: wide as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
      conversation: () => ({ summary: 'The user said the competitor is kept in the deal notes rival vendor field.' }),
    });
    await ask(route);
    expect(prompts[0]).toContain('crm.deal_notes');
    expect(prompts[0]).toContain('CONTEXT:\n- conversation so far: The user said the competitor is kept in the deal notes rival vendor field.');
  });

  it('the catalog search chooses a table the question never names, before anything is drafted', async () => {
    const wide = { sources: {
      opportunities: { name: 'opportunities', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.opportunities', schema: 'sales', columns: { deal_ref: { name: 'deal_ref' }, stage: { name: 'stage' } } } },
      deal_notes: { name: 'deal_notes', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.deal_notes', schema: 'crm', columns: { deal_ref: { name: 'deal_ref' }, rival_vendor: { name: 'rival_vendor' } } } },
    } };
    const prompts: string[] = [];
    const queries: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-schema-lane-catalog',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        const rows = sql.includes('information_schema.columns') ? [
          ...(/'opportunities'/.test(sql) ? ['deal_ref', 'stage'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: 'VARCHAR' })) : []),
          ...(/'deal_notes'/.test(sql) ? ['deal_ref', 'rival_vendor'].map((column) => ({ table_schema: 'crm', table_name: 'deal_notes', column_name: column, data_type: 'VARCHAR' })) : []),
        ] : [];
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:schema-lane-catalog', manifest: wide as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
      searchCatalog: (_request, _envelope, query) => { queries.push(query); return [{ objectType: 'dbt_column', name: 'rival_vendor', relation: 'crm.deal_notes', description: 'the competitor named on the deal' }]; },
    });
    await ask(route);
    expect(queries[0]).toContain('How many opportunities did we lose to Splunk?');
    expect(prompts[0]).toContain('crm.deal_notes');
  });

  it('a value the question states is looked for in allowlisted text columns, and where it lives reaches the draft', async () => {
    const wide = { sources: {
      opportunities: { name: 'opportunities', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.opportunities', schema: 'sales', columns: { deal_ref: { name: 'deal_ref' }, stage: { name: 'stage' } } } },
      deal_notes: { name: 'deal_notes', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.deal_notes', schema: 'crm', columns: { deal_ref: { name: 'deal_ref' }, tags: { name: 'tags' } } } },
    } };
    const prompts: string[] = [];
    const probed: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-schema-lane-values',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes(' LIKE ')) { probed.push(sql); return { columns: ['hit'], rowCount: 1, executionTimeMs: 1, rows: sql.includes('tags') ? [{ hit: 1 }] : [] }; }
        const rows = sql.includes('information_schema.columns') ? [
          ...(/'opportunities'/.test(sql) ? ['deal_ref', 'stage'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: 'VARCHAR' })) : []),
          ...(/'deal_notes'/.test(sql) ? ['deal_ref', 'tags'].map((column) => ({ table_schema: 'crm', table_name: 'deal_notes', column_name: column, data_type: 'VARCHAR' })) : []),
        ] : [];
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:schema-lane-values', manifest: wide as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
      literalProbeAllowed: (_relation, column) => column === 'tags',
    });
    const result = await ask(route);
    expect(probed).toHaveLength(1);
    expect(probed[0]).toMatch(/FROM "?crm"?\."?deal_notes"? WHERE LOWER\(CAST\("?tags"? AS VARCHAR\)\) LIKE '%splunk%'$/);
    expect(prompts[0]).toContain('- the value "Splunk" occurs in crm.deal_notes.tags');
    expect(prompts[0]).toContain('crm.deal_notes');
    expect(result.askPipelineReceipt?.story?.some((entry) => entry.title === 'Found where "Splunk" is stored: crm.deal_notes.tags')).toBe(true);
  });

  it('a governed metric the question names reaches the draft with its definition', async () => {
    const semanticLayer = new SemanticLayer({
      metrics: [{ name: 'lost_amount', label: 'Lost amount', description: 'Amount on closed lost opportunities', domain: 'sales', sql: 'amount', type: 'sum', metricType: 'simple', table: 'sales.opportunities' }],
      dimensions: [],
    });
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const statements: string[] = [];
    const base = routeFor(provider, statements);
    void base;
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-schema-lane-metric',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          return { columns: [], rowCount: 4, executionTimeMs: 1, rows: ['opportunity_id', 'stage', 'competitor', 'amount'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: column === 'amount' ? 'DOUBLE' : 'VARCHAR' })) };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => semanticLayer,
      getManifest: () => ({ snapshotId: 'snapshot:schema-lane-metric', manifest: manifest as never }),
      selectProvider: async () => provider,
      semanticEngine: async () => 'native',
      compileSemantic: async () => { throw new Error('not compiled in this test'); },
      priorIntent: () => undefined,
    });
    await route({
      runId: 'run:schema-lane-metric',
      request: { question: 'What was the lost amount to Splunk?', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(prompts[0]).toContain('- semantic metric Lost amount:');
    expect(prompts[0]).toContain('A semantic metric listed in CONTEXT is computed exactly as it is defined there.');
  });

  it('a follow-up to an AI-drafted answer hands the AI that statement to edit, with its tables', async () => {
    const provider = drafter('NO_SQL: nothing to draft in this test.');
    const statements: string[] = [];
    const base = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-schema-lane-followup',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql.includes('information_schema.columns')) {
          return { columns: [], rowCount: 4, executionTimeMs: 1, rows: ['opportunity_id', 'stage', 'competitor', 'amount'].map((column) => ({ table_schema: 'sales', table_name: 'opportunities', column_name: column, data_type: column === 'amount' ? 'DOUBLE' : 'VARCHAR' })) };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:schema-lane-followup', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => ({
        intent: { version: 1, kind: 'analytics', reading: 'Lost deals to Splunk.', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' } as never,
        summary: '12 lost deals',
        sql: "SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'",
        drafted: true,
      }),
    });
    await base({
      runId: 'run:schema-lane-followup',
      request: { question: 'now only the ones over 90,000', requestedMode: 'ask', threadId: 'thread-followup' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(provider.draftPrompts[0]).toContain("- previous AI-drafted SQL in this conversation (this question follows up on it: edit it, and keep every restriction it applies unless the question changes it): SELECT COUNT(*) AS lost_deals FROM sales.opportunities WHERE LOWER(stage) = 'closed lost' AND LOWER(competitor) = 'splunk'");
    expect(provider.draftPrompts[0]).toContain('executable relation:sales.opportunities');
  });

  it('a decline is an honest gap: nothing is executed beyond describing the table', async () => {
    const provider = drafter('NO_SQL: nothing in sales.opportunities records a lost deal count by quarter of the fiscal calendar.');
    const statements: string[] = [];
    const result = await ask(routeFor(provider, statements));
    expect(provider.draftPrompts).toHaveLength(1);
    expect(statements.every((sql) => sql.includes('information_schema'))).toBe(true);
    expect(result.status).not.toBe('completed');
    expect(JSON.stringify(result)).toContain('nothing in sales.opportunities records a lost deal count');
  });
});

describe('the tables between two named tables come from the Modeling map', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    claims: ['claim_id', 'claim_amount'],
    cc_link: ['claim_id', 'detail_id'],
    cd_link: ['detail_id', 'policy_id'],
    policies: ['policy_id', 'policy_number'],
  };
  const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(tables[name]!.map((column) => [column, { name: column }])) } });
  const relationship = (id: string, from: string, to: string, key: string) => ({ id, from, to, keys: [{ from: key, to: key }], cardinality: 'many_to_one', status: 'draft' });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, source(name)])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: Object.fromEntries(Object.keys(tables).map((name) => [name, { id: name, dbtUniqueId: `model.${name}` }])),
      relationships: {
        a: relationship('link_to_claim', 'cc_link', 'claims', 'claim_id'),
        b: relationship('link_to_detail', 'cc_link', 'cd_link', 'detail_id'),
        c: relationship('detail_to_policy', 'cd_link', 'policies', 'policy_id'),
      },
    },
  };
  const unreadable = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Claim count by policy.', measures: [{ ref: 'metric:ins.claim_count' }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });

  it('adds the linking tables to the draft and shows each hop as a join', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-modeled-route',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:modeled-route', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    await route({
      runId: 'run:modeled-route',
      request: { question: 'Count claims for each of the policies', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(prompts.length).toBeGreaterThan(0);
    const first = prompts[0]!;
    expect(first).toContain('ins.cc_link');
    expect(first).toContain('ins.cd_link');
    expect(first).toContain('preferred join (declared, not validated: link_to_claim)');
    expect(first).toContain('preferred join (declared, not validated: detail_to_policy)');
  });
});

describe('the SQL drafter reads the whole model', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    player_seasons: ['player_id', 'season', 'total_points'],
    legacy_journey: ['player_id', 'season', 'points'],
  };
  const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(tables[name]!.map((column) => [column, { name: column }])) } });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, source(name)])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: {
        player_season: { id: 'nba::entity::player_season', localId: 'player_season', domain: 'nba', dbtUniqueId: 'model.player_seasons', grain: 'one row per player per season (player_id, season)', businessContext: 'A player\'s totals for one season, 2003-2022. Counts only games the player played. For career figures, sum the totals across rows and recompute ratios from the sums.', status: 'certified' },
        legacy: { id: 'nba::entity::legacy', localId: 'legacy', domain: 'nba', dbtUniqueId: 'model.legacy_journey', grain: 'player_id, season', businessContext: 'Seasons 2009-2019 only.', status: 'deprecated' },
      },
      relationships: {},
      rules: {
        'nba::rule::season_is_start_year': { id: 'nba::rule::season_is_start_year', localId: 'season_is_start_year', qualifiedId: 'nba::rule::season_is_start_year', domain: 'nba', kind: 'custom', expression: 'season is the year a season starts: 2017 means 2017-18.', sourcePath: 'domains/nba/modeling/model.dql.yaml' },
        'nba::rule::played_games_only': { id: 'nba::rule::played_games_only', localId: 'played_games_only', qualifiedId: 'nba::rule::played_games_only', domain: 'nba', kind: 'custom', expression: 'player_seasons counts only games played.', sourcePath: 'domains/nba/modeling/model.dql.yaml' },
        'other::rule::elsewhere': { id: 'other::rule::elsewhere', localId: 'elsewhere', qualifiedId: 'other::rule::elsewhere', domain: 'other', kind: 'custom', expression: 'A rule of another domain.', sourcePath: 'domains/other/modeling/model.dql.yaml' },
        'nba::rule::rejected': { id: 'nba::rule::rejected', localId: 'rejected', qualifiedId: 'nba::rule::rejected', domain: 'nba', kind: 'custom', expression: 'A measured rule a person deprecated.', status: 'deprecated', sourcePath: 'domains/nba/modeling/model.dql.yaml' },
      },
    },
  };
  const reading = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Total points per season from player_seasons and legacy_journey.', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });
  const ask = async (question: string, built: unknown = manifest) => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return reading;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-whole-model',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:whole-model', manifest: built as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    const result = await route({
      runId: 'run:whole-model',
      request: { question, requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    return { prompts, steps: JSON.stringify(result) };
  };

  it('leaves a deprecated table out, and gives the drafter the entity text and the domain rules', async () => {
    const { prompts, steps } = await ask('Total points per season for each player');
    expect(prompts.length).toBeGreaterThan(0);
    const first = prompts[0]!;
    expect(first).toContain('executable relation:ins.player_seasons');
    expect(first).not.toContain('executable relation:ins.legacy_journey');
    expect(first).toContain('modeled: one row per player per season (player_id, season). A player\'s totals for one season, 2003-2022.');
    expect(first).toContain('For career figures, sum the totals across rows and recompute ratios from the sums.');
    // The rule that names a chosen table comes first; another domain's rule is not shown.
    expect(first.indexOf('- model rule played_games_only: player_seasons counts only games played.')).toBeGreaterThan(-1);
    expect(first.indexOf('- model rule played_games_only')).toBeLessThan(first.indexOf('- model rule season_is_start_year'));
    expect(first).not.toContain('A rule of another domain.');
    expect(first).not.toContain('A measured rule a person deprecated.');
    expect(steps).toContain('left out as deprecated in the model: ins.legacy_journey');
    // The schema step lists every table it showed, for observability and benchmarks.
    expect(steps).toMatch(/"phase":"schema"[^}]*"relations":\["ins\.player_seasons"\]/);
  });

  it('keeps a deprecated table the question names, marked so', async () => {
    const { prompts } = await ask('Total points per season for each player in legacy_journey');
    const first = prompts[0]!;
    expect(first).toContain('executable relation:ins.legacy_journey');
    expect(first).toContain('modeled: deprecated in the model: do not answer from it. one row per player_id, season. Seasons 2009-2019 only.');
  });

  // One table, spelled the ways a project meets it (simplification plan Z1):
  // dbt's dev target, the same table upper-case and quoted, and the warehouse
  // the project connects to. Ask reads `ins.player_seasons` in every case and
  // must get the model's Domain rules, grain, notes and deprecations.
  it.each([
    ['a dbt dev database', (name: string) => `dev_db.ins.${name}`],
    ['quoted upper case', (name: string) => `"PROD"."INS"."${name.toUpperCase()}"`],
    ['the connected warehouse', (name: string) => `prod.ins.${name}`],
  ])('gives the model to Ask when dbt names the tables in %s', async (_label, spell) => {
    const spelled = { ...manifest, dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: spell(name) }])) } };
    const { prompts, steps } = await ask('Total points per season for each player', spelled);
    const first = prompts[0]!;
    expect(first).toContain('- model rule played_games_only: player_seasons counts only games played.');
    expect(first).not.toContain('A rule of another domain.');
    expect(first).toContain('modeled: one row per player per season (player_id, season). A player\'s totals for one season, 2003-2022.');
    // Named as Ask reads it, in whichever spelling.
    expect(steps).toMatch(/left out as deprecated in the model: [^;]*?ins\W*\.\W*legacy_journey/i);
  });
});

describe('a drafted table pick (RFC 0012)', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    player_seasons: ['player_id', 'season', 'total_points'],
    old_season_stats: ['player_id', 'season', 'total_points'],
  };
  const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(tables[name]!.map((column) => [column, { name: column }])) } });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, source(name)])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: {
        'nba::entity::player_season': { id: 'nba::entity::player_season', localId: 'player_season', domain: 'nba', dbtUniqueId: 'model.player_seasons', grain: 'player_id, season', status: 'draft' },
        'nba::entity::old_season_stat': { id: 'nba::entity::old_season_stat', localId: 'old_season_stat', domain: 'nba', dbtUniqueId: 'model.old_season_stats', grain: 'player_id, season', status: 'draft', useInstead: { entity: 'nba::entity::player_season', reason: 'covers season 2009–2019; player_seasons covers season 2003–2022' } },
      },
      relationships: {},
    },
  };
  const reading = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Total points per season from old_season_stats.', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });
  const ask = async (question: string) => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return reading;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-table-pick',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:table-pick', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    const result = await route({
      runId: 'run:table-pick',
      request: { question, requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    return { prompts, steps: JSON.stringify(result) };
  };

  it('answers from the table the draft prefers, and says so', async () => {
    const { prompts, steps } = await ask('Total points per season for each player');
    const first = prompts[0]!;
    expect(first).toContain('executable relation:ins.player_seasons');
    expect(first).not.toContain('executable relation:ins.old_season_stats');
    expect(steps).toContain('used as the drafted table pick: ins.player_seasons instead of ins.old_season_stats (covers season 2009–2019; player_seasons covers season 2003–2022)');
  });

  it('keeps a table the question names, with the draft’s preference beside it', async () => {
    const { prompts } = await ask('Total points per season in old_season_stats');
    const first = prompts[0]!;
    expect(first).toContain('executable relation:ins.old_season_stats');
    expect(first).toContain('modeled: the drafted model prefers ins.player_seasons (covers season 2009–2019; player_seasons covers season 2003–2022)');
  });
});

describe('the drafter sees the whole business model (RFC 0012, F1)', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    player_games: ['game_id', 'player_id', 'season', 'points'],
    player_seasons: ['player_id', 'season', 'total_points'],
    teams: ['team_id', 'city'],
    old_season_stats: ['player_id', 'season', 'total_points'],
    raw_box: ['game_id', 'player_id', 'pts'],
  };
  const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(tables[name]!.map((column) => [column, { name: column }])) } });
  const entity = (localId: string, table: string, extra: Record<string, unknown> = {}) => ({ id: `nba::entity::${localId}`, localId, domain: 'nba', dbtUniqueId: `model.${table}`, status: 'draft', ...extra });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, source(name)])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: {
        'nba::entity::player_game': entity('player_game', 'player_games'),
        'nba::entity::player_season': entity('player_season', 'player_seasons'),
        'nba::entity::team': entity('team', 'teams'),
        'nba::entity::old_season_stat': entity('old_season_stat', 'old_season_stats', { useInstead: { entity: 'nba::entity::player_season', reason: 'covers season 2009–2019' } }),
        'nba::entity::raw_box': entity('raw_box', 'raw_box', { status: 'deprecated' }),
      },
      relationships: {},
    },
  };
  const reading = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Total points per season from player_seasons.', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });

  it('shows every table the model answers from, not only the ones the words of the question found', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return reading;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-whole-model',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:whole-model-f1', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    const result = await route({
      runId: 'run:whole-model-f1',
      request: { question: 'Total points per season for each player', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    const first = prompts[0]!;
    for (const table of ['player_seasons', 'player_games', 'teams']) expect(first).toContain(`executable relation:ins.${table}`);
    // A deprecated table and a drafted look-alike are not part of the model to answer from.
    expect(first).not.toContain('executable relation:ins.raw_box');
    expect(first).not.toContain('executable relation:ins.old_season_stats');
    expect(JSON.stringify(result)).toContain('Showed the whole model: the 3 tables it answers from');
  });
});

describe('a model too large to show whole is shown one area at a time (model-at-scale design S6)', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  // Basketball's own tables, and 30 tables of an unrelated postcard shop:
  // 34 in all, past the 30 a model can be shown whole.
  const tables: Record<string, string[]> = {
    player_games: ['game_id', 'player_id', 'season', 'points'],
    player_seasons: ['player_id', 'season', 'total_points'],
    players: ['player_id', 'player_name'],
    teams: ['team_id', 'city'],
    ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`postcard_order_${index}`, ['order_id', 'amount']])),
  };
  const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(tables[name]!.map((column) => [column, { name: column }])) } });
  const entity = (domain: string, localId: string, table: string) => ({ id: `${domain}::entity::${localId}`, qualifiedId: `${domain}::entity::${localId}`, localId, domain, dbtUniqueId: `model.${table}`, status: 'draft' });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, source(name)])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      packages: { basketball: { name: 'Basketball' }, postcards: { name: 'Postcards' } },
      areas: {},
      entities: {
        'basketball::entity::player_game': entity('basketball', 'player_game', 'player_games'),
        'basketball::entity::player_season': entity('basketball', 'player_season', 'player_seasons'),
        'basketball::entity::player': entity('basketball', 'player', 'players'),
        'basketball::entity::team': entity('basketball', 'team', 'teams'),
        ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`postcards::entity::order_${index}`, entity('postcards', `order_${index}`, `postcard_order_${index}`)])),
      },
      relationships: {},
    },
  };
  const reading = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Total points per season for each player.', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });

  it('shows the tables of the Domain the question belongs to, not the other Domain\'s', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return reading;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-area-routing',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:area-routing', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    const result = await route({
      runId: 'run:area-routing',
      request: { question: 'Total points per season for each player', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    const first = prompts[0]!;
    for (const table of ['player_seasons', 'player_games', 'players', 'teams']) expect(first).toContain(`executable relation:ins.${table}`);
    expect(first).not.toContain('executable relation:ins.postcard_order_0');
    expect(JSON.stringify(result)).toContain('Showed the Basketball area: the 4 tables it answers from');
  });
});

describe('every table a routed area shows reaches the SQL writer (ask-area-ranking design, R1)', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  // A 40-table Basketball Domain of wide tables, none described in the
  // request, and a 10-table Postcards Domain: past the 30 a model is shown
  // whole, so Ask shows Basketball's first 30. One of them has no columns the
  // warehouse can read.
  const wide = Array.from({ length: 30 }, (_, index) => `m_${index}`);
  const tables: Record<string, string[]> = {
    ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`stats_${String(index).padStart(2, '0')}`, ['game_id', 'season', ...wide]])),
    ...Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`postcard_order_${index}`, ['order_id', 'amount']])),
  };
  const unreadable = 'stats_05';
  const source = (name: string) => ({ name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: {} } });
  const entity = (domain: string, table: string) => ({ id: `${domain}::entity::${table}`, qualifiedId: `${domain}::entity::${table}`, localId: table, domain, dbtUniqueId: `model.${table}`, status: 'draft' });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, source(name)])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      packages: { basketball: { name: 'Basketball' }, postcards: { name: 'Postcards' } },
      areas: {},
      entities: Object.fromEntries(Object.keys(tables).map((name) => {
        const domain = name.startsWith('stats_') ? 'basketball' : 'postcards';
        return [`${domain}::entity::${name}`, entity(domain, name)];
      })),
      relationships: {},
    },
  };
  const reading = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Games per basketball season.', measures: [], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });

  const ask = async (indexReply: () => Promise<string>, catalog?: string, wideBy = wide.length) => {
    const columnsOf = (name: string, columns: string[]) => (name.startsWith('stats_') ? ['game_id', 'season', ...Array.from({ length: wideBy }, (_, index) => `m_${index}`)] : columns);
    const prompts: string[] = [];
    const statements: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (messages[0]!.content.startsWith('You choose which database tables')) return indexReply();
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return reading;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-area-every-table',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          statements.push(sql);
          const rows = Object.entries(tables).filter(([name]) => name !== unreadable && sql.includes(`'${name}'`))
            .flatMap(([name, listed]) => { const columns = columnsOf(name, listed); return columns.map((column, index) => ({ ...(catalog ? { table_catalog: catalog } : {}), table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR', ordinal_position: index + 1, dql_column_total: columns.length })); });
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: `snapshot:area-every-table${catalog ? `:${catalog}` : ''}`, manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    const result = await route({
      runId: 'run:area-every-table',
      request: { question: 'How many games per basketball season?', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    return { prompts, statements, text: JSON.stringify(result) };
  };

  it('reads every chosen table eight to a statement, shows the overflow in brief, and counts what reached the SQL writer', async () => {
    const { prompts, statements, text } = await ask(async () => 'not an answer');
    const first = prompts[0]!;
    const shown = Array.from({ length: 30 }, (_, index) => `stats_${String(index).padStart(2, '0')}`).filter((name) => name !== unreadable);
    // All 29 readable tables of the 30 chosen reach the SQL writer, not five.
    for (const table of shown) expect(first).toContain(`executable relation:ins.${table}`);
    expect(first).not.toContain(`executable relation:ins.${unreadable}`);
    expect(first).not.toContain('executable relation:ins.postcard_order_0');
    // Thirty wide tables don't fit in full: the overflow is one line each.
    expect(first).toContain('[in brief]: game_id VARCHAR, m_0 VARCHAR, m_1 VARCHAR');
    // Read in batches of eight; none past the first batch is taken as absent.
    expect(statements.length).toBeGreaterThanOrEqual(4);
    expect(text).toContain('Showed the Basketball area: 29 of the 30 tables it answers from (');
    expect(text).toMatch(/\(\d+ in full, \d+ in brief\)/);
    expect(text).toContain(`left out, no columns could be read in time: ins.${unreadable}`);
  });

  it('lets the AI choose from the area\'s index, so a table past the first 30 A to Z leads the cards (R2)', async () => {
    const { prompts, text } = await ask(async () => '{"tables":["ins.stats_35"]}');
    const first = prompts[0]!;
    expect(first).toContain('executable relation:ins.stats_35 [');
    expect(first).not.toContain('executable relation:ins.stats_35 [in brief]');
    expect(first.indexOf('executable relation:ins.stats_35')).toBeLessThan(first.indexOf('executable relation:ins.stats_00'));
    expect(text).toContain("the AI chose ins.stats_35 from the area's index of 40 tables");
  });

  it('reads a pick the AI names by table alone, as the index does not spell it (R2)', async () => {
    const { prompts, text } = await ask(async () => '{"tables":["stats_35"]}');
    expect(prompts[0]!.indexOf('executable relation:ins.stats_35')).toBeLessThan(prompts[0]!.indexOf('executable relation:ins.stats_00'));
    expect(text).toContain("the AI chose ins.stats_35 from the area's index of 40 tables");
  });

  it('counts only the tables the SQL writer read when some are cut for room', async () => {
    // 200 columns a table: thirty in brief pass the prompt's room.
    const { prompts, text } = await ask(async () => 'not an answer', undefined, 200);
    const read = new Set([...prompts[0]!.matchAll(/executable relation:ins\.(stats_\d+)/g)].map((match) => match[1]));
    expect(read.size).toBeGreaterThan(0);
    expect(read.size).toBeLessThan(29);
    expect(text).toContain(`Showed the Basketball area: ${read.size} of the 30 tables it answers from (`);
    expect(text).toContain('left out, no room in the prompt: ins.stats_');
  });

  it('a table the model spells without its database is drafted under the database the warehouse describes it in', async () => {
    // The warehouse answers `ins.stats_01` as `warehouse.ins.stats_01`: before,
    // no column matched the model's spelling and every routed table was dropped.
    const { prompts, text } = await ask(async () => 'not an answer', 'warehouse');
    const first = prompts[0]!;
    expect(first).toContain('executable relation:warehouse.ins.stats_01');
    expect(first).toMatch(/executable relation:warehouse\.ins\.stats_01 \[in brief\]: game_id VARCHAR, m_0 VARCHAR|executable relation:warehouse\.ins\.stats_01 \[[^\]]*columns/);
    expect(text).toContain('Showed the Basketball area: 29 of the 30 tables it answers from');
    expect(text).not.toContain('left out, no columns could be read in time: ins.stats_01');
  });

  it('a failed pick leaves the order to the question\'s words, and says so', async () => {
    const { prompts, text } = await ask(async () => { throw new Error('provider down'); });
    expect(prompts[0]).toContain('executable relation:ins.stats_00');
    expect(text).toContain("ordered by the question's words: the AI pick from the area's index of 40 tables gave none (the call failed)");
  });
});

describe('a join on a composite key is judged by the whole key', () => {
  const connection = { driver: 'duckdb' } as ConnectionConfig;
  // One row per (match_id, ball_id) on each side, while each column alone
  // repeats: a ball number recurs in every match.
  const manifest = { sources: {
    deliveries: { name: 'deliveries', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.deliveries', schema: 'cricket', columns: { match_id: { name: 'match_id' }, ball_id: { name: 'ball_id' }, bowler: { name: 'bowler' } } } },
    scores: { name: 'scores', origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: 'model.scores', schema: 'cricket', columns: { match_id: { name: 'match_id' }, ball_id: { name: 'ball_id' }, runs: { name: 'runs' } } } },
  } };
  const unreadable = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Runs conceded per bowler.', measures: [{ ref: 'metric:cricket.runs' }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });
  const onFullKey = 'SELECT d.bowler, SUM(s.runs) AS runs FROM cricket.deliveries d JOIN cricket.scores s ON s.match_id = d.match_id AND s.ball_id = d.ball_id GROUP BY d.bowler';
  const route = (drafts: string[], tupleRepeats: boolean, statements: string[], prompts: string[]) => createAskPipelineRouteExecutor({
    projectRoot: '/tmp/ask-composite-key',
    executor: { executeQuery: vi.fn(async (sql: string) => {
      statements.push(sql);
      const probe = /GROUP BY (.+?) HAVING COUNT\(\*\) > 1/.exec(sql);
      if (probe) {
        const columns = probe[1]!.split(',').length;
        const repeats = columns === 1 || tupleRepeats;
        return { columns: [], rowCount: repeats ? 1 : 0, executionTimeMs: 1, rows: repeats ? [{ x: 1 }] : [] };
      }
      if (sql.includes('information_schema.columns')) {
        const rows = [
          ...(/'deliveries'/.test(sql) ? ['match_id', 'ball_id', 'bowler'].map((column) => ({ table_schema: 'cricket', table_name: 'deliveries', column_name: column, data_type: 'INTEGER' })) : []),
          ...(/'scores'/.test(sql) ? ['match_id', 'ball_id', 'runs'].map((column) => ({ table_schema: 'cricket', table_name: 'scores', column_name: column, data_type: 'INTEGER' })) : []),
        ];
        return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
      }
      return { columns: ['bowler', 'runs'], rowCount: 1, executionTimeMs: 1, rows: [{ bowler: 7, runs: 120 }] };
    }) } as unknown as QueryExecutor,
    resolveConnection: async () => connection,
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:composite-key', manifest: manifest as never }),
    selectProvider: async () => ({
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return drafts[Math.min(prompts.length - 1, drafts.length - 1)]!;
      },
    }) as AgentProvider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
  });
  const run = (executor: ReturnType<typeof route>) => executor({
    runId: 'run:composite-key',
    request: { question: 'Total runs conceded by each bowler, from the deliveries and scores tables', requestedMode: 'ask' } as AgentRunRequest,
    route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
  });

  it('runs a join on every column of a unique composite key, where each column alone repeats', async () => {
    const statements: string[] = [];
    const prompts: string[] = [];
    const result = await run(route([onFullKey], false, statements, prompts));
    expect(result.status).toBe('completed');
    expect(prompts).toHaveLength(1);
    // The probe groups by the key tuple, not by one of its columns.
    expect(statements.some((sql) => /GROUP BY "match_id", "ball_id" HAVING COUNT/.test(sql))).toBe(true);
    expect(statements.some((sql) => /GROUP BY "?ball_id"? HAVING COUNT/.test(sql))).toBe(false);
  });

  it('still refuses a join whose whole key repeats on both sides', async () => {
    const statements: string[] = [];
    const prompts: string[] = [];
    const result = await run(route([onFullKey], true, statements, prompts));
    expect(result.status).not.toBe('completed');
    expect(JSON.stringify(result)).toContain('on match_id = match_id and ball_id = ball_id repeats the key on both sides');
  });
});

describe('a wide question keeps the linking tables when many tables need columns', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    claims: ['claim_id', 'claim_amount'],
    cc_link: ['claim_id', 'detail_id'],
    cd_link: ['detail_id', 'policy_id'],
    policies: ['policy_id', 'policy_number'],
    alpha: ['alpha_id', 'alpha_value'],
    bravo: ['bravo_id', 'bravo_value'],
    charlie: ['charlie_id', 'charlie_value'],
    deltas: ['delta_id', 'delta_value'],
    echoes: ['echo_id', 'echo_value'],
  };
  const relationship = (id: string, from: string, to: string, key: string) => ({ id, from, to, keys: [{ from: key, to: key }], cardinality: 'many_to_one', status: 'draft' });
  const manifest = {
    sources: Object.fromEntries(Object.keys(tables).map((name) => [name, { name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: {} } }])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: Object.fromEntries(Object.keys(tables).map((name) => [name, { id: name, dbtUniqueId: `model.${name}` }])),
      relationships: {
        a: relationship('link_to_claim', 'cc_link', 'claims', 'claim_id'),
        b: relationship('link_to_detail', 'cc_link', 'cd_link', 'detail_id'),
        c: relationship('detail_to_policy', 'cd_link', 'policies', 'policy_id'),
      },
    },
  };
  const unreadable = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Claims by policy with five extras.', measures: [{ ref: 'metric:ins.claim_count' }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });

  it('describes the linking tables before the rest, five at a time', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-wide-route',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:wide-route', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    await route({
      runId: 'run:wide-route',
      request: { question: 'Count claims for each of the policies with alpha, bravo, charlie, deltas and echoes', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts[0]).toContain('executable relation:ins.cc_link');
    expect(prompts[0]).toContain('executable relation:ins.cd_link');
    expect(prompts[0]).toContain('executable relation:ins.echoes');
  });
});

describe('on a modeled project, tables are ranked by the Modeling map', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    claims: ['claim_id', 'claim_amount'],
    cc_link: ['claim_id', 'detail_id'],
    // Look-alikes carry a claim_id too, but the team never related them to claims.
    policy_no_a: ['policy_ref', 'claim_id'],
    policy_no_b: ['policy_ref', 'claim_id'],
    policy_no_c: ['policy_ref', 'claim_id'],
    // A model too large to show whole (RFC 0012, F1), so Ask still chooses.
    ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`archive_${index}`, ['archive_id', 'note']])),
  };
  const relationship = (id: string, from: string, to: string, key: string) => ({ id, from, to, keys: [{ from: key, to: key }], cardinality: 'many_to_one', status: 'draft' });
  const manifest = {
    sources: Object.fromEntries(Object.entries(tables).map(([name, columns]) => [name, { name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(columns.map((column) => [column, { name: column }])) } }])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: Object.fromEntries(Object.keys(tables).map((name) => [name, { id: name, dbtUniqueId: `model.${name}` }])),
      relationships: {
        a: relationship('link_to_claim', 'cc_link', 'claims', 'claim_id'),
        b: relationship('a_to_b', 'policy_no_a', 'policy_no_b', 'policy_ref'),
        c: relationship('b_to_c', 'policy_no_b', 'policy_no_c', 'policy_ref'),
      },
    },
  };
  const reading = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Total claim amount by detail.', measures: [{ ref: 'metric:ins.unknown_total' }, { ref: 'column:ins.claims.claim_amount', aggregation: 'sum' }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped' });

  it('a table the question reaches over modeled relationships is chosen before look-alikes that do not connect', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return reading;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-modeled-rank',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:modeled-rank', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
      // The catalog offers the look-alikes first.
      searchCatalog: () => ['policy_no_a', 'policy_no_b', 'policy_no_c', 'cc_link'].map((name) => ({ objectType: 'dbt_model', name, relation: `ins.${name}` })),
    });
    await route({
      runId: 'run:modeled-rank',
      request: { question: 'Total claim amount by detail', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(prompts.length).toBeGreaterThan(0);
    const relationsSection = prompts[0]!.slice(prompts[0]!.indexOf('RELATIONS AND COLUMNS'));
    // Three catalog picks: the connected table takes one of them, so the last look-alike is left out.
    expect(relationsSection).toContain('executable relation:ins.cc_link');
    expect(relationsSection).not.toContain('executable relation:ins.policy_no_c');
  });
});

describe('a question mentions a table by its words', () => {
  it('matches underscores as spaces and a plural, but not a part of another word', () => {
    expect(mentionsName('what are the loss reserve amounts', 'loss_reserve')).toBe(true);
    expect(mentionsName('total loss reserves by claim', 'loss_reserve')).toBe(true);
    expect(mentionsName('count the order_items rows', 'order_items')).toBe(true);
    expect(mentionsName('how many claims do we have', 'claim')).toBe(true);
    expect(mentionsName('the reclaimed amount', 'claim')).toBe(false);
    expect(mentionsName('loss payment and reserve', 'loss_reserve')).toBe(false);
    // Short names only match as written.
    expect(mentionsName('fire dept', 'dep')).toBe(false);
    expect(mentionsName('by dep code', 'dep')).toBe(true);
  });
});

describe('a marker table reaches the draft with the table its values live on', () => {
  const connection: ConnectionConfig = { driver: 'duckdb', path: ':memory:' } as ConnectionConfig;
  const tables: Record<string, string[]> = {
    amounts: ['amount_id', 'claim_id', 'amount_value'],
    reserve_flags: ['amount_id'],
  };
  const manifest = {
    sources: Object.fromEntries(Object.entries(tables).map(([name, columns]) => [name, { name, origin: 'dbt', referencedBy: [], dbtModel: { uniqueId: `model.${name}`, schema: 'ins', columns: Object.fromEntries(columns.map((column) => [column, { name: column }])) } }])),
    dbtProvenance: { nodes: Object.fromEntries(Object.keys(tables).map((name) => [`model.${name}`, { relation: `ins.${name}` }])) },
    modeling: {
      entities: Object.fromEntries(Object.keys(tables).map((name) => [name, { id: name, dbtUniqueId: `model.${name}` }])),
      relationships: { a: { id: 'reserve_is_amount', from: 'reserve_flags', to: 'amounts', keys: [{ from: 'amount_id', to: 'amount_id' }], cardinality: 'one_to_one', status: 'draft' } },
    },
  };
  const unreadable = JSON.stringify({ version: 1, kind: 'analytics', reading: 'Reserve flag totals.', measures: [{ ref: 'metric:ins.reserve_total' }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'scalar' });

  it('names the marker, adds its base and says how to use it', async () => {
    const prompts: string[] = [];
    const provider: AgentProvider = {
      name: 'ollama', available: async () => true,
      generate: async (messages) => {
        if (!messages[0]!.content.startsWith('You write exactly ONE read-only SQL statement')) return unreadable;
        prompts.push(messages.map((message) => message.content).join('\n'));
        return 'NO_SQL: nothing to draft in this test.';
      },
    };
    const route = createAskPipelineRouteExecutor({
      projectRoot: '/tmp/ask-marker-table',
      executor: { executeQuery: vi.fn(async (sql: string) => {
        if (sql.includes('information_schema.columns')) {
          const rows = Object.entries(tables).filter(([name]) => sql.includes(`'${name}'`))
            .flatMap(([name, columns]) => columns.map((column) => ({ table_schema: 'ins', table_name: name, column_name: column, data_type: 'VARCHAR' })));
          return { columns: [], rowCount: rows.length, executionTimeMs: 1, rows };
        }
        return { columns: [], rowCount: 0, executionTimeMs: 1, rows: [] };
      }) } as unknown as QueryExecutor,
      resolveConnection: async () => connection,
      getSemanticLayer: () => undefined,
      getManifest: () => ({ snapshotId: 'snapshot:marker-table', manifest: manifest as never }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => undefined,
    });
    await route({
      runId: 'run:marker-table',
      request: { question: 'Total of the reserve flags', requestedMode: 'ask' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts[0]).toContain('executable relation:ins.amounts');
    expect(prompts[0]).toContain('- ins.reserve_flags holds no values of its own (only its key)');
    expect(prompts[0]).toContain('use the ins.amounts rows that have a matching ins.reserve_flags row');
  });
});

describe('the skills an AI-written statement reads', () => {
  const skill = (name: string, guidance: string) => ({ kind: 'skill', ref: `skill:${name}`, name, aliases: [], skill: { preferredRefs: [], requiredFilters: [], clarifyWhen: [], vocabulary: {}, guidance } }) as unknown as Parameters<typeof skillsForDraft>[0][number];
  const entries = [
    skill('locations', 'Addresses live in location_address; geographic_location holds the region.'),
    skill('premiums', 'A premium is a policy_amount row that has a premium row; sum policy_amount for premiums.'),
    skill('claims', 'Loss payments are claim_amount rows that have a loss_payment row.'),
    skill('empty', ''),
  ];

  it('keeps at most two skills that share words with the question and tables, best first', () => {
    expect(skillsForDraft(entries, 'total premiums by policy "main"."policy_amount"').map((entry) => entry.name)).toEqual(['premiums', 'claims']);
    expect(skillsForDraft(entries, 'loss payment amount by claim, with premium').map((entry) => entry.name)).toEqual(['claims', 'premiums']);
    expect(skillsForDraft(entries, 'how many orders')).toEqual([]);
  });
});

describe('preferred joins are hints for AI-written SQL, never gates', () => {
  const entries = buildVocabularyIndex({ relationships: [
    { id: 'order_to_customer', from: 'order', to: 'customer', keys: [{ from: 'customer_id', to: 'customer_id' }], cardinality: 'many_to_one', joinAuthority: 'certified' },
    { id: 'return_to_order', from: 'return', to: 'order', keys: [{ from: 'order_id', to: 'order_id' }], joinAuthority: 'draft' },
  ] }).entries;
  const columns: Record<string, string[]> = { 'dev.orders': ['order_id', 'customer_id'], 'dev.customers': ['customer_id', 'name'], 'dev.returns': ['return_id', 'order_id'] };

  it('a relationship whose keys two chosen tables carry is a preferred-join line; a draft says it is not validated', () => {
    const hints = preferredJoinHints(entries, ['dev.orders', 'dev.customers', 'dev.returns'], (relation) => columns[relation] ?? []);
    expect(hints.map(preferredJoinLine)).toEqual([
      '- preferred join (certified in Domain Studio: order_to_customer): dev.orders.customer_id = dev.customers.customer_id [many_to_one]',
      '- preferred join (declared, not validated: return_to_order): dev.orders.order_id = dev.returns.order_id',
    ]);
    expect(preferredJoinHints(entries, ['dev.orders'], (relation) => columns[relation] ?? [])).toEqual([]);
  });

  it("a modeled relationship is hinted only between its own tables, never two look-alikes that carry its keys", () => {
    const modeled = buildVocabularyIndex({ relationships: [
      { id: 'player_game_to_player_season', domain: 'nba', from: 'nba::entity::player_game', to: 'nba::entity::player_season', keys: [{ from: 'player_id', to: 'player_id' }, { from: 'season', to: 'season' }], cardinality: 'many_to_one', joinAuthority: 'certified' },
    ] }).entries;
    const nba: Record<string, string[]> = {
      'nba.transformed.local_player_game_facts': ['player_id', 'season', 'pts'],
      'nba.transformed.local_player_season_facts': ['player_id', 'season', 'total_points'],
      'nba.transformed.dim_players_cleansed': ['player_id', 'season', 'player_name'],
    };
    const bound = { from: 'nba.transformed.local_player_game_facts', to: 'nba.transformed.local_player_season_facts' };
    // The season table is listed first and a look-alike carries both keys: by columns alone the hint would join those two.
    const chosen = ['nba.transformed.local_player_season_facts', 'nba.transformed.dim_players_cleansed', 'nba.transformed.local_player_game_facts'];
    expect(preferredJoinHints(modeled, chosen, (relation) => nba[relation] ?? []).map(preferredJoinLine)[0]).toContain('local_player_season_facts.player_id = nba.transformed.dim_players_cleansed.player_id');
    expect(preferredJoinHints(modeled, chosen, (relation) => nba[relation] ?? [], () => bound).map(preferredJoinLine)).toEqual([
      // Its own two tables, led by the first chosen, as the line read before for a pair it named right.
      '- preferred join (certified in Domain Studio: player_game_to_player_season): nba.transformed.local_player_season_facts.player_id = nba.transformed.local_player_game_facts.player_id AND nba.transformed.local_player_season_facts.season = nba.transformed.local_player_game_facts.season [many_to_one]',
    ]);
    // Without one of its own tables chosen there is no hint, whatever else carries the keys; nor when its tables can't be told.
    expect(preferredJoinHints(modeled, chosen.slice(0, 2), (relation) => nba[relation] ?? [], () => bound)).toEqual([]);
    expect(preferredJoinHints(modeled, chosen, (relation) => nba[relation] ?? [], () => null)).toEqual([]);
  });

  it('a statement that joins on the keys is disclosed; one that only selects the column is not', () => {
    const keys = [{ from: 'customer_id', to: 'customer_id' }];
    expect(joinHintUsed('SELECT c.name FROM dev.orders o JOIN dev.customers c ON c.customer_id = o.customer_id', keys)).toBe(true);
    expect(joinHintUsed('SELECT customer_id FROM dev.orders', keys)).toBe(false);
  });
});

describe('a follow-up\'s earlier answer and the thread\'s memory reach the model only inside the privacy boundary (RFC 0010 HH-5)', () => {
  const FIGURE = 'CANARY-FIGURE-8812';
  const prior = { intent: JSON.parse(analytics) as AnalyticalIntentV1, summary: `Revenue was ${FIGURE}.`, executed: true };
  const followUp = (provider: ReturnType<typeof scripted>, valuesMayReachModel?: () => boolean) => createAskPipelineRouteExecutor({
    projectRoot: '/tmp/none',
    executor: {} as QueryExecutor,
    resolveConnection: async () => { throw new Error('No database connection is configured yet.'); },
    getSemanticLayer: () => undefined,
    getManifest: () => ({ manifest: undefined as never, snapshotId: 'snapshot:test' }),
    selectProvider: async () => provider,
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => prior,
    conversation: () => ({ summary: `Earlier answers: ${FIGURE} in the West.`, pendingClarification: `Which of ${FIGURE}-members?` }),
    ...(valuesMayReachModel ? { valuesMayReachModel } : {}),
  })({
    runId: 'run-follow-up', request: { question: 'And by region?', requestedMode: 'ask', threadId: 'thread-1' } as AgentRunRequest,
    route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
  });

  it('outside the boundary the model reads the earlier reading, never its answer or the thread\'s memory', async () => {
    const outside = scripted([conversation]);
    await followUp(outside, () => false);
    expect(outside.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(outside.calls)).not.toContain(FIGURE);
    expect(JSON.stringify(outside.calls)).toContain('Total revenue.');
  });

  it('inside the boundary (and without the rule: single-user, the chosen model) they are carried as before', async () => {
    const inside = scripted([conversation]);
    await followUp(inside, () => true);
    expect(JSON.stringify(inside.calls)).toContain(FIGURE);
    const noRule = scripted([conversation]);
    await followUp(noRule);
    expect(JSON.stringify(noRule.calls)).toContain(FIGURE);
  });

  it('outside the boundary the earlier reading\'s restriction values (a member, as typed or as stored) are named by position, never sent', async () => {
    const MEMBER = 'CANARY-MEMBER-5520';
    const earlier = { ...(JSON.parse(analytics) as AnalyticalIntentV1), reading: `Total revenue for ${MEMBER}.`, filters: [{ ref: 'dimension:customers.customer_name', op: 'eq' as const, values: [MEMBER], source: 'question' as const }] };
    const ask = (provider: ReturnType<typeof scripted>, valuesMayReachModel: () => boolean) => createAskPipelineRouteExecutor({
      projectRoot: '/tmp/none',
      executor: {} as QueryExecutor,
      resolveConnection: async () => { throw new Error('No database connection is configured yet.'); },
      getSemanticLayer: () => undefined,
      getManifest: () => ({ manifest: undefined as never, snapshotId: 'snapshot:test' }),
      selectProvider: async () => provider,
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      priorIntent: () => ({ intent: earlier, executed: true, drafted: true, sql: `SELECT SUM(price) FROM dev.order_items WHERE customer_name = '${MEMBER}'` }),
      valuesMayReachModel,
    })({
      runId: 'run-member', request: { question: 'And by month?', requestedMode: 'ask', threadId: 'thread-2' } as AgentRunRequest,
      route: 'generated_answer', maxRepairAttempts: 0, attempt: 0, emit: () => {},
    });
    const outside = scripted([conversation]);
    await ask(outside, () => false);
    expect(outside.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(outside.calls)).not.toContain(MEMBER);
    expect(JSON.stringify(outside.calls)).toContain('[value 1]');
    const inside = scripted([conversation]);
    await ask(inside, () => true);
    expect(JSON.stringify(inside.calls)).toContain(MEMBER);
  });
});

describe('the result review sees what a result looks like, never what it says', () => {
  it('row count, distinct and NULL counts per column, repeated rows; no value', () => {
    const result = { columns: ['day', 'driver_id', 'deliveries'], rowCount: 3, rows: [{ day: null, driver_id: 7, deliveries: 10 }, { day: null, driver_id: 7, deliveries: 10 }, { day: null, driver_id: 9, deliveries: 4 }] };
    const shape = resultShapeForReview(result);
    expect(shape).toContain('rows: 3');
    expect(shape).toContain('- day: every value NULL');
    expect(shape).toContain('- driver_id: 2 distinct');
    expect(shape).toContain('repeated rows: 1');
    expect(shape).not.toMatch(/\b(7|9|10|4)\b(?! distinct)/);
    expect(shape).not.toContain('first rows');
  });

  it('a result larger than the rows held says the shape was read from those', () => {
    const shape = resultShapeForReview({ columns: [{ name: 'n' }], rowCount: 900, rows: [{ n: 1n }, { n: 2n }] });
    expect(shape).toContain('rows: 900 (shape read from the first 2)');
    expect(shape).toContain('- n: 2 distinct');
  });
});

describe('modeledMeaning', () => {
  it('reads an authored grain once, and cuts the context at a sentence end', () => {
    expect(modeledMeaning({ grain: 'one row per player per season' })).toBe(' modeled: one row per player per season');
    expect(modeledMeaning({ grain: 'player_id, season', businessContext: 'Totals.' })).toBe(' modeled: one row per player_id, season. Totals.');
    const long = `${'A sentence that keeps going. '.repeat(30)}The tail.`;
    const cut = modeledMeaning({ businessContext: long });
    expect(cut.length).toBeLessThanOrEqual(' modeled: '.length + 600);
    expect(cut.endsWith('going.')).toBe(true);
    expect(modeledMeaning({})).toBe('');
  });
});
