/**
 * THE SCAN. From the counts the readings returned, every segment (a member of
 * one dimension, or of two or three together) is set against everyone else:
 * its rate, theirs, the ratio with its 95% range, the difference in points,
 * its rows and events, and an exact p-value. Then the honesty controls:
 *
 * - Floors: a segment is tested only with at least 100 rows on each side, and
 *   reported only with at least 10 events on each side. A segment under the
 *   event floor still counts as tested (it was looked at), so the correction
 *   is never made smaller by the outcome itself.
 * - The Benjamini-Hochberg correction over every segment tested, with that
 *   number reported; when nothing passes, "nothing stands out" is the result.
 * - The simplest segment: a pair is reported only when, inside each of its two
 *   members, it differs from the rest of that member; and a member whose rate
 *   stands out only through one pair is reported through that pair.
 * - Simpson's paradox: a finding whose ratio points the other way once another
 *   dimension is held fixed is flagged.
 * - Leakage and look-alikes: fields recorded after the outcome are left out
 *   and named; dimensions too alike to tell apart are reported as one group.
 *
 * It says what goes with the outcome, never what causes it.
 */
import { analysisLineSentence } from '@zlens/core';
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import { prepareStageOne, readingRecord, readPatternCounts, type PatternCountTableV1, type PatternMemberV1, type PreparedDimensionV1 } from './counts.js';
import { benjaminiHochberg, cramersV, fisherExactTwoSided, interactionTest, mantelHaenszelRatio, rateRatio, type TwoByTwoV1 } from './stats.js';
import { NORMAL_Z_95, PATTERN_THRESHOLDS } from './thresholds.js';
import type {
  PatternCheckV1, PatternCombinationPlanV1, PatternCorrelatedGroupV1, PatternFindingV1, PatternLeftOutV1, PatternPlanV1,
  PatternReadingOutcomeV1, PatternReadingRecordV1, PatternRefusalReasonV1, PatternScanResultV1, PatternScanSummaryV1, PatternSimpsonV1,
} from './types.js';
import { capitalize, formatCount, formatStated, listWords, plainPercent, statedPercent, statedPoints, statedRatio, type StatedFigureV1 } from './wording.js';

export interface PatternScanRunInputV1 {
  plan: PatternPlanV1;
  /** The second stage's readings, as `planPatternCombinations` planned them (absent: singles only). */
  combinations?: PatternCombinationPlanV1;
  /** What each reading returned, by reading id. */
  outcomes: Readonly<Record<string, PatternReadingOutcomeV1 | undefined>>;
}

interface Counts { rows: number; events: number }
interface Condition { prepared: PreparedDimensionV1; member: PatternMemberV1 }

interface Segment {
  id: string;
  conditions: Condition[];
  rows: number;
  events: number;
  table: TwoByTwoV1;
  pValue: number;
  qValue: number;
  eventFloor: boolean;
  passed: boolean;
}

/** A combination reading that answered and adds up, with how to look its cells up. */
interface Combination {
  table: PatternCountTableV1;
  /** Per position in the reading: the prepared dimension. */
  dimensions: PreparedDimensionV1[];
  /** Per position: the member keys a filter kept, or undefined for every member. */
  kept: Array<Set<string> | undefined>;
  cells: Map<string, Counts>;
}

const conditionId = (condition: Condition) => `${condition.prepared.dimension.index}:${JSON.stringify(condition.member.key)}`;
const segmentId = (conditions: readonly Condition[]) => conditions.map(conditionId).join('&');
const dimensionKey = (refs: readonly string[]) => JSON.stringify([...refs].sort());
const sumCounts = (items: readonly Counts[]): Counts => items.reduce((acc, item) => ({ rows: acc.rows + item.rows, events: acc.events + item.events }), { rows: 0, events: 0 });

function memberWords(condition: Condition): string {
  const { member, prepared } = condition;
  return member.label === '(not set)' ? `${prepared.dimension.label} is not set` : `${prepared.dimension.label} is ${member.label}`;
}

const wordsOf = (conditions: readonly Condition[]) => conditions.map(memberWords).join(' and ');

function refused(reason: PatternRefusalReasonV1, message: string, rest: { leftOut: PatternLeftOutV1[]; readings: PatternReadingRecordV1[]; checks: PatternCheckV1[] }): PatternScanResultV1 {
  return {
    status: 'refused', reason, message, ...rest,
    facts: [{ factId: 'f-refusal', kind: 'pattern_refusal', details: { reason, message } }],
  };
}

const LEFT_OUT_WORDS: Record<PatternLeftOutV1['reason'], string> = {
  over_dimension_cap: 'past the dimension cap',
  recorded_after_outcome: 'recorded after the outcome',
  separates_outcome: 'splits the outcome almost perfectly',
  too_many_members: 'too many members',
  does_not_add_up: 'counts do not add up to the total',
  reading_failed: 'could not be read',
  over_reading_cap: 'past the reading budget',
  members_over_cap: 'smaller members counted together',
  no_members: 'no rows',
};

