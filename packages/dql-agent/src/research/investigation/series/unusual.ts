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
import { findLevelShifts, levelWanders, sinceWhen, wanderingReason } from './level-shift.js';
import { grainWords, historyFloor, intermittency, noValueRefusal, prepareSeries, refused } from './prepare.js';
import { designColumns, designRow, leastSquares, predictRow } from './regression.js';
import { MAD_TO_SD, atLeastZero, benjaminiHochberg, fixed, formatFigure, median, medianAbsoluteDeviation, neverBelowZero, normalTwoSidedP, observedFigure, roundTo, roundingStep, percentArticle } from './stats.js';
import { SERIES_THRESHOLDS, TWO_SIDED_NORMAL_Z } from './thresholds.js';
import type { LevelShiftV1, PreparedSeriesV1, SeriesCheckV1, SeriesInputV1, SeriesRefusedV1, UnusualCheckedV1, UnusualResultV1 } from './types.js';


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

/**
 * Where a check of the period at `targetIndex` starts reading, given the runs of periods with no row a full season long
 * (B23). A run that reaches into the history the baseline reads (`historyStart` up to the target) is no data inside what
 * is read: refused, counting the periods with no row from the run's start to the target. A run wholly before that
 * history moves the start of the history to the period after it, as a history start a person sets (`historyFrom`)
 * does: the earlier periods' tests then read no period with no row as a zero, and the baseline is unchanged.
 */
