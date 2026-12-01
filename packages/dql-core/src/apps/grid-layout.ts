/**
 * The App page grid (RFC 0008 step 5). A tile keeps the cell its author gave
 * it; the engine only moves tiles that would overlap, then slides tiles up
 * into empty rows so a page never has holes. Studio (while dragging and
 * resizing), the draft reducer (on every save) and the reader all use these
 * functions, so what the author places is what the reader sees.
 *
 * Browser-safe: no Node imports.
 */
export interface GridBox {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export const MAX_TILE_ROWS = 24;

/** A KPI card's height in grid rows: one number, centred, never a chart's tall box. */
export const KPI_TILE_ROWS = 2;

/** Keep a box inside the grid with whole-cell coordinates. */
export function clampGridBox<T extends GridBox>(item: T, cols: number): T {
  const columnCount = Math.max(1, Math.floor(cols));
  const w = Math.min(columnCount, Math.max(1, Math.round(item.w) || 1));
  const h = Math.min(MAX_TILE_ROWS, Math.max(1, Math.round(item.h) || 1));
  const x = Math.min(columnCount - w, Math.max(0, Math.round(item.x) || 0));
  const y = Math.max(0, Math.round(item.y) || 0);
  return item.x === x && item.y === y && item.w === w && item.h === h ? item : { ...item, x, y, w, h };
}

export function gridBoxesOverlap(a: GridBox, b: GridBox): boolean {
  return a.i !== b.i && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * Settle a layout: clamp every box, resolve overlaps by pushing the later box
 * down, then compact upward. `priorityId` is placed first, so the others move
 * out of its way rather than it out of theirs. The
 * result is ordered top to bottom, left to right, which keeps page files
 * stable in git.
 */
export function settleGridLayout<T extends GridBox>(items: T[], cols: number, priorityId?: string): T[] {
  const clamped = items.map((item, index) => ({ item: clampGridBox(item, cols), index }));
  const order = [...clamped].sort((a, b) => {
    if (priorityId) {
      if (a.item.i === priorityId) return -1;
      if (b.item.i === priorityId) return 1;
    }
    return a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index;
  });
  const placed: T[] = [];
  for (const { item } of order) {
    let next = item;
    // Push down past anything already placed until it fits.
    for (let guard = 0; guard < 10_000; guard += 1) {
      const collider = placed.find((other) => gridBoxesOverlap(next, other));
      if (!collider) break;
      next = { ...next, y: collider.y + collider.h };
    }
    placed.push(next);
  }
  return compactGridLayout(placed);
}

/**
 * Slide every box up while the cell above is free. Moving up only ever enters
 * free cells, so compaction cannot create an overlap; a dropped box also
 * rises into empty rows above it.
 */
export function compactGridLayout<T extends GridBox>(items: T[]): T[] {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: T[] = [];
  for (const item of sorted) {
    let next = item;
    while (next.y > 0) {
      const up = { ...next, y: next.y - 1 };
      if (out.some((other) => gridBoxesOverlap(up, other))) break;
      next = up;
    }
    out.push(next);
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Move one box to a cell; the others make room. */
export function moveGridItem<T extends GridBox>(items: T[], id: string, x: number, y: number, cols: number): T[] {
  return settleGridLayout(items.map((item) => (item.i === id ? { ...item, x, y } : item)), cols, id);
}

/** Resize one box; the others make room. */
export function resizeGridItem<T extends GridBox>(items: T[], id: string, w: number, h: number, cols: number): T[] {
  return settleGridLayout(items.map((item) => (item.i === id ? { ...item, w, h } : item)), cols, id);
}

/** Where a copy of a box goes: to its right when it fits, otherwise below it. */
export function placeGridCopy<T extends GridBox>(items: T[], source: T, copy: T, cols: number): T[] {
  const right = { ...copy, x: source.x + source.w, y: source.y, w: source.w, h: source.h };
  const target = right.x + right.w <= cols && !items.some((other) => gridBoxesOverlap(right, other))
    ? right
    : { ...copy, x: source.x, y: source.y + source.h, w: source.w, h: source.h };
  return settleGridLayout([...items, target], cols, copy.i);
}

/**
 * Nudge one box by whole cells, as the arrow keys do. Compaction would float
 * a box straight back into free space above, so a downward nudge keeps
 * stepping until the box really lands lower (it swaps past the box below).
 */
export function nudgeGridItem<T extends GridBox>(items: T[], id: string, dx: number, dy: number, cols: number): T[] {
  const current = items.find((item) => item.i === id);
  if (!current) return items;
  if (dy <= 0) return moveGridItem(items, id, current.x + dx, current.y + dy, cols);
  const settledNow = settleGridLayout(items, cols).find((item) => item.i === id) ?? current;
  for (let step = dy; step <= MAX_TILE_ROWS * 4; step += 1) {
    const moved = moveGridItem(items, id, current.x + dx, current.y + step, cols);
    const landed = moved.find((item) => item.i === id)!;
    if (landed.y > settledNow.y || (dx !== 0 && landed.x !== settledNow.x)) return moved;
  }
  return settleGridLayout(items, cols);
}

/**
 * The first cell, top to bottom then left to right, where a `w` x `h` box
 * fits without overlapping `items`. A new tile fills a gap in the page
 * before it goes under everything.
 */
export function firstFreeGridCell(items: GridBox[], w: number, h: number, cols: number): { x: number; y: number } {
  const width = Math.min(Math.max(1, Math.round(w)), Math.max(1, Math.floor(cols)));
  const height = Math.min(Math.max(1, Math.round(h)), MAX_TILE_ROWS);
  const bottom = items.reduce((max, item) => Math.max(max, item.y + item.h), 0);
  for (let y = 0; y <= bottom; y += 1) {
    for (let x = 0; x + width <= cols; x += 1) {
      const candidate = { i: '\u0000candidate', x, y, w: width, h: height };
      if (!items.some((item) => gridBoxesOverlap(candidate, item))) return { x, y };
    }
  }
  return { x: 0, y: bottom };
}

/**
 * Lay boxes out in reading order, left to right, starting a new row when the
 * next one does not fit: "Arrange", and the tablet and phone layouts derived
 * from the desktop one. A later box never lands above an earlier one, so a
 * page reads in the order its author gave it. `size` resizes each box first
 * (half width on a tablet, full width on a phone).
 *
 * The one packer for derived layouts (R2): App Studio, the reader and the
 * server's stored tablet and phone layouts all use it.
 */
export function flowGridLayout<T extends GridBox>(items: T[], cols: number, size?: (item: T) => { w: number; h?: number }): T[] {
  const columnCount = Math.max(1, Math.floor(cols));
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index)
    .map(({ item }) => {
      const resized = size ? size(item) : { w: item.w, h: item.h };
      const w = Math.min(columnCount, Math.max(1, Math.round(resized.w) || 1));
      const h = Math.min(MAX_TILE_ROWS, Math.max(1, Math.round(resized.h ?? item.h) || 1));
      if (x + w > columnCount) {
        x = 0;
        y += rowHeight;
        rowHeight = 0;
      }
      const placed = { ...item, x, y, w, h };
      x += w;
      rowHeight = Math.max(rowHeight, h);
      if (x >= columnCount) {
        x = 0;
        y += rowHeight;
        rowHeight = 0;
      }
      return placed;
    });
}

/**
 * Grow each box that has nothing under it down to the page's last row, by at
 * most `maxGrow` rows, so the columns of a page end together instead of
 * leaving a hole under a short tile. A report page's visuals reach its bottom
 * edge; this keeps that on the App grid. `keepsHeight` names boxes that never
 * grow: a KPI card keeps a KPI's height rather than a neighbour's.
 */
export function fillGridBottom<T extends GridBox>(items: T[], maxGrow = 3, keepsHeight?: (item: T) => boolean): T[] {
  const bottom = items.reduce((most, item) => Math.max(most, item.y + item.h), 0);
  return items.map((item) => {
    const gap = bottom - (item.y + item.h);
    if (gap <= 0 || gap > maxGrow || item.h + gap > MAX_TILE_ROWS || keepsHeight?.(item)) return item;
    const below = items.some((other) => other.i !== item.i && other.y >= item.y + item.h && other.x < item.x + item.w && item.x < other.x + other.w);
    return below ? item : { ...item, h: item.h + gap };
  });
}

/** What a tile is, for laying out a new page: a number card, a chart, a table or text. */
export type ComposeTileKind = 'kpi' | 'chart' | 'table' | 'text';

export interface ComposeTile {
  i: string;
  kind: ComposeTileKind;
  /** The rows a chart or table will show when known (a top-N limit): sizes the tile for them. */
  rows?: number;
}

/** Rows for a chart or table: room for `rows` bars or table rows, else for about 25, within 5 to 10. */
function contentRows(tile: ComposeTile): number {
  if (tile.rows === undefined || !Number.isFinite(tile.rows) || tile.rows <= 0) return 7;
  // About 22 px a bar (or 33 px a table row, up to 15 shown) plus the title, badge and axis, in 92 px rows.
  const pixels = tile.kind === 'table' ? Math.min(tile.rows, 15) * 33 + 150 : tile.rows * 22 + 110;
  return Math.min(10, Math.max(5, Math.ceil(pixels / 92)));
}

/**
 * Lay out a new page the way a report reads (R2, gap M2): charts and tables
 * on the left, number cards stacked down a 3-column strip on the right, and
 * text under the cards, so no card sits alone on a row with empty columns
 * beside it. A row's charts and tables share one height. A card keeps a KPI's
 * height wherever it sits, as on a page built from a Power BI report (V18 p9:
 * Describe with AI gave two cards the table's height between them); the text
 * under the cards fills the strip. Without charts or tables, the cards share a
 * row (up to four), with text below. Boxes start at row `top`, in the order
 * given within each kind.
 */
export function composeGridLayout(tiles: ComposeTile[], cols = 12, top = 0): GridBox[] {
  const columnCount = Math.max(4, Math.floor(cols));
  const cards = tiles.filter((tile) => tile.kind === 'kpi');
  const content = tiles.filter((tile) => tile.kind === 'chart' || tile.kind === 'table');
  const texts = tiles.filter((tile) => tile.kind === 'text');
  const out: GridBox[] = [];
  if (content.length === 0) {
    let y = top;
    for (let start = 0; start < cards.length; start += 4) {
      const row = cards.slice(start, start + 4);
      const w = Math.floor(columnCount / row.length);
      row.forEach((card, index) => out.push({ i: card.i, x: index * w, y, w: index === row.length - 1 ? columnCount - index * w : w, h: KPI_TILE_ROWS }));
      y += KPI_TILE_ROWS;
    }
    texts.forEach((text) => { out.push({ i: text.i, x: 0, y, w: columnCount, h: 3 }); y += 3; });
    return out;
  }
  // More than four cards read better as a band across the top than as a tall strip.
  const strip = cards.length > 0 && cards.length <= 4;
  let y = top;
  if (!strip && cards.length > 0) {
    const band = composeGridLayout(cards, columnCount, y);
    out.push(...band);
    y = band.reduce((most, box) => Math.max(most, box.y + box.h), y);
  }
  const sideTexts = strip ? texts : [];
  const area = strip || sideTexts.length ? columnCount - 3 : columnCount;
  const rowsStart = y;
  // Charts and tables two to a row in the area: a chart beside a table takes two thirds; two charts split it.
  for (let start = 0; start < content.length; start += 2) {
    const row = content.slice(start, start + 2);
    const h = Math.max(...row.map(contentRows));
    if (row.length === 1) {
      out.push({ i: row[0]!.i, x: 0, y, w: area, h });
    } else {
      const [first, second] = row as [ComposeTile, ComposeTile];
      const wide = first.kind === 'chart' && second.kind === 'table' ? Math.round(area * 2 / 3) : Math.ceil(area / 2);
      out.push({ i: first.i, x: 0, y, w: wide, h }, { i: second.i, x: wide, y, w: area - wide, h });
    }
    y += h;
  }
  if (strip) {
    // The cards stacked down the strip at a KPI's height each; text below them.
    let cardY = rowsStart;
    cards.forEach((card) => {
      out.push({ i: card.i, x: area, y: cardY, w: columnCount - area, h: KPI_TILE_ROWS });
      cardY += KPI_TILE_ROWS;
    });
    sideTexts.forEach((text) => { out.push({ i: text.i, x: area, y: cardY, w: columnCount - area, h: 3 }); cardY += 3; });
  } else {
    texts.forEach((text) => { out.push({ i: text.i, x: 0, y, w: columnCount, h: 3 }); y += 3; });
  }
  const cardIds = new Set(cards.map((card) => card.i));
  return fillGridBottom(settleGridLayout(out, columnCount), 4, (box) => cardIds.has(box.i));
}