/** The scan, from the readings' outcomes. Pure: the same outcomes always give the same result. */
export function scanPatterns(input: PatternScanRunInputV1): PatternScanResultV1 {
  const { plan } = input;
  const rate = plan.falseDiscoveryRate;
  const stage = prepareStageOne(plan, input.outcomes);
  const combinationReadings = input.combinations?.readings ?? [];
  const readings = [...stage.records, ...combinationReadings.map((reading) => readingRecord(reading, input.outcomes[reading.id]))];
  const leftOut: PatternLeftOutV1[] = [...plan.leftOut, ...stage.leftOut, ...(input.combinations?.leftOut ?? [])];
  const afterOutcome = plan.leftOut.filter((item) => item.reason === 'recorded_after_outcome').map((item) => item.dimensions[0]!.label);
  const readsFailed = readings.filter((record) => record.status !== 'answered');
  const checks: PatternCheckV1[] = [
    readsFailed.length
      ? { id: 'readings', status: 'failed', reason: `${readsFailed.length} of ${readings.length} readings did not answer: ${readsFailed.map((record) => record.label).join('; ')}` }
      : { id: 'readings', status: 'passed', reason: `all ${readings.length} readings answered` },
    {
      id: 'recorded_after_outcome', status: 'passed',
      reason: afterOutcome.length ? `left out as recorded after the outcome: ${afterOutcome.join(', ')}` : 'no dimension is marked as recorded after the outcome',
    },
    ...stage.checks,
  ];
  const base = () => ({ leftOut, readings, checks });
  if (plan.dimensions.length === 0) {
    const named = leftOut.filter((item) => item.kind === 'dimension').map((item) => `${item.dimensions[0]!.label} (${LEFT_OUT_WORDS[item.reason]})`);
    return refused('no_dimensions', `No dimension is left to scan${named.length ? `: ${listWords(named)}` : ''}.`, base());
  }
  if (stage.totalProblem || !stage.total) {
    return refused(stage.totalProblem?.reason ?? 'no_total', stage.totalProblem?.message ?? 'The overall counts could not be read.', base());
  }
  const total = stage.total;
  const outcome = plan.outcome;
  const eventsLabel = outcome.eventsLabel ?? `with ${outcome.label}`;
  const needRows = PATTERN_THRESHOLDS.minRows + PATTERN_THRESHOLDS.minComparisonRows;
  const needEvents = PATTERN_THRESHOLDS.minEvents + PATTERN_THRESHOLDS.minComparisonEvents;
  if (total.rows < needRows || total.events < needEvents) {
    checks.push({ id: 'data_floor', status: 'failed', reason: `${formatCount(total.rows)} ${outcome.rowsLabel} and ${formatCount(total.events)} events overall; a segment and everyone else need ${PATTERN_THRESHOLDS.minRows} rows and ${PATTERN_THRESHOLDS.minEvents} events each` });
    return refused(
      'too_little_data',
      `There are ${formatCount(total.rows)} ${outcome.rowsLabel} and ${formatCount(total.events)} ${eventsLabel}: too few to compare a segment with everyone else, which needs at least ${needRows} ${outcome.rowsLabel} and ${needEvents} events.`,
      base(),
    );
  }
  checks.push({ id: 'data_floor', status: 'passed', reason: `${formatCount(total.rows)} ${outcome.rowsLabel} and ${formatCount(total.events)} events overall` });
  if (stage.dimensions.length === 0) {
    const named = leftOut.filter((item) => item.kind === 'dimension').map((item) => `${item.dimensions[0]!.label} (${LEFT_OUT_WORDS[item.reason]})`);
    return refused('no_dimensions', `No dimension could be scanned${named.length ? `: ${listWords(named)}` : ''}.`, base());
  }

  // The combination readings that answered and add up.
  const byRef = new Map(stage.dimensions.map((prepared) => [prepared.dimension.ref, prepared]));
  const combinations = new Map<string, Combination>();
  for (const reading of combinationReadings) {
    const named = reading.dimensions.map((dimensionRef) => ({ ref: dimensionRef, label: byRef.get(dimensionRef)?.dimension.label ?? dimensionRef }));
    const words = listWords(named.map((item) => item.label));
    const kind = reading.kind === 'triple' ? 'triple' : 'pair';
    const dimensions = reading.dimensions.map((dimensionRef) => byRef.get(dimensionRef));
    if (dimensions.some((item) => !item)) continue;
    const read = readPatternCounts(reading, input.outcomes[reading.id], plan.dimensions);
    if (!read.ok) {
      leftOut.push({ kind, dimensions: named, reason: read.problem === 'truncated' ? 'too_many_members' : read.problem === 'not_counts' ? 'does_not_add_up' : 'reading_failed', detail: `${words} together: ${read.detail}` });
      continue;
    }
    const prepared = dimensions as PreparedDimensionV1[];
    const kept = reading.dimensions.map((dimensionRef) => {
      const values = reading.members?.[dimensionRef];
      return values ? new Set(values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value)))) : undefined;
    });
    const problem = combinationProblem(read.table, prepared, kept, total);
    if (problem) {
      leftOut.push({ kind, dimensions: named, reason: 'does_not_add_up', detail: `${words} together: ${problem}` });
      continue;
    }
    stage.anyAiSql ||= read.table.aiSql;
    const cells = new Map(read.table.cells.map((cell) => [JSON.stringify(cell.keys), { rows: cell.rows, events: cell.events }]));
    combinations.set(dimensionKey(reading.dimensions), { table: read.table, dimensions: prepared, kept, cells });
  }

  /** Counts for a set of conditions, or undefined when no reading covers them. */
  const countsOf = (conditions: readonly Condition[]): Counts | undefined => {
    if (conditions.length === 0) return total;
    if (conditions.length === 1) return conditions[0]!.member;
    const combination = combinations.get(dimensionKey(conditions.map((condition) => condition.prepared.dimension.ref)));
    if (!combination) return undefined;
    const keys = combination.dimensions.map((prepared, position) => {
      const condition = conditions.find((item) => item.prepared === prepared)!;
      const kept = combination.kept[position];
      return kept && !kept.has(condition.member.key) ? undefined : condition.member.key;
    });
    if (keys.some((key) => key === undefined)) return undefined;
    return combination.cells.get(JSON.stringify(keys)) ?? { rows: 0, events: 0 };
  };

  // Every segment: tested members alone, then together where a reading covers them.
  const segments: Segment[] = [];
  let belowFloor = 0;
  let belowEventFloor = 0;
  const testedByOrder = { single: 0, pair: 0, triple: 0 };
  const consider = (conditions: Condition[], counts: Counts) => {
    const table: TwoByTwoV1 = { events: counts.events, rows: counts.rows, otherEvents: total.events - counts.events, otherRows: total.rows - counts.rows };
    if (table.rows < PATTERN_THRESHOLDS.minRows || table.otherRows < PATTERN_THRESHOLDS.minComparisonRows) { belowFloor += 1; return; }
    const eventFloor = table.events >= PATTERN_THRESHOLDS.minEvents && table.otherEvents >= PATTERN_THRESHOLDS.minComparisonEvents;
    if (!eventFloor) belowEventFloor += 1;
    testedByOrder[conditions.length === 1 ? 'single' : conditions.length === 2 ? 'pair' : 'triple'] += 1;
    segments.push({ id: segmentId(conditions), conditions, rows: counts.rows, events: counts.events, table, pValue: eventFloor ? fisherExactTwoSided(table) : 1, qValue: 1, eventFloor, passed: false });
  };
  for (const prepared of stage.dimensions) {
    for (const member of prepared.tested) consider([{ prepared, member }], member);
  }
  for (const combination of combinations.values()) {
    for (const cell of combination.table.cells) {
      const conditions: Condition[] = [];
      for (const [position, prepared] of combination.dimensions.entries()) {
        const member = prepared.tested.find((item) => item.key === cell.keys[position]);
        if (member) conditions.push({ prepared, member });
      }
      if (conditions.length !== combination.dimensions.length || cell.rows === 0) continue;
      conditions.sort((left, right) => left.prepared.dimension.index - right.prepared.dimension.index);
      consider(conditions, cell);
    }
  }

  // The correction over every segment tested.
  const correction = benjaminiHochberg(segments.map((segment) => segment.pValue), rate);
  segments.forEach((segment, index) => {
    segment.qValue = correction.qValues[index]!;
    segment.passed = correction.passed[index]! && segment.eventFloor;
  });
  const standOut = segments.filter((segment) => segment.passed);
  const tested = segments.length;
  checks.push({
    id: 'segment_floor', status: 'passed',
    reason: `${formatCount(belowFloor)} segments had fewer than ${PATTERN_THRESHOLDS.minRows} ${outcome.rowsLabel} on one side and were not tested; ${formatCount(belowEventFloor)} tested had fewer than ${PATTERN_THRESHOLDS.minEvents} events on one side and cannot be reported`,
  });
  checks.push({
    id: 'multiple_comparisons', status: 'passed',
    reason: `${formatCount(tested)} segments tested; ${formatCount(standOut.length)} stand out at a ${plainPercent(rate)}% false discovery rate (Benjamini-Hochberg)`,
  });

  // The simplest segment: a combination must differ from the rest inside each
  // of its parents, and a pair must hold more than its two members do apart
  // (its members' ratios multiplied together would not give it: an
  // interaction). Two separate patterns that happen to meet in a pair are
  // reported as the two patterns.
  const byId = new Map(segments.map((segment) => [segment.id, segment]));
  const higher = standOut.filter((segment) => segment.conditions.length > 1);
  const nestedP = higher.map((segment) => {
    const overallHigher = segment.table.events * segment.table.otherRows > segment.table.otherEvents * segment.table.rows;
    let worst = 0;
    const parents: Counts[] = [];
    for (let drop = 0; drop < segment.conditions.length; drop += 1) {
      const parentConditions = segment.conditions.filter((_, index) => index !== drop);
      const parent = countsOf(parentConditions);
      if (!parent) return 1;
      parents.push(parent);
      const inside: TwoByTwoV1 = { events: segment.events, rows: segment.rows, otherEvents: parent.events - segment.events, otherRows: parent.rows - segment.rows };
      if (inside.otherRows < PATTERN_THRESHOLDS.minComparisonRows) return 1;
      const insideHigher = inside.events * inside.otherRows > inside.otherEvents * inside.rows;
      if (overallHigher !== insideHigher) return 1;
      worst = Math.max(worst, fisherExactTwoSided(inside));
    }
    if (segment.conditions.length === 2) {
      // parents[0] drops the first condition (it is the second member alone), parents[1] the first member alone.
      const [second, first] = parents as [Counts, Counts];
      const interaction = interactionTest({
        both: segment,
        onlyFirst: { rows: first.rows - segment.rows, events: first.events - segment.events },
        onlySecond: { rows: second.rows - segment.rows, events: second.events - segment.events },
        neither: { rows: total.rows - first.rows - second.rows + segment.rows, events: total.events - first.events - second.events + segment.events },
      });
      if (!interaction || (interaction.ratioOfRatios > 1) !== overallHigher) return 1;
      worst = Math.max(worst, interaction.pValue);
    }
    return worst;
  });
  const nested = benjaminiHochberg(nestedP, rate);
  const keptHigher = new Set(higher.filter((_, index) => nested.passed[index]).map((segment) => segment.id));
  const simplerDropped = higher.length - keptHigher.size;
  // A parent that stands out only through a kept combination is reported through it.
  const standsInFor = new Map<string, string[]>();
  const folded = new Set<string>();
  const kept = standOut.filter((segment) => segment.conditions.length === 1 || keptHigher.has(segment.id));
  const keptIds = new Set(kept.map((segment) => segment.id));
  for (const segment of [...kept].sort((left, right) => right.conditions.length - left.conditions.length)) {
    if (segment.conditions.length < 2 || folded.has(segment.id)) continue;
    for (let drop = 0; drop < segment.conditions.length; drop += 1) {
      const parentId = segmentId(segment.conditions.filter((_, index) => index !== drop));
      const parent = byId.get(parentId);
      if (!parent || !keptIds.has(parentId) || folded.has(parentId)) continue;
      const rest: TwoByTwoV1 = { events: parent.events - segment.events, rows: parent.rows - segment.rows, otherEvents: total.events - parent.events, otherRows: total.rows - parent.rows };
      const restIsEveryoneElse = rest.rows < PATTERN_THRESHOLDS.minRows || fisherExactTwoSided(rest) > rate;
      if (!restIsEveryoneElse) continue;
      folded.add(parentId);
      standsInFor.set(segment.id, [...(standsInFor.get(segment.id) ?? []), parentId]);
    }
  }
  const reportedSegments = kept.filter((segment) => !folded.has(segment.id));

  // Dimensions too alike to tell apart.
  const association = new Map<string, number>();
  for (const combination of combinations.values()) {
    if (combination.dimensions.length !== 2) continue;
    const [first, second] = combination.dimensions as [PreparedDimensionV1, PreparedDimensionV1];
    const value = pairAssociation(combination, first, second, total);
    if (value !== undefined) association.set(dimensionKey([first.dimension.ref, second.dimension.ref]), value);
  }
  const correlated = correlatedGroups(stage.dimensions, association);
  const groupOf = new Map<string, number>();
  correlated.forEach((group, index) => group.dimensions.forEach((dimension) => groupOf.set(dimension.ref, index)));
  if (association.size === 0) {
    checks.push({ id: 'correlated_dimensions', status: 'not_run', reason: 'no pair of dimensions was read, so how alike they are is not known' });
  } else if (correlated.length) {
    checks.push({
      id: 'correlated_dimensions', status: 'failed',
      reason: correlated.map((group) => `${listWords(group.dimensions.map((dimension) => dimension.label))} go together so closely (association ${formatStated(statedRatio(group.association))} of 1) that the scan cannot tell them apart; their findings are reported as one group`).join('; '),
    });
  } else {
    checks.push({ id: 'correlated_dimensions', status: 'passed', reason: `no two of the ${association.size} pairs read go together closely enough to be confused` });
  }

  // Rank: the events beyond what everyone else's rate would give, then the q-value.
  const ranking = reportedSegments.map((segment) => ({ segment, ratio: rateRatio(segment.table, NORMAL_Z_95)! }));
  ranking.sort((left, right) => Math.abs(right.ratio.excessEvents) - Math.abs(left.ratio.excessEvents)
    || left.segment.qValue - right.segment.qValue
    || left.segment.conditions.length - right.segment.conditions.length
    || left.segment.id.localeCompare(right.segment.id));

  // The other side of a split is not a finding of its own. Two segments that
  // are each other's complement (the two members of a yes-or-no field) are
  // one finding, stated by the one with the higher rate (the smaller on a
  // tie). And a segment that differs from
  // everyone else only through a stronger finding it does not overlap (the
  // regions without the hot pair, once the pair is known) is left out: with
  // the stronger finding set aside, it must still differ from the rest.
  const disjoint = (left: Segment, right: Segment) => left.conditions.some((a) => right.conditions.some((b) => a.prepared === b.prepared && a.member.key !== b.member.key));
  const complements = new Set<string>();
  for (const [index, left] of ranking.entries()) {
    for (const right of ranking.slice(index + 1)) {
      if (!disjoint(left.segment, right.segment) || left.segment.rows + right.segment.rows !== total.rows) continue;
      const lower = left.ratio.rate < right.ratio.rate || (left.ratio.rate === right.ratio.rate && left.segment.rows > right.segment.rows) ? left : right;
      complements.add(lower.segment.id);
    }
  }
  const candidates = ranking.filter(({ segment }) => !complements.has(segment.id));
  const setAsideTests: Array<{ id: string; p: number }> = [];
  candidates.forEach(({ segment }, index) => {
    const aside: Segment[] = [];
    for (const { segment: stronger } of candidates.slice(0, index)) {
      if (disjoint(segment, stronger) && aside.every((other) => disjoint(other, stronger))) aside.push(stronger);
    }
    if (!aside.length) return;
    const removed = sumCounts(aside);
    const table: TwoByTwoV1 = { events: segment.events, rows: segment.rows, otherEvents: segment.table.otherEvents - removed.events, otherRows: segment.table.otherRows - removed.rows };
    const sameWay = (table.events * table.otherRows > table.otherEvents * table.rows) === (segment.table.events * segment.table.otherRows > segment.table.otherEvents * segment.table.rows);
    setAsideTests.push({ id: segment.id, p: table.otherRows < PATTERN_THRESHOLDS.minComparisonRows || !sameWay ? 1 : fisherExactTwoSided(table) });
  });
  const setAside = benjaminiHochberg(setAsideTests.map((test) => test.p), rate);
  const otherSide = new Set(setAsideTests.filter((_, index) => !setAside.passed[index]).map((test) => test.id));
  const simplified = candidates.filter(({ segment }) => !otherSide.has(segment.id));
  // Each finding must pass the correction on its own: the same test over
  // every segment tested, with the segments left out above counted as
  // passing nothing. Otherwise the other sides of a strong finding, which
  // pass too, would make the correction more lenient for the rest.
  const remaining = new Set(simplified.map(({ segment }) => segment.id));
  const confirmation = benjaminiHochberg(segments.map((segment) => (segment.passed && !remaining.has(segment.id) ? 1 : segment.pValue)), rate);
  const confirmedQ = new Map(segments.map((segment, index) => [segment.id, confirmation.qValues[index]!]));
  const scored = simplified.filter(({ segment }) => confirmedQ.get(segment.id)! <= rate);
  for (const { segment } of scored) segment.qValue = confirmedQ.get(segment.id)!;
  const notConfirmed = simplified.length - scored.length;
  checks.push({
    id: 'simplest_segment', status: 'passed',
    reason: [
      combinations.size || higher.length
        ? `${simplerDropped} combinations that stood out were left out, as their members describe them as well; ${folded.size} members stand out only through a combination and are reported through it`
        : 'no combination of dimensions was read',
      `${complements.size + otherSide.size} segments differ from others only as the other side of a stronger finding and are left out`,
      `${notConfirmed} more stood out only with those segments counted, and are left out`,
    ].join('; '),
  });

  // Simpson's paradox, for findings on one dimension.
  const simpsonOf = (segment: Segment, ratio: number): PatternSimpsonV1 | undefined => {
    if (segment.conditions.length !== 1) return undefined;
    const condition = segment.conditions[0]!;
    let best: PatternSimpsonV1 | undefined;
    for (const other of stage.dimensions) {
      if (other === condition.prepared) continue;
      const strata = strataWithin(condition, other, countsOf, total);
      if (!strata) continue;
      const within = mantelHaenszelRatio(strata);
      if (within === undefined || within === 1 || Math.sign(Math.log(within)) === Math.sign(Math.log(ratio))) continue;
      const levels = strata.filter((stratum) => stratum.rows > 0 && stratum.otherRows > 0);
      const higherOverall = ratio > 1;
      const levelsReversed = levels.filter((stratum) => {
        const left = stratum.events * stratum.otherRows;
        const right = stratum.otherEvents * stratum.rows;
        return higherOverall ? left < right : left > right;
      }).length;
      if (!best || Math.abs(Math.log(within)) > Math.abs(Math.log(best.ratioWithin))) {
        best = { within: { ref: other.dimension.ref, label: other.dimension.label }, ratioWithin: within, roundedRatioWithin: statedRatio(within).value, levelsReversed, levels: levels.length };
      }
    }
    return best;
  };

  // Alike findings (dimensions in one correlated group, the same members mostly) are one finding.
  const merged = new Set<string>();
  const alikeOf = new Map<string, PatternFindingV1['alike']>();
  for (const [index, { segment, ratio }] of scored.entries()) {
    if (segment.conditions.length !== 1 || merged.has(segment.id)) continue;
    const group = groupOf.get(segment.conditions[0]!.prepared.dimension.ref);
    if (group === undefined) continue;
    for (const { segment: other, ratio: otherRatio } of scored.slice(index + 1)) {
      if (other.conditions.length !== 1 || merged.has(other.id)) continue;
      if (groupOf.get(other.conditions[0]!.prepared.dimension.ref) !== group) continue;
      if ((ratio.ratio > 1) !== (otherRatio.ratio > 1)) continue;
      const both = countsOf([segment.conditions[0]!, other.conditions[0]!].sort((left, right) => left.prepared.dimension.index - right.prepared.dimension.index));
      if (!both || both.rows < PATTERN_THRESHOLDS.alikeOverlap * Math.min(segment.rows, other.rows)) continue;
      merged.add(other.id);
      alikeOf.set(segment.id, [...(alikeOf.get(segment.id) ?? []), {
        id: other.id, words: wordsOf(other.conditions), ratio: otherRatio.ratio, roundedRatio: statedRatio(otherRatio.ratio).value,
        overlap: both.rows / Math.min(segment.rows, other.rows),
      }]);
    }
  }
  const ranked = scored.filter(({ segment }) => !merged.has(segment.id));

  const findings: PatternFindingV1[] = ranked.slice(0, PATTERN_THRESHOLDS.maxFindings).map(({ segment, ratio }, index) => {
    const rank = index + 1;
    const simpson = simpsonOf(segment, ratio.ratio);
    const rounded = {
      ratePct: statedPercent(ratio.rate), otherRatePct: statedPercent(ratio.otherRate),
      ratio: statedRatio(ratio.ratio), low: statedRatio(ratio.low), high: statedRatio(ratio.high), points: statedPoints(ratio.difference),
    };
    const words = wordsOf(segment.conditions);
    const factId = `f-pattern-${rank}`;
    const parents = (standsInFor.get(segment.id) ?? [])
      .map((id) => byId.get(id)!)
      .sort((left, right) => left.conditions[0]!.prepared.dimension.index - right.conditions[0]!.prepared.dimension.index)
      .map((parent) => ({ id: parent.id, words: wordsOf(parent.conditions) }));
    const alike = alikeOf.get(segment.id) ?? [];
    const text = findingText({ outcome, eventsLabel, words, segment, rounded, simpson, alike, parents: parents.map((parent) => parent.words) });
    return {
      id: segment.id, rank,
      conditions: segment.conditions.map(({ prepared, member }) => ({
        dimension: { ref: prepared.dimension.ref, label: prepared.dimension.label },
        member: { key: member.key, value: member.value, label: member.label },
      })),
      order: segment.conditions.length, words,
      rows: segment.rows, events: segment.events, rate: ratio.rate,
      others: { rows: segment.table.otherRows, events: segment.table.otherEvents, rate: ratio.otherRate },
      ratio: ratio.ratio, low: ratio.low, high: ratio.high, difference: ratio.difference, excessEvents: ratio.excessEvents,
      direction: ratio.ratio > 1 ? 'higher' : 'lower',
      pValue: segment.pValue, qValue: segment.qValue,
      rounded: {
        ratePct: rounded.ratePct.value, otherRatePct: rounded.otherRatePct.value, ratio: rounded.ratio.value,
        low: rounded.low.value, high: rounded.high.value, points: rounded.points.value,
      },
      ...(simpson ? { simpson } : {}),
      alike, standsInFor: parents,
      factId, text,
    };
  });
  const moreFindings = Math.max(0, ranked.length - findings.length);
  const reversed = findings.filter((finding) => finding.simpson);
  if (combinations.size === 0) {
    checks.push({ id: 'simpsons_paradox', status: 'not_run', reason: 'no pair of dimensions was read, so no finding could be held within another dimension' });
  } else if (reversed.length) {
    checks.push({
      id: 'simpsons_paradox', status: 'failed',
      reason: reversed.map((finding) => `${finding.words}: within each value of ${finding.simpson!.within.label} the ratio points the other way (${formatStated(statedRatio(finding.simpson!.ratioWithin))} times the rate of others)`).join('; '),
    });
  } else {
    checks.push({ id: 'simpsons_paradox', status: 'passed', reason: findings.length ? 'no finding points the other way once another dimension read in pairs is held fixed' : 'there was no finding to hold within another dimension' });
  }

  const summary: PatternScanSummaryV1 = {
    tested, testedByOrder, belowFloor, belowEventFloor, standOut: standOut.length, reported: ranked.length, dimensions: stage.dimensions.length,
  };
  const overall = { rows: total.rows, events: total.events, rate: total.events / total.rows };
  const scanWords = scanSentence({ plan, summary, overall, eventsLabel, dimensions: stage.dimensions, combinationsRead: combinations.size > 0 });
  const leftOutWords = leftOutSentence(leftOut);
  // The text: the scan, then the top findings while it stays short enough to read (and to check).
  const parts = findings.length ? [scanWords.found] : [scanWords.nothing];
  let shown = 0;
  for (const finding of findings) {
    if (shown >= PATTERN_THRESHOLDS.maxFindingsInText) break;
    if ([...parts, finding.text].join(' ').length > 1000) break;
    parts.push(finding.text);
    shown += 1;
  }
  const notStated = findings.length - shown + moreFindings;
  if (notStated > 0) parts.push(`${formatCount(notStated)} more ${notStated === 1 ? 'segment stands' : 'segments stand'} out.`);
  if (leftOutWords && [...parts, leftOutWords].join(' ').length <= 1150) parts.push(leftOutWords);
  const facts = scanFacts({ plan, summary, overall, findings, leftOut, dimensions: stage.dimensions, combinationsRead: combinations.size > 0, eventsLabel, notStated });
  const common = {
    outcome: { label: outcome.label, rowsLabel: outcome.rowsLabel },
    overall, falseDiscoveryRate: rate, scanned: summary, correlated, leftOut, readings, anyAiSql: stage.anyAiSql, checks, facts,
    text: parts.join(' '),
  };
  if (findings.length === 0) return { status: 'nothing_stands_out', findings: [], ...common };
  return {
    status: 'found', labelLine: 'pattern_not_cause', lineSentence: analysisLineSentence('pattern_not_cause')!,
    findings, moreFindings, ...common,
  };
}

