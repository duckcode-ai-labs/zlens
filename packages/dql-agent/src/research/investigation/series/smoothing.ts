/**
 * THE FORECAST MODELS TYPESCRIPT RUNS ITSELF. The baseline repeats the same
 * period last season (seasonal naive), with an option to add the average
 * change from one season to the next (drift). The one model beyond it is
 * exponential smoothing in the component form of Hyndman and Athanasopoulos
 * (Forecasting: Principles and Practice, 3rd ed., section 8.3): a level, an
 * optionally damped trend and, with a season, additive season effects
 * (Holt-Winters). Its parameters come from a fixed grid, chosen by the
 * smallest in-sample one-step squared error, first in grid order on a tie:
 * the same series always gives the same forecast.
 */

export interface SmoothingParametersV1 {
  /** Level smoothing. */
  alpha: number;
  /** Trend smoothing (beta*); 0 means no trend. */
  beta: number;
  /** Season smoothing; unused without a season. */
  gamma: number;
  /** Trend damping; 1 is an undamped trend. */
  phi: number;
}

export interface SmoothingStateV1 {
  level: number;
  trend: number;
  /** Season effects by period of the season (index modulo the season length). */
  season: number[];
  /** The period of the season of the next observation. */
  nextSlot: number;
}

/**
 * The fixed grid. A zero beta is the no-trend model (damping is then moot),
 * so the grid holds level-only, trend and damped-trend models.
 */
export const SMOOTHING_GRID = {
  alpha: [0.05, 0.1, 0.2, 0.3, 0.5, 0.8],
  beta: [0, 0.05, 0.15, 0.3],
  gamma: [0.05, 0.1, 0.2, 0.4],
  phi: [0.8, 0.9, 0.98, 1],
} as const;

/**
 * Runs the recursion over `values` from the given starting states and
 * returns the end states and the in-sample one-step errors.
 *
 *   forecast  y^_t = l_{t-1} + phi b_{t-1} + s_{t-m}
 *   level     l_t  = alpha (y_t - s_{t-m}) + (1 - alpha)(l_{t-1} + phi b_{t-1})
 *   trend     b_t  = beta (l_t - l_{t-1}) + (1 - beta) phi b_{t-1}
 *   season    s_t  = gamma (y_t - l_{t-1} - phi b_{t-1}) + (1 - gamma) s_{t-m}
 */
export function runSmoothing(
  values: readonly number[],
  seasonLength: number,
  parameters: SmoothingParametersV1,
  start: SmoothingStateV1,
): { state: SmoothingStateV1; errors: number[]; sse: number } {
  const seasonal = seasonLength > 1;
  const { alpha, beta, gamma, phi } = parameters;
  let level = start.level;
  let trend = beta > 0 ? start.trend : 0;
  const season = [...start.season];
  let slot = start.nextSlot;
  const errors: number[] = [];
  let sse = 0;
  for (const value of values) {
    const effect = seasonal ? season[slot]! : 0;
    const damped = phi * trend;
    const error = value - (level + damped + effect);
    errors.push(error);
    sse += error * error;
    const nextLevel = alpha * (value - effect) + (1 - alpha) * (level + damped);
    if (seasonal) season[slot] = gamma * (value - level - damped) + (1 - gamma) * effect;
    trend = beta > 0 ? beta * (nextLevel - level) + (1 - beta) * damped : 0;
    level = nextLevel;
    if (seasonal) slot = (slot + 1) % seasonLength;
  }
  return { state: { level, trend, season, nextSlot: slot }, errors, sse };
}

/** Forecasts 1..horizon steps after the end states. */
export function smoothingForecast(state: SmoothingStateV1, seasonLength: number, parameters: SmoothingParametersV1, horizon: number): number[] {
  const out: number[] = [];
  let damping = 0;
  let power = 1;
  for (let step = 1; step <= horizon; step += 1) {
    power *= parameters.phi;
    damping += power;
    const effect = seasonLength > 1 ? state.season[(state.nextSlot + step - 1) % seasonLength]! : 0;
    out.push(state.level + damping * (parameters.beta > 0 ? state.trend : 0) + effect);
  }
  return out;
}

