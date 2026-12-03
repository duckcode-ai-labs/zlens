import { describe, expect, it } from 'vitest';
import type { AgentRouteExecutorResult, AgentRunRequest } from '@zlens/agent';
import { ANALYSIS_FOLLOW_UPS, answerHasTimeField, notInThisDataResult, routeAskPatternQuestion, routeAskSeriesQuestion, routeAskWhyToBreakdown, withAnalysisFollowUps } from './advanced-analytics-ask.js';

/** A question from the Ask page, which sends the stakeholder audience. */
const request = (question: string, requestedMode?: AgentRunRequest['requestedMode'], extra: Partial<AgentRunRequest> = {}) => ({ question, audience: 'stakeholder', ...(requestedMode ? { requestedMode } : {}), ...extra }) as AgentRunRequest;

const answered = (intent: Record<string, unknown>, extra: Partial<AgentRouteExecutorResult> = {}): AgentRouteExecutorResult => ({
  summary: 'x', answer: 'x', status: 'completed', trustState: 'governed', resolvedRoute: 'semantic_answer',
  artifacts: [{ id: 'a', kind: 'answer', title: 'Answer from Metrics', trustState: 'governed', payload: { askIntentV1: { kind: 'analytics', ...intent } } }],
  nextActions: [{ id: 'create-block', label: 'Save as saved query', route: 'dql_block_draft' }, { id: 'research-gap', label: 'Research deeper', route: 'research' }],
  ...extra,
} as AgentRouteExecutorResult);

describe('"why" inside Ask: routing (called only with the advancedAnalytics switch on)', () => {
  it('sends a "why did it change" question in Ask to the breakdown, and records why', () => {
    for (const mode of [undefined, 'auto', 'ask'] as const) {
      const routed = request('Why did revenue fall in November?', mode, { workspaceContext: { surface: 'ask' } });
      expect(routeAskWhyToBreakdown(routed)?.kind).toBe('where_changed');
      expect(routed.requestedMode).toBe('research');
      expect(routed.workspaceContext).toMatchObject({ surface: 'ask', askAnalysis: { kind: 'where_changed' } });
    }
  });

  it('leaves other modes, other questions, causes and "what if" where they are', () => {
    for (const [question, mode] of [
      ['Why did revenue fall in November?', 'sql'],
      ['Why did revenue fall in November?', 'research'],
      ['Revenue by month', 'ask'],
      ['Did the price increase cause churn?', 'ask'],
      ['What happens if we raise prices?', 'ask'],
    ] as const) {
      const untouched = request(question, mode);
      expect(routeAskWhyToBreakdown(untouched)).toBeUndefined();
      expect(untouched.requestedMode).toBe(mode);
    }
  });

  it('leaves the Notebook\'s analyst assistant alone: "why does this query fail?" is about SQL', () => {
    for (const audience of ['analyst', undefined] as const) {
      const notebook = request('Why does this query fail?', 'auto', { audience });
      expect(routeAskWhyToBreakdown(notebook)).toBeUndefined();
      expect(notebook.requestedMode).toBe('auto');
      expect(notInThisDataResult('run-1', request('Did the price increase cause churn?', 'auto', { audience }))).toBeUndefined();
    }
  });

  it('reads a clarification by the question it clarifies', () => {
    const continuation = request('Net revenue', 'ask', { clarificationSourceQuestion: 'Why did it fall last month?' });
    expect(routeAskWhyToBreakdown(continuation)?.kind).toBe('where_changed');
  });
});

describe('Not in this data for a cause or a price-change "what if"', () => {
  it('answers a cause question with what the data would need, and runs nothing', () => {
    const result = notInThisDataResult('run-1', request('Did the price increase cause churn?', 'ask'))!;
    expect(result).toMatchObject({ status: 'blocked', trustState: 'blocked', resolvedRoute: 'generated_answer', answerRefusalCode: 'modeling_gap' });
    expect(result.answer).toBe('This asks whether one thing caused another. To show a cause, the data would need a controlled test, such as an experiment where only some customers got the change. ZLens can show where a change is instead: ask why the number changed.');
    // The page's "Not in this data": a blocked answer whose gap is not modeled.
    expect(result.artifacts?.[0]).toMatchObject({ trustState: 'blocked', payload: { kind: 'no_answer', gap: { kind: 'not_modeled' } } });
    expect(result.telemetry).toMatchObject({ providerRoundTrips: 0, sqlExecutions: 0 });
    expect(result.askPipelineReceipt?.dispatches).toEqual([]);
  });

  it('names a price test for a price change', () => {
    expect(notInThisDataResult('run-1', request('What happens to churn if we raise prices 10%?'))?.answer).toMatch(/price test/);
  });

  it('says nothing for any other question or mode', () => {
    expect(notInThisDataResult('run-1', request('Why did revenue fall?', 'ask'))).toBeUndefined();
    expect(notInThisDataResult('run-1', request('Revenue by month', 'ask'))).toBeUndefined();
    expect(notInThisDataResult('run-1', request('Did the price increase cause churn?', 'sql'))).toBeUndefined();
  });
});

