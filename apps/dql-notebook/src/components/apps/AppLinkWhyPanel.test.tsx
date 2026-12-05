import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as AppLinkWhyPanelModule from './AppLinkWhyPanel';
import type * as AppsViewModule from './AppsView';
import type { AppAiTileFocus } from './app-ai-focus';

/**
 * Review of layer B: a read-only link had "Why did it move?" and gets "Why did it change?" back in its own panel,
 * and nothing it could not do before: no typed box, no "Add to this page", no "Research deeper", no other question.
 */
let panel: typeof AppLinkWhyPanelModule;
let appsView: typeof AppsViewModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:3000' } });
  panel = await import('./AppLinkWhyPanel');
  appsView = await import('./AppsView');
});

const focus: AppAiTileFocus = { kind: 'tile', tileId: 'revenue-by-month', title: 'Revenue by month', source: 'dataset', questions: ['why', 'unusual', 'next'] };

// The panel's answer to "Why did it change?" on a certified tile, as `/tile-answer` sends it.
const whyAnswer = {
  id: 'tile-answer-1',
  route: 'certified_answer',
  status: 'completed',
  trustState: 'certified',
  summary: 'Revenue rose by 150 (150%), mostly from EU. Nov 2026 compared with Oct 2026.',
  answer: 'Revenue rose by 150 (150%), mostly from EU. Nov 2026 compared with Oct 2026.\n\nThe parts add up to the change exactly.',
  artifacts: [{
    id: 'tile-answer-1:answer',
    kind: 'answer',
    payload: {
      kind: 'certified',
      result: { columns: ['Region', 'Oct 2026', 'Nov 2026', 'Change'], rows: [{ Region: 'EU', 'Oct 2026': 60, 'Nov 2026': 200, Change: 140 }] },
      analysis: { version: 1, trust: 'certified', line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'The parts add up to the change exactly.' }, checks: [], dimensions: [] },
      appTileQuestion: { kind: 'why', tileId: 'revenue-by-month', tileTitle: 'Revenue by month', comparison: 'previous_period', grain: 'month' },
    },
  }],
  evaluations: [
    { id: 'app-tile-question', label: 'Read from this tile', passed: true, severity: 'info', message: '' },
    { id: 'app-tile-adds_up', label: 'Parts add up', passed: true, severity: 'info', message: '' },
    { id: 'app-tile-matches_tile', label: 'Matches the tile', passed: true, severity: 'info', message: '' },
  ],
  // Even if a run carried one, the link shows no action that needs Ask.
  nextActions: [{ id: 'research-gap', label: 'Research deeper', route: 'research' }],
} as never;

describe('A read-only link\'s "Why did it change?" (wave 4, layer B review)', () => {
  it('has no typed box and offers only "Why did it change?"', () => {
    const markup = renderToStaticMarkup(createElement(panel.AppLinkWhyPanel, {
      themeMode: 'light', appId: 'commerce-pilot', dashboardId: 'overview', dashboardTitle: 'Overview', focus, request: 1,
      runTileQuestion: async () => null, onClose: () => undefined,
    }));
    expect(markup).toContain('Why did it change?');
    expect(markup).toContain('Revenue by month');
    expect(markup).toContain('No AI was used.');
    expect(markup).not.toMatch(/<textarea|<input/);
    for (const absent of ['Add to this page', 'Research deeper', 'Is this unusual?', 'What&#x27;s next?', 'What does this show?', 'How was this computed?', 'Ask about']) {
      expect(markup, absent).not.toContain(absent);
    }
  });

  it('shows the panel\'s answer with its label, second line and checks, and the other comparison, nothing else', () => {
    const answer = renderToStaticMarkup(createElement(panel.LinkWhyAnswer, {
      run: whyAnswer, t: { success: '#0a0', accent: '#00a', textSecondary: '#555', textMuted: '#777', textPrimary: '#111' } as never,
      followUps: [{ id: 'tile-why-previous_year', label: 'Compare with the same month last year', question: 'Compare with the same month last year', tag: 'why:previous_year' }],
      onFollowUp: () => undefined,
    }));
    expect(answer).toContain('Certified answer');
    expect(answer).toContain('Exact breakdown');
    expect(answer).toContain('3 checks passed');
    expect(answer).toContain('Nov 2026 compared with Oct 2026.');
    expect(answer).toContain('Compare with the same month last year');
    expect(answer).not.toMatch(/<textarea|<input/);
    for (const absent of ['Research deeper', 'Add to this page', 'Copy']) expect(answer, absent).not.toContain(absent);
  });

  it('never opens the App\'s "Ask AI" panel on a link, with or without an AI provider', () => {
    expect(appsView.appCopilotAvailable({ readOnlyLink: true, hasApp: true, section: 'dashboards' })).toBe(false);
    expect(appsView.appCopilotAvailable({ readOnlyLink: true, hasApp: true, section: 'dashboards', aiConnected: true })).toBe(false);
    expect(appsView.appCopilotAvailable({ readOnlyLink: false, hasApp: true, section: 'dashboards', aiConnected: true })).toBe(true);
  });
});
