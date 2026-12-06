/**
 * A metric defined as a calculation over the columns of one table, such as
 * revenue = SUM(quantity * price).
 *
 * The semantic layer already compiles a metric whose `sql` is a row-level
 * expression (`sql: quantity * price`, `type: sum` becomes
 * `SUM(quantity * price)` on every dialect). What it lacked was a safe way for
 * a person to write one: this module PARSES the expression into a small tree
 * and writes the SQL back from that tree, so nothing the person typed reaches
 * the warehouse as text. Allowed: columns of the chosen table, numbers,
 * + - * /, parentheses, and four functions every supported warehouse has
 * (COALESCE, NULLIF, ABS, ROUND with its decimals). Everything else is refused
 * with a plain message.
 *
 * Pure and browser-safe: the Modeling form checks as the person types, and the
 * server checks again before it writes the metric file.
 */

/** The aggregations a calculated metric may use. */
export type CalculatedMetricAggregation = 'sum' | 'avg' | 'min' | 'max' | 'count';

export const CALCULATED_METRIC_AGGREGATIONS: readonly CalculatedMetricAggregation[] = ['sum', 'avg', 'min', 'max', 'count'];

/**
 * Whether totals of the metric over groups add up to the total of the whole.
 * A sum (or a count) of a row-level value adds up: revenue by country sums to
 * all revenue. An average, a minimum or a maximum does not, so Research never
 * sums it across members. Research reads this from the metric's aggregation
 * (`type`), which is exactly what a calculated metric stores.
 */
export type CalculatedMetricAdditivity = 'additive' | 'non_additive';

export function calculatedMetricAdditivity(aggregation: CalculatedMetricAggregation): CalculatedMetricAdditivity {
  return aggregation === 'sum' || aggregation === 'count' ? 'additive' : 'non_additive';
}

/**
 * Functions a calculation may call, with how many arguments each takes. Every
 * dialect the engine supports has them under these names. ROUND needs its
 * decimals: SQL Server refuses ROUND with one argument.
 */
export const CALCULATED_METRIC_FUNCTIONS: Readonly<Record<string, { min: number; max: number; hint: string }>> = {
  COALESCE: { min: 2, max: 8, hint: 'COALESCE(discount, 0)' },
  NULLIF: { min: 2, max: 2, hint: 'NULLIF(units, 0)' },
  ABS: { min: 1, max: 1, hint: 'ABS(quantity)' },
  ROUND: { min: 2, max: 2, hint: 'ROUND(price, 2)' },
};

/** Longest calculation accepted, in characters. */
export const CALCULATED_METRIC_MAX_LENGTH = 500;
const MAX_DEPTH = 24;

const AGGREGATE_WORDS = new Set(['sum', 'avg', 'average', 'min', 'max', 'count', 'median', 'stddev', 'variance', 'any_value', 'listagg', 'array_agg', 'string_agg']);

/**
 * Words a column may not be named in a calculation. Either SQL reads them as
 * a keyword, or ZLens's own qualifiers leave them unqualified (a column named
 * `year` or `date`), so the compiled query would not read the column.
 */
const RESERVED_WORDS = new Set([
  'all', 'and', 'any', 'as', 'asc', 'at', 'between', 'bigint', 'boolean', 'by', 'case', 'cast', 'create', 'cross',
  'current', 'current_date', 'current_time', 'current_timestamp', 'date', 'day', 'decimal', 'delete', 'desc', 'distinct', 'double', 'drop',
  'else', 'end', 'escape', 'except', 'exists', 'extract', 'false', 'float', 'following', 'for', 'from', 'full', 'group',
  'having', 'ilike', 'in', 'inner', 'insert', 'integer', 'intersect', 'interval', 'into', 'is', 'join', 'left', 'like', 'limit',
  'localtime', 'localtimestamp', 'month', 'not', 'null', 'numeric', 'offset', 'on', 'or', 'order', 'outer', 'over', 'partition',
  'preceding', 'quarter', 'range', 'right', 'row', 'rows', 'select', 'similar', 'some', 'string', 'table', 'then', 'time', 'timestamp', 'to',
  'true', 'unbounded', 'union', 'unknown', 'update', 'user', 'using', 'values', 'varchar', 'week', 'when', 'where', 'window', 'with',
  'year', 'zone',
]);

