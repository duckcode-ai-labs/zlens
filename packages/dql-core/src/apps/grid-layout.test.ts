import { describe, expect, it } from 'vitest';
import {
  composeGridLayout,
  fillGridBottom,
  firstFreeGridCell,
  flowGridLayout,
  gridBoxesOverlap,
  KPI_TILE_ROWS,
  moveGridItem,
  nudgeGridItem,
  placeGridCopy,
  resizeGridItem,
  settleGridLayout,
  type GridBox,
} from './grid-layout.js';

const box = (i: string, x: number, y: number, w: number, h: number): GridBox => ({ i, x, y, w, h });
const at = (items: GridBox[], id: string) => {
  const found = items.find((item) => item.i === id)!;
  return [found.x, found.y, found.w, found.h];
};
const noOverlaps = (items: GridBox[]) => items.every((a) => items.every((b) => !gridBoxesOverlap(a, b)));

describe('App page grid (RFC 0008 step 5)', () => {
  it('keeps a free placement: side by side stays side by side', () => {
    const items = [box('kpi', 0, 0, 3, 2), box('chart', 3, 0, 9, 4), box('table', 0, 2, 3, 2)];
    expect(settleGridLayout(items, 12)).toEqual(items);
  });

  it('moves only what overlaps, and closes empty rows', () => {
    const settled = settleGridLayout([box('a', 0, 0, 6, 4), box('b', 3, 2, 6, 4), box('c', 0, 20, 12, 2)], 12);
    expect(noOverlaps(settled)).toBe(true);
    expect(at(settled, 'a')).toEqual([0, 0, 6, 4]);
    expect(at(settled, 'b')).toEqual([3, 4, 6, 4]);
    expect(at(settled, 'c')).toEqual([0, 8, 12, 2]);
  });

  it('clamps boxes into the grid', () => {
    expect(at(settleGridLayout([box('wide', 9, -2, 20, 0)], 12), 'wide')).toEqual([0, 0, 12, 1]);
    expect(at(settleGridLayout([box('edge', 10, 0, 4, 2)], 12), 'edge')).toEqual([8, 0, 4, 2]);
  });

  it('lets a dragged tile take the cell it was dropped on', () => {
    const items = [box('a', 0, 0, 6, 4), box('b', 6, 0, 6, 4), box('c', 0, 4, 12, 3)];
    const moved = moveGridItem(items, 'c', 0, 0, 12);
    expect(at(moved, 'c')).toEqual([0, 0, 12, 3]);
    expect(at(moved, 'a')).toEqual([0, 3, 6, 4]);
    expect(at(moved, 'b')).toEqual([6, 3, 6, 4]);
    expect(noOverlaps(moved)).toBe(true);
  });

  it('resizes a tile and pushes the tile below out of the way', () => {
    const resized = resizeGridItem([box('a', 0, 0, 6, 2), box('b', 0, 2, 6, 2)], 'a', 8, 5, 12);
    expect(at(resized, 'a')).toEqual([0, 0, 8, 5]);
    expect(at(resized, 'b')).toEqual([0, 5, 6, 2]);
  });

  it('nudges down past the tile below instead of floating back up', () => {
    const items = [box('a', 0, 0, 6, 2), box('b', 0, 2, 6, 2)];
    const nudged = nudgeGridItem(items, 'a', 0, 1, 12);
    expect(at(nudged, 'b')).toEqual([0, 0, 6, 2]);
    expect(at(nudged, 'a')).toEqual([0, 2, 6, 2]);
    expect(at(nudgeGridItem(items, 'a', 1, 0, 12), 'a')).toEqual([1, 0, 6, 2]);
  });

  it('places a copy to the right when it fits, otherwise below', () => {
    const items = [box('a', 0, 0, 4, 2)];
    expect(at(placeGridCopy(items, items[0]!, box('copy', 0, 0, 4, 2), 12), 'copy')).toEqual([4, 0, 4, 2]);
    const full = [box('a', 0, 0, 12, 2)];
    expect(at(placeGridCopy(full, full[0]!, box('copy', 0, 0, 12, 2), 12), 'copy')).toEqual([0, 2, 12, 2]);
  });

  it('puts a new tile in the first gap that fits, otherwise under the page', () => {
    const items = [box('wide', 0, 0, 12, 2), box('left', 0, 2, 6, 4), box('right', 6, 2, 6, 4), box('table', 0, 6, 6, 4)];
    expect(firstFreeGridCell(items, 6, 4, 12)).toEqual({ x: 6, y: 6 });
    expect(firstFreeGridCell(items, 12, 3, 12)).toEqual({ x: 0, y: 10 });
    expect(firstFreeGridCell([], 4, 2, 12)).toEqual({ x: 0, y: 0 });
  });
});

