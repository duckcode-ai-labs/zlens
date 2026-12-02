import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as PanelModule from './UnifiedAgentRunPanel';
import { ANALYSIS_FOLLOW_UP_QUESTIONS, analysisFollowUpsOf } from './analysis-follow-ups';

let panel: typeof PanelModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost', pathname: '/' } });
  panel = await import('./UnifiedAgentRunPanel');
});

describe('the follow-ups an answered number offers (the app for Snowflake only)', () => {
  it('asks "Why did it change?", "Is this unusual?" and "What\'s next?" about the answer, as Research', () => {
    expect(ANALYSIS_FOLLOW_UP_QUESTIONS['why-did-it-change']).toEqual({ question: 'Why did it change?', mode: 'research' });
    expect(ANALYSIS_FOLLOW_UP_QUESTIONS['is-this-unusual']).toEqual({ question: 'Is this unusual?', mode: 'research' });
    expect(ANALYSIS_FOLLOW_UP_QUESTIONS['whats-next']).toEqual({ question: "What's next?", mode: 'research' });
    expect(Object.keys(ANALYSIS_FOLLOW_UP_QUESTIONS)).toEqual(['why-did-it-change', 'is-this-unusual', 'whats-next']);
  });

  it('shows only the follow-ups the server offered: a laptop\'s answer has none', () => {
    const laptop = { nextActions: [{ id: 'create-block', label: 'Save as saved query' }, { id: 'research-gap', label: 'Research deeper', route: 'research' }] } as never;
    expect(analysisFollowUpsOf(laptop)).toEqual([]);
    const app = { nextActions: [{ id: 'why-did-it-change', label: 'Why did it change?', route: 'research' }, { id: 'create-block', label: 'Save as saved query' }] } as never;
    expect(analysisFollowUpsOf(app).map((action) => action.label)).toEqual(['Why did it change?']);
    expect(analysisFollowUpsOf({ nextActions: [{ id: 'toString', label: 'x' }] } as never)).toEqual([]);
  });

  it('shows a forecast the series programs refused as "Not in this data", with the plain reason', () => {
    const run = {
      status: 'blocked',
      artifacts: [{ id: 'run:gap', kind: 'answer', title: 'Not in this data', trustState: 'blocked', payload: { kind: 'no_answer', text: 'The history holds 12 months (1 full season of 12); this needs at least 12 points and 2 full seasons, 24 months.', gap: { kind: 'not_modeled', message: 'x' } } }],
    } as never;
    expect(panel.askBlockedHeading(run)).toBe('Not in this data');
  });

  it('shows the server\'s answer to a cause question as "Not in this data"', () => {
    const run = {
      status: 'blocked',
      artifacts: [{ id: 'run:gap', kind: 'answer', title: 'Not in this data', trustState: 'blocked', payload: { kind: 'no_answer', text: 'This asks whether one thing caused another. To show a cause, the data would need a controlled test, such as an experiment where only some customers got the change. ZLens can show where a change is instead: ask why the number changed.', gap: { kind: 'not_modeled', message: 'x' } } }],
    } as never;
    expect(panel.askRunIsDataGap(run)).toBe(true);
    expect(panel.askBlockedHeading(run)).toBe('Not in this data');
  });
});
