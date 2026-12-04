import { describe, expect, it } from 'vitest';
import {
  buildVocabularyIndex,
  type AgentRouteExecutorResult,
  type AgentRunRequest,
  type AnalyticalIntentV1,
  type AskStoryStepV1,
  type PipelineOutcome,
  type PipelineReceipt,
} from '@zlens/agent';
import type { AskPipelineHost, AskRequestScope } from '../ask-pipeline-host/host.js';
import { createInvestigationExecutor, patternOutcomeResult, queryThatDidNotRun } from './investigation-executor.js';

/**
 * OTHER WAREHOUSES (contract section 5, wave 4, layer D). With the new answers on in the standard version, a forecast,
 * "unusual" or pattern answer can meet a warehouse ZLens was not tested on. When a query it needs does not run, the
 * answer ends as the standard version shows a failed query: "Couldn't run this query" with a plain sentence. Never Not
 * in this data, never a figure, never a second label line.
 */
const TIME = 'dimension:orders.ordered_at';
const REVENUE = 'metric:orders.revenue';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'revenue', model: 'orders', label: 'Revenue', aggregation: 'sum' }],
  dimensions: [{ name: 'ordered_at', model: 'orders', dataType: 'timestamp', isTime: true, timeGrains: ['day', 'month'] }],
});
const byMonth = {
  version: 1, kind: 'analytics', reading: 'Revenue by month.', measures: [{ ref: REVENUE }], groupBy: [{ ref: TIME, role: 'time', grain: 'month' }], display: [], filters: [],
  expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: TIME, grain: 'month' },
} as unknown as AnalyticalIntentV1;
const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 1, executions: 0 } } as PipelineReceipt);

/** What a warehouse that cannot run the history query does: the engine throws, or the pipeline reports a failed run. */
type Failure = 'throws' | 'pipeline_failed';
const WAREHOUSE_ERROR = 'function date_trunc(unknown, text) does not exist';

function forecastOn(failure: Failure): Promise<AgentRouteExecutorResult> {
  const scope = {
    route: 'research', contextMs: 1, hasConnection: true, contextSteps: [] as AskStoryStepV1[],
    vocabulary: () => vocabulary,
    semanticLayer: () => undefined,
    manifest: () => undefined,
    read: async () => { throw new Error('a follow-up starts from the answer, so the question is not read again'); },
    runIntent: async (intent: AnalyticalIntentV1): Promise<PipelineOutcome> => {
      if (failure === 'throws') throw new Error(WAREHOUSE_ERROR);
      return { kind: 'failed', stage: 'execute', intent, message: WAREHOUSE_ERROR, text: `Couldn't run this query: ${WAREHOUSE_ERROR}`, receipt: receipt() } as unknown as PipelineOutcome;
    },
    dispatch: async () => '',
  } as unknown as AskRequestScope;
  const host: Pick<AskPipelineHost, 'openScope'> = { openScope: async () => ({ scope }) };
  const executor = createInvestigationExecutor({
    host,
    loadRun: async () => ({
      id: 'run-source', question: 'revenue by month', requestedMode: 'ask', route: 'semantic_answer', status: 'completed', trustState: 'governed',
      stopReason: 'governed_semantic_answer', startedAt: '', completedAt: '', steps: [], summary: '', events: [], evaluations: [], nextActions: [], repairAttempts: 0,
      artifacts: [{ id: 'answer', kind: 'answer', title: 'Semantic answer', trustState: 'governed', payload: { askIntentV1: byMonth } }],
    }) as never,
    advancedAnalytics: true,
    forecastLedger: { entries: () => [], record: () => { throw new Error('nothing may be kept for a forecast that was not given'); } },
    now: () => new Date('2025-09-12T12:00:00Z'),
  });
  return executor({
    runId: 'run-forecast', route: 'research', maxRepairAttempts: 0, attempt: 0, emit: () => undefined,
    request: { question: "What's next?", requestedMode: 'research', workspaceContext: { researchSource: { runId: 'run-source' } } } as AgentRunRequest,
  } as never) as Promise<AgentRouteExecutorResult>;
}