describe('one packer for derived layouts (R2)', () => {
  const boxes = [
    { i: 'kpi', x: 0, y: 0, w: 3, h: 2 },
    { i: 'kpi2', x: 3, y: 0, w: 3, h: 2 },
    { i: 'bar', x: 0, y: 2, w: 6, h: 4 },
    { i: 'table', x: 6, y: 2, w: 6, h: 4 },
  ];

  it('flows boxes in reading order and never puts a later one above an earlier one', () => {
    const tablet = flowGridLayout(boxes, 6, (box) => ({ w: Math.max(2, Math.ceil(box.w / 2)) }));
    expect(tablet.map(({ i, x, y, w, h }) => [i, x, y, w, h])).toEqual([
      ['kpi', 0, 0, 2, 2], ['kpi2', 2, 0, 2, 2], ['bar', 0, 2, 3, 4], ['table', 3, 2, 3, 4],
    ]);
    expect(flowGridLayout(boxes, 1, () => ({ w: 1 })).map((box) => [box.i, box.y])).toEqual([['kpi', 0], ['kpi2', 2], ['bar', 4], ['table', 8]]);
  });

  it('lets the columns of a page end together', () => {
    const filled = fillGridBottom([{ i: 'bar', x: 0, y: 0, w: 6, h: 9 }, { i: 'card', x: 9, y: 0, w: 3, h: 2 }, { i: 'note', x: 9, y: 2, w: 3, h: 6 }]);
    expect(filled.find((box) => box.i === 'note')).toMatchObject({ y: 2, h: 7 });
    expect(filled.find((box) => box.i === 'card')).toMatchObject({ h: 2 });
  });
});

describe('a new page laid out like a report (R2, M2)', () => {
  it('puts the cards beside the chart and the table, not on a row of their own', () => {
    const page = composeGridLayout([
      { i: 'total', kind: 'kpi' },
      { i: 'items', kind: 'kpi' },
      { i: 'bar', kind: 'chart' },
      { i: 'table', kind: 'table' },
    ]);
    // Each card keeps a KPI's height, as on a page built from a Power BI report (V18 p9: Describe with AI gave the
    // two cards the table's height between them, and the second card stretched to the table's foot).
    expect(page.map(({ i, x, y, w, h }) => [i, x, y, w, h])).toEqual([
      ['bar', 0, 0, 6, 7], ['table', 6, 0, 3, 7], ['total', 9, 0, 3, KPI_TILE_ROWS], ['items', 9, 2, 3, KPI_TILE_ROWS],
    ]);
  });

  it('never stretches a card to a neighbour\'s height; the note under the cards fills the strip', () => {
    // The Describe with AI page: a table of every nation beside two one-number cards.
    const twoCards = composeGridLayout([{ i: 'total', kind: 'kpi' }, { i: 'items', kind: 'kpi' }, { i: 'nations', kind: 'table', rows: 25 }]);
    expect(twoCards.find((box) => box.i === 'nations')).toMatchObject({ x: 0, w: 9, h: 8 });
    expect(twoCards.filter((box) => box.i !== 'nations').map(({ i, x, y, h }) => [i, x, y, h])).toEqual([['total', 9, 0, 2], ['items', 9, 2, 2]]);
    // The migrated page's shape: the cards stay compact and the note takes the rest of the column.
    const withNote = composeGridLayout([{ i: 'total', kind: 'kpi' }, { i: 'items', kind: 'kpi' }, { i: 'bar', kind: 'chart', rows: 25 }, { i: 'note', kind: 'text' }]);
    expect(withNote.filter((box) => box.x === 9).map(({ i, y, h }) => [i, y, h])).toEqual([['total', 0, 2], ['items', 2, 2], ['note', 4, 4]]);
    // One card beside a short chart keeps a KPI's height too.
    expect(composeGridLayout([{ i: 'card', kind: 'kpi' }, { i: 'top5', kind: 'chart', rows: 5 }]).find((box) => box.i === 'card')).toMatchObject({ y: 0, h: 2 });
    // fillGridBottom grows other boxes, never one it is told keeps its height.
    const filled = fillGridBottom([box('table', 0, 0, 9, 8), box('card', 9, 0, 3, 2), box('card2', 9, 2, 3, 2)], 4, (item) => item.i.startsWith('card'));
    expect(filled.find((item) => item.i === 'card2')).toMatchObject({ h: 2 });
  });

  it('sizes a chart for the bars it will show, and puts a note under the cards', () => {
    const page = composeGridLayout([{ i: 'top5', kind: 'chart', rows: 5 }, { i: 'card', kind: 'kpi' }, { i: 'note', kind: 'text' }]);
    expect(page.find((box) => box.i === 'top5')).toMatchObject({ x: 0, w: 9, h: 5 });
    expect(page.find((box) => box.i === 'card')).toMatchObject({ x: 9, y: 0, w: 3 });
    expect(page.find((box) => box.i === 'note')).toMatchObject({ x: 9, w: 3 });
    expect(composeGridLayout([{ i: 'all', kind: 'chart', rows: 25 }]).find((box) => box.i === 'all')).toMatchObject({ w: 12, h: 8 });
  });

  it('shares a row among cards when the page has nothing else, and bands more than four across the top', () => {
    expect(composeGridLayout([{ i: 'a', kind: 'kpi' }, { i: 'b', kind: 'kpi' }, { i: 'c', kind: 'kpi' }]).map(({ x, w }) => [x, w])).toEqual([[0, 4], [4, 4], [8, 4]]);
    const band = composeGridLayout([...'abcde'].map((i) => ({ i, kind: 'kpi' as const })).concat([{ i: 'chart', kind: 'chart' as const }]));
    expect(band.find((box) => box.i === 'chart')).toMatchObject({ x: 0, w: 12 });
    expect(band.find((box) => box.i === 'a')).toMatchObject({ y: 0, w: 3 });
  });
});
