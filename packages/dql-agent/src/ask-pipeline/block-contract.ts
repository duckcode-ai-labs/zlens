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
  /**
   * A semantic block (a saved From Metrics answer) has no SQL: what it
   * selects is its declaration, read here by semantic name. The fields above
   * are filled from it too (outputs, measures, grouping, period inputs, row
   * count), and the matcher compares a reading with this by identity.
   */
  semantic?: BlockContractSemantic;
}

export interface BlockContractPeriodInput {
  column: string;
  unit: 'year' | 'day';
  /** The input that holds the first year or the first day. */
  start: string;
  /** The input that holds the last year (included) or the day after the period (excluded). */
  end: string;
  where: string[];
  /** A semantic block's period: the semantic field its two inputs bound (`sales.order_date`). */
  field?: string;
}

/** One filter a semantic block runs with: fixed in its source, or an input's (its saved value unless a question sets it). */
export interface BlockContractSemanticFilter {
  /** The semantic field, as the block names it (`sales.channel`). */
  field: string;
  operator: 'equals' | 'in' | 'gt' | 'gte' | 'lt' | 'lte';
  values: string[];
  /** The input that holds the value, when it is one. */
  input?: string;
  /** True when that input's policy lets a run set it (`dynamic`). */
  dynamic?: boolean;
  /** A bound of the block's period: one of a `gte` and `lt` pair on one field (`periodInputs` or `periods`). */
  period?: boolean;
}

export interface BlockContractSemantic {
  /** The metrics it computes, as the block names them. */
  metrics: string[];
  /** The dimensions it groups by, as the block names them (`sales.store_name`). */
  dimensions: string[];
  timeDimension?: { field: string; granularity?: string };
  filters: BlockContractSemanticFilter[];
  orderBy: Array<{ name: string; direction: 'asc' | 'desc' }>;
}

/** A semantic block's declaration: it has no SQL; the composer builds its query from these. */
export interface SemanticBlockDeclarationLike {
  metrics: string[];
  dimensions?: string[];
  timeDimension?: string;
  granularity?: string;
  /** `order_by`: `"total_net_sales desc"`. */
  orderBy?: string[];
  limit?: number;
  /** `requested_filters`: only `field=value` is applied by the composer; an input on the same field replaces it. */
  requestedFilters?: string[];
  parameters?: Array<{ name: string; default?: unknown; policy?: string; binding?: { kind: string; field?: string; operator?: string } }>;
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
  /** Set for a semantic block: its declaration is its contract (`semanticBlockContract`). */
  semantic?: SemanticBlockDeclarationLike;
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

const SEMANTIC_OPERATORS = new Set(['equals', 'in', 'gt', 'gte', 'lt', 'lte']);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The last part of a semantic name (`sales.store_name` -> `store_name`), without a granularity suffix (`order_date__month`). */
export const semanticLeaf = (name: string): string => (name.split('.').pop() ?? name).replace(/__[a-z]+$/i, '');

const LINE_BREAK = /[\n\r\u2028\u2029]/;
const isSpace = (char: string | undefined) => char !== undefined && char.trim() === '';

/**
 * A requested filter `field=value`: the text before the first `=` (with no
 * `<`, `>` or `!` in it) and the text after it, both trimmed. Read with
 * indexOf and slices, so a long text costs one pass.
 */
export function semanticEquality(text: string): { field: string; value: string } | undefined {
  const trimmed = text.trim();
  const at = trimmed.indexOf('=');
  if (at <= 0) return undefined;
  const head = trimmed.slice(0, at);
  if (head.includes('<') || head.includes('>') || head.includes('!')) return undefined;
  const field = head.trim();
  const value = trimmed.slice(at + 1).trim();
  return field && value && !LINE_BREAK.test(value) ? { field, value } : undefined;
}

/**
 * An `order_by` item: `name`, `name asc` or `name desc` (any case). The last
 * word is read by one scan back from the end, so a long text costs one pass.
 */
export function semanticOrderItem(text: string): { name: string; direction: 'asc' | 'desc' } | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let cut = trimmed.length;
  while (cut > 0 && !isSpace(trimmed[cut - 1])) cut -= 1;
  const word = trimmed.slice(cut).toLowerCase();
  const directed = cut > 0 && (word === 'asc' || word === 'desc');
  const name = directed ? trimmed.slice(0, cut).trim() : trimmed;
  if (!name || LINE_BREAK.test(name)) return undefined;
  return { name, direction: directed && word === 'desc' ? 'desc' : 'asc' };
}

/**
 * What a semantic block (a saved From Metrics answer) promises, read from its
 * declaration as the semantic composer runs it: its metrics, grouped by its
 * dimensions, under every filter it runs with (each input's saved value
 * replaces a `field=value` request on the same field), ordered and limited as
 * declared. A `gte` and an `lt` input on one date field whose policy is
 * `dynamic` are the period a question may set (`periodInputs`, whole days);
 * with any other policy they are the period it is fixed to (`periods`). A
 * `dynamic` row-count input is the row count a question may set.
 */
