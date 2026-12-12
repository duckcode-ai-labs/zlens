import { extractBlockContract } from '@zlens/agent';
import { certifiedSourceState, extractTablesFromSql, keepRightChecks, type BlockParameterDefinition, type KeepRightChecks } from '@zlens/core';
import { readCompanionCertification } from './certification-receipt.js';
import { appCoreTable } from './history/history-sql-log.js';

/**
 * CERTIFIED ANSWERS FOR AGENTS, THE LIST (the ZLens app for Snowflake only).
 *
 * The container keeps one row per certified saved query in the app's own table `<app>.core.certified_answers`, so
 * the app's agent tools can find and run certified answers inside Snowflake while ZLens itself is stopped. The table
 * holds definitions only: the name, the certified question, a short description, the certified SQL, its inputs, the
 * version, who approved it and when, and the tables it reads. Never a data value.
 *
 * Only the current certified version of a certified saved query is listed. Drafts, saved queries in review, edited
 * ones (no longer certified as they stand) and deprecated ones are never written. A certified answer the tools must
 * not run is still listed, as "not offered", with the reason and without SQL.
 *
 * THE STORED SQL. `sql_text` is the certified SQL as ZLens compiles it (semantic references resolved, the trailing
 * semicolon removed), with each input place turned into a `?` bind marker and nothing else changed:
 *
 * - a year input becomes `TO_NUMBER(?)`;
 * - a date input becomes `TO_DATE(?, 'YYYY-MM-DD')`;
 * - a row count after `LIMIT` stays a bare `?` (a cast is not allowed there).
 *
 * `binds` names the input for each `?`, in order (an input used twice is named twice), at most
 * `CERTIFIED_ANSWER_MAX_BINDS`. The run tool (`app_public.run_certified_answer` in the app's setup script) binds a
 * year or a date as text (digits, or YYYY-MM-DD), which the casts above give its type, and a row count as a number
 * (`EXECUTE IMMEDIATE ... USING`, one branch per number of markers and place of the row count). So a row count may
 * sit in one place only. Values are never written into the SQL text.
 *
 * A saved query built from metrics whose inputs filter it is listed as it was certified: compiled with each input at
 * its saved value, as fixed SQL with no inputs (its certified question names that period; another period is a new
 * question for Ask). Those values are part of what was certified, as a date written in a SQL saved query is. Without
 * a saved value for every input it is not offered.
 *
 * THE CHECKS. `checks` holds what the app's keep-right check watches in an offered answer, read from its certified SQL
 * with each input at its default (`keepRightChecks` in @zlens/core): the columns it references per table, its equality
 * joins per side, whether it uses a relative date, and the latest date it filters up to. Names and one date, never a
 * data value; `{ parsed: false }` when the SQL cannot be read.
 */

/**
 * The most `?` markers one stored answer may have: the run tool has one `USING` branch per count, 0 to this, and per
 * place of the row count among them.
 */
export const CERTIFIED_ANSWER_MAX_BINDS = 8;

/** What an agent may pass, by kind of input. */
export const CERTIFIED_ANSWER_INPUT_LIMITS = {
  year: { min: 1900, max: 2100 },
  date: { min: '1900-01-01', max: '2100-12-31' },
  row_count: { min: 1, max: 1000 },
} as const;

export type CertifiedAnswerInputKind = keyof typeof CERTIFIED_ANSWER_INPUT_LIMITS;

export interface CertifiedAnswerInput {
  name: string;
  kind: CertifiedAnswerInputKind;
  /** The type the stored SQL casts the value to (a row count is bound bare, as a whole number). */
  type: 'NUMBER' | 'DATE';
  min: number | string;
  max: number | string;
  /** Without a default the agent must pass it. */
  required: boolean;
  default?: number | string;
  /** One line for the agent's model: what to pass. */
  description: string;
}

