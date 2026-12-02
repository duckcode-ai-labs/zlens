/**
 * THE FIXED NUMBERS. Every threshold the pattern scan applies, named once.
 * The floors (100 rows, 10 events) and the Benjamini-Hochberg correction are
 * the advanced analytics build contract's (section 3); the rest are this
 * module's choices, each with its reason. No benchmark shows any of them is
 * the best value.
 */

export const PATTERN_THRESHOLDS = {
  /** A segment is tested only with at least this many rows (the contract's floor)... */
  minRows: 100,
  /** ...and reported only with at least this many events (the contract's floor). */
  minEvents: 10,
  /**
   * Everyone else, the group a segment is compared with, needs the same
   * floors: a rate from a handful of rows is no comparison (Power BI's key
   * influencers ask for at least 10 in each comparison state).
   */
  minComparisonRows: 100,
  minComparisonEvents: 10,
  /**
   * The expected share of false findings among the findings reported
   * (Benjamini-Hochberg's false discovery rate). 5%, the convention.
   */
  falseDiscoveryRate: 0.05,
  /** The level of the range stated for each ratio. */
  intervalLevel: 0.95,
  /**
   * Dimensions scanned at most, in the caller's order. Five keep every pair
   * inside `maxReadings`: 1 total + 5 single + 10 pair readings = 16.
   */
  maxDimensions: 5,
  /**
   * Readings a scan may ask for, total and single readings included. The
   * investigation's own budget is 20 statements (`DEFAULT_INVESTIGATION_LIMITS`);
   * this leaves room for the reading that framed the question.
   */
  maxReadings: 16,
  /**
   * Members of one dimension tested as segments, the largest first (Snowflake's
   * Contribution Explorer uses 25). The rest count toward every total as one
   * "other members" group, which is never reported as a segment.
   */
  maxMembers: 25,
  /** A single reading returning more members than this is too fine to scan: the dimension is left out. */
  maxMembersRead: 500,
  /**
   * Members of each dimension a pair reading keeps, the largest first, so a
   * pair reading returns at most 21 x 21 cells (each list plus "not set"),
   * under the pipeline's 500-row bound.
   */
  pairMembers: 20,
  /** The same for a three-way reading: at most 8 x 8 x 8 = 512 cells is too many, so 7 (7 x 7 x 7 = 343). */
  tripleMembers: 7,
  /** Three-way readings combine only the first this many usable dimensions (4 readings). */
  maxTripleDimensions: 4,
  /**
   * A dimension whose members split the outcome almost perfectly is left
   * out unless the caller says it is recorded before the outcome: predicting
   * each member's majority leaves at most this share of the errors that
   * predicting the overall majority leaves. Near-perfect separation usually
   * means the field is written after the outcome (a cancellation reason).
   */
  separationErrorShare: 0.05,
  /**
   * Two dimensions this associated (Cramer's V, 0 none to 1 identical) are too
   * alike to tell apart: their findings are reported as one group.
   */
  correlatedAssociation: 0.8,
  /**
   * Two findings in a correlated group are the same finding when this share of
   * the smaller one's rows lie in both.
   */
  alikeOverlap: 0.8,
  /** Findings returned, ranked; the rest are counted. */
  maxFindings: 20,
  /** Findings the text states, the top ones. */
  maxFindingsInText: 3,
} as const;

/** The two-sided standard normal quantile for the 95% range (Katz's interval for a ratio of rates). */
export const NORMAL_Z_95 = 1.959963984540054;

/**
 * Two-sided p-values are compared with a relative tolerance when summing the
 * tables "as unlikely as the one seen" (R's `fisher.test` uses 1 + 1e-7), so a
 * tie is not lost to float residue.
 */
export const FISHER_RELATIVE_TOLERANCE = 1e-7;
