import type { ReportPageRecord, ReportPageVisual } from './report-drafts.js';
import type { BiVisualFormat, BiVisualPosition } from './types.js';

/**
 * Build this page (Migration v1, M1, approved 30 Nov 2026): an imported Power
 * BI page as App tiles, one per visual, in the report's order and at about
 * its size. Each data visual's tile shows the query drafted from it; a text
 * box becomes a text tile. Full layout fidelity (M2) is later: here a page
 * keeps its order, its columns and the rough size of each visual.
 */

export type ReportTileKind = 'bar' | 'column' | 'line' | 'area' | 'pie' | 'donut' | 'table' | 'kpi' | 'text';

export interface ReportTilePlan {
  /** The visual's id in the report (`page1/bar`). */
  id: string;
  title: string;
  kind: ReportTileKind;
  /** The Power BI visual type it came from: `clusteredBarChart`. */
  visualType: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Data tiles: the source path of the draft the visual became, the key to its import candidate. */
  draft?: string;
  /** Data tiles: the draft's columns the tile reads, as the draft names them. */
  groupBy?: string[];
  values?: string[];
  format?: BiVisualFormat;
  /** Text tiles. */
  markdown?: string;
}

/** The App grid's columns. */
export const PAGE_COLUMNS = 12;
/**
 * Rows for a page as tall as it is wide. App rows are shorter than its
 * columns are wide, so a page keeps about its shape at 1.4 rows per column.
 */
const ROWS_PER_COLUMN = 1.4;

const MIN_SIZE: Record<ReportTileKind, { w: number; h: number }> = {
  bar: { w: 3, h: 4 },
  column: { w: 3, h: 4 },
  line: { w: 3, h: 4 },
  area: { w: 3, h: 4 },
  pie: { w: 3, h: 4 },
  donut: { w: 3, h: 4 },
  table: { w: 3, h: 4 },
  kpi: { w: 2, h: 2 },
  text: { w: 2, h: 2 },
};

/** Where a visual goes when the report has no position for it: its kind's usual size. */
const DEFAULT_SIZE: Record<ReportTileKind, { w: number; h: number }> = {
  bar: { w: 6, h: 6 },
  column: { w: 6, h: 6 },
  line: { w: 6, h: 6 },
  area: { w: 6, h: 6 },
  pie: { w: 4, h: 6 },
  donut: { w: 4, h: 6 },
  table: { w: 6, h: 6 },
  kpi: { w: 3, h: 2 },
  text: { w: 4, h: 3 },
};

const BAR = /^(clustered|stacked|hundredPercentStacked)?barChart$/i;
const COLUMN = /^(clustered|stacked|hundredPercentStacked)?columnChart$/i;

/**
 * The tile a Power BI visual becomes: a bar or column chart a bar tile, a
 * table or matrix a table, a card a number (KPI), a text box text. A card
 * that groups (one value per row) is a table; any other visual is a table,
 * which shows every column its draft has.
 */
export function reportTileKind(visual: Pick<ReportPageVisual, 'visualType' | 'groupBy' | 'values'>): ReportTileKind {
  const type = visual.visualType;
  if (type === 'textbox') return 'text';
  if (/^(card|cardVisual|multiRowCard|kpi)$/i.test(type)) return visual.groupBy.length === 0 && visual.values.length >= 1 ? 'kpi' : 'table';
  if (visual.groupBy.length !== 1 || visual.values.length < 1) return 'table';
  if (BAR.test(type)) return 'bar';
  if (COLUMN.test(type)) return 'column';
  if (/^lineChart$/i.test(type)) return 'line';
  if (/^(areaChart|stackedAreaChart)$/i.test(type)) return 'area';
  if (/^pieChart$/i.test(type)) return 'pie';
  if (/^donutChart$/i.test(type)) return 'donut';
  return 'table';
}

interface Placed {
  plan: Omit<ReportTilePlan, 'x' | 'y' | 'w' | 'h'>;
  position?: BiVisualPosition;
}

