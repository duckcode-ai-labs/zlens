/**
 * THE VALUES A QUESTION STATES OUTRIGHT, AND WHETHER A CERTIFIED ANSWER USED THEM.
 *
 * A certified saved query with inputs (`${from_year}`, `LIMIT ${top_n}`) is
 * filled from the words of the question: "Top 5 customers by number of orders
 * in 1996" runs it with 1996 and 5. When the question states a year, a date or
 * a row count ("top 5", "first 10") that the query did not run with, the rows
 * answer another question, and the Certified label would vouch for them. Live
 * (10 Dec 2026): "… in 1996" was answered Certified with the 1997 rows.
 *
 * Three things here:
 *  - `questionValuesKey`: the stated values a preparation depends on, so a
 *    prepared statement is reused only for a question that states the same.
 *  - `unappliedStatedValues`: the stated values a certified answer did not
 *    apply, in plain words. Any reason means the answer is not certified.
 *  - `inputsSentence`: the values a certified answer ran with, said with it.
 */

export interface StatedValues {
  /** Calendar years, in the order they are stated (a year inside a stated date is the date's, not listed here). */
  years: number[];
  /** ISO dates (YYYY-MM-DD). */
  dates: string[];
  /**
   * The row count: "top/bottom/first/last N" (not "last 3 months", which is a period), or else a bare count
   * before the things ranked: "which 10 customers …", "show 20 customers by …", "the 3 nations with the most …".
   */
  limit?: number;
  /**
   * A bare count that may be a row count or a period ("which 3 months had the most revenue"): never filled
   * into an input, and a certified run that returns another number of rows is not certified.
   */
  possibleLimit?: number;
}

const PERIOD_UNIT = /^\s*(?:days?|weeks?|months?|quarters?|years?|seasons?|periods?|hours?|minutes?)\b/i;
const LIMIT_PHRASE = /\b(top|bottom|first|last)\s+(\d+)\b/gi;
/** "which 10 customers", "what 3 products", "show (me) 20 customers", "list 5", "give me the 3 largest", "name 3". */
const COUNT_PHRASE = /\b(?:which|what|show(?:\s+me)?|list|give\s+me|name)\s+(?:the\s+)?(\d+)(?=\s+[a-z])/gi;
/** "the 3 nations with the most …", "the 5 largest customers": a count before a superlative in the same clause. */
const RANKED_COUNT = /\bthe\s+(\d+)(?=\s+[a-z][^.?!;]*\b(?:most|least|highest|lowest|largest|biggest|smallest|fewest|best|worst|greatest|top|bottom)\b)/gi;
/** After a bare count, these make it a share, a rate or an amount, never a number of rows. */
const NOT_A_COUNT_AFTER = /^\s*(?:percent|percentage|pct|per|times|hundred|thousand|million|billion)\b/i;

/**
 * The bare count a question states before the things it ranks. A four-digit year ("which 1996 orders") stays
 * a year; a share or an amount ("which 10 percent") is no count; a count of periods ("which 3 months") may be
 * either, so it is only a possible row count.
 */
function bareCount(text: string): Pick<StatedValues, 'limit' | 'possibleLimit'> {
  const found = [...text.matchAll(COUNT_PHRASE), ...text.matchAll(RANKED_COUNT)].sort((left, right) => left.index! - right.index!);
  for (const match of found) {
    const digits = match[1]!;
    const count = Number(digits);
    if (count === 0 || /^(?:19|20)\d{2}$/.test(digits)) continue;
    const after = text.slice(match.index! + match[0].length);
    if (NOT_A_COUNT_AFTER.test(after)) continue;
    return PERIOD_UNIT.test(after) ? { possibleLimit: count } : { limit: count };
  }
  return {};
}

