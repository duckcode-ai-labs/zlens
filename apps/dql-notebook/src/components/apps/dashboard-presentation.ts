import type { CellChartConfig, QueryResult } from '../../store/types';
import type { DashboardDocumentResponse, DashboardRunResponse } from '../../api/client';
import { coerceTrustState, getDashboardItemBlockId, getDqlGenUi, roleForDisplayComponent } from './dashboard-tile-model';
import { settleGridLayout } from '@zlens/core/apps/grid-layout';
import { nonMeasureColumnRole, isRankColumnName } from '@zlens/core/apps/result-measures';
import { formatDashboardValue, formatGenUiLabel, isNumericColumn, type DashboardStory } from './dashboard-format';
import { formatDashboardFilterValue } from './dashboard-filter-words';
import { readerTileTrust } from './reader-trust';

/**
 * How a dashboard is presented to a stakeholder: which tiles the read-only
 * view hides, where they sit, and the deterministic Business Story.
 *
 * Extracted from `DashboardRenderer.tsx`. All pure — no React, no I/O — which
 * is what makes the visibility rules testable.
 */
type DashboardLayoutItem = DashboardDocumentResponse['dashboard']['layout']['items'][number];
type DashboardRunTile = DashboardRunResponse['tiles'][number];

export function isStakeholderHiddenReviewTile(item: DashboardLayoutItem): boolean {
  if (getDashboardItemBlockId(item) || item.aiPin) return false;
  const genUi = getDqlGenUi(item);
  const component = genUi?.component ?? item.display?.component;
  const role = genUi?.role ?? roleForDisplayComponent(component);
  const trustState = coerceTrustState(String(genUi?.trustState ?? item.display?.trustState ?? 'review_required'));
  if (component === 'TrustCallout' || component === 'ResearchActions' || role === 'trust' || role === 'research') return true;
  if (component !== 'NarrativePanel' && component !== 'BusinessBrief') return false;
  if (trustState === 'certified') return false;
  const text = [
    item.title,
    item.text?.markdown,
    item.display?.rationale,
    genUi?.rationale,
    genUi?.insightTitle,
  ].filter(Boolean).join(' ').toLowerCase();
  return /\b(draft ready|review-required|review required|missing evidence|missing proof|trust gap|research drilldown|promote to a certified block|generated review placeholder|generated section)\b/.test(text);
}

export function prepareStakeholderItems(
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
  cols: number,
): DashboardLayoutItem[] {
  const reviewed = items.filter((item) => !isReviewRequiredAiPinStakeholderTile(item, tileResults.get(item.i)));
  const deduped = foldStakeholderRepeats(reviewed, tileResults);
  // The reader keeps the author's placement (RFC 0008 step 5). Hidden tiles
  // leave a gap, which settling closes; nothing is re-ranked.
  return settleGridLayout(deduped, cols);
}

/**
 * The tiles left once each tile that repeats another is folded into it. A tile is folded only into a tile the
 * reader still sees, so two tiles never hide each other: when each repeats the other, the later one on the page
 * is folded and the earlier one stays (V18 p9: Nation = FRANCE hid both the bar and the table it narrowed, and
 * France showed nowhere).
 */
