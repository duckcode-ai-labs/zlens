/**
 * "WHY" INSIDE ASK (advanced analytics Phase 1, decision D7). The new answers,
 * on in both versions since 4 Dec 2026: every function here is called only when
 * the server's gate for them is on (`analysisAnswersEnabled`,
 * advanced-analytics.ts). With the test override off, Ask declines "why" and
 * offers Research, exactly as before.
 *
 * - A "why did it change" question in Ask runs as the Research breakdown, in
 *   the same thread, with Research's time budget: the answer comes back inline
 *   with both label lines. Long runs keep Ask's own stream and its reconnect by
 *   run id after a proxy cuts a quiet connection (the Snowflake ingress cuts at
 *   90 s; see `streamAgentRunResponse` on the page).
 * - A question about a cause, or "what if we change the price", is answered
 *   "Not in this data", with one line on what the data would need. No model
 *   reads it and nothing runs.
 * - An answered number with a time field offers the follow-ups "Why did it
 *   change?", "Is this unusual?" and "What's next?", each only where Research
 *   can read that answer's own reading over periods (B19).
 * - A pattern question ("what goes with churn?") runs as the pattern scan (wave 3, `routeAskPatternQuestion`).
 * - A forecast, "is this unusual" or "since when" question in Ask (Phase 2)
 *   runs as the series programs over the metric's own history, in the same
 *   thread, with Research's time budget (`routeAskSeriesQuestion`). With the
 *   switch off, Ask refuses a forecast exactly as before.
 */
import {
  classifyAnalysisQuestion,
  classifyPatternQuestion,
  classifySeriesQuestion,
  notInThisDataText,
  planInvestigationFrame,
  type AgentRouteExecutorResult,
  type AnalyticalIntentV1,
  type AgentRunNextAction,
  type AgentRunRequest,
  type AnalysisQuestionV1,
  type PipelineReceipt,
  type PatternQuestionV1,
  type SeriesQuestionV1,
  type VocabularyIndex,
} from '@zlens/agent';

/** A follow-up an answered number offers, and the engine that answers it. */
export interface AnalysisFollowUp {
  id: string;
  label: string;
  engine: 'breakdown' | 'unusual' | 'forecast';
}

/**
 * The follow-ups an answered number with a time field offers. The page's ANALYSIS_FOLLOW_UP_QUESTIONS (same ids)
 * says how each one runs: in Research, starting from the answer it follows.
 */
export const ANALYSIS_FOLLOW_UPS: readonly AnalysisFollowUp[] = [
  { id: 'why-did-it-change', label: 'Why did it change?', engine: 'breakdown' },
  { id: 'is-this-unusual', label: 'Is this unusual?', engine: 'unusual' },
  { id: 'whats-next', label: "What's next?", engine: 'forecast' },
];

const ORDINARY_ASK = new Set<string | undefined>([undefined, 'auto', 'ask']);

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

/**
 * Whether a request is an ordinary question on Ask (the stakeholder surfaces: Ask, Apps, chat), not Research, SQL,
 * a block, an App build or modeling, and not the Notebook's analyst assistant, where "why does this query fail?" is
 * about SQL, not a number.
 */
export function isOrdinaryAsk(request: Pick<AgentRunRequest, 'requestedMode' | 'audience'>): boolean {
  return ORDINARY_ASK.has(request.requestedMode) && request.audience === 'stakeholder';
}

/**
 * Route a "why did it change" question in Ask to the breakdown: the request
 * becomes a Research request before its time budget is set, and records why.
 * Returns the classification it acted on, or undefined when nothing changed.
 */
export function routeAskWhyToBreakdown(request: AgentRunRequest): AnalysisQuestionV1 | undefined {
  if (!isOrdinaryAsk(request)) return undefined;
  // A clarification answers an earlier question: the earlier question decides.
  const question = request.clarificationSourceQuestion ?? request.question;
  const classified = classifyAnalysisQuestion(question);
  if (classified.kind !== 'where_changed') return undefined;
  request.requestedMode = 'research';
  request.workspaceContext = { ...(request.workspaceContext ?? {}), askAnalysis: { kind: classified.kind, ...(classified.matched ? { matched: classified.matched } : {}) } };
  return classified;
}

/**
 * Route a forecast, "is this unusual" or "since when" question in Ask to the series programs (Phase 2): the request
 * becomes a Research request before its time budget is set, and records which program it asks for. A question about
 * a cause or a "what if" stays Not in this data, and a "why" question stays the breakdown. Returns the classification
 * it acted on, or undefined when nothing changed.
 */
