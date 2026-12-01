/**
 * The one KPI (R3, 30 Nov 2026 dashboard review). Every KPI ZLens draws, an
 * App tile, a draft tile, a notebook chart, a Custom layout, an exported
 * page or a notebook Single value card, reads its words here and is drawn by
 * one React component (the notebook's `KpiCard`) or by `kpiHtml` below.
 * Before, five renderers each picked their own unit, so the same tile read
 * "$145" on a Custom layout and "$145.00" on the App page.
 *
 * Browser-safe: no DOM, no Node imports.
 */
import { summarizeKpi, type DashboardKpiStyle, type KpiSummary } from './kpi.js';
import type { TileQuery } from './tile-query-types.js';
import { formatDisplayValue, type DisplayColumnMeta } from './value-format.js';
import { escapeHtml } from './canvas-page.js';

/** The part of a result a KPI reads. */
export interface KpiResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  columnsMeta?: Array<DisplayColumnMeta & { name: string }>;
}

/** A hero figure turns short (1.362M, $911.4K) from this size up, so it fits a narrow tile. */
export const KPI_COMPACT_FROM = 100_000;

/**
 * A short KPI figure keeps up to four significant digits, so it reads like the report's card:
 * 33,116,752,392.08 is 33.12B (Power BI "33.12bn"), 911,395 is 911.4K. A tile that sets its own
 * decimals or units keeps them.
 */
export const KPI_SIGNIFICANT_DIGITS = 4;

/** The columns a KPI reads: its one measure, and its date when it has a trend. */
export function kpiColumns(query: Pick<TileQuery, 'dimensions' | 'measures' | 'calculations'> | undefined, result: KpiResult): { valueColumn?: string; timeColumn?: string; grain?: string } {
  const measure = query?.measures[0];
  const valueColumn = measure ? measure.alias ?? measure.measure : query?.calculations?.[0]?.id ?? result.columns.find((column) => typeof result.rows[0]?.[column] === 'number');
  const time = query?.dimensions.find((dimension) => dimension.timeGrain);
  const timeColumn = time ? time.alias ?? `${time.field}_${time.timeGrain}` : undefined;
  return { ...(valueColumn ? { valueColumn } : {}), ...(timeColumn ? { timeColumn, grain: time!.timeGrain! } : {}) };
}

/** Whether a KPI shows its trend and target, or only its number. */
export function usesKpiTrend(query: Pick<TileQuery, 'dimensions'> | undefined, style: { kpi?: DashboardKpiStyle } | undefined): boolean {
  return Boolean(query?.dimensions.some((dimension) => dimension.timeGrain) || style?.kpi?.target !== undefined);
}

function metaOf(result: KpiResult, column: string): DisplayColumnMeta | undefined {
  return result.columnsMeta?.find((entry) => entry.name === column);
}

/**
 * A KPI's figure: the column's own units and decimals when the tile set them, short from 100,000 up
 * with four significant digits otherwise. A value that is not a number shows as it is; no value shows as a dash.
 */
export function kpiHeroValue(column: string, raw: unknown, options: { values?: unknown[]; format?: string; meta?: DisplayColumnMeta } = {}): string {
  if (raw === null || raw === undefined) return '—';
  const number = typeof raw === 'number' ? raw : Number(raw);
  if (typeof raw !== 'number' && Number.isNaN(number)) return String(raw);
  return formatDisplayValue(column, raw, options.values ?? [raw], {
    compact: Math.abs(number) >= KPI_COMPACT_FROM,
    significantDigits: KPI_SIGNIFICANT_DIGITS,
    ...(options.format ? { format: options.format } : {}),
    ...(options.meta ? { meta: options.meta } : {}),
  });
}

/** A KPI in words, every number in the measure's own unit. */
export interface KpiWords {
  label: string;
  value: string;
  period?: string;
  change?: { text: string; direction: 'up' | 'down' | 'flat'; versus: string };
  target?: { text: string; met: boolean; share: number | null };
}

/** The KPI's numbers in words, formatted with the measure's own unit. */
export function kpiWords(summary: KpiSummary, result: KpiResult, columns: { valueColumn: string; timeColumn?: string }, label: string): KpiWords {
  const unit = metaOf(result, columns.valueColumn);
  const value = (number: number | null, compact = false) => (number === null
    ? '—'
    : compact
      ? formatDisplayValue(columns.valueColumn, number, [], { compact: true, significantDigits: KPI_SIGNIFICANT_DIGITS, ...(unit ? { meta: unit } : {}) })
      : kpiHeroValue(columns.valueColumn, number, { values: [], ...(unit ? { meta: unit } : {}) }));
  const period = (raw: unknown) => {
    if (!columns.timeColumn) return '';
    const meta = metaOf(result, columns.timeColumn);
    return formatDisplayValue(columns.timeColumn, raw, [], meta ? { meta } : {});
  };
  const words: KpiWords = { label, value: value(summary.value) };
  if (summary.period) words.period = `${period(summary.period.value)}${summary.period.partial ? ' so far' : ''}`;
  if (summary.change && summary.previous) {
    const absolute = unit?.kind === 'percent'
      ? `${summary.change.absolute >= 0 ? '+' : '−'}${Math.abs(Math.round(summary.change.absolute * 1000) / 10)} pts`
      : `${summary.change.absolute >= 0 ? '+' : '−'}${value(Math.abs(summary.change.absolute), true)}`;
    const percent = summary.change.percent !== null && unit?.kind !== 'percent' ? ` (${summary.change.percent >= 0 ? '+' : '−'}${Math.abs(Math.round(summary.change.percent * 1000) / 10)}%)` : '';
    words.change = { text: `${absolute}${percent}`, direction: summary.change.direction, versus: `vs ${period(summary.previous.period)}${summary.period?.partial ? ' (full period)' : ''}` };
  }
  if (summary.target) {
    const share = summary.target.share !== null ? `${Math.round(summary.target.share * 100)}% of ` : '';
    words.target = { text: `${share}${summary.target.label ?? 'target'} ${value(summary.target.value)}`, met: summary.target.met, share: summary.target.share };
  }
  return words;
}

