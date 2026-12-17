import { formatPlainNumber, formatQuarter } from '@zlens/core';
import { describeIntent, type AnalyticalIntentV1 } from './intent.js';
import { withoutTrailing } from '../text-ends.js';
import { relationName, type ExecutedRows, type ResultColumnMeta, type WarehouseFailure } from './execute.js';
import type { PreparedCandidate, PreparedRefusal } from './prepare/types.js';
import type { VocabularyIndex } from './vocabulary.js';
import type { InvestigationReceiptV1 } from '../research/investigation/types.js';

/**
 * THE FOUR WAYS A TURN ENDS, and the words for each.
 *
 * answered · clarify · gap · failed (plus the two non-analytical replies).
 * A gap says which of five things is true — not retrieved, not modeled,
 * ambiguous, unsupported, denied — and names the nearest vocabulary. A
 * failure names the stage and carries the verbatim error. Nothing here ever
 * describes budgets, dispatches, snapshots or kernels.
 */

export type GapKind = 'not_retrieved' | 'not_modeled' | 'ambiguous' | 'unsupported' | 'denied';

export interface PipelineReceipt {
  version: 1;
  vocabularyFingerprint: string;
  intent?: AnalyticalIntentV1;
  reading?: string;
  dispatches: Array<{
    purpose: string; ms: number; reply?: string;
    /** The size of what was sent, so a prompt budget is a measured number. */ promptChars?: number;
    /** When the call finished (epoch ms), so AI calls sit in order beside the story. */ at?: number;
    /** 1-based attempt within its reading or drafting. */ attempt?: number;
    /** The certified blocks a drafting call was given as the team's approved computations (their refs). */ blocks?: string[];
    /** What the call was for, in the words the run views use. */ label?: 'read' | 'correct' | 'reread' | 'draft' | 'redraft' | 'fix' | 'retry_empty' | 'widen' | 'review' | 'revise';
    /** What a drafting call returned; a result review says accepted or revise. */ outcome?: 'sql' | 'declined' | 'rejected' | 'error' | 'accepted' | 'revise';
  }>;
  candidates: Array<{ tier: string; trust: string; proof: string[]; sqlFingerprint?: string; engine?: string }>;
  /** The checks an AI-written statement was held to before it ran: one entry per check per draft. */
  checks?: Array<{ id: 'stated_values' | 'required_filters' | 'join_fanout' | 'certified_joins' | 'catalog_columns' | 'read_only' | 'key_labels' | 'join_keys_filled'; label: string; passed: boolean; message: string; attempt: number }>;
  refusals: PreparedRefusal[];
  /** Tier attempts per preparation round, in order. */
  tiers: Array<{ round: number; tier: string; outcome: string; detail?: string }>;
  executed?: { tier: string; sqlFingerprint: string; rowCount: number; ms: number; proofs: string[] };
  timings: Record<string, number>;
  reuse?: 'interpretation' | 'preparation' | 'none';
  build?: Record<string, string>;
  /** Question words naming vocabulary the reading does not use; shown as a warning, never a refusal. */
  uncovered?: string[];
  /** Refs or words the question named that the whole inventory holds outside this envelope — explained, never read. */
  outOfScope?: Array<{ ref: string; domain?: string }>;
  /** What each uncovered word means: a restriction the reading did not apply, or a word it may cover under another name. */
  /** `names`: the kinds of governed object the word names exactly (a metric, an entity, a dimension …). */
  coverage?: Array<{ word: string; state: 'unsatisfied' | 'uncertain'; names?: string[] }>;
  /** Member literals the host grounded against allowlisted columns before preparing (canonical value, or that none matched). */
  grounding?: string[];
  /** Why resolution or execution stopped, verbatim, when it did. */
  failure?: { stage: 'resolve' | 'prepare' | 'execute'; reason?: string; message: string; problems?: Array<{ path: string; message: string; suggestions?: string[] }>; warehouse?: WarehouseFailure };
  /** Warehouse statements this run dispatched and how many failed; `executed` is the one that succeeded. A failed attempt is never "no query ran". */
  /** What the host sent to the warehouse for this run: queries attempted, of which failed and succeeded. */
  warehouse?: { attempts: number; failures: number; executions?: number };
  /** Last fully completed pipeline phase; retained when a deadline/cancellation interrupts the next phase. */
  lastCompletedPhase?: string;
  /** Exact physical bindings admitted for this request; targets are redacted fingerprints. */
  physicalBindings?: Array<{ relation: string; completeness: 'complete' | 'partial'; columns: number; targetFingerprint?: string }>;
  /**
   * What the answer does NOT carry although the question asked for it: a
   * requested human label the governed vocabulary could not reach, a facet the
   * project does not model. An answer with an unmet obligation is served with
   * the omission named; it never counts as a complete one.
   */
  unmet?: Array<{ obligation: 'display_label' | 'coverage'; message: string; refs?: string[] }>;
  /** The original question's obligations and what each later reading did with them. */
  ledger?: { clauses: Array<{ clause: string; kind?: string }>; timeGrain?: { ref: string; grain: string }; measures: string[]; entries: Array<{ clause: string; kind?: string; disposition: string; by?: string; round: number }> };
  /** The context ledger (CTX-010): what was retrieved, admitted, rendered, selected, enforced and used. Identifiers and counts only. */
  context?: ContextLedgerV1;
  /** Every typed policy effect applied to the reading (SKILL-004), by skill and field. */
  policies?: Array<{ policyId: string; field: string; effect: string }>;
  /** What the run did, in order, in the reader's words: what was searched, what each tier found or missed, what ran. */
  story?: AskStoryStepV1[];
  /** A Research run's investigation: its frame, programs, budget and one pipeline receipt per query. */
  investigation?: InvestigationReceiptV1;
}

/**
 * One step of the story a run tells while it works and keeps afterwards.
 * `missed` is a place the run looked and did not find an answer (a tier that
 * refused, a field the reading named that the project does not hold); it is
 * part of the path, not an error. Titles and details never carry row values.
 */
export interface AskStoryStepV1 {
  version: 1;
  /** Ask phases, then Research's: framing the change, checking the data, analysing it, drilling in, weighing the evidence, writing the report. */
  phase: 'context' | 'read' | 'search' | 'tier' | 'join' | 'schema' | 'execute' | 'frame' | 'check' | 'analyze' | 'drill' | 'verdict' | 'report';
  /** Research: the program this step belongs to, and the query it ran. */
  programId?: string;
  queryId?: string;
  title: string;
  detail?: string;
  /** The schema step: every table shown to the SQL writer, in order. The title names the areas or the first few; this is the whole list, for observability and benchmarks. */
  relations?: string[];
  state: 'done' | 'missed' | 'failed';
  ms?: number;
  /** Epoch milliseconds when the step finished; orders host and pipeline steps into one story. */
  at: number;
}

