/**
 * PROGRAMS OVER ONE TIME SERIES: a forecast, "is this unusual" and "since
 * when did the level shift". Each takes a series the pipeline already
 * returned (period, value, grain) and returns the figures, the second label
 * line its method and checks earned, the checks with plain reasons, and the
 * computed facts any sentence about it must be built from. No program reads
 * data, writes SQL or calls a model: every number is arithmetic on the series,
 * and the same series always gives the same answer.
 */
import type { ExactDecimal } from '../../../analytical-execution-graph.js';
import type { Grain } from '../../../ask-pipeline/intent.js';
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import type { AnalysisLineId } from '@zlens/core';

/**
 * The second label line: what an answer proves. The shared trust-label type
 * (`@zlens/core`, trust/analysis-lines). The method and its checks choose it,
 * never a model.
 */
export type AnalysisLabelLineIdV1 = AnalysisLineId;

/** One period as the pipeline returned it: the bucket's first day and the metric. */
export interface SeriesPointInputV1 {
  period: string | Date;
  value: number | string | ExactDecimal | null | undefined;
}

export interface SeriesInputV1 {
  points: SeriesPointInputV1[];
  grain: Grain;
  /** Periods in one season. Defaults by grain (7 days, 52 weeks, 12 months, 4 quarters); 1 means no season. */
  seasonLength?: number;
  /**
   * A period inside the span with no value: `refuse` (the default), or `zero`
   * for an additive metric, where no rows means nothing happened. A ratio
   * with no rows is unknown, never zero.
   */
  gaps?: 'refuse' | 'zero';
  /**
   * The first period after the history, when the caller read the history up to a known end: the periods after the
   * last value and before it are inside the series, gaps like any other (B20). Without it the series ends at its last
   * value. Ask and Research pass it for a metric that adds up; the series they read no longer has its empty periods
   * added as zero rows.
   */
  end?: string;
  /** The metric's name, for the facts and the text. */
  label?: string;
}

/** A period of the prepared series: its first day, the words a reader sees, the value. */
export interface SeriesPointV1 { period: string; label: string; value: number }

export interface PreparedSeriesV1 {
  grain: Grain;
  seasonLength: number;
  label: string;
  points: SeriesPointV1[];
  values: number[];
  /** Periods inside the span that had no value and were counted as zero. */
  zeroFilled: number;
  /** The series is read from after its last full season or more with no row (the long-gap rule). */
  startsAfterGap?: SeriesStartsAfterGapV1;
}

/**
 * Where a series is read from when a run of periods with no row at least a full season long came before it: the first
 * period after the last such run. Nothing before it is read, and every answer says so in its own text.
 */
export interface SeriesStartsAfterGapV1 {
  /** The first period read, and its words. */
  period: string;
  label: string;
  /** Periods with no row just before it: the last run a full season or more long. */
  noRow: number;
  /** Periods before that run, which are not read either (with rows or not). */
  notRead: number;
  /** "The history starts on 2022-11-01: the 304 days before it have no rows." */
  sentence: string;
}

export type SeriesCheckIdV1 =
  | 'series_shape'
  | 'history_length'
  | 'intermittent'
  | 'level_shift'
  | 'horizon'
  | 'backtest'
  | 'beats_baseline'
  | 'range_held'
  | 'noise'
  | 'spread';

/** A check the method ran, did not run, or failed, with the reason in plain words. */
export interface SeriesCheckV1 { id: SeriesCheckIdV1; status: 'passed' | 'failed' | 'not_run'; reason: string }

export type SeriesRefusalReasonV1 =
  /** The periods are not a series of whole buckets, or values are missing. */
  | 'invalid_series'
  /** Fewer than 12 points or 2 full seasons. */
  | 'short_history'
  /** Mostly zeros: a point forecast or a typical range would mislead. */
  | 'intermittent'
  /** The level moved recently, so too little history describes the series now. */
  | 'recent_level_shift'
  /** The history holds a level shift nobody labelled. */
  | 'level_shift_in_history'
  /** Further ahead than the history supports. */
  | 'horizon_too_long'
  /** Too few past tests to state a range at the asked level. */
  | 'too_few_tests'
  /** In the backtest the range held far less often than its level says. */
  | 'range_did_not_hold'
  /** The series moves so much from one period to the next that a shift cannot be told from noise. */
  | 'noisy'
  /** The history repeats one value so often that no typical spread can be measured. */
  | 'flat_history';

/**
 * Not in this data: the program refused. The product shows the trust label
 * Not in this data with this message; there is no second label line.
 */
export interface SeriesRefusedV1 {
  status: 'refused';
  reason: SeriesRefusalReasonV1;
  message: string;
  checks: SeriesCheckV1[];
  facts: AskNarrationFactV1[];
}

/** A figure as the text states it: rounded to what its range supports. */
export interface RoundedFigureV1 {
  value: number;
  low: number;
  high: number;
  /** The rounding unit: 100 means the figures are stated to the nearest hundred. */
  step: number;
}

export type ForecastMethodIdV1 =
  | 'seasonal_naive'
  | 'seasonal_naive_drift'
  | 'holt_winters_additive'
  | 'damped_trend_smoothing'
  /** A model run outside this module and passed in, scored by the same backtest. */
  | 'outside_model';