/** The trend line and its filled area, in a `width` x `height` box. */
export function kpiSparkline(series: KpiSummary['series'], width: number, height: number): { line: string; area: string; last?: { x: number; y: number } } {
  const points = series.map((point, index) => ({ index, value: point.value })).filter((point): point is { index: number; value: number } => point.value !== null);
  if (points.length < 2) return { line: '', area: '' };
  const values = points.map((point) => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const x = (index: number) => (series.length === 1 ? width / 2 : (index / (series.length - 1)) * (width - 4) + 2);
  const y = (value: number) => height - 3 - ((value - min) / span) * (height - 6);
  const coords = points.map((point) => ({ x: x(point.index), y: y(point.value) }));
  const line = coords.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ');
  const area = `${line} L${coords[coords.length - 1]!.x.toFixed(1)},${height} L${coords[0]!.x.toFixed(1)},${height} Z`;
  return { line, area, last: coords[coords.length - 1] };
}

/** A KPI ready to draw: its words, and its summary when it has a trend or a target. */
export interface KpiView {
  words: KpiWords;
  /** Set when the KPI shows its trend and target, not only its number. */
  summary?: KpiSummary;
  /** The raw value behind the figure, for a tooltip. */
  raw?: unknown;
}

/**
 * Everything a KPI shows, from its result. A KPI without a date or target is
 * its number alone: the measure named by `valueColumn` (or the query), else
 * the first numeric column of the first row.
 */
export function kpiView(
  result: KpiResult,
  options: { query?: TileQuery; style?: { kpi?: DashboardKpiStyle }; label: string; valueColumn?: string; format?: string },
): KpiView | undefined {
  if (options.query && usesKpiTrend(options.query, options.style)) {
    const columns = kpiColumns(options.query, result);
    if (!columns.valueColumn) return undefined;
    const summary = summarizeKpi(result.rows, { valueColumn: columns.valueColumn, ...(columns.timeColumn ? { timeColumn: columns.timeColumn, grain: columns.grain } : {}), ...(options.style?.kpi ? { style: options.style.kpi } : {}) });
    return { words: kpiWords(summary, result, { valueColumn: columns.valueColumn, ...(columns.timeColumn ? { timeColumn: columns.timeColumn } : {}) }, options.label), summary, raw: summary.value };
  }
  const row = result.rows[0];
  if (!row) return undefined;
  const column = options.valueColumn && result.columns.includes(options.valueColumn)
    ? options.valueColumn
    : kpiColumns(options.query, result).valueColumn ?? result.columns[0];
  if (!column) return undefined;
  const meta = metaOf(result, column);
  const value = kpiHeroValue(column, row[column], { values: result.rows.map((item) => item[column]), ...(options.format ? { format: options.format } : {}), ...(meta ? { meta } : {}) });
  return { words: { label: options.label, value }, raw: row[column] };
}

/** The same KPI as static markup, for Custom layouts and exported pages. */
export function kpiHtml(view: KpiView | undefined): string | null {
  if (!view) return null;
  const { words, summary } = view;
  const change = words.change
    ? `<p class="dql-kpi-change ${words.change.direction}">${words.change.direction === 'up' ? '▲ Up' : words.change.direction === 'down' ? '▼ Down' : 'No change'} ${escapeHtml(words.change.text)} <span class="muted">${escapeHtml(words.change.versus)}</span></p>`
    : '';
  const spark = summary ? kpiSparkline(summary.series, 240, 40) : { line: '', area: '' };
  const trend = spark.line ? `<svg viewBox="0 0 240 40" preserveAspectRatio="none" width="100%" height="40" role="img" aria-label="${escapeHtml(`Trend of ${words.label}`)}"><path d="${spark.area}" fill="rgba(11,122,117,0.12)"/><path d="${spark.line}" fill="none" stroke="#0b7a75" stroke-width="2"/></svg>` : '';
  const target = words.target ? `<p class="dql-kpi-target ${words.target.met ? 'met' : 'missed'}"><strong>${words.target.met ? '✓ On track' : '✕ Off track'}</strong> ${escapeHtml(words.target.text)}</p>` : '';
  return `${words.period ? `<p class="muted">${escapeHtml(words.period)}</p>` : ''}<div class="dql-tile-kpi">${escapeHtml(words.value)}</div>${change}${trend}${target}`;
}
