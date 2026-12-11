/**
 * A CERTIFIED ANSWER, WRITTEN IN A SEMANTIC VIEW'S OWN NAMES.
 *
 * The ZLens app for Snowflake only. A certified answer's SQL reads base tables and their physical columns
 * (`SELECT SUM(NET_SALES) FROM DB.ERP.SALES_LINES`). A Snowflake verified query is written over the view's logical
 * tables and columns (`SELECT SUM(line_net_sales) FROM __sales`), and Cortex Analyst runs it inside a `WITH` that
 * defines each `__<table>` from its base table (snowflake-verified-queries.ts). Sending a certified answer to a view
 * means rewriting it, by name: each base table becomes `__<logical table>`, each physical column the fact or
 * dimension whose expression is that column.
 *
 * The mapping is conservative: a verified query that answers with a different number is worse than none. It reads
 * the SQL with the parser the rest of ZLens uses and refuses, with a reason that names the table or column, whenever
 * it cannot be sure: a table that is not in the view, a join that is not one of the view's relationships, a column
 * the view does not expose as it is, a name that could mean two things, or any part of SQL it does not follow. Only
 * names change: the rest of the text stays as written.
 *
 * Everything the view says is read from its YAML (`SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW`), the same text a send-back
 * script is built from.
 */

import nodeSqlParserPkg from 'node-sql-parser';
import * as yaml from 'js-yaml';
import { blankSqlStringsAndComments, cteName, snowflakeSqlName, type VerifiedQueryWrapperModel, type VerifiedQueryWrapperTable } from './snowflake-verified-queries.js';

const { Parser } = nodeSqlParserPkg;

/** One column of a logical table that the verified-query wrapper defines. */
export interface SemanticViewYamlColumn {
  /** The logical name, as the view names it. */
  name: string;
  kind: 'fact' | 'dimension' | 'time_dimension' | 'key';
  /** Its SQL over the base table, as the view writes it. */
  expr: string;
  /** The physical column it is, when its expression is one column as it is (as Snowflake resolves the name). */
  column?: string;
}

/** One logical table of a semantic view, as its YAML describes it. */
export interface SemanticViewYamlTable {
  name: string;
  base: { database: string; schema: string; table: string };
  /** The columns the wrapper defines: public facts and dimensions that are a value per row, then key columns. */
  columns: SemanticViewYamlColumn[];
}

/** One relationship of a semantic view: `left` many-to-one `right`, on these column pairs. */
export interface SemanticViewYamlRelationship {
  name: string;
  left: string;
  right: string;
  columns: Array<{ left: string; right: string }>;
  /** A range or ASOF join: ZLens maps no join through it. */
  special?: string;
}

export interface SemanticViewYamlModel {
  /** The view's name, as its YAML gives it. */
  name: string;
  tables: SemanticViewYamlTable[];
  relationships: SemanticViewYamlRelationship[];
  /** The same tables, as the verified-query wrapper defines them (wrapVerifiedQuerySql). */
  wrapper: VerifiedQueryWrapperModel;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function asList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
}
const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

const AGGREGATE_CALL = /\b(SUM|AVG|MIN|MAX|COUNT|COUNT_IF|MEDIAN|MODE|STDDEV|STDDEV_POP|STDDEV_SAMP|VARIANCE|VAR_POP|VAR_SAMP|LISTAGG|ARRAY_AGG|APPROX_COUNT_DISTINCT|ANY_VALUE)\s*\(/i;
const WINDOW_CALL = /\bOVER\s*\(/i;
const DOTTED_NAME = /(?:[A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")+")\s*\.\s*(?:[A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")+")/;

/** The one column an expression is, as Snowflake resolves it (bare names upper case, quoted names exact). */
export function plainColumnOf(expression: string): string | undefined {
  const trimmed = expression.trim();
  if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(trimmed)) return trimmed.toUpperCase();
  const quoted = /^"((?:[^"]|"")+)"$/.exec(trimmed);
  return quoted ? quoted[1]!.replace(/""/g, '"') : undefined;
}

/**
 * The view as its YAML describes it: each logical table with its base table and the columns the wrapper defines,
 * and the relationships. Throws when the YAML cannot be read as a semantic view.
 */
