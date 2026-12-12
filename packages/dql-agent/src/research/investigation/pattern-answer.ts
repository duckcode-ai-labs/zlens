/**
 * "WHAT GOES WITH IT", ANSWERED (advanced analytics, wave 3). The new answers:
 * the host calls this only with its `advancedAnalytics` option on (ZLens: both
 * versions unless a test turns it off).
 *
 * The question is read once (the one AI call), or the answer it follows starts
 * it. From that reading ZLens takes the outcome: a rate whose two parts are
 * counts (converted sessions over sessions), or a count with a yes-or-no field
 * that marks the outcome (orders where "is drink order" is true). The segments
 * to scan are the dimensions Research would break the metric down by. The
 * pattern scan (`patterns/`) runs every reading through the same pipeline as
 * any answer (certified query, semantic metric, then AI-written SQL on the AI
 * lane), corrects for the number of segments it tests (Benjamini-Hochberg),
 * and says how many it tested and how many stand out. It never names a cause:
 * its line is "Pattern, not proven cause".
 */
import { analysisLineSentence, resolveAnalysisLine } from '@zlens/core';
import type { AnalyticalIntentV1, IntentPredicate } from '../../ask-pipeline/intent.js';
import type { AskStoryStepV1, PipelineOutcome } from '../../ask-pipeline/outcomes.js';
import { fieldIdentity } from '../../ask-pipeline/policies.js';
import { readingLane } from '../../ask-pipeline/resolve-intent.js';
import type { VocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { recordReadingCalls, runInvestigationQuery, type InvestigationRun } from './context.js';
import { candidateDimensions } from './dimensions.js';
import { entryLabel, planInvestigationFrame } from './frame.js';
import { DEFAULT_INVESTIGATION_LIMITS } from './loop.js';
import { eventOutcome, rateOutcome } from './patterns/plan.js';
import { runPatternScan } from './patterns/run.js';
import type { PatternOutcomeV1, PatternScanResultV1 } from './patterns/types.js';
import { seriesFilters } from './series-answer.js';
import type { InvestigationFrameSource, InvestigationLimits, InvestigationMetric, InvestigationQueryV1, InvestigationReceiptV1, InvestigationRuntime } from './types.js';

/** Dimensions offered to the scan, most useful first; the scan itself keeps the first five. */
export const PATTERN_CANDIDATE_DIMENSIONS = 8;

/**
 * What a pattern answer proves, on the answer (`payload.analysis`, version 1), in the same shape as a breakdown's and
 * a series answer's. Never `certified`.
 */
export interface PatternAnswerV1 {
  version: 1;
  program: 'pattern';
  line?: { id: 'pattern_not_cause'; words: string; sentence: string };
  /** Not in this data: why there is no pattern answer, in plain words (including "nothing stands out"). */
  refused?: { reason: string; message: string };
  withheld?: string;
  /** Who vouches for the counts: governed definitions, or SQL the AI wrote. Never certified. */
  trust: 'governed' | 'ai_generated';
  checks: Array<{ id: string; passed: boolean; required: boolean; text: string }>;
  outcome: { label: string; rowsLabel: string; kind: PatternOutcomeV1['kind'] };
  /** The restrictions every reading kept, as stable JSON. */
  filters: string;
  /** Segments tested, how many stand out, and the rate held for false findings. */
  scanned?: { tested: number; standOut: number; reported: number; dimensions: number; falseDiscoveryRate: number };
  overall?: { rows: number; events: number; rate: number };
  /** The findings as the answer states them, strongest first. */
  findings: Array<{ words: string; ratePct: number; otherRatePct: number; ratio: number; low: number; high: number; rows: number; events: number; direction: string; text: string }>;
  /** Nothing stood out after the correction: a result of its own, shown as Not in this data. */
  nothingStandsOut?: boolean;
  text: string;
}

export type PatternInvestigationOutcome =
  | {
    kind: 'pattern'; analysis: PatternAnswerV1; scan?: PatternScanResultV1; receipt: InvestigationReceiptV1;
    /** Every query the scan ran, with its outcome: the host tells a query that did not run from data that lacks it. */
    queries?: InvestigationQueryV1[];
  }
  | { kind: 'reading_ended'; outcome: PipelineOutcome; receipt: InvestigationReceiptV1 }
  | { kind: 'clarify'; question: string; options: string[]; receipt: InvestigationReceiptV1 };

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const isTrue = (value: unknown) => value === true || (typeof value === 'string' && /^(true|yes|y|1)$/i.test(value.trim())) || value === 1;
const isBooleanField = (vocabulary: VocabularyIndex, ref: string) => {
  const entry = vocabulary.get(ref);
  return Boolean(entry && (entry.roles.includes('boolean') || /^bool/i.test(entry.dataType ?? '') || /^(is|has|was|did)_/i.test(entry.name)));
};
/** "Is Drink Order" -> "drink order". */
const outcomeWords = (label: string) => label.replace(/_/g, ' ').replace(/^(is|has|was|did)\s+/i, '').trim().toLowerCase();

const CONDITION_WORDS: Record<string, string> = { gt: 'above', gte: 'at least', lt: 'below', lte: 'at most' };

/**
 * The outcome a reading names: a rate of two counts, or a count with the yes-or-no field that marks the outcome (as a
 * filter "is true", or as the field it groups by), or a count with one condition on a number that marks it ("orders
 * whose discount amount is above zero", D5). Undefined when the reading names none of them.
 *
 * A condition is read as two counts per segment, every row and the rows that meet it (`conditionRef`), each an
 * ordinary filtered reading: a semantic layer cannot restrict one measure of two, but every engine filters.
 */
export function patternOutcomeOf(reading: AnalyticalIntentV1, metric: InvestigationMetric, vocabulary: VocabularyIndex): { outcome: PatternOutcomeV1; eventRef?: string; condition?: IntentPredicate; keptFilters: IntentPredicate[] } | undefined {
  const rowsLabel = (ref: string) => entryLabel(vocabulary, ref).toLowerCase();
  if (metric.ratio) {
    return {
      outcome: rateOutcome({
        label: metric.label.toLowerCase(), rowsLabel: rowsLabel(metric.ratio.denominatorRef),
        numerator: { ref: metric.ratio.numeratorRef, ...(metric.ratio.numeratorAggregation ? { aggregation: metric.ratio.numeratorAggregation as never } : {}) },
        denominator: { ref: metric.ratio.denominatorRef, ...(metric.ratio.denominatorAggregation ? { aggregation: metric.ratio.denominatorAggregation as never } : {}) },
      }),
      keptFilters: reading.filters,
    };
  }
  const flag = reading.filters.find((filter) => filter.on !== 'aggregate' && isBooleanField(vocabulary, filter.ref)
    && (filter.op === 'is_true' || (filter.op === 'eq' && filter.values.length === 1 && isTrue(filter.values[0]))));
  const grouped = flag ? undefined : reading.groupBy.find((group) => group.role !== 'time' && isBooleanField(vocabulary, group.ref));
  const eventRef = flag?.ref ?? grouped?.ref;
  const unit = { ref: metric.ref, ...(metric.aggregation ? { aggregation: metric.aggregation } : {}) };
  if (!eventRef) {
    // Only a count can be split into the rows that meet a condition, and only one condition on a number marks it.
    const counts = !metric.aggregation || metric.aggregation === 'count' || metric.aggregation === 'count_distinct';
    const conditions = reading.filters.filter((filter) => filter.on !== 'aggregate' && CONDITION_WORDS[filter.op] && filter.values.length === 1
      && (typeof filter.values[0] === 'number' || (typeof filter.values[0] === 'string' && filter.values[0].trim() !== '' && Number.isFinite(Number(filter.values[0])))));
    if (!counts || conditions.length !== 1 || (reading.time?.ref && fieldIdentity(conditions[0]!.ref, vocabulary) === fieldIdentity(reading.time.ref, vocabulary))) return undefined;
    const condition = conditions[0]!;
    const label = `${outcomeWords(entryLabel(vocabulary, condition.ref))} ${CONDITION_WORDS[condition.op]} ${condition.values[0]}`;
    return {
      outcome: { kind: 'event', label, rowsLabel: rowsLabel(metric.ref), eventsLabel: label, rows: unit, events: { ...unit, scope: [{ ...condition, source: 'inherited' }] } },
      condition,
      keptFilters: reading.filters.filter((filter) => filter !== condition),
    };
  }
  return {
    outcome: eventOutcome({ label: outcomeWords(entryLabel(vocabulary, eventRef)), eventsLabel: outcomeWords(entryLabel(vocabulary, eventRef)), rowsLabel: rowsLabel(metric.ref), unit, eventRef }),
    eventRef,
    keptFilters: reading.filters.filter((filter) => filter !== flag),
  };
}

export async function runPatternInvestigation(input: {
  question: string;
  source: InvestigationFrameSource;
  runtime: InvestigationRuntime;
  limits?: Partial<InvestigationLimits>;
}): Promise<PatternInvestigationOutcome> {
  const { runtime } = input;
  const limits: InvestigationLimits = { ...DEFAULT_INVESTIGATION_LIMITS, ...input.limits };
  const receipt: InvestigationReceiptV1 = { version: 1, programs: [], queries: [], budget: { statementsCap: limits.maxStatements, statementsUsed: 0, aiCalls: 0 }, contextSources: [] };
  const run: InvestigationRun = { question: input.question, runtime, limits, queries: [], receipt, caveats: [] };
  const step = (phase: AskStoryStepV1['phase'], title: string, state: AskStoryStepV1['state'], detail?: string) => {
    try { runtime.onStep({ version: 1, phase, title, state, at: Date.now(), programId: 'pattern', ...(detail ? { detail: detail.slice(0, 600) } : {}) }); } catch { /* a progress view never fails a run */ }
  };

  // 1. The reading: the answer this one follows, or one reading of the question.
  let reading: AnalyticalIntentV1;
  let lane: 'governed' | 'ai';
  if (input.source.kind === 'run') {
    reading = input.source.intent;
    lane = readingLane(reading, runtime.vocabulary());
    step('frame', 'Started from the answer it follows', 'done', reading.reading);
  } else {
    const outcome = await runtime.read(input.question);
    recordReadingCalls(run, outcome);
    if (outcome.kind !== 'reading') return { kind: 'reading_ended', outcome, receipt };
    reading = outcome.intent;
    lane = outcome.lane;
  }
  const vocabulary = runtime.vocabulary();
  const planned = planInvestigationFrame({ reading, vocabulary, lane, question: input.question });
  if (planned.status === 'clarify') {
    return { kind: 'clarify', question: 'This needs an outcome to look at, such as a rate or a yes-or-no field. Which one should it look at?', options: planned.options, receipt };
  }
  // The scan does not need periods: a reading with no date field is read over all of its rows.
  const measure = reading.measures.find((item) => !item.change) ?? reading.measures[0];
  const metric: InvestigationMetric | undefined = planned.status === 'planned' ? planned.plan.metric
    : measure ? { ref: measure.ref, label: entryLabel(vocabulary, measure.ref, measure.alias), additivity: 'additive', ...(measure.aggregation ? { aggregation: measure.aggregation } : {}) } : undefined;
  const refusal = (reason: string, message: string, extra: Partial<PatternAnswerV1> = {}): PatternInvestigationOutcome => ({
    kind: 'pattern', receipt, queries: run.queries,
    analysis: {
      version: 1, program: 'pattern', trust: lane === 'governed' ? 'governed' : 'ai_generated', checks: [], findings: [],
      outcome: { label: metric?.label ?? 'the outcome', rowsLabel: '', kind: 'event' }, filters: '[]',
      ...extra, refused: { reason, message }, withheld: message, text: message,
    },
  });
  if (!metric) return refusal('no_outcome', 'The question names no outcome to look at, such as a rate or a yes-or-no field.');
  const found = patternOutcomeOf(reading, metric, vocabulary);
  if (!found) {
    return refusal('no_outcome', `To look for what goes with an outcome, the question needs a rate of one count over another, or a yes-or-no field that marks the outcome (such as cancelled or converted), or a count with one condition on a number that marks it (such as a discount above zero). It was read as: ${reading.reading}`);
  }
  const { outcome, eventRef, condition } = found;
  const timeRef = planned.status === 'planned' ? planned.plan.timeRef : reading.time?.ref ?? '';
  const identity = (ref: string) => fieldIdentity(ref, vocabulary);
  const keep = (filter: IntentPredicate) => filter.on !== 'aggregate' && !(timeRef && identity(filter.ref) === identity(timeRef));
  const baseFilters = found.keptFilters.filter(keep);
  const window = reading.time?.window && timeRef ? { timeRef, start: reading.time.window.start.slice(0, 10), end: reading.time.window.end.slice(0, 10), ...(reading.time.grain ? { grain: reading.time.grain } : {}), ...(reading.time.window.expression ? { label: reading.time.window.expression } : {}) } : undefined;
  step('frame', `Looking for segments with a different ${outcome.label} rate`, 'done', `${capitalize(outcome.rowsLabel)}, ${outcome.kind === 'rate' ? 'as a rate of two counts' : `marked by ${outcome.label}`}${window ? `, ${window.label ?? `${window.start} to ${window.end}`}` : ''}.`);

  // 2. The segments: the dimensions Research would break the metric down by, the outcome's own field left out.
  const frame = { metric, timeRef, baseFilters, lane, reading: reading.reading };
  const compatible = runtime.compatibleDimensionRefs?.(metric.ratio?.denominatorRef ?? metric.ref);
  const { candidates } = candidateDimensions({ vocabulary, frame, question: input.question, ...(compatible ? { compatibleRefs: compatible } : {}), cap: PATTERN_CANDIDATE_DIMENSIONS + 1, codesAsCategories: true });
  const outcomeRef = eventRef ?? condition?.ref;
  const dimensions = candidates
    .filter((candidate) => !outcomeRef || identity(candidate.ref) !== identity(outcomeRef))
    .slice(0, PATTERN_CANDIDATE_DIMENSIONS)
    .map((candidate) => ({ ref: candidate.ref, label: candidate.label }));
  if (!dimensions.length) return refusal('no_dimensions', `No field is known to split ${outcome.rowsLabel} into segments.`, { outcome: { label: outcome.label, rowsLabel: outcome.rowsLabel, kind: outcome.kind } });
  step('analyze', `Scanning ${dimensions.length} fields: ${dimensions.map((dimension) => dimension.label).join(', ')}`, 'done');

  // 3. The scan: every reading through the pipeline, corrected for the number of segments tested. An outcome marked
  // by a yes-or-no field is read as the count grouped by that field too, then folded back into rows and events: a
  // semantic layer cannot restrict one measure of two (`measure_scope_not_expressible`), but every engine groups.
  // A condition's scan reads twice per segment set, so it reads half as many sets within the same statement budget.
  const scan = await runPatternScan(
    { outcome, dimensions, ...(baseFilters.length ? { baseFilters } : {}), ...(window ? { window } : {}), ...(condition ? { limits: { maxReadings: Math.max(2, Math.floor(limits.maxStatements / 2)) } } : {}) },
    async (patternReading) => {
      const split = condition ? conditionIntents(patternReading.intent, outcome) : undefined;
      if (split) {
        const all = await runInvestigationQuery(run, { purpose: 'pattern', programId: patternReading.id, label: split.rows.reading, intent: split.rows, allowAiSql: lane === 'ai' });
        if (all.status !== 'answered') return all;
        const meeting = await runInvestigationQuery(run, { purpose: 'pattern', programId: `${patternReading.id}:condition`, label: split.events.reading, intent: split.events, allowAiSql: lane === 'ai' });
        // No row meets the condition in any of these segments: none of them has an event.
        if (meeting.status === 'no_rows') return mergeConditionCounts(all, undefined, split.rows, vocabulary, outcome);
        return meeting.status === 'answered' ? mergeConditionCounts(all, meeting, split.rows, vocabulary, outcome) : meeting;
      }
      const folded = eventRef ? foldedEventIntent(patternReading.intent, eventRef) : undefined;
      const result = await runInvestigationQuery(run, { purpose: 'pattern', programId: patternReading.id, label: patternReading.label, intent: folded ?? patternReading.intent, allowAiSql: lane === 'ai' });
      return folded && result.status === 'answered' ? foldEventCounts(result, eventRef!, folded, vocabulary) : result;
    },
  );
  const checks = scan.checks.filter((check) => check.status !== 'not_run').map((check) => ({ id: check.id, passed: check.status === 'passed', required: check.status === 'failed', text: capitalize(check.reason) }));
  const base = { version: 1 as const, program: 'pattern' as const, checks, outcome: { label: outcome.label, rowsLabel: outcome.rowsLabel, kind: outcome.kind }, filters: seriesFilters(baseFilters) };
  if (scan.status === 'refused') {
    step('report', 'The scan could not run', 'done', scan.message);
    return { kind: 'pattern', scan, receipt, queries: run.queries, analysis: { ...base, trust: lane === 'governed' ? 'governed' : 'ai_generated', findings: [], refused: { reason: scan.reason, message: scan.message }, withheld: scan.message, text: scan.message } };
  }
  const trust: PatternAnswerV1['trust'] = scan.anyAiSql || lane === 'ai' ? 'ai_generated' : 'governed';
  const scanned = { tested: scan.scanned.tested, standOut: scan.scanned.standOut, reported: scan.scanned.reported, dimensions: scan.scanned.dimensions, falseDiscoveryRate: scan.falseDiscoveryRate };
  if (scan.status === 'nothing_stands_out') {
    step('report', `Nothing stands out among ${scan.scanned.tested} segments`, 'done');
    return { kind: 'pattern', scan, receipt, queries: run.queries, analysis: { ...base, trust, scanned, overall: scan.overall, findings: [], nothingStandsOut: true, refused: { reason: 'nothing_stands_out', message: scan.text }, withheld: scan.text, text: scan.text } };
  }
  const line = resolveAnalysisLine('pattern_not_cause', scan.lineSentence ?? analysisLineSentence('pattern_not_cause'));
  step('report', `${scan.findings.length} ${scan.findings.length === 1 ? 'segment stands' : 'segments stand'} out among ${scan.scanned.tested}`, 'done');
  return {
    kind: 'pattern', scan, receipt, queries: run.queries,
    analysis: {
      ...base, trust, scanned, overall: scan.overall,
      ...(line ? { line: { id: 'pattern_not_cause', words: line.words, sentence: line.sentence } } : {}),
      findings: scan.findings.map((finding) => ({
        words: finding.words, ratePct: finding.rounded.ratePct, otherRatePct: finding.rounded.otherRatePct, ratio: finding.rounded.ratio,
        low: finding.rounded.low, high: finding.rounded.high, rows: finding.rows, events: finding.events, direction: finding.direction, text: finding.text,
      })),
      text: scan.text,
    },
  };
}

/**
 * A pattern reading whose events are the rows where a yes-or-no field is true, rewritten as the rows grouped by that
 * field too: one measure, no per-measure restriction. Undefined when the reading is not of that form.
 */
export function foldedEventIntent(intent: AnalyticalIntentV1, eventRef: string): AnalyticalIntentV1 | undefined {
  const rows = intent.measures.find((measure) => measure.alias === 'rows');
  const events = intent.measures.find((measure) => measure.alias === 'events');
  const marks = events?.scope?.length === 1 && events.scope[0]!.ref === eventRef && events.scope[0]!.op === 'is_true';
  if (!rows || !events || !marks || events.ref !== rows.ref) return undefined;
  return {
    ...intent,
    measures: [rows],
    groupBy: [...intent.groupBy, { ref: eventRef, role: 'categorical' }],
    expectedShape: 'grouped',
  };
}

/**
 * A condition outcome's reading as two ordinary readings: every row, and the rows that meet the condition (the events
 * measure's one scope, made a filter). Undefined when the reading is not one.
 *
 * Each says in its own words what it counts. AI-written SQL is drafted from the words, and the scan's words ("Count of
 * orders and those with discount amount above 0") ask for both counts: the re-test's statement counted both in one
 * SELECT with no WHERE, and every order was read as discounted (D5).
 */
export function conditionIntents(intent: AnalyticalIntentV1, outcome: Pick<PatternOutcomeV1, 'rowsLabel' | 'label'>): { rows: AnalyticalIntentV1; events: AnalyticalIntentV1 } | undefined {
  const rows = intent.measures.find((measure) => measure.alias === 'rows');
  const events = intent.measures.find((measure) => measure.alias === 'events');
  if (!rows || !events || events.ref !== rows.ref || events.scope?.length !== 1) return undefined;
  const { scope, ...unit } = events;
  const both = `${outcome.rowsLabel} and those with ${outcome.label}`;
  const say = (counted: string) => (intent.reading.includes(both) ? intent.reading.replace(both, counted) : `Count of ${counted}.`);
  return {
    rows: { ...intent, reading: say(outcome.rowsLabel), measures: [rows] },
    events: { ...intent, reading: say(`${outcome.rowsLabel} with ${outcome.label}`), measures: [{ ...unit, alias: 'rows' }], filters: [...intent.filters, scope[0]!] },
  };
}

/**
 * The two readings of a condition outcome as the scan reads them: per segment, `rows` from the first and `events`
 * from the second (none where no row meets the condition; `meeting` undefined when no row met it at all). Columns are
 * recognised as in `foldEventCounts`.
 *
 * Each reading holds one count. A statement that returns a second number counted something else beside it (the
 * re-test's "orders" beside "orders with a discount", with no WHERE), so neither number is known to be the one asked
 * for, and the reading is not used; nor is one where more rows meet the condition than there are rows.
 */
export function mergeConditionCounts(
  all: Extract<Awaited<ReturnType<typeof runInvestigationQuery>>, { status: 'answered' }>,
  meeting: Extract<Awaited<ReturnType<typeof runInvestigationQuery>>, { status: 'answered' }> | undefined,
  intent: AnalyticalIntentV1,
  vocabulary: VocabularyIndex,
  outcome: Pick<PatternOutcomeV1, 'rowsLabel' | 'label'>,
): Awaited<ReturnType<typeof runInvestigationQuery>> {
  const leaf = (ref: string) => (vocabulary.get(ref)?.name ?? ref.replace(/^[a-z_]+:/i, '').split('.').pop() ?? ref).toLowerCase();
  const segmentRefs = intent.groupBy.map((group) => group.ref);
  const unitRef = intent.measures[0]?.ref;
  const isNumber = (value: unknown) => typeof value === 'number' || typeof value === 'bigint' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
  const columnsOf = (executed: typeof all.rows) => {
    const metas = executed.columnsMeta ?? [];
    const byRef = (ref: string) => metas.find((meta) => meta.ref === ref)?.name
      ?? executed.columns.find((column) => column.toLowerCase() === leaf(ref) || column.toLowerCase().endsWith(`__${leaf(ref)}`));
    const count = executed.columns.find((column) => column.toLowerCase() === 'rows') ?? (unitRef ? byRef(unitRef) : undefined);
    const segments = segmentRefs.map(byRef);
    // Any other column holding numbers is a second count.
    const others = executed.columns.filter((column) => column !== count && !segments.includes(column)
      && executed.rows.some((row) => row[column] !== null && row[column] !== undefined) && executed.rows.every((row) => row[column] === null || row[column] === undefined || isNumber(row[column])));
    return { count, segments, others };
  };
  const first = columnsOf(all.rows);
  const second = meeting ? columnsOf(meeting.rows) : { count: 'rows', segments: first.segments, others: [] };
  if (!first.count || !second.count || first.segments.some((column) => !column) || second.segments.some((column) => !column)) {
    return { status: 'unanswered', id: all.id, message: `the two readings do not show which column holds the count or each segment (columns: ${all.rows.columns.join(', ')})` };
  }
  for (const [read, columns, words] of [[all, first, outcome.rowsLabel], [meeting, second, `${outcome.rowsLabel} with ${outcome.label}`]] as const) {
    if (read && columns.others.length) {
      return { status: 'unanswered', id: read.id, message: `the statement that counts ${words} returned more than one count, so it is not known which one is the count asked for` };
    }
  }
  const key = (row: Record<string, unknown>, columns: Array<string | undefined>) => JSON.stringify(columns.map((column) => row[column!] ?? null));
  const events = new Map<string, number>();
  for (const row of meeting?.rows.rows ?? []) {
    const count = Number(row[second.count] ?? 0);
    if (!Number.isFinite(count)) return { status: 'unanswered', id: meeting!.id, message: 'a reading returned a count that is not a number' };
    events.set(key(row, second.segments), (events.get(key(row, second.segments)) ?? 0) + count);
  }
  const rows = all.rows.rows.map((row) => {
    const count = Number(row[first.count!] ?? 0);
    return { ...Object.fromEntries(first.segments.map((column) => [column!, row[column!] ?? null])), rows: Number.isFinite(count) ? count : NaN, events: events.get(key(row, first.segments)) ?? 0 };
  });
  if (rows.some((row) => !Number.isFinite(row.rows))) return { status: 'unanswered', id: all.id, message: 'a reading returned a count that is not a number' };
  if (rows.some((row) => row.events > row.rows)) {
    return { status: 'unanswered', id: meeting?.id ?? all.id, message: `more ${outcome.rowsLabel} with ${outcome.label} were counted than ${outcome.rowsLabel} in a segment, so the two counts do not read the same rows` };
  }
  const metas = all.rows.columnsMeta ?? [];
  return {
    status: 'answered', id: all.id, aiSql: all.aiSql || Boolean(meeting?.aiSql),
    rows: {
      columns: [...(first.segments as string[]), 'rows', 'events'], rows, rowCount: rows.length,
      executionTimeMs: (all.rows.executionTimeMs ?? 0) + (meeting?.rows.executionTimeMs ?? 0),
      ...(all.rows.truncated || meeting?.rows.truncated ? { truncated: true } : {}),
      columnsMeta: [...first.segments.map((column, index) => ({ ...(metas.find((meta) => meta.name === column) ?? { name: column!, kind: 'text' as const }), ref: segmentRefs[index] })), { name: 'rows', kind: 'number' }, { name: 'events', kind: 'number' }],
    } as typeof all.rows,
  };
}

/**
 * The folded reading's result as the scan reads it: per segment, `rows` over both values and `events` where true.
 * Columns are recognised as everywhere in Research: by the ref the pipeline recorded, then by name (a semantic engine
 * names them after the metric and the field, not the reading's aliases).
 */
export function foldEventCounts(result: Extract<Awaited<ReturnType<typeof runInvestigationQuery>>, { status: 'answered' }>, eventRef: string, intent: AnalyticalIntentV1, vocabulary: VocabularyIndex): Awaited<ReturnType<typeof runInvestigationQuery>> {
  const { rows: executed } = result;
  const metas = executed.columnsMeta ?? [];
  const leaf = (ref: string) => (vocabulary.get(ref)?.name ?? ref.replace(/^[a-z_]+:/i, '').split('.').pop() ?? ref).toLowerCase();
  const byRef = (ref: string) => metas.find((meta) => meta.ref === ref)?.name
    ?? executed.columns.find((column) => column.toLowerCase() === leaf(ref) || column.toLowerCase().endsWith(`__${leaf(ref)}`));
  const unitRef = intent.measures[0]?.ref;
  const eventColumn = byRef(eventRef);
  const rowsColumn = executed.columns.find((column) => column.toLowerCase() === 'rows') ?? (unitRef ? byRef(unitRef) : undefined);
  const segmentRefs = intent.groupBy.map((group) => group.ref).filter((ref) => ref !== eventRef);
  const segmentColumns = segmentRefs.map(byRef);
  if (!eventColumn || !rowsColumn || segmentColumns.some((column) => !column)) {
    return { status: 'unanswered', id: result.id, message: `the folded reading does not show which column holds ${!eventColumn ? 'the yes-or-no field' : !rowsColumn ? 'the count' : 'each segment'} (columns: ${executed.columns.join(', ')})` };
  }
  const cells = new Map<string, Record<string, unknown>>();
  for (const row of executed.rows) {
    const key = JSON.stringify(segmentColumns.map((column) => row[column!] ?? null));
    const cell = cells.get(key) ?? { ...Object.fromEntries(segmentColumns.map((column) => [column!, row[column!] ?? null])), rows: 0, events: 0 };
    const count = Number(row[rowsColumn] ?? 0);
    if (!Number.isFinite(count)) return { status: 'unanswered', id: result.id, message: 'the folded reading returned a count that is not a number' };
    cell.rows = (cell.rows as number) + count;
    if (isTrue(row[eventColumn])) cell.events = (cell.events as number) + count;
    cells.set(key, cell);
  }
  const rows = [...cells.values()];
  const segmentMetas = segmentColumns.map((column, index) => metas.find((meta) => meta.name === column) ?? { name: column!, kind: 'text' as const, ref: segmentRefs[index] });
  return {
    status: 'answered', id: result.id, aiSql: result.aiSql,
    rows: {
      columns: [...(segmentColumns as string[]), 'rows', 'events'], rows, rowCount: rows.length,
      ...(executed.truncated ? { truncated: true } : {}),
      columnsMeta: [...segmentMetas.map((meta, index) => ({ ...meta, ref: meta.ref ?? segmentRefs[index] })), { name: 'rows', kind: 'number' }, { name: 'events', kind: 'number' }],
    } as typeof executed,
  };
}

/** The answer in plain words: the scan's own sentences, then the line's fixed sentence. A refusal is its reason. */
export function patternAnswerText(analysis: PatternAnswerV1): string {
  if (analysis.refused) return analysis.refused.message;
  return analysis.line ? `${analysis.text}\n\n${analysis.line.sentence}` : analysis.text;
}
