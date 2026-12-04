/**
 * WHICH ANALYSIS A QUESTION ASKS FOR (advanced analytics, Phase 1).
 *
 * Only a host with the new answers on reads this (the host's `advancedAnalytics`
 * option; ZLens sets it in both versions unless a test turns it off); without
 * it Ask declines "why" and offers Research, as before.
 *
 * - `where_changed`: "Why did revenue fall in November?", "What drove the
 *   drop?". The data can show exactly where a change sits, so the answer is the
 *   Research breakdown, labeled "Exact breakdown": where the change is, not
 *   what caused it.
 * - `cause`: "Did the price rise cause churn?", "What is the impact of the
 *   promotion on sales?". A named cause cannot be proven from recorded data:
 *   Not in this data, with what the data would need.
 * - `what_if`: "What happens to churn if we raise prices 10%?". Same.
 * - `none`: everything else, answered as before.
 *
 * Words decide, never a model: the classification is deterministic and the
 * same question always routes the same way.
 */
import { normalizeVocabularyText } from './vocabulary.js';
import { predictiveOperatorsIn } from './resolve-intent.js';

export type AnalysisQuestionKind = 'where_changed' | 'cause' | 'what_if' | 'none';

export interface AnalysisQuestionV1 {
  kind: AnalysisQuestionKind;
  /** The words that decided it. */
  matched?: string;
  /** For `cause` and `what_if`: one line on what the data would need. */
  need?: string;
  /** For `cause` and `what_if`: what ZLens can show instead. */
  instead?: string;
}

/** What the data would need to show a cause. */
export const CAUSE_NEED = 'To show a cause, the data would need a controlled test, such as an experiment where only some customers got the change.';
/** What the data would need to say what a price change would do. */
export const PRICE_WHAT_IF_NEED = 'To say what a price change would do, the data would need a price test: some customers or periods at the new price and others at the old one.';
/** What the data would need to say what any other change would do. */
export const WHAT_IF_NEED = 'To say what a change would do, the data would need a test where some customers or periods had the change and others did not.';
export const CAUSE_INSTEAD = 'ZLens can show where a change is instead: ask why the number changed.';
export const WHAT_IF_INSTEAD = 'ZLens can show how the numbers moved in the past instead, as a pattern, not a prediction.';

/** "What happens if we raise prices?", "If we cut the price, would orders go up?" */
const WHAT_IF_PATTERNS: RegExp[] = [
  /\bwhat if\b/,
  /\bwhat (?:would|will|could) happen\b/,
  /\bwhat happens\b.*\bif\b/,
  /\bif we (?:raise|raised|lower|lowered|cut|increase|increased|decrease|decreased|change|changed|drop|dropped|double|doubled|halve|halved|add|added|remove|removed|stop|stopped|launch|launched|introduce|introduced)\b/,
  /\bwould\b.*\bif we\b/,
  /\bhow (?:would|will|much would|much will)\b.*\bif\b/,
];

/** A question that names a candidate cause and asks whether it is one. */
const CAUSE_PATTERNS: RegExp[] = [
  /\b(?:did|does|do|can|could|will|would) (?:the |a |an |our |this |that )?[a-z0-9 ]{1,60}? (?:cause|caused|affect|affected|impact|impacted|hurt|drive|drove)\b/,
  /\b(?:is|was|were|are) (?:the |a |an |our |this |that )?[a-z0-9 ]{1,60}? (?:causing|caused by|responsible for|to blame|the cause)\b/,
  /\b(?:causal )?(?:effect|impact|influence) of\b/,
  /\bwas it (?:because|due)\b/,
  /\b(?:because|due) (?:of|to) (?:the |a |an |our |this |that )?[a-z0-9 ]{1,60}$/,
  /\bhow much did\b.*\b(?:affect|impact|hurt|help|lift|boost|reduce)\b/,
  /\battribut(?:able|ed) to\b/,
];

/** A question about why a number is what it is, or where its change sits. */
const WHERE_CHANGED_PATTERNS: RegExp[] = [
  /\bwhy\b/,
  /\bwhat (?:drove|drives|is driving|was driving|caused|causes|explains|explained|changed|happened to|is behind|was behind|contributed to)\b/,
  /\bwhat(?: s| is| was) behind\b/,
  /\bwhere did\b.*\b(?:drop|fall|rise|go|come from|decline|increase|decrease|growth|change)\b/,
  /\b(?:drivers?|reasons?) (?:of|for|behind)\b/,
  /\bexplain (?:the |this |that |our )?(?:drop|fall|rise|increase|decrease|change|decline|spike|dip|jump|growth|gap)\b/,
  /\bbreak (?:down )?(?:the )?(?:drop|fall|rise|increase|decrease|change|decline)\b/,
];

/** A recommendation or a decision is not a measurement and not a breakdown. */
const DECISION_WORDS = /\b(?:should|recommend|recommendation|decide|decision|invest|investment)\b/;

const firstMatch = (patterns: RegExp[], text: string) => {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return undefined;
};

export function classifyAnalysisQuestion(question: string): AnalysisQuestionV1 {
  const text = normalizeVocabularyText(question).replace(/\s+/g, ' ').trim();
  if (!text) return { kind: 'none' };
  const whatIf = firstMatch(WHAT_IF_PATTERNS, text);
  if (whatIf) {
    const price = /\bpric(?:e|es|ed|ing)\b/.test(text);
    return { kind: 'what_if', matched: whatIf, need: price ? PRICE_WHAT_IF_NEED : WHAT_IF_NEED, instead: WHAT_IF_INSTEAD };
  }
  const cause = firstMatch(CAUSE_PATTERNS, text);
  if (cause) return { kind: 'cause', matched: cause, need: CAUSE_NEED, instead: CAUSE_INSTEAD };
  // A forecast or a recommendation stays on the path it always took.
  if (predictiveOperatorsIn(question).length || DECISION_WORDS.test(text)) return { kind: 'none' };
  const where = firstMatch(WHERE_CHANGED_PATTERNS, text);
  if (where) return { kind: 'where_changed', matched: where };
  return { kind: 'none' };
}

/** The answer to a question Ask cannot compute from recorded data, in plain words. */
export function notInThisDataText(classified: AnalysisQuestionV1): string | undefined {
  if (classified.kind !== 'cause' && classified.kind !== 'what_if') return undefined;
  const asks = classified.kind === 'cause' ? 'This asks whether one thing caused another.' : 'This asks what would happen after a change.';
  return [asks, classified.need, classified.instead].filter(Boolean).join(' ');
}