/** The number of rows a question asks for outright ("top 10", "which 10 customers"), for filling a row-count input. */
export function statedRowCount(text: string): number | undefined {
  return statedValues(text).limit;
}
const DATE_TOKEN = /\b((?:19|20)\d{2}-\d{2}-\d{2})\b/g;
const YEAR_TOKEN = /\b((?:19|20)\d{2})\b/g;
/** A four-digit number after these words is an amount or an identifier, not a year ("more than 2000 orders", "#1997"). */
const NOT_A_YEAR_BEFORE = /(?:[$#€£]\s*|\b(?:than|over|under|above|below|least|most|exceeding|id|no\.?|number)\s+)$/i;
const NOT_A_YEAR_AFTER = /^(?:[.,]\d|\s*%)/;

/** What the question states outright: years, ISO dates and a row count. Labels, ids and amounts are not read. */
export function statedValues(text: string): StatedValues {
  const dates = [...text.matchAll(DATE_TOKEN)].map((match) => match[1]!);
  let limit: number | undefined;
  for (const match of text.matchAll(LIMIT_PHRASE)) {
    const word = match[1]!.toLowerCase();
    // "the last 3 months" is a period; "top 3 months by revenue" is still three rows.
    if ((word === 'first' || word === 'last') && PERIOD_UNIT.test(text.slice(match.index! + match[0].length))) continue;
    limit = Number(match[2]);
    break;
  }
  // Dates and row-count phrases are blanked (same length) so their digits are not read again as years.
  const blank = (value: string) => ' '.repeat(value.length);
  const rest = text.replace(DATE_TOKEN, blank).replace(LIMIT_PHRASE, blank);
  const years: number[] = [];
  for (const match of rest.matchAll(YEAR_TOKEN)) {
    const before = rest.slice(0, match.index!);
    const after = rest.slice(match.index! + match[0].length);
    if (NOT_A_YEAR_BEFORE.test(before) || NOT_A_YEAR_AFTER.test(after)) continue;
    years.push(Number(match[1]));
  }
  const counted = limit === undefined ? bareCount(text) : {};
  return { years, dates, ...(limit !== undefined ? { limit } : {}), ...counted };
}

/**
 * The tokens a block's inputs can be filled from, as the question has them:
 * every "top/bottom/first/last N", every bare count ("which 10", "the 3")
 * and every four-digit year or ISO date, in order. A wider net than
 * `statedValues` on purpose: two texts with the same key fill a block's
 * inputs the same way, whatever the filling reads.
 */
export function questionValuesKey(text: string | undefined): string {
  if (!text) return '';
  return (text.match(/\b(?:top|bottom|first|last)\s+\d+\b|\b(?:which|what|show(?:\s+me)?|list|give\s+me|name|the)\s+(?:the\s+)?\d+(?![\d-])|\b(?:19|20)\d{2}(?:-\d{2}-\d{2})?\b/gi) ?? [])
    .map((token) => token.toLowerCase().replace(/\s+/g, ' '))
    .join(',');
}

export interface CertifiedRunValues {
  /** The block's declared inputs as this run bound them (`source` is `question` when filled from the question's words). */
  inputs: Array<{ name: string; value: unknown; source?: string }>;
  /** Every other value bound into the statement: filters applied over the block's output. */
  applied?: unknown[];
  /** The block's own SQL as saved (template placeholders intact): a literal there is what it is fixed to. */
  sql?: string;
  /** Read from the block's SQL: its literal LIMIT, the input its LIMIT is bound to, the periods its WHERE fixes, its literal filters. */
  contract?: {
    limit?: number;
    limitParameter?: string;
    periods?: Array<{ start: string; end: string }>;
    staticScope?: Array<{ op: string; values: string[] }>;
  };
  /** The reading's own period, applied by the block (fixed to it) or over its output. */
  window?: { start: string; end: string };
  /** The reading's own row count, bound to the block's row-count input. */
  limit?: number;
  /** The text the inputs were filled from (the reading), when it is not the question itself. */
  filledFrom?: string;
}

const yearOf = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1900 && value <= 2099 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (/^(?:19|20)\d{2}$/.test(text)) return Number(text);
  const dated = /^((?:19|20)\d{2})-\d{2}-\d{2}/.exec(text);
  return dated ? Number(dated[1]) : undefined;
};
const wholeYear = (value: unknown): number | undefined => (typeof value === 'number' || (typeof value === 'string' && /^\s*\d{4}\s*$/.test(value)) ? yearOf(value) : undefined);
const dayOf = (value: unknown): string | undefined => (typeof value === 'string' && /^(?:19|20)\d{2}-\d{2}-\d{2}/.test(value.trim()) ? value.trim().slice(0, 10) : undefined);
const dayBefore = (day: string): string => {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
};
/** The first and last calendar year a half-open period [start, end) covers. */
const periodYears = (period: { start: string; end: string }): [number, number] | undefined => {
  const start = dayOf(period.start);
  const end = dayOf(period.end);
  return start && end ? [Number(start.slice(0, 4)), Number(dayBefore(end).slice(0, 4))] : undefined;
};
const tokensOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** An input that holds a period bound by its name: a year, season, fiscal year, or the start/end of a range. */
const periodNamed = (name: string): boolean => tokensOf(name).some((token) => /^(?:years?|yr|season|fy|fiscal|from|to|start|end|since|until)$|(?:year|yr|season)$|^(?:year|yr|season)/.test(token));
const literalIn = (sql: string | undefined, value: string): boolean => Boolean(sql && new RegExp(`(?<![\\w$])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`).test(sql.replace(/\$\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}/g, ' ')));
const show = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

