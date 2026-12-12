/**
 * RESEARCH AS AN INVESTIGATION. The route opens one request's Ask context,
 * frames the change from the question (or from the answer being investigated),
 * and runs every query of the investigation as a settled reading through the
 * same pipeline as Ask. The run keeps one receipt: the reading, Research's own
 * story, and a pipeline receipt per query.
 */
import { breakdownWordingProblems } from '@zlens/core';
import {
  ASK_NARRATION_SYSTEM_PROMPT,
  classifyAnalysisQuestion,
  classifyPatternQuestion,
  classifySeriesQuestion,
  patternAnswerText,
  runPatternInvestigation,
  type PatternInvestigationOutcome,
  forecastLedgerEntries,
  forecastTrackRecord,
  runSeriesInvestigation,
  seriesAnswerText,
  type ForecastLedgerEntryV1,
  type ForecastRecipeStatusV1,
  type InvestigationQueryV1,
  type InvestigationReceiptV1,
  type InvestigationRuntime,
  type SeriesAnswerV1,
  type SeriesFrameV1,
  type SeriesInvestigationOutcome,
  type SeriesRequestV1,
  breakdownAnswer,
  breakdownAnswerText,
  breakdownRecipeStatus,
  certifiedBreakdownChecks,
  incompletePeriodAnswerText,
  matchesCertifiedAnswer,
  signedFindingLine,
  dayWords,
  readerTimeZone,
  renderAskNarrationBrief,
  runInvestigation,
  verifyAskNarration,
  type AgentRouteExecutor,
  type AgentRouteExecutorResult,
  type AgentRun,
  type AgentRunArtifact,
  type AgentRunEvaluation,
  type AgentRunNextAction,
  type AgentRunRequest,
  type AnalyticalIntentV1,
  type AskStoryStepV1,
  type BreakdownRecipeRefV1,
  type InvestigationFrameV1,
  type SignedFindingStatusV1,
  type InvestigationContextSource,
  type InvestigationFrameSource,
  type InvestigationReportV1,
  type PipelineOutcome,
  type PipelineReceipt,
} from '@zlens/agent';
import { toExecutorResult, type AskPipelineHost, type AskRequestScope } from '../ask-pipeline-host/host.js';
import { joinableRelations, modelingRelationshipEdges } from '../ask-pipeline-host/join-relationships.js';

/**
 * What the reader is told when Research reads the question. Ask declines to
 * compute a cause; Research investigates it, so the reading is what can be
 * measured, never an empty reading because the question asks why.
 */
export const RESEARCH_READING_GUIDANCE = [
  'THIS QUESTION IS BEING INVESTIGATED BY RESEARCH. Research compares the periods and looks for what drove the change itself, so a why, what-drove or what-changed question is never a reason to leave the measure out.',
  'Read what can be measured: the measure the question names (a metric, or a numeric column with its aggregation when no metric declares it), the period it names as `time.window`, and the restrictions it states.',
  'Name the LEVEL the question asks about (revenue, orders, points scored), never a metric that is itself a change, a growth rate or a running total (revenue_growth_mom, cumulative_revenue): Research compares the periods itself, so a growth metric would be compared as if it were a level.',
  'Put the causal words ("why", "what drove", "what changed") in `unresolved` with material=false and no options.',
].join(' ');

/**
 * What the reader is told when a forecast, "is this unusual" or "since when" question is read for the series programs
 * (advanced analytics, the new answers). ZLens measures the metric over its history and computes the rest.
 */
export const SERIES_READING_GUIDANCE = [
  'THIS QUESTION ASKS ABOUT ONE METRIC OVER TIME: a forecast, whether a value is unusual for its history, or since when its level changed. ZLens measures the metric over its own history and computes the forecast or the check itself, so the question is never a reason to leave the measure out.',
  'Read what can be measured: the measure the question names (a metric, or a numeric column with its aggregation when no metric declares it), its date field as `time.ref`, and the restrictions it states.',
  'Name the LEVEL the question asks about (revenue, orders), never a metric that is itself a change, a growth rate or a running total.',
  'A future period ("next month", "next quarter") is not in the data: leave it out of `time.window`. A past period the question names ("was November unusual") goes in `time.window`.',
  'Put the forecasting or comparing words ("what will", "next quarter", "unusual", "since when") in `unresolved` with material=false and no options.',
].join(' ');

/**
 * What the reader is told when a pattern question is read for the pattern scan (advanced analytics, wave 3). ZLens
 * chooses the segments and counts them itself; the reading names only the outcome and the population.
 */
export const PATTERN_READING_GUIDANCE = [
  'THIS QUESTION ASKS WHICH SEGMENTS HAVE A DIFFERENT RATE OF AN OUTCOME ("what goes with churn", "which customers cancel more often"). ZLens chooses the segments, counts them and corrects for how many it tests, so do not group by anything.',
  'Read the outcome as one of: a rate metric whose two parts are counts (converted sessions over sessions), or a count of the rows (customers, orders) with a filter `is_true` on the yes-or-no field that marks the outcome (cancelled, churned, is drink order), or, when no such field exists, a count of the rows with one filter `gt`, `gte`, `lt` or `lte` on the number that marks it (a discount amount above 0).',
  'Keep the restrictions the question states and the period it names as `time.window`.',
  'Put the comparing words ("more often", "goes with", "have in common") in `unresolved` with material=false and no options.',
].join(' ');

/** Held back at the end of the run for the report and persistence. */
export const INVESTIGATION_FINALIZE_RESERVE_MS = 15_000;
/** Without a run budget (tests, embeddings), the investigation's own soft deadline. */
export const INVESTIGATION_SOFT_DEADLINE_MS = 150_000;
/** The AI is asked to word the summary only with at least this much time left. */
export const NARRATION_MIN_REMAINING_MS = 30_000;

/**
 * The AI's wording of the summary, asked only when the reader opted in for
 * this run. It sees the computed facts, never rows, and its text is used only
 * when every number in it is one of those facts; otherwise the summary written
 * from the figures stands. There is no second try.
 */
async function narrateInvestigation(scope: Pick<AskRequestScope, 'dispatch'>, question: string, report: InvestigationReportV1, onStep: (step: AskStoryStepV1) => void, options: { breakdownWording?: boolean } = {}): Promise<{ text: string; verified: true } | undefined> {
  const started = Date.now();
  let reply: string;
  try {
    reply = await scope.dispatch('research_narrate', [
      { role: 'system', content: ASK_NARRATION_SYSTEM_PROMPT },
      { role: 'user', content: renderAskNarrationBrief({ question, factSet: report.facts }) },
    ]);
  } catch (error) {
    onStep({ version: 1, phase: 'report', title: 'Kept the summary written from the figures', state: 'missed', at: Date.now(), ms: Date.now() - started, detail: `The AI wording could not be requested: ${error instanceof Error ? error.message : String(error)}`.slice(0, 600) });
    return undefined;
  }
  const text = reply.trim();
  const verification = verifyAskNarration({ text, factSet: report.facts });
  if (!verification.ok) {
    const why = [...verification.failures, ...(verification.unverified.length ? [`numbers not in the figures: ${verification.unverified.join(', ')}`] : [])].join('; ');
    onStep({ version: 1, phase: 'report', title: 'Kept the summary written from the figures', state: 'missed', at: Date.now(), ms: Date.now() - started, detail: `The AI wording was not used (${why}).` });
    return undefined;
  }
  // Advanced analytics: a breakdown says where a change is, never what caused it (the wording guard).
  const causeWords = options.breakdownWording ? breakdownWordingProblems(text) : [];
  if (causeWords.length) {
    onStep({ version: 1, phase: 'report', title: 'Kept the summary written from the figures', state: 'missed', at: Date.now(), ms: Date.now() - started, detail: `The AI wording was not used: a breakdown says where the change is, and the wording named a cause (${causeWords.join(', ')}).` });
    return undefined;
  }
  onStep({ version: 1, phase: 'report', title: 'The AI worded the summary; every number in it was checked', state: 'done', at: Date.now(), ms: Date.now() - started });
  return { text, verified: true };
}

