/**
 * A SNOWFLAKE VERIFIED QUERY, RUN THE WAY CORTEX ANALYST RUNS IT.
 *
 * The ZLens app for Snowflake only: the importer reads a view's verified
 * queries (`DESC SEMANTIC VIEW` rows of kind `AI_VERIFIED_QUERY`) when the
 * app asks for them, and the standard import never does.
 *
 * A verified query's SQL is written over the view's logical tables and
 * columns (`SELECT SUM(line_net_sales) FROM __sales ...`). Cortex Analyst runs
 * it by putting a `WITH __sales AS (SELECT NET_SALES AS line_net_sales, ...
 * FROM <base table>)` in front of it, and leaves the SQL as saved. ZLens
 * builds the same `WITH` from the view's facts and dimensions, so the query
 * runs as their agents run it. Their SQL text is never rewritten.
 *
 * What the wrapper cannot define is named and left out, never guessed: a
 * `SEMANTIC_VIEW(...)` clause, `WITH RECURSIVE`, a logical table that was left
 * out of the import, a column that is not a plain value per row of its table,
 * or anything that is not one read-only query.
 */

/** One verified query of a semantic view, as the importer read it. */
export interface SnowflakeVerifiedQuery {
  /** The entry's name, as Snowflake shows it. */
  name: string;
  /** `"DB"."SCHEMA"."VIEW".NAME`, the id every Snowflake object the importer reads is known by. */
  objectId: string;
  /** `DB.SCHEMA.VIEW`. */
  view: string;
  /** The question it answers, word for word. */
  question: string;
  /** Their SQL, as saved in the view. */
  sql: string;
  /** `VERIFIED_BY`, when set. Free text: a name, not a ZLens sign-off. */
  verifiedBy?: string;
  /** `VERIFIED_AT`, in Unix seconds. */
  verifiedAt?: number;
  /** `ONBOARDING_QUESTION`. */
  onboardingQuestion?: boolean;
  /** Their SQL after the wrapper that defines the logical tables it reads. Absent when it is left out. */
  runnableSql?: string;
  /** The logical tables the wrapper defines, as the view names them. */
  logicalTables?: string[];
  /** Why ZLens cannot run it as Cortex Analyst does. */
  leftOut?: string;
}

/** One logical table, as the wrapper defines it. */
export interface VerifiedQueryWrapperTable {
  /** The logical table's name, as the view names it. */
  name: string;
  /** The base table it reads: database, schema and table, as the view names them. */
  base: string[];
  /** The columns the wrapper defines, in order: a logical name and its SQL over the base table. */
  columns: Array<{ name: string; sql: string }>;
  /** Logical columns of the table the wrapper cannot define, and why (a query that uses one is left out). */
  undefinable: Array<{ name: string; reason: string }>;
}

/** What the wrapper knows of one view. */
export interface VerifiedQueryWrapperModel {
  /** The logical tables the wrapper can define, by the view's name for each (unquoted names are upper case). */
  tables: Map<string, VerifiedQueryWrapperTable>;
  /** Logical tables that were left out of the import, by the view's name for each, with the reason. */
  leftOutTables: Map<string, string>;
}

const SIMPLE_UPPER = /^[A-Z_][A-Z0-9_$]*$/;

/** A name as SQL writes it: an upper-case name unquoted (Snowflake folds it), anything else quoted exactly. */
export function snowflakeSqlName(name: string, lowerCase = false): string {
  if (SIMPLE_UPPER.test(name)) return lowerCase ? name.toLowerCase() : name;
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * The SQL with every string literal and comment blanked out (same length, so
 * positions still line up): what is left is the query's own words and quoted
 * names. Single-quoted strings (with `''` and backslash escapes), `$$` bodies,
 * `--`, `//` and block comments.
 */
export function blankSqlStringsAndComments(sql: string): string {
  const out = sql.split('');
  const blank = (from: number, to: number) => {
    for (let index = from; index < to && index < out.length; index += 1) if (out[index] !== '\n') out[index] = ' ';
  };
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    const next = sql[index + 1];
    if (char === "'") {
      let end = index + 1;
      while (end < sql.length) {
        if (sql[end] === '\\') { end += 2; continue; }
        if (sql[end] === "'") {
          if (sql[end + 1] === "'") { end += 2; continue; }
          break;
        }
        end += 1;
      }
      blank(index, end + 1);
      index = end + 1;
    } else if (char === '$' && next === '$') {
      const close = sql.indexOf('$$', index + 2);
      const end = close < 0 ? sql.length : close + 2;
      blank(index, end);
      index = end;
    } else if ((char === '-' && next === '-') || (char === '/' && next === '/')) {
      const newline = sql.indexOf('\n', index);
      const end = newline < 0 ? sql.length : newline;
      blank(index, end);
      index = end;
    } else if (char === '/' && next === '*') {
      const close = sql.indexOf('*/', index + 2);
      const end = close < 0 ? sql.length : close + 2;
      blank(index, end);
      index = end;
    } else if (char === '"') {
      // A quoted name stays as written; `""` inside it is one quote.
      let end = index + 1;
      while (end < sql.length) {
        if (sql[end] === '"') {
          if (sql[end + 1] === '"') { end += 2; continue; }
          break;
        }
        end += 1;
      }
      index = end + 1;
    } else {
      index += 1;
    }
  }
  return out.join('');
}

