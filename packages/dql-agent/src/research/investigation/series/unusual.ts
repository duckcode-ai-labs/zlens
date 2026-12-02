/**
 * IS THIS UNUSUAL. The value expected for a period comes from the history
 * before it: a level, a straight-line trend and the season, fitted by least
 * squares, then fitted again without the points far from the first fit, so
 * past spikes do not move the baseline. The spread is the median absolute
 * deviation of what is left, turned into a standard deviation; the range is
 * the expected value plus or minus that many, at a stated level (99% unless
 * asked). Every earlier period is checked the same way against its own
 * history, and the answer says how often a range built this way held.
 *
 * It says a value is outside the range expected from history, never why.
 */
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import { formatDay, parseDay } from '../windows.js';
import { findLevelShifts } from './level-shift.js';
import { grainWords, historyFloor, intermittency, prepareSeries, refused } from './prepare.js';
import { designColumns, designRow, leastSquares, predictRow } from './regression.js';
import { MAD_TO_SD, fixed, formatFigure, median, medianAbsoluteDeviation, roundTo, roundingStep, percentArticle } from './stats.js';
import { SERIES_THRESHOLDS, TWO_SIDED_NORMAL_Z } from './thresholds.js';
import type { SeriesCheckV1, SeriesInputV1, UnusualResultV1 } from './types.js';

export interface UnusualInputV1 extends SeriesInputV1 {
  /** The period to check; the latest when absent. The history is every period before it. */
  target?: string;
  /** The range's level, 0.99 unless asked: one of 0.8, 0.9, 0.95, 0.98, 0.99, 0.995, 0.999. */
  level?: number;
  /** A level shift a person has labelled: the history starts on this period. */
  historyFrom?: string;
}

export interface UnusualBaselineV1 {
  expected: number;
  halfWidth: number;
  /** The robust standard deviation of the history around its fit. */
  scale: number;
  /** History points the baseline read. */
  points: number;
}

/** How much history the baseline reads: 8 seasons, or 24 points without a season. */
export function unusualWindow(seasonLength: number): number {
  return seasonLength > 1 ? SERIES_THRESHOLDS.unusualHistorySeasons * seasonLength : SERIES_THRESHOLDS.unusualHistoryPointsWithoutSeason;
}

/**
 * The expected value of the period right after `history`, and the half-width
 * of the range around it. Undefined when the history repeats one value so
 * often that it has no spread.
 */