function foldStakeholderRepeats(
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): DashboardLayoutItem[] {
  const order = new Map(items.map((item, index) => [item.i, index]));
  const repeats = new Map(items.map((item) => [
    item.i,
    new Set(items.filter((candidate) => candidate.i !== item.i && repeatsStakeholderTile(item, candidate, items, tileResults)).map((candidate) => candidate.i)),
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
function repeatsStakeholderTile(
  item: DashboardLayoutItem,
  candidate: DashboardLayoutItem,
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): boolean {
  return isRedundantStaticStakeholderPair(item, candidate, tileResults)
    || isDuplicateAiPinStakeholderPair(item, candidate, items, tileResults)
    || isRepeatedResultStakeholderPair(item, candidate, items, tileResults);
}

/**
 * The tiles a reader sees on a page told in story sections: every tile, the not-certified-yet ones too (they are
 * badged in their own section), but the same numbers once (V13 retest: "Warriors 2016 scoring" said a tile was
 * hidden while both near-duplicate charts still showed).
 */
export function prepareStoryItems(
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): DashboardLayoutItem[] {
  return items.filter((item) => !isRepeatedResultStakeholderTile(item, items, tileResults));
}

/** How many of a page's tiles a reader does not see, and why: not certified yet, or the same numbers as another tile. */
export function stakeholderHiddenCounts(
  items: DashboardLayoutItem[],
  shown: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): { notCertified: number; repeats: number } {
  const shownIds = new Set(shown.map((item) => item.i));
  let notCertified = 0;
  let repeats = 0;
  for (const item of items) {
    if (shownIds.has(item.i)) continue;
    if (isStakeholderHiddenReviewTile(item) || isReviewRequiredAiPinStakeholderTile(item, tileResults.get(item.i))) notCertified += 1;
    else repeats += 1;
  }
  return { notCertified, repeats };
}

/**
 * The line a reader sees when tiles are hidden, saying how many and why, from the tiles actually hidden (V13
 * retest: it said "a certified tile already answers the same question" while both tiles showed). Undefined when
 * none is hidden.
 */
export function stakeholderHiddenNote(counts: { notCertified: number; repeats: number }): string | undefined {
  const total = counts.notCertified + counts.repeats;
  if (total === 0) return undefined;
  const lead = `${total} tile${total === 1 ? ' is' : 's are'} hidden from this stakeholder view`;
  const why = counts.repeats === 0
    ? ` because ${total === 1 ? 'it is' : 'they are'} not certified yet`
    : counts.notCertified === 0
      ? ` because ${total === 1 ? 'it shows' : 'they show'} the same numbers as another tile on this page`
      : `: ${counts.notCertified} not certified yet, and ${counts.repeats} showing the same numbers as another tile`;
  return `${lead}${why}. Switch to Edit to see everything on this page.`;
}

/**
 * A chart that shows exactly the numbers of a chart before it on the page, from the same data and with the same
 * trust (V12: the tester's "Warriors 2016 scoring" showed "Max POINTS PER GAME by game type" beside "POINTS PER
 * GAME by game type", the same two bars of one saved query). A reader sees it once; the author still sees both
 * while editing. Never folded: a tile from other data or with other trust (every Not certified yet tile stays in
 * view), a single number (two KPIs can agree by chance), and a table beside a chart (the exact figures).
 */
export function isRepeatedResultStakeholderTile(
  item: DashboardLayoutItem,
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): boolean {
  return items.some((candidate) => isRepeatedResultStakeholderPair(item, candidate, items, tileResults));
}

/** Whether `item` shows the numbers of `candidate`, a tile before it on the page (see `isRepeatedResultStakeholderTile`). */
function isRepeatedResultStakeholderPair(
  item: DashboardLayoutItem,
  candidate: DashboardLayoutItem,
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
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
function tileSourceKeys(item: DashboardLayoutItem, tile?: DashboardRunTile): Set<string> {
  const keys = [
    item.sourceId,
    tile?.dataset?.sourceId,
    getDashboardItemBlockId(item),
    tile?.blockId,
    tile?.blockPath,
    tile?.citation?.path,
  ];
  return new Set(keys.filter((key): key is string => typeof key === 'string' && key.trim().length > 0).map((key) => key.trim().toLowerCase().replace(/^\.\//, '')));
}

/** The rows a tile shows (two or more), as values in column order whatever the columns are called, and whether it is a table. */
function shownNumbersFingerprint(item: DashboardLayoutItem, tile?: DashboardRunTile): string | null {
  if (tile?.status !== 'ok' || !tile.result) return null;
  const numbers = shownRowsFingerprint(tile.result);
  if (!numbers) return null;
  const shape = item.viz?.type === 'table' ? 'table' : 'chart';
  return `${shape}\u0002${numbers}`;
}

// Each pair of tiles is compared, so a result's rows are read once per result, not once per pair.
const shownRowsFingerprints = new WeakMap<QueryResult, string | null>();

function shownRowsFingerprint(result: QueryResult): string | null {
  if (shownRowsFingerprints.has(result)) return shownRowsFingerprints.get(result)!;
  const rows = result.rows ?? [];
  const columns = result.columns?.length ? result.columns : Object.keys(rows[0] ?? {});
  let fingerprint: string | null = null;
  if (rows.length >= 2 && columns.length >= 2 && rows.some((row) => columns.some((column) => typeof row[column] === 'number'))) {
    const value = (raw: unknown) => typeof raw === 'number' ? Number(raw.toPrecision(10)).toString() : canonicalStakeholderValue(raw);
    const tuples = rows.map((row) => columns.map((column) => value(row[column])).join('\u0001')).sort();
    fingerprint = `${columns.length}\u0002${tuples.join('\u0003')}`;
  }
  shownRowsFingerprints.set(result, fingerprint);
  return fingerprint;
}

function isReviewRequiredAiPinStakeholderTile(item: DashboardLayoutItem, tile?: DashboardRunTile): boolean {
  if (!item.aiPin) return false;
  const certification = tile?.aiPin?.certification;
  const reviewStatus = tile?.aiPin?.reviewStatus;
  return certification !== 'certified' && reviewStatus !== 'certified';
}

/** Whether `item` is an AI pin asking what `candidate`, a pin before it on the page, already answers. */
function isDuplicateAiPinStakeholderPair(
  item: DashboardLayoutItem,
  candidate: DashboardLayoutItem,
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): boolean {
  if (!item.aiPin || !candidate.aiPin || candidate.i === item.i) return false;
  const index = items.findIndex((entry) => entry.i === item.i);
  const candidateIndex = items.findIndex((entry) => entry.i === candidate.i);
  if (candidateIndex < 0 || candidateIndex >= index) return false;
  const fingerprint = aiPinStakeholderFingerprint(item, tileResults.get(item.i));
  return Boolean(fingerprint) && aiPinStakeholderFingerprint(candidate, tileResults.get(candidate.i)) === fingerprint;
}

function aiPinStakeholderFingerprint(item: DashboardLayoutItem, tile?: DashboardRunTile): string {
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
function isRedundantStaticStakeholderPair(
  item: DashboardLayoutItem,
  candidate: DashboardLayoutItem,
  tileResults: Map<string, DashboardRunTile>,
): boolean {
  if (candidate.i === item.i || item.aiPin || !getDashboardItemBlockId(item)) return false;
  const tile = tileResults.get(item.i);
  const candidateTile = tileResults.get(candidate.i);
  if (isFilterAwareStakeholderItem(item, tile) || !isFilterAwareStakeholderItem(candidate, candidateTile)) return false;
  const fingerprint = tile?.result ? stakeholderResultFingerprint(tile.result) : null;
  const candidateFingerprint = candidateTile?.result ? stakeholderResultFingerprint(candidateTile.result) : null;
  return Boolean(fingerprint && candidateFingerprint && sameStakeholderFingerprint(fingerprint, candidateFingerprint));
}

function isFilterAwareStakeholderItem(item: DashboardLayoutItem, tile?: DashboardRunTile): boolean {
  return Boolean(item.parameterBindings?.length || tile?.filters?.applied?.length);
}

function stakeholderResultFingerprint(result: QueryResult): { columns: string; label: string; metric: string; metricValue: string; rows: number } | null {
  const rows = result.rows ?? [];
  if (!rows.length) return null;
  const columns = result.columns?.length ? result.columns : Object.keys(rows[0] ?? {});
  if (!columns.length) return null;
  const labelColumn = pickStoryLabelColumn(columns, rows);
  const metricColumn = pickStoryMetricColumn(columns, rows);
  const first = rows[0];
  return {
    columns: columns.map((column) => column.toLowerCase()).sort().join('|'),
    label: labelColumn ? canonicalStakeholderValue(first[labelColumn]) : '',
    metric: metricColumn?.toLowerCase() ?? '',
    metricValue: metricColumn ? canonicalStakeholderValue(first[metricColumn]) : '',
    // All 25 nations led by France are not the one France row a filter left.
    rows: rows.length,
  };
}

function sameStakeholderFingerprint(
  left: NonNullable<ReturnType<typeof stakeholderResultFingerprint>>,
  right: NonNullable<ReturnType<typeof stakeholderResultFingerprint>>,
): boolean {
  return left.columns === right.columns
    && left.label === right.label
    && left.metric === right.metric
    && left.metricValue === right.metricValue
    && left.rows === right.rows;
}

function canonicalStakeholderValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

export function buildDashboardStory(
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
  variables: Record<string, unknown>,
  filters?: DashboardDocumentResponse['dashboard']['filters'],
): DashboardStory | null {
  const candidate = items
    .map((item, index) => ({ item, tile: tileResults.get(item.i), index }))
    .filter((entry): entry is { item: DashboardLayoutItem; tile: DashboardRunTile; index: number } => {
      return entry.tile?.status === 'ok'
        && Boolean(entry.tile.result)
        && Array.isArray(entry.tile.result?.rows)
        && entry.tile.result.rows.length > 0;
    })
    .sort((a, b) => {
      const scoreA = storyTileScore(a.item, a.tile, a.index);
      const scoreB = storyTileScore(b.item, b.tile, b.index);
      return scoreB - scoreA;
    })[0];
  if (!candidate?.tile.result) return null;

  const result = candidate.tile.result;
  const rows = result.rows;
  const columns = result.columns ?? Object.keys(rows[0] ?? {});
  if (!columns.length) return null;

  const genUi = getDqlGenUi(candidate.item);
  const labelColumn = pickStoryLabelColumn(columns, rows, genUi?.fieldHints?.label);
  const metricColumn = pickStoryMetricColumn(columns, rows, genUi?.fieldHints?.value ?? genUi?.fieldHints?.y);
  // Who leads: the row ranked first when the result is a ranking, otherwise
  // the largest value of the measure, never simply the first row returned.
  const rankColumn = columns.find((column) => column !== metricColumn && isRankColumnName(column) && isNumericColumn(column, rows));
  const ordered = rankColumn
    ? [...rows].sort((a, b) => (toStoryNumber(a[rankColumn]) ?? Number.POSITIVE_INFINITY) - (toStoryNumber(b[rankColumn]) ?? Number.POSITIVE_INFINITY))
    : metricColumn
      ? [...rows].sort((a, b) => (toStoryNumber(b[metricColumn]) ?? Number.NEGATIVE_INFINITY) - (toStoryNumber(a[metricColumn]) ?? Number.NEGATIVE_INFINITY))
      : rows;
  const first = ordered[0]!;
  const second = ordered[1];
  const labelValues = labelColumn ? rows.map((row) => row[labelColumn]) : [];
  const metricValues = metricColumn ? rows.map((row) => row[metricColumn]) : [];
  const firstLabel = labelColumn ? formatDashboardValue(labelColumn, first[labelColumn], labelValues) : 'The leading result';
  const secondLabel = second && labelColumn ? formatDashboardValue(labelColumn, second[labelColumn], labelValues) : null;
  const firstMetric = metricColumn ? toStoryNumber(first[metricColumn]) : null;
  const secondMetric = metricColumn && second ? toStoryNumber(second[metricColumn]) : null;
  const metricLabel = metricColumn ? storyMetricLabel(metricColumn) : null;
  const filterChips = storyFilterChips(variables, filters);
  const filterPhrase = filterChips.length ? 'under the selected app filters' : 'in the current dashboard view';
  const sourceTitle = candidate.item.title ?? candidate.tile.title ?? getDashboardItemBlockId(candidate.item) ?? 'Dashboard result';
  const rowCount = result.rowCount ?? rows.length;
  const trust = candidate.tile.certificationStatus === 'certified'
    ? 'certified'
    : coerceTrustState(String(candidate.item.display?.trustState ?? genUi?.trustState ?? 'review_required'));
  const title = metricLabel ? `${formatGenUiLabel(metricLabel)} snapshot` : 'Dashboard snapshot';

  let summary: string;
  if (metricColumn && metricLabel && firstMetric !== null) {
    const leading = `${firstLabel} leads ${metricLabel} with ${formatDashboardValue(metricColumn, firstMetric, metricValues, { compact: true })}`;
    if (secondLabel && secondMetric !== null && Number.isFinite(firstMetric - secondMetric)) {
      const gap = Math.abs(firstMetric - secondMetric);
      summary = `${leading}, ahead of ${secondLabel} by ${formatDashboardValue(metricColumn, gap, metricValues, { compact: true })} ${filterPhrase}.`;
    } else {
      summary = `${leading} ${filterPhrase}.`;
    }
  } else {
    summary = `${sourceTitle} returned ${rowCount} ${rowCount === 1 ? 'row' : 'rows'} ${filterPhrase}.`;
  }

  return {
    title,
    summary,
    sourceTitle,
    trust,
    filters: filterChips,
    chips: [
      `${rowCount} ${rowCount === 1 ? 'row' : 'rows'}`,
      columns.length ? `${columns.length} fields` : '',
    ].filter(Boolean),
  };
}

function storyTileScore(item: DashboardLayoutItem, tile: DashboardRunTile, index: number): number {
  const genUi = getDqlGenUi(item);
  const component = genUi?.component ?? item.display?.component;
  const result = tile.result;
  let score = 1000 - index;
  if (tile.certificationStatus === 'certified') score += 500;
  if (getDashboardItemBlockId(item)) score += 180;
  if (tile.filters?.applied?.length) score += 260;
  if (item.parameterBindings?.length) score += 220;
  if (component === 'RankingPanel' || component === 'EvidenceTable' || component === 'KpiMetric') score += 120;
  if (item.viz.type === 'table' || item.viz.type === 'bar' || item.viz.type === 'kpi') score += 70;
  if (result && pickStoryMetricColumn(result.columns, result.rows)) score += 80;
  if (result && pickStoryLabelColumn(result.columns, result.rows)) score += 50;
  return score;
}

function pickStoryLabelColumn(columns: string[], rows: QueryResult['rows'], hint?: string): string | undefined {
  const hinted = pickHintedColumn(columns, hint);
  if (hinted) return hinted;
  return columns.find((column) => /\b(player|customer|account|team|segment|category|name|label|title|entity)\b/i.test(column))
    ?? columns.find((column) => !isNumericColumn(column, rows) && !/\b(date|time|year|month|id)\b/i.test(column))
    ?? columns.find((column) => !isNumericColumn(column, rows));
}

function pickStoryMetricColumn(columns: string[], rows: QueryResult['rows'], hint?: string): string | undefined {
  const hinted = pickHintedColumn(columns, hint);
  if (hinted && isNumericColumn(hinted, rows)) return hinted;
  // A rank, an id, a year or a code is numeric and still a label.
  return columns
    .filter((column) => isNumericColumn(column, rows) && nonMeasureColumnRole(column) === undefined)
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

function storyMetricLabel(column: string): string {
  return formatGenUiLabel(column).toLowerCase();
}

export function storyFilterChips(
  variables: Record<string, unknown>,
  filters?: DashboardDocumentResponse['dashboard']['filters'],
): Array<{ label: string; value: string }> {
  const declared = new Map((filters ?? []).map((filter) => [filter.id, filter]));
  return Object.entries(variables)
    .filter(([key, value]) => {
      if (/^(smartView|persona|dashboardId|appId)$/i.test(key)) return false;
      if (key.startsWith('__')) return false;
      if (value === null || value === undefined || value === '') return false;
      if (Array.isArray(value) && value.length === 0) return false;
      // A date or number range is a filter too: it reads in words below.
      return typeof value !== 'object' || Array.isArray(value) || formatDashboardFilterValue(value, declared.get(key)) !== null;
    })
    .slice(0, 6)
    .map(([key, value]) => ({
      label: declared.get(key)?.label?.trim() || formatGenUiLabel(key),
      value: Array.isArray(value)
        ? value.map((entry) => formatStoryFilterValue(key, entry)).join(', ')
        : typeof value === 'object'
          ? formatDashboardFilterValue(value, declared.get(key)) ?? ''
          : formatStoryFilterValue(key, value),
    }));
}

function formatStoryFilterValue(key: string, value: unknown): string {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : NaN;
  if (/(season|year)/i.test(key) && Number.isInteger(numeric) && numeric >= 1900 && numeric <= 2200) {
    return String(numeric);
  }
  return formatDashboardValue(key, value, [value]);
}

function toStoryNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

/**
 * A title in label words: a raw upper-case column name reads as words ("Max POINTS PER GAME by game type" reads
 * "Max points per game by game type"). A short acronym on its own ("NBA", "USA") is kept.
 */
export function titleInLabelWords(title: string): string {
  const parts = title.split(/(\s+)/);
  const raw = (part: string) => /^[A-Z][A-Z0-9_]*[A-Z0-9]$/.test(part.replace(/[^A-Za-z0-9_]+$/, ''));
  const words = parts.map((part, index) => ({ part, index, raw: !/^\s+$/.test(part) && raw(part) }));
  const wordAt = (index: number) => words[index]?.raw ?? false;
  return words.map(({ part, index, raw: isRaw }) => {
    if (!isRaw) return part;
    const core = part.replace(/[^A-Za-z0-9_]+$/, '');
    const letters = core.replace(/[^A-Z]/g, '').length;
    const inRun = wordAt(index - 2) || wordAt(index + 2);
    return letters >= 4 || inRun || core.includes('_') ? part.toLowerCase().replace(/_/g, ' ') : part;
  }).join('');
}

/**
 * A page intro ZLens wrote ("This page shows A and B, from …") as the reader's view says it (V14 retest: it named a
 * tile the view hides, in raw column names): only the tiles shown, in label words. An intro anyone wrote is kept.
 */
export function readerIntroMarkdown(markdown: string, items: DashboardLayoutItem[], shown: DashboardLayoutItem[]): string {
  const heading = /^#[^\n]*\n+/.exec(markdown)?.[0] ?? '';
  const body = markdown.slice(heading.length).trim();
  const match = /^This page shows ([\s\S]+?)(, from [\s\S]+)?\.$/.exec(body);
  if (!match) return markdown;
  const listed = match[1]!;
  const titleOf = (item: DashboardLayoutItem) => (!item.text && typeof item.title === 'string' ? item.title.trim() : '');
  const unique = (titles: string[]) => {
    const seen = new Set<string>();
    return titles.filter((title) => {
      const key = title.toLowerCase();
      if (!title || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const named = unique(items.map(titleOf)).filter((title) => listed.includes(title));
  if (!named.length) return markdown;
  const andMore = /\sand more$/.test(listed);
  const namedKeys = new Set(named.map((title) => title.toLowerCase()));
  const kept = unique(shown.map(titleOf)).filter((title) => andMore || namedKeys.has(title.toLowerCase())).map(titleInLabelWords);
  if (!kept.length) return markdown;
  const list = kept.length > 4
    ? `${kept.slice(0, 4).join(', ')} and more`
    : kept.length === 1 ? kept[0]! : `${kept.slice(0, -1).join(', ')} and ${kept.at(-1)}`;
  return `${heading}This page shows ${list}${match[2] ?? ''}.`;
}
