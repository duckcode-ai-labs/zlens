import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Cell, CellChartConfig, QueryResult } from '../../store/types';
import { themes } from '../../themes/notebook-theme';
import { ChartStyleFields } from '../output/ChartStyleFields';
import { buildVizOption } from '../output/echarts/viz-option';
import { withDeclaredCurrencyOnly } from '../output/chart-helpers';
import { TableOutput } from '../output/TableOutput';
import { assignToSlot, ChartBuilderTabs, ChartCell, removeFromSlot, slotColumns } from './ChartCell';

/** The 25 TPC-H nations by net revenue, as in the V18 p8 new-user test. */
const NATIONS = ['FRANCE', 'INDONESIA', 'JORDAN', 'UNITED STATES', 'MOZAMBIQUE', 'ROMANIA', 'BRAZIL', 'JAPAN', 'ALGERIA', 'ARGENTINA', 'RUSSIA', 'CHINA', 'IRAQ', 'IRAN', 'ETHIOPIA', 'KENYA', 'VIETNAM', 'CANADA', 'GERMANY', 'MOROCCO', 'PERU', 'INDIA', 'SAUDI ARABIA', 'EGYPT', 'UNITED KINGDOM'];
const result: QueryResult = {
  columns: ['nation', 'net_revenue'],
  rows: NATIONS.map((nation, index) => ({ nation, net_revenue: 1_362_123_458.19 - index * 3_500_000 })),
  rowCount: NATIONS.length,
};
const t = themes.paper;

