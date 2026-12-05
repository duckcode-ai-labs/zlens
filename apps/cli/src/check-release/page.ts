import { appNameTaken, fillGridBottom, settleGridLayout, type DashboardGridItem } from '@zlens/core';
import { appExists, takenAppIdentities, writeNewAppPackage } from '../apps-api.js';
import { TOOL_WORDS, type CheckTool } from './form.js';

/**
 * The checked tiles as one ZLens App page (check release, item 6). Each tile
 * reads its saved query by name, as a tile Build this page makes does, and
 * carries `report_check` evidence: while the query is a draft the tile says
 * "Draft, not checked"; once it is certified the tile says Certified, from the
 * same reader-trust code every App uses. The App is a private draft, like any
 * new App; publishing it is the person's step. This page is where the team
 * opens the report from now on.
 */

/** The `sourceEvidence` kind of a tile the check release made: "Draft, not checked" until its query is certified. */
export const REPORT_CHECK_EVIDENCE = 'report_check';

export interface PageTile {
  name: string;
  path: string;
  status: 'certified' | 'draft';
  /** The result's columns that say which row is which, from the comparison. */
  keys: string[];
  /** The result's number columns. */
  numbers: string[];
  /** The worksheet or visual it was checked against, if any. */
  sheet?: string;
  /** Why it is a draft, in a few words, for the tile's evidence. */
  state?: string;
}

export type TileKind = 'kpi' | 'bar' | 'line' | 'table';

const DATE_NAME = /(?:^|[\s_])(?:date|day|week|month|quarter|year|period|time)(?:$|[\s_])|_at$|^(?:date|month|year|week|day)/i;

/** One number and no key: a figure. One key and numbers: bars, or a line over a time key. Anything else: a table. */
export function checkedTileKind(tile: Pick<PageTile, 'keys' | 'numbers'>): TileKind {
  if (!tile.keys.length && tile.numbers.length === 1) return 'kpi';
  if (tile.keys.length === 1 && tile.numbers.length >= 1 && tile.numbers.length <= 3) return DATE_NAME.test(tile.keys[0]!) ? 'line' : 'bar';
  return 'table';
}

const SIZE: Record<TileKind, { w: number; h: number }> = {
  kpi: { w: 3, h: 2 },
  bar: { w: 6, h: 6 },
  line: { w: 6, h: 6 },
  table: { w: 12, h: 6 },
};

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function uniqueId(base: string, taken: Set<string>): string {
  const root = base || 'tile';
  let id = root;
  for (let index = 2; taken.has(id); index += 1) id = `${root}-${index}`;
  taken.add(id);
  return id;
}

/** The tiles on the 12-column grid: figures in a row across the top, then charts two to a row, then tables. */
export function planCheckedPage(tiles: PageTile[]): Array<PageTile & { kind: TileKind; i: string; x: number; y: number; w: number; h: number }> {
  const taken = new Set<string>();
  const order: TileKind[] = ['kpi', 'bar', 'line', 'table'];
  const sorted = tiles.map((tile, index) => ({ tile, index, kind: checkedTileKind(tile) }))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.index - b.index);
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  const placed = sorted.map(({ tile, kind }) => {
    const size = SIZE[kind];
    if (x + size.w > 12) {
      x = 0;
      y += rowHeight;
      rowHeight = 0;
    }
    const item = { ...tile, kind, i: uniqueId(slug(tile.name), taken), x, y, w: size.w, h: size.h };
    x += size.w;
    rowHeight = Math.max(rowHeight, size.h);
    return item;
  });
  return fillGridBottom(settleGridLayout(placed, 12));
}

function viz(kind: TileKind, tile: PageTile): DashboardGridItem['viz'] {
  if (kind === 'kpi') return { type: 'kpi', options: { valueField: tile.numbers[0]!, format: 'number' } };
  if (kind === 'table') return { type: 'table' };
  return { type: kind, options: { x: tile.keys[0]!, y: tile.numbers[0]!, ...(kind === 'bar' ? { orientation: 'vertical' } : {}) } };
}

export interface BuildCheckedPageInput {
  report: string;
  tool: CheckTool;
  domain: string;
  tiles: PageTile[];
}

export type BuildCheckedPageResult =
  | { ok: true; appId: string; dashboardId: string; name: string; tiles: number; drafts: number }
  | { ok: false; error: string };

export function buildCheckedPage(projectRoot: string, input: BuildCheckedPageInput): BuildCheckedPageResult {
  if (!input.tiles.length) return { ok: false, error: 'This check has no tile with a saved query. Bring in the tiles first.' };
  const tool = TOOL_WORDS[input.tool].tool;
  const items: DashboardGridItem[] = planCheckedPage(input.tiles).map((tile) => {
    const certified = tile.status === 'certified';
    return {
      i: tile.i,
      x: tile.x,
      y: tile.y,
      w: tile.w,
      h: tile.h,
      title: tile.name,
      block: { blockId: tile.name },
      viz: viz(tile.kind, tile),
      sourceClass: certified ? 'certified_block' : 'exploratory_analysis',
      review: { status: certified ? 'not_required' : 'required' },
      trustState: certified ? 'certified' : 'review_required',
      reviewStatus: certified ? 'certified' : 'review_required',
      sourceEvidence: [{
        source: input.report,
        kind: REPORT_CHECK_EVIDENCE,
        reason: certified
          ? `Checked against the ${tool} export${tile.sheet ? ` of ${tile.sheet}` : ''} and certified.`
          : `Not certified: ${tile.state ?? 'not checked against the old report yet'}.`,
        path: tile.path,
        trustState: certified ? 'certified' : 'review_required',
      }],
    } as DashboardGridItem;
  });
  const drafts = input.tiles.filter((tile) => tile.status !== 'certified').length;
  const base = input.report.trim() || `${tool} report`;
  const takenNames = takenAppIdentities(projectRoot).names;
  let name = base;
  for (let index = 2; appExists(projectRoot, name) || appNameTaken(name, takenNames); index += 1) name = `${base} ${index}`;
  const pageId = slug(base) || 'page';
  const written = writeNewAppPackage(projectRoot, {
    name,
    domain: input.domain,
    purpose: `${base}, opened in ZLens. Each tile reads its own saved query; a tile is Certified when its query matched the ${tool} export and a person certified it, and Draft, not checked until then.`,
    tags: ['checked-against-old-report'],
    pages: [{
      id: pageId,
      title: base,
      description: `Each tile was compared with the ${tool} export of its ${TOOL_WORDS[input.tool].sheet}. Certified tiles matched it; the others say why on the check.`,
      items,
    }],
    savedQueries: input.tiles.map((tile) => ({ name: tile.name, path: tile.path, certified: tile.status === 'certified' })),
  });
  if (!written.ok) return written;
  return { ok: true, appId: written.app.id, dashboardId: written.dashboardId, name, tiles: items.length, drafts };
}
