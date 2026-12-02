/**
 * THE PATTERN SCAN: WHAT GOES WITH AN OUTCOME. For a yes-or-no outcome per
 * row (churned, converted, delivered late), or a rate whose numerator counts
 * rows of its denominator, the scan finds the segments (one dimension's
 * member, or a pair of members, or three) whose rate is clearly different from
 * everyone else's, after correcting for how many segments it looked at.
 *
 * It reports a pattern, never a cause: the second label line is always
 * "Pattern, not proven cause". Every number comes from counts the pipeline
 * returned, through fixed arithmetic; the same counts always give the same
 * answer. Nothing here reads data, writes SQL or calls a model.
 */
import type { AnalyticalIntentV1, Grain, IntentMeasure, IntentPredicate } from '../../../ask-pipeline/intent.js';
import type { ExecutedRows } from '../../../ask-pipeline/execute.js';
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import type { AnalysisLineId } from '@zlens/core';

/**
 * The second label line: what an answer proves. The shared trust-label type
 * (`@zlens/core`, trust/analysis-lines), copied from the build contract,
 * section 2. A pattern scan only ever carries `pattern_not_cause`.
 */
export type AnalysisLabelLineIdV1 = AnalysisLineId;
export type PatternLabelLineIdV1 = Extract<AnalysisLabelLineIdV1, 'pattern_not_cause'>;

/** One aggregate the readings compute: a governed measure or metric, or a column with its aggregation. */
export interface PatternMeasureV1 {
  ref: string;
  /** Required for a `column:` ref. */
  aggregation?: IntentMeasure['aggregation'];
  /** A restriction for this measure only: the events are the rows where the outcome happened. */
  scope?: IntentPredicate[];
}

/**
 * The outcome. `rows` counts the population (customers, orders, sessions);
 * `events` counts those of them with the outcome. Both must be counts, and
 * events never more than rows: a rate per row is what is tested.
 */
export interface PatternOutcomeV1 {
  kind: 'event' | 'rate';
  /** The outcome's name, as in "a churn rate of 8.4%". */
  label: string;
  /** What a row is, plural: "customers". */
  rowsLabel: string;
  /** How the events read after a count: "churned" in "1,240 customers, 104 churned". Defaults to "with <label>". */
  eventsLabel?: string;
  rows: PatternMeasureV1;
  events: PatternMeasureV1;
}

export interface PatternDimensionInputV1 {
  ref: string;
  /** The words a reader sees: "billing plan". */
  label: string;
  /** The result column that holds it, when the caller knows the name. */
  column?: string;
  /**
   * When the field is recorded. `after_outcome` (a cancellation reason, the
   * last login after churn) leaves it out of the scan and names it. Unset:
   * unknown, and a field that splits the outcome almost perfectly is left out
   * for the same reason. `before_outcome`: the caller vouches for it, and it
   * is kept with a warning if it splits the outcome almost perfectly.
   */
  timing?: 'before_outcome' | 'after_outcome';
}

export interface PatternScanLimitsV1 {
  maxDimensions: number;
  maxReadings: number;
  maxMembers: number;
  maxMembersRead: number;
  pairMembers: number;
  tripleMembers: number;
  maxTripleDimensions: number;
}

export interface PatternScanInputV1 {
  outcome: PatternOutcomeV1;
  /** Candidate dimensions, most useful first; the scan keeps the first `maxDimensions`. */
  dimensions: PatternDimensionInputV1[];
  /** Filters every reading carries (the population asked about). */
  baseFilters?: IntentPredicate[];
  /** The period the rows fall in, half-open. */
  window?: { timeRef: string; start: string; end: string; grain?: Grain; label?: string };
  /** Pairs of dimensions are scanned unless `pairs` is false; three-way only when `triples` is true. */
  combinations?: { pairs?: boolean; triples?: boolean };
  limits?: Partial<PatternScanLimitsV1>;
  /** The false discovery rate (0.05 unless asked). */
  falseDiscoveryRate?: number;
}

export type PatternReadingKindV1 = 'total' | 'single' | 'pair' | 'triple';

/**
 * One aggregate reading the pipeline runs, as the investigation programs ask
 * for theirs: an intent, never SQL. Rows and events by the listed dimensions
 * (none for the total), every member kept unless `members` lists the ones a
 * filter keeps.
 */
export interface PatternReadingV1 {
  id: string;
  kind: PatternReadingKindV1;
  /** What it reads, in words, for the receipt. */
  label: string;
  /** Dimension refs it groups by, in the plan's order. */
  dimensions: string[];
  /** Per dimension ref: the member values a filter keeps; absent when every member is kept. */
  members?: Record<string, Array<string | number | boolean>>;
  intent: AnalyticalIntentV1;
}

