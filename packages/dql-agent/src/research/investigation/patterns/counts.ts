/**
 * FROM A READING'S ROWS TO COUNTS. Each reading returns rows and events by
 * the dimensions it groups by. A column is recognised by the ref the pipeline
 * recorded for it, the alias the plan gave it, or its name; a column that
 * cannot be recognised is reported, never guessed. Every count must be a
 * whole number at least 0, with events never more than rows: anything else is
 * not a rate per row, and the scan says so.
 *
 * The first stage's checks live here too: each dimension's counts must add up
 * to the overall total, a dimension that splits the outcome almost perfectly
 * is held back as likely recorded after it, and the members beyond the cap
 * are counted together.
 */
import { memberKey, memberLabel } from '../contribution.js';
import { decimalOf } from '../intents.js';
import { PATTERN_THRESHOLDS } from './thresholds.js';
import { formatCount } from './wording.js';
import type {
  PatternCheckV1, PatternDimensionV1, PatternLeftOutV1, PatternPlanV1, PatternReadingOutcomeV1, PatternReadingRecordV1, PatternReadingV1,
} from './types.js';

export interface PatternCountCellV1 {
  /** Member keys, in the reading's dimension order. */
  keys: string[];
  /** Raw member values, in the same order. */
  values: unknown[];
  rows: number;
  events: number;
}

export interface PatternCountTableV1 {
  reading: PatternReadingV1;
  cells: PatternCountCellV1[];
  aiSql: boolean;
}

export type PatternCountReadV1 =
  | { ok: true; table: PatternCountTableV1 }
  | { ok: false; problem: 'not_answered' | 'columns' | 'not_counts' | 'truncated'; detail: string };

const lower = (text: string) => text.toLowerCase();
const leafOf = (ref: string) => lower(ref.replace(/^[a-z_]+:/i, '').split('.').pop() ?? ref);

/** A count cell as a whole number, or a reason it is not one. Empty is 0 (a sum over no rows). */
function countOf(value: unknown): number | string {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : `${value} is not a whole count`;
  }
  const decimal = decimalOf(typeof value === 'bigint' ? value.toString() : value);
  if (!decimal) return `${String(value)} is not a number`;
  if (decimal.coefficient < 0n) return `${String(value)} is below zero`;
  const unit = 10n ** BigInt(decimal.scale);
  if (decimal.coefficient % unit !== 0n) return `${String(value)} is not a whole count`;
  const whole = decimal.coefficient / unit;
  if (whole > BigInt(Number.MAX_SAFE_INTEGER)) return `${String(value)} is too large to count exactly`;
  return Number(whole);
}

