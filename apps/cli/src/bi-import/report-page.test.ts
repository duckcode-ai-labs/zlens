import { describe, expect, it } from 'vitest';
import type { ReportPageRecord, ReportPageVisual } from './report-drafts.js';
import { planReportPage, reportTileKind } from './report-page.js';

/** The demo page's visuals where the .pbix has them (30 Nov 2026 run 2), with no data. */
const visual = (id: string, visualType: string, position: ReportPageVisual['position'], groupBy: string[], values: string[], extra: Partial<ReportPageVisual> = {}): ReportPageVisual => ({
  id: `page1/${id}`,
  title: id,
  visualType,
  position,
  draft: `net-revenue-by-nation-1997.pbix#Page 1/${id}`,
  groupBy,
  values,
  ...extra,
});

const demoPage: ReportPageRecord = {
  report: 'net-revenue-by-nation-1997.pbix',
  page: 'Page 1',
  width: 1920,
  height: 1080,
  visuals: [
    visual('bar', 'clusteredBarChart', { x: 9.36, y: 0, width: 911.45, height: 1047.23, tabOrder: 0 }, ['NATION'], ['Sum of NET_REVENUE'], { format: { displayUnits: 1_000_000, precision: 1 } }),
    visual('card-items', 'cardVisual', { x: 1368.73, y: 288.73, width: 429.19, height: 290.29, tabOrder: 3000 }, [], ['Line items shipped, 1997']),
    visual('card-revenue', 'cardVisual', { x: 1368.73, y: 0, width: 429.19, height: 288.73, tabOrder: 2000 }, [], ['Total net revenue, 1997']),
    visual('table', 'tableEx', { x: 930.17, y: 0, width: 429.19, height: 1047.23, tabOrder: 1000 }, ['Nation'], ['Net revenue']),
  ],
  texts: [{ id: 'page1/note', page: 'Page 1', markdown: '**How this report counts revenue**', position: { x: 1369, y: 579, width: 429, height: 468, tabOrder: 4000 } }],
};

describe('Build this page: a Power BI page as App tiles', () => {
  it('makes one tile per visual and one for the text box, in report order and where each sat', () => {
    const tiles = planReportPage(demoPage);
    expect(tiles.map((tile) => [tile.id, tile.kind, tile.x, tile.y, tile.w, tile.h])).toEqual([
      // The bar chart on the left, the table beside it, the two cards and the note down the right,
      // each the shape it had in the report (1.25 rows per column), every column ending on the same row (R2).
      ['page1/bar', 'bar', 0, 0, 6, 9],
      ['page1/table', 'table', 6, 0, 3, 9],
      ['page1/card-revenue', 'kpi', 9, 0, 3, 2],
      ['page1/card-items', 'kpi', 9, 2, 3, 2],
      ['page1/note', 'text', 9, 4, 3, 5],
    ]);
    expect(tiles[0]).toMatchObject({ draft: 'net-revenue-by-nation-1997.pbix#Page 1/bar', groupBy: ['NATION'], values: ['Sum of NET_REVENUE'], format: { displayUnits: 1_000_000, precision: 1 } });
    expect(tiles[4]).toMatchObject({ kind: 'text', markdown: '**How this report counts revenue**' });
    expect(tiles[4]!.draft).toBeUndefined();
  });

  it('leaves out a visual that got no draft, and puts visuals with no position after the rest', () => {
    const tiles = planReportPage({
      ...demoPage,
      visuals: [
        { ...demoPage.visuals[0]!, draft: undefined, leftOut: 'It shows the DAX measure Total Sales.' },
        { ...demoPage.visuals[3]!, position: undefined },
        demoPage.visuals[2]!,
      ],
      texts: [],
    });
    expect(tiles.map((tile) => [tile.id, tile.x, tile.y, tile.w, tile.h])).toEqual([
      ['page1/card-revenue', 0, 0, 4, 3],
      ['page1/table', 0, 3, 6, 6],
    ]);
  });

  it('grows a tile too small to read, and never lets two tiles overlap', () => {
    const tiles = planReportPage({
      ...demoPage,
      visuals: [
        visual('tiny-bar', 'barChart', { x: 0, y: 0, width: 50, height: 40 }, ['A'], ['B']),
        visual('wide-table', 'tableEx', { x: 0, y: 30, width: 1200, height: 300 }, ['A'], ['B']),
      ],
      texts: [],
    });
    expect(tiles[0]).toMatchObject({ w: 3, h: 4 });
    for (const [index, tile] of tiles.entries()) {
      for (const other of tiles.slice(index + 1)) {
        const apart = tile.x + tile.w <= other.x || other.x + other.w <= tile.x || tile.y + tile.h <= other.y || other.y + other.h <= tile.y;
        expect(apart).toBe(true);
      }
      expect(tile.x + tile.w).toBeLessThanOrEqual(12);
    }
  });

  it('picks the tile for each kind of visual', () => {
    const kind = (visualType: string, groupBy: string[] = ['Nation'], values: string[] = ['Net revenue']) => reportTileKind({ visualType, groupBy, values });
    expect(kind('clusteredBarChart')).toBe('bar');
    expect(kind('barChart')).toBe('bar');
    expect(kind('clusteredColumnChart')).toBe('column');
    expect(kind('tableEx')).toBe('table');
    expect(kind('pivotTable')).toBe('table');
    expect(kind('cardVisual', [])).toBe('kpi');
    expect(kind('card', [])).toBe('kpi');
    expect(kind('multiRowCard', [], ['Revenue', 'Items'])).toBe('kpi');
    expect(kind('textbox', [], [])).toBe('text');
    expect(kind('lineChart')).toBe('line');
    expect(kind('donutChart')).toBe('donut');
    // A chart by two fields, or a card by a field, reads best as a table.
    expect(kind('clusteredBarChart', ['Nation', 'Region'])).toBe('table');
    expect(kind('cardVisual', ['Nation'])).toBe('table');
    expect(kind('scatterChart')).toBe('table');
  });
});