export function semanticViewYamlModel(source: string): SemanticViewYamlModel {
  const raw = asRecord(yaml.load(source, { schema: yaml.CORE_SCHEMA }));
  if (!raw) throw new Error('the view\'s YAML is not a mapping');
  const relationships: SemanticViewYamlRelationship[] = asList(raw.relationships).map((relationship) => {
    const columns = asList(relationship.relationship_columns);
    const special = columns.map((column) => text(column.type).toLowerCase()).find((type) => type && type !== 'equality' && type !== 'equal');
    return {
      name: text(relationship.name),
      left: text(relationship.left_table),
      right: text(relationship.right_table),
      columns: columns.map((column) => ({ left: text(column.left_column), right: text(column.right_column) })),
      ...(special || columns.some((column) => !text(column.left_column) || !text(column.right_column)) ? { special: special || 'not a column pair' } : {}),
    };
  });

  const tables: SemanticViewYamlTable[] = [];
  const wrapperTables = new Map<string, VerifiedQueryWrapperTable>();
  const leftOutTables = new Map<string, string>();
  for (const table of asList(raw.tables)) {
    const name = text(table.name);
    if (!name) continue;
    const baseTable = asRecord(table.base_table);
    const base = { database: text(baseTable?.database), schema: text(baseTable?.schema), table: text(baseTable?.table) };
    if (!base.database || !base.schema || !base.table) {
      leftOutTables.set(name, 'its base table is not named in full in the view\'s YAML');
      continue;
    }
    const columns: SemanticViewYamlColumn[] = [];
    const undefinable: VerifiedQueryWrapperTable['undefinable'] = [];
    const taken = new Set<string>();
    const groups: Array<[SemanticViewYamlColumn['kind'], unknown]> = [['fact', table.facts], ['dimension', table.dimensions], ['time_dimension', table.time_dimensions]];
    for (const [kind, list] of groups) {
      for (const item of asList(list)) {
        const columnName = text(item.name);
        if (!columnName) continue;
        const expr = text(item.expr).trim() || columnName;
        const scan = blankSqlStringsAndComments(expr);
        const reason = /^private/i.test(text(item.access_modifier))
          ? 'it is private in the semantic view'
          : text(item.lod_dimension_type) ? 'it is a level-of-detail expression, not a value per row'
            : AGGREGATE_CALL.test(scan) || WINDOW_CALL.test(scan) ? 'it is not a value per row'
              : DOTTED_NAME.test(scan.replace(/'[^']*'/g, '')) ? 'it is built on other facts or dimensions of the view'
                : undefined;
        if (reason) {
          undefinable.push({ name: columnName, reason });
          continue;
        }
        const column = plainColumnOf(expr);
        columns.push({ name: columnName, kind, expr, ...(column ? { column } : {}) });
        taken.add(columnName.toUpperCase());
      }
    }
    // Key columns are defined under their own names, as Cortex Analyst's wrapper reads them.
    const keys: string[] = [];
    const primary = asRecord(table.primary_key);
    for (const column of Array.isArray(primary?.columns) ? primary!.columns : []) keys.push(text(column));
    for (const entry of Array.isArray(table.unique_keys) ? table.unique_keys : []) {
      const list = Array.isArray(entry) ? entry : asRecord(entry)?.columns;
      if (Array.isArray(list)) for (const column of list) keys.push(text(column));
    }
    for (const relationship of relationships) {
      if (relationship.special) continue;
      if (relationship.left === name) keys.push(...relationship.columns.map((pair) => pair.left));
      if (relationship.right === name) keys.push(...relationship.columns.map((pair) => pair.right));
    }
    for (const key of keys) {
      if (!key || taken.has(key.toUpperCase())) continue;
      taken.add(key.toUpperCase());
      columns.push({ name: key, kind: 'key', expr: snowflakeSqlName(key), column: key });
    }
    const stillUndefinable = undefinable.filter((item) => !taken.has(item.name.toUpperCase()));
    tables.push({ name, base, columns });
    wrapperTables.set(name, {
      name,
      base: [base.database, base.schema, base.table],
      columns: columns.map((column) => ({ name: column.name, sql: column.expr })),
      undefinable: stillUndefinable,
    });
  }
  return { name: text(raw.name), tables, relationships, wrapper: { tables: wrapperTables, leftOutTables } };
}

/* ------------------------------------------------------------------------------------------------------------------
 * The mapping.
 * ---------------------------------------------------------------------------------------------------------------- */

export interface MapCertifiedSqlOptions {
  /** `DB.SCHEMA.VIEW`, for the reasons. */
  view: string;
  /** The connection's database and schema: what a table named without them is read from. */
  defaultDatabase?: string;
  defaultSchema?: string;
}

export type MapCertifiedSqlResult =
  | { sql: string; tables: string[] }
  | { refused: string };

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

interface Loc { start: { offset: number }; end: { offset: number } }
interface AstNode { type?: string; loc?: Loc; [key: string]: unknown }

interface NamePart { id: string; raw: string; start: number; end: number }

/** A dotted name read from the text at `at` (stops at `end`): each part as Snowflake resolves it, with its place. */
function readNameChain(source: string, at: number, end: number): NamePart[] {
  const parts: NamePart[] = [];
  let index = at;
  const skip = () => { while (index < end && /\s/.test(source[index]!)) index += 1; };
  skip();
  for (;;) {
    if (source[index] === '"') {
      let close = index + 1;
      let value = '';
      while (close < end) {
        if (source[close] === '"') {
          if (source[close + 1] === '"') { value += '"'; close += 2; continue; }
          break;
        }
        value += source[close];
        close += 1;
      }
      if (close >= end) return parts;
      parts.push({ id: value, raw: source.slice(index, close + 1), start: index, end: close + 1 });
      index = close + 1;
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(source.slice(index, end));
      if (!match) return parts;
      parts.push({ id: match[0].toUpperCase(), raw: match[0], start: index, end: index + match[0].length });
      index += match[0].length;
    }
    const before = index;
    skip();
    if (source[index] !== '.') {
      index = before;
      return parts;
    }
    index += 1;
    skip();
  }
}

/** A logical column name as the mapped SQL writes it: lower case when Snowflake folds it, else quoted. */
const logicalName = (name: string) => snowflakeSqlName(name, true);

const firstLine = (error: unknown) => {
  const line = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.trim();
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
};

/** Date and time parts Snowflake reads as words, not columns, in the first argument of DATEADD and the like. */
const DATE_PARTS = new Set([
  'YEAR', 'YEARS', 'Y', 'YY', 'YYY', 'YYYY', 'YR', 'YRS', 'MONTH', 'MONTHS', 'MM', 'MON', 'MONS', 'DAY', 'DAYS', 'D', 'DD',
  'DAYOFMONTH', 'DAYOFWEEK', 'WEEKDAY', 'DOW', 'DW', 'DAYOFWEEKISO', 'WEEKDAY_ISO', 'DOW_ISO', 'DW_ISO', 'DAYOFYEAR',
  'YEARDAY', 'DOY', 'DY', 'WEEK', 'W', 'WK', 'WEEKOFYEAR', 'WOY', 'WY', 'WEEKISO', 'WEEK_ISO', 'WEEKOFYEARISO',
  'WEEKOFYEAR_ISO', 'QUARTER', 'Q', 'QTR', 'QTRS', 'QUARTERS', 'YEAROFWEEK', 'YEAROFWEEKISO', 'HOUR', 'H', 'HH', 'HR',
  'HOURS', 'HRS', 'MINUTE', 'M', 'MI', 'MIN', 'MINUTES', 'MINS', 'SECOND', 'S', 'SEC', 'SECONDS', 'SECS', 'MILLISECOND',
  'MS', 'MSEC', 'MILLISECONDS', 'MICROSECOND', 'US', 'USEC', 'MICROSECONDS', 'NANOSECOND', 'NS', 'NSEC', 'NANOSEC',
  'NSECOND', 'NANOSECONDS', 'NANOSECS', 'NSECONDS', 'EPOCH_SECOND', 'EPOCH', 'EPOCH_SECONDS', 'EPOCH_MILLISECOND',
  'EPOCH_MILLISECONDS', 'EPOCH_MICROSECOND', 'EPOCH_MICROSECONDS', 'EPOCH_NANOSECOND', 'EPOCH_NANOSECONDS',
  'TIMEZONE_HOUR', 'TZH', 'TIMEZONE_MINUTE', 'TZM',
]);
/** Functions whose argument at that place is a date or time part. */
const DATE_PART_ARGUMENT: Record<string, number> = {
  DATEADD: 0, DATEDIFF: 0, TIMEADD: 0, TIMEDIFF: 0, TIMESTAMPADD: 0, TIMESTAMPDIFF: 0, DATE_PART: 0, DATE_TRUNC: 0, LAST_DAY: 1,
};
const LITERALS = new Set(['number', 'single_quote_string', 'string', 'natural_string', 'bool', 'null', 'hex_string', 'full_hex_string', 'bit_string', 'date', 'time', 'timestamp', 'datetime', 'star']);
/** The words a frame or GROUP BY ALL parses into. */
const ORIGIN_WORDS = /^(all|rows|range|unbounded preceding|unbounded following|current row)$/i;
const JOINS = new Set(['JOIN', 'INNER JOIN', 'LEFT JOIN', 'LEFT OUTER JOIN', 'RIGHT JOIN', 'RIGHT OUTER JOIN', 'FULL JOIN', 'FULL OUTER JOIN']);
/** The parts of a SELECT the mapping follows; any other part that is set is refused. */
const SELECT_KEYS = new Set(['with', 'type', 'options', 'distinct', 'columns', 'into', 'from', 'where', 'groupby', 'having', 'qualify', 'orderby', 'top', 'limit', 'window', 'loc', 'parentheses', '_parentheses']);

interface BaseRelation {
  kind: 'base';
  table: SemanticViewYamlTable;
  /** Its alias as Snowflake resolves it; undefined when it has none. */
  alias?: string;
  /** Database, schema and table as Snowflake resolves them, for a qualifier that names the table. */
  fullName: string[];
  /** How the SQL wrote it, for the reasons. */
  written: string;
}
interface DerivedRelation {
  kind: 'derived';
  /** Its name (a CTE's, or a subquery's alias), as Snowflake resolves it. */
  name: string;
  /** Its columns, upper case; undefined when ZLens cannot list them. */
  outputs?: string[];
}
type Relation = BaseRelation | DerivedRelation;

interface Scope {
  relations: Relation[];
  /** Output names its SELECT list gives, upper case (quoting is not kept by the parser, so compared without case). */
  aliases: Set<string>;
  /**
   * Output names whose SELECT item is one column of a base table, with the view's name for it, upper case: where
   * that name is also the column's own name in the mapped SQL, both readings are the same value.
   */
  aliasTargets: Map<string, { relation: Relation; logical: string }>;
}

interface Context {
  source: string;
  model: SemanticViewYamlModel;
  options: MapCertifiedSqlOptions;
  edits: Array<{ start: number; end: number; text: string }>;
  visited: Set<object>;
  used: Set<string>;
}

type Clause = 'select' | 'where' | 'groupby' | 'having' | 'qualify' | 'orderby' | 'on' | 'window';

interface ExpressionPlace {
  clause: Clause;
  /** In the SELECT list: the alias of the item the expression belongs to, upper case. */
  itemAlias?: string;
  /** The column is the whole SELECT item, with no alias: renaming it keeps its output name with ` AS <name>`. */
  bareItem?: boolean;
  /** The column is the whole SELECT item, with an alias. */
  aliasedColumn?: boolean;
  /** The name is a whole ORDER BY item: a name that is also an output name means the output (standard SQL). */
  orderItem?: boolean;
}

/** Whether output name `name` reads the same value as the column `logical` of `relation` (its item is that column). */
function sameAsAlias(scope: Scope, name: string, relation: Relation, logical: string): boolean {
  const target = scope.aliasTargets.get(upper(name));
  return Boolean(target && target.relation === relation && target.logical === upper(logical));
}

const upper = (value: string) => value.toUpperCase();

/** The logical column a physical column of a base table is: one whose expression is that column as it is. */
function logicalColumnFor(table: SemanticViewYamlTable, physical: string): SemanticViewYamlColumn | undefined {
  const candidates = table.columns.filter((column) => column.column === physical);
  // The same column under its own name first (nothing renamed), else the first in the view's order: every candidate
  // is the same value, so any of them gives the same answer.
  return candidates.find((column) => upper(column.name) === upper(physical)) ?? candidates[0];
}

/** Whether a relation in the mapped SQL has a column of this name (base tables: the columns the wrapper defines). */
function mappedHas(relation: Relation, name: string): boolean {
  const key = upper(name);
  if (relation.kind === 'base') return relation.table.columns.some((column) => upper(column.name) === key);
  return relation.outputs?.includes(key) ?? false;
}

function displayTable(relation: BaseRelation): string {
  return relation.written;
}

/** The name a SELECT item gives its column, upper case, when ZLens can tell it. */
function outputName(item: AstNode): string | undefined {
  if (typeof item.as === 'string' && item.as) return upper(item.as);
  const expr = item.expr as AstNode | undefined;
  if (expr?.type === 'column_ref' && typeof expr.column === 'string' && expr.column !== '*') return upper(expr.column);
  return undefined;
}

function functionName(node: AstNode): string {
  const name = node.name as { name?: Array<{ value?: string }> } | string | undefined;
  if (typeof name === 'string') return upper(name);
  return upper(name?.name?.map((part) => part.value ?? '').join('.') ?? '');
}

/** A query (a SELECT, a CTE's body, a subquery): returns the names of its columns, upper case, when ZLens can list them. */
function mapQuery(node: AstNode, ctx: Context, ctes: Map<string, DerivedRelation>): string[] | undefined {
  ctx.visited.add(node);
  if (node.type !== 'select') refuse('it is not one SELECT query');
  if (node._next || node.set_op) refuse('it combines queries with UNION, INTERSECT or EXCEPT, which ZLens does not map yet');
  for (const [key, value] of Object.entries(node)) {
    if (SELECT_KEYS.has(key) || value === null || value === undefined) continue;
    refuse(`it uses a part of SQL ZLens does not map yet (${key})`);
  }
  if (node.options) refuse('it uses SELECT options ZLens does not map yet');
  if ((node.into as { position?: unknown } | null)?.position) refuse('it is not a read-only query (SELECT INTO)');
  if (node.window) refuse('it names a window (WINDOW ...), which ZLens does not map yet');

  // Its own WITH parts, each visible to the ones after it and to the query.
  const visible = new Map(ctes);
  for (const cte of (node.with as AstNode[] | null) ?? []) {
    ctx.visited.add(cte);
    if (cte.recursive) refuse('it uses WITH RECURSIVE, which cannot follow the wrapper that defines the logical tables');
    const rawName = text((cte.name as { value?: unknown } | undefined)?.value);
    if (!rawName) refuse('one of its WITH parts has no name ZLens can read');
    const name = upper(rawName);
    if (name.startsWith('__')) refuse(`its WITH part ${rawName} is named like a logical table (__...)`);
    if (ctx.model.tables.some((table) => upper(table.base.table) === name || upper(table.name) === name)) {
      refuse(`its WITH part ${rawName} has the name of a table of ${ctx.options.view}, so ZLens cannot tell them apart`);
    }
    const body = (cte.stmt as { ast?: AstNode } | undefined)?.ast;
    if (!body) refuse(`its WITH part ${rawName} is not a query ZLens can read`);
    let outputs = mapQuery(body!, ctx, visible);
    const listed = cte.columns as AstNode[] | null;
    if (Array.isArray(listed) && listed.length) {
      for (const column of listed) ctx.visited.add(column);
      outputs = listed.map((column) => upper(text(column.column)));
    }
    visible.set(name, { kind: 'derived', name, ...(outputs ? { outputs } : {}) });
  }

  // FROM, with each join checked against the view's relationships.
  const scope: Scope = {
    relations: [],
    aliases: new Set(((node.columns as AstNode[] | null) ?? []).map((item) => (typeof item.as === 'string' ? upper(item.as) : '')).filter(Boolean)),
    aliasTargets: new Map(),
  };
  const from = (node.from as AstNode[] | null) ?? [];
  from.forEach((item, index) => {
    ctx.visited.add(item);
    if (item.operator) refuse('it uses PIVOT or UNPIVOT, which ZLens does not map yet');
    if (item.prefix) refuse(`it reads with ${text(item.prefix)}, which ZLens does not map yet`);
    // The parser reads CROSS and NATURAL before JOIN as the table's alias.
    const joinWord = typeof item.as === 'string' ? upper(item.as) : '';
    if (joinWord === 'CROSS' || joinWord === 'NATURAL' || joinWord === 'ASOF') refuse(`it uses ${joinWord} JOIN, which ZLens does not map (only joins through the view's relationships)`);
    const join = typeof item.join === 'string' ? upper(item.join) : undefined;
    if (index > 0 && !join) refuse('it lists tables with commas; ZLens maps joins written with JOIN ... ON only');
    if (join && !JOINS.has(join)) refuse(`it uses ${join}, which ZLens does not map (only joins through the view's relationships)`);
    if (item.using) refuse('it joins with USING; ZLens maps joins written with ON only');
    if (join && !item.on) refuse('one of its joins has no ON condition');

    const relation = relationOf(item, ctx, visible);
    scope.relations.push(relation);
    if (join) checkJoin(item.on as AstNode, scope, ctx);
  });

  // The rest of the query, in the scope of its FROM.
  const outputs: string[] = [];
  let outputsKnown = true;
  for (const item of (node.columns as AstNode[] | null) ?? []) {
    ctx.visited.add(item);
    const expr = item.expr as AstNode | undefined;
    if (expr?.type === 'column_ref' && expr.column === '*') {
      ctx.visited.add(expr);
      const covered = expr.table ? scope.relations.filter((relation) => matchesQualifier(relation, [upper(text(expr.table))])) : scope.relations;
      if (!covered.length || covered.some((relation) => relation.kind === 'base')) {
        refuse('it selects *, and a logical table holds only the columns the view exposes');
      }
      for (const relation of covered as DerivedRelation[]) {
        if (relation.outputs) outputs.push(...relation.outputs);
        else outputsKnown = false;
      }
      continue;
    }
    const alias = typeof item.as === 'string' ? upper(item.as) : undefined;
    const isColumn = expr?.type === 'column_ref';
    walk(expr, ctx, scope, { clause: 'select', ...(alias ? { itemAlias: alias, aliasedColumn: isColumn } : { bareItem: isColumn }) });
    const name = outputName(item);
    if (name) outputs.push(name);
    else outputsKnown = false;
  }
  walk(node.where as AstNode, ctx, scope, { clause: 'where' });
  const groupBy = node.groupby as { columns?: AstNode[] | null; modifiers?: unknown[] } | null;
  if (groupBy) {
    ctx.visited.add(groupBy);
    if (Array.isArray(groupBy.modifiers) && groupBy.modifiers.some(Boolean)) refuse('it groups WITH ROLLUP, CUBE or GROUPING SETS, which ZLens does not map yet');
    for (const column of groupBy.columns ?? []) walk(column, ctx, scope, { clause: 'groupby' });
  }
  walk(node.having as AstNode, ctx, scope, { clause: 'having' });
  walk(node.qualify as AstNode, ctx, scope, { clause: 'qualify' });
  for (const order of (node.orderby as AstNode[] | null) ?? []) {
    ctx.visited.add(order);
    walk(order.expr as AstNode, ctx, scope, { clause: 'orderby', orderItem: (order.expr as AstNode | undefined)?.type === 'column_ref' });
  }
  return outputsKnown ? outputs : undefined;
}

/** What one FROM item is: a base table of the view (renamed to its `__` name), a WITH part, or a subquery. */
function relationOf(item: AstNode, ctx: Context, ctes: Map<string, DerivedRelation>): Relation {
  const loc = item.loc;
  const subquery = (item.expr as { ast?: AstNode } | undefined)?.ast;
  if (subquery) {
    if (typeof item.as !== 'string' || !item.as) refuse('it reads from a subquery with no name');
    const outputs = mapQuery(subquery, ctx, ctes);
    return { kind: 'derived', name: aliasId(item.as as string, loc, ctx.source), ...(outputs ? { outputs } : {}) };
  }
  if (typeof item.table !== 'string' || item.expr) refuse('it reads from something that is not a table, a subquery or one of its own WITH parts');
  if (!loc) refuse('ZLens cannot tell where one of its tables is written');
  const parts = readNameChain(ctx.source, loc!.start.offset, loc!.end.offset);
  if (!parts.length || parts.length > 3 || upper(parts.at(-1)!.raw.replace(/^"|"$/g, '')) !== upper(item.table as string)) {
    refuse(`ZLens cannot read the table name ${text(item.table)} with certainty`);
  }
  const written = parts.map((part) => part.raw).join('.');
  if (parts.length === 1) {
    const cte = ctes.get(parts[0]!.id) ?? ctes.get(upper(parts[0]!.id));
    if (cte) return { ...cte, name: typeof item.as === 'string' && item.as ? aliasId(item.as, loc, ctx.source) : cte.name };
  }
  const ids = parts.map((part) => part.id);
  const database = ids.length === 3 ? ids[0] : ctx.options.defaultDatabase;
  const schema = ids.length >= 2 ? ids[ids.length - 2] : ctx.options.defaultSchema;
  if (!database || !schema) refuse(`it names ${written} without its ${!database ? 'database' : 'schema'}, and ZLens does not know the connection's`);
  const fullName = [database!, schema!, ids.at(-1)!];
  const matches = ctx.model.tables.filter((table) => table.base.database === fullName[0] && table.base.schema === fullName[1] && table.base.table === fullName[2]);
  if (!matches.length) refuse(`it reads ${written}, which is not a table of ${ctx.options.view}`);
  if (matches.length > 1) refuse(`${written} is the base table of more than one logical table in ${ctx.options.view} (${matches.map((table) => table.name).join(', ')})`);
  const table = matches[0]!;
  ctx.edits.push({ start: parts[0]!.start, end: parts.at(-1)!.end, text: cteName(table.name) });
  ctx.used.add(table.name);
  return {
    kind: 'base',
    table,
    ...(typeof item.as === 'string' && item.as ? { alias: aliasId(item.as, loc, ctx.source) } : {}),
    fullName,
    written,
  };
}

/** An alias as Snowflake resolves it: exact when the SQL quotes it, else upper case. */
function aliasId(alias: string, loc: Loc | undefined, source: string): string {
  const written = loc ? source.slice(loc.start.offset, loc.end.offset) : '';
  return written.includes(`"${alias.replace(/"/g, '""')}"`) ? alias : upper(alias);
}

function matchesQualifier(relation: Relation, qualifier: string[]): boolean {
  if (relation.kind === 'derived') return qualifier.length === 1 && (relation.name === qualifier[0] || upper(relation.name) === upper(qualifier[0]!));
  if (relation.alias !== undefined) return qualifier.length === 1 && relation.alias === qualifier[0];
  const tail = relation.fullName.slice(relation.fullName.length - qualifier.length);
  return qualifier.length <= 3 && tail.every((part, index) => part === qualifier[index]);
}

/**
 * A join between two base tables must be one of the view's relationships: its ON is only `a.x = b.y` pairs, and they
 * are exactly the column pairs of a relationship between the two logical tables. A join between two of the query's
 * own parts (WITH parts, subqueries) is its own logic and stays as written. A base table joined to one of its own
 * parts is refused: it does not go through a relationship of the view.
 */
function checkJoin(on: AstNode, scope: Scope, ctx: Context): void {
  const joined = scope.relations.at(-1)!;
  const earlier = scope.relations.slice(0, -1);
  const conjuncts: AstNode[] = [];
  const collect = (node: AstNode) => {
    if (node.type === 'binary_expr' && upper(text(node.operator)) === 'AND') {
      ctx.visited.add(node);
      collect(node.left as AstNode);
      collect(node.right as AstNode);
    } else conjuncts.push(node);
  };
  collect(on);
  const pairs: Array<{ left: { relation: Relation; physical: string; logical?: string }; right: { relation: Relation; physical: string; logical?: string } }> = [];
  if (joined.kind === 'derived' && earlier.every((relation) => relation.kind === 'derived')) {
    walk(on, ctx, scope, { clause: 'on' });
    return;
  }
  for (const conjunct of conjuncts) {
    const left = conjunct.left as AstNode | undefined;
    const right = conjunct.right as AstNode | undefined;
    if (conjunct.type !== 'binary_expr' || conjunct.operator !== '=' || left?.type !== 'column_ref' || right?.type !== 'column_ref') {
      refuse('one of its joins has a condition other than column = column pairs, so it is not one of the view\'s relationships');
    }
    ctx.visited.add(conjunct);
    const a = columnTarget(left!, ctx, scope, { clause: 'on' });
    const b = columnTarget(right!, ctx, scope, { clause: 'on' });
    if (!a || !b) refuse('one of its joins compares something that is not a column of the tables it joins');
    pairs.push({ left: a!, right: b! });
  }
  const otherSides = new Set<Relation>();
  for (const pair of pairs) {
    const sides = [pair.left, pair.right];
    const mine = sides.filter((side) => side.relation === joined);
    if (mine.length !== 1) refuse('one of its join conditions does not compare the joined table with one before it');
    otherSides.add(sides.find((side) => side.relation !== joined)!.relation);
  }
  if (otherSides.size !== 1) refuse('one of its joins compares the joined table with more than one table');
  const other = [...otherSides][0]!;
  // Two of its own WITH parts or subqueries: its own logic, as written.
  if (joined.kind === 'derived' && other.kind === 'derived') return;
  if (joined.kind !== 'base' || other.kind !== 'base') {
    const base = (joined.kind === 'base' ? joined : other) as BaseRelation;
    refuse(`it joins ${displayTable(base)} with one of its own WITH parts or subqueries, not through a relationship of ${ctx.options.view}`);
  }
  const joinedTable = (joined as BaseRelation).table.name;
  const otherTable = (other as BaseRelation).table.name;
  const sameColumn = (name: string, side: { physical: string; logical?: string }) => name === side.physical || (side.logical !== undefined && name === side.logical);
  const found = ctx.model.relationships.find((relationship) => {
    if (relationship.special) return false;
    const forward = relationship.left === otherTable && relationship.right === joinedTable;
    const backward = relationship.left === joinedTable && relationship.right === otherTable;
    if (!forward && !backward) return false;
    if (relationship.columns.length !== pairs.length) return false;
    return pairs.every((pair) => {
      const joinedSide = pair.left.relation === joined ? pair.left : pair.right;
      const otherSide = pair.left.relation === joined ? pair.right : pair.left;
      return relationship.columns.some((columns) => (forward
        ? sameColumn(columns.left, otherSide) && sameColumn(columns.right, joinedSide)
        : sameColumn(columns.left, joinedSide) && sameColumn(columns.right, otherSide)));
    }) && relationship.columns.every((columns) => pairs.some((pair) => {
      const joinedSide = pair.left.relation === joined ? pair.left : pair.right;
      const otherSide = pair.left.relation === joined ? pair.right : pair.left;
      return forward
        ? sameColumn(columns.left, otherSide) && sameColumn(columns.right, joinedSide)
        : sameColumn(columns.left, joinedSide) && sameColumn(columns.right, otherSide);
    }));
  });
  if (!found) {
    const special = ctx.model.relationships.find((relationship) => relationship.special
      && ((relationship.left === otherTable && relationship.right === joinedTable) || (relationship.left === joinedTable && relationship.right === otherTable)));
    refuse(special
      ? `its join of ${otherTable} and ${joinedTable} goes through ${special.name}, a ${special.special} relationship ZLens does not map`
      : `its join of ${displayTable(other as BaseRelation)} and ${displayTable(joined as BaseRelation)} is not a relationship of ${ctx.options.view}`);
  }
}

/** The column a column reference resolves to, renamed in the text when it is a base table's; undefined for a name of the query's own. */
function columnTarget(node: AstNode, ctx: Context, scope: Scope, place: ExpressionPlace): { relation: Relation; physical: string; logical?: string } | undefined {
  ctx.visited.add(node);
  const loc = node.loc;
  if (!loc) refuse('ZLens cannot tell where one of its columns is written');
  const parts = readNameChain(ctx.source, loc!.start.offset, loc!.end.offset);
  const written = text(node.column);
  if (!parts.length || parts.length > 4 || upper(parts.at(-1)!.raw.replace(/^"|"$/g, '').replace(/""/g, '"')) !== upper(written)) {
    refuse(`ZLens cannot read the column ${written || 'name'} with certainty`);
  }
  const column = parts.at(-1)!;
  const qualifier = parts.slice(0, -1);
  const id = column.id;

  let relation: Relation | undefined;
  if (qualifier.length) {
    const matches = scope.relations.filter((candidate) => matchesQualifier(candidate, qualifier.map((part) => part.id)));
    if (matches.length !== 1) refuse(`it uses ${parts.map((part) => part.raw).join('.')}, and ZLens cannot tell which table ${qualifier.map((part) => part.raw).join('.')} is`);
    relation = matches[0];
  } else {
    const holders = scope.relations.filter((candidate) => (candidate.kind === 'base'
      ? candidate.table.columns.some((entry) => entry.column === id)
      : candidate.outputs?.includes(upper(id))));
    const aliasHit = scope.aliases.has(upper(id));
    if (aliasHit && place.orderItem) {
      // `ORDER BY net_sales` after `SUM(NET_SALES) AS net_sales`: the output, as written. In the mapped SQL it must
      // still be only the output (or the same column under the view's name).
      const clash = scope.relations.find((candidate) => mappedHas(candidate, id) && !sameAsAlias(scope, id, candidate, id));
      if (clash) refuse(`it orders by ${column.raw}, which in ${ctx.options.view} would name both a column and one of its answer's columns`);
      return undefined;
    }
    if (holders.length > 1) refuse(`it uses ${column.raw}, which more than one of the tables it reads has, without saying which`);
    if (holders.length === 0) {
      if (aliasHit) {
        // One of its own output names: stays as written. In the mapped SQL it must not also name a column.
        const clash = scope.relations.find((candidate) => candidate.kind === 'base' && mappedHas(candidate, id) && !sameAsAlias(scope, id, candidate, id)) as BaseRelation | undefined;
        if (clash) refuse(`it uses ${column.raw} as the name of one of its answer's columns, and ${clash.table.name} in ${ctx.options.view} has a column of that name, so the name would mean two things`);
        return undefined;
      }
      if (scope.relations.some((candidate) => candidate.kind === 'derived' && !candidate.outputs)) {
        refuse(`ZLens cannot tell which table ${column.raw} comes from`);
      }
      const bases = scope.relations.filter((candidate): candidate is BaseRelation => candidate.kind === 'base');
      if (bases.length === 1 && scope.relations.length === 1) {
        refuse(`it uses ${displayTable(bases[0]!)}.${column.raw}, which no fact or dimension of ${bases[0]!.table.name} in ${ctx.options.view} is as it is`);
      }
      refuse(`it uses ${column.raw}, which is not a fact or dimension of any table it reads in ${ctx.options.view}`);
    }
    relation = holders[0];
    if (aliasHit && relation!.kind === 'base') {
      const logical = logicalColumnFor(relation!.table, id);
      const renamed = !logical || upper(logical.name) !== upper(id);
      // Snowflake reads a name that is both a column and an output name as the column in GROUP BY (documented) and in
      // the SELECT item that gives the output its name. Anywhere else ZLens cannot be sure, so it refuses.
      const asColumn = place.clause === 'groupby' || (place.clause === 'select' && place.itemAlias === upper(id));
      if (renamed && !asColumn) refuse(`it uses ${column.raw} both as a column of ${displayTable(relation as BaseRelation)} and as the name of one of its answer's columns, so ZLens cannot tell which it means`);
    }
  }

  if (relation!.kind === 'derived') {
    // A column of its own WITH part or subquery: stays as written; in the mapped SQL it must still be one name.
    if (!qualifier.length) {
      const clash = scope.relations.find((candidate) => candidate !== relation && mappedHas(candidate, id));
      if (clash) refuse(`it uses ${column.raw}, and after the view's names are put in, more than one of the tables it reads would have it`);
    }
    return { relation: relation!, physical: id };
  }

  const base = relation as BaseRelation;
  const logical = logicalColumnFor(base.table, id);
  if (!logical) refuse(`it uses ${displayTable(base)}.${column.raw}, which no fact or dimension of ${base.table.name} in ${ctx.options.view} is as it is`);
  const mapped = logicalName(logical!.name);
  if (!qualifier.length) {
    // After the rename the name must still read one way: one table has it, and it is not one of the output names
    // (except where Snowflake reads the column: GROUP BY, and the item that gives the output its name).
    const holders = scope.relations.filter((candidate) => mappedHas(candidate, logical!.name));
    if (holders.length !== 1) refuse(`it uses ${column.raw}, and ${logical!.name}, its name in ${ctx.options.view}, would name a column of more than one table it reads`);
    const asColumn = place.clause === 'groupby' || (place.clause === 'select' && place.itemAlias === upper(logical!.name));
    if (scope.aliases.has(upper(logical!.name)) && !asColumn && upper(logical!.name) !== upper(id) && !sameAsAlias(scope, logical!.name, base, logical!.name)) {
      refuse(`it uses ${column.raw}, and ${logical!.name}, its name in ${ctx.options.view}, is also the name of one of its answer's columns, so it would mean two things`);
    }
  }
  // The same name in the view (`REGION` for REGION) stays as written.
  const renamed = logical!.name !== id;
  if (renamed) ctx.edits.push({ start: column.start, end: column.end, text: mapped });
  if (place.clause === 'select' && place.aliasedColumn && place.itemAlias) {
    scope.aliasTargets.set(place.itemAlias, { relation: base, logical: upper(logical!.name) });
  }
  if (qualifier.length && base.alias === undefined) {
    ctx.edits.push({ start: qualifier[0]!.start, end: qualifier.at(-1)!.end, text: cteName(base.table.name) });
  }
  if (place.clause === 'select' && place.bareItem && renamed) {
    // The answer's column keeps its name: `region_name AS region`.
    ctx.edits.push({ start: column.end, end: column.end, text: ` AS ${column.raw}` });
  }
  return { relation: base, physical: id, logical: logical!.name };
}

/** Every expression node: names resolved and renamed; anything ZLens does not follow is refused. */
function walk(node: AstNode | null | undefined, ctx: Context, scope: Scope, place: ExpressionPlace): void {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item as AstNode, ctx, scope, place);
    return;
  }
  if (typeof node !== 'object') return;
  ctx.visited.add(node);
  if ('ast' in node) refuse('it uses a subquery inside an expression, which ZLens does not map yet');
  const type = node.type ?? '';
  if (LITERALS.has(type)) return;
  switch (type) {
    case 'column_ref':
      if (node.column === '*') refuse('it selects *, and a logical table holds only the columns the view exposes');
      columnTarget(node, ctx, scope, place);
      return;
    case 'double_quote_string': {
      // The parser reads a lone quoted name as text. In ORDER BY it may be one of the output names; anywhere else
      // ZLens cannot tell which column it is.
      const value = text(node.value);
      if (place.clause === 'orderby' && scope.aliases.has(upper(value))) {
        if (scope.relations.some((relation) => mappedHas(relation, value) && !sameAsAlias(scope, value, relation, value))) refuse(`it orders by "${value}", which would name both a column and one of its answer's columns`);
        return;
      }
      return refuse(`it writes "${value}" where ZLens cannot tell which column it is`);
    }
    case 'param':
    case 'var':
      return refuse('it takes a value at run time (a bind variable), which a verified query cannot');
    case 'default':
      return refuse(`it uses ${text(node.value) ? `"${text(node.value).slice(0, 40)}"` : 'an expression'}, which ZLens cannot read with certainty`);
    case 'origin':
      if (!ORIGIN_WORDS.test(text(node.value))) refuse(`it uses ${text(node.value) || 'a word'} where ZLens expects a value`);
      return;
    case 'binary_expr':
      walk(node.left as AstNode, ctx, scope, place);
      walk(node.right as AstNode, ctx, scope, place);
      return;
    case 'unary_expr':
      walk(node.expr as AstNode, ctx, scope, place);
      return;
    case 'expr_list':
      walk(node.value as AstNode, ctx, scope, place);
      return;
    case 'cast':
      walk(node.expr as AstNode, ctx, scope, place);
      return;
    case 'interval':
      walk(node.expr as AstNode, ctx, scope, place);
      return;
    case 'extract':
      walk((node.args as AstNode | undefined)?.source as AstNode, ctx, scope, place);
      return;
    case 'case':
      walk(node.expr as AstNode, ctx, scope, place);
      for (const arm of (node.args as AstNode[] | undefined) ?? []) {
        ctx.visited.add(arm);
        walk(arm.cond as AstNode, ctx, scope, place);
        walk(arm.result as AstNode, ctx, scope, place);
      }
      return;
    case 'function': {
      const name = functionName(node);
      const args = node.args as AstNode | undefined;
      const values = (args?.value as AstNode[] | undefined) ?? [];
      if (args) ctx.visited.add(args);
      const partAt = DATE_PART_ARGUMENT[name];
      values.forEach((value, index) => {
        if (index === partAt && value?.type === 'column_ref' && !value.table && DATE_PARTS.has(upper(text(value.column)))) {
          ctx.visited.add(value);
          return;
        }
        walk(value, ctx, scope, place);
      });
      if (args && args.type !== 'expr_list') refuse(`it calls ${name || 'a function'} in a form ZLens does not map yet`);
      walkWindow(node.over as AstNode, ctx, scope, place);
      return;
    }
    case 'aggr_func': {
      const args = node.args as AstNode | undefined;
      if (args) {
        ctx.visited.add(args);
        walk(args.expr as AstNode, ctx, scope, place);
        for (const order of (args.orderby as AstNode[] | null | undefined) ?? []) {
          ctx.visited.add(order);
          walk(order.expr as AstNode, ctx, scope, place);
        }
        const separator = args.separator as { delimiter?: AstNode } | null | undefined;
        if (separator?.delimiter) walk(separator.delimiter, ctx, scope, place);
      }
      walkWindow(node.over as AstNode, ctx, scope, place);
      return;
    }
    case 'window_func':
      walk((node.args as AstNode | undefined)?.value as AstNode, ctx, scope, place);
      walkWindow(node.over as AstNode, ctx, scope, place);
      return;
    default:
      refuse(`it uses ${type ? `${type.replace(/_/g, ' ')}` : 'an expression'}, which ZLens does not map yet`);
  }
}

