import { describe, expect, it } from 'vitest';
import {
  APP_AI_NEEDS_PROVIDER,
  APP_TILE_QUESTION_WORDS,
  appAiFocusLine,
  appAiPanelMemoryKey,
  appAiStarters,
  appAiWorkspaceContext,
  appTileAnswerFollowUps,
  appTileQuestionContext,
  appTileQuestionFor,
  appTileWhyFollowUp,
  readAppAiPanelOpen,
  writeAppAiPanelOpen,
  type AppAiFocus,
} from './app-ai-focus';

const tile: AppAiFocus = { kind: 'tile', tileId: 'revenue-by-month', title: 'Revenue by month', source: 'dataset' };
const blockTile: AppAiFocus = { kind: 'tile', tileId: 'monthly-revenue', title: 'Monthly revenue', blockId: 'monthly_revenue_block', source: 'block' };
const page: AppAiFocus = { kind: 'page' };
const trendTile: AppAiFocus = { ...tile, questions: ['why', 'unusual', 'next'] } as AppAiFocus;
const splitTrendTile: AppAiFocus = { ...tile, tileId: 'revenue-by-region', questions: ['why'] } as AppAiFocus;

function memory(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

describe('The App\'s Ask AI panel (wave 4 layer A, both versions)', () => {
  it('offers tile starters on a tile and page starters on the page', () => {
    expect(appAiStarters(tile, true).map((starter) => starter.label)).toEqual(['What does this show?', 'How was this computed?']);
    expect(appAiStarters(page, true).map((starter) => starter.label)).toEqual(['Summarise this page', 'What stands out?']);
    // "How was this computed?" opens the tile's own record: it asks nothing.
    expect(appAiStarters(tile, true).find((starter) => starter.id === 'tile-how')).toEqual({ id: 'tile-how', label: 'How was this computed?', action: 'how_computed' });
  });

  it('keeps only the starters that need no AI when none is connected', () => {
    expect(appAiStarters(tile, false).map((starter) => starter.label)).toEqual(['How was this computed?']);
    expect(appAiStarters(page, false)).toEqual([]);
    expect(APP_AI_NEEDS_PROVIDER).toBe('Typed questions need an AI provider. Connect one in Settings → AI.');
  });

  it('offers a trend tile its own questions: "Why did it change?" always, the other two with the new answers on (layer B)', () => {
    const labels = (focus: AppAiFocus, ai: boolean, answers: boolean) => appAiStarters(focus, ai, answers).map((starter) => starter.label);
    expect(labels(trendTile, true, true)).toEqual(['Why did it change?', 'Is this unusual?', "What's next?", 'What does this show?', 'How was this computed?']);
    // The gate for the new answers off (a test): only today's driver analysis.
    expect(labels(trendTile, true, false)).toEqual(['Why did it change?', 'What does this show?', 'How was this computed?']);
    // No AI connected: the tile's own questions still need none.
    expect(labels(trendTile, false, true)).toEqual(['Why did it change?', 'Is this unusual?', "What's next?", 'How was this computed?']);
    // A line split by a second field has a change to explain, but no single series to check or forecast.
    expect(labels(splitTrendTile, true, true)).toEqual(['Why did it change?', 'What does this show?', 'How was this computed?']);
    // A tile with no date and measure (a saved query, a semantic total) gets none; nor does the page.
    expect(labels(blockTile, true, true)).toEqual(['What does this show?', 'How was this computed?']);
    expect(labels(page, true, true)).toEqual(['Summarise this page', 'What stands out?']);
    expect(appAiStarters(trendTile, true, true)[0]).toEqual({ id: 'tile-why', label: 'Why did it change?', question: 'Why did it change?', tileQuestion: 'why' });
    expect(APP_TILE_QUESTION_WORDS).toEqual({ why: 'Why did it change?', unusual: 'Is this unusual?', next: "What's next?" });
  });

  it('sends a tile question with its probe run, and any other question as it was typed', async () => {
    const classify = async (text: string) => (/why/i.test(text) ? { kind: 'why' as const } : /next \d/i.test(text) ? { kind: 'next' as const, horizon: 3 } : /unusual/i.test(text) ? { kind: 'unusual' as const } : null);
    // A starter names its question; nothing is classified.
    const never = async () => { throw new Error('a starter is not classified'); };
    expect(await appTileQuestionFor({ focus: trendTile, tag: 'unusual', text: 'Is this unusual?', analysisAnswers: true, classify: never })).toEqual({ kind: 'unusual' });
    // Typed while a tile is in focus: read with Ask's words, on the server.
    expect(await appTileQuestionFor({ focus: trendTile, text: 'why did revenue fall?', analysisAnswers: true, classify })).toEqual({ kind: 'why' });
    expect(await appTileQuestionFor({ focus: trendTile, text: 'forecast the next 3 months', analysisAnswers: true, classify })).toEqual({ kind: 'next', horizon: 3 });
    expect(await appTileQuestionFor({ focus: trendTile, text: 'what does this show?', analysisAnswers: true, classify })).toBeNull();
    // The new answers off: "why" still goes to the tile; "unusual" is asked as typed.
    expect(await appTileQuestionFor({ focus: trendTile, text: 'why did revenue fall?', analysisAnswers: false, classify })).toEqual({ kind: 'why' });
    expect(await appTileQuestionFor({ focus: trendTile, text: 'is this unusual?', analysisAnswers: false, classify })).toBeNull();
    // With the page in focus nothing is a tile question, and a failed check never blocks the question.
    expect(await appTileQuestionFor({ focus: page, text: 'why did revenue fall?', analysisAnswers: true, classify })).toBeNull();
    expect(await appTileQuestionFor({ focus: trendTile, text: 'why?', analysisAnswers: true, classify: () => Promise.reject(new Error('offline')) })).toBeNull();
    expect(appTileQuestionContext('why', 'app_run_2')).toEqual({ tileQuestion: { kind: 'why', runId: 'app_run_2' } });
    // No probe run (the tile cannot run it): the server says why from the page file.
    expect(appTileQuestionContext('next')).toEqual({ tileQuestion: { kind: 'next' } });
  });

  it('keeps the dialog\'s "same month last year" as one follow-up on a why answer, worded for the tile\'s grain (layer B review)', async () => {
    const never = () => Promise.reject(new Error('not asked'));
    // The follow-up's tag names the comparison; a typed why that names last year is read by the server.
    expect(await appTileQuestionFor({ focus: trendTile, tag: 'why:previous_year', text: 'Compare with the same month last year', analysisAnswers: false, classify: never })).toEqual({ kind: 'why', comparison: 'previous_year' });
    expect(await appTileQuestionFor({ focus: trendTile, tag: 'why:previous_period', text: 'Compare with the month before', analysisAnswers: false, classify: never })).toEqual({ kind: 'why' });
    const classify = async () => ({ kind: 'why' as const, comparison: 'previous_year' as const });
    expect(await appTileQuestionFor({ focus: trendTile, text: 'why did revenue fall vs last year?', analysisAnswers: true, classify })).toEqual({ kind: 'why', comparison: 'previous_year' });
    expect(appTileQuestionContext('why', 'app_run_3', 'previous_year')).toEqual({ tileQuestion: { kind: 'why', runId: 'app_run_3', comparison: 'previous_year' } });
    expect(appTileQuestionContext('unusual', 'app_run_4', 'previous_year')).toEqual({ tileQuestion: { kind: 'unusual', runId: 'app_run_4' } });

    expect(appTileWhyFollowUp({ comparison: 'previous_period', grain: 'month' })).toEqual({ id: 'tile-why-previous_year', label: 'Compare with the same month last year', question: 'Compare with the same month last year', tag: 'why:previous_year' });
    expect(appTileWhyFollowUp({ comparison: 'previous_year', grain: 'month' })?.label).toBe('Compare with the month before');
    expect(appTileWhyFollowUp({ comparison: 'previous_period', grain: 'quarter' })?.label).toBe('Compare with the same quarter last year');
    expect(appTileWhyFollowUp({ comparison: 'previous_period', grain: 'week' })?.label).toBe('Compare with the same week last year');
    // A yearly tile: the year before is the same year last year, so there is nothing else to offer.
    expect(appTileWhyFollowUp({ comparison: 'previous_period', grain: 'year' })).toBeNull();

    const whyAnswer = (tileId: string, comparison?: string) => ({ artifacts: [{ payload: { appTileQuestion: { kind: 'why', tileId, grain: 'month', ...(comparison ? { comparison } : {}) } } }] });
    expect(appTileAnswerFollowUps(whyAnswer('revenue-by-month', 'previous_period'), trendTile).map((followUp) => followUp.label)).toEqual(['Compare with the same month last year']);
    expect(appTileAnswerFollowUps(whyAnswer('revenue-by-month', 'previous_year'), trendTile).map((followUp) => followUp.label)).toEqual(['Compare with the month before']);
    // Another tile's answer, a tile with no why, the page, and an answer that is not a why: none.
    expect(appTileAnswerFollowUps(whyAnswer('revenue-by-region'), trendTile)).toEqual([]);
    expect(appTileAnswerFollowUps(whyAnswer('revenue-by-month'), { ...trendTile, questions: ['unusual'] } as AppAiFocus)).toEqual([]);
    expect(appTileAnswerFollowUps(whyAnswer('revenue-by-month'), page)).toEqual([]);
    expect(appTileAnswerFollowUps({ artifacts: [{ payload: { appTileQuestion: { kind: 'unusual', tileId: 'revenue-by-month', grain: 'month' } } }] }, trendTile)).toEqual([]);
  });

  it('names what the questions are about', () => {
    expect(appAiFocusLine(tile, 'Overview')).toEqual({ lead: 'This tile', name: 'Revenue by month' });
    expect(appAiFocusLine(page, 'Overview')).toEqual({ lead: 'This page', name: 'Overview' });
  });

  it('sends the App, the page, the filters on screen and the tile in focus, nothing the server must trust', () => {
    const base = { appId: 'commerce-pilot', appName: 'Commerce pilot', dashboardId: 'overview', dashboardTitle: 'Overview', variables: { region: ['EU'] }, pageRunId: 'app_run_1' };
    expect(appAiWorkspaceContext({ ...base, focus: tile })).toEqual({
      surface: 'apps', appId: 'commerce-pilot', appName: 'Commerce pilot', dashboardId: 'overview', dashboardTitle: 'Overview',
      dashboardFilters: { region: ['EU'] }, dashboardRunId: 'app_run_1', appView: 'reader', tileId: 'revenue-by-month',
    });
    expect(appAiWorkspaceContext({ ...base, focus: blockTile })).toMatchObject({ tileId: 'monthly-revenue', blockId: 'monthly_revenue_block' });
    const pageContext = appAiWorkspaceContext({ ...base, focus: page });
    expect(pageContext).not.toHaveProperty('tileId');
    expect(pageContext).not.toHaveProperty('blockId');
    // Before the page has run there is no run id to send.
    expect(appAiWorkspaceContext({ ...base, pageRunId: undefined, focus: page })).not.toHaveProperty('dashboardRunId');
  });

  it('says which view the page question comes from: the reader view, unless the page is open in Build (A2)', () => {
    const base = { appId: 'commerce-pilot', dashboardId: 'overview', dashboardTitle: 'Overview', variables: {}, pageRunId: 'app_run_1', focus: page };
    expect(appAiWorkspaceContext(base)).toMatchObject({ appView: 'reader' });
    expect(appAiWorkspaceContext({ ...base, view: 'reader' })).toMatchObject({ appView: 'reader' });
    expect(appAiWorkspaceContext({ ...base, view: 'editing' })).toMatchObject({ appView: 'editing' });
  });

  it('is closed until the person opens it, then remembers their choice per App and per person', () => {
    const storage = memory();
    const mine = appAiPanelMemoryKey('commerce-pilot', { id: 'person-a' });
    const theirs = appAiPanelMemoryKey('commerce-pilot', { id: 'person-b' });
    const laptop = appAiPanelMemoryKey('commerce-pilot', null);
    expect(new Set([mine, theirs, laptop]).size).toBe(3);
    expect(mine).not.toContain('person-a');
    expect(readAppAiPanelOpen(storage, mine)).toBe(false);
    writeAppAiPanelOpen(storage, mine, true);
    expect(readAppAiPanelOpen(storage, mine)).toBe(true);
    expect(readAppAiPanelOpen(storage, theirs)).toBe(false);
    expect(readAppAiPanelOpen(storage, appAiPanelMemoryKey('another-app', { id: 'person-a' }))).toBe(false);
    writeAppAiPanelOpen(storage, mine, false);
    expect(readAppAiPanelOpen(storage, mine)).toBe(false);
    expect(storage.data.size).toBe(0);
    // No storage (a locked-down browser): closed, and nothing throws.
    expect(readAppAiPanelOpen(null, mine)).toBe(false);
    expect(() => writeAppAiPanelOpen(null, mine, true)).not.toThrow();
  });
});