/** The counts one reading returned, keyed by member, with every count checked. */
export function readPatternCounts(
  reading: PatternReadingV1,
  outcome: PatternReadingOutcomeV1 | undefined,
  dimensions: readonly PatternDimensionV1[],
): PatternCountReadV1 {
  if (!outcome) return { ok: false, problem: 'not_answered', detail: 'the reading was not run' };
  if (outcome.status === 'stopped') return { ok: false, problem: 'not_answered', detail: `the reading was stopped (${outcome.reason})` };
  if (outcome.status === 'unanswered') return { ok: false, problem: 'not_answered', detail: outcome.message };
  if (outcome.status === 'no_rows') return { ok: false, problem: 'not_answered', detail: 'the reading returned no rows' };
  const result = outcome.rows;
  if (result.truncated) return { ok: false, problem: 'truncated', detail: `the reading was cut short at ${result.rows.length} rows` };
  const metas = result.columnsMeta ?? [];
  const byName = (wanted: string) => result.columns.find((column) => lower(column) === lower(wanted));
  const dimensionColumns: string[] = [];
  for (const ref of reading.dimensions) {
    const dimension = dimensions.find((item) => item.ref === ref);
    const leaf = leafOf(ref);
    const column = metas.find((meta) => meta.ref === ref)?.name
      ?? (dimension?.column ? byName(dimension.column) : undefined)
      ?? result.columns.find((name) => lower(name) === leaf || lower(name).endsWith(`__${leaf}`));
    if (!column || dimensionColumns.includes(column)) {
      return { ok: false, problem: 'columns', detail: `the result does not show which column holds ${dimension?.label ?? ref}` };
    }
    dimensionColumns.push(column);
  }
  const rest = result.columns.filter((column) => !dimensionColumns.includes(column));
  const rowsColumn = rest.find((column) => lower(column) === 'rows');
  const eventsColumn = rest.find((column) => lower(column) === 'events');
  if (!rowsColumn || !eventsColumn) {
    return { ok: false, problem: 'columns', detail: 'the result does not show which columns hold the rows and the events' };
  }
  const cells = new Map<string, PatternCountCellV1>();
  for (const row of result.rows) {
    const rows = countOf(row[rowsColumn]);
    const events = countOf(row[eventsColumn]);
    if (typeof rows === 'string') return { ok: false, problem: 'not_counts', detail: `a row count ${rows}` };
    if (typeof events === 'string') return { ok: false, problem: 'not_counts', detail: `an event count ${events}` };
    if (events > rows) return { ok: false, problem: 'not_counts', detail: `a group has ${events} events in ${rows} rows` };
    const values = dimensionColumns.map((column) => row[column]);
    const keys = values.map(memberKey);
    const id = JSON.stringify(keys);
    const existing = cells.get(id);
    if (existing) { existing.rows += rows; existing.events += events; } else cells.set(id, { keys, values, rows, events });
  }
  return { ok: true, table: { reading, cells: [...cells.values()], aiSql: outcome.status === 'answered' && outcome.aiSql === true } };
}

/** One member of a dimension, with its counts over the whole population. */
export interface PatternMemberV1 {
  key: string;
  value: unknown;
  label: string;
  rows: number;
  events: number;
}

/** A dimension whose single reading answered and added up. */
export interface PreparedDimensionV1 {
  dimension: PatternDimensionV1;
  /** Every member, largest first (rows, then label). */
  members: PatternMemberV1[];
  /** The members tested as segments: the largest `maxMembers`. */
  tested: PatternMemberV1[];
  /** The rest, counted together; never a segment. */
  rest?: { members: number; rows: number; events: number };
  byKey: Map<string, PatternMemberV1>;
  /** Errors left by predicting each member's majority, as a share of the errors the overall majority leaves. */
  separationErrorShare?: number;
}

export interface PatternStageOneV1 {
  total?: { rows: number; events: number };
  /** Why the total cannot be used. */
  totalProblem?: { reason: 'no_total' | 'not_a_share'; message: string };
  dimensions: PreparedDimensionV1[];
  leftOut: PatternLeftOutV1[];
  checks: PatternCheckV1[];
  records: PatternReadingRecordV1[];
  anyAiSql: boolean;
}

export function readingRecord(reading: PatternReadingV1, outcome: PatternReadingOutcomeV1 | undefined): PatternReadingRecordV1 {
  const base = { id: reading.id, kind: reading.kind, label: reading.label };
  if (!outcome) return { ...base, status: 'not_run' };
  const queryId = 'id' in outcome && outcome.id ? { queryId: outcome.id } : {};
  if (outcome.status === 'answered') return { ...base, status: 'answered', ...queryId, ...(outcome.aiSql ? { aiSql: true } : {}) };
  if (outcome.status === 'unanswered') return { ...base, status: 'unanswered', ...queryId, message: outcome.message };
  if (outcome.status === 'stopped') return { ...base, status: 'stopped', message: outcome.reason };
  return { ...base, status: 'no_rows', ...queryId };
}

const ref = (dimension: PatternDimensionV1) => ({ ref: dimension.ref, label: dimension.label });