function walkWindow(over: AstNode | null | undefined, ctx: Context, scope: Scope, place: ExpressionPlace): void {
  if (!over) return;
  ctx.visited.add(over);
  const specification = (over.as_window_specification as { window_specification?: AstNode } | string | undefined);
  if (typeof specification !== 'object' || !specification?.window_specification) refuse('it uses a named window, which ZLens does not map yet');
  const spec = (specification as { window_specification: AstNode }).window_specification;
  ctx.visited.add(spec);
  const inner: ExpressionPlace = { clause: 'window', ...(place.itemAlias ? { itemAlias: place.itemAlias } : {}) };
  for (const item of (spec.partitionby as AstNode[] | null) ?? []) {
    ctx.visited.add(item);
    walk(item.expr as AstNode, ctx, scope, inner);
  }
  for (const item of (spec.orderby as AstNode[] | null) ?? []) {
    ctx.visited.add(item);
    walk(item.expr as AstNode, ctx, scope, inner);
  }
  walk(spec.window_frame_clause as AstNode, ctx, scope, inner);
}

/** Every column reference and quoted name in the tree, to check that the walk saw them all. */
function namesIn(node: unknown, found: AstNode[], seen = new Set<unknown>()): AstNode[] {
  if (!node || typeof node !== 'object' || seen.has(node)) return found;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) namesIn(item, found, seen);
    return found;
  }
  const record = node as AstNode;
  if (record.type === 'column_ref' || record.type === 'double_quote_string' || record.type === 'param' || record.type === 'var') found.push(record);
  for (const [key, value] of Object.entries(record)) {
    if (key === 'loc') continue;
    namesIn(value, found, seen);
  }
  return found;
}

