import { createHash } from 'node:crypto';
import type { DashboardDocument, DashboardFilter, DashboardGridItem, DashboardGridLayout } from './dashboard-document.js';
import { datasetTileVisualizationCompatibility } from './tile-query.js';
import { readDashboardVizStyle } from './viz-style.js';
import { encodingQueryIssues, readDashboardVizEncoding } from './viz-encoding.js';
import { MAX_TILE_DESCRIPTION, MAX_TILE_OWNER, readDashboardCanvas, readDashboardNarrative } from './dashboard-document.js';
import type { DashboardCanvas, DashboardNarrative } from './dashboard-document.js';
import { settleGridLayout } from './grid-layout.js';
import type { DatasetDescriptor } from '../datasets/descriptor.js';
import type { MetricCapabilityContract } from '../contracts/analytical.js';

export type AppBuildAuthoringMode = 'ai' | 'manual';
/**
 * @deprecated The per-App data rule ("Only certified data" / "Also allow data
 * that needs review") is gone (T3). Old drafts keep the stored value; it is
 * read and ignored. Every App can use every source, and trust is shown per
 * tile. Publishing is gated only by the project setting
 * `apps.requireCertifiedToPublish`.
 */
export type AppBuildSourcePolicy = 'governed_only' | 'include_review_required';

/**
 * The source policy every catalog lookup for an App uses since the per-App
 * rule is gone (T3): certified and not-certified sources are both usable,
 * certified first. Deprecated sources stay out.
 */
export const APP_SOURCE_POLICY: AppBuildSourcePolicy = 'include_review_required';
export type AppBuildTemplateId = 'executive_brief' | 'operational_dashboard' | 'investigation' | 'blank';

export interface AppBuildClarification {
  id: string;
  question: string;
  choices: Array<{ id: string; label: string; description?: string }>;
  required: boolean;
  answerId?: string;
}

export interface AppBuildFrame {
  goal: string;
  decision?: string;
  audience?: string;
  metrics: string[];
  dimensions: string[];
  grain?: string;
  timeRange?: string;
  comparison?: string;
  filters: string[];
  desiredOutput?: string;
  clarificationQuestions?: AppBuildClarification[];
}

export interface AppBuildRequirement {
  id: string;
  question: string;
  role: 'kpi' | 'trend' | 'breakdown' | 'detail' | 'narrative' | 'evidence';
  required: boolean;
  measures: string[];
  dimensions: string[];
  filters: string[];
  grain?: string;
}

export interface AppBuildRequirementCoverage {
  requirementId: string;
  status: 'covered' | 'partial' | 'gap';
  sourceIds: string[];
  componentIds: string[];
  reasons: string[];
}

export type AppBuildDraftSourceKind =
  | 'block'
  | 'certified_block'
  | 'governed_semantic'
  | 'review_block'
  | 'review_dql'
  | 'text'
  /** v1 read compatibility; new drafts use governed_semantic. */
  | 'semantic_query'
  /** v1 read compatibility; generated exploration is materialized as review_dql. */
  | 'exploratory_sql';

export type AppBuildSourceLifecycle =
  | 'certified'
  | 'review'
  | 'draft'
  | 'pending_recertification'
  | 'deprecated'
  | 'unknown';

export interface AppBuildSourceCapabilities {
  measures: string[];
  dimensions: string[];
  outputs: string[];
  filters: string[];
  grain?: string;
  chartType?: string;
  allowedVisualizations?: string[];
  /** Field-based dataset projection. Omitted for legacy whole-block sources. */
  dataset?: DatasetDescriptor;
  /**
   * Exact immutable semantic capabilities keyed by metricId.  A model-scoped
   * Dataset may expose several measures; callers must select from this map
   * rather than treating the source-wide Dataset operations as per-metric
   * authority.
   */
  metricCapabilities?: Record<string, MetricCapabilityContract>;
  semanticModelId?: string;
  /**
   * A saved query built from Metrics (what Ask saves from a From Metrics
   * answer): it has no SQL of its own, so its columns are not read as fields
   * and it is not made row-level. It shows as it is: a table, chart or KPI.
   */
  builtFromMetrics?: boolean;
  parameters: Array<{
    name: string;
    type?: string;
    required: boolean;
    hasDefault: boolean;
  }>;
}

export type AppBuildDraftSource = {
  /** Canonical, path-disambiguated source id used by tiles and coverage. */
  id: string;
  kind: AppBuildDraftSourceKind;
  /** Legacy display/execution reference retained for v1/v2 readers. */
  sourceRef: string;
  qualifiedIdentity?: string;
  sourcePath?: string;
  executionRef?: string;
  snapshotId?: string;
  sourceRevision?: string;
  sourceFingerprint?: string;
  receiptId?: string;
  lifecycle?: AppBuildSourceLifecycle;
  capabilities?: AppBuildSourceCapabilities;
  trustState: 'certified' | 'review_required' | 'draft_ready';
  reviewStatus: 'not_required' | 'required' | 'approved';
  /**
   * Checked, not certified yet (design Q1): a field Dataset ZLens checked
   * that nobody certified yet. The App API sets it from the current catalog,
   * never from a browser. Readers see "Not certified yet" on its tiles.
   */
  checked?: boolean;
};

export interface AppBuildReviewTask {
  id: string;
  message: string;
  status: 'open' | 'resolved';
  sourceId?: string;
  pageId?: string;
  tileId?: string;
}

export interface AppBuildRunReceipt {
  id: string;
  pageId: string;
  revision: number;
  snapshotId: string;
  filterFingerprint: string;
  resultFingerprint: string;
  /**
   * Server-issued fingerprint of the executable local-draft content that
   * produced this run. Legacy receipts may omit it for reading only; new
   * receipts cannot preflight or publish without an exact match.
   */
  intentFingerprint?: string;
  createdAt: string;
}