export function routeAskSeriesQuestion(request: AgentRunRequest): SeriesQuestionV1 | undefined {
  if (!isOrdinaryAsk(request)) return undefined;
  const question = request.clarificationSourceQuestion ?? request.question;
  if (classifyAnalysisQuestion(question).kind !== 'none') return undefined;
  const classified = classifySeriesQuestion(question);
  if (classified.kind === 'none') return undefined;
  request.requestedMode = 'research';
  request.workspaceContext = { ...(request.workspaceContext ?? {}), askAnalysis: { kind: classified.kind, ...(classified.matched ? { matched: classified.matched } : {}) } };
  return classified;
}

/**
 * Route a pattern question in Ask ("what goes with churn", "which customers cancel more often") to the pattern scan
 * (wave 3): the request becomes a Research request before its time budget is set, and records it. A cause or a "what
 * if" stays Not in this data, a "why" stays the breakdown, and a forecast or a prediction about the future is not a
 * pattern. Returns the classification it acted on, or undefined when nothing changed.
 */
export function routeAskPatternQuestion(request: AgentRunRequest): PatternQuestionV1 | undefined {
  if (!isOrdinaryAsk(request)) return undefined;
  const question = request.clarificationSourceQuestion ?? request.question;
  if (classifyAnalysisQuestion(question).kind !== 'none' || classifySeriesQuestion(question).kind !== 'none') return undefined;
  const classified = classifyPatternQuestion(question);
  if (classified.kind !== 'pattern') return undefined;
  request.requestedMode = 'research';
  request.workspaceContext = { ...(request.workspaceContext ?? {}), askAnalysis: { kind: 'pattern', ...(classified.matched ? { matched: classified.matched } : {}) } };
  return classified;
}

/**
 * "Not in this data" for a question about a cause or a price-change "what
 * if": the data cannot prove one, so nothing runs. Undefined for any other
 * question.
 */
export function notInThisDataResult(runId: string, request: Pick<AgentRunRequest, 'question' | 'requestedMode' | 'audience' | 'clarificationSourceQuestion'>): AgentRouteExecutorResult | undefined {
  if (!isOrdinaryAsk(request)) return undefined;
  const classified = classifyAnalysisQuestion(request.clarificationSourceQuestion ?? request.question);
  const text = notInThisDataText(classified);
  if (!text) return undefined;
  const message = classified.need!;
  // Its own record, as the Ask pipeline keeps one: what was read, and that nothing ran and no model was asked.
  const receipt: PipelineReceipt = {
    version: 1, vocabularyFingerprint: 'not-read', dispatches: [], candidates: [], refusals: [], tiers: [], timings: { total: 0 },
    story: [{
      version: 1, phase: 'read', state: 'done', at: Date.now(),
      title: classified.kind === 'cause' ? 'Read the question as one about a cause' : 'Read the question as one about what a change would do',
      detail: `${message} Nothing was run and no AI model read the question.`,
    }],
  };
  return {
    summary: text,
    answer: text,
    status: 'blocked',
    trustState: 'blocked',
    stopReason: 'blocked',
    resolvedRoute: 'generated_answer',
    answerRefusalCode: 'modeling_gap',
    artifacts: [{
      id: `${runId}:gap`,
      kind: 'answer',
      title: 'Not in this data',
      trustState: 'blocked',
      payload: { kind: 'no_answer', text, answer: text, gap: { kind: 'not_modeled', message, nearest: [] }, analysisQuestion: classified },
    }],
    evaluations: [{
      id: 'analysis-question', label: 'What the data can show', passed: false, severity: 'info',
      message: classified.kind === 'cause'
        ? 'The question asks whether one thing caused another; recorded data shows where a change is, not its cause.'
        : 'The question asks what a change would do; recorded data holds no test of that change.',
    }],
    nextActions: [],
    telemetry: { version: 1, stageDurationsMs: { total: 0 }, providerRoundTrips: 0, toolCalls: 0, sqlExecutions: 0, repairs: 0, egressReceipts: 0 },
    askPipelineReceipt: receipt,
  };
}

/** The reading an answer settled, when it has one. */
function answeredIntent(result: AgentRouteExecutorResult): Record<string, unknown> | undefined {
  for (const artifact of result.artifacts ?? []) {
    const intent = recordOf(recordOf(artifact.payload)?.askIntentV1);
    if (intent?.kind === 'analytics') return intent;
  }
  return undefined;
}

