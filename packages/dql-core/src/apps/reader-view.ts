import { readerTileTrust, type ReaderTrustItem, type ReaderTrustTile } from './reader-trust.js';
import { isNumericResultColumn, nonMeasureColumnRole } from './result-measures.js';

/**
 * Which tiles an App page's reader view leaves out, and why: one rule for the page (which draws the reader view) and
 * the server (whose answer about the page reads only what the reader sees, fix 3 part A2, 4 Dec 2026).
 *
 * - **Not certified yet**: a generated review section (draft, trust or research placeholder) and an AI pin nobody
 *   certified yet. Shown while editing; hidden from a reader.
 * - **Repeat**: a tile showing what another tile the reader still sees already shows (a static copy of a filtered
 *   tile, the same AI pin asked twice, or the same numbers from the same data with the same trust). A reader sees it
 *   once; the author still sees both while editing.
 *
 * Moved unchanged from the page (`dashboard-presentation.ts`), so it reads tiles in page order and works on tile ids;
 * the page keeps its own tile types. Pure: no I/O.
 */
export interface ReaderViewItem extends ReaderTrustItem {
  i: string;
  title?: string;
  sourceId?: string;
  parameterBindings?: ReadonlyArray<unknown>;
  viz?: { type?: string; options?: unknown };
  display?: { component?: string; trustState?: string; rationale?: string } | null;
}

export interface ReaderViewResult {
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
}

export interface ReaderViewTile extends ReaderTrustTile {
  result?: ReaderViewResult | null;
  blockId?: string;
  blockPath?: string;
  citation?: { path?: string } | null;
  filters?: { applied?: ReadonlyArray<unknown> } | null;
  dataset?: (NonNullable<ReaderTrustTile['dataset']> & { sourceId?: string }) | null;
  aiPin?: { certification?: string; reviewStatus?: string; question?: unknown; analysisPlan?: unknown; result?: unknown } | null;
}

export type ReaderTileResults = ReadonlyMap<string, ReaderViewTile>;

/** Why the reader view leaves a tile out. */
export type ReaderHiddenReason = 'not_certified' | 'repeat';

/** The parts of a page document that decide how a reader sees it (DashboardRenderer's view modes). */
export interface ReaderViewPage {
  layout: { items: ReadonlyArray<ReaderViewItem> };
  narrative?: { presentation?: string } | null;
  canvas?: unknown;
  sections?: ReadonlyArray<unknown> | null;
  story?: unknown;
}

/** A tile's saved query: `block.blockId`, else `block.ref`. */
export function readerItemBlockId(item: Pick<ReaderViewItem, 'block'>): string | null {
  const block = item.block;
  if (!block || typeof block !== 'object') return null;
  const record = block as { blockId?: unknown; ref?: unknown };
  const id = 'blockId' in record ? record.blockId : record.ref;
  return typeof id === 'string' ? id : null;
}

/** A generated review section: a trust or research placeholder, or a narrative still marked as a draft. */
export function isReaderHiddenReviewTile(item: ReaderViewItem): boolean {
  if (readerItemBlockId(item) || item.aiPin) return false;
  const genUi = readerGenUi(item);
  const component = genUi?.component ?? item.display?.component;
  const role = genUi?.role ?? roleForDisplayComponent(component);
  const trustState = coerceTrustState(String(genUi?.trustState ?? item.display?.trustState ?? 'review_required'));
  if (component === 'TrustCallout' || component === 'ResearchActions' || role === 'trust' || role === 'research') return true;
  if (component !== 'NarrativePanel' && component !== 'BusinessBrief') return false;
  if (trustState === 'certified') return false;
  const text = [
    item.title,
    (item.text as { markdown?: unknown } | undefined)?.markdown,
    item.display?.rationale,
    genUi?.rationale,
    genUi?.insightTitle,
  ].filter(Boolean).join(' ').toLowerCase();
  return /\b(draft ready|review-required|review required|missing evidence|missing proof|trust gap|research drilldown|promote to a certified block|generated review placeholder|generated section)\b/.test(text);
}

/** An AI pin nobody certified yet. */
export function isUncertifiedAiPinReaderTile(item: ReaderViewItem, tile?: ReaderViewTile): boolean {
  if (!item.aiPin) return false;
  const certification = tile?.aiPin?.certification;
  const reviewStatus = tile?.aiPin?.reviewStatus;
  return certification !== 'certified' && reviewStatus !== 'certified';
}

