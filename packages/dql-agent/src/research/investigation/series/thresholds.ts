/**
 * THE FIXED NUMBERS. Every threshold the series programs apply, named once.
 * The floors (12 points, 2 seasons) and the 80% range are the build
 * contract's; the rest are this module's choices, each with its reason. No
 * benchmark shows any of them is the best value.
 */
import type { Grain } from '../../../ask-pipeline/intent.js';

export const SERIES_THRESHOLDS = {
  /** A forecast or an "unusual" check needs at least this many points... */
  minPoints: 12,
  /** ...and this many full seasons. */
  minSeasons: 2,
  /**
   * Average number of periods per non-zero value above which a series is
   * intermittent (the Syntetos, Boylan and Croston 2005 cut-off, 1.32).
   */
  intermittentInterval: 1.32,
  /** The forecast range's level when none is asked for. */
  forecastLevel: 0.8,
  /** The levels a forecast range may be asked at. */
  forecastLevelMin: 0.5,
  forecastLevelMax: 0.99,
  /** A forecast may reach at most this share of the history ahead (a third, textbook caution). */
  maxHorizonShare: 1 / 3,
  /** The backtest forecasts from at most this many origins, the latest. */
  backtestMaxOrigins: 36,
  /** "Forecast, backtested" needs the range scored at least this many times. */
  backtestMinScored: 8,
  /** A model beats the baseline when its backtest error is at least this share lower. */
  minSkill: 0.05,
  /** "Forecast, backtested" needs the range to have held at most this much less often than its level (0.8 needs 0.7). */
  coverageTolerance: 0.1,
  /**
   * Not in this data when even the baseline's range held this much less often
   * than its level (0.8 held under 0.6): far less, not a short run of misses.
   */
  coverageRefusalShortfall: 0.2,
  /** The "unusual" range's level when none is asked for. */
  unusualLevel: 0.99,
  /**
   * A history point this many robust standard deviations from the first fit
   * is left out of the second (the modified z-score cut-off of Iglewicz and
   * Hoaglin, 1993).
   */
  unusualTrimScore: 3.5,
  /** The "unusual" baseline reads at most this many seasons of history... */
  unusualHistorySeasons: 8,
  /** ...or, without a season, this many points. */
  unusualHistoryPointsWithoutSeason: 24,
  /** Past periods checked the same way to count how often the range held, the latest. */
  unusualMaxTests: 52,
  /** Each side of a level shift holds at least this many points... */
  shiftMinSegment: 3,
  /** ...and this share of the series. */
  shiftTrim: 0.1,
  /** A shift smaller than this many times the noise is not reported. */
  shiftMinNoiseUnits: 1,
  /** The shift test needs at least this many residual degrees of freedom. */
  shiftMinDegreesOfFreedom: 8,
  /** At most this many shifts are looked for, latest first. */
  shiftMaxBreaks: 3,
  /** Very noisy: the typical move from one period to the next is above this share of the typical level. */
  noisyShare: 0.5,
  /**
   * The level wanders (a random walk) when the robust correlation of each period-to-period change (of the residuals
   * from level, trend and season) with the one before is above this. Steady noise gives about -0.5, a random walk about
   * 0; halfway between. The shift test assumes independent noise, so a shift it finds in such a series is not claimed.
   */
  wanderingChangeCorrelation: -0.25,
  /**
   * A change too recent for the shift test (inside its trimmed tail): this many latest periods in a row, or more, all
   * outside the range "same period last season" missed by in the past, on the same side. With an 80% range, three in a
   * row on one side happen by chance about 2 times in 1,000.
   */
  recentRunMin: 3,
  /**
   * A question about a window of periods: values standing out are kept only after the Benjamini-Hochberg correction
   * for the number of periods checked, at this false-finding rate (the "unusual" level's own 1%).
   */
  windowFalseFindingRate: 0.01,
} as const;

/** Periods in one season, by grain. A year has no season inside it. */
export const DEFAULT_SEASON_LENGTH: Record<Grain, number> = {
  day: 7,
  week: 52,
  month: 12,
  quarter: 4,
  year: 1,
};

/**
 * A long gap, by grain: this many periods with no row in a row are no data, and a series is read from after the last
 * such run (the long-gap rule). A full season for every grain but the day, where it is four full weeks: a shop closed
 * for a week or two still counts those days as zero. Not moved by a season the caller sets.
 */
export const LONG_GAP_PERIODS: Record<Grain, number> = {
  day: 28,
  week: 52,
  month: 12,
  quarter: 4,
  year: 1,
};

/**
 * Two-sided standard normal quantiles for the levels an "unusual" range may
 * be asked at: the range is the expected value plus or minus this many
 * robust standard deviations.
 */
export const TWO_SIDED_NORMAL_Z: Readonly<Record<string, number>> = {
  '0.8': 1.2816,
  '0.9': 1.6449,
  '0.95': 1.96,
  '0.98': 2.3263,
  '0.99': 2.5758,
  '0.995': 2.807,
  '0.999': 3.2905,
};