/** Why a combination reading cannot be used with the single readings, or undefined when its cells add up. */
function combinationProblem(table: PatternCountTableV1, dimensions: PreparedDimensionV1[], kept: Array<Set<string> | undefined>, total: Counts): string | undefined {
  for (const cell of table.cells) {
    for (const [position, prepared] of dimensions.entries()) {
      const key = cell.keys[position]!;
      if (!prepared.byKey.has(key)) return `a member of ${prepared.dimension.label} is missing from its own reading`;
      if (kept[position] && !kept[position]!.has(key)) return `a member of ${prepared.dimension.label} the filter should have left out is present`;
    }
  }
  for (const [position, prepared] of dimensions.entries()) {
    const others = kept.filter((_, index) => index !== position);
    const exact = others.every((set) => set === undefined);
    const sums = new Map<string, Counts>();
    for (const cell of table.cells) {
      const key = cell.keys[position]!;
      const sum = sums.get(key) ?? { rows: 0, events: 0 };
      sums.set(key, { rows: sum.rows + cell.rows, events: sum.events + cell.events });
    }
    for (const [key, sum] of sums) {
      const member = prepared.byKey.get(key)!;
      if (sum.rows > member.rows || sum.events > member.events || (exact && (sum.rows !== member.rows || sum.events !== member.events))) {
        return `the cells for ${prepared.dimension.label} ${member.label} do not add up to its own count`;
      }
    }
  }
  const sum = sumCounts(table.cells);
  if (sum.rows > total.rows || sum.events > total.events || (kept.every((set) => set === undefined) && (sum.rows !== total.rows || sum.events !== total.events))) {
    return 'the cells do not add up to the overall total';
  }
  return undefined;
}

