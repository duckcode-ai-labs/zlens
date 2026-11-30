import React, { useState } from 'react';
import { themes } from '../../themes/notebook-theme';
import type { ThemeMode } from '../../themes/notebook-theme';
import { TableOutput } from './TableOutput';
import type { QueryResult, CellChartConfig } from '../../store/types';
import { CHART_PALETTE_OPTIONS, getPalette, selectedPaletteOption } from './chart-palettes';
import { EChartsChart, type MarkPointer } from './echarts/EChartsChart';
import { KpiCard } from './KpiCard';
import { ECHARTS_CHART_TYPES } from './echarts/viz-option';
import {
  abbreviate,
  isNumericValue,
  chartMissingFields,
  isMeasureColumn,
  measureColumns,
  metaFor,
  pickColumns,
  resolveChartType,
  type ChartType,
} from './chart-helpers';

interface ChartOutputProps {
  result: QueryResult;
  themeMode: ThemeMode;
  chartConfig?: CellChartConfig;  // Explicit config from DQL visualization block
  /** Measured App-tile body height. Notebook charts may omit it. */
  availableHeight?: number;
  /** Measured App-tile body width. Keeps SVG text legible in narrow containers. */
  availableWidth?: number;
  /**
   * Optional interaction hook for App tiles. It receives the original typed
   * result row, never a formatted axis label, so consumers can keep governed
   * field identities and values intact when applying a cross-filter.
   */
  onMarkSelect?: (row: Record<string, unknown>, pointer?: MarkPointer) => void;
}

export type { ChartType } from './chart-helpers';
export { categoryColumns, detectChartType, isMeasureColumn, measureColumns, resolveChartType } from './chart-helpers';

export const CHART_TYPE_OPTIONS: { value: ChartType; label: string }[] = [
  { value: 'bar', label: 'Bar' },
  { value: 'grouped-bar', label: 'Grouped Bar' },
  { value: 'stacked-bar', label: 'Stacked Bar' },
  { value: 'line', label: 'Line' },
  { value: 'area', label: 'Area' },
  { value: 'scatter', label: 'Scatter' },
  { value: 'pie', label: 'Pie' },
  { value: 'donut', label: 'Donut' },
  { value: 'heatmap', label: 'Heatmap' },
  { value: 'histogram', label: 'Histogram' },
  { value: 'funnel', label: 'Funnel' },
  { value: 'sankey', label: 'Sankey' },
  { value: 'waterfall', label: 'Waterfall' },
  { value: 'gauge', label: 'Gauge' },
  { value: 'kpi', label: 'KPI' },
];


/** The most categories a chart shows unless its settings ask for more (the settings popover). */
const DEFAULT_MAX_ITEMS = 20;

// ─── Histogram ────────────────────────────────────────────────────────────────

