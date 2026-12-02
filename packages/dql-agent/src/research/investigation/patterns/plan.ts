/**
 * THE READINGS A PATTERN SCAN NEEDS. Two stages, as few readings as the
 * checks allow:
 *
 * 1. The overall rows and events, and the same by each dimension (one
 *    reading each). These say how many members each dimension has, whether
 *    its counts add up to the total, and whether it splits the outcome so
 *    perfectly it is likely recorded after it.
 * 2. Rows and events by each pair of the dimensions that passed (and, only
 *    when asked, by three), each kept to its largest members by a filter so a
 *    reading stays under the pipeline's row bound.
 *
 * A single dimension's counts are not taken from a pair reading: a filtered
 * pair reading leaves members out, and an empty member cannot be selected by
 * a filter. Like the investigation programs, nothing here writes SQL: each
 * reading is an intent the pipeline turns into a certified block, a semantic
 * compile or, where the frame allows it, AI-written SQL.
 */
import type { AnalyticalIntentV1, IntentMeasure, IntentPredicate } from '../../../ask-pipeline/intent.js';
import { prepareStageOne, type PreparedDimensionV1 } from './counts.js';
import { PATTERN_THRESHOLDS } from './thresholds.js';
import type {
  PatternCombinationPlanV1, PatternDimensionV1, PatternLeftOutV1, PatternMeasureV1, PatternOutcomeV1, PatternPlanV1,
  PatternReadingOutcomeV1, PatternReadingV1, PatternScanInputV1, PatternScanLimitsV1,
} from './types.js';

export function resolvePatternLimits(limits: Partial<PatternScanLimitsV1> = {}): PatternScanLimitsV1 {
  const whole = (value: number | undefined, fallback: number, least: number) =>
    (value !== undefined && Number.isFinite(value) ? Math.max(least, Math.trunc(value)) : fallback);
  return {
    maxDimensions: whole(limits.maxDimensions, PATTERN_THRESHOLDS.maxDimensions, 1),
    maxReadings: whole(limits.maxReadings, PATTERN_THRESHOLDS.maxReadings, 2),
    maxMembers: whole(limits.maxMembers, PATTERN_THRESHOLDS.maxMembers, 1),
    maxMembersRead: whole(limits.maxMembersRead, PATTERN_THRESHOLDS.maxMembersRead, 1),
    pairMembers: whole(limits.pairMembers, PATTERN_THRESHOLDS.pairMembers, 1),
    tripleMembers: whole(limits.tripleMembers, PATTERN_THRESHOLDS.tripleMembers, 1),
    maxTripleDimensions: whole(limits.maxTripleDimensions, PATTERN_THRESHOLDS.maxTripleDimensions, 3),
  };
}

/**
 * A yes-or-no outcome per row: the rows are counted by `unit` (a count of a
 * key, or a governed count), the events are the same count where `event` is
 * true.
 */
export function eventOutcome(input: {
  label: string;
  rowsLabel: string;
  eventsLabel?: string;
  unit: PatternMeasureV1;
  /** A true-or-false field: true where the outcome happened. */
  eventRef: string;
}): PatternOutcomeV1 {
  const scope: IntentPredicate = { ref: input.eventRef, op: 'is_true', values: [], source: 'inherited' };
  return {
    kind: 'event', label: input.label, rowsLabel: input.rowsLabel,
    ...(input.eventsLabel ? { eventsLabel: input.eventsLabel } : {}),
    rows: input.unit,
    events: { ...input.unit, scope: [...(input.unit.scope ?? []), scope] },
  };
}

/** A rate whose numerator counts rows of its denominator (converted sessions over sessions). */
export function rateOutcome(input: {
  label: string;
  rowsLabel: string;
  eventsLabel?: string;
  numerator: PatternMeasureV1;
  denominator: PatternMeasureV1;
}): PatternOutcomeV1 {
  return {
    kind: 'rate', label: input.label, rowsLabel: input.rowsLabel,
    ...(input.eventsLabel ? { eventsLabel: input.eventsLabel } : {}),
    rows: input.denominator, events: input.numerator,
  };
}

