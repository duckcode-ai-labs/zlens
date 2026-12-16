import { PROPOSAL_HANDOFF_KEY } from '../modals/setup-model-source';

/**
 * "Review the drafts" from the setup strip or the Setup page opens the drafts in Modeling (A7, V18 p25: on the
 * Modeling page it did nothing until a reload, because the page was already open and read its handoff only when it
 * opened). The proposal is handed over as before, and an event tells an open Modeling page to take it now.
 */
export const REVIEW_DRAFTS_EVENT = 'dql:review-drafts';

type HandoffStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function sessionStorageOrNull(): HandoffStorage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

/** Open Modeling on the drafts waiting for review (`proposalId`, or the waiting drafts when none is named). */
export function reviewDraftsInModeling(
  dispatch: (action: { type: 'SET_MAIN_VIEW'; view: 'modeling' }) => void,
  proposalId: string | undefined,
  target: { storage?: HandoffStorage | null; events?: Pick<EventTarget, 'dispatchEvent'> | null } = {},
): void {
  const storage = target.storage === undefined ? sessionStorageOrNull() : target.storage;
  if (proposalId) {
    try { storage?.setItem(PROPOSAL_HANDOFF_KEY, proposalId); } catch { /* the waiting drafts open instead */ }
  }
  dispatch({ type: 'SET_MAIN_VIEW', view: 'modeling' });
  const events = target.events === undefined ? (typeof window === 'undefined' ? null : window) : target.events;
  events?.dispatchEvent(new Event(REVIEW_DRAFTS_EVENT));
}

/** The proposal handed to Modeling, taken once: the next opening of Modeling does not open it again. */
export function takeProposalHandoff(storage: HandoffStorage | null = sessionStorageOrNull()): string | null {
  try {
    const proposalId = storage?.getItem(PROPOSAL_HANDOFF_KEY) ?? null;
    if (proposalId) storage?.removeItem(PROPOSAL_HANDOFF_KEY);
    return proposalId;
  } catch {
    return null;
  }
}