function HistogramChart({ result, themeMode, chartConfig }: { result: QueryResult; themeMode: ThemeMode; chartConfig?: CellChartConfig }) {
  const t = themes[themeMode];
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const palette = getPalette(chartConfig?.colorPalette, themeMode);
  const barColor = palette[0] ?? t.accent;

  // Use first numeric column
  const numCol = (chartConfig?.x && result.columns.includes(chartConfig.x) ? chartConfig.x : undefined) ??
    measureColumns(result)[0] ?? result.columns[0];

  const values = result.rows.map((r) => Number(r[numCol] ?? 0)).filter((v) => !isNaN(v));
  if (values.length === 0) return null;

  const BINS = Math.min(20, Math.max(5, Math.ceil(Math.sqrt(values.length))));
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const binWidth = range / BINS;

  const bins = Array.from({ length: BINS }, (_, i) => ({
    low: min + i * binWidth,
    high: min + (i + 1) * binWidth,
    count: 0,
  }));
  values.forEach((v) => {
    const idx = Math.min(Math.floor((v - min) / binWidth), BINS - 1);
    bins[idx].count++;
  });

  const maxCount = Math.max(...bins.map((b) => b.count), 1);
  const WIDTH = 560, HEIGHT = 200;
  const PAD_L = 52, PAD_R = 16, PAD_T = 16, PAD_B = 36;
  const chartW = WIDTH - PAD_L - PAD_R, chartH = HEIGHT - PAD_T - PAD_B;
  const barW = chartW / BINS;

  return (
    <div style={{ padding: '8px 0' }}>
      <svg width="100%" height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="xMidYMid meet" style={{ display: 'block', overflow: 'visible' }}>
        {/* Y grid */}
        {Array.from({ length: 5 }, (_, i) => {
          const val = (maxCount * (i + 1)) / 5;
          const y = PAD_T + chartH - (val / maxCount) * chartH;
          return (
            <g key={i}>
              <line x1={PAD_L} y1={y} x2={PAD_L + chartW} y2={y} stroke={t.tableBorder} strokeWidth={0.5} />
              <text x={PAD_L - 6} y={y + 4} textAnchor="end" fontSize={10} fontFamily={t.fontMono} fill={t.textMuted}>{Math.round(val)}</text>
            </g>
          );
        })}
        {/* Bars */}
        {bins.map((bin, i) => {
          const barH = (bin.count / maxCount) * chartH;
          const x = PAD_L + i * barW;
          const y = PAD_T + chartH - barH;
          const isH = hoveredIdx === i;
          return (
            <g key={i} onMouseEnter={() => setHoveredIdx(i)} onMouseLeave={() => setHoveredIdx(null)}>
              <rect x={x + 1} y={y} width={barW - 2} height={barH} rx={1}
                fill={barColor} opacity={isH ? 1 : 0.85} style={{ transition: 'opacity 0.1s' }} />
              {isH && (
                <text x={x + barW / 2} y={y - 4} textAnchor="middle" fontSize={10} fontFamily={t.fontMono} fill={t.textPrimary}>
                  {bin.count}
                </text>
              )}
            </g>
          );
        })}
        {/* X labels */}
        {bins.filter((_, i) => i % Math.ceil(BINS / 6) === 0).map((bin, i) => {
          const idx = bins.indexOf(bin);
          return (
            <text key={i} x={PAD_L + idx * barW + barW / 2} y={PAD_T + chartH + 16} textAnchor="middle" fontSize={10} fontFamily={t.fontMono} fill={t.textMuted}>
              {abbreviate(bin.low, numCol, chartConfig?.format, metaFor(result, numCol))}
            </text>
          );
        })}
        {/* Axes */}
        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={PAD_T + chartH} stroke={t.tableBorder} strokeWidth={1} />
        <line x1={PAD_L} y1={PAD_T + chartH} x2={PAD_L + chartW} y2={PAD_T + chartH} stroke={t.tableBorder} strokeWidth={1} />
        {/* Label */}
        <text x={PAD_L + chartW / 2} y={HEIGHT - 2} textAnchor="middle" fontSize={10} fontFamily={t.font} fill={t.textMuted}>{numCol}</text>
      </svg>
    </div>
  );
}

// ─── Sankey / Flow Chart ─────────────────────────────────────────────────────