export interface InvestigationExecutorDeps {
  host: Pick<AskPipelineHost, 'openScope'>;
  /** A stored run of this project, by id. */
  loadRun(runId: string): Promise<AgentRun | null | undefined>;
  /** Outside context for this run (e.g. the person's knowledge sources); a function decides per run. */
  contextSources?: InvestigationContextSource[] | ((context: Parameters<AgentRouteExecutor>[0]) => InvestigationContextSource[] | undefined);
  /**
   * RFC 0010 HH-5: whether this run's computed facts (figures, driver members) may reach the model that words the
   * summary. The run's own opt-in asks for the wording; this decides whether it may have it (the privacy boundary,
   * the project's row-egress switch). Without it, the run's opt-in alone decides, as before.
   */
  narrationMayCarryValues?(request: Parameters<AgentRouteExecutor>[0]['request']): boolean | Promise<boolean>;
  /**
   * The gate for the new answers (`analysisAnswersEnabled` in advanced-analytics.ts; both versions). On: a report says
   * what it proves (the second label line, its checks, "spread out"), its first label follows where its figures
   * came from, and AI wording that names a cause is not used. Off: exactly as before.
   */
  advancedAnalytics?: boolean;
  /**
   * With the switch on: the breakdown recipe a person approved for a metric, and the finding a person signed for
   * the same metric and periods. An approved recipe decides the dimensions; Certified needs it (decision D3).
   */
  analysisRecords?: {
    recipeFor(metricRef: string): BreakdownRecipeRefV1 | undefined;
    signedFindingFor(frame: InvestigationFrameV1): (SignedFindingStatusV1 & { figures: { current: string; prior: string } }) | undefined;
    /** The forecast recipe a person approved for a metric (Phase 2). It never makes a forecast Certified. */
    forecastRecipeFor?(metricRef: string): ApprovedForecastRecipe | undefined;
  };
  /**
   * With the switch on: the forecast ledger. Every forecast given is kept, and a later answer about the same series
   * scores the earlier ones against what happened (its track record).
   */
  forecastLedger?: {
    entries(): ForecastLedgerEntryV1[];
    record(entries: ForecastLedgerEntryV1[]): void;
  };
  now?: () => Date;
}

/** An approved forecast recipe, as the executor compares it with the forecast it just gave. */
export interface ApprovedForecastRecipe {
  /** `changed`: the file was edited after it was approved. */
  state: 'approved' | 'changed';
  grain: string;
  horizon: number;
  method: string;
  methodLabel?: string;
  level: number;
  filters: string;
  by?: string;
  byName?: string;
  at?: string;
}

const SERIES_KINDS = new Set(['forecast', 'unusual', 'since_when']);

/**
 * Whether a request asks for the pattern scan (advanced analytics only): Ask routed it there, or, asked in Research
 * directly, its words ask what goes with an outcome. A "why", a cause, a "what if" and a series question are not.
 */
export function patternRequestFor(request: Pick<AgentRunRequest, 'question' | 'clarificationSourceQuestion' | 'workspaceContext'>): boolean {
  const asked = recordOf(request.workspaceContext?.askAnalysis)?.kind;
  if (asked === 'pattern') return true;
  if (typeof asked === 'string') return false;
  const question = request.clarificationSourceQuestion ?? request.question;
  return classifyAnalysisQuestion(question).kind === 'none' && classifySeriesQuestion(question).kind === 'none' && classifyPatternQuestion(question).kind === 'pattern';
}

/**
 * The series program a request asks for (advanced analytics only): the one Ask routed it to, or, asked in Research
 * directly, the one its words name. A "why" question stays the breakdown. Undefined for every other request.
 */