export interface CertifiedAnswerRow {
  /** The saved query's name: the run tool's `answer_name`. */
  name: string;
  question: string | null;
  description: string | null;
  /** The bind-ready certified SQL; null when the answer is not offered. */
  sqlText: string | null;
  /** The input for each `?` in `sqlText`, in order. */
  binds: string[];
  /** Its inputs, in the order the saved query declares them. */
  inputs: CertifiedAnswerInput[];
  version: number | null;
  approver: string | null;
  /** ISO-8601. */
  certifiedAt: string | null;
  /** The tables its SQL reads, as written there. */
  tables: string[];
  offered: boolean;
  notOfferedReason: string | null;
  /** What the keep-right check watches (offered answers only); null when not offered. */
  checks?: KeepRightChecks | null;
}

/** A certified saved query, as the project and History have it now. */
export interface CertifiedAnswerSource {
  name: string;
  /** The manifest's status: only `certified` is listed. */
  status?: string;
  /**
   * The certified question (`certifiedQuestionOf`: its first example question, else the question Ask answered when it
   * was saved from Ask, else its description when that asks one).
   */
  question?: string;
  description?: string;
  /** The `.dql` source and its companion YAML, as they are on disk. */
  source: string;
  companion: string | null;
  /** Built from metrics and dimensions, not SQL. */
  semantic?: boolean;
  /**
   * Its SQL as ZLens compiles it, with `${input}` places, and its declared inputs; or why it does not compile. A
   * saved query built from metrics comes compiled with each input at its saved value, as fixed SQL with no inputs,
   * when every input has one (`certifiedAnswerSql` in local-runtime.ts); otherwise with its inputs, and is not offered.
   */
  compiled: { sql: string; parameters: BlockParameterDefinition[] } | { reason: string };
  /** Its newest certified version in History. */
  certifiedVersion?: number;
}

/** An input's saved value (its `params` default) is there: not missing, not null, not blank. */
export function hasSavedValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

const namesList = (names: string[]): string => names.length <= 1 ? (names[0] ?? '')
  : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** Why a certified answer with no question is not offered. Use in your agents links it to the saved query's Example question field. */
export const NO_QUESTION_REASON = 'It has no question. Give it an example question, word for word as people ask it, and certify it again.';

const oneLine = (text: string | undefined, max: number): string | null => {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, max) : null;
};

const notOffered = (base: Omit<CertifiedAnswerRow, 'sqlText' | 'binds' | 'inputs' | 'offered' | 'notOfferedReason' | 'checks'>, reason: string): CertifiedAnswerRow => ({
  ...base,
  sqlText: null,
  binds: [],
  inputs: [],
  offered: false,
  notOfferedReason: reason,
  checks: null,
});

/**
 * The row a certified saved query becomes, or null when it is not certified as it stands (it is then not listed).
 * Everything the tools need must be known; otherwise the row says why it is not offered.
 */