/**
 * The grid tiles a reader sees, of `items` (tiles already past `isReaderHiddenReviewTile`): every AI pin nobody
 * certified yet is left out, then each tile that repeats another is folded into it. In page order.
 */
export function readerGridShownTileIds(items: ReadonlyArray<ReaderViewItem>, tileResults: ReaderTileResults): Set<string> {
  const reviewed = items.filter((item) => !isUncertifiedAiPinReaderTile(item, tileResults.get(item.i)));
  return new Set(foldReaderRepeats(reviewed, tileResults).map((item) => item.i));
}

/**
 * The tiles left once each tile that repeats another is folded into it. A tile is folded only into a tile the
 * reader still sees, so two tiles never hide each other: when each repeats the other, the later one on the page
 * is folded and the earlier one stays (V18 p9: Nation = FRANCE hid both the bar and the table it narrowed, and
 * France showed nowhere).
 */
function foldReaderRepeats(items: ReadonlyArray<ReaderViewItem>, tileResults: ReaderTileResults): ReaderViewItem[] {
  const order = new Map(items.map((item, index) => [item.i, index]));
  const repeats = new Map(items.map((item) => [
    item.i,
    new Set(items.filter((candidate) => candidate.i !== item.i && repeatsReaderTile(item, candidate, items, tileResults)).map((candidate) => candidate.i)),
  ]));
  const hidden = new Set<string>();
  const kept = new Set<string>();
  for (const item of items) {
    if (kept.has(item.i)) continue;
    const index = order.get(item.i)!;
    const partner = Array.from(repeats.get(item.i)!).find((id) => {
      if (hidden.has(id)) return false;
      // A later tile that repeats this one is the one folded, not this one.
      return !(order.get(id)! > index && repeats.get(id)!.has(item.i));
    });
    if (!partner) continue;
    hidden.add(item.i);
    kept.add(partner);
  }
  return items.filter((item) => !hidden.has(item.i));
}

/** Whether a reader sees `item` already in `candidate`: a static copy of a filtered tile, a repeated AI pin, or the same numbers. */
function repeatsReaderTile(
  item: ReaderViewItem,
  candidate: ReaderViewItem,
  items: ReadonlyArray<ReaderViewItem>,
  tileResults: ReaderTileResults,
): boolean {
  return isRedundantStaticReaderPair(item, candidate, tileResults)
    || isDuplicateAiPinReaderPair(item, candidate, items, tileResults)
    || isRepeatedResultReaderPair(item, candidate, items, tileResults);
}

/**
 * The tiles a reader sees on a page told in story sections: every tile, the not-certified-yet ones too (they are
 * badged in their own section), but the same numbers once (V13 retest: "Warriors 2016 scoring" said a tile was
 * hidden while both near-duplicate charts still showed).
 */
export function readerStoryShownTileIds(items: ReadonlyArray<ReaderViewItem>, tileResults: ReaderTileResults): Set<string> {
  return new Set(items.filter((item) => !isRepeatedResultReaderTile(item, items, tileResults)).map((item) => item.i));
}

/**
 * The tiles the reader view of this page leaves out, and why, as the page draws it for a reader
 * (`DashboardRenderer`): a canvas page places every tile itself; a story page shows the grid's tiles; a page told
 * in sections shows every tile but a repeat; any other page is the grid. A page whose grid shows no tile shows none.
 */
export function readerHiddenTiles(page: ReaderViewPage, tileResults: ReaderTileResults): Map<string, ReaderHiddenReason> {
  const items = page.layout.items;
  const hidden = new Map<string, ReaderHiddenReason>();
  const reason = (item: ReaderViewItem): ReaderHiddenReason => (isReaderHiddenReviewTile(item) || isUncertifiedAiPinReaderTile(item, tileResults.get(item.i)) ? 'not_certified' : 'repeat');
  const base = items.filter((item) => !isReaderHiddenReviewTile(item));
  const grid = readerGridShownTileIds(base, tileResults);
  const shown = grid.size === 0
    ? grid
    : page.narrative?.presentation === 'canvas' && page.canvas
      ? new Set(items.map((item) => item.i))
      : page.narrative?.presentation !== 'story' && !page.story && page.sections && page.sections.length > 0
        ? readerStoryShownTileIds(items, tileResults)
        : grid;
  for (const item of items) if (!shown.has(item.i)) hidden.set(item.i, reason(item));
  return hidden;
}

