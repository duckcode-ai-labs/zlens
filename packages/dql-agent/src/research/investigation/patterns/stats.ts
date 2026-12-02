/**
 * THE ARITHMETIC OF A RATE IN A SEGMENT AGAINST EVERYONE ELSE. Each segment is
 * a 2 x 2 table of counts: events and rows inside it, events and rows outside.
 * From it: the ratio of the two rates with Katz's 95% range, an exact
 * two-sided p-value (Fisher's test, which never understates how often chance
 * alone would give a table this lopsided), the Benjamini-Hochberg correction
 * for scanning many segments, Cramer's V between two dimensions, and the
 * Mantel-Haenszel ratio inside the levels of another dimension. Pure
 * functions on whole counts; no randomness.
 */
import { FISHER_RELATIVE_TOLERANCE, NORMAL_Z_95 } from './thresholds.js';

const LOG_FACTORIAL_TABLE_SIZE = 1024;
const LOG_FACTORIAL_TABLE: number[] = (() => {
  const table = [0];
  for (let n = 1; n < LOG_FACTORIAL_TABLE_SIZE; n += 1) table.push(table[n - 1]! + Math.log(n));
  return table;
})();
const HALF_LOG_TWO_PI = 0.5 * Math.log(2 * Math.PI);

/** ln(n!) for a whole n >= 0: a table below 1,024, Stirling's series (to 1/n^5) above, accurate to float precision. */
export function logFactorial(n: number): number {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`logFactorial needs a whole number at least 0, got ${n}`);
  if (n < LOG_FACTORIAL_TABLE_SIZE) return LOG_FACTORIAL_TABLE[n]!;
  const inverse = 1 / n;
  const inverseSquared = inverse * inverse;
  return n * Math.log(n) - n + HALF_LOG_TWO_PI + 0.5 * Math.log(n)
    + inverse * (1 / 12 - inverseSquared * (1 / 360 - inverseSquared / 1260));
}

/** ln(n choose k). */
export function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/** One segment against everyone else: events and rows inside, events and rows outside. */
export interface TwoByTwoV1 {
  /** Events inside the segment. */
  events: number;
  /** Rows inside the segment. */
  rows: number;
  /** Events outside it. */
  otherEvents: number;
  /** Rows outside it. */
  otherRows: number;
}

/**
 * Fisher's exact test, two-sided: the chance, with the total rows and events
 * fixed and nothing to tell the segment apart, of a table as unlikely as the
 * one seen or less likely (the sum of every table whose probability is at most
 * the observed one's, as R's `fisher.test` and SciPy compute it). Exact, so it
 * never understates that chance, however few the events.
 */
export function fisherExactTwoSided(table: TwoByTwoV1): number {
  const { events: x, rows: n } = table;
  const total = table.rows + table.otherRows;
  const successes = table.events + table.otherEvents;
  const failures = total - successes;
  const low = Math.max(0, n - failures);
  const high = Math.min(n, successes);
  if (high <= low) return 1;
  const logNormalizer = logChoose(total, n);
  const logPmf = (k: number) => logChoose(successes, k) + logChoose(failures, n - k) - logNormalizer;
  /** P(k + 1) / P(k). */
  const up = (k: number) => ((successes - k) * (n - k)) / ((k + 1) * (failures - n + k + 1));
  const threshold = logPmf(x) + Math.log1p(FISHER_RELATIVE_TOLERANCE);
  const mode = Math.min(high, Math.max(low, Math.floor(((n + 1) * (successes + 1)) / (total + 2))));
  // The probabilities rise to the mode and fall after it, so the tables at
  // most as likely as the one seen are a run at each end of the range.
  let left = low - 1;
  if (logPmf(low) <= threshold) {
    let lo = low;
    let hi = mode;
    while (lo < hi) {
      const middle = Math.ceil((lo + hi) / 2);
      if (logPmf(middle) <= threshold) lo = middle; else hi = middle - 1;
    }
    left = lo;
  }
  let right = high + 1;
  if (logPmf(high) <= threshold) {
    let lo = Math.max(mode, left + 1);
    let hi = high;
    while (lo < hi) {
      const middle = Math.floor((lo + hi) / 2);
      if (logPmf(middle) <= threshold) hi = middle; else lo = middle + 1;
    }
    right = lo;
  }
  if (left >= right - 1) return 1;
  let p = 0;
  if (left >= low) {
    // Sum P(left), P(left - 1), ... relative to P(left), until the terms no longer count.
    let term = 1;
    let sum = 1;
    for (let k = left; k > low; k -= 1) {
      term /= up(k - 1);
      sum += term;
      if (term < sum * 1e-17) break;
    }
    p += Math.exp(logPmf(left) + Math.log(sum));
  }
  if (right <= high) {
    let term = 1;
    let sum = 1;
    for (let k = right; k < high; k += 1) {
      term *= up(k);
      sum += term;
      if (term < sum * 1e-17) break;
    }
    p += Math.exp(logPmf(right) + Math.log(sum));
  }
  return Math.min(1, p);
}