export function certifiedAnswerRow(input: CertifiedAnswerSource): CertifiedAnswerRow | null {
  if (input.status !== 'certified') return null;
  if (certifiedSourceState(input.source, input.companion) === 'changed') return null;
  const receipt = readCompanionCertification(input.companion);
  const certifiedAt = receipt && Number.isFinite(Date.parse(receipt.certifiedAt)) ? new Date(Date.parse(receipt.certifiedAt)).toISOString() : null;
  const base = {
    name: input.name,
    question: oneLine(input.question, 1000),
    description: oneLine(input.description, 1000),
    version: input.certifiedVersion && input.certifiedVersion > 0 ? Math.floor(input.certifiedVersion) : null,
    approver: oneLine(receipt?.certifiedByName ?? receipt?.certifiedBy, 255),
    certifiedAt,
    tables: 'sql' in input.compiled ? tablesRead(input.compiled.sql) : [],
  };
  if (!receipt || !base.approver || !base.certifiedAt) return notOffered(base, 'It has no certification record (who certified it, and when).');
  if (!base.question) return notOffered(base, NO_QUESTION_REASON);
  if (!base.version) return notOffered(base, 'ZLens cannot tell which certified version it is: History has no certified version of it.');
  if ('reason' in input.compiled) return notOffered(base, `It cannot run as it stands: ${input.compiled.reason.replace(/\.$/, '')}.`);
  // Built from metrics, with inputs: offered only as certified, compiled with each input at its saved value (then it
  // arrives here with no inputs). Another period is a new question for Ask.
  if (input.semantic && input.compiled.parameters.length > 0) {
    const unsaved = input.compiled.parameters.filter((parameter) => !hasSavedValue(parameter.default)).map((parameter) => parameter.name);
    return notOffered(base, unsaved.length > 0
      ? `Agents can run it only for the period it was certified for, and it has no saved value for ${namesList(unsaved)}. Save a value for each input and certify it again.`
      : 'Agents can run it only for the period it was certified for, and ZLens could not compile it with its saved values.');
  }
  const partial = base.tables.find((table) => nameParts(table).length < 3);
  if (partial) {
    return notOffered(base, `It names a table without its database and schema (${partial}). Agents run it outside ZLens, so write each table as DATABASE.SCHEMA.TABLE and certify it again.`);
  }
  const bound = bindableSql(input.compiled.sql, input.compiled.parameters);
  if ('reason' in bound) return notOffered(base, bound.reason);
  let checks: KeepRightChecks;
  try {
    checks = keepRightChecks(sqlWithDefaults(input.compiled.sql, bound.inputs));
  } catch {
    checks = { parsed: false };
  }
  return { ...base, sqlText: bound.sql, binds: bound.binds, inputs: bound.inputs, offered: true, notOfferedReason: null, checks };
}

/**
 * The certified SQL with each input place written as its default (a year or a row count as a number, a date as a
 * 'YYYY-MM-DD' string, no default as NULL): what the keep-right check re-runs, for reading its tables, joins and dates.
 * Only for reading; the SQL that runs is always the bind-ready one.
 */
export function sqlWithDefaults(sql: string, inputs: CertifiedAnswerInput[]): string {
  const text = sql.trim().replace(/;\s*$/, '').trimEnd();
  const byName = new Map(inputs.map((input) => [input.name, input]));
  const { places } = scanPlaces(text);
  let out = '';
  let from = 0;
  for (const place of places) {
    const input = byName.get(place.name);
    const value = input?.default;
    const written = value === undefined ? 'NULL'
      : input!.kind === 'date' ? sqlTextLiteral(String(value))
        : /^-?\d+$/.test(String(value)) ? String(value) : 'NULL';
    out += text.slice(from, place.start) + written;
    from = place.end;
  }
  return out + text.slice(from);
}

/* ------------------------------------------------------------------------------------------------------------------
 * The bind-ready SQL
 * ---------------------------------------------------------------------------------------------------------------- */

const PLACEHOLDER = /^\$?\{([A-Za-z_][A-Za-z0-9_]*)\}/;

interface Place {
  /** Where the placeholder starts and ends in the SQL. */
  start: number;
  end: number;
  name: string;
  /** Right after `LIMIT`. */
  limit: boolean;
}

/**
 * The input places (`${name}`, or `{name}` as the DQL parser also reads it) in the SQL's code, and the ones inside
 * a string or a quoted name. Comments are skipped. Snowflake's quoting: `'...'` with `''` and backslash escapes,
 * `"..."` with `""`, `$$...$$`, and `--`, `//` and `/* *\/` comments.
 */
