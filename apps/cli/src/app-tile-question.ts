import { classifyAnalysisQuestion, classifySeriesQuestion, planDriverQueries, type AgentRouteExecutorResult, type AgentRunArtifact, type AgentRunEvaluation, type DriverAnalysisV1 } from '@zlens/agent';
import {
  ANALYSIS_LINES,
  DRIVER_ALL_DIMENSIONS,
  FORECAST_TILE_MAX_HORIZON,
  forecastErrorSentence,
  forecastHeldSentence,
  forecastPointSentence,
  tileQueryOutputAliases,
  unusualCheckSentence,
  isSavedQueryResultDataset,
  type DashboardDocument,
  type DashboardGridItem,
  type DatasetDescriptor,
  type ForecastTileV1,
  type TileQuery,
  type UnusualTileCheckV1,
} from '@zlens/core';
import type { AppViewTileV1 } from './app-view-answer.js';

/**
 * THE THREE TILE QUESTIONS IN THE APP'S "ASK AI" PANEL (advanced analytics wave 4, layer B; both versions).
 *
 * "Why did it change?", "Is this unusual?" and "What's next?" on one Dataset tile with a date and a measure. Each one
 * runs as a probe inside the page run, as the reader, with the page's filters, exactly like "Why did it move?" did:
 * - why: the driver probe (`dashboard-drivers.ts`), the same arithmetic;
 * - unusual: the tile itself, with the "unusual" check over the rows it returned (`checkTileUnusual`);
 * - next: a forecast probe built from the tile's measure, date and grain (`foldForecastTile`).
 * The page run keeps what the probe found for 15 minutes (`AppTileQuestionEvidence`), and the panel's question reads
 * it here: no AI reads anything and no new figure is written. Engines are called, never edited; every sentence below
 * is either an engine's own or a plain reason. A forecast or an "unusual" check is never Certified.
 */

export type AppTileQuestionKind = 'why' | 'unusual' | 'next';

export const APP_TILE_QUESTION_KINDS: readonly AppTileQuestionKind[] = ['why', 'unusual', 'next'];

/** The panel's words for each question: the starter buttons and the question the thread shows. */
export const APP_TILE_QUESTION_WORDS: Readonly<Record<AppTileQuestionKind, string>> = {
  why: 'Why did it change?',
  unusual: 'Is this unusual?',
  next: "What's next?",
};

/**
 * What "Why did it change?" compares the latest complete period with: the period before (the default), or the same
 * period a year earlier. The "Why did it move?" dialog offered both; the panel offers the other one as a follow-up.
 */
export type AppTileWhyComparison = 'previous_period' | 'previous_year';

export interface AppTileQuestionRequest {
  kind: AppTileQuestionKind;
  fromTileId: string;
  /** "What's next?": periods ahead, at the tile's own grain (1 unless the typed question named more). */
  horizon?: number;
  /** "Why did it change?" against the same period a year earlier; absent for the period before. */
  comparison?: 'previous_year';
}

/** A question read as one of the tile's own: its kind, and what a forecast or a why asks for beyond it. */
export type AppTileQuestionAsked = Pick<AppTileQuestionRequest, 'kind' | 'horizon' | 'comparison'>;

const readHorizon = (value: unknown): number | undefined => (
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= FORECAST_TILE_MAX_HORIZON ? value : undefined
);

/** `tileQuestion` on a page-run body, or null when absent or malformed. */
export function readAppTileQuestion(raw: unknown): AppTileQuestionRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const kind = typeof record.kind === 'string' && (APP_TILE_QUESTION_KINDS as readonly string[]).includes(record.kind) ? record.kind as AppTileQuestionKind : undefined;
  const fromTileId = typeof record.fromTileId === 'string' ? record.fromTileId.trim() : '';
  if (record.horizon !== undefined && (kind !== 'next' || readHorizon(record.horizon) === undefined)) return null;
  if (record.comparison !== undefined && (kind !== 'why' || (record.comparison !== 'previous_period' && record.comparison !== 'previous_year'))) return null;
  const horizon = kind === 'next' ? readHorizon(record.horizon) : undefined;
  const comparison = kind === 'why' && record.comparison === 'previous_year' ? 'previous_year' as const : undefined;
  return kind && fromTileId ? { kind, fromTileId, ...(horizon && horizon > 1 ? { horizon } : {}), ...(comparison ? { comparison } : {}) } : null;
}

/**
 * Ask's own words for a comparison with last year (`previousYearRequested` in dql-agent's `analytical-frame.ts`,
 * which keeps them inline): a typed "why did revenue fall vs last year?" compares with the same period a year earlier.
 */
const PREVIOUS_YEAR_WORDS = /\b(last year|previous year|year over year|yoy)\b/i;

/**
 * Which tile question a typed question is, by Ask's own words (`classifyAnalysisQuestion`, `classifySeriesQuestion`),
 * so the panel and Ask never disagree about what "why" or "forecast" means. "Since when" and pattern questions are
 * not tile questions: they go to Ask as typed. A forecast keeps the number of periods it names, at the tile's grain;
 * a why that names last year compares with the same period a year earlier.
 */