/** The index just after a balanced `( ... )` that opens at `open`, or -1. Quoted names may hold parentheses. */
function closeParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      const end = text.indexOf('"', index + 1);
      if (end < 0) return -1;
      index = end;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/** A name at `at` (bare or quoted), as Snowflake resolves it: bare names upper-cased, quoted ones exact. */
function readName(text: string, at: number): { id: string; end: number } | undefined {
  if (text[at] === '"') {
    let end = at + 1;
    let value = '';
    while (end < text.length) {
      if (text[end] === '"') {
        if (text[end + 1] === '"') { value += '"'; end += 2; continue; }
        return { id: value, end: end + 1 };
      }
      value += text[end];
      end += 1;
    }
    return undefined;
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(at));
  return match ? { id: match[0].toUpperCase(), end: at + match[0].length } : undefined;
}

/**
 * The names of the query's own common table expressions (`WITH a AS (...), b AS (...)`), as Snowflake resolves
 * them. Read from the blanked text; stops quietly at anything it does not follow.
 */
function ownCteNames(scan: string, withAt: number): Set<string> {
  const names = new Set<string>();
  let at = withAt + 4;
  const skip = () => { while (at < scan.length && /\s/.test(scan[at]!)) at += 1; };
  for (;;) {
    skip();
    const name = readName(scan, at);
    if (!name) return names;
    at = name.end;
    skip();
    if (scan[at] === '(') {
      const end = closeParen(scan, at);
      if (end < 0) return names;
      at = end;
      skip();
    }
    if (!/^AS\b/i.test(scan.slice(at, at + 3))) return names;
    at += 2;
    skip();
    if (scan[at] !== '(') return names;
    const end = closeParen(scan, at);
    if (end < 0) return names;
    names.add(name.id);
    at = end;
    skip();
    if (scan[at] !== ',') return names;
    at += 1;
  }
}

/**
 * Statement words that change data or objects, and that Snowflake does not take as a plain name: a verified query
 * that uses one after its `WITH` is not a read-only query. (The app's read-only guard checks every run as well.)
 */
const WRITE_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The CTE that stands for a logical table: `__sales` for SALES, as Cortex Analyst writes it; quoted otherwise. */
export function cteName(table: string): string {
  return SIMPLE_UPPER.test(table) ? `__${table.toLowerCase()}` : `"__${table.replace(/"/g, '""')}"`;
}

/**
 * Their SQL inside the wrapper Cortex Analyst puts in front of verified SQL: one
 * `__<logical table> AS (SELECT <expression> AS <logical name>, ... FROM <base table>)`
 * per logical table it reads, then their SQL as saved. A query that starts with
 * its own `WITH` gets one list: the wrapper's tables first, then its own. A
 * logical table name the view does not have is not defined here: the query is
 * kept, and running it shows the error Snowflake gives.
 */