const measureOf = (measure: PatternMeasureV1, alias: 'rows' | 'events'): IntentMeasure => ({
  ref: measure.ref,
  ...(measure.aggregation ? { aggregation: measure.aggregation } : {}),
  ...(measure.scope?.length ? { scope: measure.scope } : {}),
  alias,
});

function readingIntent(plan: Pick<PatternPlanV1, 'outcome' | 'baseFilters' | 'window'>, input: {
  reading: string;
  dimensions: string[];
  members?: Record<string, Array<string | number | boolean>>;
}): AnalyticalIntentV1 {
  const memberFilters: IntentPredicate[] = Object.entries(input.members ?? {})
    .map(([ref, values]) => ({ ref, op: 'in' as const, values, source: 'inherited' as const }));
  const { window } = plan;
  return {
    version: 1, kind: 'analytics', reading: input.reading,
    measures: [measureOf(plan.outcome.rows, 'rows'), measureOf(plan.outcome.events, 'events')],
    groupBy: input.dimensions.map((ref) => ({ ref, role: 'categorical' as const })),
    display: [],
    filters: [...plan.baseFilters, ...memberFilters],
    ...(window ? { time: { ref: window.timeRef, ...(window.grain ? { grain: window.grain } : {}), window: { start: window.start, end: window.end } } } : {}),
    expectedShape: input.dimensions.length ? 'grouped' : 'scalar',
    unresolved: [],
    provenance: {},
  };
}