/** Cramer's V of two dimensions' rows, with the members a reading left out counted as one more member each. */
function pairAssociation(combination: Combination, first: PreparedDimensionV1, second: PreparedDimensionV1, total: Counts): number | undefined {
  const firstKeys = first.members.filter((member) => !combination.kept[0] || combination.kept[0].has(member.key)).map((member) => member.key);
  const secondKeys = second.members.filter((member) => !combination.kept[1] || combination.kept[1].has(member.key)).map((member) => member.key);
  const table: number[][] = firstKeys.map((a) => secondKeys.map((b) => combination.cells.get(JSON.stringify([a, b]))?.rows ?? 0));
  const firstRest = first.members.length > firstKeys.length;
  const secondRest = second.members.length > secondKeys.length;
  const rowOf = (a: string) => first.byKey.get(a)!.rows;
  const columnOf = (b: string) => second.byKey.get(b)!.rows;
  if (secondRest) table.forEach((row, index) => row.push(rowOf(firstKeys[index]!) - row.reduce((sum, value) => sum + value, 0)));
  if (firstRest) {
    const row = secondKeys.map((b, index) => columnOf(b) - table.reduce((sum, cells) => sum + cells[index]!, 0));
    if (secondRest) {
      const inside = table.reduce((sum, cells) => sum + cells.reduce((acc, value) => acc + value, 0), 0);
      row.push(total.rows - inside - row.reduce((sum, value) => sum + value, 0));
    }
    table.push(row);
  }
  if (table.some((row) => row.some((value) => value < 0))) return undefined;
  return cramersV(table);
}

