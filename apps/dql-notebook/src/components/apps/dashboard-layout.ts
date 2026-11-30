import type { DashboardDocumentResponse } from '../../api/client';
import { getDqlGenUi, normalizeViz } from './dashboard-tile-model';
import { flowGridLayout } from '@zlens/core/apps/grid-layout';
import { autoTileSizeForItem } from './dashboard-tile-sizing';

/**
 * Auto layout for dashboard tiles: a clean reading order (headings, KPIs,
 * charts, tables, text) at each kind's usual size, packed by the one core
 * row-flow packer (R2). Moving and resizing use the core settle engine.
 */
type DashboardLayoutItem = DashboardDocumentResponse['dashboard']['layout']['items'][number];

export function autoLayoutDashboardItems(items: DashboardLayoutItem[], cols: number): DashboardLayoutItem[] {
  const ordered = [...items]
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const rank = autoLayoutRank(a.item) - autoLayoutRank(b.item);
      return rank !== 0 ? rank : a.index - b.index;
    })
    // Ranked order becomes reading order: the packer lays boxes out by (y, x).
    .map(({ item }, index) => {
      const size = autoTileSizeForItem(item, cols);
      return { ...item, x: 0, y: index, w: size.w, h: size.h };
    });
  return flowGridLayout(ordered, cols);
}

// Clean enterprise reading order for Auto layout:
// headings → KPIs → charts → tables/pivots → text.
export function autoLayoutRank(item: DashboardLayoutItem): number {
  const genUi = getDqlGenUi(item);
  if (genUi?.role === 'business_summary') return 0;
  if (genUi?.role === 'kpi') return 1;
  if (genUi?.component === 'RankingPanel' || genUi?.component === 'TrendPanel') return 2;
  if (genUi?.component === 'EvidenceTable' || genUi?.component === 'PivotTable') return 3;
  if (genUi?.component === 'TrustCallout' || genUi?.component === 'ResearchActions') return 4;
  if (genUi?.role === 'narrative') return 5;
  const viz = normalizeViz(String(item.viz.type ?? 'table'));
  if (viz === 'heading') return 0;
  if (viz === 'single_value' || viz === 'kpi' || viz === 'gauge') return 1;
  if (viz === 'line' || viz === 'area' || viz === 'bar' || viz === 'pie' || viz === 'funnel' || viz === 'map') return 2;
  if (viz === 'table' || viz === 'pivot') return 3;
  if (viz === 'text') return 4;
  return 2;
}
