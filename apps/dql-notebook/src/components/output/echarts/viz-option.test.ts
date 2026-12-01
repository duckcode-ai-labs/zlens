import { describe, expect, it } from 'vitest';
import type { QueryResult } from '../../../store/types';
import { DQL_SERIES_DARK, DQL_SERIES_LIGHT } from '../chart-palettes';
import { axisTickLabel, buildVizOption, chronological, chronologicalOrder, DEFAULT_MAX_CATEGORIES, fitBarRows, LEGEND_ROW_PX, LEGEND_TEXT_MAX_PX, MAX_SERIES, MIN_BAR_ROW_PX, sideLegendWidth } from './viz-option';
import { renderOptionToSvg } from './EChartsChart';

const monthly: QueryResult = {
  columns: ['order_month', 'revenue'],
  rows: [
    { order_month: '2026-06-01', revenue: 1.53 },
    { order_month: '2026-07-01', revenue: 1.46 },
    { order_month: '2026-08-01', revenue: 1.39 },
    { order_month: '2026-09-01', revenue: 1.36 },
  ],
  rowCount: 4,
  executionTime: 1,
};

const regions: QueryResult = {
  columns: ['region', 'revenue'],
  rows: [{ region: 'US', revenue: 1.86 }, { region: 'EU', revenue: 1.22 }, { region: 'APAC', revenue: 0.78 }],
  rowCount: 3,
  executionTime: 1,
};

const series = (option: any) => option.series as any[];