/**
 * The page's tiles on the App grid. Each visual keeps its place: columns from
 * where it sits across the page, rows from how far down it sits, both scaled
 * to the part of the page the visuals use. A tile too small to read grows to
 * its kind's smallest size, and a tile that would then overlap another moves
 * down. Visuals without a position follow, in report order.
 * The columns span the visuals' extent, or three quarters of the page when
 * they use less, so one card does not fill the page.
 */
export function planReportPage(page: ReportPageRecord): ReportTilePlan[] {
  const placed: Placed[] = [
    ...page.visuals.filter((visual) => visual.draft).map((visual): Placed => ({
      plan: {
        id: visual.id,
        title: visual.title,
        kind: reportTileKind(visual),
        visualType: visual.visualType,
        draft: visual.draft!,
        groupBy: visual.groupBy,
        values: visual.values,
        ...(visual.format ? { format: visual.format } : {}),
      },
      ...(visual.position ? { position: visual.position } : {}),
    })),
    ...page.texts.map((text): Placed => ({
      plan: { id: text.id, title: 'Text', kind: 'text', visualType: 'textbox', markdown: text.markdown },
      ...(text.position ? { position: text.position } : {}),
    })),
  ];
  const withPosition = placed.filter((item) => item.position);
  const without = placed.filter((item) => !item.position);
  // The part of the page the visuals use: a page's margins are not columns.
  const left = Math.min(...withPosition.map((item) => item.position!.x), Infinity);
  const right = Math.max(...withPosition.map((item) => item.position!.x + item.position!.width), -Infinity);
  const top = Math.min(...withPosition.map((item) => item.position!.y), Infinity);
  // A page with one or two small visuals keeps them small: at least three quarters of the page is the grid.
  const span = Math.max(right - left, (page.width ?? 0) * 0.75);
  const columnWidth = span > 0 ? span / PAGE_COLUMNS : 1;
  const rowHeight = columnWidth / ROWS_PER_COLUMN;
  // Report order: top to bottom, then left to right; the tab order breaks a tie.
  const ordered = [...withPosition].sort((a, b) => a.position!.y - b.position!.y || a.position!.x - b.position!.x || (a.position!.tabOrder ?? 0) - (b.position!.tabOrder ?? 0));
  const tiles: ReportTilePlan[] = [];
  for (const item of ordered) {
    const position = item.position!;
    const start = Math.min(PAGE_COLUMNS - 1, Math.max(0, Math.round((position.x - left) / columnWidth)));
    const end = Math.min(PAGE_COLUMNS, Math.max(start + 1, Math.round((position.x + position.width - left) / columnWidth)));
    const min = MIN_SIZE[item.plan.kind];
    const w = Math.min(PAGE_COLUMNS, Math.max(end - start, min.w));
    const x = Math.max(0, Math.min(start, PAGE_COLUMNS - w));
    const y = Math.max(0, Math.round((position.y - top) / rowHeight));
    const h = Math.max(Math.round(position.height / rowHeight), min.h);
    tiles.push(settle({ ...item.plan, x, y, w, h }, tiles));
  }
  for (const item of without) {
    const size = DEFAULT_SIZE[item.plan.kind];
    tiles.push(settle({ ...item.plan, x: 0, y: bottom(tiles), w: size.w, h: size.h }, tiles));
  }
  return tiles;
}

const bottom = (tiles: ReportTilePlan[]) => tiles.reduce((most, tile) => Math.max(most, tile.y + tile.h), 0);

const overlaps = (a: ReportTilePlan, b: ReportTilePlan) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The tile moved down until it overlaps none already placed. */
function settle(tile: ReportTilePlan, placed: ReportTilePlan[]): ReportTilePlan {
  let next = tile;
  for (let guard = 0; guard < 1000; guard += 1) {
    const hit = placed.find((other) => overlaps(next, other));
    if (!hit) return next;
    next = { ...next, y: hit.y + hit.h };
  }
  return { ...next, y: bottom(placed) };
}