/** The SQL without one semicolon at its end (and a comment after it). */
function withoutFinalSemicolon(sql: string): string {
  const blanked = blankSqlStringsAndComments(sql);
  const last = blanked.trimEnd().length - 1;
  return (last >= 0 && blanked[last] === ';' ? sql.slice(0, last) : sql).trimEnd();
}

function parse(sql: string): AstNode[] {
  const parser = new Parser();
  const ast = parser.astify(sql, { database: 'snowflake', parseOptions: { includeLocations: true } } as never) as unknown;
  return (Array.isArray(ast) ? ast : [ast]) as AstNode[];
}

/**
 * A certified answer's SQL in a semantic view's own names: each base table as `__<logical table>`, each physical
 * column as the fact or dimension whose expression is that column. Refused, with the reason, whenever ZLens cannot be
 * sure: a table outside the view, a join that is not one of its relationships, a column it does not expose as it is,
 * a name that could mean two things, or SQL the mapping does not follow.
 */
export function mapCertifiedSqlToView(sql: string, model: SemanticViewYamlModel, options: MapCertifiedSqlOptions): MapCertifiedSqlResult {
  const source = withoutFinalSemicolon(sql);
  if (!source.trim()) return { refused: 'it has no SQL' };
  if (blankSqlStringsAndComments(source).includes(';')) return { refused: 'it is more than one statement' };
  let statements: AstNode[];
  try {
    statements = parse(source);
  } catch (error) {
    return { refused: `ZLens cannot read its SQL with certainty (${firstLine(error)})` };
  }
  if (statements.length !== 1) return { refused: 'it is more than one statement' };
  const ctx: Context = { source, model, options, edits: [], visited: new Set(), used: new Set() };
  try {
    mapQuery(statements[0]!, ctx, new Map());
    // Every column the parser found was resolved by the walk: a part of SQL the walk does not follow cannot hide one.
    const missed = namesIn(statements[0], []).filter((node) => !ctx.visited.has(node));
    if (missed.length) {
      const first = missed[0]!;
      refuse(first.type === 'param' || first.type === 'var'
        ? 'it takes a value at run time (a bind variable), which a verified query cannot'
        : `it uses ${text(first.column ?? first.value) || 'a name'} where ZLens cannot map it with certainty`);
    }
  } catch (error) {
    if (error instanceof Refusal) return { refused: error.message };
    return { refused: `ZLens cannot map it with certainty (${firstLine(error)})` };
  }
  // Only names change: each edit replaces a name the parser placed, and none overlaps another.
  const edits = [...ctx.edits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 1; index < edits.length; index += 1) {
    if (edits[index]!.start < edits[index - 1]!.end) return { refused: 'ZLens cannot map it with certainty (two of its names overlap)' };
  }
  let mapped = source;
  for (const edit of [...edits].reverse()) mapped = `${mapped.slice(0, edit.start)}${edit.text}${mapped.slice(edit.end)}`;
  try {
    const again = parse(mapped);
    if (again.length !== 1 || again[0]!.type !== 'select') throw new Error('not one SELECT');
  } catch (error) {
    return { refused: `ZLens cannot map it with certainty (the mapped SQL does not read back: ${firstLine(error)})` };
  }
  return { sql: mapped, tables: model.tables.filter((table) => ctx.used.has(table.name)).map((table) => table.name) };
}