export interface AppBuildPreflightReceipt {
  id: string;
  revision: number;
  proposalHash: string;
  sourceFingerprint: string;
  createdAt: string;
}

/**
 * The one durable authoring aggregate for AI, manual, CLI, and Copilot work.
 * Drafts are local-only. Git-owned App source is produced only by explicit
 * Publish to Project and is never used as the mutable editor backing store.
 */
export interface AppBuildDraft {
  version: 3;
  id: string;
  appId: string;
  name: string;
  /**
   * The published App a draft edits. `fingerprint` is the App's files when the draft was made (a publish over a
   * newer App is refused); `contentFingerprint` is the draft's own name and pages as made from that App
   * (`appBuildDraftContentFingerprint`), so a draft still equal to it is not unpublished changes.
   */
  baseApp?: { appId: string; fingerprint: string; contentFingerprint?: string };
  revision: number;
  proposalHash: string;
  authoringMode: AppBuildAuthoringMode;
  template: AppBuildTemplateId;
  /** @deprecated Read and ignored (T3); never written for new Apps. */
  sourcePolicy?: AppBuildSourcePolicy;
  state: 'local_draft' | 'clarification_required' | 'preflight_ready' | 'project_published';
  frame: AppBuildFrame;
  requirements: AppBuildRequirement[];
  coverage: AppBuildRequirementCoverage[];
  sources: AppBuildDraftSource[];
  pages: DashboardDocument[];
  reviewTasks: AppBuildReviewTask[];
  /** One settled run receipt per page. Any content edit invalidates the set. */
  previewReceipts?: AppBuildRunReceipt[];
  /** @deprecated Early v2 alias for the most recently run page. */
  previewReceipt?: AppBuildRunReceipt;
  preflightReceipt?: AppBuildPreflightReceipt;
  publishedFingerprint?: string;
  createdAt: string;
  updatedAt: string;
}

export type AppBuildDraftOperation =
  | { type: 'set_name'; name: string }
  | { type: 'set_template'; template: AppBuildTemplateId }
  | { type: 'set_frame'; frame: AppBuildFrame }
  /** @deprecated Accepted from older clients and ignored (T3). */
  | { type: 'set_source_policy'; sourcePolicy: AppBuildSourcePolicy }
  | { type: 'set_requirements'; requirements: AppBuildRequirement[]; coverage?: AppBuildRequirementCoverage[] }
  | { type: 'set_coverage'; coverage: AppBuildRequirementCoverage[] }
  | { type: 'upsert_source'; source: AppBuildDraftSource }
  | { type: 'remove_source'; sourceId: string }
  | { type: 'upsert_page'; page: DashboardDocument }
  | { type: 'remove_page'; pageId: string }
  | { type: 'add_tile'; pageId: string; tile: DashboardGridItem }
  | { type: 'update_tile'; pageId: string; tileId: string; patch: Partial<DashboardGridItem> }
  | { type: 'remove_tile'; pageId: string; tileId: string }
  | { type: 'set_filter'; pageId: string; filter: DashboardFilter }
  | { type: 'remove_filter'; pageId: string; filterId: string }
  /** Persist a field-bound interaction on the local page draft. It is a
   * content edit because the next preview must use the new mapping. */
  | { type: 'set_interactions'; pageId: string; interactions?: DashboardDocument['interactions'] }
  | { type: 'set_layout'; pageId: string; layout: DashboardGridLayout & { responsive?: DashboardDocument['layout']['responsive'] } }
  /** Story layout (RFC 0008 step 8); `null` removes it. Text with a literal number is refused. */
  | { type: 'set_narrative'; pageId: string; narrative: DashboardNarrative | null }
  /** Governed HTML page (RFC 0008 step 9); `null` removes it. Unsafe markup is refused. */
  | { type: 'set_canvas'; pageId: string; canvas: DashboardCanvas | null }
  | { type: 'set_review_task'; task: AppBuildReviewTask }
  | { type: 'remove_review_task'; taskId: string }
  | { type: 'set_preview_receipt'; receipt: AppBuildRunReceipt }
  /**
   * Server-issued invalidation for a page whose latest full preview was
   * incomplete. It deliberately carries the receipt observed when that run
   * began so a late result cannot erase a newer successful preview.
   */
  | { type: 'clear_preview_receipt'; pageId: string; expectedReceiptId?: string };

/** The longest App name drawn from a description; the author can rename it. */
export const APP_NAME_FROM_GOAL_MAX = 60;

