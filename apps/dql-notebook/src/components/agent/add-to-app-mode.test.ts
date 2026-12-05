import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as UnifiedAgentRunPanelModule from './UnifiedAgentRunPanel';

let addToAppMode: typeof UnifiedAgentRunPanelModule.addToAppMode;
let showsResearchDeeper: typeof UnifiedAgentRunPanelModule.showsResearchDeeper;
let preparesQuestion: typeof UnifiedAgentRunPanelModule.preparesQuestion;
let hostAnswerFollowUps: typeof UnifiedAgentRunPanelModule.hostAnswerFollowUps;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  ({ addToAppMode, showsResearchDeeper, preparesQuestion, hostAnswerFollowUps } = await import('./UnifiedAgentRunPanel'));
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

  it('offers "Research deeper" on every App panel answer, and nowhere else changes', () => {
    const answer = { isAnswer: true, pinnable: true };
    // Every other page: only when the server offered no research action of its own, as before.
    expect(showsResearchDeeper({ ...answer, hasResearchAction: false })).toBe(true);
    expect(showsResearchDeeper({ ...answer, hasResearchAction: true })).toBe(false);
    expect(showsResearchDeeper({ ...answer, hasResearchAction: true, appContext: { appId: 'commerce-pilot', dashboardId: 'overview' } })).toBe(false);
    // The App's "Ask AI" panel: on every answer, including the page answers that carry one.
    const appPanel = { appId: 'commerce-pilot', dashboardId: 'overview', offerResearchDeeper: true };
    expect(showsResearchDeeper({ ...answer, hasResearchAction: true, appContext: appPanel })).toBe(true);
    // Never on something that is not an answer.
    expect(showsResearchDeeper({ isAnswer: false, pinnable: true, hasResearchAction: false, appContext: appPanel })).toBe(false);
    expect(showsResearchDeeper({ isAnswer: true, pinnable: false, hasResearchAction: false, appContext: appPanel })).toBe(false);
  });

  it('offers no "Research deeper" in the App panel when no AI is connected (layer B)', () => {
    // The panel sets `offerResearchDeeper` only with a provider. A tile's own answers carry a research action, so
    // with none connected the card shows no button that could only fail.
    const noProvider = { appId: 'commerce-pilot', dashboardId: 'overview' };
    expect(showsResearchDeeper({ isAnswer: true, pinnable: true, hasResearchAction: true, appContext: noProvider })).toBe(false);
  });

  it('runs the App panel\'s tile probe before an ordinary question only, and nowhere else (layer B)', () => {
    // Every other page sets no `prepareQuestion`: its questions are sent exactly as before.
    expect(preparesQuestion({ hasPrepare: false })).toBe(false);
    // The App's "Ask AI" panel: an ordinary question (a starter or a typed one).
    expect(preparesQuestion({ hasPrepare: true })).toBe(true);
    // Never a clarification, a research follow-up or a selected result.
    expect(preparesQuestion({ hasPrepare: true, clarificationSourceQuestion: 'Why did it change?', selectedEvidenceId: 'e1' })).toBe(false);
    expect(preparesQuestion({ hasPrepare: true, researchSourceRun: { id: 'run-1' } })).toBe(false);
    expect(preparesQuestion({ hasPrepare: true, selectedResultBinding: { runId: 'run-1' } })).toBe(false);
  });

  it('shows a host\'s own follow-ups only where the host sets them (layer B review)', () => {
    const run = { id: 'run-1', artifacts: [] } as unknown as Parameters<typeof hostAnswerFollowUps>[1];
    // Ask, the notebook, Block Studio and the shell rail set no `answerFollowUps`: their answers show none of these.
    expect(hostAnswerFollowUps(undefined, run)).toEqual([]);
    // The App's "Ask AI" panel: a "Why did it change?" answer's other comparison.
    const lastYear = { id: 'tile-why-previous_year', label: 'Compare with the same month last year', question: 'Compare with the same month last year', tag: 'why:previous_year' };
    expect(hostAnswerFollowUps(() => [lastYear], run)).toEqual([lastYear]);
  });
});
