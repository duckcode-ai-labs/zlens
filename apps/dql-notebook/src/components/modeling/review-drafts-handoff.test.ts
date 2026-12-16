import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROPOSAL_HANDOFF_KEY } from '../modals/setup-model-source';
import { REVIEW_DRAFTS_EVENT, reviewDraftsInModeling, takeProposalHandoff } from './review-drafts-handoff';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe('"Review the drafts" opens the drafts, also when Modeling is already open (A7, V18 p25)', () => {
  it('hands the drafts to Modeling, opens Modeling, and tells an open Modeling page to take them now', () => {
    const storage = memoryStorage();
    const sent: string[] = [];
    const actions: unknown[] = [];
    reviewDraftsInModeling((action) => actions.push(action), 'proposal-1', { storage, events: { dispatchEvent: (event: Event) => { sent.push(event.type); return true; } } });
    expect(storage.values.get(PROPOSAL_HANDOFF_KEY)).toBe('proposal-1');
    expect(actions).toEqual([{ type: 'SET_MAIN_VIEW', view: 'modeling' }]);
    expect(sent).toEqual([REVIEW_DRAFTS_EVENT]);
    // Taken once: opening Modeling later does not open the same drafts again.
    expect(takeProposalHandoff(storage)).toBe('proposal-1');
    expect(takeProposalHandoff(storage)).toBeNull();
  });

  it('without a proposal named, Modeling opens the drafts waiting for review', () => {
    const storage = memoryStorage();
    const sent: string[] = [];
    reviewDraftsInModeling(() => undefined, undefined, { storage, events: { dispatchEvent: (event: Event) => { sent.push(event.type); return true; } } });
    expect(storage.values.size).toBe(0);
    expect(sent).toEqual([REVIEW_DRAFTS_EVENT]);
  });

  it('the strip, the Setup page and Modeling use it', () => {
    const read = (path: string) => readFileSync(join(__dirname, path), 'utf8');
    expect(read('../shell/SnowflakeAppSetupBanner.tsx')).toContain('reviewDraftsInModeling(dispatch, message.key)');
    expect(read('../panels/SetupStatusPanel.tsx')).toContain('reviewDraftsInModeling(dispatch, checks.proposalId)');
    const modeling = read('./DbtFirstModelingPage.tsx');
    expect(modeling).toContain('window.addEventListener(REVIEW_DRAFTS_EVENT, review)');
    expect(modeling).toContain('window.addEventListener(CONTEXT_PROPOSALS_CHANGED_EVENT, changed)');
  });
});