/** Whether an answer is a number with a time field: a measure, and a time window, a time grouping or a date column. */
export function answerHasTimeField(result: AgentRouteExecutorResult): boolean {
  if (result.status !== 'completed') return false;
  if (result.resolvedRoute !== 'certified_answer' && result.resolvedRoute !== 'semantic_answer' && result.resolvedRoute !== 'generated_answer') return false;
  const intent = answeredIntent(result);
  if (!intent || !Array.isArray(intent.measures) || intent.measures.length === 0) return false;
  const time = recordOf(intent.time);
  if (typeof time?.ref === 'string' || recordOf(time?.window)) return true;
  if (Array.isArray(intent.groupBy) && intent.groupBy.some((group) => recordOf(group)?.role === 'time')) return true;
  const meta = recordOf(result.result)?.columnsMeta;
  return Array.isArray(meta) && meta.some((column) => recordOf(column)?.kind === 'date');
}

/** The follow-ups that read the answer over a date field: a check against its history and a forecast. */
const SERIES_FOLLOW_UPS: ReadonlySet<string> = new Set(['is-this-unusual', 'whats-next']);

/** Every field a reading names: its measures, what each one divides or keeps, its groupings, its filters and its date field. */
function readingRefs(reading: AnalyticalIntentV1): string[] {
  const refs: string[] = [];
  for (const measure of reading.measures) {
    refs.push(measure.ref);
    if (measure.derived) refs.push(measure.derived.numerator, measure.derived.denominator);
    for (const predicate of measure.scope ?? []) refs.push(predicate.ref);
  }
  for (const group of reading.groupBy) refs.push(group.ref);
  for (const predicate of reading.filters) refs.push(predicate.ref);
  if (reading.time?.ref) refs.push(reading.time.ref);
  return refs;
}

/**
 * The analysis follow-ups this answer's own reading cannot run (B19), by the ids of ANALYSIS_FOLLOW_UPS. Each one
 * starts from the reading the answer settled, so the check asks Research's own frame planner
 * (`planInvestigationFrame`) about that reading, as B13 asks the driver analysis about an App tile. Nothing runs.
 *
 * - The planner finds no period to read: none of the three can run. A certified saved query whose reading has no
 *   date field is one (its rows may carry dates, but the reading does not say which field they come from).
 * - The planner finds only a season or a year field: "Why did it change?" compares those periods, while "Is this
 *   unusual?" and "What's next?" read a date field and cannot run.
 *
 * Undefined when the check cannot be made, and then all three are offered as before: no vocabulary, or a field of
 * the reading the vocabulary does not hold.
 */
export function analysisFollowUpsNotOffered(result: AgentRouteExecutorResult, vocabulary: VocabularyIndex | undefined): ReadonlySet<string> | undefined {
  const settled = answeredIntent(result);
  if (!vocabulary || !settled) return undefined;
  const reading = { groupBy: [], filters: [], display: [], unresolved: [], provenance: {}, ...settled } as unknown as AnalyticalIntentV1;
  try {
    if (readingRefs(reading).some((ref) => !(vocabulary.get(ref) ?? vocabulary.resolve(ref)))) return undefined;
    const planned = planInvestigationFrame({ reading, vocabulary, lane: 'governed' });
    if (planned.status === 'not_investigable') return new Set(ANALYSIS_FOLLOW_UPS.map((followUp) => followUp.id));
    if (planned.status === 'planned' && planned.plan.periodAxis) return SERIES_FOLLOW_UPS;
    return new Set();
  } catch {
    return undefined;
  }
}

/**
 * The answer with its analysis follow-ups, first among its next actions (on Ask, not the Notebook's assistant). With
 * the project's vocabulary, a follow-up the answer's own reading cannot run is not offered (B19).
 */
export function withAnalysisFollowUps(result: AgentRouteExecutorResult, request?: Pick<AgentRunRequest, 'audience'>, vocabulary?: VocabularyIndex): AgentRouteExecutorResult {
  if (!offersAnalysisFollowUps(result, request)) return result;
  const notOffered = analysisFollowUpsNotOffered(result, vocabulary);
  const existing = result.nextActions ?? [];
  const followUps: AgentRunNextAction[] = ANALYSIS_FOLLOW_UPS
    .filter((followUp) => !notOffered?.has(followUp.id) && !existing.some((action) => action.id === followUp.id))
    .map((followUp) => ({ id: followUp.id, label: followUp.label, route: 'research' as const }));
  return followUps.length ? { ...result, nextActions: [...followUps, ...existing] } : result;
}

/** Whether the answer is one that offers the analysis follow-ups at all: an answered number with a time field, on Ask. */
export function offersAnalysisFollowUps(result: AgentRouteExecutorResult, request?: Pick<AgentRunRequest, 'audience'>): boolean {
  return (!request || request.audience === 'stakeholder') && answerHasTimeField(result);
}