describe('the follow-ups an answered number offers', () => {
  it('offers "Why did it change?", "Is this unusual?" and "What\'s next?" (Phase 2 wired the last two)', () => {
    expect(ANALYSIS_FOLLOW_UPS.map((followUp) => followUp.label)).toEqual(['Why did it change?', 'Is this unusual?', "What's next?"]);
    expect(ANALYSIS_FOLLOW_UPS.map((followUp) => followUp.engine)).toEqual(['breakdown', 'unusual', 'forecast']);
  });

  it('adds it first to a number with a time field: a window, a time grouping or a date column', () => {
    const windowed = withAnalysisFollowUps(answered({ measures: [{ ref: 'metric:orders.revenue' }], groupBy: [], time: { ref: 'dimension:orders.ordered_at', window: { start: '2025-08-01', end: '2025-09-01' } } }));
    expect(windowed.nextActions?.map((action) => action.id)).toEqual(['why-did-it-change', 'is-this-unusual', 'whats-next', 'create-block', 'research-gap']);
    expect(windowed.nextActions?.slice(1, 3)).toEqual([
      { id: 'is-this-unusual', label: 'Is this unusual?', route: 'research' },
      { id: 'whats-next', label: "What's next?", route: 'research' },
    ]);
    expect(windowed.nextActions?.[0]).toEqual({ id: 'why-did-it-change', label: 'Why did it change?', route: 'research' });
    expect(answerHasTimeField(answered({ measures: [{ ref: 'metric:orders.revenue' }], groupBy: [{ ref: 'dimension:orders.ordered_at', role: 'time', grain: 'month' }] }))).toBe(true);
    expect(answerHasTimeField(answered({ measures: [{ ref: 'block:monthly_revenue' }], groupBy: [] }, { result: { columns: ['month'], rows: [], rowCount: 0, columnsMeta: [{ name: 'month', kind: 'date' }] } as never }))).toBe(true);
  });

  it('offers them on Ask, not in the Notebook\'s assistant', () => {
    const timed = answered({ measures: [{ ref: 'metric:orders.revenue' }], time: { ref: 'dimension:orders.ordered_at' } });
    expect(withAnalysisFollowUps(timed, { audience: 'stakeholder' }).nextActions?.[0]?.id).toBe('why-did-it-change');
    expect(withAnalysisFollowUps(timed, { audience: 'analyst' })).toBe(timed);
  });

  it('leaves a number with no time field, a refusal, and an answer twice offered alone', () => {
    const plain = answered({ measures: [{ ref: 'metric:orders.revenue' }], groupBy: [{ ref: 'dimension:orders.region', role: 'categorical' }] });
    expect(withAnalysisFollowUps(plain)).toBe(plain);
    const blocked = answered({ measures: [{ ref: 'metric:orders.revenue' }], time: { ref: 'dimension:orders.ordered_at' } }, { status: 'blocked' });
    expect(withAnalysisFollowUps(blocked)).toBe(blocked);
    const once = withAnalysisFollowUps(answered({ measures: [{ ref: 'metric:orders.revenue' }], time: { ref: 'dimension:orders.ordered_at' } }));
    expect(withAnalysisFollowUps(once).nextActions?.filter((action) => action.id === 'why-did-it-change')).toHaveLength(1);
  });
});

describe('forecast, "is this unusual" and "since when" inside Ask: routing (Phase 2, called only with the switch on)', () => {
  it('sends a forecast, an "unusual" or a "since when" question in Ask to the series programs, and records which', () => {
    for (const [question, kind] of [
      ['What will revenue be next month?', 'forecast'],
      ['What does next quarter look like?', 'forecast'],
      ['Is this unusual?', 'unusual'],
      ['Since when has revenue been lower?', 'since_when'],
    ] as const) {
      const routed = request(question, 'ask', { workspaceContext: { surface: 'ask' } });
      expect(routeAskSeriesQuestion(routed)?.kind).toBe(kind);
      expect(routed.requestedMode).toBe('research');
      expect(routed.workspaceContext).toMatchObject({ surface: 'ask', askAnalysis: { kind } });
    }
  });

  it('leaves a "why", a cause, a "what if", a prediction about people, other modes and the Notebook\'s assistant where they are', () => {
    for (const question of ['Why did revenue fall in November?', 'Did the promotion cause revenue to rise?', 'What will revenue be next month if we raise prices?', 'Which customers are likely to churn next quarter?', 'revenue by month']) {
      const untouched = request(question, 'ask');
      expect(routeAskSeriesQuestion(untouched)).toBeUndefined();
      expect(untouched.requestedMode).toBe('ask');
    }
    const research = request('What will revenue be next month?', 'research');
    expect(routeAskSeriesQuestion(research)).toBeUndefined();
    const notebook = { question: 'What will revenue be next month?', requestedMode: 'ask', audience: 'analyst' } as AgentRunRequest;
    expect(routeAskSeriesQuestion(notebook)).toBeUndefined();
    expect(notebook.requestedMode).toBe('ask');
  });
});

describe('pattern questions inside Ask: routing (wave 3, called only with the switch on)', () => {
  it('sends "what goes with churn" and "which customers cancel more often" to the pattern scan, and records it', () => {
    for (const question of ['What goes with churn?', 'Which customers cancel more often?', 'What do churned customers have in common?']) {
      const routed = request(question, 'ask', { workspaceContext: { surface: 'ask' } });
      expect(routeAskPatternQuestion(routed)?.kind, question).toBe('pattern');
      expect(routed.requestedMode).toBe('research');
      expect(routed.workspaceContext).toMatchObject({ surface: 'ask', askAnalysis: { kind: 'pattern' } });
    }
  });

  it('leaves a cause, a "why", a forecast, a prediction, other modes and the Notebook\'s assistant where they are', () => {
    for (const question of ['Does the monthly plan cause churn?', 'Why do customers churn?', 'What will churn be next month?', 'Which customers will churn next quarter?', 'revenue by month']) {
      const untouched = request(question, 'ask');
      expect(routeAskPatternQuestion(untouched), question).toBeUndefined();
      expect(untouched.requestedMode).toBe('ask');
    }
    expect(routeAskPatternQuestion(request('What goes with churn?', 'research'))).toBeUndefined();
    const notebook = { question: 'What goes with churn?', requestedMode: 'ask', audience: 'analyst' } as AgentRunRequest;
    expect(routeAskPatternQuestion(notebook)).toBeUndefined();
  });
});