export interface RateRatioV1 {
  rate: number;
  otherRate: number;
  /** rate / otherRate. */
  ratio: number;
  /** Katz's range for the ratio at the stated level. */
  low: number;
  high: number;
  /** Standard error of ln(ratio). */
  logStandardError: number;
  /** rate - otherRate, as a fraction (0.044 is 4.4 points). */
  difference: number;
  /** Events beyond what the segment would hold at everyone else's rate: events - rows x otherRate. */
  excessEvents: number;
}

/**
 * The segment's rate over everyone else's, with Katz's range:
 * exp(ln ratio +/- z x sqrt(1/a - 1/n1 + 1/c - 1/n0)). Undefined when either
 * side has no events (the ratio or its range is then not a number).
 */
export function rateRatio(table: TwoByTwoV1, z = NORMAL_Z_95): RateRatioV1 | undefined {
  const { events: a, rows: n1, otherEvents: c, otherRows: n0 } = table;
  if (a <= 0 || c <= 0 || n1 <= 0 || n0 <= 0) return undefined;
  const rate = a / n1;
  const otherRate = c / n0;
  const ratio = rate / otherRate;
  const logStandardError = Math.sqrt(Math.max(0, 1 / a - 1 / n1 + 1 / c - 1 / n0));
  const logRatio = Math.log(ratio);
  return {
    rate, otherRate, ratio,
    low: Math.exp(logRatio - z * logStandardError),
    high: Math.exp(logRatio + z * logStandardError),
    logStandardError,
    difference: rate - otherRate,
    excessEvents: a - n1 * otherRate,
  };
}

export interface BenjaminiHochbergV1 {
  /** Each p-value adjusted for the number tested (the BH q-value), in input order. */
  qValues: number[];
  /** Which pass at the stated false discovery rate, in input order. */
  passed: boolean[];
  /** How many pass. */
  count: number;
}

/**
 * The Benjamini-Hochberg step-up procedure: sort the m p-values, find the
 * largest k with p(k) <= (k / m) x rate, and pass the k smallest. Reported as
 * q-values: q(i) = min over j >= i of p(j) x m / j, capped at 1; a test passes
 * when its q-value is at most the rate, which passes exactly the same tests.
 * It keeps the expected share of false findings among those passed at or
 * under the rate when the tests are independent or positively related.
 */