/** Words that start or join a statement: a calculation is never one. */
const STATEMENT_WORDS = new Set([
  'select', 'from', 'where', 'join', 'union', 'with', 'insert', 'update', 'delete', 'drop', 'create', 'alter', 'grant',
  'truncate', 'merge', 'call', 'execute', 'exec', 'into', 'group', 'having', 'order', 'limit', 'case', 'when', 'over', 'partition',
]);

type Node =
  | { kind: 'column'; name: string }
  | { kind: 'number'; text: string }
  | { kind: 'negate'; operand: Node }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: Node; right: Node }
  | { kind: 'group'; inner: Node }
  | { kind: 'call'; name: string; args: Node[] };

type Token =
  | { kind: 'number'; text: string; at: number }
  | { kind: 'name'; text: string; at: number }
  | { kind: 'op'; text: '+' | '-' | '*' | '/'; at: number }
  | { kind: 'open' | 'close' | 'comma'; at: number }
  | { kind: 'end'; at: number };

export type MetricExpressionCheck =
  | {
    ok: true;
    /** The expression written back from its parse: what the metric file stores as `sql`. */
    sql: string;
    /** The columns it reads, as the table names them, in order of first use. */
    columns: string[];
    /** Plain notes that do not stop saving (division of whole numbers). */
    warnings: string[];
  }
  | { ok: false; message: string };

class CalculationError extends Error {}

function fail(message: string): never {
  throw new CalculationError(message);
}

/** A column name that can be written in a calculation without quotes. */
export function isCalculationColumnName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !RESERVED_WORDS.has(name.toLowerCase());
}

function tokenize(text: string, tableLabel: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const char = text[at]!;
    if (/\s/.test(char)) { at += 1; continue; }
    const rest = text.slice(at);
    const number = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(rest);
    if (number) {
      if (/^[A-Za-z_]/.test(rest.slice(number[0].length))) fail(`"${rest.slice(0, number[0].length + 1)}…" is not a number or a column name.`);
      tokens.push({ kind: 'number', text: number[0], at });
      at += number[0].length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (name) {
      if (rest[name[0].length] === '.') fail(`"${name[0]}.…" names another table or schema. A calculation reads only columns of ${tableLabel}, written without a table name.`);
      tokens.push({ kind: 'name', text: name[0], at });
      at += name[0].length;
      continue;
    }
    if (char === '+' || char === '-' || char === '*' || char === '/') {
      if (rest.startsWith('--') || rest.startsWith('/*')) fail('A calculation cannot contain comments.');
      tokens.push({ kind: 'op', text: char, at });
      at += 1;
      continue;
    }
    if (char === '(') { tokens.push({ kind: 'open', at }); at += 1; continue; }
    if (char === ')') { tokens.push({ kind: 'close', at }); at += 1; continue; }
    if (char === ',') { tokens.push({ kind: 'comma', at }); at += 1; continue; }
    if (char === ';') fail('A calculation is one expression; it cannot contain ";".');
    if (char === "'") fail('A calculation cannot contain text in quotes. Use columns, numbers and + - * /.');
    if (char === '"' || char === '`' || char === '[') fail('A calculation cannot contain quoted names. Pick the columns from the list.');
    if (char === '.') fail(`"." can only appear inside a number. A calculation reads only columns of ${tableLabel}.`);
    fail(`"${char}" is not allowed in a calculation. Use columns, numbers, + - * / and parentheses.`);
  }
  tokens.push({ kind: 'end', at: text.length });
  return tokens;
}

class Parser {
  private index = 0;
  readonly used: string[] = [];
  constructor(
    private readonly tokens: Token[],
    private readonly columns: Map<string, string>,
    private readonly tableLabel: string,
  ) {}

  parse(): Node {
    const node = this.sum(0);
    const next = this.peek();
    if (next.kind !== 'end') fail(next.kind === 'close' ? 'There is a ")" without its "(".' : `Something is missing between the parts of the calculation, before "${this.describe(next)}".`);
    return node;
  }

  private peek(): Token { return this.tokens[this.index]!; }
  private take(): Token { return this.tokens[this.index++]!; }

  private describe(token: Token): string {
    if (token.kind === 'number' || token.kind === 'name' || token.kind === 'op') return token.text;
    return token.kind === 'open' ? '(' : token.kind === 'close' ? ')' : token.kind === 'comma' ? ',' : 'the end';
  }