function chartCell(config: CellChartConfig, rows: QueryResult = result): { cell: Cell; cells: Cell[] } {
  const upstream: Cell = { id: 'up', type: 'sql', content: 'select 1', name: 'nations', status: 'success', result: rows };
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

/** The tester's notebook (V18 p10): net revenue in millions and line items in thousands, by nation. */
const P10: QueryResult = {
  columns: ['NATION', 'NET_REVENUE_M', 'LINE_ITEMS_K'],
  rows: [
    { NATION: 'ALGERIA', NET_REVENUE_M: 1333.63, LINE_ITEMS_K: 37 },
    { NATION: 'ARGENTINA', NET_REVENUE_M: 1329.23, LINE_ITEMS_K: 36 },
    { NATION: 'BRAZIL', NET_REVENUE_M: 1344.88, LINE_ITEMS_K: 37 },
    { NATION: 'CANADA', NET_REVENUE_M: 1310.32, LINE_ITEMS_K: 36 },
    { NATION: 'CHINA', NET_REVENUE_M: 1326.06, LINE_ITEMS_K: 36 },
  ],
  rowCount: 5,
  executionTime: 1,
};

describe('a Bar takes more than one measure on its Y shelf (new-user test V18 p10)', () => {
  const measures = new Set(['NET_REVENUE_M', 'LINE_ITEMS_K']);
  const isMeasure = (column: string) => measures.has(column);
  const bar: CellChartConfig = { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M' };

  it('adds a second measure next to the first instead of replacing it, and keeps one measure as before', () => {
    const two = { ...bar, ...assignToSlot(bar, 'y', 'LINE_ITEMS_K', { isMeasure }) };
    expect(two).toMatchObject({ chart: 'bar', y: 'NET_REVENUE_M', metrics: ['NET_REVENUE_M', 'LINE_ITEMS_K'] });
    expect(slotColumns(two, 'y')).toEqual(['NET_REVENUE_M', 'LINE_ITEMS_K']);
    // The same measure again changes nothing; the first measure on an empty shelf is just `y`, as before.
    expect(assignToSlot(two, 'y', 'LINE_ITEMS_K', { isMeasure })).toEqual({ y: 'NET_REVENUE_M', metrics: ['NET_REVENUE_M', 'LINE_ITEMS_K'] });
    expect(assignToSlot({ chart: 'bar', x: 'NATION' }, 'y', 'NET_REVENUE_M', { isMeasure })).toEqual({ y: 'NET_REVENUE_M', metrics: undefined });
    // Removing one leaves the other; removing the last empties the shelf.
    const one = { ...two, ...removeFromSlot(two, 'y', 'NET_REVENUE_M') };
    expect([one.y, one.metrics]).toEqual(['LINE_ITEMS_K', undefined]);
    expect(removeFromSlot(one, 'y', 'LINE_ITEMS_K')).toEqual({ y: undefined, metrics: undefined });
  });

  it('lines and areas take several measures too; a pie, a dimension or a drag to X still take one', () => {
    expect(assignToSlot({ ...bar, chart: 'line' }, 'y', 'LINE_ITEMS_K', { isMeasure }).metrics).toEqual(['NET_REVENUE_M', 'LINE_ITEMS_K']);
    expect(assignToSlot({ ...bar, chart: 'pie' }, 'y', 'LINE_ITEMS_K', { isMeasure })).toEqual({ y: 'LINE_ITEMS_K', metrics: undefined });
    expect(assignToSlot(bar, 'y', 'NATION', { isMeasure })).toEqual({ y: 'NATION', metrics: undefined });
    const two: CellChartConfig = { ...bar, metrics: ['NET_REVENUE_M', 'LINE_ITEMS_K'] };
    expect(slotColumns({ ...two, chart: 'pie' }, 'y')).toEqual(['NET_REVENUE_M']);
    expect(assignToSlot(two, 'x', 'LINE_ITEMS_K', { fromSlot: 'y', isMeasure })).toEqual({ x: 'LINE_ITEMS_K', y: 'NET_REVENUE_M', metrics: undefined });
    expect(assignToSlot(bar, 'y', 'NATION', { fromSlot: 'x', isMeasure })).toEqual({ x: undefined, y: 'NATION', metrics: undefined });
  });

  it('lists both measures on the shelf, offers another, and draws two series with a legend', () => {
    const { cell, cells } = chartCell({ ...bar, metrics: ['NET_REVENUE_M', 'LINE_ITEMS_K'] }, P10);
    const markup = renderToStaticMarkup(<ChartCell cell={cell} cells={cells} index={1} themeMode="paper" onUpdate={() => undefined} />);
    const shelf = /data-testid="chart-slot-y-list"(.*?)<\/button><\/div>/s.exec(markup)?.[1] ?? '';
    expect(shelf).toContain('>NET_REVENUE_M<');
    expect(shelf).toContain('>LINE_ITEMS_K<');
    expect(shelf).toContain('+ add measure');
    for (const name of ['NET REVENUE M', 'LINE ITEMS K']) expect(markup).toContain(`>${name}</text>`);
    // One measure: the slot as before, and an offer of a second measure under it.
    const single = renderToStaticMarkup(<ChartCell cell={chartCell(bar, P10).cell} cells={chartCell(bar, P10).cells} index={1} themeMode="paper" onUpdate={() => undefined} />);
    expect(single).toContain('+ add measure');
    expect(single).not.toContain('>LINE ITEMS K</text>');
  });
});

describe('a notebook shows a currency only where one is declared (new-user test V18 p10)', () => {
  it('reads NET_REVENUE_M as a plain number in the table and on the chart', () => {
    const table = renderToStaticMarkup(<TableOutput result={withDeclaredCurrencyOnly(P10)} themeMode="paper" />);
    expect(table).toContain('1,333.63');
    expect(table).not.toContain('$');
    const { cell, cells } = chartCell({ chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M' }, P10);
    const chart = renderToStaticMarkup(<ChartCell cell={cell} cells={cells} index={1} themeMode="paper" onUpdate={() => undefined} />);
    expect(chart).toMatch(/>1\.5K<\/text>/);
    expect(chart).not.toMatch(/>\$[\d.,]+K?<\/text>/);
  });

  it('keeps a declared currency: the result\'s contract, or a number format the chart asks for', () => {
    const declared: QueryResult = { ...P10, columnsMeta: [{ name: 'NET_REVENUE_M', kind: 'currency', unit: 'USD' }] };
    expect(withDeclaredCurrencyOnly(declared)).toBe(declared);
    expect(renderToStaticMarkup(<TableOutput result={withDeclaredCurrencyOnly(declared)} themeMode="paper" />)).toContain('$1,333.63');
    const asked = buildVizOption({ chartType: 'bar', result: withDeclaredCurrencyOnly(P10, { format: 'currency' }), themeMode: 'paper', config: { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M', format: 'currency' } })!;
    expect((asked.option.xAxis as { axisLabel: { formatter: (value: number) => string } }).axisLabel.formatter(1500)).toBe('$1.5K');
  });

  it('describes only the guessed column, the same way each time, and leaves App results to the App', () => {
    const shown = withDeclaredCurrencyOnly(P10);
    expect(shown.columnsMeta).toEqual([{ name: 'NET_REVENUE_M', kind: 'number' }]);
    expect(withDeclaredCurrencyOnly(P10)).toBe(shown);
    expect(P10.columnsMeta).toBeUndefined();
    const plain: QueryResult = { ...P10, columns: ['NATION', 'LINE_ITEMS_K'] };
    expect(withDeclaredCurrencyOnly(plain)).toBe(plain);
    // An App tile draws its own result as it always has: this is the notebook's choice, not the formatter's.
    const app = buildVizOption({ chartType: 'bar', result: P10, themeMode: 'paper', config: { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M', valueLabels: 'auto' } })!;
    expect((app.option.xAxis as { axisLabel: { formatter: (value: number) => string } }).axisLabel.formatter(1500)).toBe('$1.5K');
  });
});
