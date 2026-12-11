/**
 * WHAT THE KEEP-RIGHT CHECK WATCHES IN A CERTIFIED ANSWER.
 *
 * The ZLens app for Snowflake only. A certified answer is approved logic: these tables, these columns, these joins,
 * these filters. The keep-right check (`app_public.keep_right_check` in the app's setup script) re-runs it inside
 * Snowflake and holds it only when that logic breaks. To know what to look at, it needs the answer's SQL read once,
 * here, when ZLens writes the list of certified answers:
 *
 * - the columns it references, per table it reads (a change to a column it does not read never holds it);
 * - each equality join between two tables, per side (table and columns), so the check can tell when a key that was
 *   unique now has duplicates and the join counts rows twice;
 * - whether it uses a relative date (`CURRENT_DATE`, `GETDATE()` and the like): an empty current month is normal;
 * - the latest date it filters up to, with its inputs at their defaults (a year 2024 means up to 2024-12-31), so the
 *   check can tell an answer about a past period from a live one. Only a past period is compared with what the
 *   approver saw, and only as a note: a number that grows or dips never holds an answer.
 *
 * Conservative throughout: when a part of the SQL cannot be read with certainty it is left out, so the check looks at
 * less rather than at the wrong thing. SQL the parser cannot read at all gives `{ parsed: false }`: the check then
 * only notices when the answer stops running.
 */

import nodeSqlParserPkg from 'node-sql-parser';
import { blankSqlStringsAndComments } from './snowflake-verified-queries.js';

const { Parser } = nodeSqlParserPkg;

/** One side of an equality join: a table the answer reads, and the columns it joins on, in order. */
export interface KeepRightJoinSide {
  /** DATABASE.SCHEMA.TABLE as Snowflake names it: unquoted parts upper case, other parts quoted exactly. */
  table: string;
  /** The join columns as Snowflake stores them (unquoted names upper case, quoted names exactly). */
  columns: string[];
  /** The answer also filters this table (WHERE or QUALIFY): a duplicate key outside the filter may not matter. */
  filtered: boolean;
}

export interface KeepRightChecks {
  /** False when the SQL could not be read: only the "stops running" rule applies. */
  parsed: boolean;
  /** For each table it reads (DATABASE.SCHEMA.TABLE), the columns it references there. */
  tables?: Record<string, string[]>;
  /** Equality joins between two of its tables, by side. */
  joins?: Array<{ sides: [KeepRightJoinSide, KeepRightJoinSide] }>;
  /** It uses a relative date (CURRENT_DATE, CURRENT_TIMESTAMP, GETDATE, SYSDATE, NOW and the like). */
  relative?: boolean;
  /** The latest date it filters up to (YYYY-MM-DD), or null when it has no upper date bound. */
  latestDate?: string | null;
}

/** At most this many joins are watched per answer (each costs a key count on the warehouse). */
export const KEEP_RIGHT_MAX_JOINS = 8;
/** At most this many columns are kept per table. */
const MAX_COLUMNS = 200;

const RELATIVE = /\b(CURRENT_DATE|CURRENT_TIMESTAMP|CURRENT_TIME|LOCALTIMESTAMP|LOCALTIME|GETDATE|SYSDATE|SYSTIMESTAMP|NOW)\b/i;
/** Functions whose first argument is a date part (DATEADD(day, ...)), which the parser reads as a column. */
const DATE_PART_FIRST = new Set(['DATEADD', 'DATEDIFF', 'TIMEADD', 'TIMEDIFF', 'TIMESTAMPADD', 'TIMESTAMPDIFF', 'DATE_PART', 'DATE_TRUNC']);
const YEAR_COLUMN = /(^|_)(YEAR|YR)(_|$)/i;
const SIMPLE = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const SIMPLE_UPPER = /^[A-Z_][A-Z0-9_$]*$/;

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** A name part as Snowflake stores it: an unquoted part upper case, a quoted one exactly. */
function storedName(raw: string, quoted: boolean): string {
  return quoted ? raw : raw.toUpperCase();
}

/** A stored name as SQL writes it: bare when Snowflake would fold it to itself, else quoted. */
function sqlPart(stored: string): string {
  return SIMPLE_UPPER.test(stored) ? stored : `"${stored.replace(/"/g, '""')}"`;
}

