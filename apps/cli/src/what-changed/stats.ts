/**
 * The arithmetic "What changed since your last visit" needs to correct for
 * how many numbers it checks at once (advanced analytics, the ZLens app for
 * Snowflake only).
 *
 * Every check here comes from an engine that already states a range at a
 * level (the "unusual" range, a forecast's range). A value's distance outside
 * that range, measured in the range's own spread, is turned into a two-sided
 * p-value under the normal curve the range was built with; the
 * Benjamini-Hochberg step-up then keeps the share of false alarms among the
 * numbers that stand out at or under the stated rate.
 *
 * With one number checked, "stands out" is exactly "outside its 99% range":
 * the correction only bites when several numbers are checked together.
 *
 * Pure: no I/O.
 */

/**
 * The inverse of the standard normal distribution (Acklam's rational
 * approximation, relative error under 1.2e-9).
 */
export function normalQuantile(probability: number): number {
  if (!(probability > 0 && probability < 1)) {
    if (probability === 0) return Number.NEGATIVE_INFINITY;
    if (probability === 1) return Number.POSITIVE_INFINITY;
    return Number.NaN;
  }
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (probability < low) {
    const q = Math.sqrt(-2 * Math.log(probability));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (probability > 1 - low) return -normalQuantile(1 - probability);
  const q = probability - 0.5;
  const r = q * q;
  return (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q
    / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** The z a two-sided range at `level` spans on each side of its centre (1.96 for 95%). */
export function twoSidedZ(level: number): number {
  return normalQuantile(0.5 + level / 2);
}

/** The complementary error function (Numerical Recipes' Chebyshev fit, error under 1.2e-7). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418
    + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

/** The two-sided p-value of a standard normal score: how often chance alone lands at least this far out. */
export function twoSidedNormalP(score: number): number {
  if (!Number.isFinite(score)) return Number.isNaN(score) ? 1 : 0;
  return Math.min(1, Math.max(0, erfc(Math.abs(score) / Math.SQRT2)));
}

/**
 * How far `value` sits from the centre of a two-sided range at `level`, in
 * the spread the range was built with: |value - centre| / (half-width / z).
 * Undefined when the range has no width.
 */
export function scoreAgainstRange(value: number, range: { centre: number; halfWidth: number; level: number }): number | undefined {
  if (!(range.halfWidth > 0) || !Number.isFinite(value) || !Number.isFinite(range.centre)) return undefined;
  const z = twoSidedZ(range.level);
  if (!(z > 0)) return undefined;
  return Math.abs(value - range.centre) / (range.halfWidth / z);
}

export interface BenjaminiHochbergResult {
  /** q-values, in input order. */
  qValues: number[];
  /** Which pass at the stated rate, in input order. */
  passed: boolean[];
  count: number;
}

/**
 * The Benjamini-Hochberg step-up: sort the m p-values, find the largest k with
 * p(k) <= (k / m) x rate, and pass the k smallest. Reported as q-values (a
 * test passes when its q-value is at most the rate). The same procedure the
 * pattern scan uses for segments; kept here because that scan is not part of
 * the package's public entry.
 */
export function benjaminiHochberg(pValues: readonly number[], rate: number): BenjaminiHochbergResult {
  const m = pValues.length;
  const order = pValues.map((p, index) => ({ p, index })).sort((left, right) => left.p - right.p || left.index - right.index);
  const qValues = new Array<number>(m).fill(1);
  let running = 1;
  for (let rank = m; rank >= 1; rank -= 1) {
    const { p, index } = order[rank - 1]!;
    running = Math.min(running, (p * m) / rank);
    qValues[index] = Math.min(1, running);
  }
  const passed = qValues.map((q) => q <= rate);
  return { qValues, passed, count: passed.filter(Boolean).length };
}
