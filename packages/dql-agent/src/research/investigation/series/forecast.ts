/**
 * WHAT COMES NEXT, AND HOW SURE. A forecast always computes the baseline,
 * the same period last season, and scores every candidate against it in a
 * rolling-origin backtest. The label line follows from the backtest, never
 * from a model's say:
 *
 * - `forecast_backtested` when a model missed at least 5% less than the
 *   baseline and its range held close to its stated level (scored at least
 *   8 times, from earlier origins only);
 * - `baseline_forecast` otherwise: the baseline's forecast and range, with
 *   the reason (no model did better, or a model did but its range did not
 *   hold) choosing the contract's sentence;
 * - Not in this data (a refusal) when the history is under 12 points or 2
 *   seasons, the series is mostly zeros, a recent level shift leaves too
 *   little history, the horizon is too far, or even the baseline's range held
 *   far less often than stated.
 *
 * Every figure is rounded to what its range supports. A forecast never
 * carries the word Certified, and it names no cause.
 */
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import {
  backtestOrigins, rangeHalfWidths, runBacktest, scoreCandidate,
  type CandidateBacktestV1, type ForecastCandidateV1,
} from './backtest.js';
import { FORECAST_LINE_SENTENCES } from './label-lines.js';
import { findLevelShifts, levelWanders, recentRun, wanderingReason } from './level-shift.js';
import { grainWords, historyFloor, intermittency, periodAfter, periodLabel, prepareSeries, refused, withStartsAfterGap, type PreparedSeriesResult } from './prepare.js';
import { fitSmoothing, seasonalNaiveForecast, seasonalNaiveScale, smoothingForecast } from './smoothing.js';
import { atLeastZero, fixed, formatFigure, minErrorsForLevel, neverBelowZero, percentArticle, roundTo, roundingStep } from './stats.js';
import { SERIES_THRESHOLDS } from './thresholds.js';
import type {
  BaselineReasonV1, ForecastAnsweredV1, ForecastCandidateScoreV1, ForecastPointV1, ForecastResultV1, PreparedSeriesV1,
  SeriesCheckV1, SeriesInputV1, SeriesRefusedV1,
} from './types.js';

export interface ForecastInputV1 extends SeriesInputV1 {
  /** Periods ahead to forecast; 1 unless asked. */
  horizon?: number;
  /** The range's level, 0.8 unless asked (0.5 to 0.99). */
  level?: number;
  /** The baseline adds the average change from one season to the next. */
  baselineDrift?: boolean;
  /**
   * More candidates scored by the same backtest: forecasts an outside model
   * made from the plan's origins (`precomputedForecastCandidate`). Never added
   * by default.
   */
  extraCandidates?: ForecastCandidateV1[];
  /** Test at most this many origins (fewer than 36 when each one is costly to run). */
  maxOrigins?: number;
}

/** Without a season, smoothing forecasts from at least this many points. */
export const SMOOTHING_MIN_TRAINING_WITHOUT_SEASON = 6;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function baselineCandidate(seasonLength: number, drift: boolean): ForecastCandidateV1 {
  const season = seasonLength > 1;
  return {
    id: drift ? 'seasonal_naive_drift' : 'seasonal_naive',
    label: `${season ? 'the same period last season' : 'the last period'}${drift ? ', adjusted for trend' : ''}`,
    minTraining: Math.max(1, seasonLength) + (drift ? 1 : 0),
    forecast: (training, horizon) => {
      const values = seasonalNaiveForecast(training, seasonLength, horizon, drift);
      return values ? { values } : undefined;
    },
  };
}

function smoothingCandidate(seasonLength: number): ForecastCandidateV1 {
  const season = seasonLength > 1;
  return {
    id: season ? 'holt_winters_additive' : 'damped_trend_smoothing',
    label: season ? 'Holt-Winters smoothing (additive season)' : 'damped trend smoothing',
    minTraining: season ? seasonLength + 1 : SMOOTHING_MIN_TRAINING_WITHOUT_SEASON,
    forecast: (training, horizon) => {
      const fit = fitSmoothing(training, seasonLength);
      return {
        values: smoothingForecast(fit.state, seasonLength, fit.parameters, horizon),
        parameters: { ...fit.parameters },
      };
    },
  };
}

