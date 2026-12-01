/**
 * The output columns of a statement's outer SELECT, as the SQL wrote them.
 *
 * An App page filter on a Saved query tile wraps the query's result:
 * `SELECT * FROM (<query>) _dql_filter WHERE _dql_filter.<column> = $1`. The
 * wrapper must name the column the way the result does. A Power BI draft
 * selects `NATION AS "Nation"`: on Snowflake (and Postgres) a quoted alias is
 * case-sensitive, so an unquoted `_dql_filter.NATION` is an invalid identifier
 * (new-user test V18 p8, item 1). DuckDB folds every identifier, so the bug
 * never showed locally.
 *
 * The dialect parser drops how an alias was quoted, so this reads the outer
 * select list token by token: strings, comments and quoted identifiers are
 * respected, and anything it cannot read for sure is reported as unknown
 * rather than guessed.
 */

export interface SqlOutputColumn {
  /** The column's name with any quotes removed: `Nation` for `"Nation"`. */
  name: string;
  /** True when the SQL wrote the name quoted, so its case is significant. */
  quoted: boolean;
  /** The name exactly as written in the SQL, quotes included: `"Nation"`, `region`. */
  written: string;
  /** For `NATION AS "Nation"` or `t.nation`, the source column it reads: `NATION`. */
  source?: string;
}

export interface SqlOutputColumns {
  columns: SqlOutputColumn[];
  /** False when the list has a `*` or an output whose name could not be read. */
  complete: boolean;
}

type TokenKind = 'word' | 'quoted' | 'string' | 'number' | 'param' | 'punct';

interface Token {
  kind: TokenKind;
  text: string;
  /** For a quoted identifier, its name without quotes. */
  value?: string;
  depth: number;
}

/** Words that end an expression rather than name an output (`CASE … END`, `INTERVAL '1' DAY`). */
const NOT_AN_ALIAS = new Set([
  'end', 'null', 'true', 'false', 'and', 'or', 'not', 'is', 'in', 'like', 'ilike', 'between', 'then', 'else', 'when',
  'case', 'distinct', 'all', 'as', 'asc', 'desc', 'over', 'filter', 'within', 'year', 'quarter', 'month', 'week',
  'day', 'hour', 'minute', 'second', 'from', 'where', 'select', 'by', 'escape', 'collate', 'exclude', 'replace',
  'rename', 'similar', 'to', 'at', 'zone', 'interval',
]);

/** Words that are a value, not a column, when they stand alone in the list. */
const LITERAL_WORDS = new Set(['null', 'true', 'false', 'current_date', 'current_time', 'current_timestamp', 'localtime', 'localtimestamp', 'current_user']);

/** Keywords that end the select list when the statement has no FROM. */
const SELECT_LIST_END = new Set(['from', 'where', 'group', 'having', 'qualify', 'window', 'order', 'limit', 'offset', 'fetch', 'union', 'intersect', 'except', 'minus', 'into']);

function tokenize(sql: string): Token[] | null {
  const tokens: Token[] = [];
  let depth = 0;
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2);
      if (end === -1) return null;
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      let cursor = index + 1;
      let value = '';
      let closed = false;
      while (cursor < sql.length) {
        const next = sql[cursor]!;
        if (next === char) {
          if (sql[cursor + 1] === char) { value += char; cursor += 2; continue; }
          closed = true;
          break;
        }
        if (char === "'" && next === '\\' && cursor + 1 < sql.length) { value += sql[cursor + 1]; cursor += 2; continue; }
        value += next;
        cursor += 1;
      }
      if (!closed) return null;
      tokens.push({ kind: char === "'" ? 'string' : 'quoted', text: sql.slice(index, cursor + 1), value, depth });
      index = cursor + 1;
      continue;
    }
    if (char === '$' && sql[index + 1] === '{') {
      const end = sql.indexOf('}', index + 2);
      if (end === -1) return null;
      tokens.push({ kind: 'param', text: sql.slice(index, end + 1), depth });
      index = end + 1;
      continue;
    }
    if (char === '$' && /\d/.test(sql[index + 1] ?? '')) {
      let cursor = index + 1;
      while (cursor < sql.length && /\d/.test(sql[cursor]!)) cursor += 1;
      tokens.push({ kind: 'param', text: sql.slice(index, cursor), depth });
      index = cursor;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let cursor = index + 1;
      while (cursor < sql.length && /[A-Za-z0-9_$]/.test(sql[cursor]!)) cursor += 1;
      tokens.push({ kind: 'word', text: sql.slice(index, cursor), depth });
      index = cursor;
      continue;
    }
    if (/\d/.test(char) || (char === '.' && /\d/.test(sql[index + 1] ?? ''))) {
      let cursor = index + 1;
      while (cursor < sql.length && /[0-9.eE]/.test(sql[cursor]!)) cursor += 1;
      tokens.push({ kind: 'number', text: sql.slice(index, cursor), depth });
      index = cursor;
      continue;
    }
    if (char === ':' && sql[index + 1] === ':') {
      tokens.push({ kind: 'punct', text: '::', depth });
      index += 2;
      continue;
    }
    if (char === '(') {
      tokens.push({ kind: 'punct', text: char, depth });
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      tokens.push({ kind: 'punct', text: char, depth });
      index += 1;
      continue;
    }
    tokens.push({ kind: 'punct', text: char, depth });
    index += 1;
  }
  return tokens;
}

const isWord = (token: Token | undefined, word: string) => token?.kind === 'word' && token.text.toLowerCase() === word;
const isName = (token: Token | undefined) => token?.kind === 'word' || token?.kind === 'quoted';

