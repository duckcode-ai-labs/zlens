/**
 * A SAVED QUERY'S PAGE, FOR REVIEW (the trust flow approved 2026-11-27): one line on how it is worked out, above the
 * SQL (which is folded away), and its checks as a list. Both are read from what the page already has: the query,
 * its last run, its parameters and owner, its declared tests and, once certified, its receipt.
 */

const MAX_FILTER = 140;
const MAX_TABLES = 3;

function withoutComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** `ZLENS_DEV.TRANSFORMED."DIM_TEAMS"` → `DIM_TEAMS`. */
function lastPart(name: string): string {
  const parts = name.split('.');
  return parts[parts.length - 1]!.replace(/^["`[]|["`\]]$/g, '');
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The query with everything inside brackets blanked out (same length), so a clause is found only at its top level. */
function topLevel(sql: string): string {
  // By UTF-16 position, so a clause found here is sliced from the query at the same place.
  let depth = 0;
  let out = '';
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (char === '(') depth += 1;
    out += depth > 0 ? ' ' : char;
    if (char === ')') depth = Math.max(0, depth - 1);
  }
  return out;
}

/** The text of a clause, up to the next clause that ends it, both at the top level of the query. */
function clauseText(sql: string, top: string, start: RegExp, ends: RegExp): string | null {
  const opening = start.exec(top);
  if (!opening) return null;
  const from = opening.index + opening[0].length;
  const closing = ends.exec(top.slice(from));
  return sql.slice(from, closing ? from + closing.index : undefined).trim() || null;
}

/**
 * The query with string contents and everything inside brackets blanked out (same length), so a word such as AND
 * is found only where it joins two conditions.
 */
function maskedTopLevel(text: string): string {
  let depth = 0;
  let quoted = false;
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      out += char === "'" ? "'" : 'x';
      if (char === "'") {
        if (text[index + 1] === "'") {
          out += 'x';
          index += 1;
        } else {
          quoted = false;
        }
      }
      continue;
    }
    if (char === "'") {
      quoted = true;
      out += char;
      continue;
    }
    if (char === '(') depth += 1;
    out += depth > 0 ? ' ' : char;
    if (char === ')') depth = Math.max(0, depth - 1);
  }
  return out;
}

/** Split at a top-level AND or OR. The AND of `BETWEEN a AND b` stays with its BETWEEN. */
function splitTopLevel(text: string, word: 'and' | 'or'): string[] {
  const masked = maskedTopLevel(text);
  const parts: string[] = [];
  let start = 0;
  let pendingBetween = false;
  for (const match of masked.matchAll(/\s(and|or|between)\s/gi)) {
    const found = match[1]!.toLowerCase();
    if (found === 'between') {
      pendingBetween = true;
      continue;
    }
    if (found === 'and' && pendingBetween) {
      pendingBetween = false;
      continue;
    }
    if (found !== word) continue;
    parts.push(text.slice(start, match.index).trim());
    start = match.index! + match[0].length;
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/** True when the whole condition sits inside one pair of brackets. */
function isWrapped(text: string): boolean {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '(') depth += 1;
    if (text[index] === ')') depth -= 1;
    if (depth === 0 && index < text.length - 1) return false;
  }
  return true;
}

const IDENTIFIER = /^(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))*$/;

/** A column as people read it: `CAST(g.GAME_ID AS VARCHAR)`, `UPPER(g.GAME_ID)` and `g.GAME_ID` → `GAME_ID`. */
function columnWords(expression: string): string | null {
  let text = expression.trim().replace(/::\s*[\w ]+(?:\([\d, ]*\))?$/, '').trim();
  const cast = /^(?:try_)?cast\s*\(\s*(.+?)\s+as\s+[\w ]+(?:\([\d, ]*\))?\s*\)$/i.exec(text);
  if (cast) text = cast[1]!.trim();
  const wrapped = /^(?:upper|lower|trim)\s*\(\s*(.+?)\s*\)$/i.exec(text);
  if (wrapped) text = wrapped[1]!.trim();
  const datePart = /^(year|quarter|month|day)\s*\(\s*(.+?)\s*\)$/i.exec(text)
    ?? /^extract\s*\(\s*(year|quarter|month|day)\s+from\s+(.+?)\s*\)$/i.exec(text)
    ?? /^date_part\s*\(\s*'?(year|quarter|month|day)'?\s*,\s*(.+?)\s*\)$/i.exec(text);
  if (datePart) {
    const column = columnWords(datePart[2]!);
    return column ? `the ${datePart[1]!.toLowerCase()} of ${column}` : null;
  }
  return IDENTIFIER.test(text) ? lastPart(text) : null;
}

/** A value as people read it: `'Golden State'` → `“Golden State”`, `DATE '1996-01-01'` → `1996-01-01`. */
function valueWords(expression: string): { words: string; date: boolean; column?: boolean } | null {
  const text = expression.trim();
  const dated = /^(?:date\s+)?'(\d{4}-\d{2}-\d{2}(?:[ T][\d:.]+)?)'$/i.exec(text);
  if (dated) return { words: dated[1]!, date: true };
  if (/^'(?:[^']|'')*'$/.test(text)) return { words: `“${text.slice(1, -1).replace(/''/g, "'")}”`, date: false };
  const input = /^\$\{\s*([A-Za-z_][\w]*)\s*\}$/.exec(text);
  if (input) return { words: `the ${input[1]!.replace(/_/g, ' ')} you choose`, date: false };
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return { words: text, date: false };
  if (/^(?:true|false)$/i.test(text)) return { words: text.toLowerCase(), date: false };
  if (/^current_date(?:\s*\(\s*\))?$/i.test(text)) return { words: 'today', date: true };
  const column = columnWords(text);
  return column ? { words: column, date: false, column: true } : null;
}

const COMPARISON: Record<string, { plain: string; date: string }> = {
  '=': { plain: 'is', date: 'is' },
  '<>': { plain: 'is not', date: 'is not' },
  '!=': { plain: 'is not', date: 'is not' },
  '>=': { plain: 'is at least', date: 'is on or after' },
  '<=': { plain: 'is at most', date: 'is on or before' },
  '>': { plain: 'is more than', date: 'is after' },
  '<': { plain: 'is less than', date: 'is before' },
};

/** One condition in plain words, or null when it can't be said safely. */
function conditionWords(condition: string): string | null {
  let text = condition.trim();
  while (isWrapped(text)) text = text.slice(1, -1).trim();
  const either = splitTopLevel(text, 'or');
  if (either.length > 1) {
    const options = either.map(conditionWords);
    return options.every(Boolean) ? `(${options.join(' or ')})` : null;
  }
  let match = /^(.+?)\s+is\s+(not\s+)?null$/i.exec(text);
  if (match) {
    const column = columnWords(match[1]!);
    return column ? `${column} is ${match[2] ? 'not empty' : 'empty'}` : null;
  }
  match = /^(.+?)\s+(not\s+)?between\s+(.+?)\s+and\s+(.+)$/i.exec(text);
  if (match) {
    const column = columnWords(match[1]!);
    const low = valueWords(match[3]!);
    const high = valueWords(match[4]!);
    return column && low && high ? `${column} is ${match[2] ? 'not ' : ''}between ${low.words} and ${high.words}` : null;
  }
  match = /^(.+?)\s+(not\s+)?i?like\s+'((?:[^']|'')*)'$/i.exec(text);
  if (match) {
    const column = columnWords(match[1]!);
    const pattern = match[3]!.replace(/''/g, "'");
    if (!column || pattern.includes('_')) return null;
    const not = Boolean(match[2]);
    const inner = /^%([^%]+)%$/.exec(pattern);
    const starts = /^([^%]+)%$/.exec(pattern);
    const ends = /^%([^%]+)$/.exec(pattern);
    if (inner) return `${column} ${not ? 'does not contain' : 'contains'} “${inner[1]}”`;
    if (starts) return `${column} ${not ? 'does not start' : 'starts'} with “${starts[1]}”`;
    if (ends) return `${column} ${not ? 'does not end' : 'ends'} with “${ends[1]}”`;
    return pattern.includes('%') ? null : `${column} is ${not ? 'not ' : ''}“${pattern}”`;
  }
  match = /^(.+?)\s+(not\s+)?in\s*\((.+)\)$/i.exec(text);
  if (match) {
    const column = columnWords(match[1]!);
    if (!column || /\bselect\b/i.test(match[3]!)) return null;
    const values = match[3]!.split(/,(?=(?:[^']*'[^']*')*[^']*$)/).map(valueWords);
    if (values.some((value) => !value)) return null;
    const words = values.map((value) => value!.words);
    const list = words.length <= 1 ? words[0] : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
    return `${column} is ${match[2] ? 'not ' : ''}${list}`;
  }
  match = /^(.+?)\s*(<>|!=|>=|<=|=|>|<)\s*(.+)$/.exec(text);
  if (match) {
    const column = columnWords(match[1]!);
    const value = valueWords(match[3]!);
    const operator = COMPARISON[match[2]!]!;
    if (!column || !value) return null;
    if (value.column && match[2] === '=') return `${column} matches ${value.words}`;
    return `${column} ${value.date ? operator.date : operator.plain} ${value.words}`;
  }
  match = /^not\s+(.+)$/i.exec(text);
  if (match) {
    const column = columnWords(match[1]!);
    return column ? `${column} is false` : null;
  }
  const column = columnWords(text);
  return column ? `${column} is true` : null;
}

const MAX_PLAIN_FILTER = 120;

/**
 * A WHERE clause in plain words: `g.SEASON = 2015 AND CAST(g.GAME_ID AS VARCHAR) LIKE '4%'` → `SEASON is 2015 and
 * GAME_ID starts with “4”`. A condition it can't say safely (a subquery, a function it doesn't know) keeps its SQL,
 * so nothing is reworded wrongly. Null when no condition could be put in plain words.
 */
export function plainFilter(where: string): string | null {
  const conditions = splitTopLevel(where.trim(), 'and');
  const said = conditions.map((condition) => conditionWords(condition));
  if (said.every((word) => word === null)) return null;
  const words = said.map((word, index) => word ?? (conditions[index]!.length > MAX_FILTER ? `${conditions[index]!.slice(0, MAX_FILTER).trimEnd()}…` : conditions[index]!));
  const shown: string[] = [];
  let length = 0;
  for (const word of words) {
    if (shown.length > 0 && length + word.length > MAX_PLAIN_FILTER) break;
    shown.push(word);
    length += word.length + 2;
  }
  const more = words.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more condition${more === 1 ? '' : 's'}` : listWords(shown);
}

/** What a run of the saved query showed: the rows it shows, and whether there were more than that. */
export interface SavedQueryRunRows {
  shown: number;
  /** More rows than are shown: the result was cut. */
  cut?: boolean;
}

/**
 * Ask runs its statement for one row more than it shows (`LIMIT 501` to show 500), to tell whether there were more:
 * a check of its own, kept on a saved Ask answer, never a limit anyone asked for. A LIMIT one past a round hundred
 * (101, 501, 1001) is read as that check.
 */
export function isRowCheckLimit(limit: number): boolean {
  return Number.isSafeInteger(limit) && limit > 100 && (limit - 1) % 100 === 0;
}

/**
 * What a statement's LIMIT adds to How it's worked out. Ask's one-row-more check says nothing unless a run shows
 * the rows were cut, and then the rows shown, never the check's number (V18 p9: "the first 501" for 25 nations).
 * A LIMIT someone wrote (a top 10) is said as before, unless a run shows it cut nothing.
 */
export function rowLimitWords(limit: number, run?: SavedQueryRunRows): string {
  const shown = run && Number.isFinite(run.shown) && run.shown >= 0 ? Math.floor(run.shown) : undefined;
  if (isRowCheckLimit(limit)) {
    if (shown === undefined || !(run!.cut || shown >= limit)) return '';
    const kept = Math.min(shown, limit - 1);
    return ` (only the first ${kept.toLocaleString('en-US')} ${kept === 1 ? 'row is' : 'rows are'} shown; there are more)`;
  }
  if (shown !== undefined && !run!.cut && shown < limit) return '';
  return ` (the first ${limit})`;
}

/**
 * One line, in plain words, on how a saved query's result is worked out: the tables it reads, the rows it keeps,
 * and what one row of the result is. `run` is what its last run showed, when it has run. Null when there is no
 * SQL to read.
 */
export function howItsWorkedOut(sql: string, run?: SavedQueryRunRows): string | null {
  const text = withoutComments(sql).replace(/\s+/g, ' ').trim().replace(/;\s*$/, '');
  if (!text) return null;
  const steps = /^with\b/i.test(text)
    ? [...text.matchAll(/(?:^with\s+(?:recursive\s+)?|,\s*)([A-Za-z_][\w$]*)\s+as\s*\(/gi)].map((match) => match[1]!)
    : [];
  const stepNames = new Set(steps.map((step) => step.toLowerCase()));
  const tables = [...new Set([...text.matchAll(/\b(?:from|join)\s+((?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|`[^`]+`|[A-Za-z_][\w$]*))*)/gi)]
    .map((match) => lastPart(match[1]!))
    .filter((name) => !stepNames.has(name.toLowerCase())))];
  const read = tables.length === 0
    ? 'Works out its result'
    : `Reads ${listWords(tables.length > MAX_TABLES ? [...tables.slice(0, MAX_TABLES), `${tables.length - MAX_TABLES} more`] : tables)}`;
  if (steps.length > 0) {
    return `${read}, in ${steps.length} step${steps.length === 1 ? '' : 's'} (${steps.join(', ')}), then gives the last step's rows.`;
  }
  const top = topLevel(text);
  const where = clauseText(text, top, /\bwhere\b/i, /\b(?:group\s+by|having|order\s+by|limit|qualify|union|window)\b/i);
  const groupBy = clauseText(text, top, /\bgroup\s+by\b/i, /\b(?:having|order\s+by|limit|qualify|union|window)\b/i);
  const limit = /\blimit\s+(\d+)\s*$/i.exec(top)?.[1];
  const aggregates = /\b(?:count|sum|avg|min|max)\s*\(/i.test(text);
  const parts = [read];
  if (where) {
    const plain = plainFilter(where);
    parts.push(`keeps the rows where ${plain ?? (where.length > MAX_FILTER ? `${where.slice(0, MAX_FILTER).trimEnd()}…` : where)}`);
  }
  if (groupBy) {
    const columns = groupBy.split(',').map((column) => column.trim()).filter(Boolean);
    parts.push(columns.every((column) => /^\d+$/.test(column))
      ? `and gives one row for each value of its first ${columns.length === 1 ? 'column' : `${columns.length} columns`}`
      : `and gives one row per ${listWords(columns.map(lastPart))}`);
  } else if (aggregates) {
    parts.push('and adds them up into one row');
  } else {
    parts.push('and lists those rows');
  }
  const sentence = parts.length > 2 ? `${parts.slice(0, -1).join(', ')}, ${parts[parts.length - 1]}` : parts.join(', ');
  return `${sentence}${limit ? rowLimitWords(Number(limit), run) : ''}.`;
}

/** A saved query built from metrics, in the same plain words. */
export function howSemanticIsWorkedOut(fields: { metrics: string[]; dimensions: string[]; timeDimension?: string }): string | null {
  if (fields.metrics.length === 0) return null;
  const by = [...fields.dimensions, ...(fields.timeDimension ? [fields.timeDimension] : [])];
  return `Works out ${listWords(fields.metrics)} from the certified metrics${by.length ? `, one row per ${listWords(by)}` : ''}.`;
}

export interface SavedQueryCheck {
  label: string;
  state: 'passed' | 'not_yet' | 'failed';
  /** Why it is not passed yet, in a few words. */
  detail?: string;
}

/**
 * The checks a person looks at before certifying, as a list. Running it, having no errors, an owner and a default
 * for each parameter are what Certify checks too; its own tests, when it has any, are run by Certify. A certified
 * query shows what its receipt says was checked.
 */
export function savedQueryChecks(input: {
  ran: boolean;
  runFailed?: boolean;
  problems: number;
  owner?: string | null;
  parameters: Array<{ name: string; default?: unknown; required?: boolean }>;
  tests: string[];
  certifiedChecks?: string[];
}): SavedQueryCheck[] {
  if (input.certifiedChecks?.length) return input.certifiedChecks.map((label) => ({ label, state: 'passed' }));
  const missingDefaults = input.parameters.filter((parameter) => parameter.required && (parameter.default === undefined || parameter.default === null || parameter.default === ''));
  return [
    input.runFailed
      ? { label: 'Runs without errors', state: 'failed', detail: 'the last run failed' }
      : input.ran
        ? { label: 'Runs without errors', state: 'passed' }
        : { label: 'Runs without errors', state: 'not_yet', detail: 'press Run' },
    input.problems > 0
      ? { label: 'No problems in the query', state: 'failed', detail: `${input.problems} to fix` }
      : { label: 'No problems in the query', state: 'passed' },
    input.owner?.trim()
      ? { label: `Has an owner: ${input.owner.trim()}`, state: 'passed' }
      : { label: 'Has an owner', state: 'failed', detail: 'add one in the builder' },
    ...(input.parameters.length === 0 ? [] : [missingDefaults.length === 0
      ? { label: input.parameters.length === 1 ? 'Its parameter has a default' : 'Each parameter has a default', state: 'passed' as const }
      : { label: 'Each parameter has a default', state: 'failed' as const, detail: `no default for ${missingDefaults.map((parameter) => parameter.name).join(', ')}` }]),
    // Its own tests run when it is certified, not on Run.
    ...input.tests.map((test) => ({ label: `Test: ${test.replace(/^assert\s+/i, '')}`, state: 'not_yet' as const, detail: 'checked when you certify' })),
  ];
}

/** What an answer works out, read from its DQL artifact or its SQL: the numbers, what they are by, and the filters. */
export interface AnswerShape {
  metrics?: string[];
  dimensions?: string[];
  timeDimension?: { name: string; granularity: string };
  filters?: Array<{ dimension: string; operator: string; values: string[] }>;
  /** The answer's SQL, or its DQL source (`query = """…"""`). */
  sql?: string;
}

const AGGREGATE = /\b(?:sum|count|avg|average|min|max|median)\s*\(/i;
const MAX_NAME = 60;
const MAX_NAME_WORDS = 7;

/** `NET_REVENUE`, `"Net revenue"`, `t.net_revenue` → `net revenue`. */
function plainName(name: string): string {
  return lastPart(name.trim()).replace(/[_\s]+/g, ' ').trim().toLowerCase();
}

/** Split at the commas between items, never one inside brackets or quotes. */
function splitItems(text: string): string[] {
  const masked = maskedTopLevel(text);
  const items: string[] = [];
  let start = 0;
  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] !== ',') continue;
    items.push(text.slice(start, index).trim());
    start = index + 1;
  }
  items.push(text.slice(start).trim());
  return items.filter(Boolean);
}

/** One SELECT item: its expression and its name (`SUM(x) AS "Net revenue"` → Net revenue). */
function selectItem(item: string): { expression: string; name?: string } {
  const aliased = /^(.*?)\s+(?:as\s+)?("[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)$/is.exec(item);
  if (aliased && (/\bas\s+\S+$/i.test(item) || /\)\s*$/.test(aliased[1]!) || IDENTIFIER.test(aliased[1]!.trim()))) {
    return { expression: aliased[1]!.trim(), name: aliased[2]!.replace(/^["`]|["`]$/g, '') };
  }
  return IDENTIFIER.test(item) ? { expression: item, name: lastPart(item) } : { expression: item };
}

/**
 * An answer's SQL read for its name: the numbers it adds up (`SUM(NET_REVENUE) AS net_revenue`), what each row is
 * (`NATION`) and the plain filters it keeps (`ORDER_YEAR = 1997`). Null when there is no SELECT to read.
 */
export function sqlAnswerShape(sql: string): { measures: string[]; dimensions: string[]; filters: Array<{ column: string; value: string }> } | null {
  const query = /\bquery\s*=\s*"""([\s\S]*?)"""/.exec(sql)?.[1] ?? sql;
  const text = withoutComments(query).replace(/\s+/g, ' ').trim().replace(/;\s*$/, '');
  const top = topLevel(text);
  const select = /\bselect\s+(?:distinct\s+|top\s+\d+\s+)?/i.exec(top);
  if (!select) return null;
  const from = /\bfrom\b/i.exec(top.slice(select.index + select[0].length));
  const list = text.slice(select.index + select[0].length, from ? select.index + select[0].length + from.index : undefined);
  const measures: string[] = [];
  const dimensions: string[] = [];
  for (const item of splitItems(list)) {
    const { expression, name } = selectItem(item);
    if (AGGREGATE.test(expression)) {
      const counted = /^count\s*\(\s*\*?\s*\)$/i.test(expression);
      const inner = /^\w+\s*\(\s*(?:distinct\s+)?([^()]+?)\s*\)$/i.exec(expression)?.[1]?.trim();
      const measure = name ?? (counted ? 'row count' : inner && IDENTIFIER.test(inner) ? plainName(inner) : undefined);
      if (measure) measures.push(measure);
    } else if (name) {
      dimensions.push(name);
    }
  }
  const where = clauseText(text, top, /\bwhere\b/i, /\b(?:group\s+by|having|order\s+by|limit|qualify|union|window)\b/i);
  const filters: Array<{ column: string; value: string }> = [];
  for (const condition of where ? splitTopLevel(where, 'and') : []) {
    const equal = /^\(?\s*((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))*)\s*=\s*('(?:[^']|'')*'|-?\d+(?:\.\d+)?)\s*\)?$/.exec(condition.trim());
    if (equal) filters.push({ column: lastPart(equal[1]!), value: equal[2]!.replace(/^'|'$/g, '').replace(/''/g, "'") });
  }
  return { measures, dimensions, filters };
}

/** A filter's value as a name says it: a year with its column ("1997 (order year)"), a word as people write it. */
function filterWords(column: string, value: string): string {
  const said = /^[A-Z][A-Z\s]+$/.test(value) ? value.toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase()) : value;
  const plain = plainName(column);
  if (/^\d{4}$/.test(value) && /\b(?:year|date)\b/.test(plain) && plain !== 'year') return `${said} (${plain.replace(/\bdate\b/, 'year')})`;
  return said;
}

const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

/**
 * A short, readable name for a saved answer, from what it works out (V18 p8: Save as saved query offered the whole
 * question, 60 characters): "Net revenue by nation, 1997 (order year)", "Total net revenue, 1997", "Revenue by
 * month". About 3 to 7 words. Null when the answer names no number, so the caller falls back to the question.
 */
export function answerShortName(shape: AnswerShape): string | null {
  const read = shape.sql ? sqlAnswerShape(shape.sql) : null;
  const measures = (shape.metrics?.length ? shape.metrics : read?.measures ?? []).map(plainName).filter(Boolean);
  if (!measures.length) return null;
  const filters = shape.filters?.length
    ? shape.filters.filter((filter) => ['=', 'equals', 'eq', 'in'].includes(filter.operator.toLowerCase()) && filter.values.length === 1).map((filter) => ({ column: filter.dimension, value: filter.values[0]! }))
    : read?.filters ?? [];
  const filtered = new Set(filters.map((filter) => plainName(filter.column)));
  const by = [
    ...(shape.dimensions?.length ? shape.dimensions : read?.dimensions ?? []),
    ...(shape.timeDimension ? [shape.timeDimension.granularity || shape.timeDimension.name] : []),
  ].map(plainName).filter((name) => name && !filtered.has(name) && !measures.includes(name));
  const measure = measures.length === 2 ? `${measures[0]} and ${measures[1]}` : measures[0]!;
  const said = filters.slice(0, 2).map((filter) => filterWords(filter.column, filter.value));
  const build = (dimensions: string[], extra: string[]) => {
    const head = dimensions.length ? `${measure} by ${dimensions.join(' and ')}` : /^(?:total|number|count|average|row count)\b/.test(measure) ? measure : `total ${measure}`;
    return [head, ...extra].join(', ');
  };
  const tries = [
    build(by.slice(0, 2), said),
    build(by.slice(0, 2), said.map((words) => words.replace(/ \(.*\)$/, ''))),
    build(by.slice(0, 1), said.slice(0, 1).map((words) => words.replace(/ \(.*\)$/, ''))),
    build(by.slice(0, 1), []),
  ];
  const name = tries.find((candidate) => countWords(candidate) <= MAX_NAME_WORDS && candidate.length <= MAX_NAME);
  if (!name) return null;
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}