function SankeyChart({ result, themeMode, chartConfig }: { result: QueryResult; themeMode: ThemeMode; chartConfig?: CellChartConfig }) {
  const t = themes[themeMode];
  const palette = getPalette(chartConfig?.colorPalette, themeMode);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const sample = result.rows.slice(0, 20);
  const numericColumns = result.columns.filter((column) => isMeasureColumn(result, column) && sample.some((row) => isNumericValue(row[column])));
  const dimensionColumns = result.columns.filter((column) => !numericColumns.includes(column));
  const sourceCol = chartConfig?.x && dimensionColumns.includes(chartConfig.x)
    ? chartConfig.x
    : dimensionColumns.find((column) => /(?:^|_)(?:source|from|origin|upstream|supplier|producer|category)(?:_|$)/i.test(column)) ?? dimensionColumns[0];
  const targetCol = chartConfig?.color && dimensionColumns.includes(chartConfig.color) && chartConfig.color !== sourceCol
    ? chartConfig.color
    : dimensionColumns.find((column) => column !== sourceCol && /(?:^|_)(?:target|to|destination|downstream|consumer|customer|product)(?:_|$)/i.test(column))
      ?? dimensionColumns.find((column) => column !== sourceCol);
  const valueCol = chartConfig?.y && numericColumns.includes(chartConfig.y) ? chartConfig.y : numericColumns[0];

  if (!sourceCol || !targetCol || !valueCol) return <TableOutput result={result} themeMode={themeMode} />;

  const aggregated = new Map<string, { source: string; target: string; value: number }>();
  for (const row of result.rows) {
    const source = String(row[sourceCol] ?? '').trim();
    const target = String(row[targetCol] ?? '').trim();
    const value = Math.abs(Number(row[valueCol] ?? 0));
    if (!source || !target || !Number.isFinite(value) || value <= 0) continue;
    const key = `${source}\u0000${target}`;
    const previous = aggregated.get(key);
    aggregated.set(key, { source, target, value: (previous?.value ?? 0) + value });
  }
  const allLinks = [...aggregated.values()].sort((left, right) => right.value - left.value);
  if (allLinks.length === 0) return <TableOutput result={result} themeMode={themeMode} />;

  const sourceTotals = new Map<string, number>();
  const targetTotals = new Map<string, number>();
  allLinks.forEach((link) => {
    sourceTotals.set(link.source, (sourceTotals.get(link.source) ?? 0) + link.value);
    targetTotals.set(link.target, (targetTotals.get(link.target) ?? 0) + link.value);
  });
  const sources = [...sourceTotals].sort((left, right) => right[1] - left[1]).slice(0, 12).map(([name]) => name);
  const targets = [...targetTotals].sort((left, right) => right[1] - left[1]).slice(0, 12).map(([name]) => name);
  const visibleSources = new Set(sources);
  const visibleTargets = new Set(targets);
  const links = allLinks.filter((link) => visibleSources.has(link.source) && visibleTargets.has(link.target)).slice(0, 40);
  const maxLink = Math.max(...links.map((link) => link.value), 1);

  const WIDTH = 640;
  const HEIGHT = Math.max(250, Math.max(sources.length, targets.length) * 34 + 40);
  const SOURCE_X = 132, TARGET_X = WIDTH - 144, NODE_W = 12, PAD_Y = 28;
  const nodeY = (index: number, count: number) => count <= 1
    ? HEIGHT / 2
    : PAD_Y + index * ((HEIGHT - PAD_Y * 2) / (count - 1));
  const sourceIndex = new Map(sources.map((name, index) => [name, index]));
  const targetIndex = new Map(targets.map((name, index) => [name, index]));

  return (
    <div style={{ padding: '8px 0', overflowX: 'auto' }}>
      <svg
        role="img"
        aria-label={`${sourceCol} to ${targetCol} flow by ${valueCol}`}
        width="100%"
        height={HEIGHT}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="xMidYMid meet"
        style={{ display: 'block', minWidth: 520 }}
      >
        <text x={SOURCE_X} y={14} textAnchor="middle" fontSize={10} fontWeight={700} fontFamily={t.font} fill={t.textMuted}>{sourceCol}</text>
        <text x={TARGET_X} y={14} textAnchor="middle" fontSize={10} fontWeight={700} fontFamily={t.font} fill={t.textMuted}>{targetCol}</text>
        {links.map((link, index) => {
          const sy = nodeY(sourceIndex.get(link.source) ?? 0, sources.length);
          const ty = nodeY(targetIndex.get(link.target) ?? 0, targets.length);
          const key = `${link.source}\u0000${link.target}`;
          const active = hoveredKey === key;
          const path = `M ${SOURCE_X + NODE_W},${sy} C ${SOURCE_X + 150},${sy} ${TARGET_X - 150},${ty} ${TARGET_X},${ty}`;
          const midX = WIDTH / 2;
          const midY = (sy + ty) / 2;
          return (
            <g key={key} onMouseEnter={() => setHoveredKey(key)} onMouseLeave={() => setHoveredKey(null)}>
              <path d={path} fill="none" stroke={palette[index % palette.length]} strokeWidth={Math.max(2, (link.value / maxLink) * 18)} opacity={hoveredKey === null || active ? 0.7 : 0.14} strokeLinecap="round" style={{ transition: 'opacity 0.15s', cursor: 'default' }} />
              {active ? (
                <g pointerEvents="none">
                  <rect x={midX - 72} y={midY - 18} width={144} height={36} rx={5} fill={t.cellBg} stroke={t.cellBorder} />
                  <text x={midX} y={midY - 3} textAnchor="middle" fontSize={9.5} fontFamily={t.font} fill={t.textSecondary}>{link.source} → {link.target}</text>
                  <text x={midX} y={midY + 11} textAnchor="middle" fontSize={11} fontWeight={700} fontFamily={t.fontMono} fill={t.textPrimary}>{abbreviate(link.value, valueCol, chartConfig?.format, metaFor(result, valueCol))}</text>
                </g>
              ) : null}
            </g>
          );
        })}
        {sources.map((source, index) => {
          const y = nodeY(index, sources.length);
          return (
            <g key={`source-${source}`}>
              <rect x={SOURCE_X} y={y - 9} width={NODE_W} height={18} rx={3} fill={palette[index % palette.length]} />
              <text x={SOURCE_X - 7} y={y + 3} textAnchor="end" fontSize={10.5} fontFamily={t.font} fill={t.textSecondary}>{source.length > 18 ? `${source.slice(0, 17)}…` : source}</text>
            </g>
          );
        })}
        {targets.map((target, index) => {
          const y = nodeY(index, targets.length);
          return (
            <g key={`target-${target}`}>
              <rect x={TARGET_X} y={y - 9} width={NODE_W} height={18} rx={3} fill={palette[(index + sources.length) % palette.length]} />
              <text x={TARGET_X + NODE_W + 7} y={y + 3} textAnchor="start" fontSize={10.5} fontFamily={t.font} fill={t.textSecondary}>{target.length > 18 ? `${target.slice(0, 17)}…` : target}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ─── Waterfall Chart ──────────────────────────────────────────────────────────

function WaterfallChart({ result, themeMode, chartConfig }: { result: QueryResult; themeMode: ThemeMode; chartConfig?: CellChartConfig }) {
  const t = themes[themeMode];
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const { labelCol, valueCol } = pickColumns(result, chartConfig);

  const data = result.rows.slice(0, 15).map((row) => ({
    label: String(row[labelCol] ?? ''),
    value: Number(row[valueCol] ?? 0),
  }));

  if (data.length === 0) return null;

  // Compute running totals
  let running = 0;
  const bars = data.map((d) => {
    const start = running;
    running += d.value;
    return { ...d, start, end: running };
  });

  const allVals = bars.flatMap((b) => [b.start, b.end]);
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(0, ...allVals);
  const valRange = maxVal - minVal || 1;

  const WIDTH = 560, HEIGHT = 240;
  const PAD_L = 52, PAD_R = 16, PAD_T = 16, PAD_B = 44;
  const chartW = WIDTH - PAD_L - PAD_R, chartH = HEIGHT - PAD_T - PAD_B;
  const barW = chartW / bars.length;

  const toY = (v: number) => PAD_T + chartH - ((v - minVal) / valRange) * chartH;

  return (
    <div style={{ padding: '8px 0' }}>
      <svg width="100%" height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="xMidYMid meet" style={{ display: 'block', overflow: 'visible' }}>
        {/* Y grid */}
        {Array.from({ length: 6 }, (_, i) => {
          const val = minVal + (valRange * i) / 5;
          const y = toY(val);
          return (
            <g key={i}>
              <line x1={PAD_L} y1={y} x2={PAD_L + chartW} y2={y} stroke={t.tableBorder} strokeWidth={0.5} />
              <text x={PAD_L - 6} y={y + 4} textAnchor="end" fontSize={10} fontFamily={t.fontMono} fill={t.textMuted}>{abbreviate(val, valueCol, chartConfig?.format, metaFor(result, valueCol))}</text>
            </g>
          );
        })}
        {/* Zero line */}
        <line x1={PAD_L} y1={toY(0)} x2={PAD_L + chartW} y2={toY(0)} stroke={t.textMuted} strokeWidth={1} strokeDasharray="3,3" />
        {/* Bars + connectors */}
        {bars.map((bar, i) => {
          const x = PAD_L + i * barW;
          const y1 = toY(Math.max(bar.start, bar.end));
          const y2 = toY(Math.min(bar.start, bar.end));
          const h = y2 - y1;
          const isPositive = bar.value >= 0;
          const isH = hoveredIdx === i;
          return (
            <g key={i} onMouseEnter={() => setHoveredIdx(i)} onMouseLeave={() => setHoveredIdx(null)}>
              {/* Connector line to next bar */}
              {i < bars.length - 1 && (
                <line x1={x + barW - 2} y1={toY(bar.end)} x2={x + barW + 2} y2={toY(bar.end)} stroke={t.textMuted} strokeWidth={1} strokeDasharray="2,2" />
              )}
              <rect x={x + 4} y={y1} width={barW - 8} height={Math.max(h, 1)} rx={2}
                fill={isPositive ? t.success : t.error} opacity={isH ? 1 : 0.8} style={{ transition: 'opacity 0.1s' }} />
              {isH && (
                <text x={x + barW / 2} y={y1 - 4} textAnchor="middle" fontSize={10} fontFamily={t.fontMono} fill={t.textPrimary}>
                  {bar.value >= 0 ? '+' : ''}{abbreviate(bar.value, valueCol, chartConfig?.format, metaFor(result, valueCol))}
                </text>
              )}
            </g>
          );
        })}
        {/* X labels */}
        {bars.map((bar, i) => (
          <text key={i} x={PAD_L + i * barW + barW / 2} y={HEIGHT - 6} textAnchor="middle" fontSize={9} fontFamily={t.font} fill={t.textMuted}
            transform={`rotate(-20, ${PAD_L + i * barW + barW / 2}, ${HEIGHT - 6})`}>
            {bar.label.length > 8 ? bar.label.slice(0, 7) + '…' : bar.label}
          </text>
        ))}
        {/* Axes */}
        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={PAD_T + chartH} stroke={t.tableBorder} strokeWidth={1} />
        <line x1={PAD_L} y1={PAD_T + chartH} x2={PAD_L + chartW} y2={PAD_T + chartH} stroke={t.tableBorder} strokeWidth={1} />
      </svg>
    </div>
  );
}

// ─── Gauge Chart ──────────────────────────────────────────────────────────────

function GaugeChart({ result, themeMode, chartConfig }: { result: QueryResult; themeMode: ThemeMode; chartConfig?: CellChartConfig }) {
  const t = themes[themeMode];

  const row = result.rows[0];
  if (!row) return null;

  const yCol = (chartConfig?.y && result.columns.includes(chartConfig.y) ? chartConfig.y : undefined) ??
    measureColumns(result).find((c) => isNumericValue(row[c])) ?? result.columns[0];
  const rawVal = Number(row[yCol] ?? 0);
  const label = chartConfig?.title ?? yCol;

  // Assume 0-100 range unless value exceeds that
  const max = rawVal > 100 ? rawVal * 1.2 : 100;
  const pct = Math.min(Math.max(rawVal / max, 0), 1);

  const CX = 120, CY = 110, R = 80;
  // Arc from 180° to 0° (bottom half of circle)
  const startAngle = Math.PI;
  const endAngle = 0;
  const sweepAngle = startAngle - (startAngle - endAngle) * pct;

  const x1 = CX + R * Math.cos(startAngle);
  const y1 = CY + R * Math.sin(startAngle);
  const x2 = CX + R * Math.cos(sweepAngle);
  const y2 = CY + R * Math.sin(sweepAngle);
  const large = pct > 0.5 ? 1 : 0;

  // Background arc
  const bgX2 = CX + R * Math.cos(endAngle);
  const bgY2 = CY + R * Math.sin(endAngle);

  // Color based on percentage
  const color = pct < 0.33 ? t.error : pct < 0.66 ? t.warning : t.success;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '16px 24px' }}>
      <svg width={240} height={140} style={{ display: 'block', overflow: 'visible' }}>
        {/* Background arc */}
        <path d={`M ${x1} ${y1} A ${R} ${R} 0 1 1 ${bgX2} ${bgY2}`}
          fill="none" stroke={t.tableBorder} strokeWidth={12} strokeLinecap="round" />
        {/* Value arc */}
        {pct > 0 && (
          <path d={`M ${x1} ${y1} A ${R} ${R} 0 ${large} 1 ${x2} ${y2}`}
            fill="none" stroke={color} strokeWidth={12} strokeLinecap="round" />
        )}
        {/* Value text */}
        <text x={CX} y={CY - 4} textAnchor="middle" fontSize={28} fontFamily={t.fontMono} fill={color} fontWeight={700}>
          {abbreviate(rawVal, yCol, chartConfig?.format, metaFor(result, yCol))}
        </text>
        <text x={CX} y={CY + 16} textAnchor="middle" fontSize={11} fontFamily={t.font} fill={t.textMuted}>
          {label}
        </text>
      </svg>
    </div>
  );
}

// ─── ChartOutput ──────────────────────────────────────────────────────────────

function ChartConfigPopover({
  config,
  columns,
  onChange,
  onClose,
  t,
}: {
  config: CellChartConfig;
  columns: string[];
  onChange: (updates: Partial<CellChartConfig>) => void;
  onClose: () => void;
  t: typeof themes['dark'];
}) {
  const inputStyle: React.CSSProperties = {
    background: t.inputBg,
    border: `1px solid ${t.inputBorder}`,
    borderRadius: 4,
    color: t.textPrimary,
    fontSize: 11,
    fontFamily: t.font,
    padding: '4px 8px',
    outline: 'none',
    width: '100%',
    boxSizing: 'border-box' as const,
  };

  return (
    <div
      style={{
        position: 'absolute',
        top: 4,
        right: 4,
        zIndex: 100,
        background: t.cellBg,
        border: `1px solid ${t.headerBorder}`,
        borderRadius: 8,
        padding: 12,
        width: 240,
        boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        display: 'grid',
        gap: 8,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 11, fontWeight: 600, color: t.textPrimary, fontFamily: t.font }}>Chart Settings</span>
        <button onClick={onClose} style={{ background: 'none', border: 'none', color: t.textMuted, cursor: 'pointer', fontSize: 14 }}>&times;</button>
      </div>
      <label style={{ fontSize: 11, color: t.textMuted, fontFamily: t.font }}>
        Title
        <input value={config.title ?? ''} onChange={(e) => onChange({ title: e.target.value || undefined })} placeholder="Chart title" style={{ ...inputStyle, marginTop: 2 }} />
      </label>
      <label style={{ fontSize: 11, color: t.textMuted, fontFamily: t.font }}>
        X-axis label
        <input value={config.xLabel ?? ''} onChange={(e) => onChange({ xLabel: e.target.value || undefined })} placeholder="Auto" style={{ ...inputStyle, marginTop: 2 }} />
      </label>
      <label style={{ fontSize: 11, color: t.textMuted, fontFamily: t.font }}>
        Y-axis label
        <input value={config.yLabel ?? ''} onChange={(e) => onChange({ yLabel: e.target.value || undefined })} placeholder="Auto" style={{ ...inputStyle, marginTop: 2 }} />
      </label>
      <label style={{ fontSize: 11, color: t.textMuted, fontFamily: t.font }}>
        Legend
        <select value={config.legendPosition ?? 'top'} onChange={(e) => onChange({ legendPosition: e.target.value as CellChartConfig['legendPosition'] })} style={{ ...inputStyle, marginTop: 2 }}>
          <option value="top">Top</option>
          <option value="bottom">Bottom</option>
          <option value="left">Left</option>
          <option value="right">Right</option>
          <option value="none">Hidden</option>
        </select>
      </label>
      <label style={{ fontSize: 11, color: t.textMuted, fontFamily: t.font }}>
        Color palette
        <select value={selectedPaletteOption(config.colorPalette)} onChange={(e) => onChange({ colorPalette: e.target.value as CellChartConfig['colorPalette'] })} style={{ ...inputStyle, marginTop: 2 }}>
          {CHART_PALETTE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </label>
      <label style={{ fontSize: 11, color: t.textMuted, fontFamily: t.font }}>
        Max items
        <input type="number" value={config.maxItems ?? DEFAULT_MAX_ITEMS} min={5} max={200} onChange={(e) => onChange({ maxItems: parseInt(e.target.value) || DEFAULT_MAX_ITEMS })} style={{ ...inputStyle, marginTop: 2 }} />
      </label>
    </div>
  );
}

/** "Lifetime Spend" for `lifetime_spend`. */
function fieldWords(name: string): string {
  return name.replace(/^.*__/, '').replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * What a chart says when a field it needs is not in its data (V11: a bar of a
 * field the result lacks blanked App Studio, even after a reload).
 */
export function missingFieldWords(missing: string[]): string {
  const named = missing.filter((name) => name !== 'a value');
  if (!named.length) return 'This chart has no value to show: its data has no number column.';
  return `${named.length === 1 ? 'This field isn\u2019t' : 'These fields aren\u2019t'} in the data: ${named.map(fieldWords).join(', ')}. Pick another field, or edit the tile.`;
}

/** A chart that throws while drawing stops at its own box, never the page around it. */
class ChartErrorBoundary extends React.Component<{ resetKey: unknown; children: React.ReactNode }, { failed: string | null; resetKey: unknown }> {
  state = { failed: null as string | null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<{ failed: string | null }> {
    return { failed: error instanceof Error ? error.message : String(error) };
  }

  static getDerivedStateFromProps(props: { resetKey: unknown }, state: { failed: string | null; resetKey: unknown }) {
    // New data or settings: draw again.
    return props.resetKey === state.resetKey ? null : { failed: null, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error): void {
    console.error('[zlens] a chart could not be drawn', error);
  }

  render(): React.ReactNode {
    if (this.state.failed === null) return this.props.children;
    return <div role="status" data-testid="chart-failed" style={{ padding: 16, fontSize: 13, color: 'var(--color-text-secondary)' }}>This chart couldn{'\u2019'}t be drawn from its data. Edit the tile to pick its fields again.</div>;
  }
}

export function ChartOutput(props: ChartOutputProps & { onConfigChange?: (updates: Partial<CellChartConfig>) => void }) {
  const { result, themeMode, chartConfig } = props;
  const t = themes[themeMode];
  const missing = chartMissingFields(result, resolveChartType(result, chartConfig), chartConfig);
  if (missing.length) {
    return <div role="status" data-testid="chart-missing-field" style={{ padding: 16, fontSize: 13, color: t.textSecondary, fontFamily: t.font }}>{missingFieldWords(missing)}</div>;
  }
  return <ChartErrorBoundary resetKey={result}><ChartOutputBody {...props} /></ChartErrorBoundary>;
}

function ChartOutputBody({ result, themeMode, chartConfig, availableHeight, availableWidth, onMarkSelect, onConfigChange }: ChartOutputProps & { onConfigChange?: (updates: Partial<CellChartConfig>) => void }) {
  const t = themes[themeMode];
  const resolvedType = resolveChartType(result, chartConfig);
  const [showConfig, setShowConfig] = useState(false);

  // KPI renders without toggle bar
  if (resolvedType === 'kpi') {
    return <KpiCard result={result} label={chartConfig?.title ?? 'This KPI'} themeMode={themeMode} chartConfig={chartConfig} availableWidth={availableWidth} availableHeight={availableHeight} />;
  }

  return (
    <div style={{ position: 'relative' }}>
      {chartConfig?.title && (
        <div style={{ padding: '8px 12px 0', fontSize: 13, fontWeight: 600, color: t.textPrimary, fontFamily: t.font, textAlign: 'center' }}>
          {chartConfig.title}
        </div>
      )}
      {onConfigChange && (
        <button
          onClick={() => setShowConfig(!showConfig)}
          title="Chart settings"
          style={{
            position: 'absolute',
            top: 4,
            right: 4,
            zIndex: 50,
            background: showConfig ? `${t.accent}18` : 'transparent',
            border: `1px solid ${showConfig ? t.accent : 'transparent'}`,
            borderRadius: 4,
            color: showConfig ? t.accent : t.textMuted,
            cursor: 'pointer',
            fontSize: 14,
            padding: '2px 6px',
            lineHeight: 1,
          }}
        >
          &#9881;
        </button>
      )}
      {showConfig && onConfigChange && (
        <ChartConfigPopover
          config={chartConfig ?? {}}
          columns={result.columns}
          onChange={(updates) => onConfigChange(updates)}
          onClose={() => setShowConfig(false)}
          t={t}
        />
      )}
      {renderChart(resolvedType, result, themeMode, chartConfig, availableHeight, availableWidth, onMarkSelect)}
    </div>
  );
}

export function renderChart(chartType: ChartType, result: QueryResult, themeMode: ThemeMode, chartConfig?: CellChartConfig, availableHeight?: number, availableWidth?: number, onMarkSelect?: (row: Record<string, unknown>) => void): React.ReactElement | null {
  if (!ECHARTS_CHART_TYPES.has(chartType)) return renderSvgChart(chartType, result, themeMode, chartConfig, availableHeight, availableWidth);
  // Standard charts are drawn by ECharts alone from the DQL chart settings
  // (RFC 0008 step 4). The hand-drawn SVG copies of these ten types were
  // removed in R3; data ECharts cannot draw (no rows, a scatter with one
  // measure) shows as its rows.
  return (
    <EChartsChart
      chartType={chartType}
      result={result}
      themeMode={themeMode}
      config={chartConfig}
      availableHeight={availableHeight}
      availableWidth={availableWidth}
      onMarkSelect={onMarkSelect}
      fallback={<TableOutput result={result} themeMode={themeMode} />}
    />
  );
}

/** The chart types ECharts does not draw here yet: histogram, sankey, waterfall and gauge; KPI and table. */
function renderSvgChart(chartType: ChartType, result: QueryResult, themeMode: ThemeMode, chartConfig?: CellChartConfig, availableHeight?: number, availableWidth?: number): React.ReactElement | null {
  switch (chartType) {
    case 'histogram':
      return <HistogramChart result={result} themeMode={themeMode} chartConfig={chartConfig} />;
    case 'sankey':
      return <SankeyChart result={result} themeMode={themeMode} chartConfig={chartConfig} />;
    case 'waterfall':
      return <WaterfallChart result={result} themeMode={themeMode} chartConfig={chartConfig} />;
    case 'gauge':
      return <GaugeChart result={result} themeMode={themeMode} chartConfig={chartConfig} />;
    case 'kpi':
      return <KpiCard result={result} label={chartConfig?.title ?? 'This KPI'} themeMode={themeMode} chartConfig={chartConfig} availableWidth={availableWidth} availableHeight={availableHeight} />;
    default:
      return <TableOutput result={result} themeMode={themeMode} />;
  }
}

function ColumnWarnings({ warnings, t }: { warnings: string[]; t: typeof themes['dark'] }) {
  return (
    <div style={{ padding: '4px 12px', background: '#e3b34115', borderBottom: '1px solid #e3b34130', display: 'flex', flexDirection: 'column', gap: 2 }}>
      {warnings.map((w, i) => (
        <span key={i} style={{ fontSize: 11, color: '#e3b341', fontFamily: t.font }}>{w}</span>
      ))}
    </div>
  );
}

/** Reorder columns so that the explicit x/y cols come first (for bar/line charts) */
function reorderColumns(result: QueryResult, xCol?: string, yCol?: string): QueryResult {
  const cols = result.columns;
  const ordered: string[] = [];
  if (xCol && cols.includes(xCol)) ordered.push(xCol);
  if (yCol && cols.includes(yCol)) ordered.push(yCol);
  for (const c of cols) {
    if (!ordered.includes(c)) ordered.push(c);
  }
  if (ordered.join(',') === cols.join(',')) return result;
  return {
    ...result,
    columns: ordered,
    rows: result.rows.map((row) => {
      const reordered: Record<string, unknown> = {};
      for (const c of ordered) reordered[c] = row[c];
      return reordered;
    }),
  };
}