/* ------------------------------------------------------------------------------------------------------------------
 * The Certified line as a column of a verified query (D18 a).
 * ---------------------------------------------------------------------------------------------------------------- */

/** The name of the column that carries the Certified line in a verified query ZLens sends. */
export const CERTIFIED_LINE_COLUMN = 'certified';

export type CertifiedLineColumnResult = { sql: string } | { leftOut: string };

/** The words that end a SELECT list, at the query's own level. GROUP and ORDER count only before BY. */
const LIST_END_WORDS = new Set(['FROM', 'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'WINDOW', 'INTO', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS']);
const SET_WORDS = new Set(['UNION', 'INTERSECT', 'EXCEPT', 'MINUS']);

/**
 * The SQL with each string and each quoted name written over with `#`, and each comment with spaces (line ends kept),
 * so the code's own words, parentheses and last character can be found by position.
 */
function codeMask(sql: string): string {
  const out = sql.split('');
  const fill = (from: number, to: number, char: string) => {
    for (let index = from; index < to && index < out.length; index += 1) if (out[index] !== '\n' || char === '#') out[index] = char;
  };
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    const next = sql[index + 1];
    let end: number;
    if (char === "'") {
      end = index + 1;
      while (end < sql.length) {
        if (sql[end] === '\\') { end += 2; continue; }
        if (sql[end] === "'") {
          if (sql[end + 1] === "'") { end += 2; continue; }
          break;
        }
        end += 1;
      }
      fill(index, end + 1, '#');
      index = end + 1;
    } else if (char === '"') {
      end = index + 1;
      while (end < sql.length) {
        if (sql[end] === '"') {
          if (sql[end + 1] === '"') { end += 2; continue; }
          break;
        }
        end += 1;
      }
      fill(index, end + 1, '#');
      index = end + 1;
    } else if (char === '$' && next === '$') {
      const close = sql.indexOf('$$', index + 2);
      end = close < 0 ? sql.length : close + 2;
      fill(index, end, '#');
      index = end;
    } else if ((char === '-' && next === '-') || (char === '/' && next === '/')) {
      const newline = sql.indexOf('\n', index);
      end = newline < 0 ? sql.length : newline;
      fill(index, end, ' ');
      index = end;
    } else if (char === '/' && next === '*') {
      const close = sql.indexOf('*/', index + 2);
      end = close < 0 ? sql.length : close + 2;
      fill(index, end, ' ');
      index = end;
    } else {
      index += 1;
    }
  }
  return out.join('');
}

