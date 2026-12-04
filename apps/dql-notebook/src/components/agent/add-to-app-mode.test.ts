import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as UnifiedAgentRunPanelModule from './UnifiedAgentRunPanel';

let addToAppMode: typeof UnifiedAgentRunPanelModule.addToAppMode;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  ({ addToAppMode } = await import('./UnifiedAgentRunPanel'));
});

describe('An answer\'s add button (the App\'s Ask AI panel, wave 4 layer A)', () => {
  it('keeps the App picker on every page that does not set a page target', () => {
    // Ask, the notebook, Block Studio and the shell rail pass no target: nothing changes for them.
    expect(addToAppMode(undefined)).toBe('picker');
    expect(addToAppMode({})).toBe('picker');
    expect(addToAppMode({ appId: 'commerce-pilot', dashboardId: 'overview', dashboardTitle: 'Overview' })).toBe('picker');
  });

  it('adds straight to this page for an author in the App\'s panel, and shows nothing to a reader', () => {
    const target = { label: 'Add to this page', appName: 'Commerce pilot', afterTileId: 'revenue-by-month' };
    expect(addToAppMode({ appId: 'commerce-pilot', dashboardId: 'overview', pageTarget: target })).toBe('this_page');
    // Without an App to add to, the picker stays.
    expect(addToAppMode({ pageTarget: target })).toBe('picker');
    expect(addToAppMode({ appId: 'commerce-pilot', dashboardId: 'overview', addHidden: true })).toBe('hidden');
  });
});