/** The names of the inputs that set the block's row count: `LIMIT ${name}` in its SQL, the contract's, or `top_n`. */
export function limitInputs(sql: string | undefined, contract?: { limitParameter?: string }): Set<string> {
  const names = new Set<string>(['top_n']);
  if (contract?.limitParameter) names.add(contract.limitParameter);
  for (const match of (sql ?? '').matchAll(/\blimit\s+\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/gi)) names.add(match[1]!);
  return names;
}

/**
 * The values the question states that this certified run did not apply, each
 * as a plain reason; empty when every one was applied. Three rules:
 *
 *  1. Every year, date and row count the question states is applied: bound to
 *     an input, applied over the block's output, or what the block is already
 *     fixed to (the period its WHERE fixes, a literal in its SQL, its literal
 *     LIMIT).
 *  2. When the question states years, an input that holds a year (by its name
 *     a year, season, or the start or end of a range) holds one of them: a
 *     range left half at its default ran another period.
 *  3. An input filled from the question's words holds a value the words state
 *     as a year, date or row count: a row-count input never takes a year, and
 *     an amount ("more than 2000 orders") is never read as a year.
 */
export function unappliedStatedValues(question: string, run: CertifiedRunValues): string[] {
  const stated = statedValues(question);
  const reasons: string[] = [];
  const limitNames = limitInputs(run.sql, run.contract);
  const inputs = run.inputs.filter((input) => input.value !== undefined && input.value !== null);
  const bound = [...inputs.map((input) => input.value), ...(run.applied ?? [])];
  const boundYears = new Set(bound.flatMap((value) => (Array.isArray(value) ? value : [value])).map(yearOf).filter((year): year is number => year !== undefined));
  const boundDays = new Set(bound.flatMap((value) => (Array.isArray(value) ? value : [value])).map(dayOf).filter((day): day is string => day !== undefined));
  const periods = [...(run.contract?.periods ?? []), ...(run.window ? [run.window] : [])];
  const fixedYears = new Set((run.contract?.staticScope ?? []).filter((scope) => scope.op === 'eq' || scope.op === 'in').flatMap((scope) => scope.values.map(wholeYear)).filter((year): year is number => year !== undefined));
  const inputsText = inputs.length ? `${inputs.map((input) => `${input.name} = ${show(input.value)}`).join(', ')}` : '';
  const ranWith = inputsText ? `the saved query ran with ${inputsText}` : 'the saved query has no input for it';

  // 1. Every stated value is applied.
  if (stated.years.length) {
    const asked = [...new Set(stated.years)].sort((left, right) => left - right);
    const first = asked[0]!;
    const last = asked.at(-1)!;
    const byPeriod = periods.some((period) => { const years = periodYears(period); return years !== undefined && years[0] === first && years[1] === last; });
    const missing = byPeriod ? [] : asked.filter((year) => !boundYears.has(year) && !fixedYears.has(year) && !(periods.length === 0 && literalIn(run.sql, String(year))));
    if (missing.length) reasons.push(`the question asks for ${missing.join(' and ')}, but ${ranWith}`);
  }
  for (const day of new Set(stated.dates)) {
    const byPeriod = periods.some((period) => dayOf(period.start) === day || dayOf(period.end) === day || (dayOf(period.end) !== undefined && dayBefore(dayOf(period.end)!) === day));
    if (!byPeriod && !boundDays.has(day) && !literalIn(run.sql, day)) reasons.push(`the question asks for ${day}, but ${ranWith}`);
  }
  if (stated.limit !== undefined) {
    const limitInput = inputs.find((input) => limitNames.has(input.name));
    const applied = (limitInput !== undefined && Number(limitInput.value) === stated.limit)
      || run.contract?.limit === stated.limit
      || new RegExp(`\\blimit\\s+${stated.limit}\\b`, 'i').test(run.sql ?? '');
    if (!applied) {
      reasons.push(limitInput
        ? `the question asks for ${stated.limit} rows, but the saved query ran with ${limitInput.name} = ${show(limitInput.value)}`
        : run.contract?.limit !== undefined
          ? `the question asks for ${stated.limit} rows, but the saved query returns ${run.contract.limit}`
          : `the question asks for ${stated.limit} rows, but the saved query has no input for its row count`);
    }
  }
  // A count that may be the number of rows ("which 3 months had the most …"): the rows the query returns are that many, or it is not the answer.
  if (stated.limit === undefined && stated.possibleLimit !== undefined) {
    const limitInput = inputs.find((input) => limitNames.has(input.name));
    const literal = /\blimit\s+(\d+)\b/i.exec(run.sql ?? '')?.[1];
    const rows = limitInput !== undefined ? Number(limitInput.value) : run.contract?.limit ?? (literal !== undefined ? Number(literal) : undefined);
    if (rows !== undefined && rows !== stated.possibleLimit) reasons.push(`the question may ask for ${stated.possibleLimit} rows, but the saved query returns ${rows}`);
  }

  // 2. No range left half at its default.
  if (stated.years.length && reasons.length === 0) {
    const asked = new Set(stated.years);
    const other = inputs.filter((input) => !limitNames.has(input.name) && periodNamed(input.name) && wholeYear(input.value) !== undefined && !asked.has(wholeYear(input.value)!));
    if (other.length) reasons.push(`the question asks for ${[...asked].sort().join(' and ')}, but ${ranWith}`);
  }

  // 3. A value filled from the question's words is one the words state.
  const words = run.filledFrom && run.filledFrom !== question ? [statedValues(question), statedValues(run.filledFrom)] : [stated];
  const wordYears = new Set(words.flatMap((item) => item.years));
  const wordDays = new Set(words.flatMap((item) => item.dates));
  const wordLimits = new Set([...words.map((item) => item.limit), run.limit].filter((value): value is number => value !== undefined));
  for (const input of inputs.filter((item) => item.source === 'question')) {
    if (limitNames.has(input.name)) {
      if (!wordLimits.has(Number(input.value))) reasons.push(`${input.name} was filled with ${show(input.value)} from the question, which does not ask for that many rows`);
      continue;
    }
    const day = dayOf(input.value);
    if (day !== undefined) {
      // A bound of the reading's own period (checked against the stated years above): "in 1996" on
      // `d >= ${start} AND d < ${end}` ends at 1997-01-01, the first day it excludes.
      const windowDay = run.window !== undefined && (day === dayOf(run.window.start) || day === dayOf(run.window.end));
      if (!wordDays.has(day) && !wordYears.has(Number(day.slice(0, 4))) && !windowDay) reasons.push(`${input.name} was filled with ${day} from the question, which does not state that date`);
      continue;
    }
    const year = wholeYear(input.value);
    if (year !== undefined && !wordYears.has(year)) reasons.push(`${input.name} was filled with ${year} from the question, where ${year} is not a year`);
  }
  return [...new Set(reasons)];
}