function readStretch(series: PreparedSeriesV1, startIndex: number, historyStart: number, targetIndex: number): { refusal?: SeriesRefusedV1; note?: string; startIndex: number } {
  const { points, grain, noDataRuns, noRow } = series;
  const inside = noDataRuns.find((run) => run.to >= historyStart && run.from <= targetIndex);
  if (inside) {
    const gaps = noRow.filter((index) => index >= inside.from && index <= targetIndex).map((index) => points[index]!.period);
    return { refusal: noValueRefusal(gaps, grain), startIndex };
  }
  const before = noDataRuns.filter((run) => run.to < historyStart && run.to >= startIndex);
  if (!before.length) return { startIndex };
  const from = before[before.length - 1]!.to + 1;
  const skipped = noRow.filter((index) => index < from).length;
  const counted = noRow.length - skipped;
  const span = `${points.length} ${grainWords(grain, points.length)} from ${points[0]!.label} to ${points[points.length - 1]!.label}`;
  const note = `${span}; the ${skipped} ${grainWords(grain, skipped)} with no rows before ${points[from]!.label} are not read${counted ? `; ${counted} with no rows after it counted as zero` : ''}`;
  return { startIndex: from, note };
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
  // A full season with no row is no data only where this check reads: the target and the history before it (B23).
  const prepared = prepareSeries(input, { noDataRuns: 'report' });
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
  const askedStart = input.historyFrom === undefined ? 0 : indexOf(input.historyFrom, 'history start');
  if (typeof askedStart === 'string') return refused('invalid_series', `${capitalize(askedStart)}.`, checks);
  if (askedStart >= targetIndex) return refused('short_history', `The history starts on or after ${points[targetIndex]!.label}, so there is nothing to compare it with.`, checks);

  const window = unusualWindow(seasonLength);
  const historyStart = Math.max(askedStart, targetIndex - window);
  const read = readStretch(series, askedStart, historyStart, targetIndex);
  if (read.refusal) return read.refusal;
  if (read.note) checks[0] = { ...checks[0]!, reason: read.note };
  const { startIndex } = read;
  const history = values.slice(historyStart, targetIndex);
  const floor = historyFloor(history.length, seasonLength, grain);
  checks.push(floor.check);
  if (!floor.ok) return refused('short_history', floor.message, checks);
  const sparse = intermittency(history, grain);
  checks.push(sparse.check);
  if (sparse.intermittent) return refused('intermittent', sparse.message, checks);

  const search = findLevelShifts(history, seasonLength);
  // A level that wanders has no single shift to start the history from: the shift test's 1% does not hold for it.
  const wandering = search.tested && search.shifts.length ? levelWanders(history, seasonLength, search.shifts.map((shift) => shift.index)) : { wanders: false };
  if (!search.tested) {
    checks.push({ id: 'level_shift', status: 'not_run', reason: search.reason });
  } else if (wandering.wanders) {
    checks.push({ id: 'level_shift', status: 'not_run', reason: wanderingReason(grain, wandering.autocorrelation) });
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
  // The verdict is the measured distance from the expected value; the floor below changes only the words.
  const difference = target.value - baseline.expected;
  const unusual = Math.abs(difference) > baseline.halfWidth;
  const direction = !unusual ? 'inside' : difference > 0 ? 'above' : 'below';
  // A count or an amount that has never been below zero gets a range whose two ends are at zero or above, so it never
  // ends below where it starts (a count that fell to zero: "0 to 0", never "0 to -29").
  const atZero = neverBelowZero(values.slice(historyStart, targetIndex + 1));
  const low = atLeastZero(baseline.expected - baseline.halfWidth, atZero);
  const high = atLeastZero(baseline.expected + baseline.halfWidth, atZero);
  const step = roundingStep(baseline.halfWidth) ?? 1;
  const rounded = {
    value: atLeastZero(roundTo(baseline.expected, step), atZero),
    low: atLeastZero(roundTo(low, step), atZero),
    high: atLeastZero(roundTo(high, step), atZero),
    step,
  };
  // The value observed is stated as measured, never rounded to the range.
  const observed = observedFigure(target.value, step);
  const actual = observed.value;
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
  let text = `${capitalize(label)} in ${target.label} was ${observed.text}, ${where} the range expected from the last ${history.length} ${grainWords(grain, history.length)} (${formatFigure(rounded.low, step)} to ${formatFigure(rounded.high, step)}, ${percentArticle(levelPct)} ${levelPct}% range).`;
  if (tested) text += ` A range built this way held for ${held} of the ${tested} earlier ${grainWords(grain, tested)} checked.`;
  if (wandering.wanders) text += ` The level of ${label} wanders from one ${grainWords(grain, 1)} to the next, so this could not check for one clear change in level.`;
  return {
    status: 'checked',
    labelLine: 'unusual_vs_history',
    target,
    expected: baseline.expected,
    range: { low, high, level },
    halfWidth: baseline.halfWidth,
    rounded,
    score: difference / baseline.scale,
    unusual,
    direction,
    history: { from: first.period, to: last.period, points: history.length, seasonLength, tested, held },
    checks, facts, text,
  };
}

export interface UnusualWindowInputV1 extends SeriesInputV1 {
  /** The window's first period and the period after its last (`YYYY-MM-DD`, half-open). */
  from: string;
  to: string;
  /** The per-period range's level, 0.99 unless asked; the scan's false-finding rate is 1 minus it. */
  level?: number;
}

export interface UnusualWindowPointV1 {
  period: string;
  label: string;
  actual: number;
  expected: number;
  low: number;
  high: number;
  step: number;
  direction: 'above' | 'below';
  /** The chance of a value this far out if nothing were unusual, before the correction. */
  pValue: number;
}

export interface UnusualWindowCheckedV1 {
  status: 'checked';
  labelLine: 'unusual_vs_history';
  /** Periods in the window checked against their own history; the correction counts every one. */
  scanned: number;
  /** Periods in the window that could not be checked, and why (the first reason). */
  notChecked: number;
  notCheckedReason?: string;
  level: number;
  /** The false-finding rate the Benjamini-Hochberg correction holds the scan to. */
  falseFindingRate: number;
  /** Values that stand out after the correction, in period order. */
  standOut: UnusualWindowPointV1[];
  /** A shift in the level inside the window (one test over the series, at its 1% false-alarm rate). */
  shift?: LevelShiftV1;
  /** The level wanders, so no single shift was looked for. */
  levelWanders?: boolean;
  history: { from: string; to: string; points: number };
  checks: SeriesCheckV1[];
  facts: AskNarrationFactV1[];
  text: string;
}

export type UnusualWindowResultV1 = UnusualWindowCheckedV1 | SeriesRefusedV1;

/**
 * "Is anything unusual in this window": every period in the window against the range its own history expects (the
 * same check as one period), with the Benjamini-Hochberg correction for the number of periods checked, as the pattern
 * scan corrects for segments (contract, settled 3 Dec 2026). A level shift inside the window is reported once, from
 * the shift test over the series, and the values out of range at its start are the shift, not spikes of their own.
 * The answer always says how many periods it scanned.
 */
export function scanUnusualWindow(input: UnusualWindowInputV1): UnusualWindowResultV1 {
  const level = input.level ?? SERIES_THRESHOLDS.unusualLevel;
  const z = TWO_SIDED_NORMAL_Z[String(level)];
  if (z === undefined) return checkUnusual({ ...input, level }) as SeriesRefusedV1;
  // Each period's check judges a full season with no row against what it reads (B23).
  const prepared = prepareSeries(input, { noDataRuns: 'report' });
  if (!prepared.ok) return prepared.refusal;
  const { series } = prepared;
  const { points, grain, label } = series;
  const inWindow = points.filter((point) => point.period >= input.from && point.period < input.to);
  if (!inWindow.length) return refused('invalid_series', `The series has no period from ${input.from} to before ${input.to}.`, prepared.checks);
  const rate = Math.round((1 - level) * 1e9) / 1e9;
  const checked: Array<{ point: typeof inWindow[number]; result: UnusualCheckedV1; pValue: number }> = [];
  let firstRefusal: SeriesRefusedV1 | undefined;
  let lastRefusal: SeriesRefusedV1 | undefined;
  let notChecked = 0;
  for (const point of inWindow) {
    const result = checkUnusual({ ...input, level, target: point.period });
    if (result.status === 'refused') { notChecked += 1; firstRefusal ??= result; lastRefusal = result; continue; }
    // The measured half-width: a range floored at zero is not narrower for the test.
    const halfWidth = result.halfWidth ?? (result.range.high - result.range.low) / 2;
    const statistic = halfWidth > 0 ? ((result.target.value - result.expected) / halfWidth) * z : Number.POSITIVE_INFINITY;
    checked.push({ point, result, pValue: normalTwoSidedP(statistic) });
  }
  // The shift test once over the series up to the window's end: a shift inside the window is reported as one.
  const shiftResult = sinceWhen({ ...input, points: input.points.filter((point) => String(point.period instanceof Date ? point.period.toISOString() : point.period).slice(0, 10) < input.to) });
  const shift = shiftResult.status === 'checked' && shiftResult.shift && shiftResult.shift.period >= input.from && shiftResult.shift.period < input.to ? shiftResult.shift : undefined;
  const levelWandersNow = shiftResult.status === 'checked' && shiftResult.checks.some((check) => check.id === 'level_shift' && check.status === 'not_run' && /wanders/.test(check.reason));
  // Nothing could be checked: the latest period has the most history, so its reason is the one that says what is missing.
  if (!checked.length && !shift) return lastRefusal ?? refused('short_history', `No period from ${input.from} to before ${input.to} could be checked against its history.`, prepared.checks);
  const kept = benjaminiHochberg(checked.map((entry) => entry.pValue), rate);
  const nearShift = (period: string) => shift !== undefined && Math.abs(points.findIndex((point) => point.period === period) - shift.index) <= 2;
  const standOut: UnusualWindowPointV1[] = checked
    .filter((entry, index) => kept[index] && entry.result.direction !== 'inside' && !nearShift(entry.point.period))
    .map(({ point, result, pValue }) => ({
      period: point.period, label: point.label,
      actual: observedFigure(result.target.value, result.rounded.step).value, expected: result.rounded.value, low: result.rounded.low, high: result.rounded.high, step: result.rounded.step,
      direction: result.direction === 'above' ? 'above' as const : 'below' as const,
      pValue,
    }));
  const checks: SeriesCheckV1[] = [...prepared.checks, {
    id: 'range_held', status: checked.length ? 'passed' : 'not_run',
    reason: `${checked.length} ${grainWords(grain, checked.length)} in the window checked against their own history at ${percentArticle(fixed(level * 100, 1))} ${fixed(level * 100, 1)}% range, corrected for ${checked.length} checks (Benjamini-Hochberg, ${fixed(rate * 100, 1)}% false findings)${notChecked ? `; ${notChecked} could not be checked (${firstRefusal?.message ?? 'no history'})` : ''}`,
  }];
  const levelPct = fixed(level * 100, 1);
  const first = inWindow[0]!;
  const last = inWindow[inWindow.length - 1]!;
  const facts: AskNarrationFactV1[] = [{
    factId: 'f-unusual-window', kind: 'unusual_window',
    values: { scanned: checked.length, standOut: standOut.length, notChecked, levelPct, falseFindingPct: fixed(rate * 100, 1) },
    details: { from: first.label, to: last.label, metric: label, ...(shift ? { shift: shift.label } : {}) },
  }];
  const listed = standOut.map((point) => `${point.label} (${observedFigure(point.actual, point.step).text}, ${point.direction} ${formatFigure(point.low, point.step)} to ${formatFigure(point.high, point.step)})`);
  const sentences = [
    `Checked ${checked.length} ${grainWords(grain, checked.length)} of ${label}, ${first.label} to ${last.label}, each against the ${levelPct}% range its own history expects, correcting for the ${checked.length} checks.`,
    standOut.length
      ? `${standOut.length === 1 ? 'One stands' : `${standOut.length} stand`} out: ${listed.join('; ')}.`
      : shift ? 'No single value stands out beyond the shift in level.' : 'Nothing stands out.',
  ];
  if (shift) sentences.push(`The level shifted ${shift.size > 0 ? 'up' : 'down'} around ${shift.label}, by about ${formatFigure(Math.abs(shift.rounded.size), shift.rounded.step)}.`);
  if (notChecked) sentences.push(`${notChecked} ${grainWords(grain, notChecked)} could not be checked: ${firstRefusal?.message ?? 'too little history before them.'}`);
  if (levelWandersNow) sentences.push(`The level of ${label} wanders from one ${grainWords(grain, 1)} to the next, so this could not check for one clear change in level.`);
  return {
    status: 'checked',
    labelLine: 'unusual_vs_history',
    scanned: checked.length,
    notChecked,
    ...(firstRefusal && notChecked ? { notCheckedReason: firstRefusal.message } : {}),
    level,
    falseFindingRate: rate,
    standOut,
    ...(shift ? { shift } : {}),
    ...(levelWandersNow ? { levelWanders: true } : {}),
    history: { from: points[0]!.label, to: last.label, points: points.filter((point) => point.period < input.to).length },
    checks, facts,
    text: sentences.join(' '),
  };
}
