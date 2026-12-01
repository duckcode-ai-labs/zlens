import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { QueryResult } from '../../store/types';
import { KpiCard, kpiHtml, usesKpiCard } from './KpiCard';
import { ChartOutput } from './ChartOutput';
import { ChartStylePanel } from '../apps/builder/ChartStylePanel';
import { vizTypeForEncoding } from '../apps/builder/field-query';

const result = {
  columns: ['order_date_month', 'revenue'],
  rows: [
    { order_date_month: '2026-01-01', revenue: 60 },
    { order_date_month: '2026-02-01', revenue: 30 },
    { order_date_month: '2026-03-01', revenue: 55 },
  ],
  columnsMeta: [{ name: 'order_date_month', kind: 'date', grain: 'month' }, { name: 'revenue', kind: 'currency', unit: 'USD' }],
} as unknown as QueryResult;
const query = { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] };

describe('KPI tiles with a trend and a target (RFC 0009 step 4)', () => {
  it('shows the latest period, its change in words and a sparkline', () => {
    const markup = renderToStaticMarkup(<KpiCard result={result} query={query} style={{ kpi: { target: 50, targetLabel: 'Plan' } }} label="Revenue" />);
    expect(markup).toContain('$55.00');
    expect(markup).toContain('Up');
    expect(markup).toContain('+$25');
    expect(markup).toContain('(+83.3%)');
    expect(markup).toContain('vs ');
    expect(markup).toContain('aria-label="Trend of Revenue over 3 periods"');
    expect(markup).toContain('✓ On track');
    expect(markup).toContain('110% of Plan $50.00');
  });

  it('draws the same KPI as static markup', () => {
    const html = kpiHtml(result, query, { kpi: { target: 80, better: 'higher' } }, 'Revenue')!;
    expect(html).toContain('<div class="dql-tile-kpi">$55.00</div>');
    expect(html).toContain('dql-kpi-change up');
    expect(html).toContain('✕ Off track');
  });

  it('uses the card for a KPI with a date or a target, and keeps such a KPI a KPI as fields move', () => {
    expect(usesKpiCard(query, undefined)).toBe(true);
    expect(usesKpiCard({ dimensions: [], measures: [{ measure: 'revenue' }] }, { kpi: { target: 1 } })).toBe(true);
    expect(usesKpiCard({ dimensions: [], measures: [{ measure: 'revenue' }] }, undefined)).toBe(false);
    const isTime = (field: string) => field === 'order_date';
    expect(vizTypeForEncoding({ version: 1, columns: [{ dimension: 'order_date' }], rows: [{ measure: 'revenue' }] }, isTime, 'single_value')).toBe('single_value');
    expect(vizTypeForEncoding({ version: 1, columns: [{ dimension: 'order_date' }], rows: [{ measure: 'revenue' }] }, isTime, 'bar')).toBe('bar');
  });

  it('offers a target in the measure unit, a rate in percent', () => {
    const markup = renderToStaticMarkup(<ChartStylePanel vizType="single_value" style={{ kpi: { target: 0.5 } }} kpiUnit="percent" disabled={false} onChange={() => undefined} />);
    expect(markup).toContain('aria-label="Target, in percent"');
    expect(markup).toContain('value="50"');
    expect(markup).toContain('Higher is better');
  });
});

describe('one KPI on every surface (R3)', () => {
  const total = {
    columns: ['total_net_revenue'],
    rows: [{ total_net_revenue: 33_116_752_392.08 }],
    columnsMeta: [{ name: 'total_net_revenue', kind: 'currency', unit: 'USD' }],
  } as unknown as QueryResult;

  // Changed on purpose (Power BI run 3): the KPI default is four significant digits, so the card reads
  // $33.12B like Power BI's "33.12bn" and Snowflake's "33.12B", where it read $33.1B after R3.
  it('reads the same figure in a notebook chart, an App tile and a Custom layout', () => {
    const chart = renderToStaticMarkup(<ChartOutput result={total} themeMode="light" chartConfig={{ chart: 'kpi' }} />);
    const tile = renderToStaticMarkup(<KpiCard result={total} label="Total net revenue" themeMode="light" />);
    const html = kpiHtml(total, undefined, undefined, 'Total net revenue')!;
    expect(chart).toContain('>$33.12B</span>');
    expect(tile).toContain('>$33.12B</span>');
    expect(html).toBe('<div class="dql-tile-kpi">$33.12B</div>');
  });

  it('keeps four significant digits on a count too: 911.4K', () => {
    const lineItems = { columns: ['line_items'], rows: [{ line_items: 911_395 }] } as unknown as QueryResult;
    expect(renderToStaticMarkup(<KpiCard result={lineItems} label="Line items shipped, 1997" />)).toContain('>911.4K</span>');
  });

  it('keeps the tile’s units and decimals: 33.12B like the report', () => {
    const withDecimals = { ...total, columnsMeta: [{ name: 'total_net_revenue', kind: 'number', notation: 'compact', fixedDecimals: 2 }] } as unknown as QueryResult;
    expect(kpiHtml(withDecimals, undefined, undefined, 'Total')).toBe('<div class="dql-tile-kpi">33.12B</div>');
  });

  it('turns a trend KPI short from 100,000 up, as a bare one does', () => {
    const big = { ...result, rows: result.rows.map((row) => ({ ...row, revenue: Number(row.revenue) * 10_000 })) } as QueryResult;
    // Four significant digits, trailing zeros dropped: $550K (it read $550.0K before Power BI run 3).
    expect(renderToStaticMarkup(<KpiCard result={big} query={query} label="Revenue" />)).toContain('$550K');
  });

  it('draws a notebook Single value card’s own figure in the same component', () => {
    const markup = renderToStaticMarkup(<KpiCard result={total} label="Sum" value="1,234.50" themeMode="dark" />);
    expect(markup).toContain('class="dql-kpi-value"');
    expect(markup).toContain('>1,234.50</span>');
  });
});
