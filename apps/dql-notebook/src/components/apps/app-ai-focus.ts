import { appFilterMemoryPersonToken, type AppFilterMemoryPerson } from './app-filter-memory';

/**
 * The App's "Ask AI" panel: what its questions are about (the focus line),
 * which starter questions it offers, and the scope each question carries.
 * Plain functions, so the page and its tests read the same rules.
 */

/** What the panel's questions are about. */
export type AppAiFocus =
  | { kind: 'page' }
  | {
      kind: 'tile';
      tileId: string;
      title: string;
      /** A saved query tile's block. */
      blockId?: string;
      /** What the tile is built from. */
      source: 'block' | 'dataset' | 'semantic' | 'other';
    };

/** A starter question in the panel. */
export interface AppAiStarter {
  id: string;
  label: string;
  /** The question asked; absent for an action that asks nothing. */
  question?: string;
  /** "How was this computed?" opens the tile's own record of how it was computed: no AI. */
  action?: 'how_computed';
}

/**
 * The starters for the panel's focus. Without an AI provider only the ones
 * that need none are offered.
 */
export function appAiStarters(focus: AppAiFocus, aiConnected: boolean): AppAiStarter[] {
  if (focus.kind === 'tile') {
    return [
      ...(aiConnected ? [{ id: 'tile-show', label: 'What does this show?', question: 'What does this tile show?' }] : []),
      { id: 'tile-how', label: 'How was this computed?', action: 'how_computed' as const },
    ];
  }
  if (!aiConnected) return [];
  return [
    { id: 'page-summary', label: 'Summarise this page', question: 'Summarise this page.' },
    { id: 'page-stands-out', label: 'What stands out?', question: 'What stands out on this page?' },
  ];
}

/** The panel's focus line. */
export function appAiFocusLine(focus: AppAiFocus, pageTitle: string): { lead: string; name: string } {
  return focus.kind === 'tile' ? { lead: 'This tile', name: focus.title } : { lead: 'This page', name: pageTitle };
}

/** What a typed question says without an AI provider (owner-approved design, 4 Dec 2026). */
export const APP_AI_NEEDS_PROVIDER = 'Typed questions need an AI provider. Connect one in Settings → AI.';

/**
 * The App and page the question is asked from, and the tile when one is in
 * focus. The server reads everything else (the tile's definition, results,
 * source and trust) from the App's files and its own record of the page run.
 */
export function appAiWorkspaceContext(input: {
  appId: string;
  appName?: string;
  appDomain?: string;
  appDescription?: string;
  dashboardId: string;
  dashboardTitle: string;
  dashboardDescription?: string;
  variables: Record<string, unknown>;
  pageRunId?: string;
  focus: AppAiFocus;
}): Record<string, unknown> {
  return {
    surface: 'apps',
    appId: input.appId,
    ...(input.appName ? { appName: input.appName } : {}),
    ...(input.appDomain ? { appDomain: input.appDomain } : {}),
    ...(input.appDescription ? { appDescription: input.appDescription } : {}),
    dashboardId: input.dashboardId,
    dashboardTitle: input.dashboardTitle,
    ...(input.dashboardDescription ? { dashboardDescription: input.dashboardDescription } : {}),
    dashboardFilters: input.variables,
    ...(input.pageRunId ? { dashboardRunId: input.pageRunId } : {}),
    ...(input.focus.kind === 'tile' ? { tileId: input.focus.tileId } : {}),
    ...(input.focus.kind === 'tile' && input.focus.blockId ? { blockId: input.focus.blockId } : {}),
  };
}

/** A tile's "Ask" button: the panel focused on that tile. */
export type AppAiTileFocus = Extract<AppAiFocus, { kind: 'tile' }>;

/** The panel's "How was this computed?" opens the tile's own record of how it was computed (detail: the tile id). */
export const APP_TILE_OPEN_EVIDENCE_EVENT = 'dql-app-tile-open-evidence';

/** Open or closed, as the person left the panel in an App: it never opens by itself (owner, 4 Dec 2026). */
export const APP_AI_PANEL_MEMORY_PREFIX = 'dql.apps.ai-panel-open.v1:';

/** One key per App, and under a host per person (the same person token as the App's remembered filters). */
export function appAiPanelMemoryKey(appId: string, person: AppFilterMemoryPerson | null | undefined): string {
  return person?.id ? `${APP_AI_PANEL_MEMORY_PREFIX}${appId}:p:${appFilterMemoryPersonToken(person.id)}` : `${APP_AI_PANEL_MEMORY_PREFIX}${appId}`;
}

type PanelMemoryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Closed unless this person left it open in this App. */
export function readAppAiPanelOpen(storage: PanelMemoryStorage | null, key: string): boolean {
  try {
    return storage?.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function writeAppAiPanelOpen(storage: PanelMemoryStorage | null, key: string, open: boolean): void {
  try {
    if (open) storage?.setItem(key, '1');
    else storage?.removeItem(key);
  } catch {
    // Storage full or blocked: the panel still opens and closes, it is just not remembered.
  }
}