export function benjaminiHochberg(pValues: readonly number[], rate: number): BenjaminiHochbergV1 {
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

/**
 * Cramer's V of a table of counts (rows of one dimension's members by
 * columns of another's): 0 when the two are unrelated, 1 when each member of
 * one goes with exactly one member of the other. Empty rows and columns are
 * left out.
 */
export function cramersV(table: ReadonlyArray<ReadonlyArray<number>>): number {
  const rowTotals = table.map((row) => row.reduce((sum, value) => sum + value, 0));
  const columns = table.reduce((most, row) => Math.max(most, row.length), 0);
  const columnTotals = Array.from({ length: columns }, (_, column) => table.reduce((sum, row) => sum + (row[column] ?? 0), 0));
  const total = rowTotals.reduce((sum, value) => sum + value, 0);
  const usedRows = rowTotals.filter((value) => value > 0).length;
  const usedColumns = columnTotals.filter((value) => value > 0).length;
  const smaller = Math.min(usedRows, usedColumns);
  if (total <= 0 || smaller < 2) return 0;
  let chiSquare = 0;
  table.forEach((row, r) => {
    if (rowTotals[r]! <= 0) return;
    for (let column = 0; column < columns; column += 1) {
      if (columnTotals[column]! <= 0) continue;
      const expected = (rowTotals[r]! * columnTotals[column]!) / total;
      const observed = row[column] ?? 0;
      chiSquare += ((observed - expected) ** 2) / expected;
    }
  });
  return Math.min(1, Math.sqrt(chiSquare / (total * (smaller - 1))));
}

/**
 * The complementary error function, erfc(x) = 1 - erf(x), by the Chebyshev
 * fit of Numerical Recipes (`erfcc`, relative error under 1.2e-7 everywhere).
 */
export function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806
    + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

/** The two-sided p-value of a standard normal score. */
export function normalTwoSidedP(z: number): number {
  return Math.min(1, erfc(Math.abs(z) / Math.SQRT2));
}

/** The four cells of two dimensions' members a and b: rows and events where both hold, only a, only b, neither. */
export interface FourCellsV1 {
  both: { rows: number; events: number };
  onlyFirst: { rows: number; events: number };
  onlySecond: { rows: number; events: number };
  neither: { rows: number; events: number };
}

export interface InteractionTestV1 {
  /** b's ratio inside a: rate(a and b) / rate(a, not b). */
  ratioInside: number;
  /** b's ratio outside a: rate(not a, b) / rate(neither). */
  ratioOutside: number;
  /** ratioInside / ratioOutside: 1 when the pair holds nothing beyond its two members. */
  ratioOfRatios: number;
  z: number;
  pValue: number;
}

/**
 * Whether a pair holds more than its two members do apart: the ratio of
 * ratios, tested on the log scale with Katz's variances (a Wald test). 0.5 is
 * added to every cell's events and non-events when any cell has no events
 * (Haldane). Undefined when a cell has no rows.
 */
export function interactionTest(cells: FourCellsV1): InteractionTestV1 | undefined {
  const all = [cells.both, cells.onlyFirst, cells.onlySecond, cells.neither];
  if (all.some((cell) => cell.rows <= 0)) return undefined;
  const corrected = all.some((cell) => cell.events <= 0)
    ? all.map((cell) => ({ rows: cell.rows + 1, events: cell.events + 0.5 }))
    : all;
  const [both, onlyFirst, onlySecond, neither] = corrected as [FourCellsV1['both'], FourCellsV1['both'], FourCellsV1['both'], FourCellsV1['both']];
  const rate = (cell: { rows: number; events: number }) => cell.events / cell.rows;
  const variance = (cell: { rows: number; events: number }) => 1 / cell.events - 1 / cell.rows;
  const ratioInside = rate(both) / rate(onlyFirst);
  const ratioOutside = rate(onlySecond) / rate(neither);
  const ratioOfRatios = ratioInside / ratioOutside;
  const se = Math.sqrt(Math.max(0, variance(both) + variance(onlyFirst) + variance(onlySecond) + variance(neither)));
  if (!(se > 0)) return undefined;
  const z = Math.log(ratioOfRatios) / se;
  return { ratioInside, ratioOutside, ratioOfRatios, z, pValue: normalTwoSidedP(z) };
}

/**
 * The Mantel-Haenszel ratio of rates across strata (the levels of another
 * dimension): sum(a x n0 / N) / sum(c x n1 / N), each stratum's segment and
 * everyone else in that stratum. The segment's rate against everyone else's
 * with that other dimension held fixed. Strata with no rows on one side are
 * left out; undefined when nothing is left or the ratio has no value.
 */
export function mantelHaenszelRatio(strata: readonly TwoByTwoV1[]): number | undefined {
  let numerator = 0;
  let denominator = 0;
  for (const stratum of strata) {
    if (stratum.rows <= 0 || stratum.otherRows <= 0) continue;
    const total = stratum.rows + stratum.otherRows;
    numerator += (stratum.events * stratum.otherRows) / total;
    denominator += (stratum.otherEvents * stratum.rows) / total;
  }
  if (denominator <= 0 || numerator <= 0) return undefined;
  return numerator / denominator;
}