/** Words a name never ends on: a name cut after one reads as a sentence cut off ("… did in"). */
const NAME_TAIL_WORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'from', 'for', 'with', 'by', 'and', 'or', 'but', 'as', 'did', 'do',
  'does', 'how', 'what', 'which', 'who', 'each', 'every', 'per', 'vs', 'versus', 'their', 'its', 'our', 'my', 'your',
  'is', 'are', 'was', 'were', 'that', 'than', 'into', 'over', 'across', 'between', 'about', 'see', 'show', 'shown',
]);
/** How a request starts before it says what it is about: "Help a Warriors fan see how …", "Show me …". */
const NAME_LEAD_INS = [
  /^(?:please\s+)?help\s+(?:\S+\s+){0,4}?(?:see|understand|track|follow|know|check|review|explore|monitor|compare|find)\s+/i,
  // "Give a coach one page with …", "Give me a view of …" (V13).
  /^(?:please\s+)?give\s+(?:\S+\s+){0,3}?(?:page|view|dashboard|report|app|summary)\s+(?:with|of|showing|on|about|for)\s+/i,
  /^(?:please\s+)?(?:show|give|tell)\s+(?:me|us|them)\s+/i,
  /^(?:please\s+)?show\s+/i,
  // "Compare how the Warriors scored …" is about the Warriors' scoring (V13).
  /^(?:please\s+)?compare\s+how\s+/i,
  /^(?:please\s+)?(?:build|create|make|design)\s+(?:me\s+|us\s+)?(?:a|an)\s+(?:\S+\s+){0,2}?(?:dashboard|app|page|report|view)\s+(?:that\s+shows|showing|for|of|about|on|with|to\s+(?:show|see|track))\s+/i,
  /^I\s+(?:want|need|would\s+like)\s+(?:to\s+)?(?:see|know|track|understand|follow)\s+/i,
  // Not "who": "Who led the Lakers in rebounds" without it is a fragment (V13: "Led the Los Angeles Lakers …").
  /^(?:how|what|which|where|when)\s+/i,
  /^(?:the|a|an)\s+/i,
];

/** The text without any of these characters at its end. A loop, not a regular expression: linear on any input. */
function trimEndOf(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && (characters.includes(text[end - 1]!) || /\s/.test(text[end - 1]!))) end -= 1;
  return text.slice(0, end);
}

/** Where a long line's first clause ends: ":", ";", ". ", " – ", or ", with" and the like; -1 when it has none. */
function firstClauseEnd(line: string): number {
  const ends = [line.indexOf(':'), line.indexOf(';'), line.indexOf('. '), line.indexOf(' – '), line.indexOf(' — '), line.indexOf(' - ')];
  const comma = /, (?=(?:with|showing|including|and|so|plus)\b)/.exec(line);
  if (comma) ends.push(comma.index);
  const found = ends.filter((index) => index > 0);
  return found.length ? Math.min(...found) : -1;
}

/** The name's words, never ending on a word that needs more after it, nor on a comma or a colon. */
function withoutDanglingTail(text: string): string {
  const words = trimEndOf(text, ',;:.-–—').split(' ');
  while (words.length > 1 && NAME_TAIL_WORDS.has(words[words.length - 1]!.toLowerCase().replace(/[^a-z]/g, ''))) words.pop();
  return trimEndOf(words.join(' '), ',;:.-–—(');
}

/**
 * An App name from what the App is for: a full short title, never a sentence cut off (V12: "Help a Warriors
 * fan see how the Golden State Warriors did in"). The first line of the description, at most 60 characters:
 * its first clause when the line is longer, without the request's lead-in ("Help a Warriors fan see how
 * the"), "did in each season" read as "by season", and never ending on a word like "in" or "the".
 */
export function appNameFromGoal(goal: string | undefined | null, max = APP_NAME_FROM_GOAL_MAX): string {
  return appNameFromGoalParts(goal, max).name;
}

/**
 * The name `appNameFromGoal` gives, and whether it had to be cut between words to fit (`cut`): such a name is
 * a placeholder, replaced by the planner's title or one built from the picks once AI has planned (V13).
 */
export function appNameFromGoalParts(goal: string | undefined | null, max = APP_NAME_FROM_GOAL_MAX): { name: string; cut: boolean } {
  // Bounded: a name is read from the first 1,000 characters of a description.
  const firstLine = String(goal ?? '').slice(0, 1000).split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  if (!firstLine) return { name: '', cut: false };
  let name = firstLine;
  // A long line is named by its first clause: what comes before ": the details".
  if (name.length > max) {
    const end = firstClauseEnd(name);
    const clause = end > 0 ? name.slice(0, end).trim() : name;
    if (clause.split(' ').length >= 2) name = clause;
  }
  for (const leadIn of NAME_LEAD_INS) {
    const rest = name.replace(leadIn, '');
    if (rest !== name && rest.split(' ').length >= 2) name = rest;
  }
  name = name
    .replace(/\b(?:did|do|does|performed|perform|fared|went|are\s+doing|is\s+doing|have\s+done|has\s+done)\s+(?:in\s+|over\s+|across\s+|during\s+)?(?:each|every)\s+(season|year|month|quarter|week|day|game)\b/i, 'by $1')
    .replace(/ (?:from|between) (\d{4}) (?:to|and|through|-|–) (\d{4})\b/i, ', $1–$2');
  name = trimEndOf(name, '.!?');
  // Too long: the first part of a list ("Top scorers in the 2016 playoffs" of "… and how many points each one
  // scored"), never a sentence cut off mid-phrase when a whole part fits (V13).
  if (name.length > max) {
    // The first part of a list ("Top scorers in the 2016 playoffs" of "… and how many points each one scored"),
    // in shorter words for the same thing when it does not fit ("in the 2009 season" is "in 2009"), never a
    // sentence cut off mid-phrase when a whole part fits (V13).
    const firstParts = (text: string): string => {
      let head = '';
      for (const part of text.split(/\s+(?:and|plus|as well as)\s+/i)) {
        const next = head ? `${head} and ${part}` : part;
        if (next.length > max) break;
        head = next;
      }
      return head && head.split(' ').length >= 2 ? head : text;
    };
    const shorter = (text: string): string => text
      .replace(/\bin the (\d{4}) season\b/gi, 'in $1')
      .replace(/\bin the (\d{4})\b/gi, 'in $1')
      .replace(/\bscored per game\b/gi, 'points per game');
    const first = firstParts(name);
    name = first.length <= max ? first : firstParts(shorter(name));
  }
  let cut = false;
  if (name.length > max) {
    const end = name.slice(0, max + 1);
    const atWord = end.lastIndexOf(' ');
    name = atWord >= Math.floor(max / 2) ? end.slice(0, atWord) : name.slice(0, max);
    cut = true;
  }
  name = withoutDanglingTail(name);
  return { name: name.charAt(0).toUpperCase() + name.slice(1), cut };
}

