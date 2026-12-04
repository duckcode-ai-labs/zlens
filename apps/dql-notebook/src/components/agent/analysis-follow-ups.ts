import type { AgentRun, AgentRunRequestedMode } from '../../api/client';

/**
 * THE FOLLOW-UPS AN ANSWERED NUMBER OFFERS (advanced analytics, the new answers; both versions since 4 Dec 2026).
 *
 * The server offers them as next actions, only with its gate for the new answers on (`analysisAnswers`) and only on
 * an answered number with a time field (apps/cli/src/advanced-analytics-ask.ts, ANALYSIS_FOLLOW_UPS); with the
 * server's test override off its answers carry none, so nothing here shows. Each one asks its question about that answer, in the same thread, starting from the
 * answer itself: "Why did it change?" (the breakdown), "Is this unusual?" (the value against its own history) and
 * "What's next?" (the forecast), under the same ids as the server's list.
 */
export const ANALYSIS_FOLLOW_UP_QUESTIONS: Readonly<Record<string, { question: string; mode: AgentRunRequestedMode }>> = {
  'why-did-it-change': { question: 'Why did it change?', mode: 'research' },
  'is-this-unusual': { question: 'Is this unusual?', mode: 'research' },
  'whats-next': { question: "What's next?", mode: 'research' },
};

/** The analysis follow-ups a run offers, in the server's order. */
export function analysisFollowUpsOf(run: Pick<AgentRun, 'nextActions'>): AgentRun['nextActions'] {
  return (run.nextActions ?? []).filter((action) => Object.prototype.hasOwnProperty.call(ANALYSIS_FOLLOW_UP_QUESTIONS, action.id));
}
