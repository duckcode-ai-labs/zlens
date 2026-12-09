/**
 * SINCE WHEN DID THE LEVEL SHIFT. A test in the CUSUM family: fit a level, a
 * straight-line trend and the season; then, for every period a step could
 * start at, measure how much a step there would remove from the residuals
 * (the squared, standardized running sum of the residuals after that period,
 * which is the least-squares single-break test). The largest such reduction
 * is a level shift when it passes a critical value set for a 1% false-alarm
 * rate on pure noise, the step is at least the noise, and a gentle curve does
 * not fit as well as the step. The search then repeats on the periods after
 * the shift, so the answer is the latest shift.
 *
 * It names a date and a size against the noise, never a reason.
 */
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import { grainWords, historyFloor, prepareSeries, refused, withStartsAfterGap, type PreparedSeriesResult } from './prepare.js';
import { designColumns, leastSquares } from './regression.js';
import { MAD_TO_SD, conformalHalfWidth, fixed, formatFigure, median, medianAbsoluteDeviation, roundTo, roundingStep } from './stats.js';
import { SERIES_THRESHOLDS } from './thresholds.js';
import type { LevelShiftResultV1, LevelShiftV1, SeriesCheckV1, SeriesInputV1 } from './types.js';

/**
 * The value the test statistic must pass, by residual degrees of freedom: the
 * 99th percentile of its largest value over all break positions on series of
 * pure normal noise, with a level, a trend and (where the series has one) a
 * season fitted. Simulated for this module (seeded; 4,000 to 6,000 series per
 * size, 600 to 1,500 for the longest; 26 sizes from 12 to 365 points, seasons
 * of 1, 4, 7, 12 and 52) and rounded up to the largest percentile seen at or
 * above each row. Between rows the row below applies, so the value is never
 * lower than the simulation supports. Long series settle near 14.5.
 */
export const LEVEL_SHIFT_CRITICAL_VALUES: ReadonlyArray<readonly [degreesOfFreedom: number, critical: number]> = [
  [8, 26],
  [10, 22],
  [12, 21.5],
  [16, 18],
  [21, 16.7],
  [33, 15.8],
  [74, 14.7],
];

export function levelShiftCritical(degreesOfFreedom: number): number {
  let critical = LEVEL_SHIFT_CRITICAL_VALUES[0]![1];
  for (const [dof, value] of LEVEL_SHIFT_CRITICAL_VALUES) if (degreesOfFreedom >= dof) critical = value;
  return critical;
}

export interface BreakScanV1 {
  /** Index (in the scanned values) of the first point at the new level. */
  index: number;
  statistic: number;
  critical: number;
  size: number;
  noise: number;
  /** A gentle curve fits at least as well as the step. */
  curve: boolean;
  significant: boolean;
}

export type BreakScanResult = { tested: false; reason: string } | { tested: true; best?: BreakScanV1 };

/**
 * The positions a step may start at in `n` points: never in the first or last tenth (`shiftTrim`), and never closer to
 * an end than `shiftMinSegment`. A step starting before `first` or after `last` cannot be placed by the test.
 */
export function shiftPositions(n: number): { first: number; last: number } {
  const edge = Math.max(SERIES_THRESHOLDS.shiftMinSegment, Math.ceil(SERIES_THRESHOLDS.shiftTrim * n));
  return { first: edge, last: n - edge };
}

