import { appFilterMemoryPersonToken, type AppFilterMemoryPerson } from './app-filter-memory';

/**
 * The App's "Ask AI" panel: what its questions are about (the focus line),
 * which starter questions it offers, and the scope each question carries.
 * Plain functions, so the page and its tests read the same rules.
 */

/**
 * A tile's own questions (wave 4, layer B), answered from the tile's definition with no AI: "Why did it change?"
 * (the driver analysis), "Is this unusual?" and "What's next?" (only with the new answers on).
 */
export type AppTileQuestionKind = 'why' | 'unusual' | 'next';

/** The words of each tile question: its starter button and the question the thread shows (the server's words too). */
export const APP_TILE_QUESTION_WORDS: Readonly<Record<AppTileQuestionKind, string>> = {
  why: 'Why did it change?',
  unusual: 'Is this unusual?',
  next: "What's next?",
};

/** Runs one tile question's probe as this reader (the page hands it over); the probe run's id, or null. */
export type AppTileQuestionRunner = (tileId: string, kind: AppTileQuestionKind, horizon?: number) => Promise<string | null>;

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
      /** The tile questions its definition can answer (a Dataset tile with a date and a measure). */
      questions?: AppTileQuestionKind[];
    };

/** A starter question in the panel. */
export interface AppAiStarter {
  id: string;
  label: string;
  /** The question asked; absent for an action that asks nothing. */
  question?: string;
  /** "How was this computed?" opens the tile's own record of how it was computed: no AI. */
  action?: 'how_computed';
  /** A tile question: answered from the tile's own probe run, with no AI. */
  tileQuestion?: AppTileQuestionKind;
}

/**
 * The starters for the panel's focus. Without an AI provider only the ones
 * that need none are offered. "Is this unusual?" and "What's next?" read the
 * shared gate for the new answers (`useAnalysisAnswers()`); "Why did it
 * change?" is today's driver analysis and is offered either way.
 */
export function appAiStarters(focus: AppAiFocus, aiConnected: boolean, analysisAnswers = false): AppAiStarter[] {
  if (focus.kind === 'tile') {
    const questions = appTileQuestionsOffered(focus, analysisAnswers);
    return [
      ...questions.map((kind) => ({ id: `tile-${kind}`, label: APP_TILE_QUESTION_WORDS[kind], question: APP_TILE_QUESTION_WORDS[kind], tileQuestion: kind })),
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

/** The tile questions offered on a tile: "Why did it change?" always, the other two with the new answers on. */
export function appTileQuestionsOffered(focus: AppAiFocus, analysisAnswers: boolean): AppTileQuestionKind[] {
  if (focus.kind !== 'tile') return [];
  return (['why', 'unusual', 'next'] as const).filter((kind) => focus.questions?.includes(kind) && (kind === 'why' || analysisAnswers));
}

/**
 * The tile question a question is, as the panel sends it: a starter names its own; a typed one is read by the
 * server with Ask's words (`classify`). Null when it is not one, or when the new answers are off for it.
 */
export async function appTileQuestionFor(input: {
  focus: AppAiFocus;
  tag?: string;
  text: string;
  analysisAnswers: boolean;
  classify: (text: string) => Promise<{ kind: AppTileQuestionKind; horizon?: number } | null>;
}): Promise<{ kind: AppTileQuestionKind; horizon?: number } | null> {
  if (input.focus.kind !== 'tile') return null;
  const tagged = input.tag === 'why' || input.tag === 'unusual' || input.tag === 'next' ? { kind: input.tag as AppTileQuestionKind } : null;
  const asked = tagged ?? await input.classify(input.text).catch(() => null);
  if (!asked) return null;
  return asked.kind === 'why' || input.analysisAnswers ? asked : null;
}

/**
 * What one tile question adds to its run's context: the kind, and the probe run's id when the tile's probe ran.
 * Without a run id the server says, from the page file, why this tile cannot answer it.
 */
export function appTileQuestionContext(kind: AppTileQuestionKind, probeRunId?: string): Record<string, unknown> {
  return { tileQuestion: { kind, ...(probeRunId ? { runId: probeRunId } : {}) } };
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
