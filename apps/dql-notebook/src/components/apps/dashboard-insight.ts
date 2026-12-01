/**
 * The one line under a tile that says what stands out ("FRANCE leads Net
 * Revenue at 1,362.1M."), in the tile's own units. Split out of
 * DashboardRenderer.tsx (R5).
 */
import { resultLeaderRow, selectResultMeasures } from '@zlens/core/apps/result-measures';
import { formatDisplayValue } from '@zlens/core/apps/value-format';
import type { DashboardDocumentResponse, DashboardRunResponse } from '../../api/client';
import { encodedTileResult, normalizeDashboardChartType } from './dashboard-chart-config';
import { formatDashboardValue, formatGenUiLabel } from './dashboard-format';

type DashboardLayoutItem = DashboardDocumentResponse['dashboard']['layout']['items'][number];

/** What one row of a grouping is, in words: "customer" for customer_name or customer__customer_name. */
function insightNoun(column: string): string {
  const own = column.includes('__') ? column.slice(column.lastIndexOf('__') + 2) : column;
  const words = own.replace(/[_-]+/g, ' ').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const trimmed = words.length > 1 && /^(name|id|key|code|label|title)$/.test(words[words.length - 1]!) ? words.slice(0, -1) : words;
  return trimmed.join(' ') || 'value';
}

export function computeTileInsight(tile?: DashboardRunResponse['tiles'][number], item?: DashboardLayoutItem): string | null {
  // A driver tile's rows repeat the same periods once per breakdown, so no
  // caption can be computed from them; its own checked summary is the caption.
  if (tile?.driver || item?.driver) return tile?.driver?.summary ?? null;
  const rows = tile?.result?.rows;
  const columns = tile?.result?.columns;
  if (!Array.isArray(rows) || rows.length === 0 || !Array.isArray(columns) || columns.length === 0) return null;
  const toNum = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') { const n = Number(v.replace(/[$,%\s]/g, '')); return Number.isFinite(n) && v.trim() ? n : undefined; }
    return undefined;
  };
  // The measure is what the source declares, else a numeric column that is
  // not a rank, an id, a year or a code: "Kevin Durant leads Rank at 5" read
  // the fifth-ranked row as the leader of a ranking.
  const typedRows = rows as Array<Record<string, unknown>>;
  const selection = selectResultMeasures({
    columns,
    rows: typedRows,
    columnsMeta: tile?.result?.columnsMeta,
    declaredMeasures: tile?.declaredMeasures,
    numericStrings: true,
    // A top-N list (the source's ORDER BY … LIMIT, a "Top N" title) is led
    // by its first row, on the measure it is ordered by.
    ...(tile?.ordering ? { ordering: tile.ordering } : {}),
    ...(item?.title ?? tile?.title ? { source: { title: String(item?.title ?? tile?.title) } } : {}),
  });
  const valueCol = selection.primary;
  const labelCol = selection.labelColumn;
  const labelSamples = labelCol ? typedRows.map((row) => row[labelCol]) : [];
  const leader = resultLeaderRow({ rows: typedRows, numericStrings: true }, selection);
  const leaderLabel = leader && labelCol && leader[labelCol] !== undefined && leader[labelCol] !== null
    ? formatDashboardValue(labelCol, leader[labelCol], labelSamples)
    : undefined;
  if (!valueCol) {
    return selection.rankColumn && leaderLabel && rows.length > 1 ? `${leaderLabel} is ranked first.` : null;
  }
  const valueSamples = typedRows.map((row) => row[valueCol]);
  const metricLabel = formatGenUiLabel(valueCol);
  // The tile's own units and decimals (R1), so the line reads like its labels: 1,362.1M, not 1.4B.
  const valueMeta = (item && tile?.result ? encodedTileResult(item, tile.result) : tile?.result)?.columnsMeta?.find((meta) => meta.name === valueCol);
  // A table's line keeps the table's full numbers; a chart's reads short, like its labels.
  const tableTile = item ? ['table', 'pivot'].includes(String(item.viz?.type ?? '')) : false;
  const formatMetric = (value: unknown, compact = !tableTile) => formatDisplayValue(valueCol, value, valueSamples, { compact, ...(valueMeta ? { meta: valueMeta } : {}) });
  if (rows.length === 1) {
    // A KPI already shows its number under the author's title ("Total
    // revenue"); a caption repeating it under the raw field name
    // ("Lifetime Spend: $671.4K.") only confuses (new-user round 3, problem 9).
    if (item?.query && !item.query.dimensions?.length) return null;
    // A number tile shows its figure already, a saved query's as much as a field's (R2).
    if (item && ['kpi', 'single_value'].includes(normalizeDashboardChartType(item.viz?.type))) return null;
    const v = toNum(typedRows[0]![valueCol]);
    return v !== undefined ? `${metricLabel}: ${formatMetric(v)}.` : null;
  }
  const leaderValue = leader ? toNum(leader[valueCol]) : undefined;
  if (!leader || leaderValue === undefined) return null;
  const label = leaderLabel ?? 'top';
  const formattedTopValue = formatMetric(leaderValue);
  // A ranking is led by the row ranked first, stated on the measure it ranks.
  if (selection.rankColumn) return `${label} is ranked first, with ${metricLabel} at ${formattedTopValue}.`;
  if (selection.ranked && selection.ordering?.direction === 'asc') return `${label} is lowest, with ${metricLabel} at ${formattedTopValue}.`;
  // No share of a total: the visible rows are not known to add up (a COUNT
  // DISTINCT or a ratio does not, a Top-N result is not the whole, and a row
  // set may repeat a period per breakdown), so a percent would be made up.
  // A field tile says it as a person would (new-user round 3, problem 9):
  // "Top customer: Maria Lopez, $3.1K lifetime spend", "Highest month: Aug
  // 2025, $94.2K order total", never "… reports Lifetime Spend at $3.1K".
  if (item?.query?.dimensions?.length) {
    const dimensions = item.query.dimensions;
    const grouping = dimensions.find((dimension) => (dimension.alias ?? (dimension.timeGrain ? `${dimension.field}_${dimension.timeGrain}` : dimension.field)) === labelCol)
      ?? (dimensions.length === 1 ? dimensions[0] : undefined);
    const what = metricLabel.toLowerCase();
    if (grouping?.timeGrain) return `Highest ${grouping.timeGrain.replace(/_/g, ' ')}: ${label}, ${formattedTopValue} ${what}.`;
    return `Top ${insightNoun(labelCol ?? '')}: ${label}, ${formattedTopValue} ${what}.`;
  }
  return `${label} leads ${metricLabel} at ${formattedTopValue}.`;
}
