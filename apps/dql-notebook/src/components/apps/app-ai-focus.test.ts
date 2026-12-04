import { describe, expect, it } from 'vitest';
import {
  APP_AI_NEEDS_PROVIDER,
  appAiFocusLine,
  appAiPanelMemoryKey,
  appAiStarters,
  appAiWorkspaceContext,
  readAppAiPanelOpen,
  writeAppAiPanelOpen,
  type AppAiFocus,
} from './app-ai-focus';

const tile: AppAiFocus = { kind: 'tile', tileId: 'revenue-by-month', title: 'Revenue by month', source: 'dataset' };
const blockTile: AppAiFocus = { kind: 'tile', tileId: 'monthly-revenue', title: 'Monthly revenue', blockId: 'monthly_revenue_block', source: 'block' };
const page: AppAiFocus = { kind: 'page' };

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

  it('names what the questions are about', () => {
    expect(appAiFocusLine(tile, 'Overview')).toEqual({ lead: 'This tile', name: 'Revenue by month' });
    expect(appAiFocusLine(page, 'Overview')).toEqual({ lead: 'This page', name: 'Overview' });
  });

  it('sends the App, the page, the filters on screen and the tile in focus, nothing the server must trust', () => {
    const base = { appId: 'commerce-pilot', appName: 'Commerce pilot', dashboardId: 'overview', dashboardTitle: 'Overview', variables: { region: ['EU'] }, pageRunId: 'app_run_1' };
    expect(appAiWorkspaceContext({ ...base, focus: tile })).toEqual({
      surface: 'apps', appId: 'commerce-pilot', appName: 'Commerce pilot', dashboardId: 'overview', dashboardTitle: 'Overview',
      dashboardFilters: { region: ['EU'] }, dashboardRunId: 'app_run_1', tileId: 'revenue-by-month',
    });
    expect(appAiWorkspaceContext({ ...base, focus: blockTile })).toMatchObject({ tileId: 'monthly-revenue', blockId: 'monthly_revenue_block' });
    const pageContext = appAiWorkspaceContext({ ...base, focus: page });
    expect(pageContext).not.toHaveProperty('tileId');
    expect(pageContext).not.toHaveProperty('blockId');
    // Before the page has run there is no run id to send.
    expect(appAiWorkspaceContext({ ...base, pageRunId: undefined, focus: page })).not.toHaveProperty('dashboardRunId');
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