/** The single most likely break in `values`, tested. */
export function scanForBreak(values: readonly number[], seasonLength: number): BreakScanResult {
  const n = values.length;
  const seasonal = seasonLength > 1;
  if (seasonal && n < 2 * seasonLength) return { tested: false, reason: `fewer than 2 full seasons, so a shift cannot be told from the season` };
  const options = { seasonLength: seasonal ? seasonLength : 1, trend: true };
  const base = leastSquares(designColumns(n, options), values);
  const p = base.kept.length;
  const degreesOfFreedom = n - p - 1;
  if (degreesOfFreedom < SERIES_THRESHOLDS.shiftMinDegreesOfFreedom) {
    return { tested: false, reason: `${n} points leave too few to test for a shift once the level, trend and season are fitted` };
  }
  const edge = shiftPositions(n).first;
  if (edge > n - edge) return { tested: false, reason: `${n} points are too few to place a shift with ${edge} on each side` };
  // A series the level, trend and season fit exactly has no step in it.
  const scaleOfValues = values.reduce((total, value) => total + value * value, 0);
  if (base.rss <= 1e-12 * (scaleOfValues + 1)) return { tested: true };

  // Suffix sums: of the residuals, and of each orthonormal column. A step that
  // starts at k is the column s_k (0 before k, 1 from k). With Q the base
  // design's orthonormal basis, the step's own part is s_k - Q Q' s_k, so
  //   reduction in RSS = (sum of residuals from k)^2 / ((n - k) - |Q' s_k|^2).
  const residualSuffix = new Array<number>(n + 1).fill(0);
  for (let t = n - 1; t >= 0; t -= 1) residualSuffix[t] = residualSuffix[t + 1]! + base.residuals[t]!;
  const columnSuffix = base.q.map((column) => {
    const suffix = new Array<number>(n + 1).fill(0);
    for (let t = n - 1; t >= 0; t -= 1) suffix[t] = suffix[t + 1]! + column[t]!;
    return suffix;
  });
  let best: { index: number; statistic: number; size: number; rss: number } | undefined;
  for (let k = edge; k <= n - edge; k += 1) {
    let projected = 0;
    for (const suffix of columnSuffix) projected += suffix[k]! * suffix[k]!;
    const ownPart = (n - k) - projected;
    if (ownPart <= 1e-9) continue;
    const reduction = (residualSuffix[k]! * residualSuffix[k]!) / ownPart;
    const rss = Math.max(base.rss - reduction, 0);
    const statistic = rss > 0 ? reduction / (rss / degreesOfFreedom) : Number.POSITIVE_INFINITY;
    if (!best || statistic > best.statistic) best = { index: k, statistic, size: residualSuffix[k]! / ownPart, rss };
  }
  if (!best) return { tested: true };
  const noise = Math.sqrt(best.rss / degreesOfFreedom);
  const critical = levelShiftCritical(degreesOfFreedom);
  // A curve that bends the trend is the other way a series drifts off a
  // straight line: when it fits as well as the step, there is no step.
  const curveFit = leastSquares(designColumns(n, { ...options, curve: true }), values);
  const curve = curveFit.rss <= best.rss;
  const sizeInNoise = noise > 0 ? Math.abs(best.size) / noise : Number.POSITIVE_INFINITY;
  const significant = best.statistic > critical && sizeInNoise >= SERIES_THRESHOLDS.shiftMinNoiseUnits && !curve;
  return { tested: true, best: { index: best.index, statistic: best.statistic, critical, size: best.size, noise, curve, significant } };
}

/**
 * Whether the break at `index` in `values` still passes the shift test once a later step, at `laterIndex`, is fitted
 * too: the same test `scanForBreak` ran on these values (how much a step at `index` removes from the residuals against
 * the noise left, over the critical value for the degrees of freedom left; at least `shiftMinNoiseUnits` times the
 * noise; no gentle curve that fits as well), the step still going the same way.
 */
export function breakHoldsWithLaterStep(values: readonly number[], seasonLength: number, index: number, laterIndex: number, size: number): boolean {
  const n = values.length;
  const options = { seasonLength: seasonLength > 1 ? seasonLength : 1, trend: true };
  const later = Array.from({ length: n }, (_, t) => (t >= laterIndex ? 1 : 0));
  const base = leastSquares([...designColumns(n, options), later], values);
  const degreesOfFreedom = n - base.kept.length - 1;
  if (degreesOfFreedom < 1) return false;
  // As in scanForBreak: a step from `index` removes (sum of residuals from index)^2 / ((n - index) - |Q' s|^2).
  let residualsAfter = 0;
  for (let t = index; t < n; t += 1) residualsAfter += base.residuals[t]!;
  let projected = 0;
  for (const column of base.q) {
    let sum = 0;
    for (let t = index; t < n; t += 1) sum += column[t]!;
    projected += sum * sum;
  }
  const ownPart = (n - index) - projected;
  if (ownPart <= 1e-9) return false;
  const reduction = (residualsAfter * residualsAfter) / ownPart;
  const rss = Math.max(base.rss - reduction, 0);
  const statistic = rss > 0 ? reduction / (rss / degreesOfFreedom) : Number.POSITIVE_INFINITY;
  const refitted = residualsAfter / ownPart;
  const noise = Math.sqrt(rss / degreesOfFreedom);
  const sizeInNoise = noise > 0 ? Math.abs(refitted) / noise : Number.POSITIVE_INFINITY;
  const curve = leastSquares([...designColumns(n, { ...options, curve: true }), later], values).rss <= rss;
  return Math.sign(refitted) === Math.sign(size)
    && statistic > levelShiftCritical(degreesOfFreedom)
    && sizeInNoise >= SERIES_THRESHOLDS.shiftMinNoiseUnits
    && !curve;
}

