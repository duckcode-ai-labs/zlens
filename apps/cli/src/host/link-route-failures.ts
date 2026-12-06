import { logFailure } from './plain-errors.js';

/**
 * FIXED WORDS FOR FAILURES ON THE ROUTES A READ-ONLY LINK CAN REACH. A link names one App: it reads and runs that
 * App's pages and exports them, lists its alerts, and makes two project reads (who is asking, and the values a page
 * filter offers). A failure's own text can quote a database's message, a file path or a line of code, so on these
 * routes the person who sent the request reads one of these sentences, and the failure's own text goes only to this
 * server's log (`logFailure`). Sentences ZLens wrote for the person on purpose (a missing field, a name already used,
 * not found) are kept as they are: they are thrown as typed errors or written at the route.
 */

/** `GET /api/identity`. */
export const IDENTITY_UNREADABLE = 'ZLens could not read who you are. Refresh the page, then try again.';

/** `POST /api/apps/:id/dashboards/:page/run`. */
export const PAGE_RUN_FAILED = 'This page could not be run. Refresh the page, then try again.';

/** `POST /api/apps/:id/dashboards/:page/export` (one tile as a file). */
export const TILE_EXPORT_FAILED = 'This tile could not be exported. Refresh the page, then export again.';

/** `POST /api/app-datasets/run`, `/api/app-datasets/field-values` and `/api/app-datasets/tile-preview`. */
export const DATASET_RUN_FAILED = 'This Dataset could not be run. Refresh the page, then try again.';

/** A tile that failed in a page run, as a read-only link reads it. */
export const LINK_TILE_FAILED = 'This tile could not be shown. Ask the person who shared this page.';

/** `POST /api/apps/:id/dashboards/:page/snapshot` (the signed export). */
export const SNAPSHOT_FAILED = 'This export could not be made. Refresh the page, then export again.';

/** `GET /api/apps/:id/dashboards/:page/monitors` (the alerts list). */
export const ALERTS_UNREADABLE = 'The alerts on this page could not be read. Refresh the page, then try again.';

/** `POST /api/apps/:id/dashboards/:page/monitors`. */
export const ALERT_NOT_ADDED = 'The alert could not be added. Refresh the page, then try again.';

/** `DELETE /api/apps/:id/dashboards/:page/monitors/:schedule/:monitor`. */
export const ALERT_NOT_REMOVED = 'The alert could not be removed. Refresh the page, then try again.';

/** `GET /api/dashboard/filter-options`. */
export const FILTER_VALUES_UNREADABLE = 'The filter values could not be read. Refresh the page, then try again.';

/** `POST /api/apps/:id/tile-question-kind`. */
export const APP_QUESTION_UNREADABLE = 'This question could not be read. Ask it again.';

/** `GET /api/apps/:id/conversations` and `GET /api/apps/:id/conversations/:conversation`. */
export const APP_CONVERSATIONS_UNREADABLE = 'The conversations of this App could not be read. Refresh the page, then try again.';

/** Saving, changing or deleting a conversation of an App. */
export const APP_CONVERSATION_NOT_SAVED = 'The conversation could not be saved. Try again.';

/** `GET /api/apps/:id/investigations` and `GET /api/apps/:id/investigations/:investigation`. */
export const APP_INVESTIGATIONS_UNREADABLE = 'The investigations of this App could not be read. Refresh the page, then try again.';

/** `POST /api/apps/:id/investigations`. */
export const APP_INVESTIGATION_NOT_STARTED = 'The investigation could not be started. Try again.';

/** Any App route that failed without an answer of its own, as a read-only link reads it. */
export const LINK_APP_ROUTE_FAILED = 'This App could not be read. Refresh the page, then try again.';

/**
 * A page run's tiles as a read-only link reads them. A tile's own failure (often the database's message, or the
 * repair of one) is replaced by fixed words, and goes only to this server's log. Everyone else reads the tiles as
 * before: the person who may edit the App needs the database's message to fix the tile.
 */
export function tilesForLink<T>(tiles: readonly T[]): T[] {
  return tiles.map((tile) => {
    const record = tile as Record<string, unknown>;
    const repair = record.repair && typeof record.repair === 'object' ? record.repair as Record<string, unknown> : undefined;
    const dataset = record.dataset && typeof record.dataset === 'object' ? record.dataset as Record<string, unknown> : undefined;
    const datasetErrors = Array.isArray(dataset?.errors) && dataset.errors.length > 0;
    if (typeof record.error !== 'string' && !repair && !datasetErrors) return tile;
    if (typeof record.error === 'string') logFailure(`A tile failed in a page run for a read-only link (${String(record.tileId ?? '')})`, record.error);
    return {
      ...record,
      ...(typeof record.error === 'string' ? { error: LINK_TILE_FAILED } : {}),
      ...(repair ? {
        repair: {
          ...repair,
          ...(typeof repair.originalFailure === 'string' ? { originalFailure: LINK_TILE_FAILED } : {}),
          ...(repair.status === 'failed' && typeof repair.message === 'string' ? { message: LINK_TILE_FAILED } : {}),
        },
      } : {}),
      ...(dataset && datasetErrors ? { dataset: { ...dataset, errors: [LINK_TILE_FAILED] } } : {}),
    } as T;
  });
}