function correlatedGroups(dimensions: readonly PreparedDimensionV1[], association: Map<string, number>): PatternCorrelatedGroupV1[] {
  const parent = new Map(dimensions.map((prepared) => [prepared.dimension.ref, prepared.dimension.ref]));
  const find = (ref: string): string => {
    const up = parent.get(ref)!;
    if (up === ref) return ref;
    const root = find(up);
    parent.set(ref, root);
    return root;
  };
  const strongest = new Map<string, number>();
  for (const [key, value] of association) {
    if (value < PATTERN_THRESHOLDS.correlatedAssociation) continue;
    const [left, right] = JSON.parse(key) as [string, string];
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(b, a);
  }
  for (const [key, value] of association) {
    if (value < PATTERN_THRESHOLDS.correlatedAssociation) continue;
    const root = find((JSON.parse(key) as [string, string])[0]);
    strongest.set(root, Math.max(strongest.get(root) ?? 0, value));
  }
  const groups = new Map<string, PreparedDimensionV1[]>();
  for (const prepared of dimensions) {
    const root = find(prepared.dimension.ref);
    groups.set(root, [...(groups.get(root) ?? []), prepared]);
  }
  return [...groups.entries()]
    .filter(([, members]) => members.length > 1)
    .map(([root, members]) => ({
      dimensions: members.sort((left, right) => left.dimension.index - right.dimension.index).map((prepared) => ({ ref: prepared.dimension.ref, label: prepared.dimension.label })),
      association: strongest.get(root) ?? PATTERN_THRESHOLDS.correlatedAssociation,
    }));
}