export function seriesRequestFor(request: Pick<AgentRunRequest, 'question' | 'clarificationSourceQuestion' | 'workspaceContext'>): SeriesRequestV1 | undefined {
  const question = request.clarificationSourceQuestion ?? request.question;
  const asked = recordOf(request.workspaceContext?.askAnalysis)?.kind;
  if (asked === 'where_changed') return undefined;
  const words = classifySeriesQuestion(question);
  if (typeof asked === 'string' && SERIES_KINDS.has(asked)) return { ...words, kind: asked as SeriesRequestV1['kind'] };
  if (words.kind === 'none' || classifyAnalysisQuestion(question).kind === 'where_changed') return undefined;
  return { ...words, kind: words.kind };
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

const isAnalyticsIntent = (value: unknown): value is AnalyticalIntentV1 => {
  const intent = recordOf(value);
  return intent?.kind === 'analytics' && Array.isArray(intent.measures) && intent.measures.length > 0;
};

/**
 * The reading an earlier answer settled, when that run finished with one. Only
 * the server's stored run counts: whatever SQL or rows the client sends along
 * with "Research deeper" are never read.
 */
export function investigationSourceIntent(run: AgentRun): AnalyticalIntentV1 | undefined {
  if (run.status !== 'completed' && run.status !== 'needs_review') return undefined;
  for (const artifact of run.artifacts) {
    const intent = recordOf(artifact.payload)?.askIntentV1;
    if (isAnalyticsIntent(intent)) return intent;
  }
  const receipted = run.diagnosticReceiptV9?.intent;
  return isAnalyticsIntent(receipted) ? receipted : undefined;
}

/** One query's own deadline: room for a draft and a warehouse call, never the whole remaining run. */
const queryDeadlineMs = (remainingMs: number) => Math.max(5_000, Math.min(45_000, remainingMs - 20_000));

export function createInvestigationExecutor(deps: InvestigationExecutorDeps): AgentRouteExecutor {
  return async (context) => {
    const { runId, request, routeDecision, emit } = context;
    const startedAt = Date.now();
    const opened = await deps.host.openScope(context, { route: 'research' });
    if ('blocked' in opened) return opened.blocked;
    const { scope } = opened;
    const contextSources = typeof deps.contextSources === 'function' ? deps.contextSources(context) : deps.contextSources;

    const steps: AskStoryStepV1[] = [];
    const onStep = (step: AskStoryStepV1) => {
      steps.push(step);
      emit({ type: 'executor.started', message: step.title, route: 'research', payload: { askStep: step } });
    };
    const source = await frameSource(deps, request, onStep);
    let reading: PipelineOutcome | undefined;
    const remainingMs = () => (request.runBudget
      ? Math.max(0, request.runBudget.remainingMs() - INVESTIGATION_FINALIZE_RESERVE_MS)
      : Math.max(0, INVESTIGATION_SOFT_DEADLINE_MS - (Date.now() - startedAt)));

    // Advanced analytics: an approved, unchanged recipe decides which dimensions the change is broken down by.
    const records = deps.advancedAnalytics ? deps.analysisRecords : undefined;
    // The reader's zone, for the dates an answer writes ("approved the recipe on 5 Dec 2026"); the page sends it (B4).
    const timeZone = readerTimeZone(request.workspaceContext?.timeZone);
    let recipeApplied = false;
    const approvedRecipe = (metricRef: string) => {
      const recipe = records?.recipeFor(metricRef);
      return recipe?.state === 'certified' && recipe.dimensions.length ? recipe : undefined;
    };
    const applyRecipe = (recipe: BreakdownRecipeRefV1): string[] => {
      if (!recipeApplied) onStep({ version: 1, phase: 'analyze', title: `Broke the change down by the approved recipe: ${recipe.dimensions.map((dimension) => dimension.label).join(', ')}`, state: 'done', at: Date.now() });
      recipeApplied = true;
      return recipe.dimensions.map((dimension) => dimension.ref);
    };
    const runtime: InvestigationRuntime = {
        read: async (question) => { reading = await scope.read(question, { guidance: RESEARCH_READING_GUIDANCE }); return reading; },
        runIntent: (intent, { allowAiSql, fillGaps }) => {
          // Advanced analytics: a snapshot metric (Snowflake NON ADDITIVE BY) is never added up across those dimensions.
          const snapshot = deps.advancedAnalytics ? snapshotRefusal(scope, intent) : undefined;
          return snapshot ? Promise.resolve(snapshot) : scope.runIntent(intent, { allowAiSql, origin: 'research_program', ...(fillGaps === false ? { fillGaps } : {}), deadlineMs: queryDeadlineMs(remainingMs()) });
        },
        vocabulary: () => scope.vocabulary(),
        remainingMs,
        onStep,
        compatibleDimensionRefs: (metricRef) => {
          const recipe = approvedRecipe(metricRef);
          if (recipe) return applyRecipe(recipe);
          // Advanced analytics: the dimensions Snowflake lists for an imported metric are the governed list.
          const listed = deps.advancedAnalytics ? snowflakeValidDimensionRefs(scope, metricRef) : undefined;
          return listed ?? compatibleDimensionRefs(scope, metricRef);
        },
        // The approved recipe on every lane: a metric read from the tables (AI-written SQL) uses it too (test 1, B5).
        approvedDimensionRefs: (metricRef) => {
          const recipe = approvedRecipe(metricRef);
          return recipe ? applyRecipe(recipe) : undefined;
        },
        joinableRelations: (relations) => joinableRelations(modelingRelationshipEdges(scope.manifest()), relations),
        // An approved recipe is the choice: no model picks dimensions over it.
        selectDimensions: (prompt) => (recipeApplied ? Promise.reject(new Error('the approved recipe decides the dimensions')) : scope.dispatch('research_select', [{ role: 'user', content: prompt }])),
        ...(request.signal ? { signal: request.signal } : {}),
        ...(contextSources?.length ? { contextSources } : {}),
        ...(deps.advancedAnalytics ? { advancedAnalytics: true } : {}),
    };

    // The new answers (both versions): a forecast, "is this unusual" or "since when" question is
    // answered by the series programs from the metric's own history, read through the same pipeline.
    const series = deps.advancedAnalytics ? seriesRequestFor(request) : undefined;
    if (series) {
      const seriesOutcome = await runSeriesInvestigation({
        question: request.question,
        request: series,
        source,
        runtime: { ...runtime, read: async (question) => { reading = await scope.read(question, { guidance: SERIES_READING_GUIDANCE, seriesReading: true }); return reading; } },
        ...(deps.now ? { now: deps.now } : {}),
      });
      // A count of one column is shown as the rows it counted (B10): the story's Measures names them.
      const frameIntent = seriesOutcome.kind === 'series' && seriesOutcome.measuredReading
        ? seriesOutcome.measuredReading
        : source.kind === 'run' ? source.intent : reading?.kind === 'reading' ? reading.intent : undefined;
      const seriesReceipt = investigationRootReceipt({ scope, reading, outcome: seriesOutcome, steps, startedAt, ...(frameIntent ? { intent: frameIntent } : {}) });
      const seriesTelemetry = investigationTelemetry(seriesReceipt, seriesOutcome, scope, startedAt);
      return seriesOutcomeResult({ runId, outcome: seriesOutcome, receipt: seriesReceipt, telemetry: seriesTelemetry, startedAt, routeReason: routeDecision?.reason, deps, now: deps.now?.() ?? new Date(), ...(timeZone ? { timeZone } : {}) });
    }

    // Advanced analytics (wave 3): "what goes with churn" is answered by the pattern scan, labelled a pattern, never
    // a cause, corrected for the number of segments it tests.
    if (deps.advancedAnalytics && patternRequestFor(request)) {
      const patternOutcome = await runPatternInvestigation({
        question: request.question,
        source,
        runtime: { ...runtime, read: async (question) => { reading = await scope.read(question, { guidance: PATTERN_READING_GUIDANCE, seriesReading: true }); return reading; } },
      });
      const frameIntent = source.kind === 'run' ? source.intent : reading?.kind === 'reading' ? reading.intent : undefined;
      const patternReceipt = investigationRootReceipt({ scope, reading, outcome: patternOutcome, steps, startedAt, ...(frameIntent ? { intent: frameIntent } : {}) });
      const patternTelemetry = investigationTelemetry(patternReceipt, patternOutcome, scope, startedAt);
      return patternOutcomeResult({ runId, outcome: patternOutcome, receipt: patternReceipt, telemetry: patternTelemetry, startedAt, routeReason: routeDecision?.reason });
    }

    const outcome = await runInvestigation({
      question: request.question,
      source,
      runtime,
      ...(deps.now ? { now: deps.now } : {}),
    });

    const optedIn = (request as { researchResultRowsOptIn?: boolean }).researchResultRowsOptIn === true
      && (!deps.narrationMayCarryValues || await Promise.resolve().then(() => deps.narrationMayCarryValues!(request)).then((allowed) => allowed === true, () => false));
    if (outcome.kind === 'report' && optedIn && outcome.report.status === 'answered' && remainingMs() > NARRATION_MIN_REMAINING_MS) {
      outcome.receipt.budget.aiCalls += 1;
      const narration = await narrateInvestigation(scope, request.question, outcome.report, onStep, { breakdownWording: deps.advancedAnalytics === true });
      if (narration) outcome.report.narration = narration;
    }

    const frameIntent = source.kind === 'run' ? source.intent : reading?.kind === 'reading' ? reading.intent : undefined;
    const receipt = investigationRootReceipt({ scope, reading, outcome, steps, startedAt, ...(frameIntent ? { intent: frameIntent } : {}) });
    const telemetry = investigationTelemetry(receipt, outcome, scope, startedAt);

    if (outcome.kind === 'reading_ended') {
      return { ...toExecutorResult(runId, outcome.outcome, startedAt), askPipelineReceipt: receipt };
    }
    if (outcome.kind === 'clarify') {
      const label = (ref: string) => { const entry = scope.vocabulary().get(ref); return (entry?.label ?? entry?.name ?? ref).replace(/_/g, ' '); };
      return {
        summary: outcome.question, answer: outcome.question, status: 'needs_clarification', trustState: 'not_applicable', stopReason: 'needs_clarification',
        resolvedRoute: 'clarify', answerRefusalCode: 'ambiguous',
        clarificationOptions: outcome.options.map((ref) => ({ id: ref, label: label(ref), kind: 'vocabulary' as const })),
        artifacts: [{ id: `${runId}:clarify`, kind: 'answer', title: 'One question before investigating', trustState: 'not_applicable', payload: { kind: 'no_answer', text: outcome.question, answer: outcome.question } }],
        evaluations: [], nextActions: [{ id: 'clarify', label: 'Clarify question', route: 'research' }],
        telemetry, askPipelineReceipt: receipt,
      };
    }
    if (outcome.kind === 'not_investigable') {
      const text = `${outcome.reason} Ask the question instead, or name the measure and the period to investigate.`;
      return {
        summary: outcome.reason, answer: text, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'research',
        artifacts: [{ id: `${runId}:not-investigable`, kind: 'answer', title: 'Not something Research can investigate', trustState: 'blocked', payload: { kind: 'no_answer', text, answer: text } }],
        evaluations: [], nextActions: [{ id: 'ask-instead', label: 'Ask it instead', route: 'generated_answer' }],
        telemetry, askPipelineReceipt: receipt,
      };
    }
    // Advanced analytics: started from a Certified answer, the number explained is certified when it is exactly that
    // answer's figures, in both periods (read from the stored run, never from the client).
    let certifiedSource: { name: string; column: string } | undefined;
    if (records && source.kind === 'run') {
      const stored = await deps.loadRun(source.runId).catch(() => undefined);
      if (stored?.trustState === 'certified') {
        for (const artifact of stored.artifacts) {
          const payload = recordOf(artifact.payload);
          const result = recordOf(payload?.result);
          const ref = typeof payload?.certifiedBlockRef === 'string' ? payload.certifiedBlockRef : undefined;
          if (!ref || !Array.isArray(result?.columns) || !Array.isArray(result?.rows)) continue;
          const column = matchesCertifiedAnswer(outcome.report, result as unknown as Parameters<typeof matchesCertifiedAnswer>[1]);
          if (column) { certifiedSource = { name: ref.split(/[:.]/).pop() ?? ref, column }; break; }
        }
      }
    }
    return reportResult({ runId, report: outcome.report, receipt, telemetry, routeReason: routeDecision?.reason, advancedAnalytics: deps.advancedAnalytics === true, ...(records ? { records } : {}), ...(certifiedSource ? { certifiedSource } : {}), ...(timeZone ? { timeZone } : {}) });
  };
}

/**
 * The dimensions the semantic layer can group a governed metric by, as
 * vocabulary refs. Undefined when there is no semantic layer or the metric is
 * not one of its metrics: the vocabulary's join reach decides instead.
 */
export function compatibleDimensionRefs(scope: Pick<AskRequestScope, 'semanticLayer' | 'vocabulary'>, metricRef: string): string[] | undefined {
  const layer = scope.semanticLayer();
  const vocabulary = scope.vocabulary();
  const metric = vocabulary.get(metricRef) ?? vocabulary.resolve(metricRef);
  if (!layer || !metric || metric.kind !== 'metric') return undefined;
  let explained: ReturnType<NonNullable<typeof layer>['explainCompatibleDimensions']>;
  try {
    explained = layer.explainCompatibleDimensions([metric.sourceId ?? metric.name]);
  } catch {
    return undefined;
  }
  if (explained.incompatible.some((item) => item.reason === 'metric_unresolved')) return undefined;
  // A vocabulary dimension's source id is `<semantic model or table>.<name>`.
  const bySource = new Map(vocabulary.entries.filter((entry) => entry.kind === 'dimension' && entry.sourceId).map((entry) => [entry.sourceId!, entry.ref]));
  const refs = explained.compatible
    .map((definition) => {
      const home = definition.cube ?? definition.table?.split('.').pop();
      return home ? bySource.get(`${home}.${definition.name}`) : undefined;
    })
    .filter((ref): ref is string => Boolean(ref));
  return refs.length ? [...new Set(refs)] : undefined;
}

/**
 * A metric imported from a Snowflake semantic view keeps what Snowflake says about it in its definition's
 * `typeParams` (the semantic view importer): `valid_dimensions`, the dimensions it may be broken down by, and
 * `non_additive_by`, the dimensions it must never be added up across (a snapshot). Read leniently: any other metric,
 * or a definition without them, has none.
 */
function snowflakeMetricParams(scope: Pick<AskRequestScope, 'semanticLayer' | 'vocabulary'>, metricRef: string): { validDimensions?: string[]; nonAdditiveBy?: string[] } | undefined {
  const layer = scope.semanticLayer();
  const vocabulary = scope.vocabulary();
  const metric = vocabulary.get(metricRef) ?? vocabulary.resolve(metricRef);
  if (!layer || !metric || metric.kind !== 'metric') return undefined;
  let params: Record<string, unknown> | undefined;
  try { params = layer.getMetric(metric.sourceId ?? metric.name)?.typeParams; } catch { params = undefined; }
  if (!params) return undefined;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : undefined);
  const validDimensions = strings(params.valid_dimensions);
  const nonAdditiveBy = Array.isArray(params.non_additive_by)
    ? params.non_additive_by.map((item) => (item && typeof item === 'object' ? (item as { dimension?: unknown }).dimension : undefined)).filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return validDimensions?.length || nonAdditiveBy?.length ? { ...(validDimensions?.length ? { validDimensions } : {}), ...(nonAdditiveBy?.length ? { nonAdditiveBy } : {}) } : undefined;
}