describe('buildVizOption (RFC 0008 step 4)', () => {
  it('turns reference lines, bands and dated notes into chart marks', () => {
    const built = buildVizOption({
      chartType: 'line', result: monthly, themeMode: 'paper',
      config: { chart: 'line', style: {
        referenceLines: [{ value: 1.5, label: 'Target' }],
        bands: [{ from: 1.45, to: 1.55, label: 'Target range' }],
        annotations: [{ at: '2026-07', text: 'EU price change' }, { at: '2031-01', text: 'Not on this chart' }],
      } },
    })!;
    const first = series(built.option)[0];
    expect(first.markLine.data).toEqual([
      expect.objectContaining({ yAxis: 1.5, name: 'Target' }),
      expect.objectContaining({ xAxis: 1, name: 'EU price change' }),
    ]);
    expect(first.markArea.data).toEqual([[expect.objectContaining({ yAxis: 1.45, name: 'Target range' }), { yAxis: 1.55 }]]);
  });

  it('draws dates left to right with an emphasised last point, and named categories as horizontal bars', () => {
    const line = buildVizOption({ chartType: 'line', result: monthly, themeMode: 'paper', config: { chart: 'line' } })!;
    expect((line.option.xAxis as any).type).toBe('category');
    expect((line.option.xAxis as any).data).toEqual(['Jun 2026', 'Jul 2026', 'Aug 2026', 'Sep 2026']);
    expect(series(line.option)[0].data.at(-1)).toMatchObject({ value: 1.36, symbol: 'circle', symbolSize: 8 });

    const bars = buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar' } })!;
    expect((bars.option.yAxis as any)).toMatchObject({ type: 'category', inverse: true, data: ['US', 'EU', 'APAC'] });
    expect(series(bars.option)[0].itemStyle.borderRadius).toEqual([0, 4, 4, 0]);
    // A column named "category" is not a date.
    const category = buildVizOption({ chartType: 'bar', result: { ...regions, columns: ['category', 'revenue'], rows: regions.rows.map((row) => ({ category: row.region, revenue: row.revenue })) }, themeMode: 'paper', config: { chart: 'bar' } })!;
    expect((category.option.yAxis as any).type).toBe('category');
  });

  it('draws periods oldest to newest even when the query returns them out of order', () => {
    const shuffled = { ...monthly, rows: [monthly.rows[0], monthly.rows[2], monthly.rows[1], monthly.rows[3]] };
    const line = buildVizOption({ chartType: 'line', result: shuffled, themeMode: 'paper', config: { chart: 'line' } })!;
    expect((line.option.xAxis as any).data).toEqual(['Jun 2026', 'Jul 2026', 'Aug 2026', 'Sep 2026']);
    expect(series(line.option)[0].data.map((point: any) => point?.value ?? point)).toEqual([1.53, 1.46, 1.39, 1.36]);
    // An explicit sort still wins, and named categories keep query order.
    const sorted = buildVizOption({ chartType: 'bar', result: shuffled, themeMode: 'paper', config: { chart: 'bar', style: { sort: 'asc' } } })!;
    expect((sorted.option.xAxis as any).data[0]).toBe('Sep 2026');
    expect(chronological(['US', 'EU'])).toEqual(['US', 'EU']);
    expect(chronological(['2024', '2022', '2023'])).toEqual(['2022', '2023', '2024']);
  });

  // V12: an App's "WINS by season" bars listed 2015, 2014, 2016, 2017, 2018 (query order).
  it('draws seasons in year order whatever order the query returns them', () => {
    const seasons = { columns: ['SEASON', 'WINS'], rows: [2015, 2014, 2016, 2018, 2017].map((season) => ({ SEASON: season, WINS: season - 1950 })), rowCount: 5 } as any;
    const built = buildVizOption({ chartType: 'bar', result: seasons, themeMode: 'paper', config: { chart: 'bar', x: 'SEASON', y: 'WINS' } })!;
    expect(built.categories).toEqual(['2014', '2015', '2016', '2017', '2018']);
  });

  // V13 retest: a certified line of the Warriors' wins drew seasons 2018, 2017, 2014, 2016, 2015 (sorted by wins),
  // a rise that never happened.
  it('draws a line in season order whatever its sort, and a line it cannot put in axis order as bars', () => {
    const wins = { columns: ['SEASON', 'WINS'], rows: [[2018, 57], [2017, 58], [2014, 67], [2016, 67], [2015, 73]].map(([SEASON, WINS]) => ({ SEASON, WINS })), rowCount: 5 } as any;
    for (const sort of ['asc', 'desc', 'none', undefined] as const) {
      const line = buildVizOption({ chartType: 'line', result: wins, themeMode: 'paper', config: { chart: 'line', x: 'SEASON', y: 'WINS', style: { labels: 'last', ...(sort ? { sort } : {}) } } })!;
      expect(line.categories).toEqual(['2014', '2015', '2016', '2017', '2018']);
      expect(series(line.option)[0].type).toBe('line');
      expect(series(line.option)[0].data.map((point: any) => point?.value ?? point)).toEqual([67, 73, 67, 58, 57]);
    }
    // Bars over seasons keep a sort by value the author chose.
    const bars = buildVizOption({ chartType: 'bar', result: wins, themeMode: 'paper', config: { chart: 'bar', x: 'SEASON', y: 'WINS', style: { sort: 'desc' } } })!;
    expect(bars.categories).toEqual(['2015', '2014', '2016', '2017', '2018']);
    // A line over names sorted by value has no axis order: it is drawn as bars, never as a trend.
    const sortedNames = buildVizOption({ chartType: 'line', result: regions, themeMode: 'paper', config: { chart: 'line', style: { sort: 'asc' } } })!;
    expect(series(sortedNames.option)[0].type).toBe('bar');
    expect(sortedNames.categories).toEqual(['APAC', 'EU', 'US']);
    // Unsorted, a line over names stays a line in query order, as before.
    expect(series(buildVizOption({ chartType: 'line', result: regions, themeMode: 'paper', config: { chart: 'line' } })!.option)[0].type).toBe('line');
    expect(chronologicalOrder(['2015-16', 'x'])).toBeUndefined();
    expect(chronologicalOrder(['2016', '2014'])).toEqual(['2014', '2016']);
  });

  it('labels only the last mark when asked, and sorts by value', () => {
    const built = buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar', style: { labels: 'last', sort: 'asc' } } })!;
    expect(built.categories).toEqual(['APAC', 'EU', 'US']);
    const data = series(built.option)[0].data;
    expect(data[0]).toBe(0.78);
    expect(data[2]).toMatchObject({ value: 1.86, label: { show: true } });
  });

  // V12: the tester's App drew "Regular Season" as a bare bar; its value was nowhere on the page.
  it('writes each value on its bar in an App chart with few bars, unless its style chose labels', () => {
    const app = buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar', valueLabels: 'auto' } })!;
    expect(series(app.option)[0].data).toEqual([1.86, 1.22, 0.78].map((value) => ({ value, label: { show: true } })));
    // Not in other charts, not when the style says none, and not over many bars.
    expect(series(buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar' } })!.option)[0].data).toEqual([1.86, 1.22, 0.78]);
    expect(series(buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar', valueLabels: 'auto', style: { labels: 'none' } } })!.option)[0].data).toEqual([1.86, 1.22, 0.78]);
    const many: QueryResult = { columns: ['day', 'n'], rows: Array.from({ length: 30 }, (_, index) => ({ day: `d${index}`, n: index })), rowCount: 30, executionTime: 1 };
    expect(series(buildVizOption({ chartType: 'bar', result: many, themeMode: 'paper', config: { chart: 'bar', valueLabels: 'auto', maxItems: 50 } })!.option)[0].data[3]).toBe(3);
    // A stack writes a lower segment's value inside it.
    const stacked: QueryResult = { columns: ['season', 'regular', 'playoffs'], rows: [{ season: '2015', regular: 73, playoffs: 15 }], rowCount: 1, executionTime: 1 };
    const [lower, upper] = series(buildVizOption({ chartType: 'stacked-bar', result: stacked, themeMode: 'paper', config: { chart: 'stacked-bar', valueLabels: 'auto' } })!.option);
    // Seasons are periods, so the bars stand on a time axis running left to right and the top segment's value sits above it (#337).
    expect([lower.label.position, upper.label.position]).toEqual(['inside', 'top']);
    expect(lower.data[0]).toMatchObject({ value: 73, label: { show: true } });
  });

  it('stacks series with rounding only on the top segment', () => {
    const result: QueryResult = {
      columns: ['quarter', 'web', 'app'],
      rows: [{ quarter: 'Q1', web: 1.8, app: 1.28 }, { quarter: 'Q2', web: 1.9, app: 1.42 }],
      rowCount: 2, executionTime: 1,
    };
    const built = buildVizOption({ chartType: 'stacked-bar', result, themeMode: 'paper', config: { chart: 'stacked-bar' } })!;
    const [web, app] = series(built.option);
    expect(web).toMatchObject({ stack: 'total', name: 'Web', itemStyle: { borderRadius: 0 } });
    expect(app.itemStyle.borderRadius).not.toBe(0);
    expect((built.option.legend as any).show).toBe(true);
  });

  it('never cycles colours: at most eight series, and a pie folds the rest into Other', () => {
    const wide: QueryResult = {
      columns: ['month', ...Array.from({ length: 10 }, (_, index) => `m${index}`)],
      rows: [Object.fromEntries([['month', '2026-01-01'], ...Array.from({ length: 10 }, (_, index) => [`m${index}`, index + 1])])],
      rowCount: 1, executionTime: 1,
    };
    const lines = buildVizOption({ chartType: 'line', result: wide, themeMode: 'paper', config: { chart: 'line' } })!;
    expect(series(lines.option)).toHaveLength(MAX_SERIES);
    expect(lines.droppedSeries).toBe(2);

    const slices: QueryResult = {
      columns: ['country', 'revenue'],
      rows: Array.from({ length: 11 }, (_, index) => ({ country: `C${index}`, revenue: 100 - index })),
      rowCount: 11, executionTime: 1,
    };
    const pie = buildVizOption({ chartType: 'donut', result: slices, themeMode: 'paper', config: { chart: 'donut' } })!;
    const data = series(pie.option)[0].data;
    expect(data).toHaveLength(8);
    expect(data.at(-1)).toEqual({ name: 'Other', value: 93 + 92 + 91 + 90 });
  });

  it('uses the dark series and ramp on dark themes', () => {
    expect(buildVizOption({ chartType: 'bar', result: regions, themeMode: 'obsidian', config: { chart: 'bar' } })!.option.color).toEqual([...DQL_SERIES_DARK]);
    expect(buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar' } })!.option.color).toEqual([...DQL_SERIES_LIGHT]);
  });

  it('formats values compactly when asked', () => {
    const big: QueryResult = { ...regions, rows: [{ region: 'US', revenue: 1_860_000 }] };
    const built = buildVizOption({ chartType: 'bar', result: big, themeMode: 'paper', config: { chart: 'bar', style: { format: 'compact' } } })!;
    expect((built.option.xAxis as any).axisLabel.formatter(1_860_000)).toBe('1.9M');
  });

  it('writes every bar in the unit the tile chose, like the report: 1,362.1M, not 1.4B', () => {
    const nations: QueryResult = { columns: ['nation', 'net_revenue'], rows: [{ nation: 'FRANCE', net_revenue: 1362123458.19 }, { nation: 'UNITED KINGDOM', net_revenue: 1278334153.78 }], rowCount: 2, executionTime: 1 };
    const label = (style: Record<string, unknown>) => series(buildVizOption({ chartType: 'bar', result: nations, themeMode: 'paper', config: { chart: 'bar', style } as never })!.option)[0].label.formatter({ value: 1362123458.19 });
    expect(label({ units: 'millions' })).toBe('1,362.1M');
    expect(label({ units: 'millions', decimals: 0 })).toBe('1,362M');
    expect(label({ units: 'none', decimals: 2 })).toBe('1,362,123,458.19');
    expect(label({ format: 'compact', decimals: 2 })).toBe('1.36B');
    expect(label({ decimals: 2 })).toBe('1.36B');
    expect(label({ format: 'currency', units: 'millions' })).toBe('$1,362.1M');
    expect(label({ units: 'auto' })).toBe(label({}));
  });

  it('draws 25 bars inside a 320 px tile with a smaller label, and scrolls only when a row would be too small', () => {
    const nations: QueryResult = { columns: ['nation', 'net_revenue'], rows: Array.from({ length: 25 }, (_, index) => ({ nation: `NATION ${index}`, net_revenue: 1000 - index })), rowCount: 25, executionTime: 1 };
    const built = buildVizOption({ chartType: 'bar', result: nations, themeMode: 'paper', config: { chart: 'bar', orientation: 'horizontal', maxItems: 25 } as never })!;
    expect(built.minHeight).toBe(25 * 18 + 32);
    const fitted = fitBarRows(built, 320)!;
    expect(fitted.minHeight).toBeUndefined();
    expect((fitted.option.yAxis as any).axisLabel.fontSize).toBe(9);
    expect(fitted.categories).toHaveLength(25);
    expect(fitBarRows(built, 25 * 18 + 40)).toBeUndefined();
    expect(fitBarRows(built, 25 * (MIN_BAR_ROW_PX - 1) + 32)).toBeUndefined();
  });

  it('names the axes and places the legend as a notebook chart\'s settings say', () => {
    const two: QueryResult = { columns: ['region', 'revenue', 'cost'], rows: [{ region: 'US', revenue: 2, cost: 1 }, { region: 'EU', revenue: 3, cost: 2 }], rowCount: 2, executionTime: 1 };
    const option = buildVizOption({ chartType: 'bar', result: two, themeMode: 'paper', config: { chart: 'bar', orientation: 'vertical', metrics: ['revenue', 'cost'], xLabel: 'Region', yLabel: 'Dollars', legendPosition: 'left' } as never })!.option as any;
    expect(option.xAxis.name).toBe('Region');
    expect(option.yAxis.name).toBe('Dollars');
    expect(option.legend).toMatchObject({ show: true, orient: 'vertical', left: 0 });
    const tileWins = buildVizOption({ chartType: 'bar', result: two, themeMode: 'paper', config: { chart: 'bar', orientation: 'vertical', metrics: ['revenue', 'cost'], legendPosition: 'left', style: { legend: 'bottom' } } as never })!.option as any;
    expect(tileWins.legend).toMatchObject({ bottom: 0 });
  });

  it('keeps value-axis ticks apart and drops a round tick\'s ".0" (bar axis read "$500.0$1.0K$1.5K")', () => {
    const built = buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar' } })!;
    const valueAxis = built.option.xAxis as { axisLabel: { hideOverlap?: boolean } };
    expect(valueAxis.axisLabel.hideOverlap).toBe(true);
    expect(axisTickLabel('$500.0')).toBe('$500');
    expect(axisTickLabel('$1.0K')).toBe('$1K');
    expect(axisTickLabel('$1.5K')).toBe('$1.5K');
    expect(axisTickLabel('12.0%')).toBe('12%');
    expect(axisTickLabel('2,000')).toBe('2,000');
  });

  it('reads heatmaps in long and wide form and leaves types it does not draw to the caller', () => {
    const long = buildVizOption({
      chartType: 'heatmap', themeMode: 'paper', config: { chart: 'heatmap' },
      result: { columns: ['region', 'channel', 'revenue'], rows: [{ region: 'US', channel: 'Web', revenue: 800 }, { region: 'US', channel: 'App', revenue: 600 }], rowCount: 2, executionTime: 1 },
    })!;
    expect((long.option.xAxis as any).data).toEqual(['Web', 'App']);
    expect(series(long.option)[0].data).toEqual([[0, 0, 800], [1, 0, 600]]);
    expect(buildVizOption({ chartType: 'kpi', result: regions, themeMode: 'paper' })).toBeUndefined();
    expect(buildVizOption({ chartType: 'scatter', result: regions, themeMode: 'paper' })).toBeUndefined();
  });

  it('escapes result text in rendered SVG', () => {
    const hostile: QueryResult = { ...regions, rows: [{ region: '<script>alert(1)</script>', revenue: 1 }] };
    const svg = renderOptionToSvg(buildVizOption({ chartType: 'bar', result: hostile, themeMode: 'paper', config: { chart: 'bar' } })!, 400, 200);
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script');
  });
});

describe('series with different units', () => {
  it('formats each measure in the tooltip with its own unit', () => {
    const result = {
      columns: ['order_date_month', 'revenue_per_order', 'share'],
      rows: [{ order_date_month: '2026-01-01', revenue_per_order: 60, share: 0.41 }],
      columnsMeta: [
        { name: 'order_date_month', kind: 'date' },
        { name: 'revenue_per_order', kind: 'currency', unit: 'USD', label: 'Revenue per order' },
        { name: 'share', kind: 'percent', unit: 'fraction', label: 'Percent of total' },
      ],
    } as unknown as QueryResult;
    const option = buildVizOption({ chartType: 'grouped-bar', result, themeMode: 'paper', config: { chart: 'grouped-bar', x: 'order_date_month', metrics: ['share', 'revenue_per_order'] } })!.option as { series: Array<{ name: string; data: unknown[]; tooltip?: { valueFormatter: (value: unknown) => string } }> };
    expect(option.series.map((series) => [series.name, series.tooltip?.valueFormatter(series.data[0])])).toEqual([['Percent of total', '41%'], ['Revenue per order', '$60.0']]);
  });
});

describe('an axis shared by different units', () => {
  it('names no unit on the axis', () => {
    const result = {
      columns: ['m', 'price', 'share'],
      rows: [{ m: '2026-01-01', price: 60, share: 0.41 }],
      columnsMeta: [{ name: 'm', kind: 'date' }, { name: 'price', kind: 'currency', unit: 'USD' }, { name: 'share', kind: 'percent', unit: 'fraction' }],
    } as unknown as QueryResult;
    const option = buildVizOption({ chartType: 'grouped-bar', result, themeMode: 'paper', config: { chart: 'grouped-bar', x: 'm', metrics: ['share', 'price'] } })!.option as { yAxis: { axisLabel: { formatter: (value: number) => string } } };
    expect(option.yAxis.axisLabel.formatter(60)).toBe('60');
  });
});

describe('the chosen "Y / value" field', () => {
  const revenueAndOrders: QueryResult = {
    columns: ['month', 'gross_revenue', 'order_count'],
    rows: [
      { month: '2025-01-01', gross_revenue: 1200, order_count: 30 },
      { month: '2025-02-01', gross_revenue: 1500, order_count: 41 },
      { month: '2025-03-01', gross_revenue: 900, order_count: 22 },
    ],
    rowCount: 3,
    executionTime: 1,
  };

  it.each(['line', 'area', 'bar'] as const)('is the only series of a %s chart', (chartType) => {
    const built = buildVizOption({ chartType, result: revenueAndOrders, themeMode: 'paper', config: { chart: chartType, x: 'month', y: 'gross_revenue' } })!;
    expect(series(built.option).map((entry) => entry.name)).toEqual(['Gross Revenue']);
    expect(series(built.option)[0].data.map((point: any) => (typeof point === 'object' && point ? point.value : point))).toEqual([1200, 1500, 900]);
  });

  it('leaves every number column on a line chart when no value field is chosen', () => {
    const built = buildVizOption({ chartType: 'line', result: revenueAndOrders, themeMode: 'paper', config: { chart: 'line', x: 'month' } })!;
    expect(series(built.option)).toHaveLength(2);
  });

  it('keeps the measures on the shelves, and every measure of a stacked bar', () => {
    const shelves = buildVizOption({ chartType: 'line', result: revenueAndOrders, themeMode: 'paper', config: { chart: 'line', x: 'month', y: 'gross_revenue', metrics: ['gross_revenue', 'order_count'], orientation: 'vertical' } })!;
    expect(series(shelves.option)).toHaveLength(2);
    const stacked = buildVizOption({ chartType: 'stacked-bar', result: revenueAndOrders, themeMode: 'paper', config: { chart: 'stacked-bar', x: 'month', y: 'gross_revenue' } })!;
    expect(series(stacked.option)).toHaveLength(2);
  });
});

describe('a chart whose value field is not in its result (V11)', () => {
  it('builds no option instead of throwing', () => {
    const names: QueryResult = { columns: ['customer_name'], rows: [{ customer_name: 'Bob' }, { customer_name: 'Alice' }], rowCount: 2, executionTime: 1 };
    for (const chartType of ['bar', 'line', 'area', 'stacked-bar', 'grouped-bar'] as const) {
      expect(() => buildVizOption({ chartType, result: names, themeMode: 'light', config: { chart: chartType, x: 'customer_name', y: 'lifetime_spend' } }), chartType).not.toThrow();
      expect(buildVizOption({ chartType, result: names, themeMode: 'light', config: { chart: chartType, x: 'customer_name', y: 'lifetime_spend' } }), chartType).toBeUndefined();
    }
  });
});

describe('how many categories a chart draws (new-user test V18 p8: a notebook chart drew 20 of 25 nations)', () => {
  const ranked = (count: number, rowCount = count): QueryResult => ({
    columns: ['nation', 'net_revenue'],
    rows: Array.from({ length: count }, (_, index) => ({ nation: `NATION ${index + 1}`, net_revenue: 10_000 - index })),
    rowCount,
    executionTime: 1,
  });

  it('draws up to 50 categories by default, as an App does, with nothing to say', () => {
    expect(DEFAULT_MAX_CATEGORIES).toBe(50);
    const built = buildVizOption({ chartType: 'bar', result: ranked(25), themeMode: 'paper', config: { chart: 'bar' } })!;
    expect(built.categories).toHaveLength(25);
    expect(built.totalCategories).toBeUndefined();
    expect(buildVizOption({ chartType: 'bar', result: ranked(50), themeMode: 'paper', config: { chart: 'bar' } })!.totalCategories).toBeUndefined();
  });

  it('says the real numbers when it cuts: 50 of 120, or the warehouse total behind the first rows', () => {
    const cut = buildVizOption({ chartType: 'bar', result: ranked(120), themeMode: 'paper', config: { chart: 'bar' } })!;
    expect(cut.categories).toHaveLength(50);
    expect(cut.totalCategories).toBe(120);
    const chosen = buildVizOption({ chartType: 'bar', result: ranked(120), themeMode: 'paper', config: { chart: 'bar', maxItems: 10 } })!;
    expect([chosen.categories.length, chosen.totalCategories]).toEqual([10, 120]);
    const firstRows = buildVizOption({ chartType: 'bar', result: ranked(200, 935), themeMode: 'paper', config: { chart: 'bar' } })!;
    expect([firstRows.categories.length, firstRows.totalCategories]).toEqual([50, 935]);
    const funnel = buildVizOption({ chartType: 'funnel', result: ranked(60), themeMode: 'paper', config: { chart: 'funnel' } })!;
    expect([funnel.categories.length, funnel.totalCategories]).toEqual([50, 60]);
  });

  it('an App bar the cap already cut to its top 25 draws all 25 and adds no note of its own', () => {
    // As DashboardRenderer passes it: the top 25 rows of 935, with maxItems from withBarCategoryLimit.
    const capped = { ...ranked(25), rowCount: 935 };
    const built = buildVizOption({ chartType: 'bar', result: capped, themeMode: 'paper', config: { chart: 'bar', maxItems: 25 } })!;
    expect(built.categories).toHaveLength(25);
    expect(built.totalCategories).toBeUndefined();
  });

  it('a line keeps every point', () => {
    const days: QueryResult = { columns: ['order_date', 'revenue'], rows: Array.from({ length: 90 }, (_, index) => ({ order_date: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), revenue: index })), rowCount: 90, executionTime: 1 };
    const built = buildVizOption({ chartType: 'line', result: days, themeMode: 'paper', config: { chart: 'line' } })!;
    expect([built.categories.length, built.totalCategories]).toEqual([90, undefined]);
  });

  it('the X-axis title names the X field\'s axis, whichever way the bars run', () => {
    const titles = { xLabel: 'Country', yLabel: 'Net revenue' };
    const across = buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar', ...titles } })!.option as any;
    expect([across.yAxis.type, across.yAxis.name, across.xAxis.type, across.xAxis.name]).toEqual(['category', 'Country', 'value', 'Net revenue']);
    expect(across.grid).toMatchObject({ left: 28, bottom: 28 });
    const upright = buildVizOption({ chartType: 'bar', result: regions, themeMode: 'paper', config: { chart: 'bar', orientation: 'vertical', ...titles } })!.option as any;
    expect([upright.xAxis.type, upright.xAxis.name, upright.yAxis.type, upright.yAxis.name]).toEqual(['category', 'Country', 'value', 'Net revenue']);
    const line = buildVizOption({ chartType: 'line', result: monthly, themeMode: 'paper', config: { chart: 'line', xLabel: 'Month' } })!.option as any;
    expect([line.xAxis.name, line.yAxis.name]).toEqual(['Month', undefined]);
    expect(line.grid).toMatchObject({ left: 8, bottom: 28 });
  });
});

// New-user test V18 p10: on a Grouped Bar of two measures by nation, Legend = Left drew "NET REVENUE M" and
// "LINE ITEMS K" over BRAZIL and the first bars.
describe('a legend beside the chart gets its own room', () => {
  const NATIONS = ['ALGERIA', 'ARGENTINA', 'BRAZIL', 'CANADA', 'CHINA'];
  const twoMeasures: QueryResult = {
    columns: ['NATION', 'NET_REVENUE_M', 'LINE_ITEMS_K'],
    rows: NATIONS.map((NATION, index) => ({ NATION, NET_REVENUE_M: 1333.63 - index * 5, LINE_ITEMS_K: 36 + (index % 2) })),
    rowCount: NATIONS.length,
    executionTime: 1,
  };
  const twoLines: QueryResult = {
    columns: ['order_month', 'revenue', 'cost'],
    rows: monthly.rows.map((row) => ({ order_month: row.order_month, revenue: row.revenue, cost: Number(row.revenue) / 2 })),
    rowCount: 4,
    executionTime: 1,
  };
  const legendWidth = sideLegendWidth(['NET REVENUE M', 'LINE ITEMS K']);
  const built = (chartType: 'grouped-bar' | 'bar' | 'line', result: QueryResult, extra: Record<string, unknown>) =>
    buildVizOption({ chartType, result, themeMode: 'paper', config: { chart: chartType, ...extra } as never, animate: false })!;
  const grid = (output: ReturnType<typeof built>) => (output.option as any).grid as { left: number; right: number; top: number; bottom: number };
  /** The right edge of the legend's box as drawn, from its background rect: `M-5 -5l<width> 0` at translate(<x> …). */
  const drawnLegendRight = (output: ReturnType<typeof built>) => {
    const svg = renderOptionToSvg(output, 600, 264);
    const box = /<path d="M-5 -5l([\d.]+) 0[^"]*"[^>]*transform="translate\(([\d.]+) /.exec(svg);
    expect(box, 'legend box').not.toBeNull();
    return Number(box![2]) - 5 + Number(box![1]);
  };

  it('moves the plot and its labels right of a left legend: horizontal bars, vertical bars and lines', () => {
    const cases = [
      built('grouped-bar', twoMeasures, { x: 'NATION', legendPosition: 'left' }),
      built('bar', twoMeasures, { x: 'NATION', y: 'NET_REVENUE_M', metrics: ['NET_REVENUE_M', 'LINE_ITEMS_K'], orientation: 'vertical', legendPosition: 'left' }),
      built('line', twoLines, { x: 'order_month', legendPosition: 'left' }),
    ];
    for (const output of cases) {
      expect((output.option as any).legend).toMatchObject({ show: true, orient: 'vertical', left: 0 });
      // The grid's left edge is where the axis labels start (containLabel): after the legend and a gap.
      expect(grid(output).left).toBeGreaterThanOrEqual(sideLegendWidth((output.option as any).series.map((entry: { name: string }) => entry.name)) + 8);
      expect(drawnLegendRight(output)).toBeLessThan(grid(output).left);
    }
    expect(grid(cases[0]!).left).toBe(8 + legendWidth + 8);
    // The names have the width the room was made for, so the legend is never wider than its room.
    expect((cases[0]!.option as any).legend.textStyle).toMatchObject({ width: legendWidth - 25, overflow: 'truncate' });
  });

  it('keeps room for a left axis title too, and for a right legend on the right', () => {
    const titled = built('grouped-bar', twoMeasures, { x: 'NATION', legendPosition: 'left', xLabel: 'Nation' });
    expect(grid(titled).left).toBe(28 + legendWidth + 8);
    const right = built('grouped-bar', twoMeasures, { x: 'NATION', legendPosition: 'right' });
    expect(grid(right)).toMatchObject({ left: 8, right: 24 + legendWidth + 8 });
    expect((right.option as any).legend).toMatchObject({ orient: 'vertical', right: 0 });
    const svg = renderOptionToSvg(right, 600, 264);
    const legendLeft = Number(/<path d="M-5 -5l[\d.]+ 0[^"]*"[^>]*transform="translate\(([\d.]+) /.exec(svg)![1]) - 5;
    expect(legendLeft).toBeGreaterThan(600 - grid(right).right);
  });

  it('leaves a row under the chart for a bottom legend, and keeps the top legend and a one-series chart as they were', () => {
    expect(grid(built('grouped-bar', twoMeasures, { x: 'NATION', legendPosition: 'bottom' }))).toMatchObject({ left: 8, right: 24, top: 16, bottom: 8 + LEGEND_ROW_PX });
    expect(grid(built('grouped-bar', twoMeasures, { x: 'NATION', legendPosition: 'top' }))).toMatchObject({ left: 8, right: 24, top: 36, bottom: 8 });
    expect(grid(built('grouped-bar', twoMeasures, { x: 'NATION' }))).toMatchObject({ left: 8, right: 24, top: 36, bottom: 8 });
    const one = built('bar', twoMeasures, { x: 'NATION', y: 'NET_REVENUE_M', legendPosition: 'left' });
    expect((one.option as any).legend.show).toBe(false);
    expect(grid(one)).toMatchObject({ left: 8, right: 24, top: 16, bottom: 8 });
  });

  it('gives an App tile\'s legend the same room, and cuts a very long name instead of growing without end', () => {
    const app = built('grouped-bar', twoMeasures, { x: 'NATION', style: { legend: 'left' }, valueLabels: 'auto' });
    expect(grid(app).left).toBe(8 + legendWidth + 8);
    const long: QueryResult = { ...twoMeasures, columns: ['NATION', 'NET_REVENUE_IN_MILLIONS_OF_LOCAL_CURRENCY_BEFORE_DISCOUNTS', 'LINE_ITEMS_K'], rows: twoMeasures.rows.map((row) => ({ NATION: row.NATION, NET_REVENUE_IN_MILLIONS_OF_LOCAL_CURRENCY_BEFORE_DISCOUNTS: row.NET_REVENUE_M, LINE_ITEMS_K: row.LINE_ITEMS_K })) };
    const capped = built('grouped-bar', long, { x: 'NATION', legendPosition: 'left' });
    expect((capped.option as any).legend.textStyle.width).toBe(LEGEND_TEXT_MAX_PX);
    expect((capped.option as any).legend.tooltip).toEqual({ show: true });
    expect(grid(capped).left).toBe(8 + LEGEND_TEXT_MAX_PX + 25 + 8);
  });
});

// New-user test V18 p10: a plain Bar's Y shelf took one measure; a second replaced the first.
describe('a Bar of the measures on a notebook chart\'s Y shelf', () => {
  const twoMeasures: QueryResult = {
    columns: ['NATION', 'NET_REVENUE_M', 'LINE_ITEMS_K'],
    rows: [{ NATION: 'ALGERIA', NET_REVENUE_M: 1333.63, LINE_ITEMS_K: 37 }, { NATION: 'BRAZIL', NET_REVENUE_M: 1344.88, LINE_ITEMS_K: 37 }],
    rowCount: 2,
    executionTime: 1,
  };

  it('draws every measure on the shelf as its own bar, side by side, with a legend', () => {
    const output = buildVizOption({ chartType: 'bar', result: twoMeasures, themeMode: 'paper', config: { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M', metrics: ['NET_REVENUE_M', 'LINE_ITEMS_K'] } })!;
    expect(series(output.option).map((entry) => [entry.name, entry.type, entry.stack])).toEqual([['NET REVENUE M', 'bar', undefined], ['LINE ITEMS K', 'bar', undefined]]);
    expect(series(output.option)[1].data).toEqual([37, 37]);
    expect((output.option as any).legend.show).toBe(true);
  });

  it('draws one measure exactly as before', () => {
    const before = buildVizOption({ chartType: 'bar', result: twoMeasures, themeMode: 'paper', config: { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M' }, animate: false })!;
    const shelf = buildVizOption({ chartType: 'bar', result: twoMeasures, themeMode: 'paper', config: { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M', metrics: ['NET_REVENUE_M'] }, animate: false })!;
    // The same drawing, apart from the renderer's per-instance class names.
    const drawn = (output: typeof before) => renderOptionToSvg(output, 600, 264).replace(/zr\d+-cls-\d+/g, 'zr-cls');
    expect(drawn(shelf)).toBe(drawn(before));
    expect(series(before.option).map((entry) => entry.name)).toEqual(['NET REVENUE M']);
    // Measures listed by some other contract, not led by the chosen value, leave the one value alone.
    const other = buildVizOption({ chartType: 'bar', result: twoMeasures, themeMode: 'paper', config: { chart: 'bar', x: 'NATION', y: 'NET_REVENUE_M', metrics: ['LINE_ITEMS_K', 'NET_REVENUE_M'] } })!;
    expect(series(other.option).map((entry) => entry.name)).toEqual(['NET REVENUE M']);
  });
});