export function unusualBaseline(history: readonly number[], seasonLength: number, z: number): UnusualBaselineV1 | undefined {
  const used = history.slice(-unusualWindow(seasonLength));
  const n = used.length;
  const options = { seasonLength: seasonLength > 1 ? seasonLength : 1, trend: true };
  let fit = leastSquares(designColumns(n, options), used);
  const scaleOf = (residuals: number[], count: number, parameters: number) =>
    count - parameters > 0 ? MAD_TO_SD * medianAbsoluteDeviation(residuals) * Math.sqrt(count / (count - parameters)) : 0;
  // A spread below float residue on the values' own scale is no spread.
  const floor = 1e-9 * (median(used.map(Math.abs)) + 1);
  let scale = scaleOf(fit.residuals, n, fit.kept.length);
  if (!(scale > floor)) return undefined;
  // The second fit leaves out points far from the first, while every period
  // of the season keeps at least one point.
  const keep = used.map((_, index) => index).filter((index) => Math.abs(fit.residuals[index]!) / scale <= SERIES_THRESHOLDS.unusualTrimScore);
  const slotsKept = new Set(keep.map((index) => index % options.seasonLength));
  if (keep.length < n && slotsKept.size === options.seasonLength && keep.length - fit.kept.length >= 2) {
    const rows = keep.map((index) => designRow(index, n, options));
    const columns = rows[0]!.map((_, column) => rows.map((row) => row[column]!));
    const trimmed = leastSquares(columns, keep.map((index) => used[index]!));
    const trimmedScale = scaleOf(trimmed.residuals, keep.length, trimmed.kept.length);
    if (trimmedScale > floor) { fit = trimmed; scale = trimmedScale; }
  }
  const prediction = predictRow(fit, designRow(n, n, options));
  return { expected: prediction.value, halfWidth: z * scale * Math.sqrt(1 + prediction.leverage), scale, points: n };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Is this unusual": the value against the range expected from its history. */
export function checkUnusual(input: UnusualInputV1): UnusualResultV1 {
  const level = input.level ?? SERIES_THRESHOLDS.unusualLevel;
  const z = TWO_SIDED_NORMAL_Z[String(level)];
  if (z === undefined) {
    const offered = Object.keys(TWO_SIDED_NORMAL_Z).map((key) => `${fixed(Number(key) * 100, 1)}%`).join(', ');
    return refused('invalid_series', `A ${fixed(level * 100, 1)}% range is not offered; the levels are ${offered}.`);
  }
  const prepared = prepareSeries(input);
  if (!prepared.ok) return prepared.refusal;
  const { series } = prepared;
  const { points, values, seasonLength, grain, label } = series;
  const checks: SeriesCheckV1[] = [...prepared.checks];
  const indexOf = (period: string | undefined, what: string): number | string => {
    const day = period === undefined ? undefined : parseDay(period);
    const index = day ? points.findIndex((point) => point.period === formatDay(day)) : -1;
    return index >= 0 ? index : `the series has no ${what} period ${String(period)}`;
  };
  const targetIndex = input.target === undefined ? points.length - 1 : indexOf(input.target, 'target');
  if (typeof targetIndex === 'string') return refused('invalid_series', `${capitalize(targetIndex)}.`, checks);
  const startIndex = input.historyFrom === undefined ? 0 : indexOf(input.historyFrom, 'history start');
  if (typeof startIndex === 'string') return refused('invalid_series', `${capitalize(startIndex)}.`, checks);
  if (startIndex >= targetIndex) return refused('short_history', `The history starts on or after ${points[targetIndex]!.label}, so there is nothing to compare it with.`, checks);

  const window = unusualWindow(seasonLength);
  const historyStart = Math.max(startIndex, targetIndex - window);
  const history = values.slice(historyStart, targetIndex);
  const floor = historyFloor(history.length, seasonLength, grain);
  checks.push(floor.check);
  if (!floor.ok) return refused('short_history', floor.message, checks);
  const sparse = intermittency(history, grain);
  checks.push(sparse.check);
  if (sparse.intermittent) return refused('intermittent', sparse.message, checks);

  const search = findLevelShifts(history, seasonLength);
  if (!search.tested) {
    checks.push({ id: 'level_shift', status: 'not_run', reason: search.reason });
  } else if (search.shifts.length) {
    const shift = search.shifts[search.shifts.length - 1]!;
    const at = points[historyStart + shift.index]!;
    checks.push({ id: 'level_shift', status: 'failed', reason: `the level shifted around ${at.label}, ${fixed(Math.abs(shift.size) / shift.noise, 1)} times the noise` });
    return refused(
      'level_shift_in_history',
      `The level of ${label} shifted around ${at.label}, so the history before it no longer describes the series. Start the history on ${at.label} to compare with the ${grainWords(grain, 2)} since.`,
      checks,
    );
  } else {
    checks.push({ id: 'level_shift', status: 'passed', reason: `no level shift stands out in the ${history.length} ${grainWords(grain, history.length)} of history` });
  }

  const baseline = unusualBaseline(history, seasonLength, z);
  if (!baseline) {
    checks.push({ id: 'spread', status: 'failed', reason: 'at least half the history sits exactly on its fitted level' });
    return refused('flat_history', `The history of ${label} repeats the same value so often that no typical spread can be measured.`, checks);
  }
  checks.push({ id: 'spread', status: 'passed', reason: `the history's typical spread is measured from ${baseline.points} ${grainWords(grain, baseline.points)}` });

  // Each earlier period, checked against the history before it.
  const floorPoints = Math.max(SERIES_THRESHOLDS.minPoints, seasonLength > 1 ? SERIES_THRESHOLDS.minSeasons * seasonLength : 0);
  const firstTest = Math.max(startIndex + floorPoints, targetIndex - SERIES_THRESHOLDS.unusualMaxTests);
  let tested = 0;
  let held = 0;
  for (let index = firstTest; index < targetIndex; index += 1) {
    const past = unusualBaseline(values.slice(Math.max(startIndex, index - window), index), seasonLength, z);
    if (!past) continue;
    tested += 1;
    if (Math.abs(values[index]! - past.expected) <= past.halfWidth) held += 1;
  }
  checks.push({
    id: 'range_held',
    status: tested ? 'passed' : 'not_run',
    reason: tested ? `a range built this way held for ${held} of ${tested} earlier ${grainWords(grain, tested)}` : 'the history is too short to check earlier periods the same way',
  });

  const target = points[targetIndex]!;
  const low = baseline.expected - baseline.halfWidth;
  const high = baseline.expected + baseline.halfWidth;
  const difference = target.value - baseline.expected;
  const unusual = Math.abs(difference) > baseline.halfWidth;
  const direction = !unusual ? 'inside' : difference > 0 ? 'above' : 'below';
  const step = roundingStep(baseline.halfWidth) ?? 1;
  const rounded = { value: roundTo(baseline.expected, step), low: roundTo(low, step), high: roundTo(high, step), step };
  const actualStep = step / 10;
  const actual = roundTo(target.value, actualStep);
  const levelPct = fixed(level * 100, 1);
  const first = points[historyStart]!;
  const last = points[targetIndex - 1]!;
  const facts: AskNarrationFactV1[] = [{
    factId: 'f-unusual', kind: 'unusual_check',
    values: {
      actual, expected: rounded.value, low: rounded.low, high: rounded.high, levelPct,
      score: fixed(difference / baseline.scale, 1), scoreAbs: fixed(Math.abs(difference) / baseline.scale, 1),
      historyPoints: history.length, held, tested,
    },
    details: { period: target.label, historyFrom: first.label, historyTo: last.label, direction, metric: label },
  }];
  const where = direction === 'inside' ? 'inside' : direction;
  let text = `${capitalize(label)} in ${target.label} was ${formatFigure(actual, actualStep)}, ${where} the range expected from the last ${history.length} ${grainWords(grain, history.length)} (${formatFigure(rounded.low, step)} to ${formatFigure(rounded.high, step)}, ${percentArticle(levelPct)} ${levelPct}% range).`;
  if (tested) text += ` A range built this way held for ${held} of the ${tested} earlier ${grainWords(grain, tested)} checked.`;
  return {
    status: 'checked',
    labelLine: 'unusual_vs_history',
    target,
    expected: baseline.expected,
    range: { low, high, level },
    rounded,
    score: difference / baseline.scale,
    unusual,
    direction,
    history: { from: first.period, to: last.period, points: history.length, seasonLength, tested, held },
    checks, facts, text,
  };
}