/** The vocabulary's dimension for a `<semantic model>.<dimension>` reference. */
function dimensionRefFor(scope: Pick<AskRequestScope, 'vocabulary'>, reference: string): string | undefined {
  const wanted = reference.toLowerCase();
  return scope.vocabulary().entries.find((entry) => entry.kind === 'dimension'
    && ((entry.sourceId ?? '').toLowerCase() === wanted || `${entry.model ?? ''}.${entry.name}`.toLowerCase() === wanted))?.ref;
}

/** The dimensions Snowflake lists for an imported metric, as vocabulary refs; undefined when it lists none. */
export function snowflakeValidDimensionRefs(scope: Pick<AskRequestScope, 'semanticLayer' | 'vocabulary'>, metricRef: string): string[] | undefined {
  const listed = snowflakeMetricParams(scope, metricRef)?.validDimensions;
  if (!listed) return undefined;
  const refs = [...new Set(listed.map((reference) => dimensionRefFor(scope, reference)).filter((ref): ref is string => Boolean(ref)))];
  return refs.length ? refs : undefined;
}

/**
 * A query that would add a snapshot metric up across a dimension Snowflake marks NON ADDITIVE BY is not run: it is
 * a gap, with the reason in plain words. A query that groups by every such dimension, or fixes it to one value, runs.
 */
export function snapshotRefusal(scope: Pick<AskRequestScope, 'semanticLayer' | 'vocabulary'>, intent: AnalyticalIntentV1): PipelineOutcome | undefined {
  for (const measure of intent.measures) {
    const protectedBy = snowflakeMetricParams(scope, measure.ref)?.nonAdditiveBy;
    if (!protectedBy?.length) continue;
    const grouped = new Set(intent.groupBy.filter((group) => group.role !== 'time' || group.grain === 'day').map((group) => group.ref));
    const fixed = new Set(intent.filters.filter((filter) => filter.op === 'eq' && filter.values.length === 1).map((filter) => filter.ref));
    const open = protectedBy.filter((reference) => {
      const ref = dimensionRefFor(scope, reference);
      return !ref || (!grouped.has(ref) && !fixed.has(ref));
    });
    if (!open.length) continue;
    const entry = scope.vocabulary().get(measure.ref);
    const label = (entry?.label ?? entry?.name ?? measure.ref).replace(/_/g, ' ');
    const across = open.map((reference) => reference.split('.').pop()!.replace(/_/g, ' ').toLowerCase()).join(' and ');
    const message = `${label} is a snapshot: it does not add up across ${across} (Snowflake marks it NON ADDITIVE BY), so Research does not add it up over a period. Ask for it on one ${across} instead`;
    return {
      kind: 'gap', gap: 'not_modeled', message, nearest: [], text: `${message}.`, offerExploration: false, intent,
      receipt: { version: 1, vocabularyFingerprint: scope.vocabulary().fingerprint, dispatches: [], candidates: [], refusals: [], tiers: [], timings: {} } as PipelineReceipt,
    } as PipelineOutcome;
  }
  return undefined;
}

async function frameSource(deps: InvestigationExecutorDeps, request: AgentRunRequest, onStep: (step: AskStoryStepV1) => void): Promise<InvestigationFrameSource> {
  const runId = recordOf(request.workspaceContext?.researchSource)?.runId;
  if (typeof runId !== 'string' || !runId.trim()) return { kind: 'question' };
  const run = await deps.loadRun(runId).catch(() => undefined);
  const intent = run ? investigationSourceIntent(run) : undefined;
  if (intent) return { kind: 'run', runId, intent };
  onStep({
    version: 1, phase: 'frame', title: 'Could not start from the earlier answer', state: 'missed', at: Date.now(),
    detail: run ? 'That answer has no settled reading to start from, so the question is read again.' : 'That answer is no longer stored, so the question is read again.',
  });
  return { kind: 'question' };
}

function investigationRootReceipt(input: {
  scope: AskRequestScope;
  reading?: PipelineOutcome;
  outcome: { receipt: InvestigationReceiptV1 };
  steps: AskStoryStepV1[];
  startedAt: number;
  intent?: AnalyticalIntentV1;
}): PipelineReceipt {
  const base: PipelineReceipt = input.reading?.receipt ?? {
    version: 1, vocabularyFingerprint: input.scope.vocabulary().fingerprint, dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, reuse: 'interpretation',
  };
  const queries = input.outcome.receipt.queries.map((query) => query.receipt);
  const sum = (pick: (receipt: PipelineReceipt) => number) => queries.reduce((total, receipt) => total + pick(receipt), 0);
  return {
    ...base,
    ...(input.intent ? { intent: input.intent, reading: input.intent.reading } : {}),
    timings: { ...base.timings, context: input.scope.contextMs, total: Date.now() - input.startedAt },
    ...(queries.length ? {
      warehouse: {
        attempts: sum((receipt) => receipt.warehouse?.attempts ?? 0),
        failures: sum((receipt) => receipt.warehouse?.failures ?? 0),
        executions: sum((receipt) => receipt.warehouse?.executions ?? (receipt.executed ? 1 : 0)),
      },
    } : {}),
    story: [...input.scope.contextSteps, ...(base.story ?? []), ...input.steps].sort((left, right) => left.at - right.at),
    investigation: input.outcome.receipt,
  };
}