function scanPlaces(sql: string): { places: Place[]; quoted: string[]; endsInLineComment: boolean } {
  const places: Place[] = [];
  const quoted: string[] = [];
  let index = 0;
  let endsInLineComment = false;
  const quotedNames = (text: string) => {
    for (const match of text.matchAll(/\$?\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) quoted.push(match[1]!);
  };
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
      quotedNames(sql.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      while (end < sql.length) {
        if (sql[end] === '"') {
          if (sql[end + 1] === '"') { end += 2; continue; }
          break;
        }
        end += 1;
      }
      quotedNames(sql.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (char === '$' && next === '$') {
      const end = sql.indexOf('$$', index + 2);
      const stop = end === -1 ? sql.length : end;
      quotedNames(sql.slice(index + 2, stop));
      index = stop + 2;
      continue;
    }
    if ((char === '-' && next === '-') || (char === '/' && next === '/')) {
      const end = sql.indexOf('\n', index);
      if (end === -1) {
        endsInLineComment = true;
        index = sql.length;
      } else {
        index = end + 1;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (char === '$' || char === '{') {
      const match = PLACEHOLDER.exec(sql.slice(index));
      if (match) {
        places.push({ start: index, end: index + match[0].length, name: match[1]!, limit: /\blimit\s*$/i.test(sql.slice(Math.max(0, index - 40), index)) });
        index += match[0].length;
        continue;
      }
    }
    index += 1;
  }
  return { places, quoted, endsInLineComment };
}

const YEAR_NAME = /(^|_)(year|yr)(_|$)/i;
const WHOLE = /^-?\d+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function validDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** The default an agent may leave out, when it passes the same check a value from an agent must pass. */
function checkedDefault(kind: CertifiedAnswerInputKind, value: unknown): number | string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const limits = CERTIFIED_ANSWER_INPUT_LIMITS[kind];
  if (kind === 'date') {
    const text = String(value).trim();
    return validDay(text) && text >= String(limits.min) && text <= String(limits.max) ? text : undefined;
  }
  const text = String(value).trim();
  if (!WHOLE.test(text)) return undefined;
  const number = Number(text);
  return number >= Number(limits.min) && number <= Number(limits.max) ? number : undefined;
}

const MARKER: Record<CertifiedAnswerInputKind, string> = {
  year: 'TO_NUMBER(?)',
  date: "TO_DATE(?, 'YYYY-MM-DD')",
  row_count: '?',
};

function describeInput(kind: CertifiedAnswerInputKind, role: 'start' | 'end' | 'year_start' | 'year_end' | undefined): string {
  const limits = CERTIFIED_ANSWER_INPUT_LIMITS[kind];
  if (kind === 'row_count') return `How many rows, a whole number from ${limits.min} to ${limits.max}.`;
  if (kind === 'year') {
    if (role === 'year_start') return `The first calendar year, from ${limits.min} to ${limits.max}.`;
    if (role === 'year_end') return `The last calendar year (included), from ${limits.min} to ${limits.max}.`;
    return `A calendar year, for example 2024, from ${limits.min} to ${limits.max}.`;
  }
  if (role === 'start') return 'The first day of the period, as YYYY-MM-DD.';
  if (role === 'end') return 'The day after the period (not included), as YYYY-MM-DD.';
  return 'A date, as YYYY-MM-DD.';
}

/**
 * The certified SQL with each input place as a bind marker, the input for each marker, and the inputs; or why an
 * input cannot be passed as a bound value. Only years, dates and row counts (the inputs a certified saved query
 * answers another period or number of rows with) are passed; anything else is not offered, never spliced in.
 */
export function bindableSql(sql: string, parameters: BlockParameterDefinition[]): { sql: string; binds: string[]; inputs: CertifiedAnswerInput[] } | { reason: string } {
  const text = sql.trim().replace(/;\s*$/, '').trimEnd();
  const declared = new Map(parameters.map((parameter) => [parameter.name, parameter]));
  const { places, quoted, endsInLineComment } = scanPlaces(text);
  const quotedInput = quoted.find((name) => declared.has(name));
  if (quotedInput) return { reason: `Its input ${quotedInput} sits inside quotes in its SQL, so it cannot be passed as a value.` };
  const unknown = places.find((place) => !declared.has(place.name));
  if (unknown) return { reason: `Its SQL uses \${${unknown.name}}, which is not one of its inputs.` };
  const unused = parameters.find((parameter) => !places.some((place) => place.name === parameter.name));
  if (unused) return { reason: `Its input ${unused.name} is not in its SQL as \${${unused.name}}, so ZLens cannot tell what it changes.` };
  if (places.length > CERTIFIED_ANSWER_MAX_BINDS) {
    return { reason: `It has ${places.length} input places in its SQL. Agents can pass at most ${CERTIFIED_ANSWER_MAX_BINDS}.` };
  }

  // The period inputs #507 reads from a simple WHERE: YEAR(d) = ${a}, YEAR(d) BETWEEN ${a} AND ${b}, d >= ${a} AND d < ${b}.
  let periods: ReturnType<typeof extractBlockContract>['periodInputs'] = [];
  try {
    periods = extractBlockContract({ name: 'certified answer', sql: text, parameters: parameters.map((parameter) => parameter.name) }).periodInputs ?? [];
  } catch {
    periods = [];
  }
  const inputs: CertifiedAnswerInput[] = [];
  const kinds = new Map<string, CertifiedAnswerInputKind>();
  for (const parameter of parameters) {
    const at = places.filter((place) => place.name === parameter.name);
    const period = periods.find((candidate) => candidate.start === parameter.name || candidate.end === parameter.name);
    let kind: CertifiedAnswerInputKind | undefined;
    if (at.every((place) => place.limit)) {
      kind = parameter.type === 'number' || (parameter.type === 'string' && parameter.default === undefined) ? 'row_count' : undefined;
    } else if (at.some((place) => place.limit)) {
      return { reason: `Its input ${parameter.name} is a row count in one place and a value in another.` };
    } else if (period?.unit === 'year') {
      kind = 'year';
    } else if (period?.unit === 'day' || parameter.type === 'date') {
      kind = 'date';
    } else if (parameter.type === 'number' && YEAR_NAME.test(parameter.name)) {
      kind = 'year';
    }
    if (!kind) {
      const what = parameter.type === 'number' ? 'a number that is not a year or a row count after LIMIT'
        : parameter.type.endsWith('[]') ? 'a list' : parameter.type === 'boolean' ? 'yes or no' : 'text';
      return { reason: `Its input ${parameter.name} takes ${what}. Agents can pass only years, dates and row counts.` };
    }
    kinds.set(parameter.name, kind);
    const limits = CERTIFIED_ANSWER_INPUT_LIMITS[kind];
    const fallback = checkedDefault(kind, parameter.default);
    const role = period?.unit === 'day'
      ? (period.start === parameter.name ? 'start' : 'end')
      : period?.unit === 'year' && period.start !== period.end ? (period.start === parameter.name ? 'year_start' : 'year_end') : undefined;
    inputs.push({
      name: parameter.name,
      kind,
      type: kind === 'date' ? 'DATE' : 'NUMBER',
      min: limits.min,
      max: limits.max,
      required: fallback === undefined,
      ...(fallback !== undefined ? { default: fallback } : {}),
      description: describeInput(kind, role),
    });
  }
  // The run tool binds a row count as a number in one place (one USING branch per place, not per set of places).
  const rowCountPlaces = places.filter((place) => kinds.get(place.name) === 'row_count').length;
  if (rowCountPlaces > 1) {
    return { reason: `Its SQL has a row count in ${rowCountPlaces} places. Agents can pass a row count in one place only.` };
  }

  let out = '';
  let from = 0;
  for (const place of places) {
    out += text.slice(from, place.start) + MARKER[kinds.get(place.name)!];
    from = place.end;
  }
  out += text.slice(from);
  // The run tool wraps the SQL; a last line that is a comment would swallow what follows it.
  if (endsInLineComment) out += '\n';
  return { sql: out, binds: places.map((place) => place.name), inputs };
}

/** The parts of a table name, quotes kept: `DB.SCHEMA."My.Table"` has three. */
function nameParts(name: string): string[] {
  return name.match(/"(?:[^"]|"")+"|[^."]+/g) ?? [];
}