/** How one candidate did in the rolling-origin backtest. */
export interface ForecastCandidateScoreV1 {
  id: ForecastMethodIdV1;
  label: string;
  /** Mean absolute error over every origin and step of the backtest. */
  mae: number;
  /** That error over the in-sample mean absolute change from one season to the next (MASE); undefined when the series never changes. */
  mase?: number;
  /** Sum of absolute errors over the sum of absolute actuals, as a percent (WAPE); undefined when every actual is zero. */
  errorPct?: number;
  /** 1 minus its error over the baseline's: 0.2 means a fifth less error than the baseline. */
  skill?: number;
  /** Times the range was scored (from earlier origins only) and held. */
  tested: number;
  held: number;
  /** The candidate was left out, and why. */
  skipped?: string;
}

export interface ForecastPointV1 {
  period: string;
  label: string;
  /** Steps ahead of the last period of history. */
  step: number;
  value: number;
  low: number;
  high: number;
  rounded: RoundedFigureV1;
}

/**
 * Why a forecast shows the baseline. `no_model_better` includes a model that
 * missed less on average but not at the farthest step the forecast reaches.
 * `model_range_not_checked`: a model was more accurate, but too few past
 * forecasts could be scored to check its range (its own contract sentence
 * since 3 Dec 2026).
 */
export type BaselineReasonV1 = 'no_model_better' | 'model_range_did_not_hold' | 'model_range_not_checked';

export interface ForecastAnsweredV1 {
  status: 'answered';
  labelLine: Extract<AnalysisLabelLineIdV1, 'forecast_backtested' | 'baseline_forecast'>;
  /** With `baseline_forecast`: why the baseline is shown. */
  baselineReason?: BaselineReasonV1;
  /**
   * The fixed sentence that goes with the line, chosen by the same checks
   * (`FORECAST_LINE_SENTENCES`), one for every reason (contract, 3 Dec 2026).
   */
  lineSentence: string;
  method: { id: ForecastMethodIdV1; label: string; parameters?: Record<string, number> };
  baseline: { id: 'seasonal_naive' | 'seasonal_naive_drift'; label: string };
  /** The range's level: 0.8 is an 80% range. */
  level: number;
  horizon: number;
  points: ForecastPointV1[];
  backtest: {
    /** Origins tested (each a forecast from the history up to it). */
    origins: number;
    /** The chosen method's range, scored from earlier origins only. */
    tested: number;
    held: number;
    coverage?: number;
    candidates: ForecastCandidateScoreV1[];
    baselineScore: ForecastCandidateScoreV1;
    methodScore: ForecastCandidateScoreV1;
  };
  history: {
    from: string;
    to: string;
    points: number;
    seasonLength: number;
    /** History starts after a level shift on this period. */
    startsAfterShift?: string;
    /** The series is read from after its last long gap. */
    startsAfterGap?: SeriesStartsAfterGapV1;
  };
  checks: SeriesCheckV1[];
  facts: AskNarrationFactV1[];
  /** The finding in plain words, built from the facts only. It never names a cause. */
  text: string;
}

export type ForecastResultV1 = ForecastAnsweredV1 | SeriesRefusedV1;

export interface UnusualCheckedV1 {
  status: 'checked';
  labelLine: Extract<AnalysisLabelLineIdV1, 'unusual_vs_history'>;
  target: SeriesPointV1;
  expected: number;
  /** The range as stated: for a series that has never been below zero, neither end is below zero. */
  range: { low: number; high: number; level: number };
  /** The measured half-width of the range either side of the expected value, before any floor at zero. */
  halfWidth?: number;
  rounded: RoundedFigureV1;
  /** How far the value sits from the expected one, in robust standard deviations. */
  score: number;
  unusual: boolean;
  direction: 'above' | 'below' | 'inside';
  history: {
    from: string;
    to: string;
    points: number;
    seasonLength: number;
    /** Past periods checked the same way, each against the history before it, and how often the range held. */
    tested: number;
    held: number;
    /** The series is read from after its last long gap. */
    startsAfterGap?: SeriesStartsAfterGapV1;
  };
  checks: SeriesCheckV1[];
  facts: AskNarrationFactV1[];
  text: string;
}

export type UnusualResultV1 = UnusualCheckedV1 | SeriesRefusedV1;

export interface LevelShiftV1 {
  /** The first period at the new level. */
  period: string;
  label: string;
  index: number;
  /** The move, net of season and trend: positive is up. */
  size: number;
  /** The typical period-to-period noise around the fitted level. */
  noise: number;
  /** |size| / noise. */
  sizeInNoise: number;
  /** The test statistic and the value it had to pass. */
  statistic: number;
  critical: number;
  rounded: { size: number; noise: number; step: number };
}

export interface LevelShiftCheckedV1 {
  status: 'checked';
  labelLine: Extract<AnalysisLabelLineIdV1, 'unusual_vs_history'>;
  /** The latest shift, when one stands out. */
  shift?: LevelShiftV1;
  /**
   * Shifts found, oldest first: the strongest, then any after it (the search
   * looks forward from the strongest, so the last one is the latest; a shift
   * before the strongest is not looked for).
   */
  shifts: LevelShiftV1[];
  history: { from: string; to: string; points: number; seasonLength: number; startsAfterGap?: SeriesStartsAfterGapV1 };
  checks: SeriesCheckV1[];
  facts: AskNarrationFactV1[];
  text: string;
}

export type LevelShiftResultV1 = LevelShiftCheckedV1 | SeriesRefusedV1;