/** What running a reading returned. `InvestigationQueryResult` (research/investigation/context.ts) has this shape. */
export type PatternReadingOutcomeV1 =
  | { status: 'answered'; id?: string; rows: Pick<ExecutedRows, 'columns' | 'rows' | 'rowCount'> & Partial<Pick<ExecutedRows, 'truncated' | 'columnsMeta'>>; aiSql?: boolean }
  | { status: 'no_rows'; id?: string }
  | { status: 'unanswered'; id?: string; message: string }
  | { status: 'stopped'; reason: string };

/** A dimension the plan kept, with where it ranks. */
export interface PatternDimensionV1 {
  ref: string;
  label: string;
  column?: string;
  timing?: PatternDimensionInputV1['timing'];
  /** 0 for the first dimension the plan kept. */
  index: number;
}

export type PatternLeftOutReasonV1 =
  /** More dimensions than the plan scans. */
  | 'over_dimension_cap'
  /** The caller marked it as recorded after the outcome. */
  | 'recorded_after_outcome'
  /** It splits the outcome almost perfectly: likely recorded after it. */
  | 'separates_outcome'
  /** Its single reading returned too many members, or was cut short. */
  | 'too_many_members'
  /** Its counts do not add up to the overall total (a join that repeats rows, a filter that differs). */
  | 'does_not_add_up'
  /** Its reading did not answer. */
  | 'reading_failed'
  /** The reading budget ran out before it. */
  | 'over_reading_cap'
  /** Smaller members beyond the cap, counted together and not tested. */
  | 'members_over_cap'
  /** A dimension the readings found no rows for. */
  | 'no_members';

export interface PatternLeftOutV1 {
  kind: 'dimension' | 'members' | 'pair' | 'triple';
  /** The dimension refs concerned. */
  dimensions: Array<{ ref: string; label: string }>;
  reason: PatternLeftOutReasonV1;
  /** Plain words. */
  detail: string;
  /** For `members_over_cap`: how many members and rows were counted together. */
  members?: number;
  rows?: number;
}

/** The first stage of a scan: the total and one reading per dimension. */
export interface PatternPlanV1 {
  version: 1;
  outcome: PatternOutcomeV1;
  dimensions: PatternDimensionV1[];
  baseFilters: IntentPredicate[];
  window?: PatternScanInputV1['window'];
  combinations: { pairs: boolean; triples: boolean };
  limits: PatternScanLimitsV1;
  falseDiscoveryRate: number;
  /** The total and single readings, to run first. */
  readings: PatternReadingV1[];
  leftOut: PatternLeftOutV1[];
}

/** The second stage: pair (and three-way) readings, planned from the first stage's counts. */
export interface PatternCombinationPlanV1 {
  readings: PatternReadingV1[];
  leftOut: PatternLeftOutV1[];
}

export type PatternCheckIdV1 =
  | 'outcome_counts'
  | 'data_floor'
  | 'readings'
  | 'adds_up'
  | 'recorded_after_outcome'
  | 'separation'
  | 'segment_floor'
  | 'multiple_comparisons'
  | 'simplest_segment'
  | 'simpsons_paradox'
  | 'correlated_dimensions';

export interface PatternCheckV1 { id: PatternCheckIdV1; status: 'passed' | 'failed' | 'not_run'; reason: string }

export interface PatternConditionV1 {
  dimension: { ref: string; label: string };
  member: {
    /** The member's identity: its raw value, with an empty value as one member. */
    key: string;
    value: unknown;
    /** "(not set)" for an empty value. */
    label: string;
  };
}

/** Figures as the text states them, no more precise than they deserve. */
export interface PatternRoundedV1 {
  /** Rates as percents. */
  ratePct: number;
  otherRatePct: number;
  ratio: number;
  low: number;
  high: number;
  /** The difference in percentage points. */
  points: number;
}

export interface PatternSimpsonV1 {
  /** The dimension held fixed. */
  within: { ref: string; label: string };
  /** The ratio with that dimension held fixed (Mantel-Haenszel): on the other side of 1 from the overall ratio. */
  ratioWithin: number;
  roundedRatioWithin: number;
  /** Levels of that dimension where the segment's own ratio points the other way, of the levels with rows on both sides. */
  levelsReversed: number;
  levels: number;
}

