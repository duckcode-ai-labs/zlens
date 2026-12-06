/**
 * SMALL, EXACT-AS-FLOATS STATISTICS. Medians, the median absolute deviation,
 * the empirical quantile a backtest range is cut at, and the rounding that
 * keeps a figure no more precise than its range.
 */

/** The constant that turns a median absolute deviation into a standard deviation under normal noise. */
export const MAD_TO_SD = 1.4826;

export function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

export function mean(values: readonly number[]): number {
  return values.length ? sum(values) / values.length : Number.NaN;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Median absolute deviation from the median. */
export function medianAbsoluteDeviation(values: readonly number[]): number {
  const center = median(values);
  return median(values.map((value) => Math.abs(value - center)));
}

/**
 * The half-width of a range at `level` from past absolute errors: the
 * ceil((k + 1) * level)-th smallest of the k errors (split conformal). It is
 * exactly as wide as past errors were; undefined when k errors are too few
 * for the level (an 80% range needs 4, a 95% range 19).
 */
export function conformalHalfWidth(absoluteErrors: readonly number[], level: number): number | undefined {
  const count = absoluteErrors.length;
  const rank = Math.ceil((count + 1) * level - 1e-9);
  if (count === 0 || rank > count) return undefined;
  const sorted = [...absoluteErrors].sort((left, right) => left - right);
  return sorted[Math.max(1, rank) - 1];
}

/** The fewest past errors a range at `level` can be cut from. */
export function minErrorsForLevel(level: number): number {
  let count = 1;
  while (Math.ceil((count + 1) * level - 1e-9) > count) count += 1;
  return count;
}

/** 10 to the power of an integer, exact for the powers a figure is rounded to. */
function powerOfTen(exponent: number): number {
  return exponent >= 0 ? 10 ** exponent : 1 / 10 ** -exponent;
}

/**
 * The unit a figure is stated to when its range reaches `halfWidth` either
 * side: the power of ten at or below the half-width. Plus or minus 312 is
 * stated to the nearest 100; plus or minus 0.04 to the nearest 0.01.
 * Undefined when the range has no width.
 */
export function roundingStep(halfWidth: number): number | undefined {
  if (!Number.isFinite(halfWidth) || halfWidth <= 0) return undefined;
  let exponent = Math.floor(Math.log10(halfWidth));
  if (powerOfTen(exponent + 1) <= halfWidth) exponent += 1;
  if (powerOfTen(exponent) > halfWidth) exponent -= 1;
  return powerOfTen(exponent);
}

export function decimalsOf(step: number): number {
  return step >= 1 ? 0 : Math.min(12, Math.round(-Math.log10(step)));
}

/** `value` to the nearest `step`, without float residue (4217.36 to 100 is 4200). */
export function roundTo(value: number, step: number): number {
  const rounded = Math.round(value / step) * step;
  const result = Number(rounded.toFixed(decimalsOf(step)));
  return Object.is(result, -0) ? 0 : result;
}

/** A rounded figure as the text states it: thousands separated, as many decimals as its step. */
export function formatFigure(value: number, step: number): string {
  const decimals = decimalsOf(step);
  return value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * A series that has never been below zero, such as a count or an amount. A range or an expected value stated for it
 * starts at zero, never below (`atLeastZero`). Every value the ranges were tested on was at or above zero, so the floor
 * changes no backtest count, no "held" count and no verdict: only the words.
 */
export function neverBelowZero(values: readonly number[]): boolean {
  return values.length > 0 && values.every((value) => value >= 0);
}

/** `value`, or zero when the series has never been below zero and `value` is. */
export function atLeastZero(value: number, floor: boolean): number {
  return floor && value < 0 ? 0 : value;
}

/**
 * The decimals an observed value is stated with: none for a whole number, as the table shows it (3,147 is 3,147, not
 * 3,100), and otherwise two, or more when the range's own precision is finer. An observed value is measured, not
 * estimated, so it is never rounded to its range.
 */
export function observedDecimals(value: number, rangeStep: number): number {
  if (Math.abs(value - Math.round(value)) <= 1e-9 * Math.max(1, Math.abs(value))) return 0;
  return Math.max(2, decimalsOf(rangeStep / 10));
}

/** An observed value as the text states it, and as its fact holds it. */
export function observedFigure(value: number, rangeStep: number): { value: number; text: string } {
  const decimals = observedDecimals(value, rangeStep);
  const shown = fixed(value, decimals);
  return { value: shown, text: shown.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) };
}

/** A figure the text states without a range: to `decimals` places. */
export function fixed(value: number, decimals: number): number {
  const result = Number(value.toFixed(decimals));
  return Object.is(result, -0) ? 0 : result;
}

/** "a" or "an" before a percent as it is read aloud: an 80% range, an 85% range, a 95% range. */
export function percentArticle(percent: number): 'a' | 'an' {
  return /^(8|11|18)(?!\d{2})/.test(String(Math.abs(percent))) ? 'an' : 'a';
}

/**
 * Two-sided p-value of a standard normal statistic: the chance of a value at least this far from 0 either way.
 * Complementary error function by the rational approximation of Abramowitz and Stegun 7.1.26 (error below 1.5e-7).
 */
export function normalTwoSidedP(statistic: number): number {
  const x = Math.abs(statistic) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return Math.min(1, Math.max(0, poly * Math.exp(-x * x)));
}

/**
 * Which of `pValues` stand out after the Benjamini-Hochberg correction at false-finding rate `rate`: the largest k with
 * the k-th smallest p at most k / m * rate, and every p at or below it.
 */
export function benjaminiHochberg(pValues: readonly number[], rate: number): boolean[] {
  const m = pValues.length;
  const order = pValues.map((p, index) => ({ p, index })).sort((left, right) => left.p - right.p);
  let cutoff = -1;
  order.forEach((entry, rank) => { if (entry.p <= ((rank + 1) / m) * rate) cutoff = rank; });
  const kept = new Array<boolean>(m).fill(false);
  for (let rank = 0; rank <= cutoff; rank += 1) kept[order[rank]!.index] = true;
  return kept;
}