export interface ForecastPlanV1 {
  series: PreparedSeriesV1;
  /** Index in the series where the history starts (after a level shift, when one was found). */
  historyStart: number;
  values: number[];
  periods: string[];
  labels: string[];
  horizon: number;
  level: number;
  /** The origins every candidate is tested from: forecasting after `lastPeriod`, from `trainingLength` points. */
  origins: Array<{ trainingLength: number; lastPeriod: string }>;
  checks: SeriesCheckV1[];
  startsAfterShift?: { period: string; label: string };
  /** The level wanders from period to period, so no single shift was looked for: the answer says so. */
  levelWanders?: { autocorrelation?: number };
}

/**
 * Everything decided before any candidate runs: the history, the floors,
 * the level-shift check, and the origins. A caller that runs an outside
 * model (a Snowpark Python procedure, say) runs it from exactly these
 * origins and passes the forecasts back as a candidate.
 */
export function planForecast(input: ForecastInputV1): { ok: true; plan: ForecastPlanV1 } | { ok: false; refusal: SeriesRefusedV1 } {
  const horizon = input.horizon ?? 1;
  const level = input.level ?? SERIES_THRESHOLDS.forecastLevel;
  if (!Number.isInteger(horizon) || horizon < 1) return { ok: false, refusal: refused('invalid_series', `A forecast reaches 1 or more whole periods ahead, not ${horizon}.`) };
  if (!(level >= SERIES_THRESHOLDS.forecastLevelMin && level <= SERIES_THRESHOLDS.forecastLevelMax)) {
    return { ok: false, refusal: refused('invalid_series', `A forecast range is stated at ${SERIES_THRESHOLDS.forecastLevelMin * 100}% to ${SERIES_THRESHOLDS.forecastLevelMax * 100}%, not ${fixed(level * 100, 1)}%.`) };
  }
  const prepared = prepareSeries(input);
  if (!prepared.ok) return { ok: false, refusal: prepared.refusal };
  // Read after the last long gap: a refusal from what is left says where the history starts.
  const planned = planPrepared(input, prepared, horizon, level);
  return planned.ok ? planned : { ok: false, refusal: withStartsAfterGap(planned.refusal, prepared.series) };
}

