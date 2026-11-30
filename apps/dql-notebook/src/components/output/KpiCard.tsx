import { useEffect, useMemo, useRef, useState } from 'react';
import type { DashboardKpiStyle } from '@zlens/core/apps/kpi';
import { kpiHtml as kpiViewHtml, kpiSparkline, kpiView, usesKpiTrend, type KpiView } from '@zlens/core/apps/kpi-view';
import type { TileQuery } from '@zlens/core/apps/tile-query';
import type { CellChartConfig, QueryResult } from '../../store/types';
import { themes, type ThemeMode } from '../../themes/notebook-theme';
import { isNumericValue, measureColumns } from './chart-helpers';
import { getPalette } from './chart-palettes';

/**
 * The one KPI component (R3). An App tile, a draft tile, a notebook chart and
 * a notebook Single value card all draw their KPI here: the number alone, or
 * with its period, change, trend and target when the tile has a date or a
 * target. The words come from `@zlens/core` `kpiView`, which Custom layouts
 * and exported pages draw as static markup (`kpiHtml`), so every surface reads
 * the same figure.
 */
export interface KpiCardProps {
  result: QueryResult;
  /** What the KPI is called, for its trend's label. */
  label: string;
  /** The tile's query: a date dimension gives the KPI a trend. */
  query?: TileQuery;
  /** The tile's style: a target gives the KPI a target line. */
  style?: { kpi?: DashboardKpiStyle };
  /** A notebook chart's settings: the value field (`y`), its format and palette. */
  chartConfig?: CellChartConfig;
  themeMode?: ThemeMode;
  /** The tile body's measured size, so the figure fits without a scrollbar. */
  availableWidth?: number;
  availableHeight?: number;
  /** A figure the caller already formatted in its own chosen format (a notebook Single value card). */
  value?: string;
}

/** Whether a KPI tile draws its trend and target rather than a bare number. */
export function usesKpiCard(query: TileQuery | undefined, style: { kpi?: DashboardKpiStyle } | undefined): boolean {
  return usesKpiTrend(query, style);
}

/**
 * The largest KPI figure size (px) that fits the tile's width and height, so
 * "$2,880.40" is never cut to "$2,880.…" at the default tile size, and a
 * "Not filtered by …" pill above it never pushes the figure under the tile's
 * edge (a scrollbar on a KPI). Without a measured size the usual responsive
 * size applies.
 */
export function kpiValueFontSize(text: string, availableWidth?: number, availableHeight?: number): number | undefined {
  const byWidth = availableWidth && availableWidth > 0
    // Monospace digits are about 0.62em wide; keep a little padding.
    ? Math.floor((availableWidth - 16) / (Math.max(1, text.length) * 0.62))
    : undefined;
  // One line at line-height 1.1 inside a little padding.
  const byHeight = availableHeight && availableHeight > 0 ? Math.floor((availableHeight - 6) / 1.1) : undefined;
  if (byWidth === undefined && byHeight === undefined) return undefined;
  return Math.max(14, Math.min(40, byWidth ?? 40, byHeight ?? 40));
}

/** The KPI's value field for a chart without a query: the chart's `y`, else the first numeric measure. */
function chartValueColumn(result: QueryResult, chartConfig?: CellChartConfig): string | undefined {
  const row = result.rows[0];
  if (!row) return undefined;
  if (chartConfig?.y && result.columns.includes(chartConfig.y)) return chartConfig.y;
  return measureColumns(result).find((column) => isNumericValue(row[column])) ?? result.columns[0];
}

/** The KPI's view for a tile or a chart. */
export function kpiCardView(props: Pick<KpiCardProps, 'result' | 'label' | 'query' | 'style' | 'chartConfig'>): KpiView | undefined {
  const { result, label, query, style, chartConfig } = props;
  const trend = Boolean(query && usesKpiTrend(query, style));
  const valueColumn = trend ? undefined : chartValueColumn(result, chartConfig);
  return kpiView(result, {
    label,
    ...(query ? { query } : {}),
    ...(style ? { style } : {}),
    ...(valueColumn ? { valueColumn } : {}),
    ...(chartConfig?.format ? { format: chartConfig.format } : {}),
  });
}

const UP = 'var(--trust-governed, #3659c9)';
const DOWN = 'var(--status-warning, #b26b1f)';
/** Read by screen readers, not drawn. */
const VISUALLY_HIDDEN = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' } as const;