/** The text of a name node: a plain string, or `{ expr: { value } }` / `{ value }`. */
function nameText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (isNode(value)) {
    if (typeof value.value === 'string') return value.value;
    if (isNode(value.expr) && typeof value.expr.value === 'string') return value.expr.value;
  }
  return undefined;
}

function functionName(node: Node): string | undefined {
  const name = node.name;
  if (typeof name === 'string') return name.toUpperCase();
  if (isNode(name) && Array.isArray(name.name)) {
    const parts = name.name.map((part) => nameText(part)).filter((part): part is string => Boolean(part));
    return parts.at(-1)?.toUpperCase();
  }
  return undefined;
}

function args(node: Node): unknown[] {
  const value = node.args;
  if (isNode(value) && Array.isArray(value.value)) return value.value;
  if (isNode(value) && value.expr) return [value.expr];
  return [];
}

interface Relation {
  /** DATABASE.SCHEMA.TABLE when this is one of the answer's tables; null for a CTE, a subquery or a function. */
  table: string | null;
}

interface Scope {
  /** By alias (or table name when it has none), lower case. */
  aliases: Map<string, Relation>;
  /** The base tables in this scope, in FROM order. */
  order: Array<{ alias: string; table: string }>;
  outputs: Set<string>;
  outer: Scope | null;
}

interface Collected {
  tables: Map<string, Set<string>>;
  joins: Map<string, { sides: [KeepRightJoinSide, KeepRightJoinSide] }>;
  /** The days its date filters end at (each `=`, `<`, `<=`, BETWEEN and IN on a date or a year). */
  uppers: string[];
}

const SELECT_PARTS = ['columns', 'where', 'groupby', 'having', 'qualify', 'orderby', 'window'] as const;

/** The select AST inside a node that holds a nested query (`{ ast }` from the parser), if any. */
function nestedSelect(node: Node): Node | undefined {
  if (node.type === 'select') return node;
  if (isNode(node.ast) && node.ast.type === 'select') return node.ast;
  return undefined;
}

class Reader {
  readonly collected: Collected = { tables: new Map(), joins: new Map(), uppers: [] };

  constructor(private readonly quotedNames: Set<string>, private readonly ctes: Set<string>) {}

  private column(raw: string): string {
    return this.quotedNames.has(raw) && !SIMPLE_UPPER.test(raw) ? raw : raw.toUpperCase();
  }

  private addColumn(table: string, column: string): void {
    const columns = this.collected.tables.get(table) ?? new Set<string>();
    if (columns.size < MAX_COLUMNS) columns.add(column);
    this.collected.tables.set(table, columns);
  }

  /** A FROM item that names one of the answer's tables, as DATABASE.SCHEMA.TABLE; null otherwise. */
  private baseTable(item: Node): string | null {
    const table = nameText(item.table);
    const schema = nameText(item.schema);
    const database = nameText(item.catalog) ?? nameText(item.db);
    if (!table || !schema || !database) return null;
    const surround = isNode(item.surround) ? item.surround : {};
    const part = (raw: string, key: string) => {
      const quoted = surround[key] === '"' || !SIMPLE.test(raw);
      return sqlPart(storedName(raw, quoted));
    };
    return [part(database, 'db'), part(schema, 'schema'), part(table, 'table')].join('.');
  }

