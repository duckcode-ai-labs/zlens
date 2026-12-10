import {
  lastSqlSegment as lastSegment,
  normalizeSqlText as norm,
  readSelectList,
  splitSqlTopLevel as splitTopLevel,
  sqlClause as clause,
} from '@zlens/core';

/**
 * What a certified block PROMISES, read from its declaration and its SQL.
 *
 * Certification used to be attached to the artifact: a block whose outputs
 * covered the words in a question executed as certified. The contract makes
 * the promise structural so `entails(contract, intent)` can decide whether
 * the block answers THIS intent: measures with their aggregates and static
 * scope, the grouping grain, the filters it accepts, its ordering and limit.
 */

export interface BlockContractMeasure {
  /** Output column name, e.g. `beverage_revenue`. */
  output: string;
  aggregate?: 'sum' | 'avg' | 'count' | 'count_distinct' | 'min' | 'max' | 'median';
  /** The aggregated expression, lower-cased and whitespace-normalised. */
  expr?: string;
  /** Source column the aggregate reads, when it is a plain column. */
  sourceColumn?: string;
  /** The semantic metric the block declares this output answers (`metricMappings`), validated at compile time. */
  declaredMetric?: { metric: string; filter: BlockContractPredicate[] };
}

export interface BlockContractPredicate {
  column: string;
  op: 'eq' | 'neq' | 'is_true' | 'is_false' | 'in' | 'gt' | 'gte' | 'lt' | 'lte';
  values: string[];
}

export interface BlockContractV1 {
  version: 1;
  name: string;
  domain?: string;
  outputs: string[];
  measures: BlockContractMeasure[];
  /** Output columns that are NOT aggregates: the grouping/identity/label columns. */
  groupBy: string[];
  /** Predicates hard-coded in the WHERE clause. */
  staticScope: BlockContractPredicate[];
  /** WHERE/HAVING parts the reader could not turn into a predicate: the block restricts rows in a way the contract cannot state. */
  scopeUnparsed?: string[];
  /** A GROUP BY that is not exactly the plain SELECT items: the real grain differs from `groupBy`, and no declaration vouches for it. */
  grainUnparsed?: string[];
  /** Outputs that are `date_trunc('<grain>', <column>)`: the only way the contract can prove a block's time grain. */
  truncations?: Array<{ output: string; grain: string; column: string }>;
  /** The one table the block reads, when its FROM is a single plain relation (no join, subquery or list). */
  source?: string;
  allowedFilters: string[];
  parameters: string[];
  orderBy?: Array<{ column: string; direction: 'asc' | 'desc' }>;
  limit?: number;
  /** The declared parameter the LIMIT is bound to (`LIMIT ${top_n}`): the block's row count is the caller's to choose. */
  limitParameter?: string;
  /**
   * Periods the WHERE clause fixes on a date column (`EXTRACT(YEAR FROM d)
   * BETWEEN 2016 AND 2017`, `d >= '2016-01-01' AND d < '2018-01-01'`), as
   * half-open ISO dates. They stay in `scopeUnparsed` too: a block matched by
   * its measures still needs that period asked for; this only lets a question
   * that NAMES the block be compared with the period it is fixed to.
   */
  periods?: Array<{ column: string; start: string; end: string }>;
  /**
   * Periods the WHERE clause bounds on a date column by the block's own
   * inputs, so a question may set them. Read in exactly three shapes:
   * `YEAR(d) = ${a}` and `YEAR(d) BETWEEN ${a} AND ${b}` (`unit: 'year'`:
   * the inputs hold calendar years, both ends included, `start` = `end` for
   * one year) and `d >= ${a} AND d < ${b}` (`unit: 'day'`: the inputs hold
   * dates, the start included and the end excluded). `where` is the WHERE
   * text each was read from, which also stays in `scopeUnparsed`.
   */
  periodInputs?: BlockContractPeriodInput[];
  grain?: string;
  entities: string[];
  relations: string[];
  /** True when the SQL was simple enough to read structurally; false means only declared fields are trustworthy. */
  structural: boolean;
}

export interface BlockContractPeriodInput {
  column: string;
  unit: 'year' | 'day';
  /** The input that holds the first year or the first day. */
  start: string;
  /** The input that holds the last year (included) or the day after the period (excluded). */
  end: string;
  where: string[];
}