export function wrapVerifiedQuerySql(sql: string, model: VerifiedQueryWrapperModel): { sql: string; tables: string[] } | { leftOut: string } {
  // One semicolon at the end ends the statement; it and a comment after it are not part of the query. (A line
  // comment left at the end would swallow anything a reader puts after the query, such as a closing parenthesis.)
  const blanked = blankSqlStringsAndComments(sql);
  const last = blanked.trimEnd().length - 1;
  const theirs = (last >= 0 && blanked[last] === ';' ? sql.slice(0, last) : sql).replace(/\s+$/, '');
  const scan = blankSqlStringsAndComments(theirs);
  const firstAt = scan.search(/\S/);
  if (firstAt < 0) return { leftOut: 'it has no SQL' };
  if (scan.includes(';')) return { leftOut: 'it is more than one statement' };
  const opening = scan.slice(firstAt);
  const startsWith = /^WITH\b/i.test(opening);
  if (!startsWith && !/^(SELECT\b|\()/i.test(opening)) {
    return { leftOut: `it is not a read-only query (it starts with ${opening.split(/\s+/)[0]!.slice(0, 20).toUpperCase()})` };
  }
  const write = WRITE_WORDS.exec(scan.replace(/"(?:[^"]|"")*"/g, (quoted) => ' '.repeat(quoted.length)));
  if (write) return { leftOut: `it is not a read-only query (it uses ${write[1]!.toUpperCase()})` };
  if (/\bSEMANTIC_VIEW\s*\(/i.test(scan)) return { leftOut: 'it uses a SEMANTIC_VIEW(...) clause, which the wrapper Cortex Analyst runs verified SQL in cannot define' };
  if (startsWith && /^WITH\s+RECURSIVE\b/i.test(opening)) return { leftOut: 'it starts WITH RECURSIVE, which cannot follow the wrapper that defines the logical tables' };

  const own = startsWith ? ownCteNames(scan, firstAt) : new Set<string>();
  // The logical tables it reads, in the order it names them: `__sales` in any case (Snowflake reads __SALES), or
  // `"__SALES"` exactly. A name that is one of its own CTEs is its own.
  const used: string[] = [];
  const reference = /(^|[^A-Za-z0-9_$."])(__[A-Za-z0-9_$]+|"__(?:[^"]|"")+")(?![A-Za-z0-9_$])/g;
  for (const match of scan.matchAll(reference)) {
    const written = match[2]!;
    const id = written.startsWith('"') ? written.slice(1, -1).replace(/""/g, '"') : written.toUpperCase();
    if (own.has(id)) continue;
    const logical = id.slice(2);
    const leftOut = model.leftOutTables.get(logical);
    if (leftOut !== undefined) return { leftOut: `it reads logical table ${logical}, which was left out of the import (${leftOut})` };
    if (model.tables.has(logical) && !used.includes(logical)) used.push(logical);
  }

  // A column the wrapper cannot define is named, never left to fail as if their query were broken.
  for (const key of used) {
    const table = model.tables.get(key)!;
    for (const column of table.undefinable) {
      if (new RegExp(`(^|[^A-Za-z0-9_$])${escapeRegExp(column.name)}(?![A-Za-z0-9_$])`, 'i').test(scan)) {
        return { leftOut: `it uses ${table.name}.${column.name}, which the wrapper cannot define: ${column.reason}` };
      }
    }
    if (table.columns.length === 0) return { leftOut: `logical table ${table.name} has no fact, dimension or key the wrapper can define` };
  }
  if (used.length === 0) return { sql: theirs, tables: [] };

  const definitions = used.map((key) => {
    const table = model.tables.get(key)!;
    const base = table.base.map((part) => snowflakeSqlName(part)).join('.');
    const columns = table.columns.map((column) => {
      const expression = column.sql.trim();
      const alias = snowflakeSqlName(column.name, true);
      return expression.toLowerCase() === alias.toLowerCase() ? `    ${expression}` : `    ${expression} AS ${alias}`;
    });
    return `${cteName(table.name)} AS (\n  SELECT\n${columns.join(',\n')}\n  FROM ${base}\n)`;
  });
  const wrapped = startsWith
    ? `${theirs.slice(0, firstAt)}WITH ${definitions.join(',\n')},${theirs.slice(firstAt + 4)}`
    : `WITH ${definitions.join(',\n')}\n${theirs}`;
  return { sql: wrapped, tables: used.map((key) => model.tables.get(key)!.name) };
}

/** Unix seconds from `VERIFIED_AT` (a number or digits); undefined when it is not one. */
function unixSeconds(value: string | undefined): number | undefined {
  if (value === undefined || !/^\s*\d+(\.\d+)?\s*$/.test(value)) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.floor(seconds) : undefined;
}

/**
 * The view's verified queries, each with the SQL that runs it as Cortex Analyst does, or the reason it is left out.
 * `entries` are the `AI_VERIFIED_QUERY` objects of `DESC SEMANTIC VIEW` (properties QUESTION, SQL, VERIFIED_AT,
 * ONBOARDING_QUESTION and VERIFIED_BY when set).
 */
export function snowflakeVerifiedQueries(
  view: { databaseName: string; schemaName: string; name: string },
  entries: Array<{ name: string; props: Record<string, string> }>,
  model: VerifiedQueryWrapperModel,
): SnowflakeVerifiedQuery[] {
  const fqn = `"${view.databaseName}"."${view.schemaName}"."${view.name}"`;
  return entries.map((entry): SnowflakeVerifiedQuery => {
    const sql = entry.props.SQL ?? '';
    const question = (entry.props.QUESTION ?? '').trim();
    const verifiedAt = unixSeconds(entry.props.VERIFIED_AT);
    const onboarding = entry.props.ONBOARDING_QUESTION;
    const verifiedBy = entry.props.VERIFIED_BY?.trim();
    const base: SnowflakeVerifiedQuery = {
      name: entry.name,
      objectId: `${fqn}.${entry.name}`,
      view: `${view.databaseName}.${view.schemaName}.${view.name}`,
      question,
      sql,
      ...(verifiedBy ? { verifiedBy } : {}),
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
      ...(onboarding !== undefined ? { onboardingQuestion: /^true$/i.test(onboarding.trim()) } : {}),
    };
    if (!sql.trim()) return { ...base, leftOut: 'it has no SQL' };
    if (!question) return { ...base, leftOut: 'it has no question' };
    const wrapped = wrapVerifiedQuerySql(sql, model);
    if ('leftOut' in wrapped) return { ...base, leftOut: wrapped.leftOut };
    return { ...base, runnableSql: wrapped.sql, logicalTables: wrapped.tables };
  });
}
