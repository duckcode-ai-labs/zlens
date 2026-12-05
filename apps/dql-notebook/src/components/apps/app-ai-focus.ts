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

/**
 * What "Why did it change?" compares the latest complete period with: the period before (the default), or the same
 * period a year earlier. The "Why did it move?" dialog offered both; the panel offers the other one as a follow-up.
 */
export type AppTileWhyComparison = 'previous_period' | 'previous_year';

/** One tile question as the panel asks it: a forecast may name periods ahead, a why may compare with last year. */
export interface AppTileQuestionAsked {
  kind: AppTileQuestionKind;
  horizon?: number;
  comparison?: 'previous_year';
}

/** Runs one tile question's probe as this reader (the page hands it over); the probe run's id, or null. */
export type AppTileQuestionRunner = (tileId: string, kind: AppTileQuestionKind, horizon?: number, comparison?: 'previous_year') => Promise<string | null>;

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

/** The tag a "Why did it change?" with a comparison hands to the panel's `prepareQuestion` (a follow-up's). */
export function appTileWhyTag(comparison: AppTileWhyComparison): string {
  return `why:${comparison}`;
}

/** The tile question a starter's or follow-up's tag names, or null for none. */
function taggedTileQuestion(tag: string | undefined): AppTileQuestionAsked | null {
  if (tag === 'why' || tag === 'unusual' || tag === 'next') return { kind: tag };
  if (tag === appTileWhyTag('previous_year')) return { kind: 'why', comparison: 'previous_year' };
  if (tag === appTileWhyTag('previous_period')) return { kind: 'why' };
  return null;
}

/**
 * The tile question a question is, as the panel sends it: a starter or follow-up names its own; a typed one is read
 * by the server with Ask's words (`classify`), a why that names last year included. Null when it is not one, or when
 * the new answers are off for it.
 */
export async function appTileQuestionFor(input: {
  focus: AppAiFocus;
  tag?: string;
  text: string;
  analysisAnswers: boolean;
  classify: (text: string) => Promise<AppTileQuestionAsked | null>;
}): Promise<AppTileQuestionAsked | null> {
  if (input.focus.kind !== 'tile') return null;
  const asked = taggedTileQuestion(input.tag) ?? await input.classify(input.text).catch(() => null);
  if (!asked) return null;
  return asked.kind === 'why' || input.analysisAnswers ? asked : null;
}

/**
 * What one tile question adds to its run's context: the kind, the probe run's id when the tile's probe ran, and a
 * why's comparison with last year. Without a run id the server says, from the page file, why this tile cannot answer.
 */
export function appTileQuestionContext(kind: AppTileQuestionKind, probeRunId?: string, comparison?: 'previous_year'): Record<string, unknown> {
  return { tileQuestion: { kind, ...(probeRunId ? { runId: probeRunId } : {}), ...(kind === 'why' && comparison ? { comparison } : {}) } };
}

/** A follow-up question the panel offers on one answer. */
export interface AppTileFollowUp {
  id: string;
  label: string;
  question: string;
  tag: string;
}

const PERIOD_WORDS: Readonly<Record<string, string>> = { day: 'day', week: 'week', month: 'month', quarter: 'quarter' };

/**
 * The follow-up on a "Why did it change?" answer: the other comparison, worded for the tile's grain ("Compare with
 * the same month last year", or back to "Compare with the month before"). None at a yearly grain, where the period
 * before is the same period last year.
 */
export function appTileWhyFollowUp(input: { comparison: AppTileWhyComparison; grain?: string }): AppTileFollowUp | null {
  const period = input.grain ? PERIOD_WORDS[input.grain] : undefined;
  if (!period) return null;
  const other: AppTileWhyComparison = input.comparison === 'previous_year' ? 'previous_period' : 'previous_year';
  const label = other === 'previous_year' ? `Compare with the same ${period} last year` : `Compare with the ${period} before`;
  return { id: `tile-why-${other}`, label, question: label, tag: appTileWhyTag(other) };
}

/**
 * The panel's follow-ups on one answer: on a "Why did it change?" answer about the tile in focus, the other
 * comparison. An answer about another tile gets none, since a follow-up asks about the tile in focus.
 */
export function appTileAnswerFollowUps(run: { artifacts?: Array<{ payload?: unknown }> }, focus: AppAiFocus): AppTileFollowUp[] {
  if (focus.kind !== 'tile' || !focus.questions?.includes('why')) return [];
  for (const artifact of run.artifacts ?? []) {
    const payload = artifact.payload && typeof artifact.payload === 'object' ? artifact.payload as Record<string, unknown> : undefined;
    const asked = payload?.appTileQuestion && typeof payload.appTileQuestion === 'object' ? payload.appTileQuestion as Record<string, unknown> : undefined;
    if (!asked || asked.kind !== 'why' || asked.tileId !== focus.tileId) continue;
    const followUp = appTileWhyFollowUp({
      comparison: asked.comparison === 'previous_year' ? 'previous_year' : 'previous_period',
      ...(typeof asked.grain === 'string' ? { grain: asked.grain } : {}),
    });
    return followUp ? [followUp] : [];
  }
  return [];
}

/** The panel's focus line. */
export function appAiFocusLine(focus: AppAiFocus, pageTitle: string): { lead: string; name: string } {
  return focus.kind === 'tile' ? { lead: 'This tile', name: focus.title } : { lead: 'This page', name: pageTitle };
}

/** What a typed question says without an AI provider (owner-approved design, 4 Dec 2026). */
export const APP_AI_NEEDS_PROVIDER = 'Typed questions need an AI provider. Connect one in Settings → AI.';

/** Which view of the page a question is asked from: what a reader sees, or every tile while editing. */
export type AppAiPageView = 'reader' | 'editing';

/**
 * The App and page the question is asked from, the view it is asked from, and
 * the tile when one is in focus. The server reads everything else (the tile's
 * definition, results, source and trust) from the App's files and its own
 * record of the page run. A question about the whole page reads only the tiles
 * that view shows; the server takes "editing" only from someone who may edit
 * this App (fix 3 part A2).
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
  /** The view the page is shown in: `editing` in Build, else `reader`. */
  view?: AppAiPageView;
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
    appView: input.view === 'editing' ? 'editing' : 'reader',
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