function nameOf(token: Token): Pick<SqlOutputColumn, 'name' | 'quoted' | 'written'> {
  return token.kind === 'quoted'
    ? { name: token.value ?? '', quoted: true, written: token.text }
    : { name: token.text, quoted: false, written: token.text };
}

/** `a`, `t.a`, `"T"."A"`: a bare (optionally qualified) column reference. */
function columnReference(tokens: Token[]): Token | undefined {
  if (tokens.length === 0 || tokens.length % 2 === 0) return undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (index % 2 === 0 ? !isName(token) : token.text !== '.') return undefined;
  }
  const last = tokens[tokens.length - 1]!;
  if (last.kind === 'word' && LITERAL_WORDS.has(last.text.toLowerCase()) && tokens.length === 1) return undefined;
  return last;
}

function outputColumn(item: Token[]): SqlOutputColumn | 'star' | undefined {
  if (item.length === 0) return undefined;
  // `*`, `t.*`, `* EXCLUDE (…)`: the names come from the source, not the SQL.
  if (item[0]!.text === '*' || (isName(item[0]) && item[1]?.text === '.' && item[2]?.text === '*')) return 'star';
  const reference = columnReference(item);
  if (reference) {
    return { ...nameOf(reference), source: reference.kind === 'quoted' ? reference.value : reference.text };
  }
  const last = item[item.length - 1]!;
  const before = item[item.length - 2];
  let expression: Token[] | undefined;
  if (isName(last) && isWord(before, 'as')) {
    expression = item.slice(0, -2);
  } else if (
    isName(last)
    && !(last.kind === 'word' && NOT_AN_ALIAS.has(last.text.toLowerCase()))
    && before
    && (before.text === ')' || before.kind === 'quoted' || before.kind === 'number' || before.kind === 'string'
      || (before.kind === 'word' && !NOT_AN_ALIAS.has(before.text.toLowerCase())))
  ) {
    // An alias written without AS: `SUM(x) total`, `nation n`.
    expression = item.slice(0, -1);
  }
  if (!expression || expression.length === 0) return undefined;
  const source = columnReference(expression);
  return {
    ...nameOf(last),
    ...(source ? { source: source.kind === 'quoted' ? source.value : source.text } : {}),
  };
}

/**
 * The outer SELECT's output columns, or null when the statement is not one
 * readable SELECT (or WITH … SELECT).
 */
export function sqlOutputColumns(sql: string): SqlOutputColumns | null {
  const tokens = tokenize(sql.trim().replace(/;\s*$/, ''));
  if (!tokens || tokens.length === 0) return null;
  if (!isWord(tokens[0], 'select') && !isWord(tokens[0], 'with')) return null;
  const selectAt = tokens.findIndex((token) => token.depth === 0 && isWord(token, 'select'));
  if (selectAt < 0) return null;
  let start = selectAt + 1;
  if (isWord(tokens[start], 'distinct') || isWord(tokens[start], 'all')) {
    start += 1;
    if (isWord(tokens[start], 'on') && tokens[start + 1]?.text === '(') {
      const close = tokens.findIndex((token, index) => index > start + 1 && token.text === ')' && token.depth === 0);
      if (close < 0) return null;
      start = close + 1;
    }
  }
  if (isWord(tokens[start], 'top') && tokens[start + 1]?.kind === 'number') start += 2;
  let end = tokens.length;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.depth === 0 && token.kind === 'word' && SELECT_LIST_END.has(token.text.toLowerCase())) { end = index; break; }
  }
  const items: Token[][] = [[]];
  for (const token of tokens.slice(start, end)) {
    if (token.depth === 0 && token.text === ',') items.push([]);
    else items[items.length - 1]!.push(token);
  }
  const columns: SqlOutputColumn[] = [];
  let complete = true;
  for (const item of items) {
    const column = outputColumn(item);
    if (column === 'star' || column === undefined) {
      complete = false;
      continue;
    }
    columns.push(column);
  }
  return { columns, complete: complete && columns.length > 0 };
}

export type SqlOutputColumnMatch =
  | { kind: 'found'; column: SqlOutputColumn }
  | { kind: 'missing' }
  | { kind: 'unknown' };

/**
 * Which output column a filter on `name` means: the one named `name` in any
 * case, else the one that is a plain alias of the source column `name`
 * (`NATION AS "Nation"` for NATION). `missing` only when the select list was
 * read completely and has no such column; `unknown` when it can't be told.
 */
export function matchSqlOutputColumn(sql: string, name: string): SqlOutputColumnMatch {
  const wanted = name.replace(/["`[\]]/g, '').trim();
  if (!wanted) return { kind: 'unknown' };
  let outputs: SqlOutputColumns | null;
  try {
    outputs = sqlOutputColumns(sql);
  } catch {
    outputs = null;
  }
  if (!outputs) return { kind: 'unknown' };
  const exact = outputs.columns.filter((column) => column.name === wanted);
  if (exact.length === 1) return { kind: 'found', column: exact[0]! };
  const lower = wanted.toLowerCase();
  const named = outputs.columns.filter((column) => column.name.toLowerCase() === lower);
  if (named.length === 1) return { kind: 'found', column: named[0]! };
  if (named.length > 1) return { kind: 'unknown' };
  const aliased = outputs.columns.filter((column) => column.source?.toLowerCase() === lower);
  if (aliased.length === 1) return { kind: 'found', column: aliased[0]! };
  if (aliased.length > 1) return { kind: 'unknown' };
  return outputs.complete ? { kind: 'missing' } : { kind: 'unknown' };
}