/**
 * A chart that shows exactly the numbers of a chart before it on the page, from the same data and with the same
 * trust (V12: the tester's "Warriors 2016 scoring" showed "Max POINTS PER GAME by game type" beside "POINTS PER
 * GAME by game type", the same two bars of one saved query). A reader sees it once; the author still sees both
 * while editing. Never folded: a tile from other data or with other trust (every Not certified yet tile stays in
 * view), a single number (two KPIs can agree by chance), and a table beside a chart (the exact figures).
 */
export function isRepeatedResultReaderTile(
  item: ReaderViewItem,
  items: ReadonlyArray<ReaderViewItem>,
  tileResults: ReaderTileResults,
): boolean {
  return items.some((candidate) => isRepeatedResultReaderPair(item, candidate, items, tileResults));
}

/** Whether `item` shows the numbers of `candidate`, a tile before it on the page (see `isRepeatedResultReaderTile`). */
function isRepeatedResultReaderPair(
  item: ReaderViewItem,
  candidate: ReaderViewItem,
  items: ReadonlyArray<ReaderViewItem>,
  tileResults: ReaderTileResults,
): boolean {
  if (item.text || item.aiPin || candidate.text || candidate.aiPin) return false;
  const index = items.findIndex((entry) => entry.i === item.i);
  const candidateIndex = items.findIndex((entry) => entry.i === candidate.i);
  if (candidateIndex < 0 || candidateIndex >= index) return false;
  const tile = tileResults.get(item.i);
  const fingerprint = shownNumbersFingerprint(item, tile);
  if (!fingerprint) return false;
  const trust = readerTileTrust(item, tile)?.state;
  const sources = tileSourceKeys(item, tile);
  if (!trust || sources.size === 0) return false;
  const candidateTile = tileResults.get(candidate.i);
  if (shownNumbersFingerprint(candidate, candidateTile) !== fingerprint) return false;
  if (readerTileTrust(candidate, candidateTile)?.state !== trust) return false;
  const candidateSources = tileSourceKeys(candidate, candidateTile);
  return Array.from(sources).some((key) => candidateSources.has(key));
}