export function createAppBuildDraft(input: {
  id: string;
  appId: string;
  name?: string;
  baseApp?: AppBuildDraft['baseApp'];
  authoringMode: AppBuildAuthoringMode;
  template?: AppBuildTemplateId;
  /** @deprecated Ignored (T3): new Apps have no per-App data rule. */
  sourcePolicy?: AppBuildSourcePolicy;
  frame: AppBuildFrame;
  requirements?: AppBuildRequirement[];
  coverage?: AppBuildRequirementCoverage[];
  sources?: AppBuildDraftSource[];
  pages?: DashboardDocument[];
  reviewTasks?: AppBuildReviewTask[];
  now?: string;
}): AppBuildDraft {
  const now = input.now ?? new Date().toISOString();
  const clarifications = input.frame.clarificationQuestions ?? [];
  const needsClarification = clarifications.some((question) => question.required && !question.answerId);
  const draftWithoutHash = {
    version: 3 as const,
    id: input.id,
    appId: input.appId,
    name: input.name?.trim() || appNameFromGoal(input.frame.goal) || input.appId,
    ...(input.baseApp ? { baseApp: input.baseApp } : {}),
    revision: 1,
    authoringMode: input.authoringMode,
    template: input.template ?? 'blank',
    state: needsClarification ? 'clarification_required' as const : 'local_draft' as const,
    frame: input.frame,
    requirements: input.requirements ?? [],
    coverage: input.coverage ?? [],
    sources: input.sources ?? [],
    pages: input.pages ?? [],
    reviewTasks: input.reviewTasks ?? [],
    createdAt: now,
    updatedAt: now,
  };
  assertAppBuildDraftPolicy(draftWithoutHash);
  return { ...draftWithoutHash, proposalHash: appBuildDraftHash(draftWithoutHash) };
}