describe('a series answer whose query did not run on this warehouse', () => {
  for (const failure of ['throws', 'pipeline_failed'] as const) {
    it(`(${failure}) ends as "Couldn't run this query" with a plain sentence: no figure, no label line, not Not in this data`, async () => {
      const result = await forecastOn(failure);
      expect(result).toMatchObject({ status: 'blocked', trustState: 'blocked', answerRefusalCode: 'execution_error', resolvedRoute: 'research' });
      // The first query that did not run is named (here the one that finds where the data ends).
      expect(result.answer).toMatch(/^ZLens could not compute this here: a query it needed did not run \(Revenue by month[^)]*\)\. No figure was estimated\.$/);
      const artifact = result.artifacts![0]!;
      expect(artifact.title).toBe('The query failed on the warehouse');
      const payload = artifact.payload as Record<string, unknown>;
      expect(payload).toMatchObject({ kind: 'no_answer', executionError: expect.stringContaining('does not exist') });
      // Nothing the page reads as "the data lacks it", and nothing it reads as a forecast.
      expect(payload.gap).toBeUndefined();
      expect(payload.analysis).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/Not in this data|Forecast, backtested|Baseline forecast only|\d+% range/);
    });
  }
});

describe('a pattern answer whose queries did not run', () => {
  const telemetry = { version: 1 as const, stageDurationsMs: {}, providerRoundTrips: 0, toolCalls: 0, sqlExecutions: 0, repairs: 0, egressReceipts: 0 };
  const pipelineReceipt = { version: 1, vocabularyFingerprint: 'x', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {} } as never;
  const investigation = { version: 1 as const, programs: [], queries: [], budget: { statementsCap: 20, statementsUsed: 0, aiCalls: 0 }, contextSources: [] };
  const base = { version: 1 as const, program: 'pattern' as const, checks: [], outcome: { label: 'churned', rowsLabel: 'customers', kind: 'event' as const }, filters: '[]', findings: [], trust: 'governed' as const };
  const failed = { id: 'q1', purpose: 'pattern' as const, label: 'Customers and churned, overall', programId: 'total', intent: byMonth, outcome: 'failed' as const, message: WAREHOUSE_ERROR, receiptIndex: -1 };
  const ran = { ...failed, id: 'q2', label: 'Customers by plan', outcome: 'answered' as const, message: undefined };

  it('a scan that could not read its counts ends as "Couldn\'t run this query", not Not in this data', () => {
    const analysis = { ...base, refused: { reason: 'no_total', message: 'The overall counts could not be read.' }, withheld: 'x', text: 'The overall counts could not be read.' };
    const result = patternOutcomeResult({ runId: 'r', outcome: { kind: 'pattern', analysis, receipt: investigation, queries: [failed] as never }, receipt: pipelineReceipt, telemetry, startedAt: 0 });
    expect(result).toMatchObject({ status: 'blocked', answerRefusalCode: 'execution_error' });
    expect(result.answer).toBe('ZLens could not compute this here: a query it needed did not run (Customers and churned, overall). No figure was estimated.');
    expect((result.artifacts![0]!.payload as Record<string, unknown>).gap).toBeUndefined();
  });

  it('a refusal after every query ran (too little data) stays Not in this data, as before', () => {
    const analysis = { ...base, refused: { reason: 'too_little_data', message: 'There are 40 customers: too few.' }, withheld: 'x', text: 'There are 40 customers: too few.' };
    const result = patternOutcomeResult({ runId: 'r', outcome: { kind: 'pattern', analysis, receipt: investigation, queries: [ran] as never }, receipt: pipelineReceipt, telemetry, startedAt: 0 });
    expect(result.artifacts![0]).toMatchObject({ title: 'Not in this data' });
  });

  it('"nothing stands out" with one field that could not be read keeps the scan\'s own words, which name what was tested', () => {
    const text = 'Nothing stands out: after correcting for the 12 segments of customers tested by Billing plan, no segment\'s churned rate is clearly different from the rate of others. Left out: Region (could not be read).';
    const analysis = { ...base, nothingStandsOut: true, refused: { reason: 'nothing_stands_out', message: text }, withheld: text, text };
    const result = patternOutcomeResult({ runId: 'r', outcome: { kind: 'pattern', analysis, receipt: investigation, queries: [ran, failed] as never }, receipt: pipelineReceipt, telemetry, startedAt: 0 });
    expect(result.answer).toBe(text);
  });

  it('only a query that did not run counts, never one that ran and found nothing', () => {
    expect(queryThatDidNotRun([ran, { ...ran, id: 'q3', outcome: 'gap' as const }] as never)).toBeUndefined();
    expect(queryThatDidNotRun([ran, failed] as never)?.id).toBe('q1');
    expect(queryThatDidNotRun(undefined)).toBeUndefined();
  });
});