export interface BlockDeclarationLike {
  name: string;
  domain?: string;
  sql?: string;
  declaredOutputs?: string[];
  outputs?: Array<string | { name: string }>;
  dimensions?: string[];
  allowedFilters?: string[];
  parameters?: Array<string | { name: string }>;
  grain?: string;
  entities?: string[];
  tableDependencies?: string[];
  rawTableRefs?: string[];
  /** Declared `metricMappings`: output column -> semantic metric, and the filter that metric is read under. */
  metricMappings?: Array<{ output: string; metric: string; filter?: string }>;
}

/** Split a WHERE clause on top-level AND. */
function splitAnd(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = '';
  const upper = text.toUpperCase();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) { current += char; if (char === quote) quote = undefined; continue; }
    if (char === "'" || char === '"') { quote = char; current += char; continue; }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    // `x BETWEEN a AND b` is one predicate: its AND does not split.
    if (depth === 0 && upper.startsWith(' AND ', index) && !/\bBETWEEN\s+\S+\s*$/i.test(current)) { parts.push(current); current = ''; index += 4; continue; }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

const COMPARATORS: Record<string, BlockContractPredicate['op']> = { '=': 'eq', '<>': 'neq', '!=': 'neq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' };

/** The predicates in a WHERE-style text, and the AND-parts that could not be read as one. */
export function parseScopePredicates(where: string | undefined): { predicates: BlockContractPredicate[]; unparsed: string[] } {
  const unparsed: string[] = [];
  if (!where) return { predicates: [], unparsed };
  const predicates = splitAnd(where).flatMap((part) => {
    const read = parsePredicates(part);
    if (read.length === 0) unparsed.push(part);
    return read;
  });
  return { predicates, unparsed };
}

function parsePredicates(where: string | undefined): BlockContractPredicate[] {
  if (!where) return [];
  return splitAnd(where).flatMap((part): BlockContractPredicate[] => {
    const text = part.trim();
    const compare = text.match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*(=|<>|!=|>=|<=|>|<)\s*('([^']*)'|true|false|[-\d.]+)$/i);
    if (compare) {
      const column = lastSegment(compare[1]!);
      const value = compare[4] !== undefined ? compare[4]! : compare[3]!.toLowerCase();
      if (compare[2] === '=' && (value === 'true' || value === 'false')) return [{ column, op: value === 'true' ? 'is_true' : 'is_false', values: [] }];
      return [{ column, op: COMPARATORS[compare[2]!] ?? 'eq', values: [value] }];
    }
    const bare = text.match(/^(not\s+)?([A-Za-z_][A-Za-z0-9_.]*)$/i);
    if (bare) return [{ column: lastSegment(bare[2]!), op: bare[1] ? 'is_false' : 'is_true', values: [] }];
    const inList = text.match(/^([A-Za-z_][A-Za-z0-9_.]*)\s+in\s*\((.*)\)$/i);
    if (inList) return [{ column: lastSegment(inList[1]!), op: 'in', values: splitTopLevel(inList[2]!, ',').map((value) => value.replace(/^'|'$/g, '')) }];
    return [];
  });
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;
const nextDay = (date: string): string => {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
};
/** The calendar year of a date column: `EXTRACT(YEAR FROM d)`, `YEAR(d)` or `DATE_PART('year', d)`, the column in group 1, 2 or 3. */
const YEAR_OF = String.raw`(?:extract\s*\(\s*year\s+from\s+([A-Za-z_"][\w."]*)\s*\)|year\s*\(\s*([A-Za-z_"][\w."]*)\s*\)|date_part\s*\(\s*'year'\s*,\s*([A-Za-z_"][\w."]*)\s*\))`;
/** A block input in its SQL, `${name}`, the name in the group. */
const INPUT = String.raw`\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}`;