/** The tables the SQL reads, as written there (a table function such as FLATTEN(...) is not a table). */
export function tablesRead(sql: string): string[] {
  let tables: string[] = [];
  try {
    tables = extractTablesFromSql(sql).tables;
  } catch {
    return [];
  }
  const seen = new Set<string>();
  return tables.filter((table) => {
    const key = table.toUpperCase();
    if (seen.has(key)) return false;
    seen.add(key);
    if (nameParts(table).length > 1) return true;
    const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`\\b${escaped}\\s*\\(`, 'i').test(sql);
  });
}

/* ------------------------------------------------------------------------------------------------------------------
 * The statements
 * ---------------------------------------------------------------------------------------------------------------- */

export function certifiedAnswersTable(appName: string): string | null {
  return appCoreTable(appName, 'CERTIFIED_ANSWERS');
}

/**
 * A Snowflake single-quoted string that gives back exactly `value`: `'` doubled, `\` doubled, a line end, carriage
 * return or tab written as its escape, any other control character as `\xhh`. `$$` needs nothing inside quotes.
 */
export function sqlTextLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "''")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `'${escaped}'`;
}

const literal = (value: string | null) => (value === null ? 'NULL' : sqlTextLiteral(value));

/** The columns a row writes, in the order of the VALUES list (the table also has written_at, set by Snowflake). */
export const CERTIFIED_ANSWER_COLUMNS = [
  'name', 'question', 'description', 'sql_text', 'binds', 'inputs', 'version', 'approver', 'certified_at', 'tables_read', 'offered', 'not_offered_reason',
] as const;
/** Columns added to the table later (ALTER TABLE ... ADD COLUMN IF NOT EXISTS), written after the ones above. */
export const CERTIFIED_ANSWER_ADDED_COLUMNS = ['checks'] as const;
const COLUMNS = [...CERTIFIED_ANSWER_COLUMNS, ...CERTIFIED_ANSWER_ADDED_COLUMNS];