export interface ContextLedgerV1 {
  version: 1;
  /** Where the host's context assembly spent its time, by phase (ms): base source, relevance, warehouse probe, source rebuild, pack, projection, index. */
  timings?: Record<string, number>;
  packId?: string;
  snapshotId?: string;
  envelope?: { activeDomain: string | null; ancestors: string[]; descendants: string[]; allowedImports: number; purpose?: string; modelAreaId?: string; skillRefs?: string[]; source: string; confidence: string };
  retrieved?: { lanes?: Record<string, number>; fused?: number };
  admitted?: { byKind: Record<string, number>; dropped?: Record<string, number>; unindexed?: Record<string, number>; eligibleFingerprint?: string };
  rendered?: { byKind: Record<string, number>; charsByKind: Record<string, number>; totalChars: number; truncated: Array<{ kind: string; shown: number; total: number }>; skills: string[]; hints: string[] };
  selected?: { refs: string[]; byKind: Record<string, number>; unrendered: string[] };
  enforced?: { policies: Array<{ policyId: string; field: string; effect: string }>; requiredFilters: string[]; gaps: string[] };
  /** An unscoped question whose context all came from one domain: the domain Ask offers to scope to. Never applied on its own. */
  suggestedDomain?: string;
  /**
   * What the answer used. A join an AI-written statement made also names its
   * two relations, its keys and the Modeling relationship it followed
   * (`authority` certified | validated | draft | stale), or `none`.
   */
  used?: { joins: Array<{ source: string; relationshipId?: string; name?: string; authority: string; scope?: string; relations?: string[]; keys?: Array<{ from: string; to: string }> }>; relations: string[]; tier?: string; engine?: string };
}

/**
 * The Ask pipeline's diagnostic receipt, persisted on the run root as
 * `diagnosticReceiptV9` and served by the trace API as `runtimeReceiptV9`.
 * V1–V8 receipts stay readable for the runs that carry them.
 */
export type AskPipelineReceiptV9 = PipelineReceipt;

export type PipelineOutcome =
  /** `record`: the answer as the conversation keeps it for the next question (see composeAnswerRecord); absent, the text is the record. */
  | { kind: 'answered'; intent: AnalyticalIntentV1; candidate: PreparedCandidate; result: ExecutedRows; text: string; record?: string; receipt: PipelineReceipt }
  | { kind: 'clarify'; intent: AnalyticalIntentV1; question: string; options: Array<{ ref: string; label: string; description?: string }>; text: string; receipt: PipelineReceipt }
  | { kind: 'conversation' | 'definition'; reply: string; text: string; receipt: PipelineReceipt; intent?: AnalyticalIntentV1 }
  /** `executedSql`: the statement that ran on the warehouse before the gap or failure was declared (an empty aggregate, a failed statement), for the host's audit; absent when nothing ran. */
  | { kind: 'gap'; gap: GapKind; message: string; nearest: string[]; text: string; receipt: PipelineReceipt; intent?: AnalyticalIntentV1; offerExploration: boolean; executedSql?: string }
  | { kind: 'failed'; stage: 'resolve' | 'prepare' | 'execute'; message: string; text: string; receipt: PipelineReceipt; intent?: AnalyticalIntentV1; executedSql?: string }
  /** Only with `stopAfter: 'reading'`: the proven, policed reading, before anything is prepared. */
  | { kind: 'reading'; intent: AnalyticalIntentV1; lane: 'governed' | 'ai'; text: string; receipt: PipelineReceipt };

export function labelFor(vocabulary: VocabularyIndex): (ref: string) => string {
  return (ref) => {
    const entry = vocabulary.get(ref);
    if (!entry) return ref;
    return (entry.label ?? entry.name).replace(/_/g, ' ');
  };
}

/** An ISO instant at UTC midnight is a calendar date; it is never rendered through the host timezone. */
const UTC_MIDNIGHT = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?(?:Z|\+00:00)$/;

/**
 * A column that holds the DIFFERENCE between two percentages: only that is said in percentage points ("+5.2 pp").
 * A share or a rate written on the 0-100 scale is still a percent: "58.8%", never "58.8 pp" (new-user test V13,
 * Q14). "Percent change" is a percent too (growth of 8.1%), so "change" alone does not make a difference.
 */
