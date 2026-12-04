import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import {
  buildVocabularyIndex,
  type AgentRouteExecutorResult,
  type AgentRunRequest,
  type AnalyticalIntentV1,
  type AskStoryStepV1,
  type PipelineOutcome,
  type PipelineReceipt,
} from '@zlens/agent';
import { ADVANCED_ANALYTICS_TEST_ENV, advancedAnalyticsEnabled, advancedAnalyticsTestOverride, analysisAnswersEnabled } from './advanced-analytics.js';
import type { AskPipelineHost, AskRequestScope } from './ask-pipeline-host/host.js';
import { startLocalServer } from './local-runtime.js';
import { createInvestigationExecutor } from './research/investigation-executor.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';

describe('the advancedAnalytics switch', () => {
  it('is off on a laptop and on in the ZLens app for Snowflake', () => {
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: false, env: {} })).toBe(false);
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: true, env: {} })).toBe(true);
  });

  it('takes an explicit test override either way, and ignores anything else', () => {
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: false, override: true, env: {} })).toBe(true);
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: true, override: false, env: {} })).toBe(false);
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: false, env: { [ADVANCED_ANALYTICS_TEST_ENV]: '1' } })).toBe(true);
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: true, env: { [ADVANCED_ANALYTICS_TEST_ENV]: 'off' } })).toBe(false);
    expect(advancedAnalyticsTestOverride({ [ADVANCED_ANALYTICS_TEST_ENV]: 'maybe' })).toBeUndefined();
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: false, env: { [ADVANCED_ANALYTICS_TEST_ENV]: 'maybe' } })).toBe(false);
  });
});

describe('the gate for the new answers (contract wave 4, layer D)', () => {
  it('is on in both versions with no override: the standard version too', () => {
    expect(analysisAnswersEnabled({ env: {} })).toBe(true);
    expect(analysisAnswersEnabled({ env: { [ADVANCED_ANALYTICS_TEST_ENV]: 'maybe' } })).toBe(true);
  });

  it('takes the same override as `advancedAnalytics`: off puts everything back as it was before this build', () => {
    expect(analysisAnswersEnabled({ override: false, env: {} })).toBe(false);
    expect(analysisAnswersEnabled({ override: true, env: { [ADVANCED_ANALYTICS_TEST_ENV]: '0' } })).toBe(true);
    expect(analysisAnswersEnabled({ env: { [ADVANCED_ANALYTICS_TEST_ENV]: '0' } })).toBe(false);
    expect(analysisAnswersEnabled({ env: { [ADVANCED_ANALYTICS_TEST_ENV]: 'off' } })).toBe(false);
    expect(analysisAnswersEnabled({ env: { [ADVANCED_ANALYTICS_TEST_ENV]: '1' } })).toBe(true);
  });

  it('leaves the Snowflake-only switch exactly as it was: off on a laptop with no override', () => {
    expect(advancedAnalyticsEnabled({ snowflakeAppSettingsOn: false, env: {} })).toBe(false);
    expect(analysisAnswersEnabled({ env: {} })).toBe(true);
  });
});

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-advanced-analytics-'));
  roots.push(projectRoot);
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'aa', connections: { default: { driver: 'sqlite', filepath: 'main.sqlite' } } }));
  return projectRoot;
}

/** The app's own reads, as in snowflake-app-settings.test.ts: one person, one database granted. */
const fakeSnowflake: SnowflakeAppQuery = async (sql) => {
  if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'JSMITH' }];
  if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
  if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'INFORMATION_SCHEMA' }, { name: 'PUBLIC' }];
  if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'ORDERS' }];
  return [];
};

