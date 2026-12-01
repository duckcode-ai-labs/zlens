import React from 'react';
import type { CellChartConfig } from '../../store/types';
import type { Theme } from '../../themes/notebook-theme';
import { CHART_PALETTE_OPTIONS, selectedPaletteOption } from './chart-palettes';
import { DEFAULT_MAX_CATEGORIES } from './echarts/viz-option';

/** Where a notebook chart's legend goes. */
export const LEGEND_POSITION_OPTIONS: ReadonlyArray<{ value: NonNullable<CellChartConfig['legendPosition']>; label: string }> = [
  { value: 'top', label: 'Top' },
  { value: 'bottom', label: 'Bottom' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
  { value: 'none', label: 'Hidden' },
];

/** The chart settings the Style tab and the chart's settings popover share, so both set the same fields. */
export const CHART_STYLE_FIELD_LABELS = {
  title: 'Title',
  xLabel: 'X-axis title',
  yLabel: 'Y-axis title',
  legend: 'Legend',
  palette: 'Color palette',
  maxItems: 'Max items',
} as const;

export interface ChartStyleFieldsProps {
  config: CellChartConfig;
  onChange: (patch: Partial<CellChartConfig>) => void;
  t: Theme;
}

/**
 * A notebook chart's Style settings: title, axis titles, legend place, palette and how many categories it
 * draws. Every field is read by the chart (viz-option.ts). No hooks, so a test can open it without a DOM.
 */
export function ChartStyleFields({ config, onChange, t }: ChartStyleFieldsProps): React.ReactElement {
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
    boxSizing: 'border-box',
    marginTop: 2,
  };
  const labelStyle: React.CSSProperties = { display: 'block', fontSize: 11, color: t.textMuted, fontFamily: t.font };
  const text = (value: string) => (value.trim() ? value : undefined);
  return (
    <div data-testid="chart-style-fields" style={{ display: 'grid', gap: 8 }}>
      <label style={labelStyle}>
        {CHART_STYLE_FIELD_LABELS.title}
        <input name="title" value={config.title ?? ''} onChange={(e) => onChange({ title: text(e.target.value) })} placeholder="Chart title" style={inputStyle} />
      </label>
      <label style={labelStyle}>
        {CHART_STYLE_FIELD_LABELS.xLabel}
        <input name="xLabel" value={config.xLabel ?? ''} onChange={(e) => onChange({ xLabel: text(e.target.value) })} placeholder="None" style={inputStyle} />
      </label>
      <label style={labelStyle}>
        {CHART_STYLE_FIELD_LABELS.yLabel}
        <input name="yLabel" value={config.yLabel ?? ''} onChange={(e) => onChange({ yLabel: text(e.target.value) })} placeholder="None" style={inputStyle} />
      </label>
      <label style={labelStyle}>
        {CHART_STYLE_FIELD_LABELS.legend}
        <select name="legendPosition" value={config.legendPosition ?? 'top'} onChange={(e) => onChange({ legendPosition: e.target.value as CellChartConfig['legendPosition'] })} style={inputStyle}>
          {LEGEND_POSITION_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        <span style={{ display: 'block', marginTop: 2, fontSize: 10, color: t.textMuted }}>Shown when the chart has two or more series.</span>
      </label>
      <label style={labelStyle}>
        {CHART_STYLE_FIELD_LABELS.palette}
        <select name="colorPalette" value={selectedPaletteOption(config.colorPalette)} onChange={(e) => onChange({ colorPalette: e.target.value as CellChartConfig['colorPalette'] })} style={inputStyle}>
          {CHART_PALETTE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <label style={labelStyle}>
        {CHART_STYLE_FIELD_LABELS.maxItems}
        <input name="maxItems" type="number" value={config.maxItems ?? DEFAULT_MAX_CATEGORIES} min={5} max={200} onChange={(e) => onChange({ maxItems: parseInt(e.target.value, 10) || DEFAULT_MAX_CATEGORIES })} style={inputStyle} />
      </label>
    </div>
  );
}