/**
 * The segment and everyone else inside each member of another dimension,
 * from their pair reading; the members that reading left out are one more
 * stratum. Undefined when no reading covers the segment's member.
 */
function strataWithin(condition: Condition, other: PreparedDimensionV1, countsOf: (conditions: readonly Condition[]) => Counts | undefined, total: Counts): TwoByTwoV1[] | undefined {
  const ordered = (member: PatternMemberV1): Condition[] => [condition, { prepared: other, member }]
    .sort((left, right) => left.prepared.dimension.index - right.prepared.dimension.index);
  const strata: TwoByTwoV1[] = [];
  let inside: Counts = { rows: 0, events: 0 };
  let outside: Counts = { rows: 0, events: 0 };
  for (const member of other.members) {
    const both = countsOf(ordered(member));
    if (!both) continue;
    strata.push({ events: both.events, rows: both.rows, otherEvents: member.events - both.events, otherRows: member.rows - both.rows });
    inside = { rows: inside.rows + both.rows, events: inside.events + both.events };
    outside = { rows: outside.rows + member.rows - both.rows, events: outside.events + member.events - both.events };
  }
  if (strata.length === 0) return undefined;
  const segment = condition.member;
  const rest: TwoByTwoV1 = {
    events: segment.events - inside.events, rows: segment.rows - inside.rows,
    otherEvents: total.events - segment.events - outside.events, otherRows: total.rows - segment.rows - outside.rows,
  };
  if ([rest.events, rest.rows, rest.otherEvents, rest.otherRows].some((value) => value < 0)) return undefined;
  if (rest.rows > 0 || rest.otherRows > 0) strata.push(rest);
  return strata;
}