/** A Snowflake single-quoted string: a backslash and a single quote each doubled. */
function sqlTextLiteral(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * The parser's tree without its places in the text and without the lists of every table and column it saw (the parser
 * keeps those for the whole statement, also inside a subquery's node), to compare two trees whose text differs in one
 * place only.
 */
const PARSER_NOTES = new Set(['loc', 'tableList', 'columnList']);
function withoutPlaces(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutPlaces);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) if (!PARSER_NOTES.has(key)) out[key] = withoutPlaces(value);
  return out;
}

/**
 * A verified query's SQL with the Certified line as one more column: a constant at the end of its outer SELECT list,
 * `..., 'Certified: ...' AS certified`. Agents that answer from the verified query then see the line in the result and
 * can give it word for word (live check, 11 Dec 2026: 3 of 3; a line in the view's instructions was not given).
 *
 * Nothing else changes. The SQL is not wrapped in a subquery or a WITH, which could lose a top-level ORDER BY. The new
 * SQL and the old one are both read with the parser, and the column is kept only when the new one is the old one with
 * that one item at the end of its outer SELECT list. Otherwise the reason is returned, and the SQL goes as it is: a
 * top-level UNION, INTERSECT or EXCEPT, an outer query in parentheses, GROUP BY ALL, an answer with a column named
 * certified already, or a shape ZLens cannot read with certainty.
 */