export function appTileQuestionKindOf(question: string): AppTileQuestionAsked | null {
  if (classifyAnalysisQuestion(question).kind === 'where_changed') return { kind: 'why', ...(PREVIOUS_YEAR_WORDS.test(question) ? { comparison: 'previous_year' as const } : {}) };
  const series = classifySeriesQuestion(question);
  if (series.kind === 'unusual') return { kind: 'unusual' };
  if (series.kind === 'forecast') {
    const horizon = readHorizon(series.horizon);
    return { kind: 'next', ...(horizon && horizon > 1 ? { horizon } : {}) };
  }
  return null;
}

const GRAINS = new Set(['day', 'week', 'month', 'quarter', 'year']);

interface TileSeriesShape {
  query: TileQuery;
  measure: string;
  timeField: string;
  grain: 'day' | 'week' | 'month' | 'quarter' | 'year';
  timeAlias: string;
  measureAlias: string;
  /** Other dimensions that split the line. */
  others: string[];
}

function tileSeriesShape(item: DashboardGridItem | undefined): TileSeriesShape | string {
  if (!item || item.text || (!item.query && !item.block && !item.semantic && !item.sourceId)) return 'This tile has no figures to explain.';
  if (!item.sourceId || !item.query) {
    return 'This tile is not built from a Dataset, so ZLens cannot split it by period from its definition. Tiles built from a Dataset with a date can answer this.';
  }
  const query = item.query as TileQuery;
  if (query.detail || query.comparison) return 'This tile lists rows rather than a measure over time, so there is no change over time to read.';
  const timeIndex = query.dimensions.findIndex((dimension) => dimension.timeGrain && GRAINS.has(dimension.timeGrain.toLowerCase()));
  if (timeIndex < 0) return 'This tile has no date grouped by day, week, month, quarter or year, so there is no change over time to read.';
  const measure = query.measures[0]?.measure;
  if (!measure) return 'This tile has no measure to read.';
  const aliases = tileQueryOutputAliases(query);
  const timeAlias = aliases[timeIndex]?.alias;
  const measureAlias = aliases.find((alias) => alias.kind === 'measure')?.alias;
  if (!timeAlias || !measureAlias) return 'This tile has no measure to read.';
  return {
    query,
    measure,
    timeField: query.dimensions[timeIndex]!.field,
    grain: query.dimensions[timeIndex]!.timeGrain!.toLowerCase() as TileSeriesShape['grain'],
    timeAlias,
    measureAlias,
    others: query.dimensions.filter((_, index) => index !== timeIndex).map((dimension) => dimension.field),
  };
}

const humanField = (field: string) => field.replace(/_/g, ' ');

/**
 * A Dataset built on a semantic model: its source id is `app:semantic:…`, as the manifest builder reads it
 * (`manifestDatasetSourceKind`). Its operations come from the semantic metric's capabilities (filter, group, trend,
 * rank), never period comparison, so the driver analysis cannot run on it.
 */
export function isSemanticDatasetTile(item: Pick<DashboardGridItem, 'sourceId'> | undefined): boolean {
  return typeof item?.sourceId === 'string' && item.sourceId.startsWith('app:semantic:');
}

/**
 * Why this tile cannot answer the question, in plain words, or undefined when it can. The engines give their own
 * reasons for what only the rows can show (too little history, a gap); this covers what the tile's definition shows.
 */
export function appTileQuestionProblem(item: DashboardGridItem | undefined, kind: AppTileQuestionKind, descriptor?: DatasetDescriptor): string | undefined {
  const shape = tileSeriesShape(item);
  if (typeof shape === 'string') return shape;
  const sourceProblem = appTileSourceProblem(item, kind);
  if (sourceProblem) return sourceProblem;
  if (kind === 'why' && descriptor) {
    const dataProblem = appTileWhyDataProblem(item, descriptor);
    if (dataProblem) return dataProblem;
  }
  if (kind !== 'why' && shape.others.length) {
    return `This tile splits the line by ${shape.others.map(humanField).join(' and ')}, so there is no single series to ${kind === 'next' ? 'forecast' : 'check'}.`;
  }
  return undefined;
}

/**
 * What the tile's source cannot do, whatever the tile's shape. A semantic model's Dataset offers no period comparison,
 * so "Why did it change?" cannot run on it (the driver analysis refused it in the old dialog too).
 */
export function appTileSourceProblem(item: Pick<DashboardGridItem, 'sourceId'> | undefined, kind: AppTileQuestionKind): string | undefined {
  if (!isSemanticDatasetTile(item)) return undefined;
  if (kind === 'why') return 'This tile is built on a semantic model, which does not offer period comparisons, so ZLens cannot split its change by period.';
  // "What's next?" returns here (and as a starter in the panel, `appTileQuestionsFor`) once a forecast reads a semantic
  // run's own column names on every semantic adapter: #466 does it for the native semantic compiler, and MetricFlow and
  // dbt Cloud are not tested yet.
  if (kind === 'next') return 'This tile is built on a semantic model, and ZLens cannot forecast one yet.';
  return undefined;
}