/** Where a tile's numbers come from: its source id, its saved query, and the saved query's file. */
function tileSourceKeys(item: ReaderViewItem, tile?: ReaderViewTile): Set<string> {
  const keys = [
    item.sourceId,
    tile?.dataset?.sourceId,
    readerItemBlockId(item),
    tile?.blockId,
    tile?.blockPath,
    tile?.citation?.path,
  ];
  return new Set(keys.filter((key): key is string => typeof key === 'string' && key.trim().length > 0).map((key) => key.trim().toLowerCase().replace(/^\.\//, '')));
}

/** The rows a tile shows (two or more), as values in column order whatever the columns are called, and whether it is a table. */
function shownNumbersFingerprint(item: ReaderViewItem, tile?: ReaderViewTile): string | null {
  if (tile?.status !== 'ok' || !tile.result) return null;
  const numbers = shownRowsFingerprint(tile.result);
  if (!numbers) return null;
  const shape = item.viz?.type === 'table' ? 'table' : 'chart';
  return `${shape}\u0002${numbers}`;
}

// Each pair of tiles is compared, so a result's rows are read once per result, not once per pair.
const shownRowsFingerprints = new WeakMap<ReaderViewResult, string | null>();

function shownRowsFingerprint(result: ReaderViewResult): string | null {
  if (shownRowsFingerprints.has(result)) return shownRowsFingerprints.get(result)!;
  const rows = result.rows ?? [];
  const columns = result.columns?.length ? result.columns : Object.keys(rows[0] ?? {});
  let fingerprint: string | null = null;
  if (rows.length >= 2 && columns.length >= 2 && rows.some((row) => columns.some((column) => typeof row[column] === 'number'))) {
    const value = (raw: unknown) => typeof raw === 'number' ? Number(raw.toPrecision(10)).toString() : canonicalReaderValue(raw);
    const tuples = rows.map((row) => columns.map((column) => value(row[column])).join('\u0001')).sort();
    fingerprint = `${columns.length}\u0002${tuples.join('\u0003')}`;
  }
  shownRowsFingerprints.set(result, fingerprint);
  return fingerprint;
}

/** Whether `item` is an AI pin asking what `candidate`, a pin before it on the page, already answers. */
function isDuplicateAiPinReaderPair(
  item: ReaderViewItem,
  candidate: ReaderViewItem,
  items: ReadonlyArray<ReaderViewItem>,
  tileResults: ReaderTileResults,
): boolean {
  if (!item.aiPin || !candidate.aiPin || candidate.i === item.i) return false;
  const index = items.findIndex((entry) => entry.i === item.i);
  const candidateIndex = items.findIndex((entry) => entry.i === candidate.i);
  if (candidateIndex < 0 || candidateIndex >= index) return false;
  const fingerprint = aiPinReaderFingerprint(item, tileResults.get(item.i));
  return Boolean(fingerprint) && aiPinReaderFingerprint(candidate, tileResults.get(candidate.i)) === fingerprint;
}

function aiPinReaderFingerprint(item: ReaderViewItem, tile?: ReaderViewTile): string {
  const pin = tile?.aiPin;
  const plan = pin?.analysisPlan && typeof pin.analysisPlan === 'object'
    ? pin.analysisPlan as Record<string, unknown>
    : null;
  const question = normalizeAiPinText(pin?.question) || normalizeAiPinText(item.title);
  const sourceBlock = normalizeAiPinText(plan?.sourceBlockId);
  const sourceTile = normalizeAiPinText(plan?.sourceTileId);
  const result = pin?.result ? aiPinResultFingerprint(pin.result) : '';
  if (!question && !sourceBlock && !sourceTile) return '';
  return [question, sourceBlock, sourceTile, result].filter(Boolean).join('|');
}

function normalizeAiPinText(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function aiPinResultFingerprint(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const record = result as { columns?: unknown; rows?: unknown };
  const columns = Array.isArray(record.columns) ? record.columns.map((column) => String(column).toLowerCase()).join(',') : '';
  const rows = Array.isArray(record.rows) ? record.rows.slice(0, 8).map((row) => stableFingerprintValue(row)).join(';') : '';
  return columns || rows ? `${columns}:${rows}` : '';
}

function stableFingerprintValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.map(stableFingerprintValue).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${key}:${stableFingerprintValue(record[key])}`).join(',')}}`;
}

/**
 * Whether `item` is a static saved-query tile showing what `candidate`, a tile the page's filters reach, already
 * shows. A tile a filter narrowed is never static, whether the filter is bound to it or set for this session only
 * (V18 p9: Nation = FRANCE narrowed the bar and the table of one saved query, each found the other filtered with
 * the same France row, and both were hidden).
 */
function isRedundantStaticReaderPair(
  item: ReaderViewItem,
  candidate: ReaderViewItem,
  tileResults: ReaderTileResults,
): boolean {
  if (candidate.i === item.i || item.aiPin || !readerItemBlockId(item)) return false;
  const tile = tileResults.get(item.i);
  const candidateTile = tileResults.get(candidate.i);
  if (isFilterAwareReaderItem(item, tile) || !isFilterAwareReaderItem(candidate, candidateTile)) return false;
  const fingerprint = tile?.result ? readerResultFingerprint(tile.result) : null;
  const candidateFingerprint = candidateTile?.result ? readerResultFingerprint(candidateTile.result) : null;
  return Boolean(fingerprint && candidateFingerprint && sameReaderFingerprint(fingerprint, candidateFingerprint));
}

function isFilterAwareReaderItem(item: ReaderViewItem, tile?: ReaderViewTile): boolean {
  return Boolean(item.parameterBindings?.length || tile?.filters?.applied?.length);
}

function readerResultFingerprint(result: ReaderViewResult): { columns: string; label: string; metric: string; metricValue: string; rows: number } | null {
  const rows = result.rows ?? [];
  if (!rows.length) return null;
  const columns = result.columns?.length ? result.columns : Object.keys(rows[0] ?? {});
  if (!columns.length) return null;
  const labelColumn = pickStoryLabelColumn(columns, rows);
  const metricColumn = pickStoryMetricColumn(columns, rows);
  const first = rows[0]!;
  return {
    columns: columns.map((column) => column.toLowerCase()).sort().join('|'),
    label: labelColumn ? canonicalReaderValue(first[labelColumn]) : '',
    metric: metricColumn?.toLowerCase() ?? '',
    metricValue: metricColumn ? canonicalReaderValue(first[metricColumn]) : '',
    // All 25 nations led by France are not the one France row a filter left.
    rows: rows.length,
  };
}

function sameReaderFingerprint(
  left: NonNullable<ReturnType<typeof readerResultFingerprint>>,
  right: NonNullable<ReturnType<typeof readerResultFingerprint>>,
): boolean {
  return left.columns === right.columns
    && left.label === right.label
    && left.metric === right.metric
    && left.metricValue === right.metricValue
    && left.rows === right.rows;
}

function canonicalReaderValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

/** The column a page's story and the repeat rule read as the label: a named entity, else the first non-number. */
export function pickStoryLabelColumn(columns: string[], rows: ReadonlyArray<Record<string, unknown>>, hint?: string): string | undefined {
  const hinted = pickHintedColumn(columns, hint);
  if (hinted) return hinted;
  return columns.find((column) => /\b(player|customer|account|team|segment|category|name|label|title|entity)\b/i.test(column))
    ?? columns.find((column) => !isNumericResultColumn(column, rows) && !/\b(date|time|year|month|id)\b/i.test(column))
    ?? columns.find((column) => !isNumericResultColumn(column, rows));
}

/** The column a page's story and the repeat rule read as the measure: never a rank, an id, a year or a code. */
export function pickStoryMetricColumn(columns: string[], rows: ReadonlyArray<Record<string, unknown>>, hint?: string): string | undefined {
  const hinted = pickHintedColumn(columns, hint);
  if (hinted && isNumericResultColumn(hinted, rows)) return hinted;
  // A rank, an id, a year or a code is numeric and still a label.
  return columns
    .filter((column) => isNumericResultColumn(column, rows) && nonMeasureColumnRole(column) === undefined)
    .sort((a, b) => storyMetricRank(a) - storyMetricRank(b))[0];
}

function pickHintedColumn(columns: string[], hint?: string): string | undefined {
  const normalizedHint = hint?.toLowerCase().trim();
  if (!normalizedHint) return undefined;
  return columns.find((column) => {
    const lower = column.toLowerCase();
    return lower === normalizedHint || lower.includes(normalizedHint) || normalizedHint.includes(lower);
  });
}

function storyMetricRank(column: string): number {
  const lower = column.toLowerCase();
  if (/(total|revenue|amount|points|score|value|sales|arr|mrr)/.test(lower)) return 1;
  if (/(count|orders|games|customers|rows|volume)/.test(lower)) return 2;
  if (/(rate|pct|percent|ratio|margin|average|avg)/.test(lower)) return 3;
  if (/(rank|position|index)/.test(lower)) return 20;
  if (/(date|year|month|day|week|id)/.test(lower)) return 90;
  return 30;
}

// The tile's generated-UI metadata, as far as the review rule reads it (the page's `getDqlGenUi`).
function readerGenUi(item: ReaderViewItem): { component?: string; role?: string; trustState?: string; rationale?: string; insightTitle?: string } | null {
  if (isRecord(item.display)) {
    const component = typeof item.display.component === 'string' ? item.display.component : undefined;
    return {
      component,
      role: roleForDisplayComponent(component),
      insightTitle: item.title,
      trustState: typeof item.display.trustState === 'string' ? item.display.trustState : undefined,
      rationale: typeof item.display.rationale === 'string' ? item.display.rationale : undefined,
    };
  }
  const options = item.viz?.options;
  const raw = isRecord(options) ? options.dqlGenUi : undefined;
  if (!isRecord(raw)) return null;
  return {
    component: typeof raw.component === 'string' ? raw.component : undefined,
    role: typeof raw.role === 'string' ? raw.role : undefined,
    insightTitle: typeof raw.insightTitle === 'string' ? raw.insightTitle : undefined,
    trustState: typeof raw.trustState === 'string' ? raw.trustState : undefined,
    rationale: typeof raw.rationale === 'string' ? raw.rationale : undefined,
  };
}

function roleForDisplayComponent(component?: string): string | undefined {
  if (component === 'BusinessBrief') return 'business_summary';
  if (component === 'KpiMetric') return 'kpi';
  if (component === 'TrendPanel') return 'trend';
  if (component === 'RankingPanel') return 'breakdown';
  if (component === 'TrustCallout') return 'trust';
  if (component === 'ResearchActions') return 'research';
  if (component === 'NarrativePanel') return 'narrative';
  return component ? 'evidence' : undefined;
}

function coerceTrustState(value?: string): 'certified' | 'draft_ready' | 'review_required' {
  return value === 'certified' || value === 'draft_ready' || value === 'review_required' ? value : 'review_required';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