describe('the page learns the switch from the launch check', () => {
  it('says nothing about it on a laptop: the launch check reads exactly as before', async () => {
    const projectRoot = project();
    const port = await startLocalServer({
      rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
      captureServer: (created) => { servers.push(created); },
    });
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).not.toHaveProperty('advancedAnalytics');
    expect(launch).not.toHaveProperty('snowflakeAppManaged');
  });

  it('says it is on in the ZLens app for Snowflake', async () => {
    const projectRoot = project();
    const port = await startLocalServer({
      rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
      snowflakeIngress: {},
      snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 },
      snowflakeAppQuery: fakeSnowflake,
      captureServer: (created) => { servers.push(created); },
    });
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`, { headers: { 'Sf-Context-Current-User': 'JSMITH' } })).json();
    expect(launch).toMatchObject({ snowflakeAppManaged: true, advancedAnalytics: true });
  });

  it('on a laptop with no override, says the new answers are on and the Snowflake-only switch is not (layer D)', async () => {
    const projectRoot = project();
    const port = await startLocalServer({
      rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
      captureServer: (created) => { servers.push(created); },
    });
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).toMatchObject({ analysisAnswers: true });
    expect(launch).not.toHaveProperty('advancedAnalytics');
    expect(launch).not.toHaveProperty('snowflakeAppManaged');
  });

  it('with the override off, says neither: the launch check reads exactly as before this build', async () => {
    const projectRoot = project();
    const port = await startLocalServer({
      rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
      advancedAnalytics: false,
      captureServer: (created) => { servers.push(created); },
    });
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).not.toHaveProperty('analysisAnswers');
    expect(launch).not.toHaveProperty('advancedAnalytics');
  });

  it('in the ZLens app for Snowflake, says both', async () => {
    const projectRoot = project();
    const port = await startLocalServer({
      rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
      snowflakeIngress: {},
      snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 },
      snowflakeAppQuery: fakeSnowflake,
      captureServer: (created) => { servers.push(created); },
    });
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`, { headers: { 'Sf-Context-Current-User': 'JSMITH' } })).json();
    expect(launch).toMatchObject({ snowflakeAppManaged: true, advancedAnalytics: true, analysisAnswers: true });
  });

  it('says it is on under the test override, and nothing else changes', async () => {
    const projectRoot = project();
    const port = await startLocalServer({
      rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
      advancedAnalytics: true,
      captureServer: (created) => { servers.push(created); },
    });
    const launch = await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).toMatchObject({ advancedAnalytics: true });
    expect(launch).not.toHaveProperty('snowflakeAppManaged');
  });
});

// ---------------------------------------------------------------------------
// Research with the switch off (exactly as before) and on (the second line).
// ---------------------------------------------------------------------------

const TIME = 'dimension:orders.ordered_at';
const REVENUE = 'metric:orders.revenue';
const CATEGORY = 'dimension:orders.category';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'revenue', model: 'orders', label: 'Revenue', aggregation: 'sum' }],
  dimensions: [
    { name: 'ordered_at', model: 'orders', dataType: 'timestamp', isTime: true, timeGrains: ['day', 'month'] },
    { name: 'category', model: 'orders', label: 'Category', dataType: 'string' },
  ],
});

/** Beverage 300 and food 700 a month; in August 2025 beverage halves, so the whole fall is beverage. */
const ROWS: Array<{ month: string; category: string; revenue: number }> = [];
for (const month of ['2024-07-01', '2024-08-01', '2025-07-01', '2025-08-01']) {
  ROWS.push({ month, category: 'beverage', revenue: month === '2025-08-01' ? 150 : 300 }, { month, category: 'food', revenue: 700 });
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0, executions: 1 } } as PipelineReceipt);

function answer(intent: AnalyticalIntentV1, tier: 'semantic' | 'exploratory'): PipelineOutcome {
  const window = intent.time?.window;
  let rows = ROWS.filter((row) => !window || (row.month >= window.start && row.month < window.end));
  for (const filter of intent.filters) if (filter.ref === CATEGORY && filter.op === 'eq') rows = rows.filter((row) => row.category === filter.values[0]);
  const columnOf = (group: AnalyticalIntentV1['groupBy'][number]) => (group.role === 'time' ? `ordered_at__${group.grain}` : 'category');
  const groups = new Map<string, { key: Record<string, unknown>; value: number }>();
  for (const row of rows) {
    const key = Object.fromEntries(intent.groupBy.map((group) => [columnOf(group), group.role === 'time' ? row.month : row.category]));
    const id = JSON.stringify(key);
    const entry = groups.get(id) ?? { key, value: 0 };
    entry.value += row.revenue;
    groups.set(id, entry);
  }
  return {
    kind: 'answered', intent, text: '',
    result: {
      columns: [...intent.groupBy.map(columnOf), 'value'],
      rows: [...groups.values()].map((entry) => ({ ...entry.key, value: entry.value })),
      rowCount: groups.size, executionTimeMs: 1,
      columnsMeta: [
        ...intent.groupBy.map((group) => (group.role === 'time' ? { name: columnOf(group), kind: 'date' as const, ref: TIME } : { name: 'category', kind: 'text' as const, ref: CATEGORY })),
        { name: 'value', kind: 'currency' as const, unit: 'USD', ref: REVENUE },
      ] as never,
    },
    candidate: { tier, trust: tier === 'exploratory' ? 'review_required' : 'governed', sql: 'SELECT revenue FROM orders', proof: [] } as never,
    receipt: receipt(),
  } as PipelineOutcome;
}