/** What "Why did it change?" says on a saved query's tile, which offers no period comparison (B13). */
export const SAVED_QUERY_WHY_PROBLEM = 'This tile is built on a saved query, which does not offer period comparisons, so ZLens cannot split its change by period.';
/** The same for any other data that offers no period comparison. */
export const NO_COMPARISON_WHY_PROBLEM = 'This tile\'s data does not offer period comparisons, so ZLens cannot split its change by period.';
/** The same for data with a period comparison but no field to split the change by. */
export const NO_SPLIT_WHY_PROBLEM = 'This tile\'s data has no field to split its change by, so ZLens cannot say where it changed.';

/**
 * Any calendar day starts a period of every grain the driver analysis reads; this one starts a year, a quarter, a
 * month and a week (a Monday). The check below never runs a query: the period itself is chosen from the tile's rows
 * when the question is asked.
 */
const WHY_CHECK_ANCHOR = '2001-01-01';

/**
 * Why "Why did it change?" cannot run on this tile's data, in plain words, or undefined when it can (B13). It asks the
 * driver analysis itself (`planDriverQueries`), over the same Dataset contract and the same definition the tile's
 * probe sends (its first measure, its date and grain, every dimension), so the page never offers a question the
 * analysis will refuse. An Ask answer added to an App is a saved query (#443), whose fields offer no period comparison.
 */
export function appTileWhyDataProblem(item: DashboardGridItem | undefined, descriptor: DatasetDescriptor | undefined): string | undefined {
  const shape = tileSeriesShape(item);
  if (typeof shape === 'string' || !descriptor) return undefined;
  const semantic = appTileSourceProblem(item, 'why');
  if (semantic) return semantic;
  const planned = planDriverQueries({
    version: 1, measure: shape.measure, timeField: shape.timeField, grain: shape.grain, anchor: WHY_CHECK_ANCHOR,
    comparison: 'previous_period', dimensions: [DRIVER_ALL_DIMENSIONS],
  }, descriptor);
  if (planned.status === 'ready') return undefined;
  if (!descriptor.operations.includes('compare')) return isSavedQueryResultDataset(descriptor) ? SAVED_QUERY_WHY_PROBLEM : NO_COMPARISON_WHY_PROBLEM;
  const splits = descriptor.fields.some((field) => field.kind === 'physical' && field.role === 'dimension' && field.status === 'approved');
  return splits ? couldNotAnswer(item?.title ?? 'This tile', planned.reason) : NO_SPLIT_WHY_PROBLEM;
}

/**
 * The tile questions a run tile's data cannot answer, as the server tells the page (B13): on each Dataset tile of the
 * page whose data cannot explain a change by period, `questionsNotOffered.why` holds the plain reason. The tile's ⋯
 * menu and the App panel then offer no "Why did it change?" there. Read from the same Dataset contract the driver
 * probe reads; a tile with no current Dataset is left as it is.
 */
export function markTileQuestionsNotOffered(input: {
  tiles: Array<{ tileId: string; status: string; [key: string]: unknown }>;
  items: ReadonlyArray<DashboardGridItem>;
  descriptorFor: (item: DashboardGridItem) => DatasetDescriptor | undefined;
}): void {
  const byId = new Map(input.items.map((item) => [item.i, item]));
  for (const tile of input.tiles) {
    const item = byId.get(tile.tileId);
    if (!item?.query || !item.sourceId || tile.status !== 'ok' || tile.tileId.includes('::')) continue;
    const why = appTileWhyDataProblem(item, input.descriptorFor(item));
    if (why) tile.questionsNotOffered = { why };
  }
}

/** The forecast probe for "What's next?": the tile's measure, date and grain, one period ahead unless asked for more. */
export function appTileNextProbeItem(dashboard: DashboardDocument, fromTileId: string, horizon?: number): DashboardGridItem {
  const source = dashboard.layout.items.find((item) => item.i === fromTileId);
  const problem = appTileQuestionProblem(source, 'next');
  if (problem || !source) throw new AppTileQuestionError(problem ?? 'This tile is not on this page.');
  const shape = tileSeriesShape(source) as TileSeriesShape;
  return {
    i: `${source.i}::next`,
    x: 0,
    y: 0,
    w: 12,
    h: 6,
    sourceId: source.sourceId,
    ...(source.sourceRevision ? { sourceRevision: source.sourceRevision } : {}),
    ...(source.filterBindings ? { filterBindings: source.filterBindings } : {}),
    ...(source.parameterBindings ? { parameterBindings: source.parameterBindings } : {}),
    ...(source.sourceClass ? { sourceClass: source.sourceClass } : {}),
    ...(source.trustState ? { trustState: source.trustState } : {}),
    ...(source.reviewStatus ? { reviewStatus: source.reviewStatus } : {}),
    forecast: { version: 1, measure: shape.measure, timeField: shape.timeField, grain: shape.grain, ...(horizon && horizon > 1 ? { horizon } : {}) },
    viz: { type: 'line' },
    title: source.title ?? 'This tile',
  };
}