  select(node: Node, outer: Scope | null): void {
    if (Array.isArray(node.with)) {
      for (const entry of node.with) {
        if (!isNode(entry)) continue;
        const inner = isNode(entry.stmt) ? nestedSelect(entry.stmt) : undefined;
        if (inner) this.select(inner, null);
      }
    }
    const scope: Scope = { aliases: new Map(), order: [], outputs: new Set(), outer };
    const from = Array.isArray(node.from) ? node.from.filter(isNode) : [];
    for (const item of from) {
      const alias = (nameText(item.as) ?? nameText(item.table))?.toLowerCase();
      const sub = isNode(item.expr) ? nestedSelect(item.expr) : undefined;
      if (sub) this.select(sub, outer);
      const cteRef = !item.schema && !item.db && typeof item.table === 'string' && this.ctes.has(item.table.toLowerCase());
      const table = sub || cteRef ? null : this.baseTable(item);
      if (table) {
        if (!this.collected.tables.has(table)) this.collected.tables.set(table, new Set());
        if (alias) scope.order.push({ alias, table });
      }
      if (alias) scope.aliases.set(alias, { table });
    }
    if (Array.isArray(node.columns)) {
      for (const column of node.columns) {
        const alias = isNode(column) ? nameText(column.as) : undefined;
        if (alias) scope.outputs.add(alias.toLowerCase());
      }
    }

    // The columns it references, and which of its tables it filters.
    const filtered = new Set<string>();
    for (const part of SELECT_PARTS) this.walk(node[part], scope, part === 'where' || part === 'qualify' ? filtered : null);
    for (const item of from) this.walk(item.on, scope, null);

    // Equality joins.
    from.forEach((item, index) => {
      if (index === 0 || typeof item.join !== 'string') return;
      const joined = scope.order.find((entry) => entry.alias === (nameText(item.as) ?? nameText(item.table))?.toLowerCase());
      if (!joined) return;
      const earlier = scope.order.filter((entry) => from.findIndex((other) => (nameText(other.as) ?? nameText(other.table))?.toLowerCase() === entry.alias) < index);
      const pairs = this.joinPairs(item, joined.alias, earlier, scope);
      if (!pairs) return;
      const other = earlier.find((entry) => entry.alias === pairs.otherAlias)!;
      const side = (alias: string, table: string, columns: string[]): KeepRightJoinSide => ({ table, columns, filtered: filtered.has(alias) });
      const sides: [KeepRightJoinSide, KeepRightJoinSide] = [
        side(other.alias, other.table, pairs.otherColumns),
        side(joined.alias, joined.table, pairs.joinedColumns),
      ];
      const key = JSON.stringify(sides);
      if (!this.collected.joins.has(key) && this.collected.joins.size < KEEP_RIGHT_MAX_JOINS) this.collected.joins.set(key, { sides });
    });

    if (isNode(node._next) && node._next.type === 'select') this.select(node._next, outer);
  }

  /** The columns on each side of a join made only of `a.x = b.y` terms (or USING), or null when it is anything else. */
  private joinPairs(item: Node, joinedAlias: string, earlier: Array<{ alias: string; table: string }>, scope: Scope): { otherAlias: string; otherColumns: string[]; joinedColumns: string[] } | null {
    if (Array.isArray(item.using)) {
      if (earlier.length !== 1 || item.using.length === 0) return null;
      const names = item.using.map((entry) => nameText(entry));
      if (names.some((name) => !name)) return null;
      const columns = (names as string[]).map((name) => this.column(name));
      return { otherAlias: earlier[0]!.alias, otherColumns: columns, joinedColumns: columns };
    }
    if (!isNode(item.on)) return null;
    const terms: Node[] = [];
    const split = (expr: unknown): boolean => {
      if (!isNode(expr)) return false;
      if (expr.type === 'binary_expr' && String(expr.operator).toUpperCase() === 'AND') return split(expr.left) && split(expr.right);
      terms.push(expr);
      return true;
    };
    if (!split(item.on) || terms.length === 0) return null;
    let otherAlias: string | undefined;
    const otherColumns: string[] = [];
    const joinedColumns: string[] = [];
    for (const term of terms) {
      if (term.type !== 'binary_expr' || term.operator !== '=' || !isNode(term.left) || !isNode(term.right)) return null;
      const left = this.qualified(term.left, scope);
      const right = this.qualified(term.right, scope);
      if (!left || !right) return null;
      const [mine, theirs] = left.alias === joinedAlias ? [left, right] : right.alias === joinedAlias ? [right, left] : [null, null];
      if (!mine || !theirs || theirs.alias === joinedAlias || !earlier.some((entry) => entry.alias === theirs.alias)) return null;
      if (otherAlias && otherAlias !== theirs.alias) return null;
      otherAlias = theirs.alias;
      joinedColumns.push(mine.column);
      otherColumns.push(theirs.column);
    }
    return otherAlias ? { otherAlias, otherColumns, joinedColumns } : null;
  }

  /** `alias.column` naming one of the scope's own tables. */
  private qualified(node: Node, scope: Scope): { alias: string; column: string } | null {
    if (node.type !== 'column_ref') return null;
    const notations = Array.isArray(node.notations) ? node.notations : [];
    if (notations.some((notation) => notation !== '.')) return null;
    const alias = nameText(node.table)?.toLowerCase();
    const column = nameText(node.column);
    if (!alias || !column || column === '*') return null;
    if (!scope.order.some((entry) => entry.alias === alias)) return null;
    return { alias, column: this.column(column) };
  }