function investigationTelemetry(receipt: PipelineReceipt, outcome: { receipt: InvestigationReceiptV1 }, scope: AskRequestScope, startedAt: number): NonNullable<AgentRouteExecutorResult['telemetry']> {
  const queries = outcome.receipt.queries.map((query) => query.receipt);
  const calls = receipt.dispatches.length + queries.reduce((total, query) => total + query.dispatches.length, 0);
  return {
    version: 1,
    stageDurationsMs: { retrieval: scope.contextMs, total: Date.now() - startedAt },
    providerRoundTrips: calls,
    toolCalls: queries.length,
    sqlExecutions: receipt.warehouse?.executions ?? 0,
    ...(receipt.warehouse ? { sqlAttempts: receipt.warehouse.attempts, sqlFailures: receipt.warehouse.failures } : {}),
    repairs: 0,
    egressReceipts: calls,
  };
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The periods the headline compared, as a small table every existing reader can render. */
function periodTable(report: InvestigationReportV1) {
  const headlineQuery = report.queries.find((query) => query.purpose === 'headline' && query.outcome === 'answered');
  const column = report.frame.metric.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'value';
  const governedMeta = headlineQuery?.result?.columnsMeta?.find((meta) => meta.ref === report.frame.metric.ref);
  const valueMeta = governedMeta
    ? { ...governedMeta, name: column }
    : report.headline.current?.formatted.endsWith('%') ? { name: column, kind: 'percent' as const, unit: 'fraction' } : { name: column, kind: 'number' as const };
  const { windows } = report.frame;
  const periods = [
    [windows.current.label, report.headline.current],
    [windows.prior.label, report.headline.prior],
    [windows.yearAgo.label, report.headline.yearAgo],
  ] as const;
  const rows = periods.filter(([, figure]) => figure).map(([label, figure]) => ({ period: label, [column]: Number(figure!.value) }));
  return {
    headlineQuery,
    table: { columns: ['period', column], rows, rowCount: rows.length, columnsMeta: [{ name: 'period', kind: 'text' as const }, valueMeta] },
  };
}

function reportResult(input: {
  runId: string;
  report: InvestigationReportV1;
  receipt: PipelineReceipt;
  telemetry: NonNullable<AgentRouteExecutorResult['telemetry']>;
  routeReason?: string;
  advancedAnalytics?: boolean;
  records?: NonNullable<InvestigationExecutorDeps['analysisRecords']>;
  certifiedSource?: { name: string; column: string };
  /** The reader's time zone, for the dates the answer writes. */
  timeZone?: string;
}): AgentRouteExecutorResult {
  const { runId, report, receipt, telemetry } = input;
  // Advanced analytics only: what the answer proves, from the report's own checks.
  const analysis = input.advancedAnalytics ? breakdownAnswer(report) : undefined;
  // Certified only when the number is certified, the parts add up to it exactly and a person approved the recipe.
  let certifiedChecks: ReturnType<typeof certifiedBreakdownChecks> | undefined;
  let signed: SignedFindingStatusV1 | undefined;
  if (analysis && input.records) {
    const recipe = input.records.recipeFor(report.frame.metric.ref);
    certifiedChecks = certifiedBreakdownChecks(report, analysis, recipe, input.certifiedSource, { timeZone: input.timeZone });
    analysis.recipe = breakdownRecipeStatus(analysis, recipe);
    analysis.certifiedChecks = certifiedChecks.checks;
    if (certifiedChecks.certified) analysis.trust = 'certified';
    // A later question about the same periods returns the finding a person signed, in their own words.
    const found = input.records.signedFindingFor(report.frame);
    if (found) {
      const { figures, ...status } = found;
      signed = { ...status, figuresMatch: figures.current === report.headline.current?.value && figures.prior === report.headline.prior?.value };
      analysis.signedFinding = signed;
    }
  }
  const { headlineQuery, table } = periodTable(report);
  // The breakdown behind the strongest driver is the reading a follow-up, a block or a SQL cell builds on.
  const driverQuery = report.drivers[0]
    ? report.queries.find((query) => query.id === report.drivers[0]!.queryIds[0] && query.outcome === 'answered')
    : undefined;
  const basisQuery = driverQuery ?? headlineQuery;
  const unreconciled = (report.breakdowns ?? []).filter((entry) => entry.reconciles === false);
  const notes = [...report.frame.notes, ...report.caveats.map((caveat) => caveat.text)].join(' ');
  const worded = report.narration ? (notes ? `${report.narration.text}\n\n${notes}` : report.narration.text) : report.text;
  // The signed line is added after any AI wording was checked and kept: a model never writes or edits it.
  // Periods that cannot be compared as they are lead the answer, with no segments (advanced analytics only).
  const shown = analysis?.periodsIncomplete ? incompletePeriodAnswerText(report, analysis) : breakdownAnswerText(worded, analysis);
  const answer = `${shown}${signed ? `\n\n${signedFindingLine(signed, input.timeZone)}` : ''}`;
  const metric = report.frame.metric.label;
  const caveat = (code: string) => report.caveats.find((entry) => entry.code === code);
  const governedQueries = report.queries.filter((query) => query.outcome === 'answered' && (query.tier === 'certified' || query.tier === 'semantic'));
  const grounded = report.frame.lane === 'governed' && governedQueries.length > 0;
  // A semantic answer is From Metrics only when every join it took is a certified relationship. Ask says which join
  // was not; the why answer said nothing, so an imported metric used exactly read as AI-generated for no reason (B6).
  const joinCaveats = analysis && report.frame.lane === 'governed'
    ? [...new Set(governedQueries.filter((query) => query.trust === 'review_required').map((query) => query.trustCaveat ?? 'a join it takes is not a certified relationship'))]
    : [];
  // A semantic metric read with a table column (its date, a grouping) is answered with SQL the AI wrote; it still has
  // a governed definition (B6, a calculated metric whose date is not a semantic dimension).
  const semanticMetricOnColumns = report.frame.lane === 'ai' && report.frame.metric.ref.startsWith('metric:');
  const columnField = [report.frame.timeRef, ...report.frame.baseFilters.map((filter) => filter.ref)].find((ref) => ref?.startsWith('column:'));
  const columnWords = columnField ? columnField.split('.').pop()! : undefined;
  const coverageNote = caveat('coverage_gap') ?? caveat('partial_period');
  const { level, reasons } = report.confidence;
  const evaluations: AgentRunEvaluation[] = [
    { id: 'route-decision', label: 'Route decision', passed: true, severity: 'info', message: input.routeReason ?? 'Routed the request to Research.' },
    {
      id: 'catalog-grounding', label: 'Catalog grounding', passed: grounded, severity: grounded ? 'info' : 'warning',
      message: grounded
        ? `${capitalize(metric)} is governed; ${governedQueries.length} of the investigation's queries ran on governed definitions.`
        : semanticMetricOnColumns ? `${capitalize(metric)} is a semantic metric, but ${columnWords ? `${columnWords} is a table column` : 'a field this question uses is a table column'}, not a semantic dimension, so its figures come from SQL the AI wrote.`
        : report.frame.lane === 'ai' ? `${capitalize(metric)} has no governed definition, so its figures come from SQL the AI wrote.` : 'No query of the investigation ran on a governed definition.',
    },
    ...(joinCaveats.length ? [{ id: 'investigation-governed-joins', label: 'From Metrics label', passed: false, severity: 'warning' as const, message: `Computed from governed definitions, but labelled for review: ${joinCaveats.join(' ')}` }] : []),
    {
      id: 'result-executed', label: 'Executed against data', passed: report.status === 'answered', severity: report.status === 'answered' ? 'info' : 'warning',
      message: report.status === 'answered'
        ? `The headline was measured from ${report.headline.queryIds.length} executed ${report.headline.queryIds.length === 1 ? 'query' : 'queries'}.`
        : report.status === 'no_data' ? 'The periods compared have no data.' : 'The investigation stopped before the headline was measured.',
    },
    { id: 'investigation-coverage', label: 'Data coverage', passed: !coverageNote, severity: coverageNote ? 'warning' : 'info', message: coverageNote?.text ?? 'Both periods are covered by data.' },
    ...(report.breakdowns?.length ? [{
      id: 'investigation-reconciliation', label: 'Breakdowns add up', passed: unreconciled.length === 0, severity: unreconciled.length ? 'warning' as const : 'info' as const,
      message: unreconciled.length
        ? `${unreconciled.map((entry) => entry.dimension.label).join(', ')} ${unreconciled.length === 1 ? 'does' : 'do'} not add up to the change, so ${unreconciled.length === 1 ? 'its' : 'their'} shares are not reliable.`
        : `Every breakdown adds up to the change (${report.breakdowns.length} measured).`,
    }] : []),
    { id: 'investigation-confidence', label: 'Confidence', passed: level !== 'low', severity: level === 'low' ? 'warning' : 'info', message: `${capitalize(level)} confidence${reasons.length ? `: ${reasons.join('; ')}` : ''}.` },
    ...(analysis ? [{
      id: 'breakdown-line', label: 'Exact breakdown', passed: Boolean(analysis.line), severity: analysis.line ? 'info' as const : 'warning' as const,
      message: analysis.line ? analysis.checks.filter((check) => check.passed).map((check) => check.text).join(' ') : analysis.withheld ?? 'Not an exact breakdown.',
    }] : []),
    ...(certifiedChecks ? [{
      id: 'breakdown-certified', label: 'Certified breakdown', passed: certifiedChecks.certified, severity: 'info' as const,
      message: certifiedChecks.checks.map((check) => check.text).join(' '),
    }] : []),
  ];
  // Who vouches for the figures: a certified breakdown, governed definitions only (From Metrics), otherwise review
  // required as always.
  const certified = analysis?.trust === 'certified';
  const governed = certified || analysis?.trust === 'governed';
  const trustState = certified ? 'certified' as const : governed ? 'governed' as const : 'review_required' as const;
  const nextActions: AgentRunNextAction[] = [
    ...(report.status === 'incomplete' || receipt.investigation?.budget.stoppedBy ? [{ id: 'continue-investigation', label: 'Run the investigation again', route: 'research' as const }] : []),
    ...(report.status === 'no_data' ? [{ id: 'investigate-latest-period', label: 'Investigate the latest complete period', route: 'research' as const }] : []),
    ...(report.notInvestigated.some((entry) => entry.reason === 'budget' || entry.reason === 'deadline' || entry.reason === 'not_started')
      ? [{ id: 'investigate-remaining-dimensions', label: 'Investigate the remaining dimensions', route: 'research' as const }]
      : []),
    ...(caveat('coverage_gap') ? [{ id: 'review-data-coverage', label: 'Review data coverage', route: 'generated_answer' as const }] : []),
    ...(basisQuery?.sql ? [
      // With the new answers on, it says "breakdown", never "driver": readers take a driver as a cause (D2).
      { id: 'create-block', label: driverQuery ? (input.advancedAnalytics ? 'Save the breakdown as a saved query' : 'Save the driver breakdown as a block') : input.advancedAnalytics ? 'Save the trend as a saved query' : 'Save the trend as a block', route: 'dql_block_draft' as const, artifactKind: 'dql_block_draft' as const },
      { id: 'insert-sql', label: driverQuery ? (input.advancedAnalytics ? 'Open the breakdown as SQL' : 'Open the driver breakdown as SQL') : 'Open the trend query as SQL', route: 'sql_cell' as const, artifactKind: 'sql_cell' as const },
    ] : []),
    ...(report.frame.lane === 'ai' ? [{ id: 'model-metric', label: 'Model this metric', route: 'modeling_draft' as const }] : []),
  ];
  const artifact: AgentRunArtifact = {
    id: `${runId}:investigation`,
    kind: 'research_run',
    title: report.status === 'answered' ? `Investigation of ${metric}` : 'Investigation',
    trustState,
    payload: {
      kind: 'investigation',
      investigation: report,
      text: report.text,
      answer,
      certification: trustState,
      reviewStatus: trustState,
      ...(analysis ? { analysis } : {}),
      result: table,
      // The strongest driver's breakdown, or the trend the headline came from, is the reading a follow-up builds on.
      ...(basisQuery ? {
        askIntentV1: basisQuery.intent,
        ...(basisQuery.sql ? { sql: basisQuery.sql } : {}),
        ...(basisQuery.dqlArtifact !== undefined ? { dqlArtifact: basisQuery.dqlArtifact } : {}),
      } : {}),
    },
  };
  return {
    summary: report.headline.text,
    answer,
    status: governed ? 'completed' : 'needs_review',
    trustState,
    stopReason: certified ? 'certified_answer_found' : governed ? 'governed_semantic_answer' : 'human_review_required',
    resolvedRoute: 'research',
    artifacts: [artifact],
    evaluations,
    nextActions,
    telemetry,
    askPipelineReceipt: receipt,
  };
}

const GRAIN_ADVERB: Record<string, string> = { day: 'daily', week: 'weekly', month: 'monthly', quarter: 'quarterly', year: 'yearly' };

/** "3 Dec 2026", the way a byline reads. */
/** The day on the reader's calendar (test 1, B4), as the breakdown's lines write it. */
const bylineDay = (iso: string | undefined, timeZone?: string) => dayWords(iso, timeZone) ?? iso ?? '';

/** An approved forecast recipe against the forecast just given: approved as it stands, or what changed. */
export function forecastRecipeStatus(recipe: ApprovedForecastRecipe, analysis: SeriesAnswerV1): ForecastRecipeStatusV1 | undefined {
  const forecast = analysis.forecast;
  if (!forecast) return undefined;
  const differences = [
    recipe.state === 'changed' ? 'the recipe file was edited after it was approved' : '',
    recipe.grain !== analysis.grain ? `it was approved ${GRAIN_ADVERB[recipe.grain] ?? recipe.grain}, and this forecast is ${GRAIN_ADVERB[analysis.grain] ?? analysis.grain}` : '',
    recipe.horizon !== forecast.horizon ? `it was approved for ${recipe.horizon} ahead, and this forecast is ${forecast.horizon} ahead` : '',
    recipe.method !== forecast.method.id ? `it was approved with ${recipe.methodLabel ?? recipe.method}, and the test now picks ${forecast.method.label}` : '',
    Math.abs(recipe.level - forecast.level) > 1e-9 ? `it was approved with a ${Math.round(recipe.level * 100)}% range, and this one is ${Math.round(forecast.level * 100)}%` : '',
    recipe.filters !== analysis.filters ? 'it was approved for other restrictions' : '',
  ].filter(Boolean);
  return {
    state: differences.length ? 'changed' : 'approved',
    grain: recipe.grain as SeriesAnswerV1['grain'], horizon: recipe.horizon, method: recipe.method,
    ...(recipe.methodLabel ? { methodLabel: recipe.methodLabel } : {}),
    ...(recipe.by ? { by: recipe.by } : {}), ...(recipe.byName ? { byName: recipe.byName } : {}), ...(recipe.at ? { at: recipe.at } : {}),
    ...(differences.length ? { changed: differences.join('; ') } : {}),
  };
}

/** The recipe's line on the answer. A person's approval of the recipe never changes the forecast's label. */
export function forecastRecipeLine(status: ForecastRecipeStatusV1, analysis: SeriesAnswerV1, timeZone?: string): string {
  const who = status.byName ?? status.by ?? 'a person';
  const what = `${GRAIN_ADVERB[status.grain] ?? status.grain}, ${status.horizon} ahead, ${status.methodLabel ?? status.method}`;
  if (status.state === 'approved') return `Forecast recipe approved by ${who}, ${bylineDay(status.at, timeZone)} (${what}).`;
  return `Changed since approved: ${who} approved this forecast recipe on ${bylineDay(status.at, timeZone)} (${what}), but ${status.changed}.${analysis.line ? '' : ''}`;
}

/** The recent history and the forecast (or the period checked), as a small table every reader can render. */
function seriesTable(analysis: SeriesAnswerV1) {
  const column = analysis.metric.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'value';
  const history = analysis.series ?? [];
  const shiftAt = analysis.shift?.period ?? analysis.scan?.shift?.period;
  // A window scan lists the values that stand out with the range each one's history expected.
  const standOut = new Map((analysis.scan?.standOut ?? []).map((point) => [point.period, point]));
  const shown = analysis.program === 'since_when' ? 24 : analysis.scan ? Math.max(12, analysis.scan.scanned) : 12;
  const rows: Array<Record<string, unknown>> = history.slice(-shown).map((point) => ({
    period: point.label, [column]: point.value,
    range_low: standOut.get(point.period)?.low ?? null, range_high: standOut.get(point.period)?.high ?? null,
    kind: standOut.has(point.period) ? 'stands out'
      : analysis.program === 'unusual' && analysis.unusual?.period === point.period ? 'checked'
      : shiftAt ? (point.period >= shiftAt ? 'after the shift' : 'before the shift') : 'actual',
  }));
  if (analysis.program === 'unusual' && analysis.unusual) {
    const target = rows.find((row) => row.kind === 'checked');
    if (target) { target.range_low = analysis.unusual.low; target.range_high = analysis.unusual.high; }
  }
  for (const point of analysis.forecast?.points ?? []) {
    rows.push({ period: point.label, [column]: point.value, range_low: point.low, range_high: point.high, kind: 'forecast' });
  }
  return {
    columns: ['period', column, 'range_low', 'range_high', 'kind'],
    rows,
    rowCount: rows.length,
    columnsMeta: [
      { name: 'period', kind: 'text' as const },
      { name: column, kind: 'number' as const },
      { name: 'range_low', kind: 'number' as const },
      { name: 'range_high', kind: 'number' as const },
      { name: 'kind', kind: 'text' as const },
    ],
  };
}

const SERIES_TITLES: Record<SeriesAnswerV1['program'], (metric: string) => string> = {
  forecast: (metric) => `Forecast of ${metric}`,
  unusual: (metric) => `${capitalize(metric)} against its history`,
  since_when: (metric) => `Shifts in the level of ${metric}`,
};

/**
 * A series answer as the run's result (advanced analytics only). Answered: its trust follows where its history came
 * from (governed definitions, or SQL the AI wrote) and is never certified, whatever vouched for that history; the
 * second line is the one the program's checks chose. Refused: Not in this data, with the reason in plain words.
 */
export function seriesOutcomeResult(input: {
  runId: string;
  outcome: SeriesInvestigationOutcome;
  receipt: PipelineReceipt;
  telemetry: NonNullable<AgentRouteExecutorResult['telemetry']>;
  startedAt: number;
  routeReason?: string;
  deps: Pick<InvestigationExecutorDeps, 'analysisRecords' | 'forecastLedger'>;
  now: Date;
  /** The reader's time zone, for the dates the answer writes. */
  timeZone?: string;
}): AgentRouteExecutorResult {
  const { runId, outcome, receipt, telemetry } = input;
  if (outcome.kind === 'reading_ended') return { ...toExecutorResult(runId, outcome.outcome, input.startedAt), askPipelineReceipt: receipt };
  if (outcome.kind === 'clarify') {
    return {
      summary: outcome.question, answer: outcome.question, status: 'needs_clarification', trustState: 'not_applicable', stopReason: 'needs_clarification',
      resolvedRoute: 'clarify', answerRefusalCode: 'ambiguous',
      clarificationOptions: outcome.options.map((ref) => ({ id: ref, label: ref.replace(/^[a-z_]+:/i, '').split('.').pop()!.replace(/_/g, ' '), kind: 'vocabulary' as const })),
      artifacts: [{ id: `${runId}:clarify`, kind: 'answer', title: 'One question first', trustState: 'not_applicable', payload: { kind: 'no_answer', text: outcome.question, answer: outcome.question } }],
      evaluations: [], nextActions: [{ id: 'clarify', label: 'Clarify question', route: 'research' }],
      telemetry, askPipelineReceipt: receipt,
    };
  }
  const refusal = (message: string, analysis?: SeriesAnswerV1): AgentRouteExecutorResult => ({
    summary: message, answer: message, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'research', answerRefusalCode: 'modeling_gap',
    artifacts: [{
      id: `${runId}:gap`, kind: 'answer', title: 'Not in this data', trustState: 'blocked',
      payload: { kind: 'no_answer', text: message, answer: message, gap: { kind: 'not_modeled', message, nearest: [] }, ...(analysis ? { analysis } : {}) },
    }],
    evaluations: [{ id: 'series-refused', label: 'What the data can show', passed: false, severity: 'info', message }],
    nextActions: [], telemetry, askPipelineReceipt: receipt,
  });
  if (outcome.kind === 'not_investigable') return refusal(outcome.reason);
  const analysis: SeriesAnswerV1 = { ...outcome.analysis };
  const failedQuery = analysis.refused ? queryThatDidNotRun(outcome.queries) : undefined;
  if (failedQuery) return couldNotComputeResult({ runId, failed: failedQuery, receipt, telemetry });
  if (analysis.refused) return refusal(seriesAnswerText(analysis), analysis);

  // The forecast ledger: score the forecasts given here earlier, then keep this one.
  let recipeLine: string | undefined;
  if (analysis.program === 'forecast' && analysis.forecast) {
    let earlier: ForecastLedgerEntryV1[] = [];
    try { earlier = input.deps.forecastLedger?.entries() ?? []; } catch { earlier = []; }
    const track = forecastTrackRecord(earlier, analysis.series ?? [], outcome.frame);
    if (track) analysis.trackRecord = track;
    const approved = input.deps.analysisRecords?.forecastRecipeFor?.(analysis.metric.ref);
    const status = approved ? forecastRecipeStatus(approved, analysis) : undefined;
    if (status) { analysis.recipe = status; recipeLine = forecastRecipeLine(status, analysis, input.timeZone); }
    try { input.deps.forecastLedger?.record(forecastLedgerEntries(analysis, { runId, issuedAt: input.now.toISOString() })); } catch { /* the answer stands without its ledger line */ }
  }
  const answer = seriesAnswerText(analysis, recipeLine ? { recipeLine } : {});
  // Never certified (D4): who vouches for the history decides between From Metrics and AI-generated.
  const governed = analysis.trust === 'governed';
  const trustState = governed ? 'governed' as const : 'review_required' as const;
  const passed = analysis.checks.filter((check) => check.passed).map((check) => check.text.replace(/[.\s]+$/, ''));
  const evaluations: AgentRunEvaluation[] = [
    { id: 'route-decision', label: 'Route decision', passed: true, severity: 'info', message: input.routeReason ?? 'Answered from the metric\'s own history.' },
    {
      id: 'series-history', label: 'History read', passed: true, severity: governed ? 'info' : 'warning',
      message: governed
        ? `${capitalize(analysis.metric.label)}'s history was measured on governed definitions${analysis.history ? `: ${analysis.history.points} periods, ${analysis.history.from} to ${analysis.history.to}` : ''}.`
        : `${capitalize(analysis.metric.label)}'s history was measured with SQL the AI wrote${analysis.history ? `: ${analysis.history.points} periods, ${analysis.history.from} to ${analysis.history.to}` : ''}.`,
    },
    {
      id: 'series-line', label: analysis.line?.words ?? 'What the answer proves', passed: Boolean(analysis.line), severity: analysis.line ? 'info' : 'warning',
      message: analysis.line ? `${passed.join('. ')}.` : analysis.withheld ?? 'No second line.',
    },
    ...(analysis.program === 'forecast' ? [{
      id: 'forecast-label', label: 'Forecast label', passed: true, severity: 'info' as const,
      message: 'A forecast\'s label rests on its backtest and its track record; an approval of its recipe does not change it.',
    }] : []),
  ];
  return {
    summary: analysis.text.split(/(?<=\.)\s/)[0] ?? analysis.text,
    answer,
    status: governed ? 'completed' : 'needs_review',
    trustState,
    stopReason: governed ? 'governed_semantic_answer' : 'human_review_required',
    resolvedRoute: 'research',
    artifacts: [{
      id: `${runId}:series`,
      kind: 'answer',
      title: SERIES_TITLES[analysis.program](analysis.metric.label),
      trustState,
      payload: { kind: 'series_analysis', text: answer, answer, analysis, result: seriesTable(analysis), reviewStatus: trustState },
    }],
    evaluations,
    nextActions: [],
    telemetry,
    askPipelineReceipt: receipt,
  };
}

/**
 * A pattern answer as the run's result (advanced analytics, wave 3). Found: "Pattern, not proven cause" with its
 * fixed sentence, how many segments were tested and how many stand out; its first label follows where the counts came
 * from and is never certified. Nothing stands out after the correction, or the scan could not run: Not in this data,
 * with the reason in plain words (proposal, section 3.2).
 */
/**
 * The query, if any, that did not run: a warehouse error, or SQL the engine could not prepare (outcome `failed`).
 * A query that ran and found nothing is not one.
 */
export function queryThatDidNotRun(queries: readonly InvestigationQueryV1[] | undefined): InvestigationQueryV1 | undefined {
  return queries?.find((query) => query.outcome === 'failed');
}

/**
 * OTHER WAREHOUSES (contract wave 4, layer D): a forecast, "unusual", "since when" or pattern answer that was not given
 * because a query it needed did not run ends as the standard version shows a failed query: "Couldn't run this query"
 * with a plain sentence and the engine's own message kept for review. Never "Not in this data" (nothing showed the data
 * lacks it), never a figure, never a second label line.
 */
export function couldNotComputeResult(input: {
  runId: string;
  failed: InvestigationQueryV1;
  receipt: PipelineReceipt;
  telemetry: NonNullable<AgentRouteExecutorResult['telemetry']>;
}): AgentRouteExecutorResult {
  const { runId, failed, receipt, telemetry } = input;
  const text = `ZLens could not compute this here: a query it needed did not run (${failed.label}). No figure was estimated.`;
  const message = failed.message?.trim() || 'the query did not answer';
  return {
    summary: text, answer: text, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'research', answerRefusalCode: 'execution_error',
    artifacts: [{
      id: `${runId}:failed`, kind: 'answer', title: 'The query failed on the warehouse', trustState: 'blocked',
      payload: { kind: 'no_answer', text, answer: text, executionError: message, failedStage: 'execute' },
    }],
    evaluations: [{ id: 'analysis-query-failed', label: 'A query did not run', passed: false, severity: 'warning', message }],
    nextActions: [], telemetry, askPipelineReceipt: receipt,
  };
}

export function patternOutcomeResult(input: {
  runId: string;
  outcome: PatternInvestigationOutcome;
  receipt: PipelineReceipt;
  telemetry: NonNullable<AgentRouteExecutorResult['telemetry']>;
  startedAt: number;
  routeReason?: string;
}): AgentRouteExecutorResult {
  const { runId, outcome, receipt, telemetry } = input;
  if (outcome.kind === 'reading_ended') return { ...toExecutorResult(runId, outcome.outcome, input.startedAt), askPipelineReceipt: receipt };
  if (outcome.kind === 'clarify') {
    return {
      summary: outcome.question, answer: outcome.question, status: 'needs_clarification', trustState: 'not_applicable', stopReason: 'needs_clarification',
      resolvedRoute: 'clarify', answerRefusalCode: 'ambiguous',
      clarificationOptions: outcome.options.map((ref) => ({ id: ref, label: ref.replace(/^[a-z_]+:/i, '').split('.').pop()!.replace(/_/g, ' '), kind: 'vocabulary' as const })),
      artifacts: [{ id: `${runId}:clarify`, kind: 'answer', title: 'One question first', trustState: 'not_applicable', payload: { kind: 'no_answer', text: outcome.question, answer: outcome.question } }],
      evaluations: [], nextActions: [{ id: 'clarify', label: 'Clarify question', route: 'research' }],
      telemetry, askPipelineReceipt: receipt,
    };
  }
  const { analysis } = outcome;
  // A scan that could not run because a query it needed did not run is not "Not in this data". "Nothing stands out"
  // stays: it names how many segments were tested and which fields could not be read.
  const failedQuery = analysis.refused && !analysis.nothingStandsOut ? queryThatDidNotRun(outcome.queries) : undefined;
  if (failedQuery) return couldNotComputeResult({ runId, failed: failedQuery, receipt, telemetry });
  const answer = patternAnswerText(analysis);
  if (analysis.refused) {
    return {
      summary: answer, answer, status: 'blocked', trustState: 'blocked', stopReason: 'blocked', resolvedRoute: 'research', answerRefusalCode: 'modeling_gap',
      artifacts: [{
        id: `${runId}:gap`, kind: 'answer', title: 'Not in this data', trustState: 'blocked',
        payload: { kind: 'no_answer', text: answer, answer, gap: { kind: 'not_modeled', message: answer, nearest: [] }, analysis },
      }],
      evaluations: [{ id: 'pattern-refused', label: analysis.nothingStandsOut ? 'Nothing stands out' : 'What the data can show', passed: false, severity: 'info', message: answer }],
      nextActions: [], telemetry, askPipelineReceipt: receipt,
    };
  }
  const governed = analysis.trust === 'governed';
  const trustState = governed ? 'governed' as const : 'review_required' as const;
  const column = analysis.outcome.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'rate';
  const rows = analysis.findings.map((finding) => ({ segment: finding.words, [`${column}_rate_pct`]: finding.ratePct, others_rate_pct: finding.otherRatePct, times_others: finding.ratio, range_low: finding.low, range_high: finding.high, [analysis.outcome.rowsLabel.replace(/[^a-z0-9]+/gi, '_') || 'rows']: finding.rows }));
  const rowsColumn = analysis.outcome.rowsLabel.replace(/[^a-z0-9]+/gi, '_') || 'rows';
  return {
    summary: analysis.text.split(/(?<=\.)\s/)[0] ?? analysis.text,
    answer,
    status: governed ? 'completed' : 'needs_review',
    trustState,
    stopReason: governed ? 'governed_semantic_answer' : 'human_review_required',
    resolvedRoute: 'research',
    artifacts: [{
      id: `${runId}:pattern`, kind: 'answer', title: `What goes with ${analysis.outcome.label}`, trustState,
      payload: {
        kind: 'pattern_analysis', text: answer, answer, analysis, reviewStatus: trustState,
        result: {
          columns: ['segment', `${column}_rate_pct`, 'others_rate_pct', 'times_others', 'range_low', 'range_high', rowsColumn],
          rows, rowCount: rows.length,
          columnsMeta: [
            { name: 'segment', kind: 'text' as const }, { name: `${column}_rate_pct`, kind: 'number' as const }, { name: 'others_rate_pct', kind: 'number' as const },
            { name: 'times_others', kind: 'number' as const }, { name: 'range_low', kind: 'number' as const }, { name: 'range_high', kind: 'number' as const }, { name: rowsColumn, kind: 'number' as const },
          ],
        },
      },
    }],
    evaluations: [
      { id: 'route-decision', label: 'Route decision', passed: true, severity: 'info', message: input.routeReason ?? 'Scanned the segments for a different rate.' },
      {
        id: 'pattern-line', label: analysis.line?.words ?? 'Pattern', passed: true, severity: 'info',
        message: `${analysis.scanned?.tested ?? 0} segments tested; ${analysis.scanned?.standOut ?? 0} stand out after correcting for the number tested (a ${Math.round((analysis.scanned?.falseDiscoveryRate ?? 0.05) * 100)}% false discovery rate).`,
      },
      { id: 'pattern-counts', label: 'Counts read', passed: true, severity: governed ? 'info' : 'warning', message: governed ? 'Every count came from governed definitions.' : 'Some counts came from SQL the AI wrote.' },
    ],
    nextActions: [],
    telemetry,
    askPipelineReceipt: receipt,
  };
}