/** A new local App Build Draft id, in the one format every entry point uses. */
export function newAppBuildDraftId(now = Date.now()): string {
  return `build_${now}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The empty first page of a new local App Build Draft. App Studio, Ask and
 * MCP all start from this page; its domain is the App's domain.
 */
export function createBlankAppBuildPage(input: {
  name: string;
  goal?: string;
  domain?: string;
  audience?: string;
}): DashboardDocument {
  const items: DashboardGridItem[] = [];
  return {
    version: 2,
    id: 'overview',
    metadata: {
      title: 'Overview',
      description: input.goal?.trim() || `Local draft canvas for ${input.name}`,
      domain: input.domain?.trim() || 'general',
      audience: input.audience?.trim() || 'stakeholders',
      visibility: 'private',
      lifecycle: 'draft',
    },
    layout: {
      kind: 'grid', cols: 12, rowHeight: 80, items,
      responsive: {
        wide: { kind: 'grid', cols: 12, rowHeight: 80, items },
        medium: { kind: 'grid', cols: 6, rowHeight: 80, items },
        narrow: { kind: 'grid', cols: 1, rowHeight: 80, items },
      },
    },
  };
}

export function applyAppBuildDraftOperations(
  draft: AppBuildDraft,
  expectedRevision: number,
  operations: AppBuildDraftOperation[],
  now = new Date().toISOString(),
): AppBuildDraft {
  if (draft.revision !== expectedRevision) {
    throw new Error(`APP_BUILD_REVISION_CONFLICT: expected ${expectedRevision}, current ${draft.revision}`);
  }
  if (operations.length === 0) return draft;
  let next: AppBuildDraft = structuredClone(draft);
  for (const operation of operations) next = applyOperation(next, operation);
  next = reconcileCoverageReferences(next);
  const contentChanged = operations.some((operation) => (
    operation.type !== 'set_preview_receipt' && operation.type !== 'clear_preview_receipt'
  ));
  const settledDataChanged = operations.some((operation) => !operationPreservesSettledData(draft, operation));
  next.updatedAt = now;
  if (contentChanged) {
    next.revision += 1;
    if (settledDataChanged) {
      delete next.previewReceipts;
      delete next.previewReceipt;
    } else {
      if (next.previewReceipts) next.previewReceipts = next.previewReceipts.map((receipt) => ({ ...receipt, revision: next.revision }));
      if (next.previewReceipt) next.previewReceipt = { ...next.previewReceipt, revision: next.revision };
    }
    delete next.preflightReceipt;
    delete next.publishedFingerprint;
    const needsClarification = (next.frame.clarificationQuestions ?? [])
      .some((question) => question.required && !question.answerId);
    next.state = needsClarification ? 'clarification_required' : 'local_draft';
    next.proposalHash = appBuildDraftHash({ ...next, proposalHash: undefined });
  }
  assertAppBuildDraftPolicy(next);
  return next;
}

/**
 * Coverage is part of the aggregate, not an independent planner memo. Keep its
 * references aligned after source/page/tile mutations so a removed component
 * can never remain reported as covered or block publication as a ghost gap.
 */
function reconcileCoverageReferences(draft: AppBuildDraft): AppBuildDraft {
  const sourceIds = new Set(draft.sources.map((source) => source.id));
  const componentIds = new Set(draft.pages.flatMap((page) => page.layout.items.map((item) => item.i)));
  return {
    ...draft,
    coverage: draft.coverage.map((item) => {
      const validSourceIds = item.sourceIds.filter((sourceId) => sourceIds.has(sourceId));
      const validComponentIds = item.componentIds.filter((componentId) => componentIds.has(componentId));
      return {
        ...item,
        sourceIds: validSourceIds,
        componentIds: validComponentIds,
        status: validSourceIds.length > 0 && validComponentIds.length > 0 ? item.status : 'gap',
      };
    }),
  };
}

/**
 * Turning off the "unusual" marker (advanced analytics) patches it to null;
 * the tile drops the key rather than keeping a null in the page.
 */
export function withoutClearedSeriesKeys(tile: DashboardGridItem): DashboardGridItem {
  const record = tile as DashboardGridItem & Record<string, unknown>;
  if (record.unusual !== null && record.forecast !== null) return tile;
  const { unusual, forecast, ...rest } = record;
  return { ...rest, ...(unusual ? { unusual } : {}), ...(forecast ? { forecast } : {}) } as DashboardGridItem;
}

/**
 * A tile's fields that only present its result: changing one keeps the page's settled run, and the run's receipt
 * does not name them (`appBuildPreviewIntentFingerprint`), so the publish check agrees that the run still holds.
 */
const TILE_PRESENTATION_KEYS: ReadonlySet<string> = new Set(['title', 'description', 'owner', 'viz', 'display', 'x', 'y', 'w', 'h', 'sectionId']);

function operationPreservesSettledData(draft: AppBuildDraft, operation: AppBuildDraftOperation): boolean {
  if (operation.type === 'set_preview_receipt' || operation.type === 'clear_preview_receipt') return true;
  // Story text only presents results; it changes no query.
  if (operation.type === 'set_narrative' || operation.type === 'set_canvas') return true;
  // Marking a check resolved (or opening one) changes no query: the page keeps its run, and the publish checklist
  // loses only that check.
  if (operation.type === 'set_review_task') return true;
  if (operation.type === 'update_tile') {
    return Object.keys(operation.patch).every((key) => TILE_PRESENTATION_KEYS.has(key));
  }
  if (operation.type !== 'set_layout') return false;
  const page = draft.pages.find((candidate) => candidate.id === operation.pageId);
  if (!page || page.layout.items.length !== operation.layout.items.length) return false;
  const currentById = new Map(page.layout.items.map((item) => [item.i, item]));
  return operation.layout.items.every((item) => {
    const current = currentById.get(item.i);
    return current !== undefined && JSON.stringify(withoutTileGeometry(item)) === JSON.stringify(withoutTileGeometry(current));
  });
}

function withoutTileGeometry<T extends { x: number; y: number; w: number; h: number }>(item: T): Omit<T, 'x' | 'y' | 'w' | 'h'> {
  const { x: _x, y: _y, w: _w, h: _h, ...contract } = item;
  return contract;
}

export function appBuildDraftHash(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

/**
 * Bind a preview to the full server-owned draft content for one page.
 *
 * This intentionally includes the field query, filters, interactions,
 * parameter bindings, source revisions/contracts, and all other authored
 * content. Receipt/preflight/publication bookkeeping is excluded because it
 * changes after a successful preview without changing what was executed.
 * So is what only presents a tile's result (its place, size, title, chart
 * type): an edit to those keeps the settled run (`operationPreservesSettledData`),
 * and a tile moved after its run must not be refused at publish as "different
 * content" while the Studio says the run still holds. Tiles are taken in id
 * order for the same reason; other arrays retain their authored order. Object
 * keys are canonicalized so a JSON transport cannot mint a different digest
 * for equivalent object content.
 */
export function appBuildPreviewIntentFingerprint(draft: AppBuildDraft, pageId: string): string {
  const found = draft.pages.find((candidate) => candidate.id === pageId);
  if (!found) throw new Error(`App Build page not found: ${pageId}`);
  // The layouts for narrower screens only place the same tiles again, and a move writes them anew.
  const { responsive: _placements, ...layout } = found.layout;
  const page = {
    ...found,
    layout: {
      ...layout,
      items: [...layout.items]
        .sort((left, right) => (left.i < right.i ? -1 : left.i > right.i ? 1 : 0))
        .map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => !TILE_PRESENTATION_KEYS.has(key)))),
    },
  };
  const content = {
    version: 1,
    draftId: draft.id,
    appId: draft.appId,
    name: draft.name,
    baseApp: draft.baseApp,
    authoringMode: draft.authoringMode,
    template: draft.template,
    sourcePolicy: draft.sourcePolicy,
    frame: draft.frame,
    requirements: draft.requirements,
    coverage: draft.coverage,
    sources: draft.sources,
    page,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonicalAppBuildPreviewContent(content))).digest('hex')}`;
}

/**
 * What a reader of an App would see change: its name and its pages, with object keys in one order so an edit that
 * was undone gives the same fingerprint again. Data picked with no tile using it, an AI plan's questions and run
 * receipts are not counted.
 */