  private sum(depth: number): Node {
    let node = this.product(depth);
    for (let next = this.peek(); next.kind === 'op' && (next.text === '+' || next.text === '-'); next = this.peek()) {
      this.take();
      node = { kind: 'binary', op: next.text, left: node, right: this.product(depth) };
    }
    return node;
  }

  private product(depth: number): Node {
    let node = this.unary(depth);
    for (let next = this.peek(); next.kind === 'op' && (next.text === '*' || next.text === '/'); next = this.peek()) {
      this.take();
      node = { kind: 'binary', op: next.text, left: node, right: this.unary(depth) };
    }
    return node;
  }

  private unary(depth: number): Node {
    if (depth > MAX_DEPTH) fail('The calculation is nested too deeply.');
    const next = this.peek();
    if (next.kind === 'op' && next.text === '-') { this.take(); return { kind: 'negate', operand: this.unary(depth + 1) }; }
    if (next.kind === 'op' && next.text === '+') { this.take(); return this.unary(depth + 1); }
    return this.primary(depth);
  }

  private primary(depth: number): Node {
    const token = this.take();
    if (token.kind === 'number') return { kind: 'number', text: token.text };
    if (token.kind === 'open') {
      const inner = this.sum(depth + 1);
      if (this.take().kind !== 'close') fail('A "(" is not closed.');
      return { kind: 'group', inner };
    }
    if (token.kind === 'name') return this.peek().kind === 'open' ? this.call(token.text, depth) : this.column(token.text);
    if (token.kind === 'end') fail('The calculation ends too early: a column or number is missing at the end.');
    return fail(`A column or number is missing before "${this.describe(token)}".`);
  }

  private call(name: string, depth: number): Node {
    const upper = name.toUpperCase();
    const spec = CALCULATED_METRIC_FUNCTIONS[upper];
    if (!spec) {
      if (AGGREGATE_WORDS.has(name.toLowerCase())) fail(`${upper}(…) cannot be used inside the calculation: choose the aggregation above, and write the value of one row here, such as quantity * price.`);
      fail(`${name}(…) is not allowed. A calculation can use ${Object.keys(CALCULATED_METRIC_FUNCTIONS).join(', ')}.`);
    }
    this.take(); // (
    const args: Node[] = [];
    if (this.peek().kind !== 'close') {
      args.push(this.sum(depth + 1));
      while (this.peek().kind === 'comma') { this.take(); args.push(this.sum(depth + 1)); }
    }
    if (this.take().kind !== 'close') fail(`${upper}( is not closed.`);
    if (args.length < spec.min || args.length > spec.max) {
      const count = spec.min === spec.max ? `${spec.min}` : `${spec.min} to ${spec.max}`;
      fail(`${upper} takes ${count} value${spec.max === 1 ? '' : 's'}, for example ${spec.hint}.`);
    }
    if (upper === 'ROUND' && !(args[1]!.kind === 'number' && /^\d+$/.test((args[1] as { text: string }).text))) fail('ROUND needs a whole number of decimals as its second value, for example ROUND(price, 2).');
    return { kind: 'call', name: upper, args };
  }

  private column(name: string): Node {
    const lower = name.toLowerCase();
    const column = this.columns.get(lower);
    if (!column) {
      if (STATEMENT_WORDS.has(lower)) fail(`A calculation cannot contain SQL words such as ${name.toUpperCase()}. Use columns of ${this.tableLabel}, numbers and + - * /.`);
      fail(`"${name}" is not a column of ${this.tableLabel}.`);
    }
    if (!this.used.includes(column)) this.used.push(column);
    return { kind: 'column', name: column };
  }
}

function render(node: Node): string {
  switch (node.kind) {
    case 'column': return node.name;
    case 'number': return node.text;
    case 'group': return `(${render(node.inner)})`;
    case 'call': return `${node.name}(${node.args.map(render).join(', ')})`;
    // Never two minus signs in a row: "--" starts a comment in SQL.
    case 'negate': {
      const operand = render(node.operand);
      return operand.startsWith('-') ? `-(${operand})` : `-${operand}`;
    }
    case 'binary': return `${render(node.left)} ${node.op} ${render(node.right)}`;
  }
}

function divides(node: Node): boolean {
  switch (node.kind) {
    case 'binary': return node.op === '/' || divides(node.left) || divides(node.right);
    case 'group': return divides(node.inner);
    case 'negate': return divides(node.operand);
    case 'call': return node.args.some(divides);
    default: return false;
  }
}