export function KpiCard(props: KpiCardProps): JSX.Element | null {
  const { result, label, query, style, chartConfig, themeMode = 'light', availableWidth, availableHeight, value } = props;
  const view = useMemo(
    () => (value !== undefined ? { words: { label, value } } satisfies KpiView : kpiCardView({ result, label, query, style, chartConfig })),
    [value, label, result, query, style, chartConfig],
  );
  if (!view) return query && usesKpiTrend(query, style) ? <p className="dql-kpi-empty">This KPI has no number yet.</p> : null;
  if (view.summary) return <KpiTrend view={view} label={label} />;

  const t = themes[themeMode];
  const palette = getPalette(chartConfig?.colorPalette, themeMode);
  const text = view.words.value;
  const fit = kpiValueFontSize(text, availableWidth, availableHeight);
  // A short tile body (a filter pill above it) keeps the figure inside, with no scrollbar.
  const short = Boolean(availableHeight && availableHeight > 0 && availableHeight < 54);
  return (
    <div className="dql-kpi-card" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%', minHeight: short ? 0 : 54, padding: short ? '2px 4px' : '8px 4px', boxSizing: 'border-box', minWidth: 0, overflow: 'hidden' }}>
      <span
        className="dql-kpi-value"
        title={view.raw === undefined ? text : String(view.raw)}
        style={{
          // Viewers embedded in constrained containers did not consistently
          // resolve container-query units, which could collapse the KPI figure
          // to an almost invisible size. Viewport-independent bounds stay
          // readable in compact tiles and in the cloud embed.
          fontSize: fit ? `min(clamp(24px, 3.2vw, 40px), ${fit}px)` : 'clamp(24px, 3.2vw, 40px)', fontWeight: 750, fontFamily: t.fontMono, color: palette[0] ?? t.accent,
          lineHeight: 1.1, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          ...(fit ? { '--kpi-fit': `${fit}px` } : {}),
        } as React.CSSProperties}
      >{text}</span>
    </div>
  );
}

/**
 * A KPI with a trend and a target (RFC 0009 step 4): the latest value in large
 * type, its change from the period before (blue up, orange down, with the
 * arrow and words, never colour alone), the trend as a sparkline, and progress
 * to a target with an On track or Off track state.
 */
function KpiTrend({ view, label }: { view: KpiView; label: string }): JSX.Element {
  const { words, summary } = view;
  // A short tile keeps the number, its period and its change; the trend and the target bar need room.
  const frame = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(Infinity);
  useEffect(() => {
    const node = frame.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setRoom(entry?.contentRect.height ?? Infinity));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const spark = kpiSparkline(summary?.series ?? [], 240, 40);
  const tone = summary?.change?.direction === 'down' ? DOWN : UP;
  return (
    <div ref={frame} className="dql-kpi-trend" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', gap: 6, width: '100%', height: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden', fontVariantNumeric: 'tabular-nums' }}>
      {words.period ? <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{words.period}</span> : null}
      <strong style={{ fontSize: room < 90 ? 24 : 'clamp(24px, 4vw, 34px)', fontWeight: 600, lineHeight: 1.1, color: 'var(--text-primary)' }}>{words.value}</strong>
      {words.change ? (
        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, fontSize: 12, flexWrap: 'wrap' }}>
          <span style={{ color: words.change.direction === 'flat' ? 'var(--text-secondary)' : tone, fontWeight: 600 }}>
            <span aria-hidden="true">{words.change.direction === 'up' ? '▲' : words.change.direction === 'down' ? '▼' : '■'}</span>
            <span style={VISUALLY_HIDDEN}>{words.change.direction === 'up' ? 'Up' : words.change.direction === 'down' ? 'Down' : 'No change'} </span> {words.change.text}
          </span>
          <span style={{ color: 'var(--text-secondary)' }}>{words.change.versus}</span>
        </span>
      ) : null}
      {spark.line && room >= (words.target ? 150 : 110) ? (
        <svg viewBox="0 0 240 40" preserveAspectRatio="none" role="img" aria-label={`Trend of ${label} over ${summary?.series.length ?? 0} periods`} style={{ width: '100%', height: 40, display: 'block' }}>
          <path d={spark.area} fill="color-mix(in srgb, var(--accent, #0b7a75) 12%, transparent)" />
          <path d={spark.line} fill="none" stroke="var(--accent, #0b7a75)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
          {spark.last ? <circle cx={spark.last.x} cy={spark.last.y} r="3" fill="var(--accent, #0b7a75)" stroke="var(--bg-2, #fff)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" /> : null}
        </svg>
      ) : null}
      {words.target ? (
        <div style={{ display: 'grid', gap: 4 }}>
          {room >= 110 ? <div aria-hidden="true" style={{ height: 6, borderRadius: 999, background: 'var(--bg-1, #f3f0ea)', overflow: 'hidden' }}>
            <div style={{ width: `${Math.max(0, Math.min(100, (words.target.share ?? 0) * 100))}%`, height: '100%', borderRadius: 999, background: words.target.met ? 'var(--status-success, #0b7a75)' : DOWN }} />
          </div> : null}
          <span style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <strong style={{ color: words.target.met ? 'var(--status-success, #0b7a75)' : DOWN, fontWeight: 600 }}>{words.target.met ? '✓ On track' : '✕ Off track'}</strong>
            <span>{words.target.text}</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** The same KPI as static markup for Custom layouts and exported pages. */
export function kpiHtml(result: QueryResult, query: TileQuery | undefined, style: { kpi?: DashboardKpiStyle } | undefined, label: string, chartConfig?: CellChartConfig): string | null {
  return kpiViewHtml(kpiCardView({ result, label, ...(query ? { query } : {}), ...(style ? { style } : {}), ...(chartConfig ? { chartConfig } : {}) }));
}
