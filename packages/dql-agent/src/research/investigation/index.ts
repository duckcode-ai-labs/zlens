export type * from './types.js';
export { runInvestigation, DEFAULT_INVESTIGATION_LIMITS } from './loop.js';
export { planInvestigationFrame, investigationWindowsFor, frameNeedsFreshness as investigationFrameNeedsFreshness, type InvestigationFramePlan, type InvestigationFramePlanResult } from './frame.js';
export { buildInvestigationReport, MATERIAL_CHANGE_PCT as INVESTIGATION_MATERIAL_CHANGE_PCT } from './report.js';
export {
  breakdownAnswer, breakdownAnswerText, breakdownAddsUpExactly, breakdownFiguresGoverned,
  EXACT_BREAKDOWN_LINE, EXACT_RESIDUAL_FRACTION, SPREAD_OUT_SENTENCE,
  type BreakdownAnswerV1, type BreakdownCheckV1, type BreakdownCheckId,
} from './breakdown-answer.js';