/** How well a dimension's members alone predict the outcome: 0 is perfect separation, 1 no better than the overall majority. */
export function separationErrorShare(members: ReadonlyArray<{ rows: number; events: number }>, total: { rows: number; events: number }): number | undefined {
  const baseline = Math.min(total.events, total.rows - total.events);
  if (baseline <= 0) return undefined;
  const errors = members.reduce((sum, member) => sum + Math.min(member.events, member.rows - member.events), 0);
  return errors / baseline;
}

/**
 * The first stage, read: the total, and each dimension's members with the
 * checks that decide whether it is scanned. Deterministic: the scan and the
 * pair planner both call it on the same outcomes.
 */
export function prepareStageOne(plan: PatternPlanV1, outcomes: Readonly<Record<string, PatternReadingOutcomeV1 | undefined>>): PatternStageOneV1 {
  const leftOut: PatternLeftOutV1[] = [];
  const checks: PatternCheckV1[] = [];
  const records = plan.readings.map((reading) => readingRecord(reading, outcomes[reading.id]));
  const totalReading = plan.readings.find((reading) => reading.kind === 'total')!;
  const totalRead = readPatternCounts(totalReading, outcomes[totalReading.id], plan.dimensions);
  let anyAiSql = totalRead.ok && totalRead.table.aiSql;
  if (!totalRead.ok) {
    const reason = totalRead.problem === 'not_counts' ? 'not_a_share' : 'no_total';
    const message = reason === 'not_a_share'
      ? `The ${plan.outcome.label} figures are not counts of ${plan.outcome.rowsLabel} with and without the outcome (${totalRead.detail}), so a rate per row cannot be tested.`
      : `The overall count of ${plan.outcome.rowsLabel} could not be read: ${totalRead.detail}.`;
    checks.push({ id: 'outcome_counts', status: reason === 'not_a_share' ? 'failed' : 'not_run', reason: totalRead.detail });
    return { totalProblem: { reason, message }, dimensions: [], leftOut, checks, records, anyAiSql };
  }
  const total = totalRead.table.cells.reduce((sum, cell) => ({ rows: sum.rows + cell.rows, events: sum.events + cell.events }), { rows: 0, events: 0 });
  checks.push({ id: 'outcome_counts', status: 'passed', reason: `${formatCount(total.events)} of ${formatCount(total.rows)} ${plan.outcome.rowsLabel} have the outcome, every count a whole number` });

  const dimensions: PreparedDimensionV1[] = [];
  const addUpProblems: string[] = [];
  const separations: string[] = [];
  const vouched: string[] = [];
  for (const dimension of plan.dimensions) {
    const reading = plan.readings.find((item) => item.kind === 'single' && item.dimensions[0] === dimension.ref);
    if (!reading) continue;
    const read = readPatternCounts(reading, outcomes[reading.id], plan.dimensions);
    if (!read.ok) {
      if (read.problem === 'truncated') {
        leftOut.push({ kind: 'dimension', dimensions: [ref(dimension)], reason: 'too_many_members', detail: `${dimension.label} has too many members to scan (${read.detail})` });
      } else if (read.problem === 'not_counts') {
        addUpProblems.push(dimension.label);
        leftOut.push({ kind: 'dimension', dimensions: [ref(dimension)], reason: 'does_not_add_up', detail: `${dimension.label}: ${read.detail}` });
      } else {
        leftOut.push({ kind: 'dimension', dimensions: [ref(dimension)], reason: 'reading_failed', detail: `${dimension.label} could not be read: ${read.detail}` });
      }
      continue;
    }
    anyAiSql ||= read.table.aiSql;
    const members: PatternMemberV1[] = read.table.cells
      .map((cell) => ({ key: cell.keys[0]!, value: cell.values[0], label: memberLabel(cell.values[0]), rows: cell.rows, events: cell.events }))
      .filter((member) => member.rows > 0)
      .sort((left, right) => right.rows - left.rows || left.label.localeCompare(right.label) || left.key.localeCompare(right.key));
    if (members.length === 0) {
      leftOut.push({ kind: 'dimension', dimensions: [ref(dimension)], reason: 'no_members', detail: `${dimension.label} has no rows in the population` });
      continue;
    }
    if (members.length > plan.limits.maxMembersRead) {
      leftOut.push({ kind: 'dimension', dimensions: [ref(dimension)], reason: 'too_many_members', detail: `${dimension.label} has ${members.length} members, more than the ${plan.limits.maxMembersRead} a scan reads` });
      continue;
    }
    const sum = members.reduce((acc, member) => ({ rows: acc.rows + member.rows, events: acc.events + member.events }), { rows: 0, events: 0 });
    if (sum.rows !== total.rows || sum.events !== total.events) {
      addUpProblems.push(dimension.label);
      leftOut.push({
        kind: 'dimension', dimensions: [ref(dimension)], reason: 'does_not_add_up',
        detail: `${dimension.label}'s members add up to ${sum.rows} ${plan.outcome.rowsLabel} and ${sum.events} events, not the ${total.rows} and ${total.events} overall (a join may repeat rows)`,
      });
      continue;
    }
    const tested = members.slice(0, plan.limits.maxMembers);
    const folded = members.slice(plan.limits.maxMembers);
    const rest = folded.length
      ? folded.reduce((acc, member) => ({ members: acc.members + 1, rows: acc.rows + member.rows, events: acc.events + member.events }), { members: 0, rows: 0, events: 0 })
      : undefined;
    // Separation is judged on the members a scan would test plus the rest as
    // one group, so a field with a member per row (an id) does not look perfect.
    const separation = separationErrorShare([...tested, ...(rest ? [rest] : [])], total);
    const separates = separation !== undefined && separation <= PATTERN_THRESHOLDS.separationErrorShare;
    if (separates && dimension.timing !== 'before_outcome') {
      separations.push(dimension.label);
      leftOut.push({
        kind: 'dimension', dimensions: [ref(dimension)], reason: 'separates_outcome',
        detail: `${dimension.label} splits ${plan.outcome.label} almost perfectly, which usually means it is recorded after the outcome`,
      });
      continue;
    }
    if (separates) vouched.push(dimension.label);
    if (rest) {
      leftOut.push({
        kind: 'members', dimensions: [ref(dimension)], reason: 'members_over_cap', members: rest.members, rows: rest.rows,
        detail: `${rest.members} smaller members of ${dimension.label} (${formatCount(rest.rows)} ${plan.outcome.rowsLabel}) were counted together and not tested`,
      });
    }
    dimensions.push({
      dimension, members, tested, byKey: new Map(members.map((member) => [member.key, member])),
      ...(rest ? { rest } : {}),
      ...(separation !== undefined ? { separationErrorShare: separation } : {}),
    });
  }
  const singles = plan.readings.filter((reading) => reading.kind === 'single').length;
  checks.push(addUpProblems.length
    ? { id: 'adds_up', status: 'failed', reason: `left out because their counts do not add up to the overall total: ${addUpProblems.join(', ')}` }
    : { id: 'adds_up', status: singles ? 'passed' : 'not_run', reason: singles ? "every dimension read adds up to the overall total" : 'no dimension was read' });
  if (separations.length || vouched.length) {
    checks.push({
      id: 'separation', status: 'failed',
      reason: [
        separations.length ? `left out because each splits the outcome almost perfectly, which usually means it is recorded after it: ${separations.join(', ')}` : '',
        vouched.length ? `kept because the caller says it is recorded before the outcome, though it splits the outcome almost perfectly: ${vouched.join(', ')}` : '',
      ].filter(Boolean).join('; '),
    });
  } else {
    checks.push({ id: 'separation', status: singles ? 'passed' : 'not_run', reason: singles ? 'no dimension splits the outcome almost perfectly' : 'no dimension was read' });
  }
  return { total, dimensions, leftOut, checks, records, anyAiSql };
}
