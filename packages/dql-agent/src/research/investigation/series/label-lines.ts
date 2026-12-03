/**
 * THE FIXED SENTENCES OF THE FORECAST LINES, from the shared trust-label
 * module (`@zlens/core`, trust/analysis-lines), which holds the advanced
 * analytics build contract's words (section 2). The forecast's checks choose
 * the sentence, never a model.
 */
import { analysisLineSentence } from '@zlens/core';
import type { AnalysisLabelLineIdV1 } from './types.js';

export const FORECAST_LINE_SENTENCES = {
  forecast_backtested: analysisLineSentence('forecast_backtested')!,
  /** `baseline_forecast` when no model did better than the baseline. */
  baseline_no_model_better: analysisLineSentence('baseline_forecast')!,
  /** `baseline_forecast` when a model was more accurate but its own range did not hold. */
  baseline_model_range_did_not_hold: analysisLineSentence('baseline_forecast', 'model_range_did_not_hold')!,
  /** `baseline_forecast` when a model was more accurate but too few tests could check its range (contract, 3 Dec 2026). */
  baseline_model_range_not_checked: analysisLineSentence('baseline_forecast', 'model_range_not_checked')!,
} as const satisfies Record<string, string>;

/** The label line ids a forecast can carry. */
export type ForecastLabelLineIdV1 = Extract<AnalysisLabelLineIdV1, 'forecast_backtested' | 'baseline_forecast'>;