/** The periods a WHERE clause fixes on a date column, as half-open ISO date windows. */
export function fixedPeriods(where: string | undefined, predicates: BlockContractPredicate[] = []): Array<{ column: string; start: string; end: string }> {
  const periods: Array<{ column: string; start: string; end: string }> = [];
  for (const part of where ? splitAnd(where) : []) {
    const text = part.trim().replace(/\s+/g, ' ');
    const yearOf = YEAR_OF;
    const between = new RegExp(`^${yearOf}\\s+between\\s+(\\d{4})\\s+and\\s+(\\d{4})$`, 'i').exec(text);
    if (between) {
      periods.push({ column: lastSegment(between[1] ?? between[2] ?? between[3]!).replace(/"/g, ''), start: `${between[4]}-01-01`, end: `${Number(between[5]) + 1}-01-01` });
      continue;
    }
    const single = new RegExp(`^${yearOf}\\s*=\\s*(\\d{4})$`, 'i').exec(text);
    if (single) {
      periods.push({ column: lastSegment(single[1] ?? single[2] ?? single[3]!).replace(/"/g, ''), start: `${single[4]}-01-01`, end: `${Number(single[4]) + 1}-01-01` });
      continue;
    }
    const dates = /^([A-Za-z_"][\w."]*)\s+between\s+'(\d{4}-\d{2}-\d{2})[^']*'\s+and\s+'(\d{4}-\d{2}-\d{2})[^']*'$/i.exec(text);
    if (dates) periods.push({ column: lastSegment(dates[1]!).replace(/"/g, ''), start: dates[2]!, end: nextDay(dates[3]!) });
  }
  // `d >= '2016-01-01' AND d < '2018-01-01'`: two plain predicates on one column.
  const byColumn = new Map<string, { start?: string; end?: string }>();
  for (const predicate of predicates) {
    const value = predicate.values[0];
    if (!value || !ISO_DATE.test(value)) continue;
    const bounds = byColumn.get(predicate.column) ?? {};
    if (predicate.op === 'gte') bounds.start = value.slice(0, 10);
    else if (predicate.op === 'gt') bounds.start = nextDay(value.slice(0, 10));
    else if (predicate.op === 'lt') bounds.end = value.slice(0, 10);
    else if (predicate.op === 'lte') bounds.end = nextDay(value.slice(0, 10));
    byColumn.set(predicate.column, bounds);
  }
  for (const [column, bounds] of byColumn) if (bounds.start && bounds.end) periods.push({ column, start: bounds.start, end: bounds.end });
  return periods;
}

/**
 * The periods a WHERE clause bounds by the block's own inputs, in the three
 * shapes `BlockContractV1.periodInputs` names. Only inputs the block
 * declares, each bounding one period; only one period per column, on a column
 * no literal restricts as well (`literalColumns`). Anything else is not read.
 */
export function inputPeriods(where: string | undefined, parameters: string[], literalColumns: string[] = []): BlockContractPeriodInput[] {
  const read: BlockContractPeriodInput[] = [];
  const columnOf = (text: string) => lastSegment(text).replace(/"/g, '');
  const bounds = new Map<string, { start?: string; end?: string; where: string[] }>();
  for (const part of where ? splitAnd(where) : []) {
    const text = part.replace(/\s+/g, ' ');
    const between = new RegExp(`^${YEAR_OF}\\s+between\\s+${INPUT}\\s+and\\s+${INPUT}$`, 'i').exec(text);
    if (between) {
      read.push({ column: columnOf(between[1] ?? between[2] ?? between[3]!), unit: 'year', start: between[4]!, end: between[5]!, where: [part] });
      continue;
    }
    const single = new RegExp(`^${YEAR_OF}\\s*=\\s*${INPUT}$`, 'i').exec(text);
    if (single) {
      read.push({ column: columnOf(single[1] ?? single[2] ?? single[3]!), unit: 'year', start: single[4]!, end: single[4]!, where: [part] });
      continue;
    }
    // `d >= ${a}` and `d < ${b}`: two parts on one column, the end excluded.
    const bound = new RegExp(`^([A-Za-z_"][\\w."]*)\\s*(>=|<)\\s*${INPUT}$`).exec(text);
    if (bound) {
      const column = columnOf(bound[1]!);
      const entry = bounds.get(column.toLowerCase()) ?? { where: [] };
      if (bound[2] === '>=') entry.start = bound[3]!;
      else entry.end = bound[3]!;
      entry.where.push(part);
      bounds.set(column.toLowerCase(), entry);
    }
  }
  for (const entry of bounds.values()) {
    if (entry.start && entry.end && entry.where.length === 2) read.push({ column: columnOf(/^([A-Za-z_"][\w."]*)/.exec(entry.where[0]!)![1]!), unit: 'day', start: entry.start, end: entry.end, where: entry.where });
  }
  const declared = new Set(parameters);
  const inputs = read.flatMap((period) => (period.start === period.end ? [period.start] : [period.start, period.end]));
  const columns = read.map((period) => period.column.toLowerCase());
  const literal = new Set(literalColumns.map((column) => column.toLowerCase()));
  return read.filter((period) => declared.has(period.start) && declared.has(period.end)
    && (period.unit === 'year' || period.start !== period.end)
    && inputs.filter((name) => name === period.start || name === period.end).length === (period.start === period.end ? 1 : 2)
    && columns.filter((column) => column === period.column.toLowerCase()).length === 1
    && !literal.has(period.column.toLowerCase()));
}

/** `2025-01-01`, or that day at midnight: the day; anything else (a time of day, a word) is not a whole day. */
const wholeDay = (value: string): string | undefined => {
  const text = value.trim();
  return /^\d{4}-\d{2}-\d{2}(?:[ T]00:00(?::00(?:\.0+)?)?)?$/.test(text) ? text.slice(0, 10) : undefined;
};

/**
 * The values a block's period inputs take for a half-open window
 * [start, end), or why they cannot hold exactly that window. Year inputs
 * take whole calendar years only (a year pair its first and last year, a
 * single year input one year); day inputs take the window's own two days,
 * the end already excluded as `d < ${end}` excludes it.
 */
export function periodInputValues(period: BlockContractPeriodInput, window: { start: string; end: string }): { values: Record<string, number | string> } | { reason: string } {
  const start = wholeDay(window.start);
  const end = wholeDay(window.end);
  const inputs = period.start === period.end ? period.start : `${period.start} and ${period.end}`;
  if (!start || !end) return { reason: `${window.start} up to ${window.end} is not whole days, which ${inputs} cannot hold` };
  if (start >= end) return { reason: `${window.start} up to ${window.end} ends before it starts` };
  if (period.unit === 'day') return { values: { [period.start]: start, [period.end]: end } };
  if (!start.endsWith('-01-01') || !end.endsWith('-01-01')) return { reason: `${inputs} hold whole years, and ${start} up to ${end} is not whole years` };
  const first = Number(start.slice(0, 4));
  const last = Number(end.slice(0, 4)) - 1;
  if (period.start === period.end) return first === last ? { values: { [period.start]: first } } : { reason: `${inputs} holds one year, and the question asks for ${first} to ${last}` };
  return { values: { [period.start]: first, [period.end]: last } };
}

/** Read the promise a block makes. Declared metadata always wins over what the SQL suggests. */
export function extractBlockContract(block: BlockDeclarationLike): BlockContractV1 {
  const declaredOutputs = block.declaredOutputs ?? block.outputs?.map((output) => (typeof output === 'string' ? output : output.name)) ?? [];
  const sql = (block.sql ?? '').trim();
  // The SELECT list is read in dql-core, shared with the certify-time identity warning.
  const { body, isSimple, items } = readSelectList(sql);
  const where = isSimple ? clause(body, 'WHERE', ['GROUP BY', 'ORDER BY', 'LIMIT', 'HAVING']) : undefined;
  const orderBy = isSimple ? clause(body, 'ORDER BY', ['LIMIT']) : undefined;
  const limitText = isSimple ? clause(body, 'LIMIT', []) : undefined;
  const limit = limitText && /^\d+$/.test(limitText.trim()) ? Number(limitText.trim()) : undefined;
  const parameterNames = (block.parameters ?? []).map((parameter) => (typeof parameter === 'string' ? parameter : parameter.name));
  const limitParameter = limitText ? /^\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}$/.exec(limitText.trim())?.[1] : undefined;
  const declared = (output: string): Pick<BlockContractMeasure, 'declaredMetric'> => {
    const mapping = block.metricMappings?.find((candidate) => candidate.output.toLowerCase() === output.toLowerCase());
    if (!mapping) return {};
    // A declared filter that cannot be read would silently widen the mapping: it vouches for nothing.
    const filter = parseScopePredicates(mapping.filter);
    return filter.unparsed.length ? {} : { declaredMetric: { metric: mapping.metric, filter: filter.predicates } };
  };
  const measures: BlockContractMeasure[] = items
    .filter((item) => item.aggregate)
    .map((item) => ({ output: item.output, aggregate: item.aggregate, expr: item.expr, ...(item.sourceColumn ? { sourceColumn: item.sourceColumn } : {}), ...declared(item.output) }));
  // A mapping may name an output the reader cannot see as a plain aggregate (a
  // complex expression): for that column the declaration is the contract.
  for (const mapping of block.metricMappings ?? []) {
    if (!measures.some((measure) => measure.output.toLowerCase() === mapping.output.toLowerCase())) measures.push({ output: mapping.output, ...declared(mapping.output) });
  }
  const fromText = isSimple ? clause(body, 'FROM', ['WHERE', 'GROUP BY', 'ORDER BY', 'LIMIT', 'HAVING']) : undefined;
  const fromMatch = fromText?.match(/^([A-Za-z_"`][\w."`$-]*)(?:\s+(?:as\s+)?[A-Za-z_]\w*)?$/i);
  const having = isSimple ? clause(body, 'HAVING', ['ORDER BY', 'LIMIT']) : undefined;
  const scope = parseScopePredicates(where);
  const periods = fixedPeriods(where, scope.predicates);
  const periodInputs = inputPeriods(where, parameterNames, [...periods.map((period) => period.column), ...scope.predicates.map((predicate) => predicate.column)]);
  const plainItems = items.filter((item) => !item.aggregate);
  // The grain is what the SQL really groups by, not what it selects: a GROUP BY
  // wider than the plain SELECT items returns more rows than the contract states.
  const groupText = isSimple ? clause(body, 'GROUP BY', ['HAVING', 'ORDER BY', 'LIMIT']) : undefined;
  const groupParts = groupText ? splitTopLevel(groupText, ',') : [];
  const groupIndexes = groupParts.map((part) => {
    if (/^\d+$/.test(part)) return Number(part) - 1 < items.length && !items[Number(part) - 1]!.aggregate ? plainItems.indexOf(items[Number(part) - 1]!) : -1;
    const key = norm(part);
    return plainItems.findIndex((item) => item.expr === key || item.output.toLowerCase() === key || norm(lastSegment(item.expr)) === key);
  });
  const groupMatches = groupParts.length === 1 && /^all$/i.test(groupParts[0]!)
    || (groupIndexes.every((index) => index >= 0) && plainItems.every((_, index) => groupIndexes.includes(index)));
  const grainUnparsed = groupText && !groupMatches ? [`GROUP BY ${groupText}`] : [];
  const scopeUnparsed = [...scope.unparsed, ...(having ? [`HAVING ${having}`] : [])];
  const groupBy = plainItems.map((item) => item.output);
  const outputs = declaredOutputs.length ? declaredOutputs : items.map((item) => item.output);
  const truncations = plainItems.flatMap((item) => {
    const match = item.expr.match(/^date_trunc\(\s*'([a-z]+)'\s*,\s*([a-z_][a-z0-9_."`]*)\s*\)$/);
    return match ? [{ output: item.output, grain: match[1]!, column: lastSegment(match[2]!) }] : [];
  });
  const relations = [...new Set([...(block.tableDependencies ?? []), ...(block.rawTableRefs ?? [])])];
  return {
    version: 1,
    name: block.name,
    ...(block.domain ? { domain: block.domain } : {}),
    outputs,
    measures,
    groupBy: groupBy.length ? groupBy : block.dimensions ?? [],
    staticScope: scope.predicates,
    ...(scopeUnparsed.length ? { scopeUnparsed } : {}),
    ...(grainUnparsed.length ? { grainUnparsed } : {}),
    ...(truncations.length ? { truncations } : {}),
    ...(fromMatch ? { source: fromMatch[1]!.replace(/["`]/g, '') } : {}),
    allowedFilters: block.allowedFilters ?? [],
    parameters: (block.parameters ?? []).map((parameter) => (typeof parameter === 'string' ? parameter : parameter.name)),
    ...(orderBy
      ? {
        orderBy: splitTopLevel(orderBy, ',').map((part) => {
          // Where the empty values sort (`DESC NULLS LAST`) is not the direction.
          const match = part.replace(/\s+nulls\s+(?:first|last)$/i, '').match(/^(.*?)(?:\s+(asc|desc))?$/i);
          return { column: lastSegment((match?.[1] ?? part).trim()), direction: (match?.[2]?.toLowerCase() === 'desc' ? 'desc' : 'asc') as 'asc' | 'desc' };
        }),
      }
      : {}),
    ...(limit ? { limit } : {}),
    ...(limitParameter && parameterNames.includes(limitParameter) ? { limitParameter } : {}),
    ...(periods.length ? { periods } : {}),
    ...(periodInputs.length ? { periodInputs } : {}),
    ...(block.grain ? { grain: block.grain } : {}),
    entities: block.entities ?? [],
    relations,
    structural: Boolean(isSimple && items.length > 0),
  };
}