const PERCENT_DIFFERENCE_NAME = /(^|_)(pp|percentage_points?|pct_pts?|pct_points?|point_change|points_change)(_|$)|(^|_)(pct|percent|percentage|rate|share)_(diff|difference|delta|gap|spread)(_|$)|(^|_)(diff|difference|delta|gap|spread)_(in_|of_)?(pct|percent|percentage|rate|share)(_|$)/i;
export function percentDifferenceColumn(name: string): boolean {
  return PERCENT_DIFFERENCE_NAME.test(name.replace(/["`[\]]/g, '').replace(/\s+/g, '_'));
}

/**
 * The unit of a percent column whose values are already on the 0-100 scale (the SQL multiplied by 100): a percent,
 * unless the column is a difference between two percentages, which is said in percentage points.
 */
export function scaledPercentUnit(name: string): 'percent' | 'percentage_points' {
  return percentDifferenceColumn(name) ? 'percentage_points' : 'percent';
}

const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;

export function formatValue(value: unknown, meta?: ResultColumnMeta): string {
  if (value === null || value === undefined) return 'null';
  // A warehouse returns NUMBER and DECIMAL as text: a figure whose column says how to show it is shown that way, so
  // a share reads "9.1%" in the sentence as in the table, not "0.091112233293042612" (B3).
  if (meta && typeof value === 'string' && NUMERIC_TEXT.test(value.trim())
    && (meta.kind === 'percent' || meta.kind === 'count' || meta.kind === 'currency' || meta.decimals !== undefined)) {
    const number = Number(value.trim());
    if (Number.isFinite(number)) return formatValue(number, meta);
  }
  // A quarter reads as the quarter, never its first day (D1).
  if (meta?.kind === 'date' && meta.grain === 'quarter') {
    const quarter = formatQuarter(value);
    if (quarter) return quarter;
  }
  if (meta && typeof value === 'number' && Number.isFinite(value)) {
    if (meta.kind === 'percent') {
      // `fraction` is 0.588; `percent` and `percentage_points` are already on the 0-100 scale.
      const points = meta.unit === 'percentage_points' || meta.unit === 'percent' ? value : value * 100;
      return meta.unit === 'percentage_points' ? `${formatPlainNumber(points, meta.decimals ?? 1)} pp` : `${formatPlainNumber(points, meta.decimals ?? 1)}%`;
    }
    if (meta.kind === 'count') return formatPlainNumber(Math.round(value));
    if (meta.kind === 'currency') return formatPlainNumber(value, meta.decimals ?? 2);
    if (meta.decimals !== undefined) return formatPlainNumber(value, meta.decimals);
  }
  if (typeof value === 'number') return formatPlainNumber(value);
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? formatValue(value.toISOString(), meta?.kind === 'date' ? meta : undefined) : 'null';
  if (typeof value === 'string') {
    const date = UTC_MIDNIGHT.exec(value);
    return date ? date[1]! : value;
  }
  return String(value);
}

// A name establishes currency only when it says money. "total", "amount" and
// "value" are generic: total_points is not dollars, and a repo that means
// money by them declares a display format.
// A column or metric NAMED as a percentage holds a fraction unless it declares otherwise.
const PERCENT_NAME = /(^|_)(pct|percent|percentage)(_|$)/i;
const CURRENCY_NAME = /(^|_)(revenue|sales|spend|price|cost|profit|income|tax|fee|fees|salary|wage|wages|payment|payments|budget|margin_amount|gmv|arr|mrr)(_|$)|(^|_)(order|invoice|bill|payment|sale|purchase|transaction)_(total|amount|value)(_|$)/i;
const COUNT_NAME = /(^|_)(count|orders|customers|items|units|quantity|num|number)(_|$)/i;
const UTC_DAY = /^\d{4}-\d{2}-\d{2}(T00:00:00(?:\.0+)?(?:Z|\+00:00))?$/;

/**
 * The units contract of a result: what each column IS, from the vocabulary
 * entry it carries (display format, aggregation, metric type), the intent
 * (a time grain, a ratio of two measures), and only then the values.
 */
export function describeResultColumns(intent: AnalyticalIntentV1, result: Pick<ExecutedRows, 'columns' | 'rows'>, vocabulary: VocabularyIndex): ResultColumnMeta[] {
  const lower = (value: string) => value.toLowerCase();
  const entryOf = (ref: string) => vocabulary.get(ref);
  const byName = new Map<string, { ref?: string; meta: Partial<ResultColumnMeta> }>();
  const kindOfEntry = (ref: string, aggregation?: string): Partial<ResultColumnMeta> => {
    const entry = entryOf(ref);
    if (!entry) return {};
    // A column part of a ratio carries its own aggregation: counting is a count.
    if (aggregation === 'count' || aggregation === 'count_distinct') return { kind: 'count' };
    if (entry.displayFormat) return { kind: entry.displayFormat.kind, ...(entry.displayFormat.kind === 'currency' ? { unit: entry.displayFormat.currency ?? 'USD' } : entry.displayFormat.kind === 'percent' ? { unit: 'fraction' } : {}), ...(entry.displayFormat.decimals !== undefined ? { decimals: entry.displayFormat.decimals } : {}) };
    if (entry.metricType === 'ratio') return { kind: 'percent', unit: 'fraction' };
    // A derived formula that multiplies by 100 is already on the 0-100 scale (growth, margin %): a percent, and
    // percentage points only when it is a difference of two percentages.
    if (entry.metricType === 'derived' && /\*\s*100(?![0-9.])/.test(entry.expr ?? '')) return { kind: 'percent', unit: scaledPercentUnit(entry.name) };
    const aggregate = (entry.physical?.aggregate ?? entry.aggregation ?? '').toLowerCase();
    if (aggregate === 'count' || aggregate === 'count_distinct') return { kind: 'count' };
    // dbt counts are often a SUM over 1 (`order_count: expr: 1, agg: sum`), or a sum named as a count.
    const summedExpr = (entry.physical?.expr ?? entry.expr ?? '').replace(/^SUM\(|\)$/gi, '').replace(/"[^"]*"\./g, '').trim();
    if (aggregate === 'sum' && (/^1$/.test(summedExpr) || /^\s*1\s*$/.test(entry.expr ?? '') || COUNT_NAME.test(entry.name) || COUNT_NAME.test(entry.label ?? '') || /(^|_)count(_|$)/i.test(summedExpr))) return { kind: 'count' };
    if (entry.roles.includes('time')) return { kind: 'date' };
    // An AGGREGATED field takes its type from the aggregation: SUM(team_lost)
    // over a Boolean is a number of losses, not a flag. Only an unaggregated
    // field keeps the Boolean kind.
    const aggregated = Boolean(aggregate) || entry.kind === 'metric' || entry.kind === 'measure' || (aggregation !== undefined && aggregation !== 'none');
    const booleanField = entry.roles.includes('boolean') || entry.dataType?.toLowerCase() === 'boolean';
    // The average of a yes/no flag is a share of rows (home-team wins: 0.588 is 58.8%, V14 gate Q14); any other
    // aggregation of it (SUM of losses) is a number.
    if (booleanField && aggregation === 'avg') return { kind: 'percent', unit: 'fraction' };
    if (booleanField) return aggregated ? { kind: 'number' } : { kind: 'boolean' };
    if (PERCENT_NAME.test(entry.name)) return { kind: 'percent', unit: 'fraction' };
    if (entry.kind === 'metric' || entry.kind === 'measure') return CURRENCY_NAME.test(entry.name) ? { kind: 'currency', unit: 'USD' } : { kind: 'number' };
    if (/(int|decimal|numeric|double|float|real|bigint)/i.test(entry.dataType ?? '')) return { kind: 'number' };
    return { kind: 'text' };
  };
  const register = (name: string | undefined, ref: string | undefined, meta: Partial<ResultColumnMeta>) => {
    if (!name) return;
    byName.set(lower(name), { ...(ref ? { ref } : {}), meta });
  };
  for (const measure of intent.measures) {
    const entry = entryOf(measure.ref);
    const name = measure.alias ?? entry?.name ?? measure.ref.replace(/^ratio:/, '').replace(/^change:/, '').replace(/[^A-Za-z0-9_]+/g, '_');
    if (measure.change) {
      // A percentage change is a fraction of the earlier value; an absolute
      // change keeps the unit of what it compares.
      if (measure.change.as === 'percent') { register(name, undefined, { kind: 'percent', unit: 'fraction' }); continue; }
      const compared = intent.measures.find((item) => (item.alias ?? '') === measure.change!.base);
      register(name, undefined, compared && !compared.derived && !compared.change ? kindOfEntry(compared.ref, compared.aggregation) : { kind: 'number' });
      continue;
    }
    if (measure.derived) {
      const numerator = kindOfEntry(measure.derived.numerator, measure.derived.numeratorAggregation);
      const denominator = kindOfEntry(measure.derived.denominator, measure.derived.denominatorAggregation);
      // A share, rate or percentage is a fraction; a "per" ratio is a number
      // in the numerator's unit (points per game), currency per count stays
      // currency. Nothing else may become a percent: when a repo's metadata
      // gives no type for the operands they both read as text, and matching
      // unknown against unknown once turned 3.26 rebounds a game into 326%.
      const perName = /(^|[_\s])per([_\s]|$)/i.test(name);
      // A margin is a fraction (a profit margin, 0.23) or a difference in its operands' own unit (a winning margin
      // of 73 points, once shown as 7,300%: new-user test V9 retest). The values say which.
      const sampled = result.rows.slice(0, 50).flatMap((row) => {
        const key = Object.keys(row).find((column) => column.toLowerCase() === name.toLowerCase());
        const value = key === undefined ? Number.NaN : Number(row[key]);
        return Number.isFinite(value) ? [value] : [];
      });
      const fractionWord = /(pct|percent|percentage|share)|(^|[_\s])rate([_\s]|$)/i.test(name);
      const fractionMargin = /margin/i.test(name) && sampled.length > 0 && sampled.every((value) => Math.abs(value) <= 1.5);
      const fractionByName = !perName && (fractionWord || fractionMargin);
      const meta: Partial<ResultColumnMeta> = numerator.kind === 'currency' && (denominator.kind === 'count' || denominator.kind === 'number') ? { kind: 'currency', unit: 'USD' }
        : fractionByName || (numerator.kind === denominator.kind && numerator.kind === 'currency') ? { kind: 'percent', unit: 'fraction' }
        : { kind: 'number' };
      register(name, undefined, meta);
      continue;
    }
    // A column measure carries its own aggregation: SUM over a Boolean column is a number. A measure the reading
    // NAMED as a percentage ("HOME_WIN_PERCENT") is one: a fraction when its values are, else on the 0-100 scale.
    const columnMeta = kindOfEntry(measure.ref, measure.aggregation);
    if ((columnMeta.kind === undefined || columnMeta.kind === 'number' || columnMeta.kind === 'text') && PERCENT_NAME.test(name)) {
      const sampled = result.rows.slice(0, 50).flatMap((row) => {
        const key = Object.keys(row).find((column) => column.toLowerCase() === name.toLowerCase());
        const value = key === undefined ? Number.NaN : Number(row[key]);
        return Number.isFinite(value) ? [value] : [];
      });
      register(name, measure.ref, sampled.length > 0 && sampled.every((value) => Math.abs(value) <= 1.5) ? { kind: 'percent', unit: 'fraction' } : { kind: 'percent', unit: scaledPercentUnit(name) });
    } else {
      register(name, measure.ref, columnMeta);
    }
    if (entry?.name && entry.name !== name) register(entry.name, measure.ref, kindOfEntry(measure.ref, measure.aggregation));
  }
  for (const group of intent.groupBy) {
    const entry = entryOf(group.ref);
    const base = entry?.physical?.column ?? entry?.name;
    const meta: Partial<ResultColumnMeta> = group.role === 'time' ? { kind: 'date', ...(group.grain ? { grain: group.grain } : {}) } : kindOfEntry(group.ref);
    register(base, group.ref, meta);
    if (group.role === 'time' && base && group.grain) register(`${base}_${group.grain}`, group.ref, meta);
  }
  for (const ref of intent.display) { const entry = entryOf(ref); register(entry?.physical?.column ?? entry?.name, ref, kindOfEntry(ref)); }
  const values = (column: string) => result.rows.slice(0, 50).map((row) => row[column]).filter((value) => value !== null && value !== undefined);
  // A metric a semantic view import named with the view in front, because another metric had the plain name
  // (`sv_total_net_sales` beside `total_net_sales`), is shown by the name the import gave it ("total net sales"),
  // never as "Sv total net sales" (new-user test, run 25, I11).
  const measureNames = new Set(vocabulary.entries.filter((entry) => entry.kind === 'metric' || entry.kind === 'measure').map((entry) => lower(entry.name)));
  const prefixedLabel = (key: string): string | undefined => {
    const entry = vocabulary.entries.find((item) => (item.kind === 'metric' || item.kind === 'measure') && (lower(item.name) === key || key.endsWith(`__${lower(item.name)}`)));
    const label = entry?.label?.trim();
    if (!entry || !label) return undefined;
    const plain = lower(label).split(/[^a-z0-9]+/).filter(Boolean).join('_');
    const name = lower(entry.name);
    return plain && name !== plain && name.endsWith(`_${plain}`) && measureNames.has(plain) ? label : undefined;
  };
  const withLabel = (meta: ResultColumnMeta): ResultColumnMeta => {
    const label = prefixedLabel(lower(meta.name));
    return label ? { ...meta, label } : meta;
  };
  const describeColumn = (rawColumn: string): ResultColumnMeta => {
    const column = String(rawColumn ?? '');
    const key = lower(column);
    // Semantic engines qualify a column (`order_item__ordered_at__month`); the
    // registered name is found under the qualifier and the grain suffix.
    const stripped = key.replace(/__(day|week|month|quarter|year)$/, '');
    const found = byName.get(key)
      ?? [...byName.entries()].find(([name]) => stripped === name || stripped.endsWith(`__${name}`) || key.endsWith(`__${name}`) || key.endsWith(`_${name}`) || key.startsWith(`${name}__`))?.[1];
    if (found?.meta.kind) return { name: column, ...found.meta, kind: found.meta.kind, ...(found.ref ? { ref: found.ref } : {}) };
    const sample = values(column);
    if (sample.length && sample.every((value) => typeof value === 'boolean')) return { name: column, kind: 'boolean' };
    if (sample.length && sample.every((value) => typeof value === 'string' && UTC_DAY.test(value))) return { name: column, kind: 'date' };
    if (sample.length && sample.every((value) => typeof value === 'number' || typeof value === 'bigint')) {
      // A column named as a percentage is one: a fraction when its values are, else already on the 0-100 scale
      // ("HOME_WIN_PERCENT 58.8" is 58.8%, from SQL written from the words with no reading to say so).
      if (PERCENT_NAME.test(column)) return { name: column, kind: 'percent', unit: sample.every((value) => Math.abs(Number(value)) <= 1.5) ? 'fraction' : 'percent' };
      if (COUNT_NAME.test(column) && sample.every((value) => Number.isInteger(Number(value)))) return { name: column, kind: 'count' };
      return CURRENCY_NAME.test(column) ? { name: column, kind: 'currency', unit: 'USD' } : { name: column, kind: 'number' };
    }
    return { name: column, kind: 'text' };
  };
  return result.columns.map((rawColumn) => withLabel(describeColumn(rawColumn)));
}

/** What a column names, without the word that says how: SEASON_NAME and SEASON_ID are both about SEASON. */
const NAMING_SUFFIX = /_(?:id|key|code|name|nickname|label|title|desc|description|display_name)$/i;
const LABEL_SUFFIX = /_(?:name|nickname|label|title|desc|description|display_name)$/i;

/**
 * COLUMNS THAT ONLY REPEAT ANOTHER. A season's name that is the season itself ("2007" beside 2007) names nothing:
 * the answer read "2003 · 2003 · 93" and "201142 · 2007 · 2007 · 1" (new-user test V13, Q8 and Q11). A column whose
 * values equal, row for row, another shown column about the same thing is not shown; the label goes, the column it
 * repeats stays. Two figures that happen to agree (wins 5, home wins 5) are about different things and both stay.
 */
export function repeatedColumns(columns: string[], rows: Array<Record<string, unknown>>): string[] {
  if (rows.length === 0) return [];
  const stem = (column: string) => column.replace(/["`[\]]/g, '').trim().toLowerCase().replace(NAMING_SUFFIX, '');
  const cell = (value: unknown) => (value === null || value === undefined ? '' : value instanceof Date ? value.toISOString() : String(value).trim());
  const same = (left: string, right: string) => rows.some((row) => cell(row[left]) !== '') && rows.every((row) => cell(row[left]) === cell(row[right]));
  const dropped = new Set<string>();
  columns.forEach((column, index) => {
    for (const earlier of columns.slice(0, index)) {
      if (dropped.has(earlier) || dropped.has(column) || stem(earlier) !== stem(column) || !same(earlier, column)) continue;
      // The label goes; the column it repeats stays.
      dropped.add(LABEL_SUFFIX.test(earlier) && !LABEL_SUFFIX.test(column) ? earlier : column);
    }
  });
  return columns.filter((column) => dropped.has(column));
}

/** The result without the columns that only repeat another (see repeatedColumns). */
export function withoutRepeatedColumns(result: ExecutedRows): ExecutedRows {
  const repeated = repeatedColumns(result.columns, result.rows);
  if (repeated.length === 0) return result;
  const kept = result.columns.filter((column) => !repeated.includes(column));
  return {
    ...result,
    columns: kept,
    rows: result.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !repeated.includes(column)))),
    ...(result.columnsMeta ? { columnsMeta: result.columnsMeta.filter((meta) => !repeated.includes(meta.name)) } : {}),
  };
}

const TECHNICAL_IDENTIFIER = /(?:^|_)(?:id|uuid|key|code)$/i;
// A column that reads as a name beside an id (the result table hides the id beside it).
const BUSINESS_LABEL = /(?:name|title|label|display|description|customer|account|product|region|segment|category|channel)$/i;
/** A value no reader can read: a UUID, or a long run of hex digits. */
const OPAQUE_VALUE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{16,})$/i;

/**
 * THE COLUMNS THE PROSE READS OUT. A column of opaque values (UUIDs, hashes)
 * is never read out: "4b6c2304-2b9e-… · 11.29" tells a reader nothing, and
 * the result table already hides such an id beside its name. When nothing in
 * the result names those rows, the answer says what identifies them instead.
 * A readable key (a player number, a store code) is still read out.
 */
export function proseColumns(columns: string[], rows: Array<Record<string, unknown>>): { shown: string[]; opaque: string[]; unnamed: string[] } {
  const sample = rows.slice(0, 50);
  const opaque = columns.filter((column) => {
    const values = sample.map((row) => row[column]).filter((value) => value !== null && value !== undefined && value !== '');
    return values.length > 0 && values.every((value) => typeof value === 'string' && OPAQUE_VALUE.test(value.trim()));
  });
  const named = columns.some((column) => !opaque.includes(column) && BUSINESS_LABEL.test(column) && !TECHNICAL_IDENTIFIER.test(column));
  return { shown: columns.filter((column) => !opaque.includes(column)), opaque, unnamed: named ? [] : opaque };
}

/** A column of identifiers (GAME_ID, TEAM_ID, a surrogate key): the table shows it, the answer sentence reads the name beside it. */
const ID_COLUMN = /(?:^|_)(?:id|key|uuid)$/i;
const ACRONYMS = new Set(['id', 'ids', 'url', 'sku', 'kpi', 'usd', 'eur', 'gbp', 'nba', 'uuid', 'ytd', 'mtd', 'qtd']);
const AGGREGATE_WORDS: Record<string, string> = { sum: 'total', avg: 'average', average: 'average', max: 'max', min: 'min', median: 'median' };
/** Short forms a column name uses and a reader does not ("PCT_HOME_TEAM_WINS" reads "percent home team wins"). */
const SHORT_WORDS: Record<string, string> = { pct: 'percent', avg: 'average', cnt: 'count', num: 'number', qty: 'quantity' };

/**
 * A result column's name as a reader says it, lower case as it sits inside a sentence: TOTAL_POINTS reads
 * "total points", COUNT(DISTINCT PLAYER_ID) "distinct player ID count" (new-user test V12: the answer read
 * "COUNT(DISTINCT PLAYER ID): 2611" and "TOTAL POINTS: 596"). The same words the answer's table uses for its headers.
 */
export function readableColumnName(name: string): string {
  const raw = name.trim();
  const words = (text: string) => text.replace(/["`[\]]/g, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((word) => word.toLowerCase()).map((word) => SHORT_WORDS[word] ?? word);
  const say = (parts: string[]) => parts.map((word) => (ACRONYMS.has(word) ? word.toUpperCase() : word)).join(' ');
  if (!raw) return name;
  if (/\s/.test(raw) && !/_/.test(raw) && !/[()]/.test(raw) && /[a-z]/.test(raw)) return raw;
  // A function call ("COUNT(DISTINCT PLAYER_ID)"), read by position rather than by a pattern that backtracks.
  const open = raw.indexOf('(');
  const fnName = open > 0 && raw.endsWith(')') ? raw.slice(0, open).trim() : '';
  if (/^[A-Za-z_]+$/.test(fnName)) {
    const fn = fnName.toLowerCase();
    const args = raw.slice(open + 1, -1).trim();
    const distinct = /^distinct\s/i.test(args);
    const inner = distinct ? args.slice('distinct'.length).trim() : args;
    const innerWords = inner === '*' ? [] : words(inner.split('.').pop() ?? inner);
    if (fn === 'count') return innerWords.length ? say([...(distinct ? ['distinct'] : []), ...innerWords, 'count']) : 'row count';
    const lead = AGGREGATE_WORDS[fn];
    if (lead && innerWords.length) return say([lead, ...innerWords]);
  }
  const parts = words(raw.split('.').pop() ?? raw);
  return parts.length ? say(parts) : raw;
}

/** The column names a project lists (TOTAL_POINTS, game_id), and its tables' names, for `readingInLabels`. */
export function vocabularyNames(vocabulary: VocabularyIndex): { columns: string[]; tables: string[] } {
  const columns: string[] = [];
  const tables: string[] = [];
  for (const entry of vocabulary.entries) {
    if (entry.kind === 'relation') {
      tables.push(entry.name, entry.physical?.relation ?? '', entry.model ?? '');
      columns.push(...(entry.columns ?? []));
    } else if (entry.kind === 'column' || entry.kind === 'metric' || entry.kind === 'measure' || entry.kind === 'dimension') {
      columns.push(entry.name, entry.physical?.column ?? '');
    }
  }
  return { columns: columns.filter(Boolean), tables: tables.filter(Boolean) };
}

const lastPart = (name: string) => (name.split('.').pop() ?? name).replace(/["`[\]]/g, '').trim().toLowerCase();

/**
 * A READING SAYS A COLUMN THE WAY THE ANSWER DOES: "using TOTAL_POINTS as the measure" reads "using total points as
 * the measure" (V2, tester V14 Q16), in the words the answer's sentence and table headers use. A name with an
 * underscore is said in words when it is a column the project lists, or a name written in capitals from words
 * (GAME_ID); a table's name stays as the Source line writes it, and a qualified name (t.TOTAL_POINTS) or a call
 * (SUM(...)) is left alone.
 */
export function readingInLabels(reading: string, columns: Iterable<string> = [], tables: Iterable<string> = []): string {
  if (!reading.includes('_')) return reading;
  const known = new Set([...columns].map(lastPart).filter((name) => name.includes('_')));
  const tableNames = new Set([...tables].map(lastPart));
  return reading.replace(/(?<![\w$.])[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?![\w$(]|\.[A-Za-z_"])/g, (token) => {
    const lower = token.toLowerCase();
    if (tableNames.has(lower)) return token;
    const capitals = token === token.toUpperCase() && token.split('_').every((part) => /^[A-Z]{2,}$/.test(part));
    return known.has(lower) || capitals ? readableColumnName(token) : token;
  });
}

const capitalized = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text);
/** A sentence ends once: a reading written as a question keeps its question mark ("…in 2015?", never "…in 2015?."). */
export function endSentence(text: string): string {
  const trimmed = withoutTrailing(text.trim(), '.');
  return /[?!]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
/** A replacement that keeps a capital at the start of what it replaces ("A scalar" → "One number"). */
const sameCase = (match: string, words: string) => (/^[A-Z]/.test(match) ? capitalized(words) : words);
const SCALAR_NOUN = String.raw`(?:count|value|number|total|sum|result|figure|answer|amount)`;
/**
 * The words a reader knows: a certified block is a certified saved query (new-user test V12, Q13's reading); a
 * scalar is one number, and the person who asked is "you", never "the user" (V4 tester: "a scalar count", "(a
 * scalar)", "the certified saved query the user selected"). The interpreter writes the reading; the answer says it
 * in these words, and the reading kept for the next question stays the model's own.
 */
export function readerWords(text: string): string {
  return text.replace(/\bcertified blocks\b/gi, 'certified saved queries').replace(/\bcertified block\b/gi, 'certified saved query')
    // "a scalar count of games" is the count of games; "a scalar count", "(a scalar)" is one number.
    .replace(/\ba (?:single )?scalar (count|total|sum|average) of\b/gi, (match, noun: string) => sameCase(match, `the ${noun.toLowerCase()} of`))
    .replace(new RegExp(String.raw`\ba (?:single )?scalar ${SCALAR_NOUN}\b|\ba (?:single )?scalar\b(?![ -]\w)`, 'gi'), (match) => sameCase(match, 'one number'))
    // "a single scalar question" would read "a single single-number question".
    .replace(/\bsingle scalar\b/gi, (match) => sameCase(match, 'single-number'))
    .replace(/\bscalars\b/gi, (match) => sameCase(match, 'single numbers'))
    .replace(/\bscalar\b/gi, (match) => sameCase(match, 'single-number'))
    .replace(/\bthe user (selected|chose|picked|named|asked|requested|specified)\b/gi, (match, verb: string) => sameCase(match, `you ${verb.toLowerCase()}`));
}

/** English words that end in "key" and name no key. */
const KEY_WORDS = new Set(['turkey', 'hockey', 'jockey', 'monkey', 'donkey', 'whiskey', 'lackey', 'malarkey']);

/**
 * A column of identifiers: GAME_ID, TEAM_ID, ID, a surrogate key (`*_KEY`), a key written as one word the way TPC-H
 * writes them (N_NATIONKEY, C_CUSTKEY, O_ORDERKEY), or one in camel case (playerId, nationKey).
 */
export function identifierColumn(column: string): boolean {
  const bare = column.replace(/["`[\]]/g, '').trim();
  if (ID_COLUMN.test(bare) || /[a-z0-9](?:Id|ID|Key|KEY)$/.test(bare) && /[a-z]/.test(bare)) return true;
  const last = (bare.split(/[_\s.]+/).filter(Boolean).pop() ?? '').toLowerCase();
  return last.length > 3 && last.endsWith('key') && !KEY_WORDS.has(last);
}

/**
 * What one row says, without its identifier columns when a name stands beside them: GAME_ID, TEAM_ID, N_NATIONKEY,
 * and a label's own key (TEAM beside TEAM_NAME). "UNITED STATES: n nationkey 24, total order revenue …" read the
 * nation's key out as a figure (V2, listing retake F3).
 */
function answerColumns(shown: string[], rows: Array<Record<string, unknown>>, metaOf: (column: string) => ResultColumnMeta | undefined): string[] {
  const textLike = (column: string) => {
    const meta = metaOf(column);
    if (meta && meta.kind !== 'text') return false;
    const values = rows.slice(0, 20).map((row) => row[column]).filter((value) => value !== null && value !== undefined && value !== '');
    return values.length > 0 && values.every((value) => typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(value.trim()));
  };
  const stem = (column: string) => column.replace(/["`[\]]/g, '').trim().toLowerCase().replace(NAMING_SUFFIX, '');
  // A label's key: the column the label names (TEAM beside TEAM_NAME), when it is not itself text.
  const labelKeys = new Set(shown.filter((column) => LABEL_SUFFIX.test(column.replace(/["`[\]]/g, '').trim()) && textLike(column)).map(stem));
  const ids = shown.filter((column) => identifierColumn(column) || (labelKeys.has(stem(column)) && !LABEL_SUFFIX.test(column.replace(/["`[\]]/g, '').trim()) && !textLike(column)));
  const named = shown.some((column) => !ids.includes(column) && textLike(column));
  // "2544 · LeBron James · 591" read the player's number aloud; the name says who it is (new-user test V12).
  return named ? shown.filter((column) => !ids.includes(column)) : shown;
}

/** A column of codes rather than amounts: a key, a code, a number that identifies (no thousands separator). */
const CODE_COLUMN = /(?:^|_)(?:id|key|uuid|code|zip|zipcode|postcode|postal_code|phone|number|no)$/i;
/** A column of years or seasons: 2015 is a year, never "2,015". */
const YEAR_COLUMN = /(?:^|_)(?:year|yr|season|fy|fiscal_year)$/i;

/** Whether a column's values are years or seasons: by its name or its grain, or a name that says year or season over values that are all years (SEASON_START 2003). */
function yearColumn(column: string, meta: ResultColumnMeta | undefined, rows: Array<Record<string, unknown>> = []): boolean {
  const bare = column.replace(/["`[\]]/g, '').trim().replace(/\s+/g, '_');
  if (YEAR_COLUMN.test(bare) || meta?.grain === 'year') return true;
  if (!/year|season|(?:^|_)yr(?:_|$)/i.test(bare)) return false;
  const values = rows.slice(0, 50).map((row) => row[column]).filter((value) => value !== null && value !== undefined);
  return values.length > 0 && values.every((value) => Number.isInteger(Number(value)) && Number(value) >= 1800 && Number(value) <= 2200);
}

/** "26622" in a sentence reads "26,622"; "2375.5" reads "2,375.5"; "58.8%" and short numbers are unchanged. */
export function withThousands(text: string): string {
  const match = /^(-?)(\d{4,})(\.\d+)?(%| pp)?$/.exec(text);
  if (!match) return text;
  const digits = match[2]!;
  let grouped = '';
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) grouped += ',';
    grouped += digits.charAt(index);
  }
  return `${match[1]}${grouped}${match[3] ?? ''}${match[4] ?? ''}`;
}

/** A column read out as a label rather than a figure: text, or a year or season beside other figures. */
function labelColumns(columns: string[], rows: Array<Record<string, unknown>>, metaOf: (column: string) => ResultColumnMeta | undefined): string[] {
  const textLike = (column: string) => {
    const meta = metaOf(column);
    if (meta && meta.kind !== 'text' && meta.kind !== 'date') return false;
    const values = rows.slice(0, 20).map((row) => row[column]).filter((value) => value !== null && value !== undefined && value !== '');
    return values.length > 0 && values.every((value) => typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(value.trim()));
  };
  return columns.filter((column) => textLike(column) || yearColumn(column, metaOf(column), rows));
}

/**
 * The answer in one sentence, from the cells: "Total points: 596.", "Hornets: preseason wins 4.", "5 rows,
 * starting with LeBron James · 46,612; Kevin Durant · 32,272; Carmelo Anthony · 31,658." Numbers carry thousands
 * separators; identifiers, years and seasons never do. A row with several figures names each one ("Bucks: points
 * per game 118.67, wins 56, games played 73, win percent 76.7%"), never a string of bare numbers (V13).
 */
function answerSentence(result: ExecutedRows, shown: string[], metaOf: (column: string) => ResultColumnMeta | undefined): string | undefined {
  const columns = answerColumns(shown, result.rows, metaOf);
  if (!columns.length) return undefined;
  const value = (row: Record<string, unknown>, column: string) => {
    const meta = metaOf(column);
    const text = formatValue(row[column], meta);
    const bare = column.replace(/["`[\]]/g, '').trim().replace(/\s+/g, '_');
    return CODE_COLUMN.test(bare) || identifierColumn(bare) || yearColumn(column, meta, result.rows) || meta?.kind === 'date' ? text : withThousands(text);
  };
  const labels = labelColumns(columns, result.rows, metaOf).slice(0, 3);
  const figures = columns.filter((column) => !labels.includes(column)).slice(0, 6);
  if (result.rowCount === 1) {
    const row = result.rows[0] ?? {};
    const pairs = figures.map((column, index) => {
      const name = metaOf(column)?.label ?? readableColumnName(column);
      return labels.length ? `${name} ${value(row, column)}` : `${index === 0 ? capitalized(name) : name}: ${value(row, column)}`;
    });
    if (labels.length && pairs.length) return `${labels.map((column) => value(row, column)).join(' · ')}: ${pairs.join(', ')}.`;
    if (labels.length) return `${labels.map((column) => value(row, column)).join(' · ')}.`;
    return `${pairs.join(', ')}.`;
  }
  // One figure beside its labels reads as "Bucks · 118.67"; two or more are each named.
  const labelled = figures.length >= 2;
  const first = result.rows.slice(0, 3).map((row) => (labelled
    ? `${labels.length ? `${labels.map((column) => value(row, column)).join(' · ')}: ` : ''}${figures.map((column) => `${metaOf(column)?.label ?? readableColumnName(column)} ${value(row, column)}`).join(', ')}`
    : columns.map((column) => value(row, column)).join(' · ')));
  const count = `${result.truncated ? `The first ${result.rowCount}` : result.rowCount} rows`;
  return `${count}, starting with ${first.join('; ')}.`;
}

/** Deterministic answer prose from the rows themselves: no claim without a cell behind it. */
export function composeAnsweredText(intent: AnalyticalIntentV1, result: ExecutedRows, vocabulary: VocabularyIndex, trust: string, extras: {
  notes?: string[]; caveats?: string[]; tier?: string;
  /** Which rows it counts ("it counts only playoff games …"): said with the reading. */
  scope?: string[];
  /** The source line's words, when the default for the trust is not enough (the tables the AI read, and why it wrote the SQL). */
  source?: string;
  /** Said instead of "I read this as …" when no reading could be made (the AI model ran out of time reading the question). */
  readingNote?: string;
} = {}): string {
  // THREE PARTS, in this order (new-user test V12): the answer in one sentence, then how the question was read, then
  // one source line. No SQL in the text (the SQL tab shows it), no identifiers read out beside a name.
  const names = vocabularyNames(vocabulary);
  const reading = readerWords(readingInLabels(intent.reading || describeIntent(intent, labelFor(vocabulary)), [...names.columns, ...result.columns], names.tables));
  const readingParts: string[] = [extras.readingNote ? endSentence(extras.readingNote) : `I read this as: ${endSentence(reading)}`];
  for (const line of extras.scope ?? []) readingParts.push(endSentence(capitalized(line.trim())));
  const answerParts: string[] = [];
  const columns = result.columns;
  const metaOf = (column: string) => result.columnsMeta?.find((meta) => meta.name === column);
  if (result.rowCount === 0) {
    answerParts.push('The query ran and returned no rows for that reading.');
  } else {
    const prose = proseColumns(columns, result.rows);
    // Rows told apart only by opaque keys are said to be, never read out.
    const keyedOnly = prose.unnamed;
    const sentence = answerSentence(result, prose.shown, metaOf);
    if (sentence) answerParts.push(sentence);
    else answerParts.push(`${result.rowCount} row${result.rowCount === 1 ? '' : 's'}.`);
    if (keyedOnly.length) answerParts.push(`The rows are identified by ${keyedOnly.join(', ')}, internal key${keyedOnly.length === 1 ? '' : 's'} with no name beside ${keyedOnly.length === 1 ? 'it' : 'them'} in this result.`);
  }
  const lines = answerParts;
  const sourceLine = `Source: ${endSentence(readerWords(extras.source ?? (trust === 'certified' ? 'a certified saved query'
    : trust === 'governed' ? 'the semantic layer'
      // A semantic compile labelled for review: no AI wrote its SQL, but a join is not certified.
      : extras.tier === 'semantic' ? 'the semantic layer, through a join that is not certified (review before relying on it)'
        : 'SQL written by AI from the tables (review before relying on it)')))}`;
  // CONCENTRATION IS A TOTAL, NOT A LIST. "How concentrated is scoring among
  // the top five" asks what the five together are, and five rows of "1.0%"
  // never say 4.4%. The shares are over one whole-period denominator, so they
  // add up: the sum is the answer to the question that was asked.
  const shareColumn = intent.measures.find((measure) => measure.derived?.denominatorScope === 'overall')?.alias;
  if (shareColumn && intent.limit !== undefined && result.rowCount > 1 && columns.includes(shareColumn)) {
    const total = result.rows.reduce((sum, row) => {
      const value = typeof row[shareColumn] === 'number' ? row[shareColumn] as number : Number(row[shareColumn]);
      return Number.isFinite(value) ? sum + value : sum;
    }, 0);
    lines.push(`Together the ${result.rowCount} rows are ${formatValue(total, metaOf(shareColumn))} of the whole period.`);
  }
  // Identity: several members share the asked-for name; the rows keep them apart.
  for (const note of extras.notes ?? []) {
    if (note.startsWith('identity:')) readingParts.push(endSentence(capitalized(note.slice('identity:'.length).trim())));
    // A join the warehouse proved but nobody certified is said out loud.
    else if (note.startsWith('relationship:')) readingParts.push(endSentence(capitalized(note.slice('relationship:'.length).trim())));
  }
  // Definitions: a grouping or filter dimension with a governed description
  // is explained ("new" is a customer with one lifetime order).
  const defined = [...intent.groupBy.map((group) => group.ref), ...intent.filters.map((predicate) => predicate.ref)]
    .map((ref) => vocabulary.get(ref))
    .filter((entry, index, all): entry is NonNullable<typeof entry> => Boolean(entry && entry.kind === 'dimension' && entry.description && all.indexOf(entry) === index))
    .slice(0, 2);
  if (defined.length) readingParts.push(`Definitions: ${defined.map((entry) => `${entry.label ?? entry.name}: ${entry.description!.replace(/\s+/g, ' ').slice(0, 200).replace(/[.\s]+$/, '')}`).join('; ')}.`);
  for (const caveat of extras.caveats ?? []) readingParts.push(endSentence(capitalized(readerWords(caveat.trim()))));
  return [lines.join(' '), readingParts.join(' '), sourceLine].join('\n\n');
}

/**
 * THE ANSWER AS THE CONVERSATION KEEPS IT, for the model that reads the next question ("Which of those…"). It is
 * the full technical record: the reading first, the leading rows with their keys, which tables the SQL read, what it
 * filtered on and why no governed tier answered. A person reads `composeAnsweredText`; the model keeps the keys and
 * filters the follow-up must edit. Its wording is the one follow-up prompts have always carried, so a recorded
 * conversation replays as it was recorded.
 */
export function composeAnswerRecord(intent: AnalyticalIntentV1, result: ExecutedRows, vocabulary: VocabularyIndex, trust: string, extras: { notes?: string[]; caveats?: string[]; tier?: string } = {}): string {
  const reading = intent.reading || describeIntent(intent, labelFor(vocabulary));
  const lines: string[] = [`I read this as: ${reading.replace(/[.\s]+$/, '')}.`];
  const columns = result.columns;
  const metaOf = (column: string) => result.columnsMeta?.find((meta) => meta.name === column);
  if (result.rowCount === 0) {
    lines.push('The query ran and returned no rows for that reading.');
    return lines.join(' ');
  }
  const prose = proseColumns(columns, result.rows);
  const keyedOnly = prose.unnamed;
  const keyedNote = keyedOnly.length ? `The rows are identified by ${keyedOnly.join(', ')}, internal key${keyedOnly.length === 1 ? '' : 's'} with no name beside ${keyedOnly.length === 1 ? 'it' : 'them'} in this result.` : undefined;
  if (result.rowCount === 1 && columns.length <= 4) {
    const row = result.rows[0] ?? {};
    if (prose.shown.length) lines.push(prose.shown.map((column) => `${column.replace(/_/g, ' ')}: ${formatValue(row[column], metaOf(column))}`).join(', ') + '.');
    if (keyedNote) lines.push(keyedNote);
  } else {
    lines.push(`${result.rowCount} row${result.rowCount === 1 ? '' : 's'} across ${columns.length} column${columns.length === 1 ? '' : 's'}${result.truncated ? ' (bounded)' : ''}.`);
    const first = prose.shown.length ? result.rows.slice(0, 3).map((row) => prose.shown.map((column) => formatValue(row[column], metaOf(column))).join(' · ')) : [];
    if (first.length) lines.push(`Leading rows: ${first.join(' | ')}.`);
    if (keyedNote) lines.push(keyedNote);
  }
  const shareColumn = intent.measures.find((measure) => measure.derived?.denominatorScope === 'overall')?.alias;
  if (shareColumn && intent.limit !== undefined && result.rowCount > 1 && columns.includes(shareColumn)) {
    const total = result.rows.reduce((sum, row) => {
      const value = typeof row[shareColumn] === 'number' ? row[shareColumn] as number : Number(row[shareColumn]);
      return Number.isFinite(value) ? sum + value : sum;
    }, 0);
    lines.push(`Together the ${result.rowCount} rows are ${formatValue(total, metaOf(shareColumn))} of the whole period.`);
  }
  for (const note of extras.notes ?? []) {
    if (note.startsWith('identity:')) lines.push(`${note.slice('identity:'.length).trim().replace(/[.\s]+$/, '')}.`);
    else if (note.startsWith('relationship:')) lines.push(`${note.slice('relationship:'.length).trim().replace(/[.\s]+$/, '')}.`);
  }
  const defined = [...intent.groupBy.map((group) => group.ref), ...intent.filters.map((predicate) => predicate.ref)]
    .map((ref) => vocabulary.get(ref))
    .filter((entry, index, all): entry is NonNullable<typeof entry> => Boolean(entry && entry.kind === 'dimension' && entry.description && all.indexOf(entry) === index))
    .slice(0, 2);
  if (defined.length) lines.push(`Definitions: ${defined.map((entry) => `${entry.label ?? entry.name}: ${entry.description!.replace(/\s+/g, ' ').slice(0, 200).replace(/[.\s]+$/, '')}`).join('; ')}.`);
  lines.push(trust === 'certified' ? 'Source: a certified saved query.'
    : trust === 'governed' ? 'Source: the semantic layer.'
      : extras.tier === 'semantic' ? 'Source: the semantic layer, through a join that is not certified (review before relying on it).'
        : 'Source: SQL written by AI from the schema (review before relying on it).');
  for (const caveat of extras.caveats ?? []) lines.push(caveat.replace(/[.\s]+$/, '') + '.');
  return lines.join(' ');
}

export function composeGapText(gap: GapKind, message: string, nearest: string[], offerExploration: boolean): string {
  const because = {
    not_retrieved: 'nothing in the governed catalogue was retrieved for it',
    not_modeled: 'the project does not model it',
    ambiguous: 'it can be read more than one way',
    unsupported: 'the governed engines cannot express it',
    denied: 'policy does not allow it',
  }[gap];
  const near = nearest.length ? ` The nearest governed vocabulary: ${nearest.join(', ')}.` : '';
  const offer = offerExploration ? ' You can ask for a review-required exploration of the physical tables instead.' : '';
  return `No governed query was run because ${because}: ${message}.${near}${offer}`;
}

/**
 * What a person reads when a query could not be completed. A warehouse
 * failure is said in its class's words: a missing or unreadable table names
 * only tables the statement reads; a column or function the warehouse lacks
 * is said as such, never as a table "the connection cannot see".
 *
 * Without a host the warehouse's own words follow, for the person running
 * the project. With a host (`warehouse.reference`), they stay in the host's
 * log: the answer gives the reference to ask an administrator about, and
 * nothing of the statement the host sent (RFC 0010 HH-3).
 */
export function composeFailedText(stage: 'resolve' | 'prepare' | 'execute', message: string, warehouse?: WarehouseFailure): string {
  const where = stage === 'resolve' ? 'while reading the question' : stage === 'prepare' ? 'while preparing the query; no warehouse query ran' : 'on the warehouse';
  if (stage === 'execute' && warehouse) {
    const named = warehouse.relations.length ? ` ${warehouse.relations.join(', ')}` : '';
    const hosted = Boolean(warehouse.reference);
    const column = warehouse.column ? ` (${warehouse.column})` : '';
    const table = warehouse.relations.length === 1 ? `the ${relationName(warehouse.relations[0]!)} table` : 'its table';
    const lead = warehouse.class === 'warehouse_suspended'
      ? hosted
        ? 'The warehouse is not running, so the query could not execute. Ask the same question again once it is running.'
        : 'The warehouse is not running, so the query could not execute. Resume it and ask the same question again.'
      : warehouse.class === 'relation_missing'
        ? hosted
          ? `The warehouse does not have${named || ' a table this answer reads'}, although the catalog lists it.`
          : `The connection cannot see${named || ' the table this query needs'}, although the catalog lists it. The catalog and the warehouse disagree; refresh the catalog or point the connection at the database that has it.`
        : warehouse.class === 'relation_denied'
          ? hosted
            ? `This connection is not allowed to read${named || ' the table this answer needs'}.`
            : `This connection is not allowed to read${named || ' the table this query needs'}. Grant it access, or ask with data it can read.`
          : warehouse.class === 'catalog_stale'
            ? `No query was sent:${named || ' a table this query needs'} is already known to be missing on this connection.`
            : warehouse.class === 'column_missing'
              ? `A column this answer reads${column} is not in ${table} on the warehouse. The table may have changed since the answer was defined${hosted ? '.' : '; refresh the catalog, or update the block or model that names it.'}`
              : warehouse.class === 'function_missing'
                ? `The statement calls a function${warehouse.function ? ` (${warehouse.function})` : ''} that this warehouse does not have. ${hosted ? 'Rephrase the question.' : 'Rephrase the question, or name a function this warehouse supports.'}`
                : hosted
                  ? 'The warehouse could not run this statement.'
                  : undefined;
    if (lead && hosted) return `${lead} Ask your administrator about reference ${warehouse.reference}.`;
    if (lead) return `${lead} The warehouse said: ${message}`;
  }
  return `This could not be completed ${where}: ${message}`;
}