export class AppTileQuestionError extends Error {}

/** What the probe run found, kept for the panel's question (15 minutes, like the page's own run). */
export interface AppTileQuestionEvidence {
  appId: string;
  dashboardId: string;
  fromTileId: string;
  kind: AppTileQuestionKind;
  /** "Why did it change?" against the same period a year earlier; absent for the period before. */
  comparison?: 'previous_year';
  tileTitle: string;
  /** The tile's own trust, as the reader sees it on the page. */
  trust: { state: 'certified' | 'governed' | 'review' | 'blocked'; label: string; detail?: string } | null;
  driver?: DriverAnalysisV1;
  unusual?: UnusualTileCheckV1;
  forecast?: ForecastTileV1;
  /** The probe did not run, with the runtime's reason. */
  error?: string;
  /** The tile's result columns for its date and measure, so the answer can be compared with the tile on screen. */
  timeAlias?: string;
  measureAlias?: string;
  grain?: string;
  expiresAt: number;
}

type ProbeTile = { tileId: string; status: string; tileType?: string; error?: string; driver?: unknown; forecast?: unknown; expectedRangeChecks?: unknown[] };

/** The evidence a probe run leaves, read from the tiles the page run settled. */
export function appTileQuestionEvidence(input: {
  appId: string;
  dashboardId: string;
  question: AppTileQuestionRequest;
  source: DashboardGridItem | undefined;
  tiles: ProbeTile[];
  trust: AppTileQuestionEvidence['trust'];
  now?: number;
}): AppTileQuestionEvidence {
  const { question } = input;
  const shape = tileSeriesShape(input.source);
  const base = {
    appId: input.appId,
    dashboardId: input.dashboardId,
    fromTileId: question.fromTileId,
    kind: question.kind,
    ...(question.kind === 'why' && question.comparison ? { comparison: question.comparison } : {}),
    tileTitle: input.source?.title ?? question.fromTileId,
    trust: input.trust,
    ...(typeof shape === 'string' ? {} : { timeAlias: shape.timeAlias, measureAlias: shape.measureAlias, grain: shape.grain }),
    expiresAt: (input.now ?? Date.now()) + 15 * 60_000,
  };
  const probeId = question.kind === 'why' ? `${question.fromTileId}::why` : question.kind === 'next' ? `${question.fromTileId}::next` : question.fromTileId;
  const tile = input.tiles.find((candidate) => candidate.tileId === probeId);
  if (!tile) return { ...base, error: 'The comparison did not run.' };
  if (tile.status !== 'ok') return { ...base, error: tile.error ?? 'The comparison did not run.' };
  if (question.kind === 'why') return tile.driver ? { ...base, driver: tile.driver as DriverAnalysisV1 } : { ...base, error: tile.error ?? 'The comparison did not run.' };
  if (question.kind === 'next') return tile.forecast ? { ...base, forecast: tile.forecast as ForecastTileV1 } : { ...base, error: 'The forecast did not run.' };
  const check = Array.isArray(tile.expectedRangeChecks) ? tile.expectedRangeChecks[0] as UnusualTileCheckV1 | undefined : undefined;
  return check ? { ...base, unusual: check } : { ...base, error: 'The check did not run.' };
}

// ─── The answer ──────────────────────────────────────────────────────────────

const READER_TO_RUN: Record<'certified' | 'governed' | 'review' | 'blocked', 'certified' | 'governed' | 'review_required' | 'blocked'> = {
  certified: 'certified', governed: 'governed', review: 'review_required', blocked: 'blocked',
};

function periodStart(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : undefined;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = new Date(text);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : undefined;
}

/** "Nov 2026", "Q4 2026", "Week of Nov 2, 2026", as the page labels a period. */
export function appTilePeriodLabel(start: string, grain: string | undefined): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(start) ? `${start}T00:00:00Z` : start);
  if (!Number.isFinite(date.getTime())) return start;
  const utc = { timeZone: 'UTC' } as const;
  if (grain === 'year') return String(date.getUTCFullYear());
  if (grain === 'quarter') return `Q${Math.floor(date.getUTCMonth() / 3) + 1} ${date.getUTCFullYear()}`;
  if (grain === 'month') return date.toLocaleDateString('en-US', { ...utc, month: 'short', year: 'numeric' });
  const day = date.toLocaleDateString('en-US', { ...utc, month: 'short', day: 'numeric', year: 'numeric' });
  return grain === 'week' ? `Week of ${day}` : day;
}

const readable = (value: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2 }).format(value);

function sameFigure(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-6 * Math.max(1, Math.abs(left), Math.abs(right));
}

/**
 * The tile's own figure for one period, from the page run on screen. Periods are compared by their date: the driver
 * names a period by its first instant ("2026-11-01T00:00:00.000Z"), the forecast and the check by its date.
 */
