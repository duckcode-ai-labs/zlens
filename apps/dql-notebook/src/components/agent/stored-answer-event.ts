/**
 * A STORED ANSWER CHANGED (advanced analytics, both versions; Snowflake test 1, B3).
 *
 * Approving a breakdown or forecast recipe, or signing a finding, is kept on the stored answer by the server. The
 * action under the answer says so with this event; the conversation showing that answer takes the server's copy of
 * it, so the saved chat holds the approval too and a reload draws it at once. The server stays the source of truth:
 * the event carries only the answer's id.
 */
export const STORED_ANSWER_CHANGED_EVENT = 'dql:stored-answer-changed';

export function announceStoredAnswerChanged(runId: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(STORED_ANSWER_CHANGED_EVENT, { detail: { runId } }));
}

/** The answer an event names, or undefined for anything else. */
export function storedAnswerChangedRunId(event: Event): string | undefined {
  const detail = (event as CustomEvent<unknown>).detail;
  const runId = detail && typeof detail === 'object' ? (detail as { runId?: unknown }).runId : undefined;
  return typeof runId === 'string' && runId ? runId : undefined;
}