export type LevelShiftSearch = { tested: false; reason: string } | { tested: true; shifts: BreakScanV1[]; lastScan?: BreakScanV1 };

export interface LevelShiftSearchOptions {
  /**
   * ONE STEP ACROSS A SEARCH'S LIMIT (B35, B39). A step in the last tenth of what a search reads cannot be placed
   * there, so its strongest break may land on or just before the last position the search can use, and the search
   * after it then finds the real step. When a break steps the same way as the one before it and lies beyond the last
   * position the earlier search could use, the earlier break is tested again on the values its search read, with the
   * later step fitted too (`breakHoldsWithLaterStep`): it is kept only if it still passes the same test, and otherwise
   * the two are one step and the earlier one is dropped. Repeated while the shift before steps the same way too.
   * A break with nothing found after it is kept, as before.
   * It only ever drops an earlier break: the latest shift never changes; only which earlier one is named (and fitted
   * for the wandering check). No critical value, trim or floor changes.
   * Off by default. On for every since-when answer: its own test at every grain (B39), and, on a long daily history,
   * the weeks and the days after a step (B35). Forecast, unusual and the wandering check's own search keep it off.
   */
  joinAtLimit?: boolean;
}

/**
 * Every shift found looking forward: the strongest break, then the strongest
 * after it, while each part after a shift still meets the floors. Indexes are
 * into `values`.
 */
export function findLevelShifts(values: readonly number[], seasonLength: number, options: LevelShiftSearchOptions = {}): LevelShiftSearch {
  const shifts: BreakScanV1[] = [];
  /** Where the search that found each shift began: it read the values from there to the end. */
  const searchedFrom: number[] = [];
  let offset = 0;
  let segment = values;
  let lastScan: BreakScanV1 | undefined;
  for (let round = 0; round < SERIES_THRESHOLDS.shiftMaxBreaks; round += 1) {
    const scan = scanForBreak(segment, seasonLength);
    if (!scan.tested) {
      if (round === 0) return { tested: false, reason: scan.reason };
      break;
    }
    if (round === 0) lastScan = scan.best;
    if (!scan.best?.significant) break;
    const index = offset + scan.best.index;
    while (options.joinAtLimit && shifts.length) {
      const previous = shifts[shifts.length - 1]!;
      const from = searchedFrom[searchedFrom.length - 1]!;
      if (Math.sign(previous.size) !== Math.sign(scan.best.size)) break;
      if (index <= from + shiftPositions(values.length - from).last) break;
      if (breakHoldsWithLaterStep(values.slice(from), seasonLength, previous.index - from, index - from, previous.size)) break;
      shifts.pop();
      searchedFrom.pop();
    }
    shifts.push({ ...scan.best, index });
    searchedFrom.push(offset);
    offset = index;
    segment = values.slice(offset);
    const floor = Math.max(SERIES_THRESHOLDS.minPoints, seasonLength > 1 ? SERIES_THRESHOLDS.minSeasons * seasonLength : 0);
    if (segment.length < floor) break;
  }
  return { tested: true, shifts, ...(lastScan ? { lastScan } : {}) };
}

/**
 * How the changes from one period to the next move together, once the level, trend and season are fitted (no steps):
 * the lag-1 correlation of the residual changes once any given steps are fitted too, each change clipped at 3 robust
 * standard deviations. Steady noise around the level gives about -0.5; a level that wanders (a random walk) gives about
 * 0, since fitting a step removes only its own jump from the changes.
 * Undefined when too few points are left to say.
 */