export function addCertifiedLineColumn(sql: string, line: string): CertifiedLineColumnResult {
  const source = withoutFinalSemicolon(sql);
  if (!source.trim()) return { leftOut: 'it has no SQL' };
  const unsure = { leftOut: 'ZLens cannot find its outer SELECT list with certainty' };
  // Strings and quoted names as #, comments as spaces: a word inside a string, a name or a comment is never a keyword.
  const scan = codeMask(source);
  if (scan.includes(';')) return { leftOut: 'it is more than one statement' };

  // The words at the query's own level (outside any parentheses), with where each starts and ends.
  const words: Array<{ word: string; start: number; end: number }> = [];
  let depth = 0;
  for (let index = 0; index < scan.length; index += 1) {
    const char = scan[index]!;
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return unsure;
    } else if (depth === 0 && /[A-Za-z_]/.test(char) && !/[A-Za-z0-9_$.]/.test(scan[index - 1] ?? ' ')) {
      let end = index + 1;
      while (end < scan.length && /[A-Za-z0-9_$]/.test(scan[end]!)) end += 1;
      words.push({ word: scan.slice(index, end).toUpperCase(), start: index, end });
      index = end - 1;
    }
  }
  if (depth !== 0) return unsure;
  if (words.some((entry) => SET_WORDS.has(entry.word))) return { leftOut: 'it combines queries with UNION, INTERSECT or EXCEPT' };
  const first = scan.search(/\S/);
  if (scan[first] === '(') return { leftOut: 'its outer query is in parentheses' };
  const opening = words[0];
  if (!opening || opening.start !== first || (opening.word !== 'SELECT' && opening.word !== 'WITH')) return unsure;
  // After a WITH, its parts are in parentheses: the first SELECT at this level is the outer query's.
  const selectAt = words.findIndex((entry) => entry.word === 'SELECT');
  if (selectAt < 0) return unsure;
  const listStart = words[selectAt]!.end;
  const ender = words.slice(selectAt + 1).find((entry, index, rest) => LIST_END_WORDS.has(entry.word)
    && ((entry.word !== 'GROUP' && entry.word !== 'ORDER') || rest[index + 1]?.word === 'BY'));
  const listEnd = ender ? ender.start : scan.length;
  // GROUP BY ALL groups by each item that is not an aggregate, so it would group by the new column too.
  const outer = words.slice(selectAt + 1);
  if (outer.some((entry, index) => entry.word === 'GROUP' && outer[index + 1]?.word === 'BY' && outer[index + 2]?.word === 'ALL')) {
    return { leftOut: 'it groups BY ALL, which would group by the new column too' };
  }
  // After the list's last character of code: a comment or line end that follows it stays where it is.
  const at = scan.slice(0, listEnd).trimEnd().length;
  if (at <= listStart) return unsure;
  if (/(^|[^A-Za-z0-9_$])"?certified"?(?![A-Za-z0-9_$])/i.test(blankSqlStringsAndComments(source).slice(listStart, listEnd))) {
    return { leftOut: `its answer already has a column named ${CERTIFIED_LINE_COLUMN}` };
  }
  const literal = sqlTextLiteral(line);
  const added = `${source.slice(0, at)}, ${literal} AS ${CERTIFIED_LINE_COLUMN}${source.slice(at)}`;

  // The proof: read both; the new one must be the old one with this one item at the end of its outer SELECT list.
  let before: AstNode[];
  let after: AstNode[];
  try {
    before = parse(source);
    after = parse(added);
  } catch {
    return unsure;
  }
  if (before.length !== 1 || after.length !== 1) return { leftOut: 'it is more than one statement' };
  const [old, now] = [before[0]!, after[0]!];
  if (old.type !== 'select' || now.type !== 'select' || old._next || old.set_op || now._next || now.set_op) return unsure;
  const oldColumns = old.columns as AstNode[] | null;
  const newColumns = now.columns as AstNode[] | null;
  if (!Array.isArray(oldColumns) || !Array.isArray(newColumns) || newColumns.length !== oldColumns.length + 1) return unsure;
  const item = newColumns.at(-1)!;
  const expr = item.expr as AstNode | undefined;
  if (typeof item.as !== 'string' || item.as.toLowerCase() !== CERTIFIED_LINE_COLUMN || expr?.type !== 'single_quote_string' || expr.value !== literal.slice(1, -1)) return unsure;
  if (JSON.stringify(withoutPlaces(old)) !== JSON.stringify(withoutPlaces({ ...now, columns: newColumns.slice(0, -1) }))) return unsure;
  return { sql: added };
}