function tileFigureAt(tile: AppViewTileV1 | undefined, evidence: AppTileQuestionEvidence, period: string): number | undefined {
  if (!tile?.result || !evidence.timeAlias || !evidence.measureAlias) return undefined;
  const day = periodStart(period) ?? period;
  const row = tile.result.rows.find((candidate) => periodStart(candidate[evidence.timeAlias!]) === day);
  const value = row ? Number(row[evidence.measureAlias]) : Number.NaN;
  return Number.isFinite(value) ? value : undefined;
}

interface MatchCheck { id: 'matches_tile'; passed: boolean; required: true; text: string }

/** `matches_tile`: the answer's figures are the tile's own figures on screen, period by period. */
export function matchesTileCheck(evidence: AppTileQuestionEvidence, tile: AppViewTileV1 | undefined, figures: Array<{ period: string; value: number }>): MatchCheck {
  const label = (period: string) => appTilePeriodLabel(period, evidence.grain);
  for (const figure of figures) {
    const own = tileFigureAt(tile, evidence, figure.period);
    if (own === undefined) {
      return { id: 'matches_tile', passed: false, required: true, text: `The tile on screen has no figure for ${label(figure.period)} to compare with, so this could not be checked against it.` };
    }
    if (!sameFigure(own, figure.value)) {
      return { id: 'matches_tile', passed: false, required: true, text: `For ${label(figure.period)} this reads ${readable(figure.value)}, but the tile shows ${readable(own)}.` };
    }
  }
  const periods = figures.map((figure) => label(figure.period));
  return { id: 'matches_tile', passed: true, required: true, text: `Its figures are the tile's own for ${periods.length > 1 ? `${periods.slice(0, -1).join(', ')} and ${periods.at(-1)}` : periods[0]}.` };
}

function telemetryFrom(startedAt: number): AgentRouteExecutorResult['telemetry'] {
  return { version: 1, stageDurationsMs: { total: Date.now() - startedAt }, providerRoundTrips: 0, toolCalls: 0, sqlExecutions: 0, repairs: 0, egressReceipts: 0 };
}

/** A plain reply: the tile cannot answer this question, or the probe did not run. */
export function appTileQuestionReply(text: string, startedAt: number): AgentRouteExecutorResult {
  return {
    summary: text, answer: text, answerKind: 'conversational', status: 'completed', trustState: 'not_applicable', stopReason: 'conversational_reply', resolvedRoute: 'conversation',
    artifacts: [], evaluations: [], nextActions: [], telemetry: telemetryFrom(startedAt),
  };
}

function routeFor(trustState: string): AgentRouteExecutorResult['resolvedRoute'] {
  return trustState === 'certified' ? 'certified_answer' : trustState === 'governed' ? 'semantic_answer' : 'generated_answer';
}

function answerResult(input: {
  runId: string;
  startedAt: number;
  text: string;
  trustState: 'certified' | 'governed' | 'review_required' | 'blocked';
  title: string;
  evidence: AppTileQuestionEvidence;
  pageRunId: string;
  probeRunId: string;
  result?: { columns: string[]; rows: Array<Record<string, unknown>> };
  analysis?: Record<string, unknown>;
  evaluations: AgentRunEvaluation[];
}): AgentRouteExecutorResult {
  const { evidence, trustState } = input;
  const certified = trustState === 'certified';
  const shownResult = input.result ? { columns: input.result.columns, rows: input.result.rows, rowCount: input.result.rows.length, trustState, answerTier: 'app_view' } : undefined;
  const artifact: AgentRunArtifact = {
    id: `${input.runId}:answer`,
    kind: 'answer',
    title: input.title,
    trustState,
    payload: {
      kind: certified ? 'certified' : 'uncertified',
      route: { tier: 'app_view', label: 'This App’s current results' },
      sourceTier: certified ? 'certified_artifact' : 'app_view',
      certification: certified ? 'certified' : trustState === 'governed' ? 'governed' : 'review_required',
      reviewStatus: certified ? 'certified' : trustState === 'governed' ? 'governed' : 'review_required',
      text: input.text,
      answer: input.text,
      sources: [evidence.tileTitle],
      appTileQuestion: {
        kind: evidence.kind, tileId: evidence.fromTileId, tileTitle: evidence.tileTitle, pageRunId: input.pageRunId, probeRunId: input.probeRunId,
        // The panel offers the other comparison as a follow-up, worded for the tile's grain.
        ...(evidence.kind === 'why' ? { comparison: evidence.comparison ?? 'previous_period' } : {}),
        ...(evidence.grain ? { grain: evidence.grain } : {}),
      },
      ...(shownResult ? { result: shownResult } : {}),
      ...(input.analysis ? { analysis: input.analysis } : {}),
    },
  };
  return {
    summary: input.text,
    answer: input.text,
    status: 'completed',
    trustState,
    stopReason: certified ? 'certified_answer_found' : trustState === 'governed' ? 'governed_semantic_answer' : 'generated_review_required',
    resolvedRoute: routeFor(trustState),
    answerTier: 'app_view',
    ...(shownResult ? { result: shownResult } : {}),
    artifacts: [artifact],
    evaluations: input.evaluations,
    nextActions: [{ id: 'research-gap', label: 'Research deeper', route: 'research' }],
    telemetry: telemetryFrom(input.startedAt),
  };
}

