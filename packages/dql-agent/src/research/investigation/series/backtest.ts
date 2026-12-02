/**
 * THE ROLLING-ORIGIN BACKTEST. Every candidate forecasts from the same
 * origins: the history up to a period, then the periods after it, origin by
 * origin through the latest. Its errors give three numbers: how far it missed
 * against the baseline (MASE, and the same as a percent of the actuals), the
 * range (exactly as wide as past misses were, at the stated level), and how
 * often that range held when built only from the origins before each one.
 */
import { conformalHalfWidth } from './stats.js';
import type { ForecastCandidateScoreV1, ForecastMethodIdV1 } from './types.js';

/** A forecasting method the backtest can score. */
export interface ForecastCandidateV1 {
  id: ForecastMethodIdV1;
  label: string;
  /** The fewest history points it forecasts from. */
  minTraining: number;
  /**
   * Forecasts 1..horizon steps after `training`, the first `training.length`
   * points of the history; `lastPeriod` is the last of them (`YYYY-MM-DD`).
   * Undefined when it cannot forecast from this history.
   */
  forecast(training: readonly number[], horizon: number, lastPeriod: string): { values: number[]; parameters?: Record<string, number> } | undefined;
}

/**
 * A candidate from forecasts an outside model already made, such as a
 * Snowpark Python procedure: `runs` maps each training end (the last period
 * it trained on, `YYYY-MM-DD`) to its forecasts after it. Run the model from
 * exactly the origins `planForecast` names, plus once on the full history.
 * An origin with no run leaves the candidate out of the comparison, with the
 * reason, so an outside model is never shown without the same backtest and
 * range as the built-in ones.
 */
export function precomputedForecastCandidate(options: {
  label: string;
  /** The fewest history points the outside model forecasts from. */
  minTraining: number;
  id?: ForecastMethodIdV1;
  runs: ReadonlyMap<string, readonly number[]>;
}): ForecastCandidateV1 {
  return {
    id: options.id ?? 'outside_model',
    label: options.label,
    minTraining: options.minTraining,
    forecast: (_training, horizon, lastPeriod) => {
      const values = options.runs.get(lastPeriod);
      return values && values.length >= horizon ? { values: values.slice(0, horizon) } : undefined;
    },
  };
}

/**
 * The origins tested, as training lengths: each forecasts the `horizon`
 * periods after the first `length` points. The latest is the last origin
 * whose whole horizon is known; at most `maxOrigins` of them, the latest.
 */
export function backtestOrigins(count: number, horizon: number, minTraining: number, maxOrigins: number): number[] {
  const last = count - horizon;
  const first = Math.max(minTraining, last - maxOrigins + 1);
  const origins: number[] = [];
  for (let length = first; length <= last; length += 1) origins.push(length);
  return origins;
}

export interface CandidateBacktestV1 {
  candidate: ForecastCandidateV1;
  /** errors[origin][step] = actual - forecast; empty when skipped. */
  errors: number[][];
  actuals: number[][];
  skipped?: string;
}

export function runBacktest(
  values: readonly number[],
  periods: readonly string[],
  candidate: ForecastCandidateV1,
  origins: readonly number[],
  horizon: number,
): CandidateBacktestV1 {
  const errors: number[][] = [];
  const actuals: number[][] = [];
  if (origins.length && candidate.minTraining > origins[0]!) {
    return { candidate, errors, actuals, skipped: `it needs ${candidate.minTraining} points of history at every tested origin` };
  }
  for (const length of origins) {
    const forecast = candidate.forecast(values.slice(0, length), horizon, periods[length - 1]!);
    if (!forecast || forecast.values.length < horizon || forecast.values.some((value) => !Number.isFinite(value))) {
      return { candidate, errors: [], actuals: [], skipped: `it gave no forecast from the history up to ${periods[length - 1]}` };
    }
    const actual = values.slice(length, length + horizon);
    actuals.push(actual);
    errors.push(actual.map((value, step) => value - forecast.values[step]!));
  }
  return { candidate, errors, actuals };
}

/** Per step, the half-width of the range cut from every origin's absolute error. */
export function rangeHalfWidths(run: CandidateBacktestV1, horizon: number, level: number): Array<number | undefined> {
  return Array.from({ length: horizon }, (_, step) => conformalHalfWidth(run.errors.map((row) => Math.abs(row[step]!)), level));
}

/**
 * How often the range held out of sample: at each origin, the range is cut
 * only from origins whose whole horizon was already known there (origin i
 * counts at origin j when i + horizon <= j), then the actual is checked.
 */
export function sequentialCoverage(run: CandidateBacktestV1, horizon: number, level: number): { tested: number; held: number } {
  let tested = 0;
  let held = 0;
  for (let j = 0; j < run.errors.length; j += 1) {
    const known = run.errors.slice(0, Math.max(0, j - horizon + 1));
    for (let step = 0; step < horizon; step += 1) {
      const halfWidth = conformalHalfWidth(known.map((row) => Math.abs(row[step]!)), level);
      if (halfWidth === undefined) continue;
      tested += 1;
      if (Math.abs(run.errors[j]![step]!) <= halfWidth) held += 1;
    }
  }
  return { tested, held };
}

export function scoreCandidate(
  run: CandidateBacktestV1,
  horizon: number,
  level: number,
  scale: number | undefined,
  baselineMae?: number,
): ForecastCandidateScoreV1 {
  const base = { id: run.candidate.id, label: run.candidate.label };
  if (run.skipped || run.errors.length === 0) {
    return { ...base, mae: Number.NaN, tested: 0, held: 0, skipped: run.skipped ?? 'no origin could be tested' };
  }
  let absolute = 0;
  let actual = 0;
  let count = 0;
  run.errors.forEach((row, origin) => row.forEach((error, step) => {
    absolute += Math.abs(error);
    actual += Math.abs(run.actuals[origin]![step]!);
    count += 1;
  }));
  const mae = absolute / count;
  const coverage = sequentialCoverage(run, horizon, level);
  return {
    ...base,
    mae,
    ...(scale !== undefined && scale > 0 ? { mase: mae / scale } : {}),
    ...(actual > 0 ? { errorPct: (absolute / actual) * 100 } : {}),
    ...(baselineMae !== undefined && baselineMae > 0 ? { skill: 1 - mae / baselineMae } : {}),
    tested: coverage.tested,
    held: coverage.held,
  };
}
