import { describe, expect, it } from 'vitest';
import { KPI_TILE_ROWS, type DashboardGridItem } from '@zlens/core';
import { placePlannedItems } from './app-page-layout.js';

/**
 * New-user test V18 p9, item 11: the App Describe with AI built over the three certified Power BI queries had tall
 * KPI cards, the second stretched to the table's height. The page built from the report itself has compact cards.
 */
const planned = (i: string, type: string, title: string): DashboardGridItem => ({
  i, x: 0, y: 0, w: type === 'kpi' ? 3 : 6, h: type === 'kpi' ? KPI_TILE_ROWS : 4, title, viz: { type },
  block: { ref: `blocks/revenue/${i}.dql` },
} as unknown as DashboardGridItem);

describe('Describe with AI lays out a page like the report (V18 p9)', () => {
  it('gives each one-number card a KPI\'s height beside the table, never the table\'s', () => {
    const items = placePlannedItems([
      planned('total', 'kpi', 'Total net revenue, 1997'),
      planned('lines', 'kpi', 'Line items shipped, 1997'),
      planned('nations', 'table', 'Net revenue by nation, 1997'),
    ], []);
    const at = (id: string) => items.find((item) => item.i === id)!;
    expect(at('nations')).toMatchObject({ x: 0, y: 0, w: 9 });
    expect(at('total')).toMatchObject({ x: 9, y: 0, w: 3, h: KPI_TILE_ROWS });
    expect(at('lines')).toMatchObject({ x: 9, y: KPI_TILE_ROWS, w: 3, h: KPI_TILE_ROWS });
    expect(at('nations').h).toBeGreaterThan(KPI_TILE_ROWS * 2);
  });

  it('keeps a lone card beside a chart compact', () => {
    const items = placePlannedItems([planned('total', 'kpi', 'Total'), planned('bar', 'bar', 'By nation')], [{ y: 0, h: 2 }]);
    expect(items.find((item) => item.i === 'total')).toMatchObject({ x: 9, h: KPI_TILE_ROWS });
  });
});
