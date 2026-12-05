import type { DashboardDocumentResponse, DashboardRunResponse } from '../../api/client';
import { coerceTrustState, getDashboardItemBlockId, getDqlGenUi } from './dashboard-tile-model';
import { settleGridLayout } from '@zlens/core/apps/grid-layout';
import { isRankColumnName } from '@zlens/core/apps/result-measures';
import {
  isReaderHiddenReviewTile,
  isRepeatedResultReaderTile,
  isUncertifiedAiPinReaderTile,
  pickStoryLabelColumn,
  pickStoryMetricColumn,
  readerGridShownTileIds,
  readerStoryShownTileIds,
  type ReaderTileResults,
  type ReaderViewItem,
} from '@zlens/core/apps/reader-view';
import { formatDashboardValue, formatGenUiLabel, isNumericColumn, type DashboardStory } from './dashboard-format';
import { formatDashboardFilterValue } from './dashboard-filter-words';

/**
 * How a dashboard is presented to a stakeholder: which tiles the read-only
 * view hides (the rule itself is `@zlens/core/apps/reader-view`, shared with
 * the server), where they sit, and the deterministic Business Story.
 *
 * Extracted from `DashboardRenderer.tsx`. All pure — no React, no I/O — which
 * is what makes the visibility rules testable.
 */
type DashboardLayoutItem = DashboardDocumentResponse['dashboard']['layout']['items'][number];
type DashboardRunTile = DashboardRunResponse['tiles'][number];

export function isStakeholderHiddenReviewTile(item: DashboardLayoutItem): boolean {
  return isReaderHiddenReviewTile(readerItem(item));
}

/**
 * The tiles a reader sees on a grid page, in the author's placement (RFC 0008 step 5): every AI pin nobody certified
 * yet is hidden, and each tile that repeats another is folded into it (`@zlens/core/apps/reader-view`, the rule the
 * server's page answer reads by too). Hidden tiles leave a gap, which settling closes; nothing is re-ranked.
 */
export function prepareStakeholderItems(
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
  cols: number,
): DashboardLayoutItem[] {
  const shown = readerGridShownTileIds(items.map(readerItem), readerTiles(tileResults));
  return settleGridLayout(items.filter((item) => shown.has(item.i)), cols);
}

/**
 * The tiles a reader sees on a page told in story sections: every tile, the not-certified-yet ones too (they are
 * badged in their own section), but the same numbers once (V13 retest).
 */
export function prepareStoryItems(
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): DashboardLayoutItem[] {
  const shown = readerStoryShownTileIds(items.map(readerItem), readerTiles(tileResults));
  return items.filter((item) => shown.has(item.i));
}

/** How many of a page's tiles a reader does not see, and why: not certified yet, or the same numbers as another tile. */
export function stakeholderHiddenCounts(
  items: DashboardLayoutItem[],
  shown: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): { notCertified: number; repeats: number } {
  const shownIds = new Set(shown.map((item) => item.i));
  const tiles = readerTiles(tileResults);
  let notCertified = 0;
  let repeats = 0;
  for (const item of items) {
    if (shownIds.has(item.i)) continue;
    const reader = readerItem(item);
    if (isReaderHiddenReviewTile(reader) || isUncertifiedAiPinReaderTile(reader, tiles.get(item.i))) notCertified += 1;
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
 * trust (V12). A reader sees it once; the author still sees both while editing (`isRepeatedResultReaderTile`).
 */
export function isRepeatedResultStakeholderTile(
  item: DashboardLayoutItem,
  items: DashboardLayoutItem[],
  tileResults: Map<string, DashboardRunTile>,
): boolean {
  return isRepeatedResultReaderTile(readerItem(item), items.map(readerItem), readerTiles(tileResults));
}

// The page's tile types carry more than the reader rule reads; the rule reads them as they are.
function readerItem(item: DashboardLayoutItem): ReaderViewItem {
  return item as unknown as ReaderViewItem;
}

function readerTiles(tileResults: Map<string, DashboardRunTile>): ReaderTileResults {
  return tileResults as unknown as ReaderTileResults;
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