const august = {
  version: 1, kind: 'analytics', reading: 'Revenue in August 2025.', measures: [{ ref: REVENUE }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
  time: { ref: TIME, grain: 'month', window: { start: '2025-08-01', end: '2025-09-01' } },
} as AnalyticalIntentV1;

function research(options: { advancedAnalytics?: boolean; tier?: 'semantic' | 'exploratory'; narration?: string } = {}) {
  const scope = {
    route: 'research', contextMs: 1, hasConnection: true, contextSteps: [] as AskStoryStepV1[],
    vocabulary: () => vocabulary,
    semanticLayer: () => undefined,
    manifest: () => undefined,
    read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
    runIntent: async (intent: AnalyticalIntentV1) => answer(intent, options.tier ?? 'semantic'),
    dispatch: async () => options.narration ?? '',
  } as unknown as AskRequestScope;
  const host: Pick<AskPipelineHost, 'openScope'> = { openScope: async () => ({ scope }) };
  const executor = createInvestigationExecutor({
    host,
    loadRun: async () => ({
      id: 'run-source', question: 'revenue in August 2025', requestedMode: 'ask', route: 'semantic_answer', status: 'completed', trustState: 'governed',
      stopReason: 'governed_semantic_answer', startedAt: '', completedAt: '', steps: [], summary: '', events: [], evaluations: [], nextActions: [], repairAttempts: 0,
      artifacts: [{ id: 'answer', kind: 'answer', title: 'Semantic answer', trustState: 'governed', payload: { askIntentV1: august } }],
    }) as never,
    ...(options.advancedAnalytics !== undefined ? { advancedAnalytics: options.advancedAnalytics } : {}),
    now: () => new Date('2025-09-12T12:00:00Z'),
  });
  return executor({
    runId: 'run-research', route: 'research', maxRepairAttempts: 0, attempt: 0,
    emit: () => undefined,
    request: {
      question: 'Why did revenue fall in August 2025?', requestedMode: 'research',
      workspaceContext: { researchSource: { runId: 'run-source' } },
      ...(options.narration ? { researchResultRowsOptIn: true } : {}),
    } as AgentRunRequest,
  } as never) as Promise<AgentRouteExecutorResult>;
}

const payloadOf = (result: AgentRouteExecutorResult) => result.artifacts![0]!.payload as Record<string, unknown>;

describe('Research with the advancedAnalytics switch', () => {
  it('off: answers exactly as before (Standard OSS impact: none)', async () => {
    const unset = await research();
    const off = await research({ advancedAnalytics: false });
    const strip = (result: AgentRouteExecutorResult) => JSON.parse(JSON.stringify({ ...result, telemetry: undefined, askPipelineReceipt: undefined }));
    expect(strip(off)).toEqual(strip(unset));
    expect(unset).toMatchObject({ status: 'needs_review', trustState: 'review_required', stopReason: 'human_review_required', resolvedRoute: 'research' });
    expect(payloadOf(unset)).not.toHaveProperty('analysis');
    expect(payloadOf(unset)).toMatchObject({ certification: 'review_required', reviewStatus: 'review_required' });
    expect(unset.answer).not.toContain('This shows where the change is');
    expect(unset.evaluations?.some((evaluation) => evaluation.id === 'breakdown-line')).toBe(false);
    expect(unset.nextActions?.map((action) => action.label)).toContain('Save the driver breakdown as a block');
  });

  it('on: shows "Exact breakdown" with its fixed sentence, and labels governed figures From Metrics', async () => {
    const result = await research({ advancedAnalytics: true });
    const payload = payloadOf(result);
    expect(payload.analysis).toMatchObject({
      version: 1,
      line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' },
      trust: 'governed',
    });
    expect(result).toMatchObject({ status: 'completed', trustState: 'governed', stopReason: 'governed_semantic_answer' });
    expect(result.artifacts![0]!.trustState).toBe('governed');
    expect(payload).toMatchObject({ certification: 'governed', reviewStatus: 'governed' });
    expect(result.answer).toMatch(/Category: beverage accounted for 100\.0% of the change/);
    expect(result.answer!.endsWith('This shows where the change is, not what caused it.')).toBe(true);
    expect(result.evaluations?.find((evaluation) => evaluation.id === 'breakdown-line')).toMatchObject({ passed: true });
    expect(result.nextActions?.map((action) => action.label)).toContain('Save the breakdown as a saved query');
    expect(result.nextActions?.map((action) => action.label).join(' ')).not.toMatch(/driver/i);
  });

  it('on: figures from AI-written SQL stay review required, still with the line their checks earn', async () => {
    const result = await research({ advancedAnalytics: true, tier: 'exploratory' });
    expect(result).toMatchObject({ status: 'needs_review', trustState: 'review_required' });
    expect(payloadOf(result).analysis).toMatchObject({ trust: 'ai_generated', line: { id: 'exact_breakdown' } });
  });

  it('on: AI wording that names a cause is not used; off, the old check alone decides', async () => {
    // "driver" passes the old check (it refuses "drove", "because", "due to"...), not the breakdown wording guard.
    const narration = 'Beverage was the biggest driver of the 150.00 fall in revenue.';
    const off = await research({ narration });
    expect((payloadOf(off).investigation as { narration?: unknown }).narration).toEqual({ text: narration, verified: true });
    const on = await research({ advancedAnalytics: true, narration });
    expect((payloadOf(on).investigation as { narration?: unknown }).narration).toBeUndefined();
    expect(on.answer).not.toContain('driver');
  });
});