function rowValues(row: CertifiedAnswerRow): string {
  return `(${[
    literal(row.name),
    literal(row.question),
    literal(row.description),
    literal(row.sqlText),
    literal(JSON.stringify(row.binds)),
    literal(JSON.stringify(row.inputs)),
    row.version === null ? 'NULL' : String(Math.max(0, Math.floor(row.version))),
    literal(row.approver),
    literal(row.certifiedAt),
    literal(JSON.stringify(row.tables)),
    row.offered ? 'TRUE' : 'FALSE',
    literal(row.notOfferedReason),
    literal(row.checks ? JSON.stringify(row.checks) : null),
  ].join(', ')})`;
}

/**
 * Writes rows by name: a new answer is added, a new version replaces the old row. Literals only in VALUES (Snowflake
 * allows no function there); the JSON is parsed and the time read in the SELECT over them.
 */
export function upsertStatement(table: string, rows: CertifiedAnswerRow[]): string {
  const values = rows.map(rowValues).join(',\n  ');
  const updates = COLUMNS.filter((column) => column !== 'name').map((column) => `${column} = s.${column}`).join(', ');
  return [
    `MERGE INTO ${table} t`,
    'USING (SELECT column1 AS name, column2 AS question, column3 AS description, column4 AS sql_text,',
    '  PARSE_JSON(column5) AS binds, PARSE_JSON(column6) AS inputs, column7 AS version, column8 AS approver,',
    '  TO_TIMESTAMP_TZ(column9) AS certified_at, PARSE_JSON(column10) AS tables_read, column11 AS offered,',
    '  column12 AS not_offered_reason, PARSE_JSON(column13) AS checks, CURRENT_TIMESTAMP() AS written_at',
    `  FROM VALUES\n  ${values}) s`,
    'ON t.name = s.name',
    `WHEN MATCHED THEN UPDATE SET ${updates}, written_at = s.written_at`,
    `WHEN NOT MATCHED THEN INSERT (${COLUMNS.join(', ')}, written_at)`,
    `  VALUES (${COLUMNS.map((column) => `s.${column}`).join(', ')}, s.written_at)`,
  ].join('\n');
}

