import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Cell, CellChartConfig, QueryResult } from '../../store/types';
import { themes } from '../../themes/notebook-theme';
import { ChartStyleFields } from '../output/ChartStyleFields';
import { buildVizOption } from '../output/echarts/viz-option';
import { ChartBuilderTabs, ChartCell } from './ChartCell';

/** The 25 TPC-H nations by net revenue, as in the V18 p8 new-user test. */
const NATIONS = ['FRANCE', 'INDONESIA', 'JORDAN', 'UNITED STATES', 'MOZAMBIQUE', 'ROMANIA', 'BRAZIL', 'JAPAN', 'ALGERIA', 'ARGENTINA', 'RUSSIA', 'CHINA', 'IRAQ', 'IRAN', 'ETHIOPIA', 'KENYA', 'VIETNAM', 'CANADA', 'GERMANY', 'MOROCCO', 'PERU', 'INDIA', 'SAUDI ARABIA', 'EGYPT', 'UNITED KINGDOM'];
const result: QueryResult = {
  columns: ['nation', 'net_revenue'],
  rows: NATIONS.map((nation, index) => ({ nation, net_revenue: 1_362_123_458.19 - index * 3_500_000 })),
  rowCount: NATIONS.length,
};
const t = themes.paper;

function chartCell(config: CellChartConfig): { cell: Cell; cells: Cell[] } {
  const upstream: Cell = { id: 'up', type: 'sql', content: 'select 1', name: 'nations', status: 'success', result };
  const cell: Cell = { id: 'chart-1', type: 'chart', content: '', name: 'nations_chart', status: 'idle', upstream: 'nations', chartConfig: config };
  return { cell, cells: [upstream, cell] };
}

type Element = React.ReactElement<Record<string, unknown>>;

/** Walks an element tree, calling hook-free function components, and returns the host elements that match. */
function findAll(node: React.ReactNode, match: (element: Element) => boolean, found: Element[] = []): Element[] {
  if (Array.isArray(node)) { node.forEach((child) => findAll(child, match, found)); return found; }
  if (!React.isValidElement(node)) return found;
  const element = node as Element;
  if (typeof element.type === 'function') return findAll((element.type as (props: unknown) => React.ReactNode)(element.props), match, found);
  if (match(element)) found.push(element);
  findAll(element.props.children as React.ReactNode, match, found);
  return found;
}

const textOf = (node: React.ReactNode): string => (Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : React.isValidElement(node) ? textOf((node as Element).props.children as React.ReactNode) : '');

describe('a notebook chart cell has a Style tab that opens (new-user test V18 p8)', () => {
  it('draws Data and Style as real tabs; clicking Style opens it', () => {
    const onTab = vi.fn();
    const tabs = findAll(<ChartBuilderTabs tab="data" onTab={onTab} theme={t} />, (element) => element.props.role === 'tab');
    expect(tabs.map((tab) => [tab.type, textOf(tab.props.children as React.ReactNode), tab.props['aria-selected']])).toEqual([['button', 'Data', true], ['button', 'Style', false]]);
    const style = tabs[1]!;
    expect((style.props.style as React.CSSProperties).cursor).toBe('pointer');
    (style.props.onClick as () => void)();
    expect(onTab).toHaveBeenCalledWith('style');
  });

  it('opens on the Data tab, and the Style tab shows the axis titles and the legend', () => {
    const { cell, cells } = chartCell({ chart: 'bar', x: 'nation', y: 'net_revenue' });
    const data = renderToStaticMarkup(<ChartCell cell={cell} cells={cells} index={1} themeMode="paper" onUpdate={() => undefined} />);
    expect(data).toContain('aria-selected="true"');
    expect(data).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*>Style</);
    expect(data).not.toContain('not-allowed');
    expect(data).toContain('+ drop column');
    const style = renderToStaticMarkup(<ChartCell cell={cell} cells={cells} index={1} themeMode="paper" onUpdate={() => undefined} initialTab="style" />);
    for (const label of ['X-axis title', 'Y-axis title', 'Legend', 'Shown when the chart has two or more series.']) expect(style).toContain(label);
    expect(style).not.toContain('+ drop column');
  });

  it('a set axis title and legend place reach the chart the cell draws', () => {
    let config: CellChartConfig = { chart: 'bar', x: 'nation', y: 'net_revenue' };
    const update = (patch: Partial<CellChartConfig>) => { config = { ...config, ...patch }; };
    const inputs = findAll(<ChartStyleFields config={config} onChange={update} t={t} />, (element) => element.type === 'input' || element.type === 'select');
    const field = (name: string) => inputs.find((element) => element.props.name === name)!;
    (field('xLabel').props.onChange as (event: unknown) => void)({ target: { value: 'Country' } });
    (field('yLabel').props.onChange as (event: unknown) => void)({ target: { value: 'Net revenue (USD)' } });
    (field('legendPosition').props.onChange as (event: unknown) => void)({ target: { value: 'left' } });
    expect(config).toMatchObject({ xLabel: 'Country', yLabel: 'Net revenue (USD)', legendPosition: 'left' });

    // The chart option: a horizontal bar of nations has its X field (Nation) down the left.
    const option = buildVizOption({ chartType: 'bar', result, themeMode: 'paper', config })!.option as { xAxis: { name?: string }; yAxis: { name?: string } };
    expect(option.yAxis.name).toBe('Country');
    expect(option.xAxis.name).toBe('Net revenue (USD)');

    // And the chart the cell draws.
    const { cell, cells } = chartCell(config);
    const markup = renderToStaticMarkup(<ChartCell cell={cell} cells={cells} index={1} themeMode="paper" onUpdate={() => undefined} />);
    expect(markup).toContain('>Country<');
    expect(markup).toContain('>Net revenue (USD)<');
  });

  it('draws all 25 nations, not the first 20', () => {
    const { cell, cells } = chartCell({ chart: 'bar', x: 'nation', y: 'net_revenue' });
    const markup = renderToStaticMarkup(<ChartCell cell={cell} cells={cells} index={1} themeMode="paper" onUpdate={() => undefined} />);
    for (const nation of ['MOROCCO', 'PERU', 'INDIA', 'SAUDI ARABIA', 'EGYPT', 'UNITED KINGDOM']) expect(markup).toContain(`>${nation}<`);
    expect(markup).not.toContain('chart-category-note');
  });
});
