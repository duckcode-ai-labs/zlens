/**
 * THE WORDS OF A PATTERN. Every sentence is built from the computed facts
 * and states each figure no more precisely than it deserves. The verbs are
 * the method's: a segment "had a rate of", "at N times the rate of others".
 * Nothing here names a cause; `patternWordingProblems` checks any wording
 * (a model's included) for the phrases that would.
 */
import { breakdownWordingProblems } from '@zlens/core';

/** A figure as the text states it, with the decimals it is stated to. */
export interface StatedFigureV1 { value: number; decimals: number }

function stated(value: number, decimals: number): StatedFigureV1 {
  const rounded = Number(value.toFixed(decimals));
  return { value: Object.is(rounded, -0) ? 0 : rounded, decimals };
}

/** Significant digits to decimals, for a positive value. */
const decimalsFor = (value: number, significant: number) =>
  (value > 0 ? Math.max(0, Math.min(12, significant - 1 - Math.floor(Math.log10(value)))) : 0);

/** A rate (a fraction) as a percent: one decimal from 1%, two significant digits below. */
export function statedPercent(fraction: number): StatedFigureV1 {
  const pct = Math.abs(fraction * 100);
  return stated(fraction * 100, pct >= 1 || pct === 0 ? 1 : decimalsFor(pct, 2));
}

/** A difference in percentage points (a fraction), stated like a percent. */
export function statedPoints(fraction: number): StatedFigureV1 {
  return statedPercent(fraction);
}

/** A ratio to two significant digits (2.1, 0.46, 12), or three when two would read as 1. */
export function statedRatio(value: number): StatedFigureV1 {
  if (!(value > 0) || !Number.isFinite(value)) return stated(value, 2);
  const two = stated(value, decimalsFor(value, 2));
  return two.value === 1 && value !== 1 ? stated(value, decimalsFor(value, 3)) : two;
}

export function formatStated(figure: StatedFigureV1): string {
  return figure.value.toLocaleString('en-US', { minimumFractionDigits: figure.decimals, maximumFractionDigits: figure.decimals });
}

/** A set level as a percent, without trailing zeros: 0.05 is "5", 0.025 is "2.5". */
export function plainPercent(fraction: number): string {
  return String(Number((fraction * 100).toFixed(2)));
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * Phrases a pattern's wording may not contain: every cause phrase of the
 * breakdown guard (`because`, `due to`, `driven by`, `causes`, `leads to`,
 * `driver` and the rest), and the words that read as an effect. The fixed
 * sentence "not proof that one causes the other" denies a cause and is left
 * out of the check by the shared guard.
 */
const PATTERN_EFFECT_PATTERNS: ReadonlyArray<{ phrase: string; pattern: RegExp }> = [
  { phrase: 'influence', pattern: /\binfluenc(?:e|es|ed|ing|er|ers)\b/i },
  { phrase: 'impact', pattern: /\bimpact(?:s|ed|ing)?\b/i },
  { phrase: 'effect of', pattern: /\beffects?\s+of\b/i },
  { phrase: 'makes more likely', pattern: /\bmakes?\b[^.]*\bmore\s+likely\b/i },
  { phrase: 'predicts', pattern: /\bpredict(?:s|ed|ing)?\b/i },
];

export function patternWordingProblems(text: string): string[] {
  return [
    ...breakdownWordingProblems(text),
    ...PATTERN_EFFECT_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ phrase }) => phrase),
  ];
}

export function patternWordingAllowed(text: string): boolean {
  return patternWordingProblems(text).length === 0;
}
