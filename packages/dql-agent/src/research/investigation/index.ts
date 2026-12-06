export type * from './types.js';
export { runInvestigation, DEFAULT_INVESTIGATION_LIMITS } from './loop.js';
export { planInvestigationFrame, investigationWindowsFor, frameNeedsFreshness as investigationFrameNeedsFreshness, type InvestigationFramePlan, type InvestigationFramePlanResult } from './frame.js';
export { buildInvestigationReport, MATERIAL_CHANGE_PCT as INVESTIGATION_MATERIAL_CHANGE_PCT } from './report.js';
export {
  breakdownAnswer, breakdownAnswerText, breakdownAddsUpExactly, breakdownFiguresGoverned,
  breakdownPeriodTotals, certifiedBreakdownChecks, matchesCertifiedAnswer, incompletePeriodAnswerText, breakdownRecipeStatus, signedFindingLine, dayWords, readerTimeZone,
  EXACT_BREAKDOWN_LINE, EXACT_RESIDUAL_FRACTION, SPREAD_OUT_SENTENCE, BREAKDOWN_COMPARISON,
  type BreakdownAnswerV1, type BreakdownCheckV1, type BreakdownCheckId,
  type BreakdownRecipeRefV1, type BreakdownRecipeStatusV1, type SignedFindingStatusV1,
  type CertifiedBreakdownCheckV1, type CertifiedBreakdownCheckId,
} from './breakdown-answer.js';
export {
  ADVANCED_VERDICT_THRESHOLDS, offsettingMovers, simpsonsParadox, strongestDrillParent,
  type OffsettingMoversV1, type SimpsonsParadoxV1,
} from './verdicts.js';
export {
  runSeriesInvestigation, seriesAnswerText, seriesFilters, completeSeriesEnd, SERIES_HISTORY_SPAN, FORECAST_CERTAINTY_WORDS,
  type SeriesAnswerV1, type SeriesFrameV1, type SeriesInvestigationOutcome, type SeriesProgramKind, type SeriesRequestV1,
  type SeriesPointViewV1, type ForecastTrackRecordV1, type ForecastRecipeStatusV1,
} from './series-answer.js';
export {
  forecastLedgerEntries, forecastTrackRecord, parseForecastLedgerEntry, sameForecastSeries, TRACK_RECORD_MAX_PERIODS,
  type ForecastLedgerEntryV1,
} from './forecast-ledger.js';
export {
  runPatternInvestigation, patternAnswerText, patternOutcomeOf, PATTERN_CANDIDATE_DIMENSIONS,
  type PatternAnswerV1, type PatternInvestigationOutcome,
} from './pattern-answer.js';
