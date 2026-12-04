import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ForecastLedgerEntryV1, SeriesAnswerV1 } from '@zlens/agent';
import { approveForecastRecipe, forecastRecipePath, readForecastRecipe } from './analysis-certification.js';
import { FORECAST_LEDGER_MAX_ENTRIES, FORECAST_LEDGER_PATH, appendForecastLedger, readForecastLedger } from './forecast-ledger-store.js';
import { forecastRecipeLine, forecastRecipeStatus, patternOutcomeResult, patternRequestFor, seriesOutcomeResult, seriesRequestFor } from './research/investigation-executor.js';

const roots: string[] = [];
const project = () => { const root = mkdtempSync(join(tmpdir(), 'dql-forecast-in-ask-')); roots.push(root); return root; };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const entry = (period: string, runId = 'r1'): ForecastLedgerEntryV1 => ({
  version: 1, runId, step: 1, issuedAt: '2025-08-21T00:00:00.000Z', metric: { ref: 'metric:orders.revenue', label: 'Revenue' }, grain: 'month', filters: '[]',
  horizon: 1, period, label: period, lastPeriod: '2025-07-01', value: 100, low: 90, high: 110, rounding: 10, level: 0.8, method: 'seasonal_naive', labelLine: 'baseline_forecast',
});

const forecastAnalysis = (extra: Partial<SeriesAnswerV1> = {}): SeriesAnswerV1 => ({
  version: 1, program: 'forecast', trust: 'governed', checks: [{ id: 'backtest', passed: true, required: false, text: 'Tested from 20 origins' }],
  metric: { ref: 'metric:orders.revenue', label: 'revenue' }, grain: 'month', filters: '[]',
  line: { id: 'forecast_backtested', words: 'Forecast, backtested', sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.' },
  series: [{ period: '2025-07-01', label: 'July 2025', value: 100 }],
  forecast: {
    level: 0.8, horizon: 1, method: { id: 'holt_winters_additive', label: 'Holt-Winters (additive)' }, baseline: { id: 'seasonal_naive', label: 'the same period last season' },
    points: [{ period: '2025-08-01', label: 'August 2025', step: 1, value: 100, low: 90, high: 110, rounding: 10 }],
    backtest: { origins: 20, tested: 12, held: 10, errorPct: 4.1, baselineErrorPct: 6 },
  },
  text: 'Revenue in August 2025: about 100 (most likely between 90 and 110, an 80% range).',
  ...extra,
});

describe('the forecast ledger store (the app for Snowflake only)', () => {
  it('keeps one line per forecast period in the project\'s local folder, which no commit or History version carries', () => {
    const root = project();
    expect(readForecastLedger(root)).toEqual([]);
    appendForecastLedger(root, [entry('2025-08-01'), entry('2025-09-01')]);
    appendForecastLedger(root, []);
    expect(FORECAST_LEDGER_PATH.startsWith('.dql/local/')).toBe(true);
    expect(readForecastLedger(root).map((stored) => stored.period)).toEqual(['2025-08-01', '2025-09-01']);
  });

  it('skips a broken line and keeps only the latest lines past its limit', () => {
    const root = project();
    appendForecastLedger(root, [entry('2025-08-01')]);
    writeFileSync(join(root, FORECAST_LEDGER_PATH), `${readFileSync(join(root, FORECAST_LEDGER_PATH), 'utf8')}not json\n{"version":1}\n`);
    expect(readForecastLedger(root)).toHaveLength(1);
    appendForecastLedger(root, Array.from({ length: FORECAST_LEDGER_MAX_ENTRIES + 3 }, (_unused, index) => entry('2025-08-01', `run-${index}`)));
    const kept = readForecastLedger(root);
    expect(kept).toHaveLength(FORECAST_LEDGER_MAX_ENTRIES);
    expect(kept.at(-1)?.runId).toBe(`run-${FORECAST_LEDGER_MAX_ENTRIES + 2}`);
  });
});

describe('a forecast recipe a person approves', () => {
  it('is a receipt beside the semantic layer that never says certified; an edit shows "changed"', () => {
    const root = project();
    const record = approveForecastRecipe(root, {
      recipe: { metric: { ref: 'metric:orders.revenue', label: 'revenue' }, grain: 'month', horizon: 1, method: 'holt_winters_additive', methodLabel: 'Holt-Winters (additive)', level: 0.8, filters: '[]' },
      approvedBy: 'DATA_LEAD', now: new Date('2026-12-03T10:00:00Z'),
    });
    expect(record.path).toBe('semantic-layer/analysis/forecasts/orders-revenue.yaml');
    expect(forecastRecipePath('metric:orders.revenue')).toBe(record.path);
    const text = readFileSync(join(root, record.path), 'utf8');
    expect(text).toMatch(/status: approved/);
    expect(text).not.toMatch(/status: certified/);
    expect(readForecastRecipe(root, 'metric:orders.revenue')).toMatchObject({ state: 'approved', approval: { certifiedBy: 'DATA_LEAD' } });
    writeFileSync(join(root, record.path), text.replace('horizon: 1', 'horizon: 3'));
    expect(readForecastRecipe(root, 'metric:orders.revenue')?.state).toBe('changed');
    expect(readForecastRecipe(root, 'metric:orders.other')).toBeUndefined();
  });

  it('against the forecast just given: approved as it stands, or what changed, in plain words', () => {
    const analysis = forecastAnalysis();
    const approved = { state: 'approved' as const, grain: 'month', horizon: 1, method: 'holt_winters_additive', methodLabel: 'Holt-Winters (additive)', level: 0.8, filters: '[]', by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z' };
    const same = forecastRecipeStatus(approved, analysis)!;
    expect(same.state).toBe('approved');
    expect(forecastRecipeLine(same, analysis)).toBe('Forecast recipe approved by DATA_LEAD, 3 Dec 2026 (monthly, 1 ahead, Holt-Winters (additive)).');
    const other = forecastRecipeStatus({ ...approved, method: 'seasonal_naive', methodLabel: 'the same period last season' }, analysis)!;
    expect(other.state).toBe('changed');
    expect(forecastRecipeLine(other, analysis)).toMatch(/^Changed since approved: DATA_LEAD approved this forecast recipe on 3 Dec 2026 .*the test now picks Holt-Winters \(additive\)\.$/);
    expect(forecastRecipeStatus({ ...approved, state: 'changed' }, analysis)?.changed).toMatch(/edited after it was approved/);
  });
});

describe('which requests the series programs answer (the executor calls this only with the switch on)', () => {
  it('the program Ask routed to, or in Research the one the words name; a "why" question stays the breakdown', () => {
    expect(seriesRequestFor({ question: 'What will revenue be next month?' })).toMatchObject({ kind: 'forecast', grain: 'month', horizon: 1 });
    expect(seriesRequestFor({ question: "What's next?" })?.kind).toBe('forecast');
    expect(seriesRequestFor({ question: 'Is this unusual?' })?.kind).toBe('unusual');
    expect(seriesRequestFor({ question: 'x', workspaceContext: { askAnalysis: { kind: 'since_when' } } })?.kind).toBe('since_when');
    expect(seriesRequestFor({ question: 'Why did revenue fall?' })).toBeUndefined();
    expect(seriesRequestFor({ question: 'What will revenue be next month?', workspaceContext: { askAnalysis: { kind: 'where_changed' } } })).toBeUndefined();
    expect(seriesRequestFor({ question: 'revenue by month' })).toBeUndefined();
    expect(seriesRequestFor({ question: 'Which customers will churn next month?' })).toBeUndefined();
    // A clarification is read by the question it clarifies.
    expect(seriesRequestFor({ question: 'order total', clarificationSourceQuestion: 'What will it be next quarter?' })).toMatchObject({ kind: 'forecast', grain: 'quarter' });
  });
});

describe('a series answer as the run\'s result', () => {
  const telemetry = { version: 1 as const, stageDurationsMs: {}, providerRoundTrips: 0, toolCalls: 0, sqlExecutions: 0, repairs: 0, egressReceipts: 0 };
  const receipt = { version: 1, vocabularyFingerprint: 'x', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {} } as never;
  const outcome = (analysis: SeriesAnswerV1) => ({
    kind: 'series' as const, analysis, receipt: { version: 1 as const, programs: [], queries: [], budget: { statementsCap: 20, statementsUsed: 0, aiCalls: 0 }, contextSources: [] }, queries: [],
    frame: { metric: analysis.metric, timeRef: 'dimension:orders.ordered_at', grain: analysis.grain, baseFilters: [], filters: '[]', lane: 'governed' as const, reading: '' },
  });

  it('a refusal is Not in this data with the plain reason, and keeps nothing in the ledger', () => {
    const recorded: ForecastLedgerEntryV1[][] = [];
    const message = 'The history holds 10 months (0 full seasons of 12); this needs at least 12 points and 2 full seasons, 24 months.';
    const result = seriesOutcomeResult({
      runId: 'r', outcome: outcome(forecastAnalysis({ refused: { reason: 'short_history', message }, line: undefined, forecast: undefined, text: message })), receipt, telemetry, startedAt: 0,
      deps: { forecastLedger: { entries: () => [], record: (entries) => { recorded.push(entries); } } }, now: new Date(),
    });
    expect(result).toMatchObject({ status: 'blocked', trustState: 'blocked', answer: message, answerRefusalCode: 'modeling_gap' });
    expect(result.artifacts?.[0]).toMatchObject({ title: 'Not in this data', payload: { gap: { kind: 'not_modeled', message } } });
    expect(recorded).toEqual([]);
  });

  it('an answered forecast is From Metrics or AI-generated, never certified, and goes into the ledger', () => {
    const recorded: ForecastLedgerEntryV1[][] = [];
    for (const trust of ['governed', 'ai_generated'] as const) {
      const result = seriesOutcomeResult({
        runId: `r-${trust}`, outcome: outcome(forecastAnalysis({ trust })), receipt, telemetry, startedAt: 0,
        deps: { forecastLedger: { entries: () => [], record: (entries) => { recorded.push(entries); } } }, now: new Date('2025-08-21T00:00:00Z'),
      });
      expect(result.trustState).toBe(trust === 'governed' ? 'governed' : 'review_required');
      expect(result.answer).toContain('an 80% range');
      expect(result.answer).toContain('Assumes recent patterns continue.');
      expect(JSON.stringify(result)).not.toMatch(/certif/i);
    }
    expect(recorded.map((entries) => entries.map((stored) => stored.runId))).toEqual([['r-governed'], ['r-ai_generated']]);
  });

  it('a ledger that cannot be read or written never costs the answer', () => {
    const result = seriesOutcomeResult({
      runId: 'r', outcome: outcome(forecastAnalysis()), receipt, telemetry, startedAt: 0,
      deps: { forecastLedger: { entries: () => { throw new Error('disk'); }, record: () => { throw new Error('disk'); } } }, now: new Date(),
    });
    expect(result.status).toBe('completed');
  });
});

describe('the pattern scan as the run\'s result (wave 3)', () => {
  const telemetry = { version: 1 as const, stageDurationsMs: {}, providerRoundTrips: 0, toolCalls: 0, sqlExecutions: 0, repairs: 0, egressReceipts: 0 };
  const receipt = { version: 1, vocabularyFingerprint: 'x', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {} } as never;
  const investigation = { version: 1 as const, programs: [], queries: [], budget: { statementsCap: 20, statementsUsed: 0, aiCalls: 0 }, contextSources: [] };
  const base = { version: 1 as const, program: 'pattern' as const, checks: [], outcome: { label: 'churned', rowsLabel: 'customers', kind: 'event' as const }, filters: '[]', findings: [] };

  it('which requests it answers: the one Ask routed, or a pattern question asked in Research; never a "why" or a forecast', () => {
    expect(patternRequestFor({ question: 'x', workspaceContext: { askAnalysis: { kind: 'pattern' } } })).toBe(true);
    expect(patternRequestFor({ question: 'What goes with churn?' })).toBe(true);
    expect(patternRequestFor({ question: 'Why do customers churn?' })).toBe(false);
    expect(patternRequestFor({ question: 'What will churn be next month?' })).toBe(false);
    expect(patternRequestFor({ question: 'What goes with churn?', workspaceContext: { askAnalysis: { kind: 'where_changed' } } })).toBe(false);
  });

  it('found: "Pattern, not proven cause" with its fixed sentence and the counts, never certified', () => {
    const analysis = {
      ...base, trust: 'governed' as const,
      line: { id: 'pattern_not_cause' as const, words: 'Pattern, not proven cause', sentence: 'This is a pattern in the data, not proof that one causes the other.' },
      scanned: { tested: 23, standOut: 1, reported: 1, dimensions: 3, falseDiscoveryRate: 0.05 },
      findings: [{ words: 'Billing plan is monthly', ratePct: 12.8, otherRatePct: 4.6, ratio: 2.8, low: 2.3, high: 3.3, rows: 2932, events: 374, direction: 'higher', text: 'x' }],
      text: 'Overall, 515 of 6,000 customers had churned (8.6%). Of 23 segments of customers tested by Billing plan, Channel and Region, alone and together, 1 stands out after correcting for the number tested (a 5% false discovery rate).',
    };
    const result = patternOutcomeResult({ runId: 'r', outcome: { kind: 'pattern', analysis, receipt: investigation }, receipt, telemetry, startedAt: 0 });
    expect(result).toMatchObject({ status: 'completed', trustState: 'governed', resolvedRoute: 'research' });
    expect(result.answer).toBe(`${analysis.text}\n\nThis is a pattern in the data, not proof that one causes the other.`);
    expect(result.evaluations?.find((evaluation) => evaluation.id === 'pattern-line')?.message).toMatch(/^23 segments tested; 1 stand out after correcting for the number tested \(a 5% false discovery rate\)\.$/);
    expect(JSON.stringify(result)).not.toMatch(/certif/i);
  });

  it('nothing stands out: Not in this data, with the scan\'s own words', () => {
    const text = 'Nothing stands out: after correcting for the 23 segments of customers tested by Billing plan, no segment\'s churned rate is clearly different from the rate of others.';
    const analysis = { ...base, trust: 'governed' as const, nothingStandsOut: true, refused: { reason: 'nothing_stands_out', message: text }, withheld: text, text };
    const result = patternOutcomeResult({ runId: 'r', outcome: { kind: 'pattern', analysis, receipt: investigation }, receipt, telemetry, startedAt: 0 });
    expect(result).toMatchObject({ status: 'blocked', trustState: 'blocked', answer: text });
    expect(result.artifacts?.[0]).toMatchObject({ title: 'Not in this data', payload: { gap: { kind: 'not_modeled' } } });
  });
});