/** Removes the named answers (withdrawn, or no longer in the project). */
export function deleteStatement(table: string, names: string[]): string {
  return `DELETE FROM ${table} WHERE name IN (${names.map(sqlTextLiteral).join(', ')})`;
}

/** Removes every answer that is not in `keep`: the whole table when `keep` is empty. */
export function deleteOthersStatement(table: string, keep: string[]): string {
  return keep.length ? `DELETE FROM ${table} WHERE name NOT IN (${keep.map(sqlTextLiteral).join(', ')})` : `DELETE FROM ${table}`;
}

/** Rows per MERGE, and the most characters one MERGE may hold, well under Snowflake's statement size. */
const BATCH_ROWS = 100;
const BATCH_CHARS = 400_000;

export function upsertStatements(table: string, rows: CertifiedAnswerRow[]): string[] {
  const statements: string[] = [];
  let batch: CertifiedAnswerRow[] = [];
  let size = 0;
  for (const row of rows) {
    const rowSize = rowValues(row).length;
    if (batch.length && (batch.length >= BATCH_ROWS || size + rowSize > BATCH_CHARS)) {
      statements.push(upsertStatement(table, batch));
      batch = [];
      size = 0;
    }
    batch.push(row);
    size += rowSize;
  }
  if (batch.length) statements.push(upsertStatement(table, batch));
  return statements;
}

/** A full refresh: answers that are no longer certified go first, then every current row is written. */
export function refreshStatements(table: string, rows: CertifiedAnswerRow[]): string[] {
  return [deleteOthersStatement(table, rows.map((row) => row.name)), ...upsertStatements(table, rows)];
}

/* ------------------------------------------------------------------------------------------------------------------
 * The writer
 * ---------------------------------------------------------------------------------------------------------------- */

export interface CertifiedAnswersListOptions {
  /** The installed app's name (its database), from ZLENS_SNOWFLAKE_APP_NAME. */
  appName: string;
  query: (sql: string) => Promise<Array<Record<string, unknown>>>;
  /** The list as the project and History have it now. */
  current: () => Promise<CertifiedAnswerRow[]>;
  /** Whether the app's table can be written now (the project's connection is Snowflake's); otherwise it waits. */
  ready?: () => boolean;
  warn?: (message: string) => void;
  now?: () => Date;
  /** After a write that changed the table (the app's keep-right check then looks at new answers). */
  onWritten?: () => void;
}

export type CertifiedAnswersListState = 'off' | 'waiting' | 'written' | 'failed';

/**
 * Keeps `<app>.core.certified_answers` the same as the project's certified answers. `refresh()` rewrites it (each
 * time ZLens starts); `sync()` writes what changed since the last write (after a certification, a new certified
 * version or a withdrawal): withdrawn answers are removed first, then new and changed rows are written. One write at
 * a time; requests made meanwhile become one more write, which reads the list when it starts.
 *
 * Best effort, as History's SQL log: a refused or failed write never reaches the person's action. It warns once,
 * and the next write is a full refresh.
 */
export class CertifiedAnswersList {
  private readonly table: string | null;
  /** What the table holds since the last good write, by name; null until a full refresh succeeded. */
  private written: Map<string, string> | null = null;
  private refreshNeeded = true;
  private warned = false;
  private tail: Promise<void> = Promise.resolve();
  private waiting: Promise<void> | undefined;
  /** The table matched the project after the last write (or nothing needed writing). */
  private inStep = false;
  private lastWrittenAt: string | undefined;
  private lastError: string | undefined;
  private counts = { answers: 0, offered: 0 };
  private stopped = false;

  constructor(private readonly options: CertifiedAnswersListOptions) {
    this.table = certifiedAnswersTable(options.appName);
  }

  get tableName(): string | null {
    return this.table;
  }

  /** Rewrites the whole table (ZLens started). */
  refresh(): Promise<void> {
    this.refreshNeeded = true;
    return this.request();
  }