/**
 * Check a row-level calculation against the columns of one table and write it
 * back as SQL. `table` only names the table in messages.
 */
export function checkMetricExpression(text: string, columns: Iterable<string>, table?: string): MetricExpressionCheck {
  const tableLabel = table ? `the table ${table}` : 'the chosen table';
  const columnList = [...columns];
  try {
    const source = String(text ?? '').trim();
    if (!source) fail('Write a calculation, such as quantity * price.');
    if (source.length > CALCULATED_METRIC_MAX_LENGTH) fail(`A calculation can be at most ${CALCULATED_METRIC_MAX_LENGTH} characters.`);
    const known = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const name of columnList) {
      if (!isCalculationColumnName(name)) continue;
      const lower = name.toLowerCase();
      if (known.has(lower) && known.get(lower) !== name) ambiguous.add(lower);
      known.set(lower, name);
    }
    for (const lower of ambiguous) known.delete(lower);
    if (source.includes(';')) fail('A calculation is one expression; it cannot contain ";".');
    // Name a statement word before any character it brings with it (CASE … > 0).
    const statementWord = [...source.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].map((match) => match[0]).find((word) => STATEMENT_WORDS.has(word.toLowerCase()) && !known.has(word.toLowerCase()));
    if (statementWord) fail(`A calculation cannot contain SQL words such as ${statementWord.toUpperCase()}. Use columns of ${tableLabel}, numbers and + - * /.`);
    const parser = new Parser(tokenize(source, tableLabel), known, tableLabel);
    let tree: Node;
    try {
      tree = parser.parse();
    } catch (error) {
      // A name the table has but a calculation cannot use gets its own reason.
      if (error instanceof CalculationError) {
        const names = [...source.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].map((match) => match[0].toLowerCase());
        const reserved = names.find((name) => columnList.some((column) => column.toLowerCase() === name) && RESERVED_WORDS.has(name));
        if (reserved) fail(`The column "${reserved}" has a name SQL also uses as a word, so ZLens cannot use it in a calculation. Define this metric on a view that renames it.`);
        const twice = names.find((name) => ambiguous.has(name));
        if (twice) fail(`${tableLabel[0]!.toUpperCase()}${tableLabel.slice(1)} has two columns named "${twice}" in different letter case, so the calculation cannot tell them apart.`);
      }
      throw error;
    }
    if (parser.used.length === 0) fail(`A calculation needs at least one column of ${tableLabel}.`);
    const warnings = divides(tree)
      ? ['Dividing two whole-number columns drops the decimals on PostgreSQL, SQL Server, SQLite, Redshift and Trino. Multiply by 1.0 first to keep them, for example quantity * 1.0 / units.']
      : [];
    return { ok: true, sql: render(tree), columns: parser.used, warnings };
  } catch (error) {
    if (error instanceof CalculationError) return { ok: false, message: error.message };
    throw error;
  }
}

export type CalculatedMetricCheck =
  | {
    ok: true;
    aggregation: CalculatedMetricAggregation;
    /** The row-level expression the metric file stores as `sql`. */
    sql: string;
    /** The aggregate the semantic layer compiles, for display: `SUM(quantity * price)`. */
    aggregateSql: string;
    additivity: CalculatedMetricAdditivity;
    columns: string[];
    warnings: string[];
  }
  | { ok: false; message: string };

/** Check an aggregation plus a row-level calculation over one table's columns. */
export function checkCalculatedMetric(input: { aggregation: string; expression: string; columns: Iterable<string>; table?: string }): CalculatedMetricCheck {
  const aggregation = String(input.aggregation ?? '').toLowerCase() as CalculatedMetricAggregation;
  if (!CALCULATED_METRIC_AGGREGATIONS.includes(aggregation)) {
    return { ok: false, message: `A calculation is aggregated with one of: ${CALCULATED_METRIC_AGGREGATIONS.join(', ')}.` };
  }
  const expression = checkMetricExpression(input.expression, input.columns, input.table);
  if (!expression.ok) return expression;
  return {
    ok: true,
    aggregation,
    sql: expression.sql,
    aggregateSql: `${aggregation.toUpperCase()}(${expression.sql})`,
    additivity: calculatedMetricAdditivity(aggregation),
    columns: expression.columns,
    warnings: expression.warnings,
  };
}