const SOURCE_WORDS: Record<string, string> = {
  question: 'from the question', default: 'its default', explicit: 'as given', prior_result: 'from the previous answer', surface: 'set on the page',
};

/**
 * "The saved query ran with from_year = 1996, to_year = 1996 and top_n = 5
 * (from the question)": said with a certified answer. A value a host's policy
 * set (a person's own row rule) is left to the run's proof, not read out.
 */
export function inputsSentence(inputs: Array<{ name: string; value: unknown; source?: string }> | undefined): string | undefined {
  const shown = (inputs ?? []).filter((input) => input.source !== 'policy' && input.value !== undefined && input.value !== null && input.value !== '');
  if (shown.length === 0) return undefined;
  const words = (source: string | undefined) => (source ? SOURCE_WORDS[source] ?? source : undefined);
  const sources = new Set(shown.map((input) => words(input.source)));
  const one = sources.size === 1 ? [...sources][0] : undefined;
  const items = shown.map((input) => `${input.name} = ${Array.isArray(input.value) ? input.value.map(show).join(', ') : show(input.value)}${one === undefined && words(input.source) ? ` (${words(input.source)})` : ''}`);
  const list = items.length === 1 ? items[0]! : `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`;
  return `the saved query ran with ${list}${one ? ` (${one})` : ''}`;
}