function planPrepared(input: ForecastInputV1, prepared: Extract<PreparedSeriesResult, { ok: true }>, horizon: number, level: number): { ok: true; plan: ForecastPlanV1 } | { ok: false; refusal: SeriesRefusedV1 } {
  const { series } = prepared;
  const { grain, seasonLength, label } = series;
  const checks: SeriesCheckV1[] = [...prepared.checks];
  const floor = historyFloor(series.values.length, seasonLength, grain);
  checks.push(floor.check);
  if (!floor.ok) return { ok: false, refusal: refused('short_history', floor.message, checks) };
  const sparse = intermittency(series.values, grain);
  checks.push(sparse.check);
  if (sparse.intermittent) return { ok: false, refusal: refused('intermittent', sparse.message, checks) };

  // A level shift: forecast from the history since it, when that is enough.
  let historyStart = 0;
  let startsAfterShift: ForecastPlanV1['startsAfterShift'];
  const search = findLevelShifts(series.values, seasonLength);
  // The shift test assumes independent noise: when the level wanders, a shift it finds is not claimed, and the answer
  // says what could not be checked. A run of the latest periods far from last season still refuses (below).
  // Wandering is judged on the history before the tail the shift test cannot see, so a change too recent to place
  // does not read as wandering.
  const tail = Math.max(SERIES_THRESHOLDS.shiftMinSegment, Math.ceil(SERIES_THRESHOLDS.shiftTrim * series.values.length));
  const shiftIndexes = search.tested ? search.shifts.map((shift) => shift.index) : [];
  const wandering = search.tested ? levelWanders(series.values.slice(0, series.values.length - tail), seasonLength, shiftIndexes.filter((index) => index < series.values.length - tail)) : { wanders: false };
  let levelWandersNote: ForecastPlanV1['levelWanders'];
  if (!search.tested) {
    checks.push({ id: 'level_shift', status: 'not_run', reason: search.reason });
  } else if (wandering.wanders) {
    levelWandersNote = { ...(wandering.autocorrelation !== undefined ? { autocorrelation: wandering.autocorrelation } : {}) };
    checks.push({ id: 'level_shift', status: 'not_run', reason: wanderingReason(grain, wandering.autocorrelation) });
  } else if (search.shifts.length) {
    const shift = search.shifts[search.shifts.length - 1]!;
    const at = series.points[shift.index]!;
    const since = series.values.length - shift.index;
    const sinceFloor = historyFloor(since, seasonLength, grain);
    if (!sinceFloor.ok) {
      checks.push({ id: 'level_shift', status: 'failed', reason: `the level shifted around ${at.label}, leaving ${since} ${grainWords(grain, since)} since` });
      return {
        ok: false,
        refusal: refused(
          'recent_level_shift',
          `The level of ${label} shifted around ${at.label}, and the ${since} ${grainWords(grain, since)} since are too few to forecast from. ${sinceFloor.message}`,
          checks,
        ),
      };
    }
    historyStart = shift.index;
    startsAfterShift = { period: at.period, label: at.label };
    checks.push({ id: 'level_shift', status: 'passed', reason: `the level shifted around ${at.label}; the forecast reads the ${since} ${grainWords(grain, since)} since` });
  } else {
    checks.push({ id: 'level_shift', status: 'passed', reason: `no level shift stands out in the ${series.values.length} ${grainWords(grain, series.values.length)}` });
  }
  const values = series.values.slice(historyStart);
  const points = series.points.slice(historyStart);
  // The shift test cannot place a shift in its trimmed tail: there, the latest periods in a row all missing "same
  // period last season" well beyond its past misses, on one side, mean the level moved too recently to forecast from.
  // This holds when the level wanders too: right after a spike, a range measured on the quieter periods before it is
  // as narrow as on a quiet day, and it misses.
  const run = recentRun(values, seasonLength, level);
  if (run) {
    const tail = points.slice(-run.length);
    const reason = `the latest ${run.length} ${grainWords(grain, run.length)} (${tail[0]!.label} to ${tail[tail.length - 1]!.label}) all fell ${run.direction} the range that ${seasonLength > 1 ? 'the same period a season earlier' : 'the period before'} missed by in the past`;
    checks.push({ id: 'level_shift', status: 'failed', reason });
    return {
      ok: false,
      refusal: refused(
        'recent_level_shift',
        `The latest ${run.length} ${grainWords(grain, run.length)} of ${label} all fell ${run.direction} the range expected from ${seasonLength > 1 ? 'the same period a season earlier' : 'the period before'}, so the level may have moved too recently to measure or forecast from.`,
        checks,
      ),
    };
  }
  const maxHorizon = Math.floor(values.length * SERIES_THRESHOLDS.maxHorizonShare);
  if (horizon > maxHorizon) {
    checks.push({ id: 'horizon', status: 'failed', reason: `${horizon} ${grainWords(grain, horizon)} ahead is more than a third of the ${values.length} ${grainWords(grain, values.length)} of history` });
    return { ok: false, refusal: refused('horizon_too_long', `A forecast ${horizon} ${grainWords(grain, horizon)} ahead needs at least ${horizon * 3} ${grainWords(grain, horizon * 3)} of history; there are ${values.length}.`, checks) };
  }
  checks.push({ id: 'horizon', status: 'passed', reason: `${horizon} ${grainWords(grain, horizon)} ahead from ${values.length} ${grainWords(grain, values.length)} of history` });
  const builtIns = [baselineCandidate(seasonLength, Boolean(input.baselineDrift)), smoothingCandidate(seasonLength)];
  const minTraining = Math.max(...builtIns.map((candidate) => candidate.minTraining));
  const maxOrigins = Math.max(1, Math.min(input.maxOrigins ?? SERIES_THRESHOLDS.backtestMaxOrigins, SERIES_THRESHOLDS.backtestMaxOrigins));
  const origins = backtestOrigins(values.length, horizon, minTraining, maxOrigins).map((trainingLength) => ({ trainingLength, lastPeriod: points[trainingLength - 1]!.period }));
  return {
    ok: true,
    plan: {
      series, historyStart, values,
      periods: points.map((point) => point.period),
      labels: points.map((point) => point.label),
      horizon, level, origins, checks,
      ...(startsAfterShift ? { startsAfterShift } : {}),
      ...(levelWandersNote ? { levelWanders: levelWandersNote } : {}),
    },
  };
}

