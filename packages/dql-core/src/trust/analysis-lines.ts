/**
 * THE SECOND LABEL LINE: WHAT AN ANSWER PROVES.
 *
 * The trust label (Certified, From Metrics, AI-generated, Not in this data)
 * says who vouches for a number. An analysis answer (where a change sits, a
 * pattern, an unusual value, a forecast) carries a second line that says what
 * its method proves, with a fixed sentence that always goes with it.
 *
 * The ids and words are the advanced analytics contract (2 Dec 2026, decision
 * D2). The method and its checks choose the line; a language model never
 * chooses or raises one. Only the ZLens app for Snowflake shows these lines
 * (the server's `advancedAnalytics` switch): nothing in the standard
 * open-source version reads this module.
 *
 * Pure and dependency-free, so the page can import it as
 * `@zlens/core/trust/analysis-lines`.
 */

/** The canonical second-line ids. Do not add others without changing the contract. */
export type AnalysisLineId =
  | 'exact_breakdown'
  | 'pattern_not_cause'
  | 'unusual_vs_history'
  | 'forecast_backtested'
  | 'baseline_forecast';

export interface AnalysisLineDefinition {
  id: AnalysisLineId;
  /** The words on screen. */
  words: string;
  /**
   * The fixed sentence that always goes with the line. Absent for
   * `unusual_vs_history`, whose sentence is the expected range and how often a
   * range this wide held, written from the computed facts.
   */
  sentence?: string;
  /**
   * Other fixed sentences the contract allows for this line, by the reason that selects each one. The method's own
   * checks choose the reason; nothing else may.
   */
  alternateSentences?: Partial<Record<AnalysisLineSentenceReason, string>>;
  /** Whether an answer with this line may ever carry the word Certified (a forecast never does, D4). */
  certifiable: boolean;
}

/**
 * Why a line uses one of its alternate sentences. `model_range_did_not_hold`: a model was more accurate in the
 * backtest but its own range did not hold, so the simple baseline is shown (contract, section 2, settled 2 Dec 2026).
 * `model_range_not_checked`: a model was more accurate but too few tests could check its range (settled 3 Dec 2026).
 * The same name as `forecast-engines`' `baselineReason`.
 */
export type AnalysisLineSentenceReason = 'model_range_did_not_hold' | 'model_range_not_checked';

export const ANALYSIS_LINES: Record<AnalysisLineId, AnalysisLineDefinition> = {
  exact_breakdown: {
    id: 'exact_breakdown',
    words: 'Exact breakdown',
    sentence: 'This shows where the change is, not what caused it.',
    certifiable: true,
  },
  pattern_not_cause: {
    id: 'pattern_not_cause',
    words: 'Pattern, not proven cause',
    sentence: 'This is a pattern in the data, not proof that one causes the other.',
    certifiable: false,
  },
  unusual_vs_history: {
    id: 'unusual_vs_history',
    words: 'Unusual versus history',
    certifiable: false,
  },
  forecast_backtested: {
    id: 'forecast_backtested',
    words: 'Forecast, backtested',
    sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
    certifiable: false,
  },
  baseline_forecast: {
    id: 'baseline_forecast',
    words: 'Baseline forecast only',
    sentence: 'No model did better than "same period last season" in the test.',
    alternateSentences: {
      model_range_did_not_hold: 'A model was more accurate in the test, but its range did not hold, so this shows the simple baseline.',
      // Settled on 3 Dec 2026 (contract, section 3): too few tests to check the model's own range.
      model_range_not_checked: 'A model was more accurate in the test, but there were too few tests to check its range, so this shows the simple baseline.',
    },
    certifiable: false,
  },
};

export const ANALYSIS_LINE_ORDER: AnalysisLineId[] = [
  'exact_breakdown',
  'pattern_not_cause',
  'unusual_vs_history',
  'forecast_backtested',
  'baseline_forecast',
];

/** A line ready to show: its id, its words and its sentence. */
export interface ResolvedAnalysisLine {
  id: AnalysisLineId;
  words: string;
  sentence: string;
}

export function isAnalysisLineId(value: unknown): value is AnalysisLineId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ANALYSIS_LINES, value);
}

