import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { QueryResult } from '../../../store/types';
import { categoryNoteWords, chartBoxHeight, EChartsChart, UNMEASURED_CHART_MAX_HEIGHT } from './EChartsChart';

describe('the chart around the option', () => {
  const ranked = (count: number): QueryResult => ({ columns: ['nation', 'net_revenue'], rows: Array.from({ length: count }, (_, index) => ({ nation: `NATION ${index + 1}`, net_revenue: 10_000 - index })), rowCount: count, executionTime: 1 });

  it('notes a cut chart in words: "Showing 50 of 120"', () => {
    const markup = renderToStaticMarkup(<EChartsChart chartType="bar" result={ranked(120)} themeMode="paper" config={{ chart: 'bar' }} />);
    expect(markup).toContain('data-testid="chart-category-note"');
    expect(markup).toContain('>Showing 50 of 120<');
    expect(categoryNoteWords({ categories: Array.from({ length: 50 }, String), totalCategories: 1200 })).toBe('Showing 50 of 1,200');
    expect(renderToStaticMarkup(<EChartsChart chartType="bar" result={ranked(25)} themeMode="paper" config={{ chart: 'bar' }} />)).not.toContain('chart-category-note');
  });

  it('a chart with no measured box grows to label its bars, up to 640 px; a measured tile keeps its height', () => {
    expect(chartBoxHeight(undefined, 25 * 18 + 32)).toBe(482);
    expect(chartBoxHeight(undefined, 50 * 18 + 32)).toBe(UNMEASURED_CHART_MAX_HEIGHT);
    expect(chartBoxHeight(undefined, 5 * 18 + 32)).toBe(260);
    expect(chartBoxHeight(undefined, undefined)).toBe(260);
    expect(chartBoxHeight(320, 25 * 18 + 32)).toBe(316);
    const notebook = renderToStaticMarkup(<EChartsChart chartType="bar" result={ranked(25)} themeMode="paper" config={{ chart: 'bar' }} />);
    expect(notebook).toContain('height:482px');
    expect(notebook).not.toContain('dql-echart-scroll');
  });
});