/**
 * A column that questions by period can read: a date or time type or, where the catalog gives text or no type (SQLite,
 * files), a name that says it holds dates. The New metric form offers these as the metric's date.
 */
export function isDateColumn(column: { name: string; type?: string }): boolean {
  const type = (column.type ?? '').trim().toLowerCase();
  if (/date|time/.test(type)) return true;
  if (type && !/char|text|string|clob/.test(type)) return false;
  return /(^|_)(date|datetime|timestamp|day)$|^date_|_(at|on)$/i.test(column.name);
}

/** A name SQL reads without quotes. The dimension file stores the date column's name as it stands. */
const PLAIN_COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The date columns New metric offers as a metric's date, in the table's order: date columns whose name SQL reads
 * without quotes (`date` and `invoice_date` are offered; `Order Date` is not). The form chooses the first.
 */
export function metricDateColumns<T extends { name: string; type?: string }>(columns: Iterable<T>): T[] {
  return [...columns].filter((column) => PLAIN_COLUMN_NAME.test(column.name) && isDateColumn(column));
}

/** A dimension already in the semantic layer, as far as finding the one on a column needs it. */
export interface MetricTimeDimensionCandidate {
  name: string;
  table?: string;
  sql?: string;
  expr?: string;
}

/** The time dimension file saved with a metric: the date column, by day, week, month or year. */
export interface MetricTimeDimensionDefinition {
  name: string;
  label: string;
  description: string;
  domain?: string;
  sql: string;
  type: 'date';
  table: string;
  isTimeDimension: true;
}

const unquote = (part: string) => part.trim().replace(/^["`[]|["`\]]$/g, '').toLowerCase();
const relationParts = (relation: string) => relation.split('.').map(unquote).filter(Boolean);

function sameRelation(a: string, b: string): boolean {
  const left = relationParts(a);
  const right = relationParts(b);
  if (!left.length || !right.length) return false;
  const shorter = left.length <= right.length ? left : right;
  const longer = shorter === left ? right : left;
  return shorter.every((part, index) => part === longer[longer.length - shorter.length + index]);
}

/** The column a dimension reads, when it is one column (`invoice_date`, `"INVOICE_DATE"`, `lines.invoice_date`). */
function dimensionColumn(dimension: MetricTimeDimensionCandidate): string | undefined {
  const expression = (dimension.expr ?? dimension.sql ?? '').trim() || dimension.name;
  if (!/^[\w$"`[\]]+(\.[\w$"`[\]]+)*$/.test(expression)) return undefined;
  const parts = relationParts(expression);
  return parts[parts.length - 1];
}

/**
 * The time dimension a metric's date column needs (B6): the table's own dimension on that column when it has one, so a
 * second one is never saved for the same column; otherwise a new one named after the column (or after the table and
 * the column, when another dimension already has that name).
 */
export function metricTimeDimension(input: {
  table: string;
  column: string;
  metric: string;
  domain?: string;
  dimensions: Iterable<MetricTimeDimensionCandidate>;
  /** A name a file already uses, though no dimension in the list has it. */
  nameTaken?: (name: string) => boolean;
}): { existing: string } | { create: MetricTimeDimensionDefinition } {
  const column = unquote(input.column);
  const dimensions = [...input.dimensions];
  const existing = dimensions.find((dimension) => dimension.table && sameRelation(dimension.table, input.table) && dimensionColumn(dimension) === column);
  if (existing) return { existing: existing.name };
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const names = new Set(dimensions.map((dimension) => dimension.name.toLowerCase()));
  const free = (name: string) => !names.has(name) && !input.nameTaken?.(name);
  const base = slug(input.column) || 'date';
  const parts = relationParts(input.table);
  const tableLeaf = slug(parts[parts.length - 1] ?? '');
  let name = free(base) ? base : `${tableLeaf}_${base}`;
  for (let suffix = 2; !free(name); suffix += 1) name = `${tableLeaf}_${base}_${suffix}`;
  const words = base.replace(/_/g, ' ');
  return {
    create: {
      name,
      label: words.charAt(0).toUpperCase() + words.slice(1),
      description: `The date of each row of ${input.table}, saved with the metric ${input.metric} for questions by day, week, month or year.`,
      ...(input.domain ? { domain: input.domain } : {}),
      sql: input.column,
      type: 'date',
      table: input.table,
      isTimeDimension: true,
    },
  };
}