const inWindow = (plan: Pick<PatternPlanV1, 'window'>) => (plan.window ? ` ${plan.window.label ?? `from ${plan.window.start} to ${plan.window.end}`}` : '');
const counted = (outcome: PatternOutcomeV1) => `${outcome.rowsLabel} and those with ${outcome.label}`;
const listOf = (words: string[]) => (words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

/**
 * The first stage: the total and one reading per dimension. Dimensions past
 * the cap, and any the caller says are recorded after the outcome, are left
 * out and named.
 */
export function planPatternScan(input: PatternScanInputV1): PatternPlanV1 {
  const limits = resolvePatternLimits(input.limits);
  const rate = input.falseDiscoveryRate;
  const falseDiscoveryRate = rate !== undefined && Number.isFinite(rate) && rate > 0 && rate < 1 ? rate : PATTERN_THRESHOLDS.falseDiscoveryRate;
  const leftOut: PatternLeftOutV1[] = [];
  const seen = new Set<string>();
  const dimensions: PatternDimensionV1[] = [];
  for (const candidate of input.dimensions) {
    if (seen.has(candidate.ref)) continue;
    seen.add(candidate.ref);
    const named = [{ ref: candidate.ref, label: candidate.label }];
    if (candidate.timing === 'after_outcome') {
      leftOut.push({ kind: 'dimension', dimensions: named, reason: 'recorded_after_outcome', detail: `${candidate.label} is recorded after ${input.outcome.label}, so it is not scanned` });
      continue;
    }
    // The total reading and one reading per dimension must fit the budget.
    if (dimensions.length >= limits.maxDimensions || dimensions.length + 2 > limits.maxReadings) {
      leftOut.push({ kind: 'dimension', dimensions: named, reason: 'over_dimension_cap', detail: `${candidate.label} is past the ${Math.min(limits.maxDimensions, limits.maxReadings - 1)} dimensions a scan reads` });
      continue;
    }
    dimensions.push({
      ref: candidate.ref, label: candidate.label, index: dimensions.length,
      ...(candidate.column ? { column: candidate.column } : {}),
      ...(candidate.timing ? { timing: candidate.timing } : {}),
    });
  }
  const base = {
    outcome: input.outcome,
    baseFilters: [...(input.baseFilters ?? [])],
    ...(input.window ? { window: input.window } : {}),
  };
  const readings: PatternReadingV1[] = [{
    id: 'pattern-total', kind: 'total', dimensions: [],
    label: `${capitalize(counted(input.outcome))}${inWindow(base)}`,
    intent: readingIntent(base, { reading: `Count of ${counted(input.outcome)}${inWindow(base)}.`, dimensions: [] }),
  }];
  for (const dimension of dimensions) {
    readings.push({
      id: `pattern-single-${dimension.index + 1}`, kind: 'single', dimensions: [dimension.ref],
      label: `${capitalize(counted(input.outcome))} by ${dimension.label}${inWindow(base)}`,
      intent: readingIntent(base, { reading: `Count of ${counted(input.outcome)} by ${dimension.label}${inWindow(base)}.`, dimensions: [dimension.ref] }),
    });
  }
  return {
    version: 1, ...base, dimensions,
    combinations: { pairs: input.combinations?.pairs !== false, triples: input.combinations?.triples === true },
    limits, falseDiscoveryRate, readings, leftOut,
  };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The member values a filter keeps for a combination reading, or undefined when every member fits. */
export function combinationMembers(prepared: PreparedDimensionV1, cap: number): Array<string | number | boolean> | undefined {
  if (prepared.members.length <= cap) return undefined;
  return prepared.members
    .filter((member) => member.value !== null && member.value !== undefined && member.value !== '')
    .slice(0, cap)
    .map((member) => (typeof member.value === 'string' || typeof member.value === 'number' || typeof member.value === 'boolean' ? member.value : String(member.value)));
}

function combinationsOf<Item>(items: readonly Item[], size: number): Item[][] {
  if (size === 0) return [[]];
  const result: Item[][] = [];
  items.forEach((item, index) => {
    for (const rest of combinationsOf(items.slice(index + 1), size - 1)) result.push([item, ...rest]);
  });
  return result;
}

/**
 * The second stage, from the first stage's counts: one reading per pair of
 * usable dimensions (in the caller's order: the first with the second, the
 * first with the third, ...), then three-way readings when asked, as many as
 * the reading budget allows. The rest are left out and named.
 */
export function planPatternCombinations(plan: PatternPlanV1, outcomes: Readonly<Record<string, PatternReadingOutcomeV1 | undefined>>): PatternCombinationPlanV1 {
  const stage = prepareStageOne(plan, outcomes);
  const readings: PatternReadingV1[] = [];
  const leftOut: PatternLeftOutV1[] = [];
  if (!stage.total) return { readings, leftOut };
  let budget = plan.limits.maxReadings - plan.readings.length;
  const add = (kind: 'pair' | 'triple', group: PreparedDimensionV1[], cap: number) => {
    const named = group.map(({ dimension }) => ({ ref: dimension.ref, label: dimension.label }));
    const words = listOf(group.map(({ dimension }) => dimension.label));
    if (budget <= 0) {
      leftOut.push({ kind, dimensions: named, reason: 'over_reading_cap', detail: `${words} together were not read: the scan reads at most ${plan.limits.maxReadings} times` });
      return;
    }
    budget -= 1;
    const members: Record<string, Array<string | number | boolean>> = {};
    for (const prepared of group) {
      const kept = combinationMembers(prepared, cap);
      if (kept) members[prepared.dimension.ref] = kept;
    }
    const id = `pattern-${kind}-${group.map(({ dimension }) => dimension.index + 1).join('-')}`;
    const largest = Object.keys(members).length ? ` (the largest ${cap} members of each)` : '';
    readings.push({
      id, kind, dimensions: group.map(({ dimension }) => dimension.ref),
      ...(Object.keys(members).length ? { members } : {}),
      label: `${capitalize(counted(plan.outcome))} by ${words}${largest}${inWindow(plan)}`,
      intent: readingIntent(plan, { reading: `Count of ${counted(plan.outcome)} by ${words}${largest}${inWindow(plan)}.`, dimensions: group.map(({ dimension }) => dimension.ref), members }),
    });
  };
  if (plan.combinations.pairs) {
    for (const pair of combinationsOf(stage.dimensions, 2)) add('pair', pair, plan.limits.pairMembers);
  }
  if (plan.combinations.triples) {
    for (const triple of combinationsOf(stage.dimensions.slice(0, plan.limits.maxTripleDimensions), 3)) add('triple', triple, plan.limits.tripleMembers);
  }
  return { readings, leftOut };
}