  /** Column references under `value`, attributed to the tables they can name; nested queries get their own scope. */
  private walk(value: unknown, scope: Scope, filtered: Set<string> | null): void {
    if (Array.isArray(value)) {
      for (const entry of value) this.walk(entry, scope, filtered);
      return;
    }
    if (!isNode(value)) return;
    const nested = value.type === 'select' ? value : isNode(value.ast) && value.ast.type === 'select' ? value.ast : undefined;
    if (nested) {
      this.select(nested, scope);
      return;
    }
    if (value.type === 'binary_expr') this.dateBound(value);
    if (value.type === 'function' && DATE_PART_FIRST.has(functionName(value) ?? '')) {
      const [part, ...rest] = args(value);
      if (!(isNode(part) && part.type === 'column_ref' && !part.table)) this.walk(part, scope, filtered);
      this.walk(rest, scope, filtered);
      this.walk(value.over, scope, filtered);
      return;
    }
    if (value.type === 'column_ref') {
      this.reference(value, scope, filtered);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'loc') continue;
      this.walk(child, scope, filtered);
    }
  }

  private reference(node: Node, scope: Scope, filtered: Set<string> | null): void {
    const notations = Array.isArray(node.notations) ? node.notations : [];
    // A path into a VARIANT (v:x) or anything but a plain dotted name: left out.
    if (notations.some((notation) => notation !== '.')) return;
    const raw = nameText(node.column);
    if (!raw || raw === '*') return;
    const column = this.column(raw);
    const qualifier = nameText(node.table)?.toLowerCase();
    if (qualifier) {
      for (let at: Scope | null = scope; at; at = at.outer) {
        const relation = at.aliases.get(qualifier);
        if (!relation) continue;
        if (relation.table) {
          this.addColumn(relation.table, column);
          if (filtered && at === scope) filtered.add(qualifier);
        }
        return;
      }
      return;
    }
    if (scope.outputs.has(raw.toLowerCase())) return;
    // Unqualified: it can only be a column of this scope's own tables. The check compares each table with what it
    // had when the answer was approved, so a table that never had this column is not judged on it.
    for (const entry of scope.order) {
      this.addColumn(entry.table, column);
      if (filtered) filtered.add(entry.alias);
    }
  }

  /** A comparison of a date (or a year) with a literal: an upper or lower bound of the period it reads. */
  private dateBound(node: Node): void {
    const operator = String(node.operator).toUpperCase();
    if (!['=', '<', '<=', '>', '>=', 'BETWEEN', 'IN'].includes(operator)) return;
    const left = node.left;
    const right = node.right;
    if (!isNode(left) || !isNode(right)) return;
    if (operator === 'BETWEEN' || operator === 'IN') {
      if (!hasColumn(left) || right.type !== 'expr_list' || !Array.isArray(right.value)) return;
      const values = right.value.map((entry) => boundOf(left, entry, false)).filter((entry): entry is { day: string } => Boolean(entry));
      if (values.length !== right.value.length || values.length === 0) return;
      this.collected.uppers.push(values.map((entry) => entry.day).sort().at(-1)!);
      return;
    }
    // Which side is the column: `d < '2025-01-01'`, or written the other way round.
    let column = left;
    let literal = right;
    let op = operator;
    if (!hasColumn(left) && hasColumn(right)) {
      column = right;
      literal = left;
      op = ({ '<': '>', '<=': '>=', '>': '<', '>=': '<=' } as Record<string, string>)[operator] ?? operator;
    }
    if (!hasColumn(column) || hasColumn(literal)) return;
    const bound = boundOf(column, literal, op === '<');
    if (!bound) return;
    // Only an end counts: `d >= '2024-01-01'` alone keeps reading new days.
    if (op === '=' || op === '<' || op === '<=') this.collected.uppers.push(bound.day);
  }
}

function hasColumn(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasColumn);
  if (!isNode(value)) return false;
  if (value.type === 'column_ref') return true;
  return Object.entries(value).some(([key, child]) => key !== 'loc' && hasColumn(child));
}

