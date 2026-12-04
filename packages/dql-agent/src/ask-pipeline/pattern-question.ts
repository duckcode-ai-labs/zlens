/**
 * WHETHER A QUESTION ASKS FOR A PATTERN (advanced analytics, wave 3): which
 * segments have a clearly different rate of an outcome. "What goes with
 * churn?", "Which customers cancel more often?", "What do churned customers
 * have in common?". The answer is the pattern scan, labelled "Pattern, not
 * proven cause".
 *
 * Only a host with the new answers on reads this (the host's `advancedAnalytics`
 * option; ZLens sets it in both versions unless a test turns it off). A question about a cause ("does the monthly plan cause churn?") or a
 * "what if" is decided first and stays Not in this data; a "why" question stays
 * the breakdown; a prediction about the future ("who will cancel next
 * quarter?") keeps the refusal it always had. Words decide, never a model.
 */
import { normalizeVocabularyText } from './vocabulary.js';

export interface PatternQuestionV1 {
  kind: 'pattern' | 'none';
  /** The words that decided it. */
  matched?: string;
}

const PATTERN_PATTERNS: RegExp[] = [
  /\bwhat (?:goes|went|go) (?:together )?with\b/,
  /\b(?:associated|correlated|correlates|linked|goes along) with\b/,
  /\bwhat do (?:the )?[a-z0-9 ]{1,40}? have in common\b/,
  /\b(?:what|which) (?:segments?|groups?|kinds? of [a-z]+|types? of [a-z]+)\b/,
  /\b(?:which|what) [a-z0-9 ]{1,40}? (?:more|less) (?:often|frequently|likely)\b/,
  /\bwho (?:[a-z]+ ){0,3}(?:more|less) (?:often|frequently|likely)\b/,
  /\b(?:which|what|who) [a-z0-9 ]{0,40}?\b(?:higher|lower) (?:[a-z]+ )?rates?\b/,
  /\bstand(?:s)? out\b.*\brate\b|\brate\b.*\bstand(?:s)? out\b/,
];

/** A prediction about what will happen is not a pattern in recorded data. */
const FUTURE_WORDS = /\b(?:will|going to|next (?:week|month|quarter|year|season)|forecast|predict\w*)\b/;

/** A recommendation or a decision is not a pattern. */
const DECISION_WORDS = /\b(?:should|recommend|recommendation|decide|decision|invest|investment)\b/;

export function classifyPatternQuestion(question: string): PatternQuestionV1 {
  const text = normalizeVocabularyText(question);
  if (!text || FUTURE_WORDS.test(text) || DECISION_WORDS.test(text)) return { kind: 'none' };
  for (const pattern of PATTERN_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return { kind: 'pattern', matched: match[0] };
  }
  return { kind: 'none' };
}