/**
 * "Why did it change?" for a read-only link, which has no Ask: the answer as the link's own panel shows it, with the
 * panel's words, label, second line, checks and table. A run's actions (Research deeper) are not sent.
 */
export function appTileLinkAnswer(result: AgentRouteExecutorResult): Record<string, unknown> {
  return {
    version: 1,
    route: result.resolvedRoute,
    status: result.status,
    trustState: result.trustState,
    summary: result.summary,
    ...(result.answer ? { answer: result.answer } : {}),
    artifacts: result.artifacts,
    evaluations: result.evaluations,
  };
}

/**
 * What the link's answer route says when it cannot answer. Fixed words only: a reader (who can be a read-only link)
 * never gets an error's own text; that goes to the server's log.
 */
export const APP_TILE_ANSWER_WORDS = {
  badAddress: 'This App page address is not valid.',
  noTile: 'Choose a tile’s “Why did it change?” and ask again.',
  noPage: 'This App page could not be found.',
  noAnswer: 'This tile could not answer “Why did it change?”. Refresh the page, then try again.',
  failed: 'This answer is not available. Refresh the page, then try again.',
} as const;

/**
 * The read-only link's "Why did it change?" route (`POST /api/apps/:appId/dashboards/:dashboardId/tile-answer`), apart
 * from the server so each way it can fail is answered with fixed words. `appId` and `dashboardId` are the path's
 * segments as sent (still encoded); `askedAppViewFor` and `answer` are the server's own, as the App panel uses them.
 * An error thrown on the way is logged with `logError` and answered with `APP_TILE_ANSWER_WORDS.failed`.
 */
export function appTileAnswerResponse<Asked>(
  request: { appId: string; dashboardId: string; body: unknown },
  deps: {
    askedAppViewFor: (workspace: Record<string, unknown>) => Asked | undefined;
    answer: (workspace: Record<string, unknown>, asked: Asked) => AgentRouteExecutorResult | undefined;
    logError: (error: unknown) => void;
  },
): { status: number; body: Record<string, unknown> } {
  const decoded = (segment: string): string | undefined => {
    try {
      return decodeURIComponent(segment).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const appId = decoded(request.appId);
  const dashboardId = decoded(request.dashboardId);
  if (!appId || !dashboardId) return { status: 400, body: { error: APP_TILE_ANSWER_WORDS.badAddress } };
  const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
  const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 200) : '');
  const tileId = text(body.tileId);
  const pageRunId = text(body.pageRunId);
  const probeRunId = text(body.probeRunId);
  if (!tileId) return { status: 400, body: { error: APP_TILE_ANSWER_WORDS.noTile } };
  const workspace: Record<string, unknown> = {
    surface: 'apps',
    appId,
    dashboardId,
    ...(pageRunId ? { dashboardRunId: pageRunId } : {}),
    tileId,
    tileQuestion: { kind: 'why', ...(probeRunId ? { runId: probeRunId } : {}), ...(body.comparison === 'previous_year' ? { comparison: 'previous_year' } : {}) },
  };
  try {
    const asked = deps.askedAppViewFor(workspace);
    if (asked === undefined) return { status: 404, body: { error: APP_TILE_ANSWER_WORDS.noPage } };
    const result = deps.answer(workspace, asked);
    if (!result) return { status: 400, body: { error: APP_TILE_ANSWER_WORDS.noAnswer } };
    return { status: 200, body: { answer: appTileLinkAnswer(result) } };
  } catch (error) {
    deps.logError(error);
    return { status: 500, body: { error: APP_TILE_ANSWER_WORDS.failed } };
  }
}

const evaluation = (id: string, label: string, passed: boolean, message: string): AgentRunEvaluation => ({
  id, label, passed, severity: passed ? 'info' : 'warning', message,
});

/**
 * The panel's answer to one tile question, from the probe run's evidence and the tile on screen. `analysisAnswers`
 * is the shared gate: with it off, "Why did it change?" is today's driver analysis under the tile's own label, with no
 * second line, and the other two questions are not offered (`appTileQuestionResult` says so if asked).
 */
export function appTileQuestionResult(input: {
  runId: string;
  startedAt: number;
  evidence: AppTileQuestionEvidence;
  /** The tile as it shows on the page run on screen. */
  tile: AppViewTileV1 | undefined;
  pageRunId: string;
  probeRunId: string;
  analysisAnswers: boolean;
}): AgentRouteExecutorResult {
  const { evidence, startedAt } = input;
  if (evidence.kind !== 'why' && !input.analysisAnswers) return appTileQuestionReply('This question is not available here.', startedAt);
  if (evidence.error) return appTileQuestionReply(`“${evidence.tileTitle}” could not answer this: ${evidence.error}`, startedAt);
  const tileTrust = evidence.trust?.state ?? 'review';
  if (evidence.kind === 'why' && evidence.driver) return whyResult(input, evidence.driver, tileTrust);
  // A forecast or a check against history is never Certified (contract D4): the tile's own trust decides between
  // From Metrics and AI-generated, as Ask decides for a series answer.
  const seriesTrust: 'governed' | 'review_required' = tileTrust === 'certified' || tileTrust === 'governed' ? 'governed' : 'review_required';
  if (evidence.kind === 'unusual' && evidence.unusual) return unusualResult(input, evidence.unusual, seriesTrust);
  if (evidence.kind === 'next' && evidence.forecast) return nextResult(input, evidence.forecast, seriesTrust);
  return appTileQuestionReply(`“${evidence.tileTitle}” could not answer this.`, startedAt);
}