export function wanderingStatistic(values: readonly number[], seasonLength: number, shiftIndexes: readonly number[] = []): number | undefined {
  const n = values.length;
  const seasonal = seasonLength > 1 && n >= 2 * seasonLength;
  const columns = designColumns(n, { seasonLength: seasonal ? seasonLength : 1, trend: true });
  // A fitted step removes only its own jump from the changes: a wandering level keeps every other change.
  for (const index of shiftIndexes) if (index > 0 && index < n) columns.push(Array.from({ length: n }, (_, t) => (t >= index ? 1 : 0)));
  const fit = leastSquares(columns, values);
  if (fit.degreesOfFreedom < SERIES_THRESHOLDS.shiftMinDegreesOfFreedom) return undefined;
  const raw = fit.residuals.slice(1).map((value, index) => value - fit.residuals[index]!);
  // A step is one large change: clip every change at 3 robust standard deviations so it cannot pull the estimate.
  const limit = 3 * MAD_TO_SD * medianAbsoluteDeviation(raw);
  if (!(limit > 0)) return undefined;
  const changes = raw.map((value) => Math.max(-limit, Math.min(limit, value)));
  const centre = changes.reduce((total, value) => total + value, 0) / changes.length;
  let together = 0;
  let total = 0;
  changes.forEach((value, t) => {
    total += (value - centre) ** 2;
    if (t > 0) together += (value - centre) * (changes[t - 1]! - centre);
  });
  return total > 0 ? together / total : undefined;
}

/**
 * Whether the level wanders from period to period (a random walk) rather than holding steady, with or without a step:
 * the residual changes from one period to the next do not pull back the way steady noise does
 * (`wanderingStatistic` above SERIES_THRESHOLDS.wanderingChangeCorrelation). The shift test assumes independent noise,
 * so for a wandering series its 1% false-alarm rate does not hold, and the shifts it finds are not claimed.
 * The steps the search finds are fitted first, so a real step reads as the steady series it is.
 */
export function levelWanders(values: readonly number[], seasonLength: number, shiftIndexes: readonly number[] = []): { wanders: boolean; autocorrelation?: number } {
  // Every step the search finds: the ones listed, and any before the first of them, which it does not list.
  const indexes = new Set(shiftIndexes);
  const search = findLevelShifts(shiftIndexes.length ? values.slice(0, Math.min(...shiftIndexes)) : values, seasonLength);
  if (search.tested) for (const shift of search.shifts) indexes.add(shift.index);
  const statistic = wanderingStatistic(values, seasonLength, [...indexes]);
  return statistic === undefined ? { wanders: false } : { wanders: statistic > SERIES_THRESHOLDS.wanderingChangeCorrelation, autocorrelation: statistic };
}

/** The plain reason a wandering level gets: what could not be checked. */
export function wanderingReason(grain: Parameters<typeof grainWords>[0], autocorrelation: number | undefined): string {
  return `the level wanders from one ${grainWords(grain, 1)} to the next (its changes do not pull back as steady noise does${autocorrelation === undefined ? '' : `: ${fixed(autocorrelation, 2)}, where steady noise gives about -0.5`}), so a test for one clear change in level does not apply`;
}

/**
 * A change too recent for the shift test, which cannot place a shift in its trimmed tail: the latest periods in a row
 * that fell outside the range "same period last season" (the last value, without a season) missed by before them, all
 * on the same side. Returns the run when it is at least SERIES_THRESHOLDS.recentRunMin long.
 */
export function recentRun(values: readonly number[], seasonLength: number, level: number): { length: number; direction: 'above' | 'below' } | undefined {
  const lag = seasonLength > 1 ? seasonLength : 1;
  const errors = values.map((value, t) => (t >= lag ? value - values[t - lag]! : Number.NaN));
  const tail = Math.max(SERIES_THRESHOLDS.shiftMinSegment, Math.ceil(SERIES_THRESHOLDS.shiftTrim * values.length));
  const before = errors.slice(lag, Math.max(lag, values.length - tail)).filter((error) => Number.isFinite(error));
  const halfWidth = conformalHalfWidth(before.map(Math.abs), level);
  if (halfWidth === undefined) return undefined;
  let length = 0;
  let sign = 0;
  for (let t = values.length - 1; t >= Math.max(lag, values.length - tail); t -= 1) {
    const error = errors[t]!;
    if (!(Math.abs(error) > halfWidth)) break;
    const side = Math.sign(error);
    if (sign !== 0 && side !== sign) break;
    sign = side;
    length += 1;
  }
  return length >= SERIES_THRESHOLDS.recentRunMin ? { length, direction: sign > 0 ? 'above' : 'below' } : undefined;
}

