/**
 * THE FIXED SENTENCES OF THE FORECAST LINES, copied word for word from the
 * advanced analytics build contract (section 2), like the label ids in
 * `types.ts`; a later change points both at the shared trust-label module.
 * The forecast's checks choose the sentence, never a model.
 */
import type { AnalysisLabelLineIdV1 } from './types.js';

export const FORECAST_LINE_SENTENCES = {
  forecast_backtested: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
  /** `baseline_forecast` when no model did better than the baseline. */
  baseline_no_model_better: 'No model did better than "same period last season" in the test.',
  /** `baseline_forecast` when a model was more accurate but its own range did not hold. */
  baseline_model_range_did_not_hold: 'A model was more accurate in the test, but its range did not hold, so this shows the simple baseline.',
} as const satisfies Record<string, string>;

/** The label line ids a forecast can carry. */
export type ForecastLabelLineIdV1 = Extract<AnalysisLabelLineIdV1, 'forecast_backtested' | 'baseline_forecast'>;