/**
 * The line for an id. An unknown id resolves to nothing, never to a default:
 * an answer that cannot name what it proves shows no second line. A line
 * without a fixed sentence (`unusual_vs_history`) needs the sentence from its
 * computed facts, and resolves to nothing without one. A line with alternate
 * fixed sentences keeps a sentence only when it is exactly one of them;
 * anything else reads as the line's own fixed sentence.
 */
export function resolveAnalysisLine(id: unknown, sentence?: string): ResolvedAnalysisLine | undefined {
  if (!isAnalysisLineId(id)) return undefined;
  const definition = ANALYSIS_LINES[id];
  const alternate = sentence?.trim() && Object.values(definition.alternateSentences ?? {}).includes(sentence.trim()) ? sentence.trim() : undefined;
  const text = alternate ?? definition.sentence ?? sentence?.trim();
  if (!text) return undefined;
  return { id, words: definition.words, sentence: text };
}

/** A line's fixed sentence for the reason its method's checks chose; the line's own sentence without one. */
export function analysisLineSentence(id: AnalysisLineId, reason?: AnalysisLineSentenceReason): string | undefined {
  const definition = ANALYSIS_LINES[id];
  return (reason ? definition.alternateSentences?.[reason] : undefined) ?? definition.sentence;
}

/**
 * WORDS THAT NAME A CAUSE. A breakdown says where a change is: its verbs are
 * "accounts for" and "makes up". These phrases claim why it happened, so a
 * sentence about a breakdown may not contain them. The first three are the
 * contract's; the rest say the same thing in other words.
 */
export const BREAKDOWN_CAUSE_PATTERNS: ReadonlyArray<{ phrase: string; pattern: RegExp }> = [
  { phrase: 'because of', pattern: /\bbecause\s+of\b/i },
  { phrase: 'due to', pattern: /\bdue\s+to\b/i },
  { phrase: 'driven by', pattern: /\bdriven\s+by\b/i },
  { phrase: 'because', pattern: /\bbecause\b/i },
  { phrase: 'caused', pattern: /\bcaus(?:e|ed|es|ing)\b/i },
  { phrase: 'drove', pattern: /\b(?:drove|drives|driving)\b/i },
  { phrase: 'driver', pattern: /\bdrivers?\b/i },
  { phrase: 'led to', pattern: /\b(?:led|leads|leading)\s+to\b/i },
  { phrase: 'resulted in', pattern: /\bresult(?:ed|s|ing)?\s+(?:in|from)\b/i },
  { phrase: 'as a result of', pattern: /\bas\s+a\s+result\b/i },
  { phrase: 'thanks to', pattern: /\bthanks\s+to\b/i },
  { phrase: 'owing to', pattern: /\bowing\s+to\b/i },
  { phrase: 'on account of', pattern: /\bon\s+account\s+of\b/i },
  { phrase: 'attributable to', pattern: /\battribut(?:able|ed)\s+to\b/i },
  { phrase: 'triggered', pattern: /\btrigger(?:ed|s|ing)?\b/i },
  { phrase: 'the reason', pattern: /\breasons?\s+(?:for|why|is|was)\b/i },
  { phrase: 'explains why', pattern: /\bexplains?\s+why\b/i },
];

/** The fixed sentences of every line: they may mention a cause in order to deny one. */
const FIXED_SENTENCES = ANALYSIS_LINE_ORDER
  .flatMap((id) => [ANALYSIS_LINES[id].sentence, ...Object.values(ANALYSIS_LINES[id].alternateSentences ?? {})])
  .filter((sentence): sentence is string => Boolean(sentence));

/**
 * The cause phrases a breakdown's sentence contains (none means it may be
 * shown). The fixed sentences are left out of the check: "not what caused it"
 * denies a cause. This guard is about words; the separate check that every
 * number in a sentence is a computed fact still applies.
 */
export function breakdownWordingProblems(text: string): string[] {
  let rest = text;
  for (const sentence of FIXED_SENTENCES) rest = rest.split(sentence).join(' ');
  return BREAKDOWN_CAUSE_PATTERNS.filter(({ pattern }) => pattern.test(rest)).map(({ phrase }) => phrase);
}

/** Whether a breakdown's sentence names no cause. */
export function breakdownWordingAllowed(text: string): boolean {
  return breakdownWordingProblems(text).length === 0;
}