export function semanticBlockContract(block: BlockDeclarationLike & { semantic: SemanticBlockDeclarationLike }): BlockContractV1 {
  const declaration = block.semantic;
  const unique = (values: string[]) => [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const metrics = unique(declaration.metrics);
  const dimensions = unique(declaration.dimensions ?? []);
  const timeDimension = declaration.timeDimension?.trim() ? { field: declaration.timeDimension.trim(), ...(declaration.granularity?.trim() ? { granularity: declaration.granularity.trim().toLowerCase() } : {}) } : undefined;
  const parameters = declaration.parameters ?? [];
  const valuesOf = (value: unknown): string[] => (value === undefined || value === null || value === '' ? [] : Array.isArray(value) ? value.map(String) : [String(value)]);
  const inputFilters: BlockContractSemanticFilter[] = parameters.flatMap((parameter) => {
    const binding = parameter.binding;
    if (binding?.kind !== 'semantic_filter' || !binding.field?.trim() || !SEMANTIC_OPERATORS.has(binding.operator ?? '')) return [];
    return [{ field: binding.field.trim(), operator: binding.operator as BlockContractSemanticFilter['operator'], values: valuesOf(parameter.default), input: parameter.name, ...(parameter.policy === 'dynamic' ? { dynamic: true } : {}) }];
  });
  // The composer applies a requested `field=value` only when no input filters that field.
  const inputFields = new Set(inputFilters.map((filter) => filter.field.toLowerCase()));
  const requested: BlockContractSemanticFilter[] = (declaration.requestedFilters ?? []).flatMap((text) => {
    const equality = semanticEquality(text);
    return equality && !inputFields.has(equality.field.toLowerCase()) ? [{ field: equality.field, operator: 'equals' as const, values: [equality.value] }] : [];
  });
  // A period: exactly one `gte` and one `lt` bound on one field.
  const periodInputs: BlockContractPeriodInput[] = [];
  const periods: Array<{ column: string; start: string; end: string }> = [];
  const periodFields = new Set<string>();
  const unmarked = [...requested, ...inputFilters];
  for (const field of new Set(unmarked.map((filter) => filter.field))) {
    const bounds = unmarked.filter((filter) => filter.field === field);
    const start = bounds.find((bound) => bound.operator === 'gte');
    const end = bounds.find((bound) => bound.operator === 'lt');
    if (bounds.length !== 2 || !start || !end) continue;
    if (start.dynamic && end.dynamic && start.input && end.input) {
      periodInputs.push({ column: semanticLeaf(field), unit: 'day', start: start.input, end: end.input, where: [], field });
      periodFields.add(field);
    } else if (start.values.length === 1 && end.values.length === 1 && ISO_DAY.test(start.values[0]!) && ISO_DAY.test(end.values[0]!) && start.values[0]! < end.values[0]!) {
      periods.push({ column: semanticLeaf(field), start: start.values[0]!, end: end.values[0]! });
      periodFields.add(field);
    }
  }
  const filters = unmarked.map((filter) => (periodFields.has(filter.field) ? { ...filter, period: true } : filter));
  const limitInput = parameters.find((parameter) => parameter.binding?.kind === 'limit');
  const limitValue = limitInput ? Number(limitInput.default) : undefined;
  const limitParameter = limitInput?.policy === 'dynamic' ? limitInput.name : undefined;
  const limit = limitParameter ? undefined : limitValue !== undefined && Number.isInteger(limitValue) && limitValue > 0 ? limitValue : declaration.limit;
  const orderBy = (declaration.orderBy ?? []).flatMap((text) => {
    const item = semanticOrderItem(text);
    return item ? [item] : [];
  });
  const OPS: Record<BlockContractSemanticFilter['operator'], BlockContractPredicate['op']> = { equals: 'eq', in: 'in', gt: 'gt', gte: 'gte', lt: 'lt', lte: 'lte' };
  const grouping = [...dimensions, ...(timeDimension ? [timeDimension.field] : [])].map(semanticLeaf);
  return {
    version: 1,
    name: block.name,
    ...(block.domain ? { domain: block.domain } : {}),
    outputs: [...new Set([...grouping, ...metrics.map(semanticLeaf)])],
    // The block computes each metric by its semantic definition: the declaration is the measure.
    measures: metrics.map((metric) => ({ output: semanticLeaf(metric), declaredMetric: { metric, filter: [] } })),
    groupBy: [...new Set(grouping)],
    staticScope: filters.filter((filter) => !periodFields.has(filter.field) && filter.values.length > 0).map((filter) => ({ column: semanticLeaf(filter.field), op: OPS[filter.operator], values: filter.values })),
    allowedFilters: block.allowedFilters ?? [],
    parameters: parameters.map((parameter) => parameter.name),
    ...(orderBy.length ? { orderBy: orderBy.map((item) => ({ column: semanticLeaf(item.name), direction: item.direction })) } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(limitParameter ? { limitParameter } : {}),
    ...(periods.length ? { periods } : {}),
    ...(periodInputs.length ? { periodInputs } : {}),
    ...(block.grain ? { grain: block.grain } : {}),
    entities: block.entities ?? [],
    relations: [],
    structural: false,
    semantic: { metrics, dimensions, ...(timeDimension ? { timeDimension } : {}), filters, orderBy },
  };
}

/** Read the promise a block makes. Declared metadata always wins over what the SQL suggests. */
export function extractBlockContract(block: BlockDeclarationLike): BlockContractV1 {
  if (block.semantic) return semanticBlockContract({ ...block, semantic: block.semantic });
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
