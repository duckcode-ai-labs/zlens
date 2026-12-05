import { readerHiddenTiles, type ReaderTileResults, type ReaderViewPage } from '@zlens/core';
import type { AppViewContextV1 } from './app-view-answer.js';
import type { DqlPrincipal } from './host/request-context.js';

/**
 * Fix 3, part A2 (owner's "Yes fix all", 4 Dec 2026): a question about the whole App page reads only the tiles the
 * person sees. A reader's view hides a tile that repeats another and a tile nobody certified yet
 * (`@zlens/core/apps/reader-view`, the page's own rule); the page run still runs them, so the page answer read them.
 * While editing, every tile shows, and the answer reads every tile as before.
 *
 * The page says which view it asks from (`workspaceContext.appView`). The server takes `editing` only from someone
 * who may edit this App; anyone else, and a read-only link always, is answered for the reader view.
 */
export type AppPageView = 'reader' | 'editing';

/** The tiles the reader view of this page run leaves out, in page order: kept in the run's evidence. */
export function readerHiddenTileIds(page: ReaderViewPage, runTiles: ReadonlyArray<{ tileId: string }>): string[] {
  const results = new Map(runTiles.map((tile) => [tile.tileId, tile])) as unknown as ReaderTileResults;
  return Array.from(readerHiddenTiles(page, results).keys());
}

/**
 * The view a page question is answered for. `editing` only when the page asked from Build and this person may edit
 * the App (`mayEdit`, the server's own check); a read-only link is a reader whatever it sends.
 */
export async function appPageViewFor(input: {
  claimed: unknown;
  principal: Pick<DqlPrincipal, 'source'> | null | undefined;
  mayEdit: () => Promise<boolean>;
}): Promise<AppPageView> {
  if (input.claimed !== 'editing') return 'reader';
  if (input.principal?.source === 'link') return 'reader';
  return (await input.mayEdit().catch(() => false)) === true ? 'editing' : 'reader';
}

/**
 * The page as its reader sees it: the tiles the reader view hides are left out, and the tables the answer reads are
 * those of the tiles left (the model boundary, HH-5). Unchanged when the view hides nothing.
 */
export function readerAppView(
  context: AppViewContextV1,
  hiddenTileIds: ReadonlyArray<string> | undefined,
  tileRelations?: Record<string, string[] | null | undefined>,
): AppViewContextV1 {
  const hidden = new Set(hiddenTileIds ?? []);
  if (!context.tiles.some((tile) => hidden.has(tile.tileId))) return context;
  const tiles = context.tiles.filter((tile) => !hidden.has(tile.tileId));
  const relations = tiles.map((tile) => tileRelations?.[tile.tileId]);
  return {
    ...context,
    tiles,
    relations: relations.every((entry): entry is string[] => Array.isArray(entry)) ? [...new Set(relations.flat())] : null,
  };
}