export function appBuildDraftContentFingerprint(draft: Pick<AppBuildDraft, 'name' | 'pages'>): string {
  const content = { name: draft.name, pages: draft.pages };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonicalAppBuildPreviewContent(content))).digest('hex')}`;
}

function canonicalAppBuildPreviewContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalAppBuildPreviewContent);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => [key, canonicalAppBuildPreviewContent(entry)]));
}

function applyOperation(draft: AppBuildDraft, operation: AppBuildDraftOperation): AppBuildDraft {
  switch (operation.type) {
    case 'set_name': {
      const name = operation.name.trim();
      if (!name) throw new Error('App name is required');
      return { ...draft, name };
    }
    case 'set_template': return { ...draft, template: operation.template };
    case 'set_frame': return { ...draft, frame: operation.frame };
    // The per-App data rule is gone (T3): an older client's change is ignored.
    case 'set_source_policy': return draft;
    case 'set_requirements': return { ...draft, requirements: operation.requirements, coverage: operation.coverage ?? draft.coverage };
    case 'set_coverage': return { ...draft, coverage: operation.coverage };
    case 'upsert_source': return { ...draft, sources: upsertById(draft.sources, operation.source) };
    case 'remove_source': return {
      ...draft,
      sources: draft.sources.filter((source) => source.id !== operation.sourceId),
      coverage: draft.coverage.map((item) => ({ ...item, sourceIds: item.sourceIds.filter((id) => id !== operation.sourceId) })),
    };
    case 'upsert_page': {
      const normalized = normalizeEditedPage(operation.page);
      // `upsert_page` is the public mutation used by Studio and API callers.
      // A page created after an App filter exists must not silently become an
      // unfiltered escape hatch merely because it has no Dataset tile yet.
      if (draft.pages.some((page) => page.id === normalized.id)) {
        return { ...draft, pages: upsertById(draft.pages, normalized) };
      }
      return {
        ...draft,
        pages: [...draft.pages, inheritAppScopedFiltersForNewPage(draft.pages, normalized)],
      };
    }
    case 'remove_page': return { ...draft, pages: draft.pages.filter((page) => page.id !== operation.pageId) };
    case 'set_review_task': return { ...draft, reviewTasks: upsertById(draft.reviewTasks, operation.task) };
    case 'remove_review_task': return { ...draft, reviewTasks: draft.reviewTasks.filter((task) => task.id !== operation.taskId) };
    case 'set_preview_receipt': return {
      ...draft,
      previewReceipt: operation.receipt,
      previewReceipts: upsertReceiptByPage(
        draft.previewReceipts ?? (draft.previewReceipt ? [draft.previewReceipt] : []),
        operation.receipt,
      ),
    };
    case 'clear_preview_receipt': return clearPreviewReceiptForPage(draft, operation);
    default:
      return updatePage(draft, operation.pageId, (page) => {
        if (operation.type === 'add_tile') {
          if (page.layout.items.some((tile) => tile.i === operation.tile.i)) throw new Error(`Tile already exists: ${operation.tile.i}`);
          return { ...page, layout: { ...page.layout, items: [...page.layout.items, operation.tile] } };
        }
        if (operation.type === 'update_tile') {
          return { ...page, layout: { ...page.layout, items: page.layout.items.map((tile) => tile.i === operation.tileId ? withoutClearedSeriesKeys({ ...tile, ...operation.patch, i: tile.i }) : tile) } };
        }
        if (operation.type === 'remove_tile') {
          // A story block that embedded the removed tile goes with it.
          const narrative = page.narrative
            ? { ...page.narrative, blocks: page.narrative.blocks.filter((block) => block.kind !== 'tile' || block.tileId !== operation.tileId) }
            : undefined;
          return { ...page, ...(narrative ? { narrative } : {}), layout: { ...page.layout, items: page.layout.items.filter((tile) => tile.i !== operation.tileId) } };
        }
        if (operation.type === 'set_canvas') {
          if (operation.canvas === null) {
            const { canvas: _removed, ...rest } = page;
            return rest;
          }
          const errors: string[] = [];
          const canvas = readDashboardCanvas(operation.canvas, new Set(page.layout.items.map((tile) => tile.i)), (message) => errors.push(message));
          if (!canvas) throw new Error(errors.join(' ') || 'The page markup is not valid.');
          return { ...page, canvas };
        }
        if (operation.type === 'set_narrative') {
          if (operation.narrative === null) {
            const { narrative: _removed, ...rest } = page;
            return rest;
          }
          const errors: string[] = [];
          const narrative = readDashboardNarrative(operation.narrative, new Set(page.layout.items.map((tile) => tile.i)), (message) => errors.push(message));
          if (!narrative) throw new Error(errors.join(' ') || 'The story is not valid.');
          return { ...page, narrative };
        }
        if (operation.type === 'set_filter') {
          return { ...page, filters: upsertById(page.filters ?? [], operation.filter) };
        }
        if (operation.type === 'remove_filter') {
          return { ...page, filters: (page.filters ?? []).filter((filter) => filter.id !== operation.filterId) };
        }
        if (operation.type === 'set_interactions') {
          return { ...page, ...(operation.interactions ? { interactions: operation.interactions } : { interactions: undefined }) };
        }
        return { ...page, layout: operation.layout };
      });
  }
}

function updatePage(draft: AppBuildDraft, pageId: string, update: (page: DashboardDocument) => DashboardDocument): AppBuildDraft {
  let found = false;
  const pages = draft.pages.map((page) => {
    if (page.id !== pageId) return page;
    found = true;
    return normalizeEditedPage(update(page));
  });
  if (!found) throw new Error(`Page not found: ${pageId}`);
  return { ...draft, pages };
}

/** A v1 page is upgraded only when an explicit App Studio edit reaches it. */
function normalizeEditedPage(page: DashboardDocument): DashboardDocument {
  // Tiles keep the cells their author gave them; only overlaps move, and
  // empty rows close (RFC 0008 step 5). Row-packing here used to discard
  // every free placement on save.
  const items = settleGridLayout(page.layout.items, 12);
  const fieldBased = page.version === 3 || Boolean(page.datasets?.length) || items.some((item) => Boolean(item.query));
  return {
    ...page,
    // Preserve v3 field bindings through ordinary local-draft edits. Legacy
    // v1/v2 pages remain readable until an explicit edit, as before.
    version: fieldBased ? 3 : 2,
    layout: {
      ...page.layout,
      items,
      responsive: projectResponsiveLayouts(items, page.layout.rowHeight),
    },
  };
}

/**
 * App-level filters are one logical control with page-qualified Dataset
 * bindings.  Copy the control into a new page through the server/reducer,
 * but start every Dataset binding as an explicit empty object.  The author
 * must later choose a real source/field/tile mapping; no field-name fallback
 * or inherited tile inclusion is permitted.
 *
 * Existing v1/v2 pages are deliberately left alone until an explicit edit
 * makes them v3. A newly created page is not legacy state, so a Dataset-bound
 * App filter upgrades it to v3 to retain its explicit empty binding across
 * persisted document parsing.
 */
function inheritAppScopedFiltersForNewPage(
  existingPages: DashboardDocument[],
  page: DashboardDocument,
): DashboardDocument {
  const appScoped = new Map<string, DashboardFilter>();
  for (const existing of existingPages) {
    for (const filter of existing.filters ?? []) {
      if (filter.scope?.app === true && !appScoped.has(filter.id)) appScoped.set(filter.id, filter);
    }
  }
  if (appScoped.size === 0) return page;

  const inheritedIds = new Set(appScoped.keys());
  const pageLocal = (page.filters ?? []).filter((filter) => !inheritedIds.has(filter.id));
  let requiresV3 = page.version === 3;
  const inherited = [...appScoped.values()].map((filter) => {
    const { datasetBindings: _datasetBindings, scope: _scope, ...logical } = filter;
    // `{}` is an explicit Dataset exclusion on a page that has not yet been
    // bound. Presence, rather than a populated mapping, is the authority.
    const isDatasetBound = filter.datasetBindings !== undefined;
    requiresV3 ||= isDatasetBound;
    return {
      ...logical,
      scope: { app: true },
      ...(isDatasetBound ? { datasetBindings: {} } : {}),
    };
  });
  return {
    ...page,
    ...(requiresV3 ? { version: 3 } : {}),
    filters: [...pageLocal, ...inherited],
  };
}

/**
 * Produce a compact, non-overlapping row layout while preserving the author's
 * visual reading order. App Studio uses this after every explicit edit so
 * imported or stale geometry can never place a tile outside the active grid.
 */
export function packDashboardLayoutItems(
  items: DashboardDocument['layout']['items'],
  cols: number,
): DashboardDocument['layout']['items'] {
  const columnCount = Math.max(1, Math.floor(cols));
  let x = 0;
  let y = 0;
  let currentRowHeight = 0;
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => left.item.y - right.item.y || left.item.x - right.item.x || left.index - right.index)
    .map(({ item }) => {
      const width = Math.min(columnCount, Math.max(1, Math.floor(item.w)));
      const height = Math.max(1, Math.floor(item.h));
      if (x + width > columnCount) {
        x = 0;
        y += currentRowHeight || height;
        currentRowHeight = 0;
      }
      const next = { ...item, x, y, w: width, h: height };
      x += width;
      currentRowHeight = Math.max(currentRowHeight, height);
      if (x >= columnCount) {
        x = 0;
        y += currentRowHeight;
        currentRowHeight = 0;
      }
      return next;
    });
}

function projectResponsiveLayouts(
  items: DashboardDocument['layout']['items'],
  rowHeight: number,
): NonNullable<DashboardDocument['layout']['responsive']> {
  const project = (cols: number): DashboardDocument['layout']['items'] => {
    const projected = items.map((item) => {
      const width = cols === 1 ? 1 : Math.min(cols, Math.max(2, Math.ceil(item.w / 2)));
      return { ...item, w: width };
    });
    return packDashboardLayoutItems(projected, cols);
  };
  return {
    wide: { kind: 'grid', cols: 12, rowHeight, items },
    medium: { kind: 'grid', cols: 6, rowHeight, items: project(6) },
    narrow: { kind: 'grid', cols: 1, rowHeight, items: project(1) },
  };
}

function upsertById<T extends { id: string }>(values: T[], next: T): T[] {
  return values.some((value) => value.id === next.id)
    ? values.map((value) => value.id === next.id ? next : value)
    : [...values, next];
}

function upsertReceiptByPage(values: AppBuildRunReceipt[], next: AppBuildRunReceipt): AppBuildRunReceipt[] {
  return values.some((value) => value.pageId === next.pageId)
    ? values.map((value) => value.pageId === next.pageId ? next : value)
    : [...values, next];
}

function clearPreviewReceiptForPage(
  draft: AppBuildDraft,
  operation: Extract<AppBuildDraftOperation, { type: 'clear_preview_receipt' }>,
): AppBuildDraft {
  const receipts = draft.previewReceipts ?? (draft.previewReceipt ? [draft.previewReceipt] : []);
  const existing = receipts.find((receipt) => receipt.pageId === operation.pageId);
  if (operation.expectedReceiptId !== undefined && existing?.id !== operation.expectedReceiptId) {
    throw new Error(`APP_BUILD_PREVIEW_RECEIPT_CONFLICT: page ${operation.pageId} no longer has the receipt observed by this preview.`);
  }
  if (!existing) return draft;
  const remaining = receipts.filter((receipt) => receipt.pageId !== operation.pageId);
  const next: AppBuildDraft = { ...draft };
  if (remaining.length > 0) next.previewReceipts = remaining;
  else delete next.previewReceipts;
  if (draft.previewReceipt?.pageId === operation.pageId) {
    const replacement = remaining.at(-1);
    if (replacement) next.previewReceipt = replacement;
    else delete next.previewReceipt;
  }
  return next;
}

function assertAppBuildDraftPolicy(draft: Omit<AppBuildDraft, 'proposalHash'> | AppBuildDraft): void {
  if (!draft.id.trim() || !draft.appId.trim()) throw new Error('App Build Draft requires id and appId');
  if (!draft.name.trim()) throw new Error('App Build Draft requires a name');
  if (!draft.frame.goal.trim()) throw new Error('App Build Frame requires a goal');
  const sourceIds = new Set<string>();
  for (const source of draft.sources) {
    if (sourceIds.has(source.id)) throw new Error(`Duplicate App source id: ${source.id}`);
    sourceIds.add(source.id);
    if (source.sourceRevision && source.sourceFingerprint && source.sourceRevision !== source.sourceFingerprint) {
      throw new Error(`Source ${source.id} has conflicting revision fingerprints`);
    }
  }
  for (const coverage of draft.coverage) {
    for (const sourceId of coverage.sourceIds) {
      if (!sourceIds.has(sourceId)) throw new Error(`Coverage ${coverage.requirementId} references missing source ${sourceId}`);
    }
  }
  assertAppScopedFilterConsistency(draft.pages);
  for (const page of draft.pages) {
    for (const tile of page.layout.items) {
      if (tile.sourceId && !sourceIds.has(tile.sourceId)) {
        throw new Error(`Tile ${page.id}/${tile.i} references missing source ${tile.sourceId}`);
      }
      if (tile.viz.style !== undefined) {
        const problems: string[] = [];
        readDashboardVizStyle(tile.viz.style, `Tile ${page.id}/${tile.i} viz.style`, (message) => problems.push(message));
        if (problems.length) throw new Error(problems.join('; '));
      }
      if (tile.viz.encoding !== undefined) {
        const problems: string[] = [];
        const encoding = readDashboardVizEncoding(tile.viz.encoding, `Tile ${page.id}/${tile.i} viz.encoding`, (message) => problems.push(message));
        if (encoding && !tile.query) problems.push(`Tile ${page.id}/${tile.i} viz.encoding needs a Dataset field query.`);
        if (encoding && tile.query) problems.push(...encodingQueryIssues(encoding, tile.query).map((issue) => `Tile ${page.id}/${tile.i}: ${issue}`));
        if (problems.length) throw new Error(problems.join('; '));
      }
      for (const [field, max] of [['description', MAX_TILE_DESCRIPTION], ['owner', MAX_TILE_OWNER]] as const) {
        const value = tile[field];
        if (value !== undefined && (typeof value !== 'string' || value.length > max)) {
          throw new Error(`Tile ${page.id}/${tile.i} ${field} must be text of at most ${max} characters.`);
        }
      }
      // Dataset field tiles are a v3-only contract. Existing v1/v2 drafts
      // retain their historic renderer semantics; new or edited v3 tiles
      // cannot persist a scalar visualization that would hide a selection.
      if (page.version === 3 && tile.query) {
        const visualization = datasetTileVisualizationCompatibility(tile.query, tile.viz.type);
        if (!visualization.compatible) {
          throw new Error(`Dataset tile ${page.id}/${tile.i} is incompatible with ${tile.viz.type}: ${visualization.message}`);
        }
      }
    }
  }
}

/**
 * App-scoped dashboard filters are stored once per page so each page can keep
 * its own exact Dataset bindings and explicit exclusions. Their logical
 * control, however, is one App-owned contract. Reject shadowing or diverging
 * definitions here, after every non-UI as well as Studio mutation, rather
 * than relying on a browser to keep matching IDs aligned.
 */
function assertAppScopedFilterConsistency(pages: DashboardDocument[]): void {
  const byId = new Map<string, Array<{ pageId: string; filter: DashboardFilter }>>();
  for (const page of pages) {
    for (const filter of page.filters ?? []) {
      const entries = byId.get(filter.id) ?? [];
      entries.push({ pageId: page.id, filter });
      byId.set(filter.id, entries);
    }
  }
  for (const [id, entries] of byId) {
    if (!entries.some((entry) => entry.filter.scope?.app === true)) continue;
    if (entries.some((entry) => entry.filter.scope?.app !== true)) {
      throw new Error(`App-scoped filter ${id} cannot be shadowed by a page-local filter with the same id.`);
    }
    const expected = appScopedFilterDefinition(entries[0]!.filter);
    for (const entry of entries.slice(1)) {
      if (appScopedFilterDefinition(entry.filter) !== expected) {
        throw new Error(`App-scoped filter ${id} has conflicting definitions on pages ${entries[0]!.pageId} and ${entry.pageId}.`);
      }
    }
    // Older v1/v2 pages remain readable without a conversion on open. Every
    // v3 page, however, is a current Dataset-capable authoring surface and
    // must carry the App control so a direct operation cannot omit it.
    for (const page of pages) {
      if (page.version !== 3) continue;
      const pageFilter = page.filters?.find((filter) => filter.id === id);
      if (!pageFilter) {
        throw new Error(`App-scoped filter ${id} is missing from v3 page ${page.id}. Add the page through the governed App draft operation so it starts explicitly excluded.`);
      }
      if (pageFilter.scope?.app !== true) {
        throw new Error(`App-scoped filter ${id} cannot be shadowed by a page-local filter on v3 page ${page.id}.`);
      }
    }
  }
}

/** Dataset bindings are intentionally omitted: they are page-qualified. */
function appScopedFilterDefinition(filter: DashboardFilter): string {
  return JSON.stringify(canonicalAppBuildPreviewContent({
    id: filter.id,
    type: filter.type,
    label: filter.label,
    default: filter.default,
    options: filter.options,
    bindsTo: filter.bindsTo,
    field: filter.field,
    required: filter.required,
    multiple: filter.multiple,
    timezone: filter.timezone,
    optionSource: filter.optionSource,
    dependsOn: filter.dependsOn,
  }));
}