  /** Writes what changed since the last write (a certification, a new certified version, a withdrawal). */
  sync(): Promise<void> {
    return this.request();
  }

  /** No more writes (the server stopped). */
  stop(): void {
    this.stopped = true;
  }

  status(): { state: CertifiedAnswersListState; table: string | null; answers: number; offered: number; lastWrittenAt?: string; error?: string } {
    const state: CertifiedAnswersListState = !this.table ? 'off' : this.lastError ? 'failed' : this.inStep ? 'written' : 'waiting';
    return {
      state,
      table: this.table,
      ...this.counts,
      ...(this.lastWrittenAt ? { lastWrittenAt: this.lastWrittenAt } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  private request(): Promise<void> {
    if (!this.table || this.stopped) return this.tail;
    if (this.waiting) return this.waiting;
    const next = this.tail.then(() => {
      this.waiting = undefined;
      return this.write();
    });
    this.waiting = next;
    this.tail = next.catch(() => undefined);
    return next;
  }

  private failed(error: unknown, what: string): void {
    this.refreshNeeded = true;
    this.inStep = false;
    this.lastError = error instanceof Error ? error.message : String(error);
    if (this.warned) return;
    this.warned = true;
    (this.options.warn ?? console.warn)(
      `[zlens] Could not ${what} ${this.table} (${this.lastError}). Certifying and withdrawing work as before; agents' tools may see an older list until ZLens writes it again.`,
    );
  }

  /** The table holds no rows (SHOW reads it without a warehouse); false when that cannot be told. */
  private async tableEmpty(): Promise<boolean> {
    const schema = this.table!.replace(/\.CERTIFIED_ANSWERS$/, '');
    try {
      const rows = await this.options.query(`SHOW TABLES LIKE 'CERTIFIED_ANSWERS' IN SCHEMA ${schema}`);
      const row = rows[0];
      const count = row ? Number(row.rows ?? row.ROWS) : NaN;
      return rows.length === 1 && count === 0;
    } catch {
      return false;
    }
  }

  private async write(): Promise<void> {
    if (!this.table || this.stopped) return;
    if (this.options.ready && !this.options.ready()) {
      // Nothing to write to yet (before setup): the first write after that is a full refresh.
      this.refreshNeeded = true;
      return;
    }
    let rows: CertifiedAnswerRow[];
    try {
      const seen = new Set<string>();
      rows = (await this.options.current()).filter((row) => !seen.has(row.name) && Boolean(seen.add(row.name)));
    } catch (error) {
      this.failed(error, 'list the certified answers for');
      return;
    }
    const fingerprints = new Map(rows.map((row) => [row.name, JSON.stringify(row)]));
    const full = this.refreshNeeded || !this.written;
    let statements: string[];
    if (full) {
      // No certified answers and an empty table: nothing to write, and the warehouse is not woken for it.
      statements = rows.length === 0 && (await this.tableEmpty()) ? [] : refreshStatements(this.table, rows);
    } else {
      const written = this.written!;
      const removed = [...written.keys()].filter((name) => !fingerprints.has(name));
      const changed = rows.filter((row) => written.get(row.name) !== fingerprints.get(row.name));
      statements = [...(removed.length ? [deleteStatement(this.table, removed)] : []), ...upsertStatements(this.table, changed)];
    }
    try {
      for (const statement of statements) await this.options.query(statement);
    } catch (error) {
      this.failed(error, 'write the certified answers for agents to');
      return;
    }
    this.written = fingerprints;
    this.refreshNeeded = false;
    this.inStep = true;
    this.lastError = undefined;
    this.counts = { answers: rows.length, offered: rows.filter((row) => row.offered).length };
    if (statements.length) {
      this.lastWrittenAt = (this.options.now?.() ?? new Date()).toISOString();
      try {
        this.options.onWritten?.();
      } catch {
        // What runs after a write never undoes it.
      }
    }
  }
}