/**
 * An engine's reason for not answering, framed as the panel's other refusals are. A full sentence of the engine's own
 * stays as it is; a short reason ("the series has no values") is put after the tile's name. The engine's words are kept.
 */
export function couldNotAnswer(tileTitle: string, reason: string): string {
  const text = reason.trim();
  if (!text) return `“${tileTitle}” could not answer this.`;
  if (/^[A-Z“"]/.test(text)) return text;
  return `“${tileTitle}” could not answer this: ${/[.!?]$/.test(text) ? text : `${text}.`}`;
}

/** A member's share of the change as the driver panel shows it: "35%". */
function shareText(share: string | undefined): string | null {
  const value = share === undefined ? Number.NaN : Number(share);
  return Number.isFinite(value) ? `${Math.round(value * 100)}%` : null;
}

function whyResult(input: Parameters<typeof appTileQuestionResult>[0], driver: DriverAnalysisV1, tileTrust: 'certified' | 'governed' | 'review' | 'blocked'): AgentRouteExecutorResult {
  const { evidence } = input;
  const trustState = READER_TO_RUN[tileTrust];
  const current = appTilePeriodLabel(driver.periods.current.start, driver.grain);
  const prior = appTilePeriodLabel(driver.periods.prior.start, driver.grain);
  const top = driver.missingPeriod ? undefined : driver.dimensions[0];
  const rows = (top?.members ?? []).map((member) => ({
    [top!.label]: member.label,
    [prior]: member.prior === undefined ? null : Number(member.prior),
    [current]: member.current === undefined ? null : Number(member.current),
    Change: member.delta === undefined ? null : Number(member.delta),
    ...(driver.measure.additivity === 'additive' ? { 'Share of change': shareText(member.share) } : {}),
  }));
  const columns = top ? [top.label, prior, current, 'Change', ...(driver.measure.additivity === 'additive' ? ['Share of change'] : [])] : [];
  const head = `${driver.summary} ${current} compared with ${prior}.`;
  const evaluations: AgentRunEvaluation[] = [evaluation('app-tile-question', 'Read from this tile', true, `Answered from a comparison of “${evidence.tileTitle}” run with this page's filters; no AI read anything.`)];
  if (!input.analysisAnswers) {
    // Gate off: today's "Why did it move?" analysis, under the tile's own label, with no second line.
    return answerResult({
      runId: input.runId, startedAt: input.startedAt, text: head, trustState, title: `Why ${evidence.tileTitle} moved`, evidence,
      pageRunId: input.pageRunId, probeRunId: input.probeRunId, ...(top ? { result: { columns, rows } } : {}), evaluations,
    });
  }
  const notExact = driver.dimensions.filter((dimension) => !dimension.reconciles).map((dimension) => dimension.label.toLowerCase());
  const addsUp = driver.missingPeriod
    ? { id: 'adds_up', passed: false, required: true, text: driver.summary }
    : notExact.length
      ? { id: 'adds_up', passed: false, required: true, text: `By ${notExact.length > 1 ? `${notExact.slice(0, -1).join(', ')} and ${notExact.at(-1)}` : notExact[0]}, the parts do not add up to the change exactly.` }
      : { id: 'adds_up', passed: true, required: true, text: `Parts add up to the change exactly (${driver.dimensions.length} breakdown${driver.dimensions.length === 1 ? '' : 's'}).` };
  const headline = [
    ...(driver.headline.current !== undefined ? [{ period: driver.periods.current.start, value: Number(driver.headline.current) }] : []),
    ...(driver.headline.prior !== undefined ? [{ period: driver.periods.prior.start, value: Number(driver.headline.prior) }] : []),
  ];
  const matches = headline.length === 2
    ? matchesTileCheck(evidence, input.tile, headline)
    : { id: 'matches_tile' as const, passed: false, required: true as const, text: 'There is no total for both periods to compare with the tile.' };
  const checks = [addsUp, matches];
  const failed = checks.find((check) => !check.passed);
  const line = failed ? undefined : { id: 'exact_breakdown', words: ANALYSIS_LINES.exact_breakdown.words, sentence: ANALYSIS_LINES.exact_breakdown.sentence! };
  const analysis = {
    version: 1,
    trust: tileTrust === 'certified' ? 'certified' : tileTrust === 'governed' ? 'governed' : 'ai_generated',
    ...(line ? { line } : { withheld: failed!.text }),
    checks,
    dimensions: driver.dimensions.map((dimension) => ({ ref: dimension.field, label: dimension.label })),
  };
  const text = line ? `${head}\n\n${line.sentence}` : head;
  return answerResult({
    runId: input.runId, startedAt: input.startedAt, text, trustState, title: `Why ${evidence.tileTitle} changed`, evidence,
    pageRunId: input.pageRunId, probeRunId: input.probeRunId, ...(top ? { result: { columns, rows } } : {}), analysis,
    evaluations: [...evaluations, ...checks.map((check) => evaluation(`app-tile-${check.id}`, check.id === 'adds_up' ? 'Parts add up' : 'Matches the tile', check.passed, check.text))],
  });
}

function unusualResult(input: Parameters<typeof appTileQuestionResult>[0], check: UnusualTileCheckV1, trustState: 'governed' | 'review_required'): AgentRouteExecutorResult {
  const { evidence } = input;
  if (check.status !== 'checked') return appTileQuestionReply(couldNotAnswer(evidence.tileTitle, check.message), input.startedAt);
  const sentence = unusualCheckSentence(check);
  const matches = matchesTileCheck(evidence, input.tile, [{ period: check.target.period, value: check.target.value }]);
  const analysis = {
    version: 1,
    program: 'unusual',
    trust: trustState === 'governed' ? 'governed' : 'ai_generated',
    ...(matches.passed ? { line: { id: 'unusual_vs_history', words: ANALYSIS_LINES.unusual_vs_history.words, sentence } } : { withheld: matches.text }),
    checks: [matches],
    dimensions: [],
  };
  const figure = (value: number) => (Number.isFinite(value) ? value : null);
  return answerResult({
    runId: input.runId, startedAt: input.startedAt, text: sentence, trustState, title: `Is ${evidence.tileTitle} unusual?`, evidence,
    pageRunId: input.pageRunId, probeRunId: input.probeRunId,
    result: {
      columns: ['Period', check.measure.label, 'Expected', 'Low', 'High'],
      rows: [{ Period: check.target.label, [check.measure.label]: figure(check.target.value), Expected: figure(check.rounded.value), Low: figure(check.rounded.low), High: figure(check.rounded.high) }],
    },
    analysis,
    evaluations: [evaluation('app-tile-question', 'Read from this tile', true, `Checked the latest complete period of “${evidence.tileTitle}” against its own history, with this page's filters; no AI read anything.`), evaluation('app-tile-matches_tile', 'Matches the tile', matches.passed, matches.text)],
  });
}

function nextResult(input: Parameters<typeof appTileQuestionResult>[0], forecast: ForecastTileV1, trustState: 'governed' | 'review_required'): AgentRouteExecutorResult {
  const { evidence } = input;
  if (forecast.status === 'unavailable') return appTileQuestionReply(forecast.message, input.startedAt);
  if (forecast.status === 'refused') return appTileQuestionReply(couldNotAnswer(evidence.tileTitle, forecast.message), input.startedAt);
  const last = forecast.history.at(-1);
  const matches = last
    ? matchesTileCheck(evidence, input.tile, [{ period: last.period, value: last.value }])
    : { id: 'matches_tile' as const, passed: false, required: true as const, text: 'The forecast read no history to compare with the tile.' };
  const sentences = [
    ...forecast.points.map((point) => forecastPointSentence(point, forecast.measure.label, forecast.level, forecast.unit)),
    forecastHeldSentence(forecast),
    ...(forecastErrorSentence(forecast) ? [forecastErrorSentence(forecast)!] : []),
    // The long-gap rule: a history read from after a full season with no row says where it starts.
    ...(forecast.startsAfterGap ? [forecast.startsAfterGap.sentence] : []),
  ];
  const line = matches.passed ? forecast.line : undefined;
  const text = line?.sentence ? `${sentences.join(' ')}\n\n${line.sentence}` : sentences.join(' ');
  const analysis = {
    version: 1,
    program: 'forecast',
    trust: trustState === 'governed' ? 'governed' : 'ai_generated',
    ...(line ? { line: { id: line.id, words: line.words, sentence: line.sentence } } : { withheld: matches.text }),
    checks: [
      ...forecast.checks.map((check) => ({ id: check.id, passed: check.status === 'passed', required: false, text: check.reason })),
      matches,
    ],
    dimensions: [],
  };
  return answerResult({
    runId: input.runId, startedAt: input.startedAt, text, trustState, title: `What's next for ${evidence.tileTitle}`, evidence,
    pageRunId: input.pageRunId, probeRunId: input.probeRunId,
    result: {
      columns: ['Period', 'Forecast', 'Low', 'High'],
      rows: forecast.points.map((point) => ({ Period: point.label, Forecast: point.rounded.value, Low: point.rounded.low, High: point.rounded.high })),
    },
    analysis,
    evaluations: [evaluation('app-tile-question', 'Read from this tile', true, `Forecast from the history of “${evidence.tileTitle}”, with this page's filters; no AI read anything.`), evaluation('app-tile-matches_tile', 'Matches the tile', matches.passed, matches.text)],
  });
}