/** A finding the scan reports: a segment whose rate stood out after correction. */
export interface PatternFindingV1 {
  id: string;
  rank: number;
  conditions: PatternConditionV1[];
  /** 1 for one dimension, 2 for a pair, 3 for three. */
  order: number;
  /** "billing plan is monthly and region is EMEA". */
  words: string;
  rows: number;
  events: number;
  rate: number;
  others: { rows: number; events: number; rate: number };
  ratio: number;
  /** The 95% range for the ratio, before correcting for the number scanned. */
  low: number;
  high: number;
  /** rate - others' rate, as a fraction. */
  difference: number;
  excessEvents: number;
  direction: 'higher' | 'lower';
  pValue: number;
  /** The Benjamini-Hochberg q-value: at most the false discovery rate. */
  qValue: number;
  rounded: PatternRoundedV1;
  /** Held within the levels of another dimension, the ratio points the other way (Simpson's paradox). */
  simpson?: PatternSimpsonV1;
  /** Findings on dimensions too alike to tell apart from this one, reported with it. */
  alike: Array<{ id: string; words: string; ratio: number; roundedRatio: number; overlap: number }>;
  /** Parents this finding stands in for: their rate stood out only through this segment. */
  standsInFor: Array<{ id: string; words: string }>;
  factId: string;
  /** The finding in plain words, built from its facts only. */
  text: string;
}

export interface PatternCorrelatedGroupV1 {
  dimensions: Array<{ ref: string; label: string }>;
  /** The strongest Cramer's V between two of them. */
  association: number;
}

export interface PatternScanSummaryV1 {
  /** Segments tested (rows on both sides at the floor): the number the correction divides by. */
  tested: number;
  /** Of those, by order. */
  testedByOrder: { single: number; pair: number; triple: number };
  /** Segments looked at but below the row floor, never tested. */
  belowFloor: number;
  /** Tested, but below the event floor: they count in the correction and are never reported. */
  belowEventFloor: number;
  /** Segments whose rate stood out after the correction. */
  standOut: number;
  /** Of those, the ones reported after preferring the simplest segment and grouping alike findings. */
  reported: number;
  /** Dimensions scanned. */
  dimensions: number;
}

export interface PatternReadingRecordV1 {
  id: string;
  kind: PatternReadingKindV1;
  label: string;
  status: 'answered' | 'no_rows' | 'unanswered' | 'stopped' | 'not_run';
  /** The query id the host gave it, when there was one. */
  queryId?: string;
  aiSql?: boolean;
  message?: string;
}

interface PatternScanCommonV1 {
  outcome: { label: string; rowsLabel: string };
  overall: { rows: number; events: number; rate: number };
  falseDiscoveryRate: number;
  scanned: PatternScanSummaryV1;
  correlated: PatternCorrelatedGroupV1[];
  leftOut: PatternLeftOutV1[];
  readings: PatternReadingRecordV1[];
  /** Some figures came from AI-written SQL. */
  anyAiSql: boolean;
  checks: PatternCheckV1[];
  facts: AskNarrationFactV1[];
  text: string;
}

/** Segments stand out. The product shows "Pattern, not proven cause" with the fixed sentence. */
export interface PatternFoundV1 extends PatternScanCommonV1 {
  status: 'found';
  labelLine: PatternLabelLineIdV1;
  /** The contract's fixed sentence for the line, from the shared trust-label module. */
  lineSentence: string;
  findings: PatternFindingV1[];
  /** Findings past `maxFindings`, counted. */
  moreFindings: number;
}

/**
 * Nothing stands out after correcting for the number scanned: a result of its
 * own. The product shows the trust label Not in this data with `text`, and no
 * second line (proposal, section 3.2).
 */
export interface PatternNothingStandsOutV1 extends PatternScanCommonV1 {
  status: 'nothing_stands_out';
  findings: [];
}

export type PatternRefusalReasonV1 =
  /** No dimension is left to scan. */
  | 'no_dimensions'
  /** The total reading did not answer. */
  | 'no_total'
  /** Fewer rows or events overall than a segment and everyone else need. */
  | 'too_little_data'
  /** The outcome is not a count of rows with an event (fractions, or more events than rows). */
  | 'not_a_share';

/** Not in this data: the scan could not run. */
export interface PatternRefusedV1 {
  status: 'refused';
  reason: PatternRefusalReasonV1;
  message: string;
  leftOut: PatternLeftOutV1[];
  readings: PatternReadingRecordV1[];
  checks: PatternCheckV1[];
  facts: AskNarrationFactV1[];
}

export type PatternScanResultV1 = PatternFoundV1 | PatternNothingStandsOutV1 | PatternRefusedV1;