export function forecastSeries(input: ForecastInputV1): ForecastResultV1 {
  const planned = planForecast(input);
  if (!planned.ok) return planned.refusal;
  // Read after the last long gap: the answer, or a refusal from the backtest, says where the history starts.
  return withStartsAfterGap(forecastPlanned(input, planned.plan), planned.plan.series);
}

function forecastPlanned(input: ForecastInputV1, plan: ForecastPlanV1): ForecastResultV1 {
  const { series, values, periods, horizon, level } = plan;
  const { grain, seasonLength, label } = series;
  const checks = [...plan.checks];
  const baseline = baselineCandidate(seasonLength, Boolean(input.baselineDrift));
  const candidates = [baseline, smoothingCandidate(seasonLength), ...(input.extraCandidates ?? [])];
  const origins = plan.origins.map((origin) => origin.trainingLength);
  const minErrors = minErrorsForLevel(level);
  const levelPct = fixed(level * 100, 1);
  const rangeWords = `${levelPct}% range`;
  const aRange = `${percentArticle(levelPct)} ${rangeWords}`;

  if (origins.length < minErrors) {
    checks.push({ id: 'backtest', status: 'failed', reason: `${origins.length} past ${grainWords(grain, origins.length)} could be tested; ${aRange} needs ${minErrors}` });
    return refused('too_few_tests', `Only ${origins.length} past ${grainWords(grain, origins.length)} could be tested, too few to state ${aRange} (it needs ${minErrors}).`, checks);
  }
  checks.push({
    id: 'backtest', status: 'passed',
    reason: `${origins.length} origins tested, each forecasting ${horizon} ${grainWords(grain, horizon)} ahead from the history before it`,
  });

  const runs: CandidateBacktestV1[] = candidates.map((candidate) => runBacktest(values, periods, candidate, origins, horizon));
  const scale = seasonalNaiveScale(values, seasonLength);
  const baselineScore = scoreCandidate(runs[0]!, horizon, level, scale);
  const scores: ForecastCandidateScoreV1[] = [baselineScore, ...runs.slice(1).map((run) => scoreCandidate(run, horizon, level, scale, baselineScore.mae))];
  const widths = runs.map((run) => rangeHalfWidths(run, horizon, level));
  const rangeFormed = (index: number) => !scores[index]!.skipped && widths[index]!.every((width) => width !== undefined);
  const coverageOf = (score: ForecastCandidateScoreV1) => (score.tested ? score.held / score.tested : undefined);
  const coverageClose = (score: ForecastCandidateScoreV1) => {
    const coverage = coverageOf(score);
    return coverage !== undefined && coverage >= level - SERIES_THRESHOLDS.coverageTolerance - 1e-9;
  };
  const coverageFarBelow = (score: ForecastCandidateScoreV1) => {
    const coverage = coverageOf(score);
    return coverage !== undefined && coverage < level - SERIES_THRESHOLDS.coverageRefusalShortfall - 1e-9;
  };

  // The model that missed least, then whether it beat the baseline.
  let bestIndex: number | undefined;
  scores.forEach((score, index) => {
    if (index === 0 || score.skipped) return;
    if (bestIndex === undefined || score.mae < scores[bestIndex]!.mae) bestIndex = index;
  });
  const best = bestIndex === undefined ? undefined : scores[bestIndex]!;
  const beatsOnAverage = best !== undefined && baselineScore.mae > 0 && best.mae <= (1 - SERIES_THRESHOLDS.minSkill) * baselineScore.mae;
  // A model must also win where this forecast reaches: at its farthest step, not only on average across the steps
  // (contract, settled 3 Dec 2026). A model that drifts off at long range is not "backtested" for that range.
  const maeAtStep = (run: CandidateBacktestV1, step: number) => run.errors.reduce((total, row) => total + Math.abs(row[step]!), 0) / Math.max(1, run.errors.length);
  const farthest = horizon - 1;
  const modelAtHorizon = bestIndex !== undefined && horizon > 1 ? maeAtStep(runs[bestIndex]!, farthest) : undefined;
  const baselineAtHorizon = horizon > 1 ? maeAtStep(runs[0]!, farthest) : undefined;
  const beatsAtHorizon = modelAtHorizon === undefined || baselineAtHorizon === undefined
    || (baselineAtHorizon > 0 && modelAtHorizon <= (1 - SERIES_THRESHOLDS.minSkill) * baselineAtHorizon);
  const beats = beatsOnAverage && beatsAtHorizon;
  const relative = (score: ForecastCandidateScoreV1) => (score.mase !== undefined
    ? `${fixed(score.mase, 2)} times the typical change from one ${seasonLength > 1 ? 'season' : grainWords(grain, 1)} to the next`
    : `an average of ${fixed(score.mae, 4)}`);
  const ahead = `${horizon} ${grainWords(grain, horizon)} ahead`;
  checks.push({
    id: 'beats_baseline',
    status: beats ? 'passed' : 'failed',
    reason: best
      ? beatsOnAverage && !beatsAtHorizon
        ? `${best.label} missed less than ${baseline.label} on average (${relative(best)}, against ${relative(baselineScore)}), but not ${ahead}, the farthest this forecast reaches (an average miss of ${fixed(modelAtHorizon!, 4)} against ${fixed(baselineAtHorizon!, 4)}; it needs ${SERIES_THRESHOLDS.minSkill * 100}% less there too)`
        : `${best.label} missed by ${relative(best)}, against ${relative(baselineScore)} for ${baseline.label}${beats ? (horizon > 1 ? `, and less ${ahead} too` : '') : ` (it needs ${SERIES_THRESHOLDS.minSkill * 100}% less)`}`
      : `no model beyond ${baseline.label} could be tested${scores.slice(1).map((score) => (score.skipped ? `: ${score.label} was left out because ${score.skipped}` : '')).join('')}`,
  });

  const scoredEnough = (score: ForecastCandidateScoreV1) => score.tested >= SERIES_THRESHOLDS.backtestMinScored;
  const heldWords = (score: ForecastCandidateScoreV1) => `the ${rangeWords} of ${score.label} held ${score.held} of ${score.tested} times in the test`;
  let chosen: number;
  let labelLine: ForecastAnsweredV1['labelLine'];
  let baselineReason: BaselineReasonV1 | undefined;
  if (beats && bestIndex !== undefined && rangeFormed(bestIndex) && scoredEnough(best!) && coverageClose(best!)) {
    chosen = bestIndex;
    labelLine = 'forecast_backtested';
    checks.push({ id: 'range_held', status: 'passed', reason: heldWords(best!) });
  } else {
    // A model that was more accurate but whose range did not hold (or could
    // not be checked) still leaves the baseline on screen, said truthfully.
    baselineReason = !(beats && best) ? 'no_model_better'
      : bestIndex !== undefined && rangeFormed(bestIndex) && scoredEnough(best) ? 'model_range_did_not_hold'
      : 'model_range_not_checked';
    if (beats && best) {
      checks.push({
        id: 'range_held', status: 'failed',
        reason: scoredEnough(best)
          ? `${heldWords(best)}, under the ${fixed((level - SERIES_THRESHOLDS.coverageTolerance) * 100, 0)}% ${aRange} needs, so the baseline is shown`
          : `the range of ${best.label} was scored only ${best.tested} times (needs ${SERIES_THRESHOLDS.backtestMinScored}), so the baseline is shown`,
      });
    }
    if (!rangeFormed(0)) {
      checks.push({ id: 'range_held', status: 'failed', reason: `too few past tests to cut ${aRange} for ${baseline.label}` });
      return refused('too_few_tests', `Too few past ${grainWords(grain, 2)} could be tested to state ${aRange}.`, checks);
    }
    if (scoredEnough(baselineScore) && coverageFarBelow(baselineScore)) {
      checks.push({ id: 'range_held', status: 'failed', reason: heldWords(baselineScore) });
      return refused(
        'range_did_not_hold',
        `In the test, ${aRange} for ${label} built from past misses held only ${baselineScore.held} of ${baselineScore.tested} times, far less often than stated, so no forecast range can be trusted.`,
        checks,
      );
    }
    chosen = 0;
    labelLine = 'baseline_forecast';
    checks.push({
      id: 'range_held',
      status: !scoredEnough(baselineScore) ? 'not_run' : coverageClose(baselineScore) ? 'passed' : 'failed',
      reason: !scoredEnough(baselineScore)
        ? `the range was scored only ${baselineScore.tested} times, too few to say how often it holds (needs ${SERIES_THRESHOLDS.backtestMinScored})`
        : coverageClose(baselineScore) ? heldWords(baselineScore) : `${heldWords(baselineScore)}, less often than ${levelPct}% but not far less`,
    });
  }

  const method = candidates[chosen]!;
  const methodScore = scores[chosen]!;
  const final = method.forecast(values, horizon, periods[periods.length - 1]!);
  if (!final) {
    return refused('too_few_tests', `${capitalize(method.label)} gave no forecast from the full history.`, checks);
  }
  const lastPeriod = periods[periods.length - 1]!;
  // A count or an amount that has never been below zero: the forecast and both ends of its range are at zero or above,
  // so the range never ends below where it starts (a count falling to zero: "about 0, between 0 and 0", never "0 and
  // -6"). The backtest is scored as before, on the range as measured. Every actual it scored was at or above zero, and
  // the floored range holds every such actual the measured one held, so "held N of M" stays true.
  const floor = neverBelowZero(values);
  const forecastPoints: ForecastPointV1[] = final.values.map((raw, step) => {
    const halfWidth = widths[chosen]![step]!;
    const value = atLeastZero(raw, floor);
    const roundStep = roundingStep(halfWidth) ?? roundingStep(Math.abs(value) / 100) ?? 1;
    const period = periodAfter(lastPeriod, grain, step + 1);
    return {
      period, label: periodLabel(period, grain), step: step + 1, value,
      low: atLeastZero(raw - halfWidth, floor), high: atLeastZero(raw + halfWidth, floor),
      rounded: {
        value: roundTo(value, roundStep),
        low: atLeastZero(roundTo(raw - halfWidth, roundStep), floor),
        high: atLeastZero(roundTo(raw + halfWidth, roundStep), floor),
        step: roundStep,
      },
    };
  });

  // The facts every sentence must come from: rounded figures only, so no
  // sentence can state more precision than the range supports.
  const facts: AskNarrationFactV1[] = forecastPoints.map((point) => ({
    factId: `f-forecast-${point.step}`, kind: 'forecast_point',
    values: { value: point.rounded.value, low: point.rounded.low, high: point.rounded.high, levelPct, step: point.step },
    details: { period: point.label, method: method.label },
  }));
  const errorPct = methodScore.errorPct === undefined ? undefined : fixed(methodScore.errorPct, 1);
  const baselineErrorPct = baselineScore.errorPct === undefined ? undefined : fixed(baselineScore.errorPct, 1);
  facts.push({
    factId: 'f-forecast-backtest', kind: 'forecast_backtest',
    values: {
      origins: origins.length, held: methodScore.held, tested: methodScore.tested, levelPct,
      ...(methodScore.tested ? { heldPct: fixed((methodScore.held / methodScore.tested) * 100, 0) } : {}),
      ...(errorPct !== undefined ? { errorPct } : {}),
      ...(baselineErrorPct !== undefined ? { baselineErrorPct } : {}),
      ...(methodScore.mase !== undefined ? { mase: fixed(methodScore.mase, 2) } : {}),
      ...(baselineScore.mase !== undefined ? { baselineMase: fixed(baselineScore.mase, 2) } : {}),
      ...(methodScore.skill !== undefined ? { skillPct: fixed(methodScore.skill * 100, 0) } : {}),
    },
    details: { method: method.label, baseline: baseline.label, labelLine, ...(baselineReason ? { baselineReason } : {}) },
  });
  const first = plan.labels[0]!;
  const last = plan.labels[plan.labels.length - 1]!;
  facts.push({
    factId: 'f-forecast-history', kind: 'forecast_history',
    values: { points: values.length, seasonLength },
    details: { from: first, to: last, ...(plan.startsAfterShift ? { startsAfterShift: plan.startsAfterShift.label } : {}) },
  });

  const pointWords = forecastPoints.map((point) => {
    const { step } = point.rounded;
    return `${point.label}: about ${formatFigure(point.rounded.value, step)} (most likely between ${formatFigure(point.rounded.low, step)} and ${formatFigure(point.rounded.high, step)}, ${aRange})`;
  });
  const sentences = [`${capitalize(label)} in ${pointWords.join('; ')}.`];
  if (labelLine === 'baseline_forecast') sentences.push(`This repeats ${baseline.label}.`);
  if (methodScore.tested) {
    sentences.push(horizon === 1
      ? `In ${methodScore.held} of the last ${methodScore.tested} ${grainWords(grain, methodScore.tested)} tested, the actual value fell inside a range this wide.`
      : `In ${methodScore.held} of ${methodScore.tested} past forecasts tested, the actual value fell inside a range this wide.`);
  }
  if (labelLine === 'forecast_backtested' && errorPct !== undefined && baselineErrorPct !== undefined) {
    sentences.push(`This method missed by ${errorPct}% on average, against ${baselineErrorPct}% for ${baseline.label}.`);
  } else if (labelLine === 'baseline_forecast' && baselineErrorPct !== undefined) {
    sentences.push(`In the test, ${baseline.label} missed by ${baselineErrorPct}% on average.`);
  }
  // What could not be checked: a level that wanders has no single shift to find.
  if (plan.levelWanders) sentences.push(`The level of ${label} wanders from one ${grainWords(grain, 1)} to the next, so this could not check for one clear change in level.`);
  const lineSentence = labelLine === 'forecast_backtested' ? FORECAST_LINE_SENTENCES.forecast_backtested
    : baselineReason === 'model_range_did_not_hold' ? FORECAST_LINE_SENTENCES.baseline_model_range_did_not_hold
    : baselineReason === 'model_range_not_checked' ? FORECAST_LINE_SENTENCES.baseline_model_range_not_checked
    : FORECAST_LINE_SENTENCES.baseline_no_model_better;
  const answer: ForecastAnsweredV1 = {
    status: 'answered',
    labelLine,
    ...(baselineReason ? { baselineReason } : {}),
    lineSentence,
    method: { id: method.id, label: method.label, ...(final.parameters ? { parameters: final.parameters } : {}) },
    baseline: { id: baseline.id as 'seasonal_naive' | 'seasonal_naive_drift', label: baseline.label },
    level, horizon,
    points: forecastPoints,
    backtest: {
      origins: origins.length,
      tested: methodScore.tested,
      held: methodScore.held,
      ...(methodScore.tested ? { coverage: methodScore.held / methodScore.tested } : {}),
      candidates: scores,
      baselineScore,
      methodScore,
    },
    history: {
      from: periods[0]!, to: lastPeriod, points: values.length, seasonLength,
      ...(plan.startsAfterShift ? { startsAfterShift: plan.startsAfterShift.period } : {}),
    },
    checks, facts,
    text: sentences.join(' '),
  };
  return answer;
}