/**
 * Starting states from the first season (a common heuristic): the level is
 * the first season's mean, each season effect its value's distance from that
 * mean, and the trend the change in mean from the first season to the second
 * per period. Without a season: the first value, and the average of the
 * first three changes.
 */
export function initialSmoothingState(values: readonly number[], seasonLength: number, withTrend: boolean): SmoothingStateV1 {
  if (seasonLength > 1) {
    const first = values.slice(0, seasonLength);
    const level = first.reduce((total, value) => total + value, 0) / seasonLength;
    let trend = 0;
    if (withTrend && values.length >= 2 * seasonLength) {
      const second = values.slice(seasonLength, 2 * seasonLength).reduce((total, value) => total + value, 0) / seasonLength;
      trend = (second - level) / seasonLength;
    }
    return { level, trend, season: first.map((value) => value - level), nextSlot: 0 };
  }
  const span = Math.min(values.length - 1, 3);
  return { level: values[0]!, trend: withTrend && span > 0 ? (values[span]! - values[0]!) / span : 0, season: [], nextSlot: 0 };
}

export interface SmoothingFitV1 {
  parameters: SmoothingParametersV1;
  state: SmoothingStateV1;
  sse: number;
}

/** The grid's best model for `values`: smallest in-sample one-step squared error, first on a tie. */
export function fitSmoothing(values: readonly number[], seasonLength: number): SmoothingFitV1 {
  const seasonal = seasonLength > 1;
  const withTrend = initialSmoothingState(values, seasonLength, true);
  const withoutTrend = initialSmoothingState(values, seasonLength, false);
  let best: SmoothingFitV1 | undefined;
  for (const alpha of SMOOTHING_GRID.alpha) {
    for (const beta of SMOOTHING_GRID.beta) {
      for (const phi of beta > 0 ? SMOOTHING_GRID.phi : [1]) {
        for (const gamma of seasonal ? SMOOTHING_GRID.gamma : [0]) {
          const parameters = { alpha, beta, gamma, phi };
          const run = runSmoothing(values, seasonLength, parameters, beta > 0 ? withTrend : withoutTrend);
          if (!best || run.sse < best.sse) best = { parameters, state: run.state, sse: run.sse };
        }
      }
    }
  }
  return best!;
}

/**
 * Same period last season, `horizon` steps after the end of `values`:
 * y^_{T+h} = y_{T+h-m(k+1)}, k the whole part of (h-1)/m. With drift, each
 * season ahead adds the average change from one season to the next, (k+1)
 * times; without a season that is the textbook drift method.
 */
export function seasonalNaiveForecast(values: readonly number[], seasonLength: number, horizon: number, drift: boolean): number[] | undefined {
  const n = values.length;
  const m = Math.max(1, seasonLength);
  if (n < m || (drift && n <= m)) return undefined;
  let change = 0;
  if (drift) {
    for (let t = m; t < n; t += 1) change += values[t]! - values[t - m]!;
    change /= n - m;
  }
  const out: number[] = [];
  for (let step = 1; step <= horizon; step += 1) {
    const k = Math.floor((step - 1) / m);
    out.push(values[n - 1 + step - m * (k + 1)]! + (drift ? (k + 1) * change : 0));
  }
  return out;
}

/** The mean absolute change from one season to the next in `values`, the scale of MASE. */
export function seasonalNaiveScale(values: readonly number[], seasonLength: number): number | undefined {
  const m = Math.max(1, seasonLength);
  if (values.length <= m) return undefined;
  let total = 0;
  for (let t = m; t < values.length; t += 1) total += Math.abs(values[t]! - values[t - m]!);
  return total / (values.length - m);
}