/** A year expression: YEAR(d), EXTRACT(YEAR FROM d), DATE_PART('year', d), or a column named like a year. */
function isYearExpression(node: Node): boolean {
  if (node.type === 'extract' && isNode(node.args)) return String(node.args.field).toUpperCase() === 'YEAR';
  if (node.type === 'function') {
    const name = functionName(node);
    if (name === 'YEAR') return true;
    if (name === 'DATE_PART') {
      const first = args(node)[0];
      const part = isNode(first) ? (nameText(first.column) ?? nameText(first)) : undefined;
      return part?.toUpperCase() === 'YEAR';
    }
    return false;
  }
  if (node.type === 'column_ref') {
    const name = nameText(node.column);
    return Boolean(name && YEAR_COLUMN.test(name));
  }
  return false;
}

const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;

function validDay(text: string): string | undefined {
  const match = DAY_TEXT.exec(text.trim());
  if (!match) return undefined;
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : undefined;
}

/** A date written as a literal: '2024-01-01', DATE '2024-01-01', '2024-01-01'::DATE, TO_DATE('2024-01-01'). */
function dateLiteral(node: Node): string | undefined {
  if (node.type === 'single_quote_string' || node.type === 'date' || node.type === 'timestamp') {
    return typeof node.value === 'string' ? validDay(node.value) : undefined;
  }
  if (node.type === 'cast' && isNode(node.expr)) return dateLiteral(node.expr);
  if (node.type === 'function') {
    const name = functionName(node);
    if (name && /^(TO_DATE|DATE|TO_TIMESTAMP(_NTZ|_LTZ|_TZ)?|TRY_TO_DATE)$/.test(name)) {
      const first = args(node)[0];
      return isNode(first) ? dateLiteral(first) : undefined;
    }
  }
  return undefined;
}

const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The day a literal bounds the period at; `exclusive` for `<`, which ends the day before. */
function boundOf(column: Node, literal: unknown, exclusive: boolean): { day: string } | undefined {
  if (!isNode(literal)) return undefined;
  if (isYearExpression(column)) {
    if (literal.type !== 'number' || typeof literal.value !== 'number' || !Number.isInteger(literal.value)) return undefined;
    const year = literal.value - (exclusive ? 1 : 0);
    return year >= 1000 && year <= 9999 ? { day: `${year}-12-31` } : undefined;
  }
  const day = dateLiteral(literal);
  if (!day) return undefined;
  return { day: exclusive ? dayBefore(day) : day };
}

/** Names written in double quotes anywhere in the SQL's code: such a name keeps its case. */
function quotedNames(code: string): Set<string> {
  const names = new Set<string>();
  for (const match of code.matchAll(/"((?:[^"]|"")+)"/g)) names.add(match[1]!.replace(/""/g, '"'));
  return names;
}

/**
 * What the keep-right check needs from a certified answer's SQL, with its inputs at their defaults. Returns
 * `{ parsed: false }` for SQL the parser cannot read, or that is not one SELECT.
 */
export function keepRightChecks(sql: string): KeepRightChecks {
  const code = blankSqlStringsAndComments(sql);
  const last = code.trimEnd().length - 1;
  const source = (last >= 0 && code[last] === ';' ? sql.slice(0, last) : sql).trim();
  if (!source || blankSqlStringsAndComments(source).includes(';')) return { parsed: false };
  let statements: unknown[];
  try {
    const ast = new Parser().astify(source, { database: 'snowflake' } as never) as unknown;
    statements = Array.isArray(ast) ? ast : [ast];
  } catch {
    return { parsed: false };
  }
  const statement = statements[0];
  if (statements.length !== 1 || !isNode(statement) || statement.type !== 'select') return { parsed: false };
  const masked = blankSqlStringsAndComments(source);
  const ctes = new Set<string>();
  const collectCtes = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(collectCtes); return; }
    if (!isNode(value)) return;
    if (Array.isArray(value.with)) {
      for (const entry of value.with) {
        const name = isNode(entry) ? nameText(entry.name) : undefined;
        if (name) ctes.add(name.toLowerCase());
      }
    }
    for (const [key, child] of Object.entries(value)) if (key !== 'loc') collectCtes(child);
  };
  collectCtes(statement);
  const reader = new Reader(quotedNames(masked), ctes);
  try {
    reader.select(statement, null);
  } catch {
    return { parsed: false };
  }
  const { tables, joins, uppers } = reader.collected;
  const latest = uppers.length ? [...uppers].sort().at(-1)! : null;
  return {
    parsed: true,
    tables: Object.fromEntries([...tables.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([table, columns]) => [table, [...columns].sort()])),
    joins: [...joins.values()],
    relative: RELATIVE.test(masked),
    latestDate: latest,
  };
}