/**
 * The typical move from one period to the next once the level, trend and
 * season are fitted: robust, so one shift or one spike does not inflate it.
 */
export function periodNoise(values: readonly number[], seasonLength: number): number | undefined {
  const seasonal = seasonLength > 1 && values.length >= 2 * seasonLength;
  const fit = leastSquares(designColumns(values.length, { seasonLength: seasonal ? seasonLength : 1, trend: true }), values);
  if (fit.degreesOfFreedom < 2) return undefined;
  const differences = fit.residuals.slice(1).map((value, index) => value - fit.residuals[index]!);
  return (MAD_TO_SD * medianAbsoluteDeviation(differences)) / Math.SQRT2;
}

function shiftView(scan: BreakScanV1, points: ReadonlyArray<{ period: string; label: string }>): LevelShiftV1 {
  const step = roundingStep(scan.noise) ?? 1;
  return {
    period: points[scan.index]!.period,
    label: points[scan.index]!.label,
    index: scan.index,
    size: scan.size,
    noise: scan.noise,
    sizeInNoise: scan.noise > 0 ? Math.abs(scan.size) / scan.noise : Number.POSITIVE_INFINITY,
    statistic: scan.statistic,
    critical: scan.critical,
    rounded: { size: roundTo(scan.size, step), noise: roundTo(scan.noise, step), step },
  };
}

/**
 * A shift in words: its direction, where it starts, and its size against the noise. `over` names longer periods the
 * figures are in, when the question was asked by a shorter one (B35): a total per week is said "per week", and the
 * noise is the week-to-week noise.
 */
export function shiftSentence(label: string, shift: LevelShiftV1, over?: { grain: 'week' | 'month'; total: boolean }): string {
  const { step } = shift.rounded;
  const per = over?.total ? ` per ${over.grain}` : '';
  const noise = over ? `typical ${over.grain}-to-${over.grain} noise` : 'typical noise';
  return `The level of ${label} shifted ${shift.size > 0 ? 'up' : 'down'} around ${shift.label}, by about ${formatFigure(Math.abs(shift.rounded.size), step)}${per}: ${fixed(shift.sizeInNoise, 1)} times the ${noise} of about ${formatFigure(shift.rounded.noise, step)}.`;
}

/**
 * WHERE A STEP FOUND OVER LONGER PERIODS STARTS (B35). A test over weeks found a step; the days read around it place
 * the day it starts: the single strongest break in `points`, when it passes the same test and starts inside `within`
 * (period starts, `to` exclusive). It names where the step starts; whether there is one was the longer periods' test.
 * Undefined when the days cannot place it.
 */
export function placeShift(points: ReadonlyArray<{ period: string; label: string; value: number }>, seasonLength: number, within: { from: string; to: string }): LevelShiftV1 | undefined {
  const scan = scanForBreak(points.map((point) => point.value), seasonLength);
  if (!scan.tested || !scan.best?.significant) return undefined;
  const period = points[scan.best.index]!.period;
  return period >= within.from && period < within.to ? shiftView(scan.best, points) : undefined;
}

/** "Since when did the level shift": the latest level shift in the series, or that none stands out. */
export function sinceWhen(input: SeriesInputV1, options: LevelShiftSearchOptions = {}): LevelShiftResultV1 {
  const prepared = prepareSeries(input);
  if (!prepared.ok) return prepared.refusal;
  // Read after the last long gap: the answer says where its history starts.
  return withStartsAfterGap(sinceWhenPrepared(prepared, options), prepared.series);
}

