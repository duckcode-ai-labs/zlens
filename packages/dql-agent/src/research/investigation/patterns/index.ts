/**
 * The pattern scan: which segments have a clearly different rate of an
 * outcome, reported as a pattern, never a cause. Nothing in the product calls
 * it yet.
 */
export type * from './types.js';
export { PATTERN_THRESHOLDS, NORMAL_Z_95, FISHER_RELATIVE_TOLERANCE } from './thresholds.js';
export { planPatternScan, planPatternCombinations, resolvePatternLimits, eventOutcome, rateOutcome, combinationMembers } from './plan.js';
export { readPatternCounts, prepareStageOne, separationErrorShare, type PatternCountTableV1, type PatternCountCellV1, type PatternMemberV1, type PreparedDimensionV1, type PatternStageOneV1 } from './counts.js';
export { scanPatterns, type PatternScanRunInputV1 } from './scan.js';
export { runPatternScan, type PatternReadingRunnerV1 } from './run.js';
export { fisherExactTwoSided, rateRatio, benjaminiHochberg, cramersV, mantelHaenszelRatio, logFactorial, logChoose, type TwoByTwoV1, type RateRatioV1, type BenjaminiHochbergV1 } from './stats.js';
export { patternWordingProblems, patternWordingAllowed, statedPercent, statedRatio, statedPoints, formatStated } from './wording.js';
export { syntheticData, syntheticReadingRunner, seededRandom, type SyntheticDataV1, type SyntheticDimensionV1 } from './synthetic.js';
