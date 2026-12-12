/**
 * FORECAST, "IS THIS UNUSUAL" AND "SINCE WHEN", ANSWERED (advanced analytics
 * Phase 2). The new answers: the host calls this only with its
 * `advancedAnalytics` option on (ZLens: both versions unless a test turns it off).
 *
 * The question is read once (or the answer it follows starts it), framed like
 * any investigation (the metric, its date field, the restrictions), and the
 * metric's history is measured as one series through the same pipeline as
 * every other reading: a certified saved query first, then a semantic metric,
 * then SQL the AI writes. The series programs (`series/`) compute every figure
 * from that history; no model computes or words a number, and their own checks
 * choose the second label line (or refuse: Not in this data, with the reason).
 *
 * A forecast never says Certified, whatever vouches for its history (D4): the
 * best it can say is "Forecast, backtested", and its track record.
 */
import { resolveAnalysisLine, type AnalysisLineId } from '@zlens/core';
import type { AnalyticalIntentV1, Grain, IntentPredicate } from '../../ask-pipeline/intent.js';
import type { AskStoryStepV1 } from '../../ask-pipeline/outcomes.js';
import { samePhysicalRelation } from '../../ask-pipeline/physical-binding.js';
import { readingLane } from '../../ask-pipeline/resolve-intent.js';
import type { SeriesQuestionV1 } from '../../ask-pipeline/series-question.js';
import { formatDecimal } from '../../analytical-execution-graph.js';
import { recordReadingCalls, runInvestigationQuery, type InvestigationRun } from './context.js';
import { entryLabel, filtersInWords, filtersKept, planInvestigationFrame, whereWords, type InvestigationFramePlan } from './frame.js';
import type { VocabularyEntry, VocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { bucketDayOf, investigationIntent, resultColumns, timeBucket, type InvestigationFrameCore } from './intents.js';
import { DEFAULT_INVESTIGATION_LIMITS } from './loop.js';
import { figureOf, observeFreshness } from './programs.js';
import { addDays, addGrains, dayOf, formatDay, parseDay, startOfGrain, windowLabel } from './windows.js';
import { checkUnusual, scanUnusualWindow, type UnusualWindowCheckedV1 } from './series/unusual.js';
import { forecastSeries } from './series/forecast.js';
import { grainWords, prepareSeries } from './series/prepare.js';
import { placeShift, shiftPositions, shiftSentence, sinceWhen } from './series/level-shift.js';
import { formatFigure, median, percentArticle } from './series/stats.js';
import type { ForecastAnsweredV1, LevelShiftCheckedV1, LevelShiftV1, SeriesCheckV1, SeriesRefusalReasonV1, UnusualCheckedV1 } from './series/types.js';
import type {
  InvestigationFrameSource, InvestigationLimits, InvestigationMetric, InvestigationProgramKind, InvestigationProgramRecordV1, InvestigationQueryV1,
  InvestigationReceiptV1, InvestigationRuntime,
} from './types.js';

export type SeriesProgramKind = 'forecast' | 'unusual' | 'since_when';

/** What the question asked of the series: the program, and what its words named. */
export type SeriesRequestV1 = Omit<SeriesQuestionV1, 'kind'> & { kind: SeriesProgramKind };

/**
 * How far back the history is read, by grain: room for two seasons, the backtest's origins and the "unusual"
 * baseline's eight seasons, and inside one query's row limit.
 */
export const SERIES_HISTORY_SPAN: Record<Grain, number> = { day: 400, week: 260, month: 180, quarter: 100, year: 50 };

/** A forecast for a quarter or a year that the quarters or years cannot support is answered month by month. */
const MONTHS_IN: Partial<Record<Grain, number>> = { quarter: 3, year: 12 };

export interface SeriesPointViewV1 { period: string; label: string; value: number }

/**
 * What a series answer proves, on the answer (`payload.analysis`, version 1), in the same shape as a breakdown's:
 * the second line, why it is withheld, who vouches for the history, and the checks. Never `certified`.
 */
export interface SeriesAnswerV1 {
  version: 1;
  program: SeriesProgramKind;
  line?: { id: AnalysisLineId; words: string; sentence: string };
  /** Not in this data: why the program would not answer, in plain words. */
  refused?: { reason: SeriesRefusalReasonV1 | 'no_history'; message: string };
  withheld?: string;
  /**
   * B20: the plain sentence when a governed metric is defined on another table than one the question names, and no
   * query here reads the named one. Words only: what is measured and read does not change.
   */
  tableNote?: string;
  /**
   * B34: what the answer says about the question's filters, in words ("Keeps the question's filter: channel is
   * Online."). On SQL the AI wrote, only a filter whose column the statement that read the history tests is said to be
   * kept; one that could not be checked is said as such.
   */
  filterNote?: string;
  /** Who vouches for the history the program read: governed definitions, or SQL the AI wrote. Never certified. */
  trust: 'governed' | 'ai_generated';
  checks: Array<{ id: string; passed: boolean; required: boolean; text: string }>;
  metric: { ref: string; label: string };
  /** The date field the series was measured on, as a vocabulary ref: an App tile made from the answer reads the same one. */
  timeRef?: string;
  grain: Grain;
  /** The restrictions every query kept, as stable JSON. */
  filters: string;
  history?: { from: string; to: string; points: number; through?: string };
  /** The recent history, for a chart or a table: complete periods only. */
  series?: SeriesPointViewV1[];
  forecast?: {
    level: number;
    horizon: number;
    method: { id: string; label: string };
    baseline: { id: string; label: string };
    baselineReason?: string;
    /** The figures as the answer states them, rounded to what the range supports. */
    points: Array<{ period: string; label: string; step: number; value: number; low: number; high: number; rounding: number }>;
    backtest: { origins: number; tested: number; held: number; errorPct?: number; baselineErrorPct?: number };
    /** The months shown because the quarters or years could not support a forecast. */
    byMonthInstead?: { asked: Grain };
  };
  unusual?: {
    period: string; label: string; actual: number; expected: number; low: number; high: number; rounding: number;
    level: number; direction: 'above' | 'below' | 'inside'; unusual: boolean; tested: number; held: number;
  };
  /** `per`: the size and noise are a week's or a month's figures, from a step the days around it did not place (B35). */
  shift?: { period: string; label: string; direction: 'up' | 'down'; size: number; noise: number; rounding: number; per?: 'week' | 'month' } | null;
  /**
   * B35: "since when" on a daily history longer than one read, whose days showed no shift. The whole history was read
   * by week (by month when its weeks are more than one read returns) and tested too: `tested`. `noiseStepsPer100` is
   * at most how often pure noise shows a step in what was run, the bound the line's sentence says (SINCE_WHEN_LINES):
   * each test is set at about once in 100, so two tests at most twice. `shifts`, latest first (up to 3), when the longer
   * periods show one; `notTested`, what could not be tested, in words.
   */
  longerHistory?: {
    tested: boolean;
    noiseStepsPer100: number;
    grain?: Grain;
    read?: { from: string; to: string; points: number };
    shifts?: Array<{ period: string; label: string; direction: 'up' | 'down'; size: number; noise: number; rounding: number; per?: 'week' | 'month' }>;
    notTested?: string;
  };
  /** "Anything unusual in this window": every period checked, corrected for how many (Benjamini-Hochberg). */
  scan?: {
    scanned: number;
    notChecked: number;
    level: number;
    falseFindingRate: number;
    standOut: Array<{ period: string; label: string; actual: number; expected: number; low: number; high: number; rounding: number; direction: 'above' | 'below' }>;
    shift?: { period: string; label: string; direction: 'up' | 'down'; size: number; noise: number; rounding: number };
  };
  /** The forecasts given here earlier, scored against what happened (the ledger; the host fills it). */
  trackRecord?: ForecastTrackRecordV1;
  /** The forecast recipe a person approved for this metric (the host fills it). */
  recipe?: ForecastRecipeStatusV1;
  /** The finding in plain words, built from the computed facts only (the engines' own text). */
  text: string;
}

export interface ForecastTrackRecordV1 {
  scored: number;
  held: number;
  periods: Array<{ period: string; label: string; actual: number; low: number; high: number; held: boolean }>;
  text: string;
}

export interface ForecastRecipeStatusV1 {
  state: 'approved' | 'changed';
  grain: Grain;
  horizon: number;
  method: string;
  methodLabel?: string;
  by?: string;
  byName?: string;
  at?: string;
  /** With `changed`: what differs from the approved recipe, in plain words. */
  changed?: string;
}

export type SeriesInvestigationOutcome =
  | {
    kind: 'series'; analysis: SeriesAnswerV1; receipt: InvestigationReceiptV1; queries: InvestigationQueryV1[]; frame: SeriesFrameV1; seriesQueryId?: string;
    /** The reading as it was measured, when that differs from what was read: a count of one column, named as rows. */
    measuredReading?: AnalyticalIntentV1;
  }
  | { kind: 'reading_ended'; outcome: import('../../ask-pipeline/outcomes.js').PipelineOutcome; receipt: InvestigationReceiptV1 }
  | { kind: 'clarify'; question: string; options: string[]; receipt: InvestigationReceiptV1 }
  | { kind: 'not_investigable'; reason: string; receipt: InvestigationReceiptV1 };

/** What a series answer was measured on: enough for the ledger and a later answer about the same series. */
export interface SeriesFrameV1 {
  metric: { ref: string; label: string };
  timeRef: string;
  grain: Grain;
  baseFilters: IntentPredicate[];
  filters: string;
  lane: 'governed' | 'ai';
  reading: string;
}

/** The restrictions a series was measured under, as stable JSON (the same form a signed finding keeps). */
export function seriesFilters(baseFilters: IntentPredicate[]): string {
  const filters = [...baseFilters].map((filter) => ({ ref: filter.ref, op: filter.op, values: filter.values })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return JSON.stringify(filters);
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The checks a program ran, in the answer's shape: a failed check is a required one. */
const checksOf = (checks: SeriesCheckV1[]) => checks
  .filter((check) => check.status !== 'not_run')
  .map((check) => ({ id: check.id, passed: check.status === 'passed', required: check.status === 'failed', text: capitalize(check.reason) }));

/** The second line the program's own checks chose. */
function lineOf(id: AnalysisLineId, sentence?: string): SeriesAnswerV1['line'] {
  const line = resolveAnalysisLine(id, sentence);
  return line ? { id: line.id, words: line.words, sentence: line.sentence } : undefined;
}

/**
 * The first complete period's end: the day after the last complete bucket. A bucket the data has not reached the end
 * of is still filling in and is left out (a partial month forecast as a full one looks like a drop).
 */
export function completeSeriesEnd(observedThrough: string | undefined, grain: Grain, now: Date): string {
  const through = observedThrough ? parseDay(observedThrough) : undefined;
  if (!through) return formatDay(startOfGrain(dayOf(now), grain));
  return formatDay(startOfGrain(through, grain));
}

interface MeasuredSeries {
  ok: true;
  points: SeriesPointViewV1[];
  /** The first period after the history read. */
  end: string;
  queryId?: string;
  tier?: string;
  aiSql: boolean;
  /** The statement the AI wrote that read the history, when it did: what the answer says about the filters is checked on it (B34). */
  sql?: string;
  /**
   * B35: the data may run on before the history read. It holds rows before the read's first period, or a value in the
   * read's first periods (START_SLACK), so the read was cut by its own length, not by where the data starts.
   */
  earlier: boolean;
}

/** How many periods past a read's first one its first value may come and the read still count as cut short (B35). */
const START_SLACK: Record<Grain, number> = { day: 6, week: 1, month: 0, quarter: 0, year: 0 };

/**
 * A reading that counts one column of a table ("How many flights will there be each day?" read as a count of
 * FLIGHT_NUMBER) asks how many rows each period has. The series counts the table's own date field instead, which every
 * row in a period has, so a row with an empty column is never left out, and it is named after the table's rows, not
 * after the column the reading happened to count.
 *
 * The date field is the reading's own when it is on the counted table, however it is spelled: a column, or a modeled
 * date whose relation carries the database and whose column the warehouse spells in capitals. When the reading's date
 * field is on another table, the date it groups the counted table by is used, so the rows are counted on their own
 * table's dates. Undefined when the reading measures anything else, or when no date field of the counted table is named.
 */
export function rowsCounted(
  plan: Pick<InvestigationFramePlan, 'metric' | 'timeRef'>,
  vocabulary: VocabularyIndex,
  reading?: Pick<AnalyticalIntentV1, 'groupBy'>,
): { metric: InvestigationMetric; timeRef: string } | undefined {
  const { metric } = plan;
  if (metric.aggregation !== 'count' || metric.ratio || !metric.ref.startsWith('column:')) return undefined;
  const counted = vocabulary.get(metric.ref);
  const table = counted?.model;
  if (!counted || !table) return undefined;
  const onTable = (ref: string | undefined) => {
    const column = ref ? columnBehind(vocabulary, ref) : undefined;
    return column && samePhysicalRelation(column.model, table) ? column : undefined;
  };
  const timeColumn = onTable(plan.timeRef) ?? onTable(reading?.groupBy.find((group) => group.role === 'time')?.ref);
  if (!timeColumn) return undefined;
  const relation = vocabulary.get(`relation:${table}`);
  const name = (relation?.label ?? relation?.name ?? table.split('.').pop() ?? table).replace(/_/g, ' ');
  return { metric: { ref: timeColumn.ref, label: `Number of rows in ${name}`, additivity: 'additive', aggregation: 'count' }, timeRef: timeColumn.ref };
}

/**
 * The column a date field reads: the field itself when it is a column, or the column a modeled field is bound to. A
 * bound entry may spell its relation with the database while the column ref is logical, and the warehouse may spell
 * the column in capitals where the model spells it in lower case.
 */
function columnBehind(vocabulary: VocabularyIndex, ref: string): VocabularyEntry | undefined {
  const entry = vocabulary.get(ref);
  if (!entry) return undefined;
  if (entry.kind === 'column') return entry;
  const relation = entry.physical?.relation;
  const column = entry.physical?.column;
  if (!relation || !column) return undefined;
  const leaf = column.replace(/"/g, '').toLowerCase();
  return vocabulary.get(`column:${relation}.${column}`)
    ?? vocabulary.entries.find((candidate) => candidate.kind === 'column'
      && (candidate.physical?.column ?? candidate.name).replace(/"/g, '').toLowerCase() === leaf
      && samePhysicalRelation(candidate.physical?.relation ?? candidate.model, relation));
}

/** The table an entry is read from: its own physical relation, or its model's. */
function relationOf(vocabulary: VocabularyIndex, entry: VocabularyEntry | undefined): string | undefined {
  if (!entry) return undefined;
  return entry.physical?.relation ?? (entry.model ? vocabulary.get(`relation:${entry.model}`)?.physical?.relation ?? entry.model : undefined);
}

/** A table's name as a reader says it: its label, else its last part, with underscores as spaces. */
function tableWords(vocabulary: VocabularyIndex, relation: string): string {
  const entry = vocabulary.entries.find((candidate) => candidate.kind === 'relation' && samePhysicalRelation(candidate.physical?.relation ?? candidate.model, relation));
  return (entry?.label ?? entry?.name ?? relation.replace(/"/g, '').split('.').pop() ?? relation).replace(/_/g, ' ');
}

/** Lower case, with underscores and every other mark as single spaces, so "FLIGHTS_LIVE" and "Flights live" read alike. */
const plainWords = (text: string) => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** Where each of `names` is said in `said` (plain words), as character spans. */
function spansOf(said: string, names: Array<string | undefined>): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const name of new Set(names.filter((value): value is string => Boolean(value)).map((value) => plainWords(value).trim()))) {
    if (!name) continue;
    for (let at = said.indexOf(` ${name} `); at >= 0; at = said.indexOf(` ${name} `, at + 1)) spans.push({ start: at + 1, end: at + 1 + name.length });
  }
  return spans;
}

/**
 * The tables a question names, by their names as words ("in Flights live", "the FLIGHTS_LIVE view"). A name found only
 * inside a longer table name the question says ("flights" in "flights live") does not count, nor one found only inside
 * the words in `besides` (a metric's own name: "orders" in "forecast orders" names the metric, not a table).
 */
export function tablesNamedByQuestion(question: string, vocabulary: VocabularyIndex, besides: Array<string | undefined> = []): VocabularyEntry[] {
  const said = plainWords(question);
  const spans: Array<{ entry: VocabularyEntry; start: number; end: number }> = [];
  for (const entry of vocabulary.entries) {
    if (entry.kind !== 'relation') continue;
    for (const span of spansOf(said, [entry.name, entry.label])) spans.push({ entry, ...span });
  }
  const other = spansOf(said, besides);
  const inside = (span: { start: number; end: number }, outer: { start: number; end: number }) => outer.start <= span.start && outer.end >= span.end;
  const named = spans
    .filter((span) => !spans.some((longer) => longer.entry !== span.entry && longer.end - longer.start > span.end - span.start && inside(span, longer)))
    .filter((span) => !other.some((words) => inside(span, words)));
  return [...new Set(named.map((span) => span.entry))];
}

/** Aggregates a plain one-column metric can be read with from another table, as the reading names them. */
const PLAIN_AGGREGATES: Record<string, NonNullable<InvestigationMetric['aggregation']>> = {
  sum: 'sum', count: 'count', count_distinct: 'count_distinct', min: 'min', max: 'max', avg: 'avg', average: 'avg', mean: 'avg', median: 'median',
};

/** The text inside one pair of brackets that encloses all of it (`(CANCELLED)`), else the text as it is. */
function withoutEnclosingBrackets(text: string): string {
  let inner = text.trim();
  while (inner.startsWith('(') && inner.endsWith(')')) {
    // The first bracket must close at the end: `(A) + (B)` is not enclosed.
    let depth = 0;
    let closes = -1;
    for (let index = 0; index < inner.length && closes < 0; index += 1) {
      if (inner[index] === '(') depth += 1;
      else if (inner[index] === ')' && --depth === 0) closes = index;
    }
    if (closes !== inner.length - 1) break;
    inner = inner.slice(1, -1).trim();
  }
  return inner;
}

/**
 * A column reference with nothing else (`cancelled`, `"AA"."FLIGHTS"."CANCELLED"`, `(AA.FLIGHTS.CANCELLED)`): its last
 * part, else undefined.
 */
function bareColumn(text: string | undefined): string | undefined {
  const match = /^\s*(?:"?[A-Za-z_][\w$]*"?\s*\.\s*)*"?([A-Za-z_][\w$]*)"?\s*$/.exec(withoutEnclosingBrackets(text ?? ''));
  return match?.[1];
}

/**
 * The one column and plain aggregate a governed metric reads, by its physical binding: `SUM(cancelled)`, or the column
 * with its aggregate. A Snowflake semantic view's metric over a fact that is one column reads that column: the import
 * writes the fact's expression in brackets (`SUM(flights.cancelled_flag)` with the fact `CANCELLED` is the sum of
 * `(CANCELLED)`), so the brackets are read through (B24). Undefined for anything else: a filter folded into the
 * expression, a constant (a count of 1), a formula (a fact that is a CASE, an expression or two columns), a derived,
 * ratio or engine-only metric.
 */
function plainColumnOf(entry: VocabularyEntry): { relation: string; column: string; aggregation: NonNullable<InvestigationMetric['aggregation']> } | undefined {
  if ((entry.kind !== 'metric' && entry.kind !== 'measure') || entry.inventory || entry.derived || entry.engineOnly) return undefined;
  if (entry.metricType && entry.metricType !== 'simple') return undefined;
  const physical = entry.physical;
  if (!physical?.relation) return undefined;
  const call = /^\s*([a-z_]+)\s*\(\s*(.*?)\s*\)\s*$/i.exec(physical.expr ?? '');
  const aggregate = (call?.[1] ?? physical.aggregate ?? entry.aggregation ?? '').toLowerCase();
  const aggregation = PLAIN_AGGREGATES[aggregate];
  const column = physical.column ? bareColumn(physical.column) : bareColumn(call ? call[2] : physical.expr);
  if (!aggregation || !column || (physical.aggregate && PLAIN_AGGREGATES[physical.aggregate.toLowerCase()] !== aggregation)) return undefined;
  return { relation: physical.relation, column, aggregation };
}

// B24: a column of the same name on the named table must hold the same kind of value, where its type is known.
const DATE_TYPE = /date|timestamp/i;
const NUMBER_TYPE = /^\s*(?:u?(?:tiny|small|big|huge)?int(?:eger)?\d*|byteint|(?:big)?(?:numeric|decimal)|number|double|float\d*|real|money)\b/i;
const NUMBER_AGGREGATES = new Set<string>(['sum', 'avg', 'min', 'max', 'median']);

/** Whether a column's known type suits its use: a date or timestamp for the date, a number for a sum, average, minimum,
 * maximum or median. A column with no known type passes; a count takes any type. */
function typeFits(entry: VocabularyEntry, use: 'date' | NonNullable<InvestigationMetric['aggregation']>): boolean {
  const type = entry.dataType?.trim();
  if (!type) return true;
  if (use === 'date') return DATE_TYPE.test(type);
  return !NUMBER_AGGREGATES.has(use) || NUMBER_TYPE.test(type);
}

/** A column of `relation` by its name, in any case. */
function columnOn(vocabulary: VocabularyIndex, relation: string, name: string): VocabularyEntry | undefined {
  const wanted = name.replace(/"/g, '').toLowerCase();
  return vocabulary.entries.find((entry) => entry.kind === 'column'
    && (entry.physical?.column ?? entry.name).replace(/"/g, '').toLowerCase() === wanted
    && samePhysicalRelation(entry.physical?.relation ?? entry.model ?? '', relation));
}

/**
 * B24 (the owner's rule): the table a series question names holds the measure. A governed metric
 * read for a forecast, "Is this unusual?" or "since when" question that names another table, by words other than the
 * metric's own, is read from that table when the metric is one plain aggregate of one column with no filter, and the
 * named table has a column of that name and the metric's date column: "cancelled flights in Flights live" asks about
 * the view. The series is that column on that table, named after the column, on the AI-written lane; the answer says
 * both facts. Undefined, so the metric is read as before (with B20's sentence), for a filtered, derived, ratio or
 * count-of-a-constant metric, a series with filters, a question that names no other table, or a named table without
 * the column or the date; when a known type does not fit (the date not a date or timestamp, the column not a number
 * for a sum, average, minimum, maximum or median); and when two named tables would do.
 */
export function namedTableMeasure(input: {
  question: string | undefined;
  plan: Pick<InvestigationFramePlan, 'metric' | 'timeRef' | 'baseFilters'>;
  vocabulary: VocabularyIndex;
}): { metric: InvestigationMetric; timeRef: string; table: string; note: (rows: boolean) => string } | undefined {
  const { question, plan, vocabulary } = input;
  if (!question || plan.baseFilters.length || plan.metric.ratio) return undefined;
  const entry = vocabulary.get(plan.metric.ref);
  const plain = entry ? plainColumnOf(entry) : undefined;
  const dateColumn = columnBehind(vocabulary, plan.timeRef);
  if (!entry || !plain || !dateColumn) return undefined;
  const dateName = dateColumn.physical?.column ?? dateColumn.name;
  const metricWords = [entry.name, entry.label, plan.metric.label, ...entry.aliases];
  const candidates = tablesNamedByQuestion(question, vocabulary, metricWords)
    .map((named) => named.physical?.relation ?? named.model ?? named.name)
    .filter((relation) => !samePhysicalRelation(relation, plain.relation))
    .map((relation) => ({ relation, column: columnOn(vocabulary, relation, plain.column), date: columnOn(vocabulary, relation, dateName) }))
    .filter((candidate): candidate is { relation: string; column: VocabularyEntry; date: VocabularyEntry } => Boolean(
      candidate.column && candidate.date && typeFits(candidate.date, 'date') && typeFits(candidate.column, plain.aggregation),
    ));
  if (candidates.length !== 1) return undefined;
  const [chosen] = candidates as [{ relation: string; column: VocabularyEntry; date: VocabularyEntry }];
  const label = entryLabel(vocabulary, chosen.column.ref);
  const additive = plain.aggregation === 'sum' || plain.aggregation === 'count';
  const table = tableWords(vocabulary, chosen.relation);
  return {
    metric: { ref: chosen.column.ref, label, additivity: additive ? 'additive' : 'non_additive', aggregation: plain.aggregation },
    timeRef: chosen.date.ref,
    table,
    note: (rows) => namedTableNote(rows, label, table, [{ label: plan.metric.label, table: tableWords(vocabulary, plain.relation) }]),
  };
}

/**
 * "This reads CANCELLED in FLIGHTS LIVE, the table the question names. The governed metric Cancelled flights is defined
 * on FLIGHTS." A count of one column is read as the table's rows, as when the reading names the column itself (B10).
 */
function namedTableNote(rows: boolean, label: string, table: string, governed: Array<{ label: string; table: string }>): string {
  const byTable = new Map<string, string[]>();
  for (const metric of governed) {
    const said = metric.label.charAt(0).toUpperCase() + metric.label.slice(1);
    const labels = byTable.get(metric.table) ?? [];
    if (!labels.includes(said)) labels.push(said);
    byTable.set(metric.table, labels);
  }
  const andList = (words: string[]) => (words.length === 1 ? words[0]! : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
  const defined = [...byTable].map(([on, labels]) => `The governed ${labels.length === 1 ? 'metric' : 'metrics'} ${andList(labels)} ${labels.length === 1 ? 'is' : 'are'} defined on ${on}.`);
  return [`This reads ${rows ? `the rows of ${table}` : `${label} in ${table}`}, the table the question names.`, ...defined].join(' ');
}

/**
 * B41: the reading settled on a column of the table the question names, where B24 would have read that same column in
 * place of a governed metric had the reading settled on the metric (as it does second in a chat). The answer then says
 * the same two facts: "This reads CANCELLED in FLIGHTS LIVE, the table the question names. The governed metric Cancelled
 * flights is defined on FLIGHTS." Only for a governed metric the question says by its own words (its name, label or an
 * alias), that B24 would read as this column, with the same aggregate, by the same date column. Words only: the series
 * read stays as the reading chose it. Undefined for a reading on a governed metric, a ratio, a series with filters, a
 * question that names no table or names the metric's own, and when no such metric is said.
 */
export function passedOverMetric(input: {
  question: string | undefined;
  plan: Pick<InvestigationFramePlan, 'metric' | 'timeRef' | 'baseFilters'>;
  vocabulary: VocabularyIndex;
}): { note: (rows: boolean) => string } | undefined {
  const { question, plan, vocabulary } = input;
  if (!question || plan.baseFilters.length || plan.metric.ratio) return undefined;
  const read = vocabulary.get(plan.metric.ref);
  if (read?.kind !== 'column') return undefined;
  const readColumn = (read.physical?.column ?? read.name).replace(/"/g, '').toLowerCase();
  const readDate = columnBehind(vocabulary, plan.timeRef)?.ref;
  if (!readDate) return undefined;
  const said = plainWords(question);
  const matches: Array<{ kind: VocabularyEntry['kind']; label: string; table: string }> = [];
  for (const entry of vocabulary.entries) {
    // Only a plain one-column metric of the same column name can be the one B24 would have read here.
    const plain = plainColumnOf(entry);
    if (!plain || plain.column.toLowerCase() !== readColumn || samePhysicalRelation(plain.relation, read.physical?.relation ?? read.model ?? '')) continue;
    if (!spansOf(said, [entry.name, entry.label, ...entry.aliases]).length) continue;
    const label = entryLabel(vocabulary, entry.ref);
    const swapped = namedTableMeasure({ question, plan: { metric: { ref: entry.ref, label, additivity: 'additive' }, timeRef: plan.timeRef, baseFilters: [] }, vocabulary });
    if (!swapped || swapped.metric.ref !== plan.metric.ref || columnBehind(vocabulary, swapped.timeRef)?.ref !== readDate) continue;
    if (plan.metric.aggregation && swapped.metric.aggregation !== plan.metric.aggregation) continue;
    matches.push({ kind: entry.kind, label, table: tableWords(vocabulary, plain.relation) });
  }
  // A metric and the measure it is built on say the same thing: the metric is named.
  const named = matches.some((match) => match.kind === 'metric') ? matches.filter((match) => match.kind === 'metric') : matches;
  if (!named.length) return undefined;
  const label = entryLabel(vocabulary, read.ref);
  const table = tableWords(vocabulary, read.physical?.relation ?? read.model ?? '');
  return { note: (rows) => namedTableNote(rows, label, table, named) };
}

/**
 * B20: "Flight count is defined on FLIGHTS, not on FLIGHTS LIVE, which the question names, so this reads FLIGHTS." Said
 * when a governed metric (or measure) is read for a question that names a table no query here reads. Words only: the
 * metric and the tables read stay as chosen. Undefined for a question that names no table, names the metric's own, or
 * names only tables the series reads (its date field and filters included), and for a column read from the tables.
 */
export function metricTableNote(input: { question: string | undefined; metric: Pick<InvestigationMetric, 'ref' | 'label'>; read: string[]; vocabulary: VocabularyIndex }): string | undefined {
  const { vocabulary } = input;
  const entry = vocabulary.get(input.metric.ref);
  if (!input.question || (entry?.kind !== 'metric' && entry?.kind !== 'measure')) return undefined;
  const defined = relationOf(vocabulary, entry);
  if (!defined) return undefined;
  const readTables = [defined, ...input.read.map((ref) => relationOf(vocabulary, vocabulary.get(ref)))].filter((relation): relation is string => Boolean(relation));
  // A table word said only inside the metric's own name ("orders" in "forecast orders") names the metric (B24).
  const notRead = tablesNamedByQuestion(input.question, vocabulary, [entry.name, entry.label, input.metric.label, ...entry.aliases])
    .map((named) => named.physical?.relation ?? named.model ?? named.name)
    .filter((relation) => !readTables.some((table) => samePhysicalRelation(table, relation)));
  if (!notRead.length) return undefined;
  const label = input.metric.label.charAt(0).toUpperCase() + input.metric.label.slice(1);
  const definedOn = tableWords(vocabulary, defined);
  const named = [...new Set(notRead.map((relation) => tableWords(vocabulary, relation)))];
  const names = named.length === 1 ? named[0]! : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
  return `${label} is defined on ${definedOn}, not on ${names}, which the question names, so this reads ${definedOn}.`;
}

/** The words for one period of `grain` starting on `period`. */
const periodWords = (period: string, grain: Grain) => windowLabel({ start: period, end: formatDay(addGrains(parseDay(period)!, grain, 1)) }, grain);

/**
 * The metric by `grain` over its history up to `end.known` (exclusive), one query through the pipeline. Without
 * `end.known` (the freshness check could not read how far the data runs) the query reads every period, and the latest
 * period in its result is left out as still filling in: the history ends where the data does, never at today's date
 * (B21). Only when every period is more than one query returns is the history read up to `end.today`, as before.
 * Every refusal says what the query found: "the data holds no …" only when it returned no row at all.
 *
 * A window is read bounded on both sides, on every lane (B28): its reading names where it starts as well as where it
 * ends ("Orders by day from 2024-05-26 to 2025-06-29."). An AI-written statement is drafted from these words, and the
 * values they state are checked on it; with "up to …" alone it read every day before the end too, and about three
 * years of days were more than one query returns, so the history was refused.
 */
async function measureSeries(run: InvestigationRun, core: InvestigationFrameCore, grain: Grain, end: { known?: string; today: string }, options: { window?: { start: string; end: string } } = {}): Promise<MeasuredSeries | { ok: false; message: string; queryId?: string; stopped?: boolean }> {
  const span = SERIES_HISTORY_SPAN[grain];
  const windowOf = (until: string) => ({ start: formatDay(addGrains(parseDay(until)!, grain, -span)), end: until });
  const lastBefore = (until: string) => periodWords(formatDay(addGrains(parseDay(until)!, grain, -1)), grain);
  const measure = (window: { start: string; end: string } | undefined) => {
    const read = window ? `from ${periodWords(window.start, grain)} to ${lastBefore(window.end)}` : 'over all periods';
    // The question's filters are said too, so an AI-written statement is asked for them (B34).
    const where = whereWords(filtersInWords(core.baseFilters, run.runtime.vocabulary()));
    // A period with no row stays out of the result (the pipeline would add it as 0): the series decides what it is (B20).
    return runInvestigationQuery(run, {
      purpose: 'headline', programId: 'series', allowAiSql: true, fillGaps: false,
      label: `${core.metric.label} by ${grain} ${read}`,
      intent: investigationIntent({ ...core, grain }, { reading: `${core.metric.label}${where} by ${grain} ${read}.`, ...(window ? { window } : {}), timeGrain: grain, groupBy: [timeBucket({ ...core, grain }, grain)], shape: 'trend' }),
    });
  };
  // B35: a window of its own, read as it is (the days around a step found over weeks).
  let asked = options.window ?? (end.known ? windowOf(end.known) : undefined);
  let result = await measure(asked);
  if (!asked && result.status === 'answered' && result.rows.truncated) {
    // Every period is more than one query returns, so where the data ends is not known: the span up to today.
    asked = windowOf(end.today);
    result = await measure(asked);
  }
  if (result.status === 'stopped') return { ok: false, message: 'The run stopped before the history was measured.', stopped: true };
  // Said only when the query returned no row at all: which periods were read, never "before" a date (B21).
  const holdsNone = (queryId: string) => ({ ok: false as const, message: asked ? `The data holds no ${core.metric.label} from ${periodWords(asked.start, grain)} to ${lastBefore(asked.end)}.` : `The data holds no ${core.metric.label}.`, queryId });
  if (result.status === 'no_rows') return holdsNone(result.id);
  if (result.status === 'unanswered' && result.filtersNotApplied) {
    const said = result.filtersNotApplied.length === 1 ? `filter (${result.filtersNotApplied[0]})` : `filters (${result.filtersNotApplied.join('; ')})`;
    return { ok: false, message: `The history of ${core.metric.label} was not read: the SQL the AI wrote did not apply the question's ${said}, so it was not run.`, queryId: result.id };
  }
  if (result.status === 'unanswered') return { ok: false, message: result.message, queryId: result.id };
  if (!result.rows.rows.length) return holdsNone(result.id);
  if (result.rows.truncated) return { ok: false, message: `The history of ${core.metric.label} has more ${grain}s than one query returns, so it was not read in full.`, queryId: result.id };
  const picked = core.metric.ref === core.timeRef ? countedOnTimeColumns(result.rows) : resultColumns(result.rows, { ...core, grain }, run.runtime.vocabulary(), { time: true });
  if (!picked.ok) return { ok: false, message: picked.reason, queryId: result.id };
  // Rows by bucket (a warehouse may return a timestamp inside the bucket): the metric over each bucket's rows.
  const buckets = new Map<string, Array<Record<string, unknown>>>();
  for (const row of result.rows.rows) {
    const day = bucketDayOf(row[picked.columns.time!]);
    const parsed = day ? parseDay(day) : undefined;
    if (!parsed) continue;
    const bucket = formatDay(startOfGrain(parsed, grain));
    buckets.set(bucket, [...(buckets.get(bucket) ?? []), row]);
  }
  const returned = [...buckets.keys()].sort();
  if (!returned.length) return { ok: false, message: `The ${grain}s the query returned for ${core.metric.label} could not be read as dates, so its history was not measured.`, queryId: result.id };
  // The history read: up to the known end, or up to the latest period returned, left out as still filling in.
  const history = asked ?? windowOf(returned[returned.length - 1]!);
  const inside = returned.filter((bucket) => bucket >= history.start && bucket < history.end);
  if (!inside.length) {
    // Rows came back, so the data does hold some: say where they are, not that there are none (B21).
    const found = returned.length === 1 ? periodWords(returned[0]!, grain) : `${periodWords(returned[0]!, grain)} to ${periodWords(returned[returned.length - 1]!, grain)}`;
    return { ok: false, message: `The ${core.metric.label} the query returned (${found}) is outside the history read here, ${periodWords(history.start, grain)} to ${lastBefore(history.end)}.`, queryId: result.id };
  }
  const points = inside
    .map((period) => {
      const value = figureOf(core.metric, buckets.get(period)!, picked.columns);
      return value === undefined ? undefined : { period, label: periodWords(period, grain), value: Number(formatDecimal(value)) };
    })
    .filter((point): point is SeriesPointViewV1 => Boolean(point) && Number.isFinite(point!.value));
  if (!points.length) return { ok: false, message: `None of the ${grain}s the query returned for ${core.metric.label} has a value.`, queryId: result.id };
  // A semantic engine can return every bucket of the window, zero-filled: the history starts at the first bucket that
  // holds a value (as the headline reads it), never at the window's start.
  const first = points.findIndex((point) => point.value !== 0);
  if (first < 0) return { ok: false, message: `${core.metric.label.charAt(0).toUpperCase()}${core.metric.label.slice(1)} is zero in every ${grain} from ${points[0]!.label} to ${points[points.length - 1]!.label}.`, queryId: result.id };
  if (first > 0) points.splice(0, first);
  const record = run.queries.find((query) => query.id === result.id);
  const earlier = returned[0]! < history.start || points[0]!.period <= formatDay(addGrains(parseDay(history.start)!, grain, START_SLACK[grain]));
  return { ok: true, points, end: history.end, queryId: result.id, ...(record?.tier ? { tier: record.tier } : {}), aiSql: result.aiSql, ...(result.aiSql ? { sql: record?.sql ?? '' } : {}), earlier };
}

/**
 * The rows counted on the date field itself: both columns name that field, so the period is the column whose cells
 * are dates and the count is the other one.
 */
function countedOnTimeColumns(result: { columns: string[]; rows: Array<Record<string, unknown>> }): { ok: true; columns: { time: string; value: string } } | { ok: false; reason: string } {
  const isDate = (column: string) => result.rows.length > 0 && result.rows.every((row) => bucketDayOf(row[column]) !== undefined);
  const time = result.columns.filter(isDate);
  const value = result.columns.filter((column) => !time.includes(column));
  return time.length === 1 && value.length === 1
    ? { ok: true, columns: { time: time[0]!, value: value[0]! } }
    : { ok: false, reason: 'the result does not show which column holds the period and which the count of rows' };
}

/** The period a question about one value names, when it names exactly one bucket of the series' grain. */
function statedTarget(plan: InvestigationFramePlan, grain: Grain): string | undefined {
  const stated = plan.stated?.current;
  if (!stated || plan.stated?.trailing) return undefined;
  const start = parseDay(stated.start);
  if (!start || formatDay(startOfGrain(start, grain)) !== stated.start) return undefined;
  return formatDay(addGrains(start, grain, 1)) === stated.end ? stated.start : undefined;
}

/**
 * The last period of the window an earlier answer covered ("revenue by month from December 2009 to November 2011"):
 * the value a follow-up's "Is this unusual?" is about. When that period is not complete yet, the latest complete one
 * is checked instead, and the answer says so.
 */
function lastStatedPeriod(plan: InvestigationFramePlan, grain: Grain): string | undefined {
  const end = plan.stated?.current ? parseDay(plan.stated.current.end) : undefined;
  return end ? formatDay(startOfGrain(addDays(end, -1), grain)) : undefined;
}

/**
 * The window a question about several periods names ("anything unusual in the last 26 weeks"), within the complete
 * periods the series holds; undefined for a question about one period or none.
 */
function statedWindow(plan: InvestigationFramePlan, grain: Grain, points: SeriesPointViewV1[]): { from: string; to: string } | undefined {
  const stated = plan.stated?.current;
  if (!stated || !points.length) return undefined;
  const start = parseDay(stated.start);
  const end = parseDay(stated.end);
  if (!start || !end) return undefined;
  const from = formatDay(startOfGrain(start, grain));
  const lastEnd = formatDay(addGrains(parseDay(points[points.length - 1]!.period)!, grain, 1));
  const to = stated.end < lastEnd ? stated.end : lastEnd;
  const inside = points.filter((point) => point.period >= from && point.period < to).length;
  return inside > 1 ? { from, to } : undefined;
}

export async function runSeriesInvestigation(input: {
  question: string;
  request: SeriesRequestV1;
  source: InvestigationFrameSource;
  runtime: InvestigationRuntime;
  limits?: Partial<InvestigationLimits>;
  now?: () => Date;
}): Promise<SeriesInvestigationOutcome> {
  const { runtime, request } = input;
  const limits: InvestigationLimits = { ...DEFAULT_INVESTIGATION_LIMITS, ...input.limits };
  const receipt: InvestigationReceiptV1 = { version: 1, programs: [], queries: [], budget: { statementsCap: limits.maxStatements, statementsUsed: 0, aiCalls: 0 }, contextSources: [] };
  const run: InvestigationRun = { question: input.question, runtime, limits, queries: [], receipt, caveats: [] };
  const now = (input.now ?? (() => new Date()))();
  const step = (phase: AskStoryStepV1['phase'], title: string, state: AskStoryStepV1['state'], extra: { detail?: string; ms?: number; programId?: string } = {}) => {
    try { runtime.onStep({ version: 1, phase, title, state, at: Date.now(), ...(extra.detail ? { detail: extra.detail.slice(0, 600) } : {}), ...(extra.ms !== undefined ? { ms: extra.ms } : {}), ...(extra.programId ? { programId: extra.programId } : {}) }); } catch { /* a progress view never fails a run */ }
  };
  const record = (kind: InvestigationProgramKind, id: string, title: string): InvestigationProgramRecordV1 => {
    const entry: InvestigationProgramRecordV1 = { id, kind, title, outcome: 'done', queryIds: [] };
    receipt.programs.push(entry);
    return entry;
  };

  // 1. The reading: the answer this one follows, or one reading of the question.
  let reading;
  let lane: 'governed' | 'ai';
  if (input.source.kind === 'run') {
    reading = input.source.intent;
    lane = readingLane(reading, runtime.vocabulary());
    step('frame', 'Started from the answer it follows', 'done', { detail: reading.reading, programId: 'frame' });
  } else {
    const outcome = await runtime.read(input.question);
    recordReadingCalls(run, outcome);
    if (outcome.kind !== 'reading') return { kind: 'reading_ended', outcome, receipt };
    reading = outcome.intent;
    lane = outcome.lane;
  }
  const planned = planInvestigationFrame({ reading, vocabulary: runtime.vocabulary(), lane, question: input.question });
  const frameRecord = record('frame', 'frame', 'Framed the series to read');
  if (planned.status === 'clarify') {
    frameRecord.outcome = 'skipped'; frameRecord.reason = planned.question;
    return { kind: 'clarify', question: planned.question.replace(/^Research needs a measure to investigate\./, 'This needs a measure to read over time.'), options: planned.options, receipt };
  }
  if (planned.status === 'not_investigable') {
    frameRecord.outcome = 'skipped'; frameRecord.reason = planned.reason;
    return { kind: 'not_investigable', reason: planned.reason, receipt };
  }
  const { plan } = planned;
  if (plan.periodAxis) {
    const reason = `A ${request.kind === 'forecast' ? 'forecast' : 'check against history'} reads ${plan.metric.label} over a date field, and no date field is known for it.`;
    frameRecord.outcome = 'skipped'; frameRecord.reason = reason;
    return { kind: 'not_investigable', reason, receipt };
  }
  const askedGrain = request.kind === 'forecast' && request.grain ? request.grain : plan.grain;
  // B24: a governed metric read for a question that names another table holding the measure reads that table.
  const named = namedTableMeasure({ question: input.question, plan, vocabulary: runtime.vocabulary() });
  // "How many flights": a reading that counts one column is a count of the rows in each period (see `rowsCounted`).
  const counted = rowsCounted(named ? { metric: named.metric, timeRef: named.timeRef } : plan, runtime.vocabulary(), named ? undefined : reading);
  const metric = counted?.metric ?? named?.metric ?? plan.metric;
  const timeRef = counted?.timeRef ?? named?.timeRef ?? plan.timeRef;
  const seriesLane: 'governed' | 'ai' = named ? 'ai' : plan.lane;
  const core: InvestigationFrameCore = { metric, timeRef, grain: askedGrain, baseFilters: plan.baseFilters };
  const frame: SeriesFrameV1 = {
    metric: { ref: metric.ref, label: metric.label }, timeRef, grain: askedGrain,
    baseFilters: plan.baseFilters, filters: seriesFilters(plan.baseFilters), lane: seriesLane, reading: plan.reading,
  };
  step('frame', `Reading ${metric.label} by ${askedGrain}`, 'done', { programId: 'frame', ...(plan.baseFilters.length ? { detail: `Keeping the question's ${plan.baseFilters.length === 1 ? 'filter' : 'filters'}.` } : {}) });

  // 2. How far the data runs: a period still filling in is not part of the history.
  const freshnessStarted = Date.now();
  const freshnessRecord = record('freshness', 'freshness', 'Checked how far the data runs');
  // On the same date field the series is measured on.
  const fresh = await observeFreshness(run, { ...plan, timeRef, ...(named ? { metric, lane: seriesLane } : {}) });
  freshnessRecord.queryIds = fresh.queryIds;
  freshnessRecord.ms = Date.now() - freshnessStarted;
  if (!fresh.observedThrough) freshnessRecord.outcome = 'failed';
  step('check', fresh.observedThrough ? `The data runs through ${formatDay(addDays(parseDay(fresh.observedThrough)!, -1))}` : 'Could not read how far the data runs, so the current period is left out', fresh.observedThrough ? 'done' : 'missed', { ms: freshnessRecord.ms, programId: 'freshness' });

  // B20: said when the question names a table the governed metric is not defined on (words only).
  // B24: the table the question names was read instead, and the answer says so.
  // B41: the reading chose the named table's column itself, so the governed metric it passed over is named the same way.
  const tableNote = (named ?? passedOverMetric({ question: input.question, plan, vocabulary: runtime.vocabulary() }))?.note(Boolean(counted)) ?? metricTableNote({ question: input.question, metric, read: [timeRef, ...plan.baseFilters.map((predicate) => predicate.ref)], vocabulary: runtime.vocabulary() });
  // B34: what the answer says about the question's filters, set from the statement that read the history. Governed
  // definitions applied every one. On SQL the AI wrote, "Keeps" is said only for a filter that statement tests; a
  // filter on a computed field could not be checked, and is said as asked for, not as kept.
  let filterNote: string | undefined;
  const filterNoteOf = (aiSql: string | undefined): string | undefined => {
    const said = filtersKept(plan.baseFilters, runtime.vocabulary(), aiSql);
    const which = (words: string[]) => (words.length === 1 ? `filter (${words[0]})` : `filters (${words.join('; ')})`);
    return [
      said.kept.length ? `Keeps the question's ${said.kept.length === 1 ? 'filter' : 'filters'}: ${said.kept.join('; ')}.` : '',
      said.unchecked.length ? `The question's ${which(said.unchecked)} ${said.unchecked.length === 1 ? 'was' : 'were'} asked for, but it could not be checked that the SQL the AI wrote applied ${said.unchecked.length === 1 ? 'it' : 'them'}.` : '',
      said.notApplied.length ? `The SQL the AI wrote does not apply the question's ${which(said.notApplied)}.` : '',
    ].filter(Boolean).join(' ') || undefined;
  };
  const base = (): Omit<SeriesAnswerV1, 'text' | 'checks' | 'trust'> => ({
    version: 1, program: request.kind, metric: frame.metric, timeRef: frame.timeRef, grain: frame.grain, filters: frame.filters, ...(tableNote ? { tableNote } : {}), ...(filterNote ? { filterNote } : {}),
  });
  const refusedAnswer = (reason: NonNullable<SeriesAnswerV1['refused']>['reason'], message: string, checks: SeriesAnswerV1['checks'], trust: SeriesAnswerV1['trust'], extra: Partial<SeriesAnswerV1> = {}): SeriesAnswerV1 => ({
    ...base(), ...extra, trust, checks, refused: { reason, message }, withheld: message, text: message,
  });

  // 3. The history, one series, and the program.
  const seriesRecord = record('headline', 'series', `Measured ${metric.label} by ${askedGrain} over its history`);
  const attempts: Array<{ grain: Grain; horizon?: number; byMonthInstead?: Grain }> = [{ grain: askedGrain, ...(request.horizon ? { horizon: request.horizon } : {}) }];
  if (request.kind === 'forecast' && MONTHS_IN[askedGrain] && metric.additivity === 'additive') {
    attempts.push({ grain: 'month', horizon: MONTHS_IN[askedGrain]! * (request.horizon ?? 1), byMonthInstead: askedGrain });
  }
  let outcome: SeriesAnswerV1 | undefined;
  let seriesQueryId: string | undefined;
  for (const attempt of attempts) {
    const started = Date.now();
    // Where the freshness check read how far the data runs; otherwise the series finds it itself, never today (B21).
    const end = { ...(fresh.observedThrough ? { known: completeSeriesEnd(fresh.observedThrough, attempt.grain, now) } : {}), today: completeSeriesEnd(undefined, attempt.grain, now) };
    const measured = await measureSeries(run, core, attempt.grain, end);
    seriesRecord.ms = (seriesRecord.ms ?? 0) + Date.now() - started;
    if (measured.queryId) { seriesRecord.queryIds.push(measured.queryId); seriesQueryId = measured.queryId; }
    filterNote = measured.ok ? filterNoteOf(measured.sql) : undefined;
    if (!measured.ok) {
      seriesRecord.outcome = 'failed'; seriesRecord.reason = measured.message;
      step('analyze', `Could not measure ${metric.label} by ${attempt.grain}`, 'failed', { ms: Date.now() - started, detail: measured.message, programId: 'series' });
      outcome = refusedAnswer('no_history', measured.message, [], lane === 'governed' && !named ? 'governed' : 'ai_generated');
      break;
    }
    // A table the question named, read in place of a governed metric, is never From Metrics (B24).
    const trust: SeriesAnswerV1['trust'] = !named && (measured.tier === 'certified' || measured.tier === 'semantic') ? 'governed' : 'ai_generated';
    const gaps = metric.additivity === 'additive' ? 'zero' as const : 'refuse' as const;
    // The engines get the periods as the query returned them, so their checks say how many had no row (B20). The
    // history shown is the series they read: a short run of periods with no row counted as zero, as before.
    // For a metric that adds up, the series runs to the end of the history read: a complete period with no row just
    // before it is a gap like any other, as it was when the pipeline added it as a zero row (B20).
    const seriesInput = { points: measured.points.map((point) => ({ period: point.period, value: point.value })), grain: attempt.grain, gaps, ...(gaps === 'zero' ? { end: measured.end } : {}), label: metric.label };
    // Every program reads the series after its last long run with no row (the long-gap rule), so that stretch is the
    // history shown, for a metric that does not add up too.
    const prepared = prepareSeries(seriesInput);
    const read = prepared.ok && (gaps === 'zero' || prepared.series.startsAfterGap) ? prepared.series.points : measured.points;
    step('analyze', `Measured ${read.length} ${attempt.grain}s of ${metric.label}`, 'done', { ms: Date.now() - started, programId: 'series', detail: `${read[0]!.label} to ${read[read.length - 1]!.label}` });
    const recent = read.slice(-36);
    const history = { from: read[0]!.label, to: read[read.length - 1]!.label, points: read.length, ...(fresh.observedThrough ? { through: fresh.observedThrough } : {}) };
    const programStarted = Date.now();
    if (request.kind === 'forecast') {
      const result = forecastSeries({ ...seriesInput, horizon: attempt.horizon ?? 1, ...(request.level ? { level: request.level } : {}) });
      const programRecord = record('verdict', 'forecast', 'Forecast from the history, tested on its own past');
      programRecord.ms = Date.now() - programStarted;
      if (result.status === 'refused') {
        programRecord.outcome = 'skipped'; programRecord.reason = result.message;
        // Quarters or years too few: the months may hold enough history (an additive metric only).
        if (result.reason === 'short_history' && attempt !== attempts[attempts.length - 1]) {
          step('analyze', `Too few ${attempt.grain}s to forecast; reading months instead`, 'missed', { detail: result.message, programId: 'forecast' });
          continue;
        }
        step('analyze', 'The forecast was not given', 'done', { detail: result.message, programId: 'forecast' });
        outcome = refusedAnswer(result.reason, result.message, checksOf(result.checks), trust, { grain: attempt.grain, history, series: recent });
        break;
      }
      step('analyze', `Forecast ${result.points.length === 1 ? result.points[0]!.label : `${result.points.length} ${attempt.grain}s ahead`} (${result.method.label})`, 'done', { programId: 'forecast', ms: programRecord.ms });
      outcome = forecastAnswer(result, { ...base(), grain: attempt.grain }, trust, history, recent, attempt.byMonthInstead);
      break;
    }
    if (request.kind === 'unusual') {
      // A question about a window of periods scans every one, corrected for how many it checks (contract, 3 Dec). The
      // window must be the question's own: a follow-up on an earlier answer ("Is this unusual?") asks about that
      // answer's latest value, and the span the answer covered is not a window the follow-up asked about.
      const fromAnswer = input.source.kind === 'run';
      const window = fromAnswer ? undefined : statedWindow(plan, attempt.grain, measured.points);
      if (window) {
        const scan = scanUnusualWindow({ ...seriesInput, from: window.from, to: window.to, ...(request.level ? { level: request.level } : {}) });
        const programRecord = record('verdict', 'unusual', `Checked every ${attempt.grain} in the window against the range its history expects`);
        programRecord.ms = Date.now() - programStarted;
        if (scan.status === 'refused') {
          programRecord.outcome = 'skipped'; programRecord.reason = scan.message;
          outcome = refusedAnswer(scan.reason, scan.message, checksOf(scan.checks), trust, { history, series: recent });
          break;
        }
        step('analyze', `Checked ${scan.scanned} ${attempt.grain}s; ${scan.standOut.length} stand out after the correction`, 'done', { programId: 'unusual', ms: programRecord.ms });
        outcome = windowAnswer(scan, { ...base(), grain: attempt.grain }, trust, history, recent);
        break;
      }
      const target = statedTarget(plan, attempt.grain) ?? (fromAnswer ? lastStatedPeriod(plan, attempt.grain) : undefined);
      const inSeries = target && measured.points.some((point) => point.period === target) ? target : undefined;
      const result = checkUnusual({ ...seriesInput, ...(inSeries ? { target: inSeries } : {}), ...(request.level ? { level: request.level } : {}) });
      const programRecord = record('verdict', 'unusual', 'Checked the value against the range its history expects');
      programRecord.ms = Date.now() - programStarted;
      if (result.status === 'refused') {
        programRecord.outcome = 'skipped'; programRecord.reason = result.message;
        outcome = refusedAnswer(result.reason, result.message, checksOf(result.checks), trust, { history, series: recent });
        break;
      }
      step('analyze', `${capitalize(result.target.label)} is ${result.direction === 'inside' ? 'inside' : result.direction} the range its history expects`, 'done', { programId: 'unusual', ms: programRecord.ms });
      outcome = unusualAnswer(result, { ...base(), grain: attempt.grain }, trust, history, recent, target && !inSeries ? target : undefined);
      break;
    }
    // B39: a break on the last position the search may use and the next one stepping the same way are one step, so a
    // late drop is named once and the earlier sentence names the real earlier step (joinAtLimit), at every grain.
    const result = sinceWhen(seriesInput, { joinAtLimit: true });
    const programRecord = record('verdict', 'since_when', 'Looked for the latest shift in the level');
    programRecord.ms = Date.now() - programStarted;
    if (result.status === 'refused') {
      programRecord.outcome = 'skipped'; programRecord.reason = result.message;
      outcome = refusedAnswer(result.reason, result.message, checksOf(result.checks), trust, { history, series: recent });
      break;
    }
    step('analyze', result.shift ? `The level shifted around ${result.shift.label}` : 'No level shift stands out', 'done', { programId: 'since_when', ms: programRecord.ms });
    outcome = sinceWhenAnswer(result, { ...base(), grain: attempt.grain }, trust, history, recent);
    // B35: the days showed no shift, and the data runs on before them: the whole history is tested too, by week.
    const daysFoundNone = !result.shift && result.checks.some((check) => check.id === 'level_shift' && check.status === 'passed');
    if (attempt.grain === 'day' && daysFoundNone && measured.earlier && prepared.ok && !prepared.series.startsAfterGap) {
      outcome = await sinceWhenOverWholeHistory({
        run, core, label: metric.label, observedThrough: fresh.observedThrough, now, main: outcome, record, step,
        days: { points: prepared.series.points, end: measured.end, gaps },
      });
    }
    break;
  }
  if (!outcome) outcome = refusedAnswer('no_history', `The history of ${metric.label} could not be read.`, [], lane === 'governed' && !named ? 'governed' : 'ai_generated');
  record('report', 'report', 'Wrote the answer');
  step('report', 'Wrote the answer', 'done', { programId: 'report', detail: outcome.text.slice(0, 300) });
  // The receipt's reading names what was measured: the counted column is read as the rows of its table, and a named
  // table's column in place of the governed metric (B24), by that table's date, so nothing is kept under the metric.
  const isMetric = (ref: string) => (runtime.vocabulary().get(ref)?.ref ?? ref) === plan.metric.ref;
  const isDate = (ref: string) => (runtime.vocabulary().get(ref)?.ref ?? ref) === plan.timeRef;
  const namedMeasure = (measure: AnalyticalIntentV1['measures'][number]): AnalyticalIntentV1['measures'][number] => ({
    ref: named!.metric.ref,
    ...(named!.metric.aggregation ? { aggregation: named!.metric.aggregation } : {}),
    ...(counted ? { alias: metric.label } : {}),
    ...(measure.scope ? { scope: measure.scope } : {}),
  });
  // Its words too: the reader's sentence names the governed metric, so a named table's reading is worded from the column.
  const namedWords = named ? `${counted ? metric.label : `${metric.label} in ${named.table}`} by ${outcome.grain}.` : undefined;
  const namedReading = namedWords ? namedWords.charAt(0).toUpperCase() + namedWords.slice(1) : undefined;
  const measuredReading = named
    ? {
      ...reading,
      reading: namedReading!,
      measures: reading.measures.map((measure) => (isMetric(measure.ref) ? namedMeasure(measure) : measure)),
      groupBy: reading.groupBy.map((group) => (group.role === 'time' || isDate(group.ref) ? { ...group, ref: named.timeRef } : group)),
      ...(reading.time ? { time: { ...reading.time, ref: named.timeRef } } : {}),
    }
    : counted
      ? { ...reading, measures: reading.measures.map((measure) => (isMetric(measure.ref) ? { ...measure, alias: metric.label } : measure)) }
      : undefined;
  return {
    kind: 'series', analysis: outcome, receipt, queries: run.queries, frame: { ...frame, grain: outcome.grain, ...(namedReading ? { reading: namedReading } : {}) },
    ...(seriesQueryId ? { seriesQueryId } : {}), ...(measuredReading ? { measuredReading } : {}),
  };
}

function forecastAnswer(result: ForecastAnsweredV1, base: Omit<SeriesAnswerV1, 'text' | 'checks' | 'trust'>, trust: SeriesAnswerV1['trust'], history: SeriesAnswerV1['history'], series: SeriesPointViewV1[], byMonthInstead?: Grain): SeriesAnswerV1 {
  // The engine's checks chose the line and its fixed sentence (one for every reason since 3 Dec 2026).
  const line = lineOf(result.labelLine, result.lineSentence);
  const errorOf = (score: { errorPct?: number }) => (score.errorPct === undefined ? undefined : Number(score.errorPct.toFixed(1)));
  const methodError = errorOf(result.backtest.methodScore);
  const baselineError = errorOf(result.backtest.baselineScore);
  const intro = byMonthInstead ? `There are too few ${byMonthInstead}s of history to forecast a ${byMonthInstead}, so this forecasts its months. ` : '';
  return {
    ...base,
    trust,
    ...(line ? { line } : {}),
    checks: checksOf(result.checks),
    ...(history ? { history } : {}),
    series,
    forecast: {
      level: result.level, horizon: result.horizon,
      method: { id: result.method.id, label: result.method.label },
      baseline: { id: result.baseline.id, label: result.baseline.label },
      ...(result.baselineReason ? { baselineReason: result.baselineReason } : {}),
      points: result.points.map((point) => ({ period: point.period, label: point.label, step: point.step, value: point.rounded.value, low: point.rounded.low, high: point.rounded.high, rounding: point.rounded.step })),
      backtest: {
        origins: result.backtest.origins, tested: result.backtest.tested, held: result.backtest.held,
        ...(methodError !== undefined ? { errorPct: methodError } : {}),
        ...(baselineError !== undefined ? { baselineErrorPct: baselineError } : {}),
      },
      ...(byMonthInstead ? { byMonthInstead: { asked: byMonthInstead } } : {}),
    },
    text: `${intro}${result.text}`,
  };
}

function unusualAnswer(result: UnusualCheckedV1, base: Omit<SeriesAnswerV1, 'text' | 'checks' | 'trust'>, trust: SeriesAnswerV1['trust'], history: SeriesAnswerV1['history'], series: SeriesPointViewV1[], missingTarget?: string): SeriesAnswerV1 {
  const sentence = result.history.tested
    ? `The expected range is ${formatFigure(result.rounded.low, result.rounded.step)} to ${formatFigure(result.rounded.high, result.rounded.step)} (${percentArticle(Number((result.range.level * 100).toFixed(1)))} ${Number((result.range.level * 100).toFixed(1))}% range); a range built this way held for ${result.history.held} of ${result.history.tested} earlier periods checked.`
    : `The expected range is ${formatFigure(result.rounded.low, result.rounded.step)} to ${formatFigure(result.rounded.high, result.rounded.step)} (${percentArticle(Number((result.range.level * 100).toFixed(1)))} ${Number((result.range.level * 100).toFixed(1))}% range).`;
  const line = lineOf('unusual_vs_history', sentence);
  const fact = result.facts[0]?.values ?? {};
  const intro = missingTarget ? `The data has no complete value for the period asked about, so this checks the latest complete one. ` : '';
  return {
    ...base,
    trust,
    ...(line ? { line } : {}),
    checks: checksOf(result.checks),
    ...(history ? { history } : {}),
    series,
    unusual: {
      period: result.target.period, label: result.target.label,
      actual: typeof fact.actual === 'number' ? fact.actual : result.target.value,
      expected: result.rounded.value, low: result.rounded.low, high: result.rounded.high, rounding: result.rounded.step,
      level: result.range.level, direction: result.direction, unusual: result.unusual,
      tested: result.history.tested, held: result.history.held,
    },
    text: `${intro}${result.text}`,
  };
}

function windowAnswer(scan: UnusualWindowCheckedV1, base: Omit<SeriesAnswerV1, 'text' | 'checks' | 'trust'>, trust: SeriesAnswerV1['trust'], history: SeriesAnswerV1['history'], series: SeriesPointViewV1[]): SeriesAnswerV1 {
  const levelPct = Number((scan.level * 100).toFixed(1));
  const sentence = `Each of the ${scan.scanned} periods was checked against ${percentArticle(levelPct)} ${levelPct}% range from its own history, correcting for the ${scan.scanned} checks.`;
  const line = lineOf('unusual_vs_history', sentence);
  return {
    ...base,
    trust,
    ...(line ? { line } : {}),
    checks: checksOf(scan.checks),
    ...(history ? { history } : {}),
    series,
    scan: {
      scanned: scan.scanned, notChecked: scan.notChecked, level: scan.level, falseFindingRate: scan.falseFindingRate,
      standOut: scan.standOut.map((point) => ({ period: point.period, label: point.label, actual: point.actual, expected: point.expected, low: point.low, high: point.high, rounding: point.step, direction: point.direction })),
      ...(scan.shift ? { shift: { period: scan.shift.period, label: scan.shift.label, direction: scan.shift.size > 0 ? 'up' as const : 'down' as const, size: scan.shift.rounded.size, noise: scan.shift.rounded.noise, rounding: scan.shift.rounded.step } } : {}),
    },
    text: scan.text,
  };
}

const TIMES_IN_100: Record<number, string> = { 1: 'once', 2: 'twice' };

/**
 * THE LINE'S SENTENCES FOR "SINCE WHEN", all in one place (B35). One test: the periods read, as before. Two tests: a
 * daily history longer than one read whose days show no shift is tested over its whole history by week (or by month)
 * too. Each test is set at about once in 100, so two looks at one series show a step in pure noise at most twice in
 * 100: a bound, and the sentence says it as one. `noiseStepsPer100` is the figure each sentence says, and the answer's
 * `longerHistory.noiseStepsPer100` carries the same one.
 */
export const SINCE_WHEN_LINES = {
  oneTest: {
    noiseStepsPer100: 1,
    found: () => `A step this size stands out from the period-to-period noise; the test is set so that pure noise shows a step about ${TIMES_IN_100[SINCE_WHEN_LINES.oneTest.noiseStepsPer100]} in 100 series.`,
    none: () => `No step in the level stands out from the period-to-period noise; the test is set so that pure noise shows a step about ${TIMES_IN_100[SINCE_WHEN_LINES.oneTest.noiseStepsPer100]} in 100 series.`,
  },
  twoTests: {
    noiseStepsPer100: 2,
    found: (longer: 'weeks' | 'months') => `Two tests were run, on the days read and then on the ${longer} of the whole history: a step this size stands out from the period-to-period noise. ${SINCE_WHEN_LINES.twoTests.bound()}`,
    none: (longer: 'weeks' | 'months') => `No step in the level stands out from the period-to-period noise in two tests, on the days read and then on the ${longer} of the whole history. ${SINCE_WHEN_LINES.twoTests.bound()}`,
    bound: () => `Each test is set so that pure noise shows a step about ${TIMES_IN_100[SINCE_WHEN_LINES.oneTest.noiseStepsPer100]} in 100 series, so the two together show one at most ${TIMES_IN_100[SINCE_WHEN_LINES.twoTests.noiseStepsPer100]} in 100.`,
  },
};

function sinceWhenAnswer(result: LevelShiftCheckedV1, base: Omit<SeriesAnswerV1, 'text' | 'checks' | 'trust'>, trust: SeriesAnswerV1['trust'], history: SeriesAnswerV1['history'], series: SeriesPointViewV1[]): SeriesAnswerV1 {
  const shift = result.shift;
  const sentence = shift ? SINCE_WHEN_LINES.oneTest.found() : SINCE_WHEN_LINES.oneTest.none();
  const line = lineOf('unusual_vs_history', sentence);
  return {
    ...base,
    trust,
    ...(line ? { line } : {}),
    checks: checksOf(result.checks),
    ...(history ? { history } : {}),
    series,
    shift: shift
      ? { period: shift.period, label: shift.label, direction: shift.size > 0 ? 'up' : 'down', size: shift.rounded.size, noise: shift.rounded.noise, rounding: shift.rounded.step }
      : null,
    text: result.text,
  };
}

/** The longer periods a daily history is tested over when it is longer than one read (B35): weeks, then months. */
const LONGER_THAN_DAY: Array<'week' | 'month'> = ['week', 'month'];
/** How many of the longer periods either side of a step the days read around it cover (B35): 9 weeks, or 3 months. */
const AROUND: Record<'week' | 'month', number> = { week: 4, month: 1 };

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const withoutStop = (text: string) => text.replace(/\.$/, '');
const shiftOf = (shift: LevelShiftV1, per?: 'week' | 'month') => ({ period: shift.period, label: shift.label, direction: shift.size > 0 ? 'up' as const : 'down' as const, size: shift.rounded.size, noise: shift.rounded.noise, rounding: shift.rounded.step, ...(per ? { per } : {}) });

/**
 * "SINCE WHEN" OVER A HISTORY LONGER THAN ONE READ OF DAYS (B35). The days read are a daily history's last 400 (B28),
 * and the test never places a step in their first or last tenth, so a step a month into them, or before them, was
 * never looked for ("no level shift stands out" while the data held a clear step up 34 days in). When the days show
 * no shift and the data runs on before them, the whole history is read by week in one read (by month when its weeks
 * are more than one read returns) and the same test runs on it, unchanged. Two looks at one series show a step in pure
 * noise about twice as often as one, and the line's sentence says so (SINCE_WHEN_LINES).
 *
 * When the weeks show a step, the days around it place the day it starts, and the days after it are searched with the
 * rule as it is, as the test searches after any step it finds. Up to 3 steps are listed, latest first: a later one is
 * never left out to show an earlier one. When neither shows one, the answer says what could still not be tested.
 * When the longer periods cannot be read or tested, the answer is the days' own, with what was not tested.
 */
async function sinceWhenOverWholeHistory(input: {
  run: InvestigationRun;
  core: InvestigationFrameCore;
  label: string;
  observedThrough?: string;
  now: Date;
  /** The answer the days gave: no shift. */
  main: SeriesAnswerV1;
  /** The days the test read (complete, after any long gap), where the read ends, and how a missing day counts. */
  days: { points: SeriesPointViewV1[]; end: string; gaps: 'zero' | 'refuse' };
  record: (kind: InvestigationProgramKind, id: string, title: string) => InvestigationProgramRecordV1;
  step: (phase: AskStoryStepV1['phase'], title: string, state: AskStoryStepV1['state'], extra?: { detail?: string; ms?: number; programId?: string }) => void;
}): Promise<SeriesAnswerV1> {
  const { run, core, label, main, days } = input;
  const firstDay = days.points[0]!;
  const lastDay = days.points[days.points.length - 1]!;
  const started = Date.now();
  const programRecord = input.record('verdict', 'since_when_history', 'Looked for a shift over the whole history');
  const notTested = (reason: string): SeriesAnswerV1 => {
    programRecord.outcome = 'skipped'; programRecord.reason = reason; programRecord.ms = Date.now() - started;
    const sentence = `The history before ${firstDay.label} was not tested for a shift: ${reason}.`;
    input.step('analyze', `The history before ${firstDay.label} was not tested`, 'missed', { detail: reason, programId: 'since_when_history', ms: programRecord.ms });
    return { ...main, text: `${main.text} ${sentence}`, longerHistory: { tested: false, noiseStepsPer100: SINCE_WHEN_LINES.oneTest.noiseStepsPer100, notTested: sentence } };
  };

  // 1. The whole history in one read: by week, or by month when its weeks are more than one read returns.
  let longer: { grain: 'week' | 'month'; measured: MeasuredSeries } | undefined;
  for (const grain of LONGER_THAN_DAY) {
    const end = { ...(input.observedThrough ? { known: completeSeriesEnd(input.observedThrough, grain, input.now) } : {}), today: completeSeriesEnd(undefined, grain, input.now) };
    const measured = await measureSeries(run, core, grain, end);
    if (measured.queryId) programRecord.queryIds.push(measured.queryId);
    if (!measured.ok) return notTested(lowerFirst(withoutStop(measured.message)));
    if (!measured.earlier) { longer = { grain, measured }; break; }
  }
  if (!longer) return notTested('it holds more weeks, and more months, than one read returns');
  const { grain, measured } = longer;
  const many = grainWords(grain, 2);
  const input2 = { points: measured.points.map((point) => ({ period: point.period, value: point.value })), grain, gaps: days.gaps, ...(days.gaps === 'zero' ? { end: measured.end } : {}), label };
  const prepared = prepareSeries(input2);
  // A break on the last week a search can use and the next one stepping the same way are one step (joinAtLimit).
  const tested = sinceWhen(input2, { joinAtLimit: true });
  if (tested.status === 'refused' || !prepared.ok) return notTested(`by ${grain}, ${lowerFirst(withoutStop(tested.status === 'refused' ? tested.message : 'its history could not be read'))}`);
  const testCheck = tested.checks.find((check) => check.id === 'level_shift');
  // A level that wanders from one week to the next has no single step to place: the weeks are not a test then.
  if (testCheck?.status !== 'passed') return notTested(`by ${grain}, ${testCheck?.reason ?? 'no test could be run'}`);

  const weeks = prepared.series.points;
  const read = { from: weeks[0]!.period, to: weeks[weeks.length - 1]!.period, points: weeks.length };
  const byMonth = grain === 'month' ? ', by month because its weeks are more than one read returns' : '';
  const trusted = main.trust === 'governed' && (measured.tier === 'certified' || measured.tier === 'semantic');
  const checks = [...main.checks, ...checksOf(tested.checks).map((check) => ({ ...check, id: `${check.id}_by_${grain}`, text: `By ${grain}: ${lowerFirst(check.text)}` }))];
  programRecord.ms = Date.now() - started;

  // 2a. Neither shows a step: say what was read, and what could still not be tested.
  if (!tested.shifts.length) {
    const longerAt = shiftPositions(weeks.length);
    const daysAt = shiftPositions(days.points.length);
    const untested = [`before ${weeks[longerAt.first]!.label}`];
    // Between the last step the longer periods can place and the first the days can, nothing was tested.
    const longerEnd = formatDay(addGrains(parseDay(weeks[longerAt.last]!.period)!, grain, 1));
    const daysFrom = days.points[daysAt.first]!.period;
    if (longerEnd < daysFrom) untested.push(`from ${longerEnd} to ${formatDay(addDays(parseDay(daysFrom)!, -1))}`);
    untested.push(`after ${days.points[daysAt.last]!.label}`);
    const notTestedWords = `A shift starting ${untested.length === 3 ? `${untested[0]}, ${untested[1]} or ${untested[2]}` : untested.join(' or ')} could not be tested.`;
    input.step('analyze', `No level shift stands out over the ${weeks.length} ${many} either`, 'done', { programId: 'since_when_history', ms: programRecord.ms });
    const line = lineOf('unusual_vs_history', SINCE_WHEN_LINES.twoTests.none(many as 'weeks' | 'months'));
    return {
      ...main, trust: trusted ? 'governed' : 'ai_generated', checks, ...(line ? { line } : {}),
      text: `No level shift stands out in ${label} over the ${days.points.length} days from ${firstDay.label} to ${lastDay.label}, or over the ${weeks.length} ${many} of its whole history, from ${weeks[0]!.label} to ${weeks[weeks.length - 1]!.label}${byMonth}. ${notTestedWords}`,
      longerHistory: { tested: true, noiseStepsPer100: SINCE_WHEN_LINES.twoTests.noiseStepsPer100, grain, read, shifts: [], notTested: notTestedWords },
    };
  }

  // 2b. The longer periods show a step. The days around the latest one place the day it starts.
  const found = tested.shifts[tested.shifts.length - 1]!;
  const at = parseDay(found.period)!;
  const around = { start: formatDay(addGrains(at, grain, -AROUND[grain])), end: formatDay(addGrains(at, grain, AROUND[grain] + 1)) };
  if (around.end > days.end) around.end = days.end;
  let aroundDays: SeriesPointViewV1[] | undefined;
  let aroundGoverned = true;
  if (around.start >= firstDay.period) {
    // Inside the days already read: no other read.
    aroundDays = days.points.filter((point) => point.period >= around.start && point.period < around.end);
  } else {
    const aroundRead = await measureSeries(run, core, 'day', { today: around.end }, { window: around });
    if (aroundRead.queryId) programRecord.queryIds.push(aroundRead.queryId);
    if (aroundRead.ok) {
      aroundGoverned = aroundRead.tier === 'certified' || aroundRead.tier === 'semantic';
      const aroundPrepared = prepareSeries({ points: aroundRead.points.map((point) => ({ period: point.period, value: point.value })), grain: 'day', gaps: days.gaps, ...(days.gaps === 'zero' ? { end: aroundRead.end } : {}), label });
      aroundDays = aroundPrepared.ok ? aroundPrepared.series.points : aroundRead.points;
    }
  }
  const aroundWords = aroundDays?.length ? `the days around it, from ${aroundDays[0]!.label} to ${aroundDays[aroundDays.length - 1]!.label},` : 'the days around it';
  const placed = aroundDays ? placeShift(aroundDays, 7, { from: formatDay(addGrains(at, grain, -1)), to: formatDay(addGrains(at, grain, 2)) }) : undefined;

  // 2c. The days after it are searched with the rule as it is, as the test searches after any step it finds.
  const afterFrom = placed?.period ?? formatDay(addGrains(at, grain, 2));
  let later: LevelShiftV1[] = [];
  const searchedAfter = afterFrom > firstDay.period;
  if (searchedAfter) {
    const after = sinceWhen({ points: days.points.filter((point) => point.period >= afterFrom).map((point) => ({ period: point.period, value: point.value })), grain: 'day', gaps: days.gaps, ...(days.gaps === 'zero' ? { end: days.end } : {}), label }, { joinAtLimit: true });
    if (after.status === 'checked') later = after.shifts;
  }

  // Up to 3, latest first: a later step is never left out to show an earlier one.
  const listed = [...tested.shifts.slice(0, -1), placed ?? found, ...later].slice(-3).reverse();
  const governed = trusted && aroundGoverned;
  const latest = listed[0]!;
  // A step no day places, or an earlier one the weeks found, is a week's (or a month's) figure: said with its unit.
  const perOf = (shift: LevelShiftV1) => (shift === placed || later.includes(shift) ? undefined : grain);
  // A total (orders, revenue, distinct customers) reads several times larger by week than by day; an average does
  // not. A governed metric does not always carry how it aggregates, so the two reads say it: "per week" for a total.
  const weeklyTotals = Math.abs(median(weeks.map((point) => point.value))) > 2 * Math.abs(median(days.points.map((point) => point.value)));
  const direction = (shift: LevelShiftV1) => (shift.size > 0 ? 'up' : 'down');
  const earlier = listed.slice(1).map((shift) => `${direction(shift)} around ${shift.label}`);
  const readWords = `No shift stood out in the ${days.points.length} days read, from ${firstDay.label} to ${lastDay.label}, so its whole history was read by ${grain} too: ${weeks.length} ${many}, from ${weeks[0]!.label} to ${weeks[weeks.length - 1]!.label}${byMonth}. `
    + `The ${many} show a shift ${direction(found)} around ${found.label}${placed ? `, and ${aroundWords} place it on ${placed.label}` : aroundDays ? `, and ${aroundWords} do not place it on one day` : ', and the days around it could not be read to place it on one day'}`
    + `${searchedAfter ? `; the days after it, to ${lastDay.label}, were searched for later shifts` : ''}.`;
  input.step('analyze', `The level shifted around ${latest.label}`, 'done', { programId: 'since_when_history', ms: Date.now() - started });
  const line = lineOf('unusual_vs_history', SINCE_WHEN_LINES.twoTests.found(many as 'weeks' | 'months'));
  return {
    ...main, trust: governed ? 'governed' : 'ai_generated', checks, ...(line ? { line } : {}),
    shift: shiftOf(latest, perOf(latest)),
    text: `${shiftSentence(label, latest, perOf(latest) ? { grain, total: weeklyTotals } : undefined)}${earlier.length ? ` Earlier, it shifted ${earlier.join(' and ')}.` : ''} ${readWords}`,
    longerHistory: { tested: true, noiseStepsPer100: SINCE_WHEN_LINES.twoTests.noiseStepsPer100, grain, read, shifts: listed.map((shift) => shiftOf(shift, perOf(shift))) },
  };
}

/** Words that state a forecast as certain. A forecast's answer never uses them. */
export const FORECAST_CERTAINTY_WORDS = /\b(?:will be|will reach|will hit|definitely|certainly|guaranteed?|for sure|without (?:a )?doubt|surely|precisely|exactly)\b/i;

/**
 * The answer in plain words: the program's own sentences (built from the computed facts only), then the line's fixed
 * sentence, then the track record and the recipe. A refusal is its reason. No model writes or edits any of it.
 */
export function seriesAnswerText(analysis: SeriesAnswerV1, extra: { recipeLine?: string } = {}): string {
  if (analysis.refused) return [analysis.refused.message, analysis.tableNote].filter(Boolean).join('\n\n');
  const parts = [analysis.text, ...(analysis.filterNote ? [analysis.filterNote] : []), ...(analysis.tableNote ? [analysis.tableNote] : [])];
  // "Unusual" states its expected range and how often such a range held in its own sentences: that is its line.
  if (analysis.line && analysis.program !== 'unusual') parts.push(analysis.line.sentence);
  else if (!analysis.line && analysis.withheld) parts.push(analysis.withheld);
  if (analysis.trackRecord) parts.push(analysis.trackRecord.text);
  if (extra.recipeLine) parts.push(extra.recipeLine);
  return parts.join('\n\n');
}