function sinceWhenPrepared(prepared: Extract<PreparedSeriesResult, { ok: true }>, options: LevelShiftSearchOptions): LevelShiftResultV1 {
  const { series } = prepared;
  const checks: SeriesCheckV1[] = [...prepared.checks];
  const { values, points, seasonLength, grain, label } = series;
  const floor = historyFloor(values.length, seasonLength, grain);
  checks.push(floor.check);
  if (!floor.ok) return refused('short_history', floor.message, checks);

  const noise = periodNoise(values, seasonLength);
  const typicalLevel = median(values.map(Math.abs));
  if (noise !== undefined && typicalLevel > 0 && noise > SERIES_THRESHOLDS.noisyShare * typicalLevel) {
    const ratio = fixed((noise / typicalLevel) * 100, 0);
    const reason = `the typical move from one ${grainWords(grain, 1)} to the next is ${ratio}% of the typical level (more than ${SERIES_THRESHOLDS.noisyShare * 100}%)`;
    checks.push({ id: 'noise', status: 'failed', reason });
    return refused('noisy', `${label.charAt(0).toUpperCase()}${label.slice(1)} moves so much from one ${grainWords(grain, 1)} to the next (${ratio}% of its typical level) that a shift in its level cannot be told from noise.`, checks);
  }
  checks.push({
    id: 'noise', status: 'passed',
    reason: noise === undefined || typicalLevel === 0
      ? 'the series sits around zero, so its noise is not compared with its level'
      : `the typical move from one ${grainWords(grain, 1)} to the next is ${fixed((noise / typicalLevel) * 100, 0)}% of the typical level`,
  });

  const search = findLevelShifts(values, seasonLength, options);
  if (!search.tested) {
    checks.push({ id: 'level_shift', status: 'not_run', reason: search.reason });
    return refused('short_history', `The history is too short to test for a level shift: ${search.reason}.`, checks);
  }
  // A level that wanders from period to period has no single shift to place: the test's 1% does not hold for it.
  const wandering = search.shifts.length ? levelWanders(values, seasonLength, search.shifts.map((scan) => scan.index)) : { wanders: false };
  const shifts = wandering.wanders ? [] : search.shifts.map((scan) => shiftView(scan, points));
  const latest = shifts[shifts.length - 1];
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const facts: AskNarrationFactV1[] = [{
    factId: 'f-level-shift-history', kind: 'level_shift_history',
    values: { points: values.length, seasonLength },
    details: { from: first.label, to: last.label, metric: label, ...(wandering.wanders ? { wanders: 'yes' } : {}) },
  }];
  let text: string;
  if (wandering.wanders) {
    checks.push({ id: 'level_shift', status: 'not_run', reason: wanderingReason(grain, wandering.autocorrelation) });
    text = `The level of ${label} wanders from one ${grainWords(grain, 1)} to the next over the ${values.length} ${grainWords(grain, values.length)} from ${first.label} to ${last.label}, so no single change in level can be placed.`;
  } else if (latest) {
    checks.push({
      id: 'level_shift', status: 'passed',
      reason: `a shift around ${latest.label} passes the test (${fixed(latest.statistic, 1)} against ${latest.critical}) and is ${fixed(latest.sizeInNoise, 1)} times the noise`,
    });
    shifts.forEach((shift, index) => {
      facts.push({
        factId: `f-level-shift-${index + 1}`, kind: 'level_shift',
        values: {
          size: shift.rounded.size, sizeAbs: Math.abs(shift.rounded.size), noise: shift.rounded.noise,
          sizeInNoise: fixed(shift.sizeInNoise, 1),
        },
        details: { period: shift.label, direction: shift.size > 0 ? 'up' : 'down', latest: index === shifts.length - 1 ? 'yes' : 'no' },
      });
    });
    text = shiftSentence(label, latest);
    if (shifts.length > 1) text += ` An earlier shift stood out around ${shifts[shifts.length - 2]!.label}.`;
  } else {
    const scan = search.lastScan;
    checks.push({
      id: 'level_shift', status: 'passed',
      reason: scan
        ? `the strongest candidate, around ${points[scan.index]!.label}, ${scan.curve ? 'fits no better than a gentle curve' : scan.statistic <= scan.critical ? `does not pass the test (${fixed(scan.statistic, 1)} against ${scan.critical})` : 'is smaller than the noise'}`
        : 'no position could hold a shift',
    });
    text = `No level shift stands out in ${label} over the ${values.length} ${grainWords(grain, values.length)} from ${first.label} to ${last.label}.`;
  }
  return {
    status: 'checked',
    labelLine: 'unusual_vs_history',
    ...(latest ? { shift: latest } : {}),
    shifts,
    history: { from: first.period, to: last.period, points: values.length, seasonLength },
    checks, facts, text,
  };
}
