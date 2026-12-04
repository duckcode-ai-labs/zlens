/**
 * WHICH SERIES PROGRAM A QUESTION ASKS FOR (advanced analytics, Phase 2).
 *
 * Only a host with the new answers on reads this (the host's `advancedAnalytics`
 * option; ZLens sets it in both versions unless a test turns it off); without
 * it Ask declines a forecast as before.
 *
 * - `forecast`: "What will revenue be next month?", "What does next quarter
 *   look like?", "Forecast orders for the next 3 months". A metric's own
 *   future, answered by the forecast program with its backtested range.
 * - `unusual`: "Is this unusual?", "Was November revenue out of line?".
 *   A value against the range its own history expects.
 * - `since_when`: "Since when has revenue been lower?", "When did orders
 *   start falling?". The latest level shift in the series.
 * - `none`: everything else, answered as before.
 *
 * A prediction about which customers or items will do something ("which
 * customers will churn next month") is not a series: it stays `none` and keeps
 * the refusal it always had. So does a recommendation ("should we invest next
 * quarter?").
 *
 * Words decide, never a model: the same question always routes the same way.
 */
import type { Grain } from './intent.js';
import { normalizeVocabularyText } from './vocabulary.js';

export type SeriesQuestionKind = 'forecast' | 'unusual' | 'since_when' | 'none';

export interface SeriesQuestionV1 {
  kind: SeriesQuestionKind;
  /** The words that decided it. */
  matched?: string;
  /** A forecast: the grain the words name ("next quarter" is a quarter). */
  grain?: Grain;
  /** A forecast: how many periods ahead the words ask for ("the next 3 months" is 3). */
  horizon?: number;
  /** A range level the words ask for ("a 95% range" is 0.95). */
  level?: number;
}

const UNIT_GRAIN: Record<string, Grain> = {
  day: 'day', days: 'day', week: 'week', weeks: 'week', month: 'month', months: 'month',
  quarter: 'quarter', quarters: 'quarter', year: 'year', years: 'year',
};
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const UNIT = '(days?|weeks?|months?|quarters?|years?)';

/** A prediction about which people or items will do something: not a series of one metric. */
const ENTITY_PREDICTION: RegExp[] = [
  /\b(?:which|who|whom|whose)\b.*\b(?:will|likely|going to|predict\w*|forecast\w*|next)\b/,
  /\b(?:likely to|likelihood|probability of|chances? (?:of|to|that))\b/,
  /\bwill (?:churn|leave|buy|win|lose|score|get|cancel|renew|default|convert)\b/,
];

/** A recommendation or a decision is not a forecast. */
const DECISION_WORDS = /\b(?:should|recommend|recommendation|decide|decision|invest|investment)\b/;

const FORECAST_PATTERNS: RegExp[] = [
  /\bforecast(?:s|ed|ing)?\b/,
  /\bpredict(?:s|ed|ion|ions)?\b/,
  /\bprojected\b|\bprojections?\b/,
  /\bwhat (?:s|is) next\b/,
  /\bwhat comes next\b/,
  /\bwhat (?:will|would) [a-z0-9 ]{0,60}?\b(?:be|look like|come in at|land at|end at|end up at)\b/,
  /\bhow (?:much|many) [a-z0-9 ]{0,40}?\bwill\b/,
  /\bwhat does (?:the )?(?:next|coming) [a-z0-9 ]{0,20}?look like\b/,
  /\b(?:is|are) [a-z0-9 ]{1,60}? going to be\b/,
  new RegExp(`\\b(?:next|coming|upcoming|following) (?:(?:\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')}) )?${UNIT}\\b`),
  /\bexpect(?:ed)?\b.*\b(?:next|coming)\b/,
  /\btomorrow\b/,
];

const UNUSUAL_PATTERNS: RegExp[] = [
  /\b(?:unusual|unusually|abnormal|anomal(?:y|ies|ous)|outliers?|atypical|out of the ordinary|out of line)\b/,
  /\bis (?:this|that|it) (?:normal|typical|expected)\b/,
  /\b(?:normal|typical|expected|usual) range\b/,
  /\bwithin (?:the )?(?:normal|expected|usual|typical) range\b/,
];

const SINCE_WHEN_PATTERNS: RegExp[] = [
  /\bsince when\b/,
  /\bwhen did [a-z0-9 ]{0,60}?\b(?:start|starts|begin|began|change|shift|drop|fall|rise|jump|go up|go down|increase|decrease|decline|turn|level off|flatten)\b/,
  /\bwhen (?:was|is|did) the (?:shift|break|change|step)\b/,
  /\b(?:level shift|step change|change point|changepoint|structural break)\b/,
];

const firstMatch = (patterns: RegExp[], text: string) => {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return undefined;
};

/** The grain and horizon a forecast's words name; nothing when they name none. */
function forecastSpan(text: string): Pick<SeriesQuestionV1, 'grain' | 'horizon'> {
  const counted = new RegExp(`\\b(?:next|coming|upcoming|following) (\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')}) ${UNIT}\\b`).exec(text);
  if (counted) {
    const count = /^\d+$/.test(counted[1]!) ? Number(counted[1]) : NUMBER_WORDS[counted[1]!]!;
    const grain = UNIT_GRAIN[counted[2]!]!;
    return count >= 1 ? { grain, horizon: count } : { grain };
  }
  const single = new RegExp(`\\b(?:next|coming|upcoming|following|this) ${UNIT}\\b`).exec(text);
  if (single) return { grain: UNIT_GRAIN[single[1]!]!, horizon: 1 };
  if (/\btomorrow\b/.test(text)) return { grain: 'day', horizon: 1 };
  return {};
}

/** A range level the words ask for: "a 95% range", "90 percent interval". Only levels the forecast offers. */
function rangeLevel(question: string): number | undefined {
  const match = /\b(\d{2})(?:\.\d+)?\s*(?:%|percent)\s*(?:range|interval|confidence|band|sure)\b/i.exec(question);
  if (!match) return undefined;
  const level = Number(match[1]) / 100;
  return level >= 0.5 && level <= 0.99 ? level : undefined;
}

export function classifySeriesQuestion(question: string): SeriesQuestionV1 {
  const text = normalizeVocabularyText(question);
  if (!text) return { kind: 'none' };
  if (DECISION_WORDS.test(text)) return { kind: 'none' };
  const level = rangeLevel(question);
  const since = firstMatch(SINCE_WHEN_PATTERNS, text);
  if (since) return { kind: 'since_when', matched: since };
  const unusual = firstMatch(UNUSUAL_PATTERNS, text);
  if (unusual) return { kind: 'unusual', matched: unusual, ...(level ? { level } : {}) };
  const forecast = firstMatch(FORECAST_PATTERNS, text);
  if (forecast) {
    if (ENTITY_PREDICTION.some((pattern) => pattern.test(text))) return { kind: 'none' };
    return { kind: 'forecast', matched: forecast, ...forecastSpan(text), ...(level ? { level } : {}) };
  }
  return { kind: 'none' };
}
