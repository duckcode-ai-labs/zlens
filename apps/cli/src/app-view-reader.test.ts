import { describe, expect, it } from 'vitest';
import type { AppViewContextV1, AppViewTileV1 } from './app-view-answer.js';
import { appPageViewFor, readerAppView, readerHiddenTileIds } from './app-view-reader.js';

const yes = async () => true;
const no = async () => false;

describe('the view a page question is answered for (A2)', () => {
  it('is the reader view unless the page asks from Build and this person may edit the App', async () => {
    const person = { source: 'host' as const };
    expect(await appPageViewFor({ claimed: undefined, principal: person, mayEdit: yes })).toBe('reader');
    expect(await appPageViewFor({ claimed: 'reader', principal: person, mayEdit: yes })).toBe('reader');
    expect(await appPageViewFor({ claimed: 'Editing', principal: person, mayEdit: yes })).toBe('reader');
    expect(await appPageViewFor({ claimed: 'editing', principal: person, mayEdit: yes })).toBe('editing');
    // On a laptop there is no host and no principal: the person at the server may edit.
    expect(await appPageViewFor({ claimed: 'editing', principal: null, mayEdit: yes })).toBe('editing');
  });

  it('answers a reader who says the page is in Build for the reader view', async () => {
    expect(await appPageViewFor({ claimed: 'editing', principal: { source: 'host' }, mayEdit: no })).toBe('reader');
    // A check that fails is no.
    expect(await appPageViewFor({ claimed: 'editing', principal: { source: 'host' }, mayEdit: async () => { throw new Error('host down'); } })).toBe('reader');
  });

  it('answers a read-only link for the reader view, whatever it sends and whatever the check says', async () => {
    let asked = false;
    const view = await appPageViewFor({ claimed: 'editing', principal: { source: 'link' }, mayEdit: async () => { asked = true; return true; } });
    expect(view).toBe('reader');
    expect(asked).toBe(false);
  });
});

function tile(tileId: string): AppViewTileV1 {
  return { tileId, title: tileId, status: 'ok', source: { kind: 'block', name: tileId }, trust: { state: 'certified', label: 'Certified', detail: '' } } as unknown as AppViewTileV1;
}

const context: AppViewContextV1 = {
  version: 1, appId: 'app', appName: 'App', dashboardId: 'page', dashboardTitle: 'Page', runId: 'run', filters: [],
  tiles: [tile('a'), tile('b'), tile('c')],
  relations: ['orders', 'returns', 'teams'],
};

describe('the page as its reader sees it (A2)', () => {
  it('leaves out the tiles the reader view hides, and reads the tables of the tiles left', () => {
    const relations = { a: ['orders'], b: ['returns'], c: ['teams', 'orders'] };
    const read = readerAppView(context, ['b'], relations);
    expect(read.tiles.map((entry) => entry.tileId)).toEqual(['a', 'c']);
    expect(read.relations).toEqual(['orders', 'teams']);
    // ZLens cannot list a tile's tables: the boundary reads it as unknown, as before.
    expect(readerAppView(context, ['b'], { a: ['orders'], b: ['returns'], c: null }).relations).toBeNull();
  });

  it('changes nothing when the reader view hides no tile it read', () => {
    expect(readerAppView(context, [], {})).toBe(context);
    expect(readerAppView(context, undefined, {})).toBe(context);
    expect(readerAppView(context, ['not-on-this-page'], {})).toBe(context);
  });

  it('keeps, in the run, the tiles the page hides from a reader', () => {
    const items = [
      { i: 'bar', block: { ref: 'blocks/wins.dql' }, viz: { type: 'bar' } },
      { i: 'line', block: { ref: 'blocks/wins.dql' }, viz: { type: 'line' } },
      { i: 'pin', aiPin: { id: 'p1' }, viz: { type: 'table' } },
    ];
    const rows = { columns: ['team', 'wins'], rows: [{ team: 'A', wins: 2 }, { team: 'B', wins: 1 }] };
    const runTiles = [
      { tileId: 'bar', status: 'ok', blockPath: 'blocks/wins.dql', certificationStatus: 'certified', result: rows },
      { tileId: 'line', status: 'ok', blockPath: 'blocks/wins.dql', certificationStatus: 'certified', result: rows },
      { tileId: 'pin', status: 'ok', tileType: 'aiPin', aiPin: { certification: 'ai_generated' }, result: rows },
    ];
    expect(readerHiddenTileIds({ layout: { items } }, runTiles)).toEqual(['line', 'pin']);
  });
});
