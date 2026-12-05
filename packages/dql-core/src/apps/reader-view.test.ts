import { describe, expect, it } from 'vitest';
import { readerHiddenTiles, type ReaderTileResults } from './reader-view.js';

const rows = { columns: ['team', 'wins'], rows: [{ team: 'A', wins: 2 }, { team: 'B', wins: 1 }] };
const certified = (blockPath: string) => ({ status: 'ok', blockPath, certificationStatus: 'certified', result: rows });

describe('the tiles an App page hides from a reader (A2: one rule for the page and the server)', () => {
  const items = [
    { i: 'bar', block: { ref: 'blocks/wins.dql' }, viz: { type: 'bar' } },
    { i: 'line', block: { ref: 'blocks/wins.dql' }, viz: { type: 'line' } },
    { i: 'table', block: { ref: 'blocks/wins.dql' }, viz: { type: 'table' } },
    { i: 'pin', aiPin: { id: 'p1' }, viz: { type: 'table' } },
    { i: 'pin-certified', aiPin: { id: 'p2' }, viz: { type: 'table' } },
    { i: 'note', text: { markdown: 'Generated section, draft ready.' }, viz: { type: 'text' }, display: { component: 'NarrativePanel', trustState: 'review_required' } },
    { i: 'intro', text: { markdown: '# Wins' }, viz: { type: 'text' } },
  ];
  const tiles: ReaderTileResults = new Map([
    ['bar', certified('blocks/wins.dql')],
    ['line', certified('blocks/wins.dql')],
    ['table', certified('blocks/wins.dql')],
    ['pin', { status: 'ok', tileType: 'aiPin', aiPin: { certification: 'ai_generated', reviewStatus: 'needs_review' }, result: rows }],
    ['pin-certified', { status: 'ok', tileType: 'aiPin', aiPin: { certification: 'certified' }, result: { columns: ['x', 'y'], rows: [{ x: 'a', y: 1 }, { x: 'b', y: 3 }] } }],
    ['intro', { status: 'ok', tileType: 'text' }],
  ]);

  it('on a grid page: a repeat of a chart, an AI pin nobody certified, and a generated review section, each with why', () => {
    expect(Object.fromEntries(readerHiddenTiles({ layout: { items } }, tiles))).toEqual({ line: 'repeat', pin: 'not_certified', note: 'not_certified' });
  });

  it('on a page told in story sections: only the repeat (the rest is badged in its own section)', () => {
    expect(Object.fromEntries(readerHiddenTiles({ layout: { items }, sections: [{ id: 'insight' }] }, tiles))).toEqual({ line: 'repeat' });
    // A story page shows the grid's tiles, even when it also has sections.
    expect(Object.fromEntries(readerHiddenTiles({ layout: { items }, sections: [{ id: 'insight' }], narrative: { presentation: 'story' } }, tiles)))
      .toEqual({ line: 'repeat', pin: 'not_certified', note: 'not_certified' });
  });

  it('on a canvas page: none (the canvas places every tile itself)', () => {
    expect(readerHiddenTiles({ layout: { items }, narrative: { presentation: 'canvas' }, canvas: { root: {} } }, tiles).size).toBe(0);
  });

  it('when the grid would show no tile, the reader sees none: every tile is hidden', () => {
    const onlyReview = [items[3]!, items[5]!];
    expect(Object.fromEntries(readerHiddenTiles({ layout: { items: onlyReview }, narrative: { presentation: 'canvas' }, canvas: { root: {} } }, tiles)))
      .toEqual({ pin: 'not_certified', note: 'not_certified' });
  });
});
