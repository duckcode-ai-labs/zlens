import type { AppViewContextV1 } from './app-view-answer.js';

/**
 * A question asked from one tile of an App page is answered from that tile.
 *
 * The App's "Ask AI" panel names the tile in focus (`workspaceContext.tileId`)
 * when a reader asks from a tile's "Ask" button or types while the panel's
 * focus line says "This tile". Before this, a tile question was answered from
 * the first tiles of the page, so its numbers were not the asked tile's.
 *
 * The browser names the tile and nothing else. Its definition is read from the
 * page's own file, and its results from this server's evidence of the page
 * run, the same record "Ask about this App" reads.
 */

/** The tile a question was asked from, as its page file defines it. */
export interface AppTileScopeV1 {
  tileId: string;
  title: string;
  /** What the tile is built from. */
  kind: 'block' | 'dataset' | 'semantic' | 'other';
  /** A saved query tile's block. */
  blockId?: string;
  /** A Dataset tile's source and its fields. */
  sourceId?: string;
  measures?: string[];
  dimensions?: Array<{ field: string; timeGrain?: string }>;
  /** A semantic tile's query id. */
  semanticId?: string;
  sourceClass?: string;
}

type PageItem = {
  i?: unknown;
  title?: unknown;
  text?: unknown;
  block?: unknown;
  query?: unknown;
  semantic?: unknown;
  sourceId?: unknown;
  sourceClass?: unknown;
};

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

/** The tile `tileId` on this page, or undefined when the page has no such data tile. */
export function resolveAppTileScope(page: { layout?: { items?: unknown[] } } | null | undefined, tileId: unknown): AppTileScopeV1 | undefined {
  const id = text(tileId);
  if (!id || !page) return undefined;
  const item = (page.layout?.items ?? []).map((entry) => record(entry) as PageItem | undefined).find((entry) => text(entry?.i) === id);
  if (!item || item.text) return undefined;
  const block = record(item.block);
  const blockId = text(block?.blockId);
  const query = record(item.query);
  const semantic = record(item.semantic);
  const kind: AppTileScopeV1['kind'] = query ? 'dataset' : semantic ? 'semantic' : blockId || text(block?.ref) ? 'block' : 'other';
  const measures = Array.isArray(query?.measures)
    ? query.measures.flatMap((measure) => { const name = text(record(measure)?.measure); return name ? [name] : []; })
    : [];
  const dimensions = Array.isArray(query?.dimensions)
    ? query.dimensions.flatMap((dimension) => {
      const entry = record(dimension);
      const field = text(entry?.field);
      if (!field) return [];
      const timeGrain = text(entry?.timeGrain);
      return [{ field, ...(timeGrain ? { timeGrain } : {}) }];
    })
    : [];
  return {
    tileId: id,
    title: text(item.title) ?? blockId ?? id,
    kind,
    ...(blockId ? { blockId } : {}),
    ...(text(item.sourceId) ? { sourceId: text(item.sourceId) } : {}),
    ...(measures.length ? { measures } : {}),
    ...(dimensions.length ? { dimensions } : {}),
    ...(text(semantic?.id) ? { semanticId: text(semantic?.id) } : {}),
    ...(text(item.sourceClass) ? { sourceClass: text(item.sourceClass) } : {}),
  };
}

/**
 * The page-run context narrowed to the tile in focus, so an answer about "this"
 * reads that tile's rows, source and trust label and no other tile's. The
 * tables the answer may send to a model are that tile's only. A tile with no
 * results in the run (a text tile, one that failed, or one the run did not
 * include) is said plainly rather than answered from the rest of the page.
 */
export function focusAppViewOnTile(
  context: AppViewContextV1,
  tileId: string,
  tileRelations?: Record<string, string[] | null | undefined>,
): { context: AppViewContextV1 } | { unavailable: string } {
  const tile = context.tiles.find((candidate) => candidate.tileId === tileId);
  if (!tile) return { unavailable: 'the tile it was asked from has no results in the page run on screen' };
  const relations = tileRelations?.[tileId];
  return {
    context: {
      ...context,
      tiles: [tile],
      relations: Array.isArray(relations) ? [...new Set(relations)] : null,
    },
  };
}