function findingText(input: {
  outcome: PatternPlanV1['outcome'];
  eventsLabel: string;
  words: string;
  segment: Segment;
  rounded: Record<'ratePct' | 'otherRatePct' | 'ratio' | 'low' | 'high' | 'points', StatedFigureV1>;
  simpson: PatternSimpsonV1 | undefined;
  alike: PatternFindingV1['alike'];
  parents: string[];
}): string {
  const { outcome, rounded } = input;
  let text = `${capitalize(outcome.rowsLabel)} where ${input.words} had a ${outcome.label} rate of ${formatStated(rounded.ratePct)}%, at ${formatStated(rounded.ratio)} times the rate of others (${formatStated(rounded.otherRatePct)}%; 95% range ${formatStated(rounded.low)} to ${formatStated(rounded.high)} times; ${formatCount(input.segment.rows)} ${outcome.rowsLabel}, ${formatCount(input.segment.events)} ${input.eventsLabel}).`;
  if (input.parents.length) {
    const [first, ...rest] = input.parents;
    const others = rest.map((words) => `, and those where ${words},`).join('');
    text += ` ${capitalize(outcome.rowsLabel)} where ${first}${others} also stand out, but only through this segment.`;
  }
  for (const alike of input.alike) text += ` ${capitalize(alike.words)} goes with it so closely that the scan cannot tell the two apart.`;
  if (input.simpson) {
    text += ` Within each value of ${input.simpson.within.label} the pattern reverses: ${formatStated(statedRatio(input.simpson.ratioWithin))} times the rate of others, ${input.segment.table.events * input.segment.table.otherRows > input.segment.table.otherEvents * input.segment.table.rows ? 'lower' : 'higher'} in ${input.simpson.levelsReversed} of ${input.simpson.levels} values.`;
  }
  return text;
}

function scanSentence(input: {
  plan: PatternPlanV1;
  summary: PatternScanSummaryV1;
  overall: { rows: number; events: number; rate: number };
  eventsLabel: string;
  dimensions: readonly PreparedDimensionV1[];
  combinationsRead: boolean;
}): { found: string; nothing: string } {
  const { plan, summary, overall } = input;
  const outcome = plan.outcome;
  const dims = listWords(input.dimensions.map((prepared) => prepared.dimension.label));
  const how = input.combinationsRead ? `${dims}, alone and together` : dims;
  const overallWords = `Overall, ${formatCount(overall.events)} of ${formatCount(overall.rows)} ${outcome.rowsLabel} had ${outcome.label} (${formatStated(statedPercent(overall.rate))}%).`;
  const fdr = plainPercent(plan.falseDiscoveryRate);
  const reported = summary.reported;
  const found = `${overallWords} Of ${formatCount(summary.tested)} segments of ${outcome.rowsLabel} tested by ${how}, ${formatCount(reported)} ${reported === 1 ? 'stands' : 'stand'} out after correcting for the number tested (a ${fdr}% false discovery rate).`;
  const small = summary.belowFloor ? ` ${formatCount(summary.belowFloor)} smaller segments had too few ${outcome.rowsLabel} to test.` : '';
  // With no segment large enough to test, there was nothing to correct for: say that, not "0 segments tested".
  const nothing = summary.tested === 0
    ? `Nothing stands out: no segment of ${outcome.rowsLabel} by ${how} had enough ${outcome.rowsLabel} to test (a segment and everyone else each need at least ${PATTERN_THRESHOLDS.minRows} ${outcome.rowsLabel} and ${PATTERN_THRESHOLDS.minEvents} with ${outcome.label}). ${overallWords}${small}`
    : `Nothing stands out: after correcting for the ${formatCount(summary.tested)} segments of ${outcome.rowsLabel} tested by ${how}, no segment's ${outcome.label} rate is clearly different from the rate of others. ${overallWords}${small}`;
  return { found, nothing };
}

function leftOutSentence(leftOut: readonly PatternLeftOutV1[]): string {
  const dimensions = leftOut.filter((item) => item.kind === 'dimension');
  if (!dimensions.length) return '';
  return `Not scanned: ${listWords(dimensions.map((item) => `${item.dimensions[0]!.label} (${LEFT_OUT_WORDS[item.reason]})`))}.`;
}

function scanFacts(input: {
  plan: PatternPlanV1;
  summary: PatternScanSummaryV1;
  overall: { rows: number; events: number; rate: number };
  findings: readonly PatternFindingV1[];
  leftOut: readonly PatternLeftOutV1[];
  dimensions: readonly PreparedDimensionV1[];
  combinationsRead: boolean;
  eventsLabel: string;
  notStated: number;
}): AskNarrationFactV1[] {
  const { plan, summary, overall } = input;
  const facts: AskNarrationFactV1[] = [{
    factId: 'f-pattern-scan', kind: 'pattern_scan',
    values: {
      tested: summary.tested, standOut: summary.standOut, reported: summary.reported, notStated: input.notStated,
      belowFloor: summary.belowFloor, belowEventFloor: summary.belowEventFloor,
      overallRows: overall.rows, overallEvents: overall.events, overallRatePct: statedPercent(overall.rate).value,
      falseDiscoveryRatePct: Number(plainPercent(plan.falseDiscoveryRate)), levelPct: 95,
      minRows: PATTERN_THRESHOLDS.minRows, minEvents: PATTERN_THRESHOLDS.minEvents,
      dimensions: summary.dimensions,
    },
    details: {
      outcome: plan.outcome.label, rows: plan.outcome.rowsLabel, events: input.eventsLabel,
      dimensionsScanned: input.dimensions.map((prepared) => prepared.dimension.label).join(', '),
      combinations: input.combinationsRead,
      leftOut: input.leftOut.map((item) => `${item.dimensions.map((dimension) => dimension.label).join(' and ')}: ${item.reason}`).join('; '),
    },
  }];
  for (const finding of input.findings) {
    facts.push({
      factId: finding.factId, kind: 'pattern_finding',
      values: {
        rank: finding.rank, ratePct: finding.rounded.ratePct, otherRatePct: finding.rounded.otherRatePct,
        ratio: finding.rounded.ratio, low: finding.rounded.low, high: finding.rounded.high, points: finding.rounded.points,
        rows: finding.rows, events: finding.events, otherRows: finding.others.rows, otherEvents: finding.others.events,
        ...(finding.simpson ? { ratioWithin: finding.simpson.roundedRatioWithin, levelsReversed: finding.simpson.levelsReversed, levels: finding.simpson.levels } : {}),
      },
      details: {
        segment: finding.words, direction: finding.direction, order: finding.order,
        ...(finding.alike.length ? { alike: finding.alike.map((item) => item.words).join('; ') } : {}),
        ...(finding.standsInFor.length ? { standsInFor: finding.standsInFor.map((parent) => parent.words).join('; ') } : {}),
        ...(finding.simpson ? { within: finding.simpson.within.label } : {}),
      },
    });
  }
  return facts;
}
