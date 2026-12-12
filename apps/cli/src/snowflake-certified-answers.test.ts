import { describe, expect, it } from 'vitest';
import { certifiedSourceSha256, type BlockParameterDefinition } from '@zlens/core';
import {
  CERTIFIED_ANSWER_MAX_BINDS,
  CertifiedAnswersList,
  bindableSql,
  certifiedAnswerRow,
  certifiedAnswersTable,
  deleteOthersStatement,
  deleteStatement,
  hasSavedValue,
  refreshStatements,
  sqlTextLiteral,
  sqlWithDefaults,
  tablesRead,
  upsertStatement,
  upsertStatements,
  type CertifiedAnswerRow,
  type CertifiedAnswerSource,
} from './snowflake-certified-answers.js';

/**
 * Certified answers for agents, the list (the ZLens app for Snowflake only): which saved queries are listed, the
 * stored SQL with `?` bind markers the run tool binds inputs to, the statements that write the app's own table, and
 * the writer that keeps it current. Made-up names; nothing reaches Snowflake.
 */

const TABLE = 'ZLENS_APP.CORE.CERTIFIED_ANSWERS';

function blockSource(name: string, sql: string): string {
  return `block "${name}" {\n  domain = "sales"\n  type = "custom"\n  status = "certified"\n  owner = "jsmith"\n  query = """\n${sql}\n"""\n}\n`;
}

function companionFor(name: string, source: string, receipt = true): string {
  const base = `name: ${name}\nblock: ${name}\nreviewStatus: certified\n`;
  if (!receipt) return base;
  return `${base}certification:\n  certifiedBy: jsmith\n  certifiedByName: Jo Smith\n  certifiedAt: '2026-12-09T08:00:00.000Z'\n  via: block-studio\n  rules: oss\n  sourceSha256: ${certifiedSourceSha256(source)}\n`;
}

const param = (name: string, type: BlockParameterDefinition['type'], fallback?: unknown): BlockParameterDefinition => ({
  name,
  type,
  required: fallback === undefined,
  ...(fallback !== undefined ? { default: fallback } : {}),
  policy: 'dynamic',
});

function answer(sql: string, parameters: BlockParameterDefinition[] = [], extra: Partial<CertifiedAnswerSource> = {}): CertifiedAnswerSource {
  const name = extra.name ?? 'orders_by_customer';
  const source = extra.source ?? blockSource(name, sql);
  return {
    name,
    status: 'certified',
    question: 'Which customers ordered most?',
    description: 'Orders by customer',
    source,
    companion: companionFor(name, source),
    compiled: { sql, parameters },
    certifiedVersion: 3,
    ...extra,
  };
}

/** Reads a statement as Snowflake's lexer does: its single-quoted strings, decoded, and the code around them. */
function lex(sql: string): { strings: string[]; code: string } {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', 0: '\0', "'": "'", '"': '"', '\\': '\\' };
  const strings: string[] = [];
  let code = '';
  let index = 0;
  while (index < sql.length) {
    if (sql[index] !== "'") {
      code += sql[index];
      index += 1;
      continue;
    }
    let value = '';
    index += 1;
    for (;;) {
      if (index >= sql.length) throw new Error('A string is not closed.');
      const char = sql[index]!;
      if (char === '\\') {
        const next = sql[index + 1]!;
        if (next === 'x') {
          value += String.fromCharCode(parseInt(sql.slice(index + 2, index + 4), 16));
          index += 4;
        } else {
          value += escapes[next] ?? next;
          index += 2;
        }
        continue;
      }
      if (char === "'") {
        if (sql[index + 1] === "'") {
          value += "'";
          index += 2;
          continue;
        }
        index += 1;
        break;
      }
      value += char;
      index += 1;
    }
    strings.push(value);
    code += "'?'";
  }
  return { strings, code };
}

describe('the row a certified saved query becomes', () => {
  it('lists one with no inputs as certified: its SQL, question, approver, time, version and the tables it reads', () => {
    const sql = 'SELECT c.c_name, COUNT(*) AS orders\nFROM SALES.PUBLIC.ORDERS o JOIN SALES.PUBLIC.CUSTOMER c ON c.c_custkey = o.o_custkey\nGROUP BY 1';
    expect(certifiedAnswerRow(answer(`${sql};`))).toEqual({
      name: 'orders_by_customer',
      question: 'Which customers ordered most?',
      description: 'Orders by customer',
      sqlText: sql,
      binds: [],
      inputs: [],
      version: 3,
      approver: 'Jo Smith',
      certifiedAt: '2026-12-09T08:00:00.000Z',
      tables: ['SALES.PUBLIC.ORDERS', 'SALES.PUBLIC.CUSTOMER'],
      offered: true,
      notOfferedReason: null,
      // What the keep-right check watches: the columns per table, the join by side, no relative date, no end date.
      checks: {
        parsed: true,
        tables: { 'SALES.PUBLIC.CUSTOMER': ['C_CUSTKEY', 'C_NAME'], 'SALES.PUBLIC.ORDERS': ['O_CUSTKEY'] },
        joins: [{ sides: [
          { table: 'SALES.PUBLIC.ORDERS', columns: ['O_CUSTKEY'], filtered: false },
          { table: 'SALES.PUBLIC.CUSTOMER', columns: ['C_CUSTKEY'], filtered: false },
        ] }],
        relative: false,
        latestDate: null,
      },
    });
  });

  it('reads the keep-right checks with each input at its default, and never from a not offered answer', () => {
    const sql = 'SELECT region, SUM(amount) AS total FROM SALES.PUBLIC.ORDERS WHERE YEAR(o_orderdate) = ${year} AND o_orderdate < ${before} GROUP BY region';
    expect(sqlWithDefaults(sql, [
      { name: 'year', kind: 'year', type: 'NUMBER', min: 1900, max: 2100, required: false, default: 2024, description: '' },
      { name: 'before', kind: 'date', type: 'DATE', min: '1900-01-01', max: '2100-12-31', required: true, description: '' },
    ])).toBe("SELECT region, SUM(amount) AS total FROM SALES.PUBLIC.ORDERS WHERE YEAR(o_orderdate) = 2024 AND o_orderdate < NULL GROUP BY region");
    const row = certifiedAnswerRow(answer(sql, [param('year', 'number', 2024), param('before', 'date', '2025-01-01')]))!;
    expect(row.checks).toEqual({ parsed: true, tables: { 'SALES.PUBLIC.ORDERS': ['AMOUNT', 'O_ORDERDATE', 'REGION'] }, joins: [], relative: false, latestDate: '2024-12-31' });
    // The values stay out of the SQL that runs.
    expect(row.sqlText).not.toContain('2024');
    const relative = certifiedAnswerRow(answer('SELECT SUM(amount) FROM SALES.PUBLIC.ORDERS WHERE o_orderdate >= DATEADD(day, -30, CURRENT_DATE())'))!;
    expect(relative.checks).toMatchObject({ parsed: true, relative: true, latestDate: null });
    const unreadable = certifiedAnswerRow(answer('SELECT a FROM SALES.PUBLIC.ORDERS MATCH_RECOGNIZE (ORDER BY a MEASURES 1 AS m PATTERN (x) DEFINE x AS TRUE)'))!;
    expect(unreadable.checks).toEqual({ parsed: false });
    const text = certifiedAnswerRow(answer('SELECT * FROM SALES.PUBLIC.ORDERS WHERE region = ${region}', [param('region', 'string', 'EU')]))!;
    expect(text.offered).toBe(false);
    expect(text.checks).toBeNull();
  });

  it('turns a date range into TO_DATE(?) and a row count after LIMIT into a bare ?, named in order, values never in the SQL', () => {
    const sql = 'SELECT c_name, COUNT(*) AS n FROM SALES.PUBLIC.ORDERS WHERE o_orderdate >= ${start_date} AND o_orderdate < ${end_date} GROUP BY c_name ORDER BY n DESC LIMIT ${top_n}';
    const row = certifiedAnswerRow(answer(sql, [param('start_date', 'date', '2024-01-01'), param('end_date', 'date'), param('top_n', 'number', 10)]))!;
    expect(row.offered).toBe(true);
    expect(row.sqlText).toBe("SELECT c_name, COUNT(*) AS n FROM SALES.PUBLIC.ORDERS WHERE o_orderdate >= TO_DATE(?, 'YYYY-MM-DD') AND o_orderdate < TO_DATE(?, 'YYYY-MM-DD') GROUP BY c_name ORDER BY n DESC LIMIT ?");
    expect(row.binds).toEqual(['start_date', 'end_date', 'top_n']);
    expect(row.inputs).toEqual([
      { name: 'start_date', kind: 'date', type: 'DATE', min: '1900-01-01', max: '2100-12-31', required: false, default: '2024-01-01', description: 'The first day of the period, as YYYY-MM-DD.' },
      { name: 'end_date', kind: 'date', type: 'DATE', min: '1900-01-01', max: '2100-12-31', required: true, description: 'The day after the period (not included), as YYYY-MM-DD.' },
      { name: 'top_n', kind: 'row_count', type: 'NUMBER', min: 1, max: 1000, required: false, default: 10, description: 'How many rows, a whole number from 1 to 1000.' },
    ]);
    expect(row.sqlText).not.toContain('2024-01-01');
    expect(row.sqlText).not.toContain('${');
  });

  it('turns a year into TO_NUMBER(?), names an input used twice twice, and drops a default that fails its check', () => {
    const single = certifiedAnswerRow(answer('SELECT COUNT(*) FROM SALES.PUBLIC.ORDERS WHERE YEAR(o_orderdate) = ${year}', [param('year', 'number', 2024)]))!;
    expect(single.sqlText).toBe('SELECT COUNT(*) FROM SALES.PUBLIC.ORDERS WHERE YEAR(o_orderdate) = TO_NUMBER(?)');
    expect(single.inputs).toEqual([{ name: 'year', kind: 'year', type: 'NUMBER', min: 1900, max: 2100, required: false, default: 2024, description: 'A calendar year, for example 2024, from 1900 to 2100.' }]);

    const range = certifiedAnswerRow(answer('SELECT COUNT(*) FROM SALES.PUBLIC.ORDERS WHERE YEAR(o_orderdate) BETWEEN ${from_year} AND ${to_year}', [param('from_year', 'number', 2020), param('to_year', 'number', 1800)]))!;
    expect(range.sqlText).toBe('SELECT COUNT(*) FROM SALES.PUBLIC.ORDERS WHERE YEAR(o_orderdate) BETWEEN TO_NUMBER(?) AND TO_NUMBER(?)');
    expect(range.inputs.map((input) => [input.name, input.kind, input.required, input.default, input.description])).toEqual([
      ['from_year', 'year', false, 2020, 'The first calendar year, from 1900 to 2100.'],
      // 1800 is outside what an agent may pass, so it is not offered as a default.
      ['to_year', 'year', true, undefined, 'The last calendar year (included), from 1900 to 2100.'],
    ]);

    const twice = certifiedAnswerRow(answer('SELECT ${fiscal_year} AS fy, COUNT(*) FROM SALES.PUBLIC.ORDERS WHERE fiscal_year = ${fiscal_year}', [param('fiscal_year', 'number')]))!;
    expect(twice.sqlText).toBe('SELECT TO_NUMBER(?) AS fy, COUNT(*) FROM SALES.PUBLIC.ORDERS WHERE fiscal_year = TO_NUMBER(?)');
    expect(twice.binds).toEqual(['fiscal_year', 'fiscal_year']);
    expect(twice.inputs).toHaveLength(1);
  });

  it('leaves comments, strings and $$ text alone, reads the {name} form, and ends a last comment line', () => {
    const sql = "SELECT 'it''s ${year} \\' x' AS note, $$ ${year} $$ AS raw, \"col ${year}\" -- ${year} here\nFROM SALES.PUBLIC.ORDERS /* {year} */ WHERE YEAR(d) = {year} -- the year";
    const bound = bindableSql(sql, [param('year', 'number')]);
    // An input inside quotes is a reason not to offer it, even when another place is code.
    expect(bound).toEqual({ reason: 'Its input year sits inside quotes in its SQL, so it cannot be passed as a value.' });

    const clean = bindableSql("SELECT 'a -- b' AS note -- ${year} here\nFROM SALES.PUBLIC.ORDERS /* {year} */ WHERE YEAR(d) = {year} -- the year;", [param('year', 'number')]);
    expect(clean).toMatchObject({
      sql: "SELECT 'a -- b' AS note -- ${year} here\nFROM SALES.PUBLIC.ORDERS /* {year} */ WHERE YEAR(d) = TO_NUMBER(?) -- the year\n",
      binds: ['year'],
    });
  });

  it.each<[string, string, BlockParameterDefinition[], Partial<CertifiedAnswerSource>, string]>([
    ['a text input', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE region = ${region}', [param('region', 'string', 'EU')], {}, 'Its input region takes text. Agents can pass only years, dates and row counts.'],
    ['a number that is not a year or row count', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE amount > ${min_amount}', [param('min_amount', 'number', 5)], {}, 'Its input min_amount takes a number that is not a year or a row count after LIMIT.'],
    ['a list', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE id IN (${ids})', [param('ids', 'number[]')], {}, 'Its input ids takes a list.'],
    ['an input in a string', "SELECT * FROM SALES.PUBLIC.ORDERS WHERE d LIKE '${year}%'", [param('year', 'number')], {}, 'Its input year sits inside quotes in its SQL'],
    ['an undeclared place', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE YEAR(d) = ${yr}', [], {}, 'Its SQL uses ${yr}, which is not one of its inputs.'],
    ['an unused input', 'SELECT * FROM SALES.PUBLIC.ORDERS', [param('year', 'number')], {}, 'Its input year is not in its SQL as ${year}'],
    ['a row count used as a value too', 'SELECT ${n} AS n FROM SALES.PUBLIC.ORDERS LIMIT ${n}', [param('n', 'number', 5)], {}, 'Its input n is a row count in one place and a value in another.'],
    ['a row count in two places', 'SELECT * FROM (SELECT * FROM SALES.PUBLIC.ORDERS ORDER BY d LIMIT ${n}) x ORDER BY d DESC LIMIT ${n}', [param('n', 'number', 5)], {}, 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.'],
    ['two row counts', 'SELECT * FROM (SELECT * FROM SALES.PUBLIC.ORDERS ORDER BY d LIMIT ${top_n}) x ORDER BY d DESC LIMIT ${keep}', [param('top_n', 'number', 5), param('keep', 'number', 3)], {}, 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.'],
    ['too many places', `SELECT * FROM SALES.PUBLIC.ORDERS WHERE ${Array.from({ length: CERTIFIED_ANSWER_MAX_BINDS + 1 }, () => 'YEAR(d) <> ${year}').join(' AND ')}`, [param('year', 'number')], {}, `It has ${CERTIFIED_ANSWER_MAX_BINDS + 1} input places in its SQL. Agents can pass at most ${CERTIFIED_ANSWER_MAX_BINDS}.`],
    ['a table without its database', 'SELECT * FROM PUBLIC.ORDERS', [], {}, 'It names a table without its database and schema (PUBLIC.ORDERS).'],
    ['no question', 'SELECT * FROM SALES.PUBLIC.ORDERS', [], { question: '' }, 'It has no question.'],
    ['no certified version in History', 'SELECT * FROM SALES.PUBLIC.ORDERS', [], { certifiedVersion: undefined }, 'History has no certified version of it.'],
    ['no receipt', 'SELECT * FROM SALES.PUBLIC.ORDERS', [], { companion: 'name: orders_by_customer\nreviewStatus: certified\n' }, 'It has no certification record'],
    // Built from metrics, it is offered only compiled with its saved input values (local-runtime certifiedAnswerSql).
    ['a metrics answer with an input that has no saved value', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE YEAR(d) = ${year}', [param('year', 'number'), param('month', 'number', 3)], { semantic: true }, 'Agents can run it only for the period it was certified for, and it has no saved value for year. Save a value for each input and certify it again.'],
    ['a metrics answer with two inputs that have no saved value', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE d >= ${start} AND d < ${end}', [param('start', 'date'), param('end', 'date', '')], { semantic: true }, 'it has no saved value for start and end.'],
    ['a metrics answer that did not compile with its saved values', 'SELECT * FROM SALES.PUBLIC.ORDERS WHERE YEAR(d) = ${year}', [param('year', 'number', 2025)], { semantic: true }, 'Agents can run it only for the period it was certified for, and ZLens could not compile it with its saved values.'],
    ['SQL that does not compile', '', [], { compiled: { reason: 'it does not compile: Line 3: unknown metric revenue.' } }, 'It cannot run as it stands: it does not compile: Line 3: unknown metric revenue.'],
  ])('lists %s as not offered, with the reason and no SQL', (_case, sql, parameters, extra, reason) => {
    const row = certifiedAnswerRow(answer(sql, parameters, extra))!;
    expect(row).toMatchObject({ name: 'orders_by_customer', offered: false, sqlText: null, binds: [], inputs: [] });
    expect(row.notOfferedReason).toContain(reason);
  });

  it('a saved value is one that is there: not missing, null or blank', () => {
    expect([undefined, null, '', '   ', []].map(hasSavedValue)).toEqual([false, false, false, false, false]);
    expect(['2025-01-01', 0, 2025, false, ['EU']].map(hasSavedValue)).toEqual([true, true, true, true, true]);
  });

  it('never lists a draft, a saved query in review, or one edited since it was certified', () => {
    expect(certifiedAnswerRow(answer('SELECT 1 FROM SALES.PUBLIC.ORDERS', [], { status: 'draft' }))).toBeNull();
    expect(certifiedAnswerRow(answer('SELECT 1 FROM SALES.PUBLIC.ORDERS', [], { status: 'review' }))).toBeNull();
    expect(certifiedAnswerRow(answer('SELECT 1 FROM SALES.PUBLIC.ORDERS', [], { status: 'pending_recertification' }))).toBeNull();
    const certified = answer('SELECT 1 FROM SALES.PUBLIC.ORDERS');
    expect(certifiedAnswerRow({ ...certified, source: certified.source.replace('SELECT 1', 'SELECT 2') })).toBeNull();
  });

  it('reads the tables named in the SQL, and not table functions or CTE names', () => {
    expect(tablesRead('WITH t AS (SELECT * FROM SALES.PUBLIC.ORDERS) SELECT * FROM t JOIN "SALES"."PUBLIC"."My.Table" m ON 1 = 1, TABLE(FLATTEN(input => PARSE_JSON(\'[1]\'))) f'))
      .toEqual(['SALES.PUBLIC.ORDERS', 'SALES.PUBLIC.My.Table']);
  });
});

describe('the statements', () => {
  const nasty = "it's a \\ back\\slash, $$ dollars $$, -- not a comment, /* nor this */\nnew line\r\ttab \u0001 end";
  const row = (name: string, extra: Partial<CertifiedAnswerRow> = {}): CertifiedAnswerRow => ({
    name,
    question: 'What were sales?',
    description: 'Sales',
    sqlText: 'SELECT 1 FROM SALES.PUBLIC.ORDERS WHERE YEAR(d) = TO_NUMBER(?)',
    binds: ['year'],
    inputs: [{ name: 'year', kind: 'year', type: 'NUMBER', min: 1900, max: 2100, required: true, description: 'A calendar year.' }],
    version: 2,
    approver: 'Jo Smith',
    certifiedAt: '2026-12-09T08:00:00.000Z',
    tables: ['SALES.PUBLIC.ORDERS'],
    offered: true,
    notOfferedReason: null,
    ...extra,
  });

  it('writes text that comes back exactly: quotes, backslashes, $$, comments, line ends and control characters', () => {
    for (const text of [nasty, "''", '\\', '\\\'', '$$', 'ünïcødé ✓', '']) {
      expect(lex(`SELECT ${sqlTextLiteral(text)}`).strings).toEqual([text]);
    }
  });

  it('upserts by name, parsing JSON and the time over literal VALUES, with every value coming back exactly', () => {
    const tricky = row(nasty, { question: nasty, description: nasty, sqlText: `SELECT '${nasty.replace(/'/g, "''")}' AS x -- ${nasty}`, approver: "O'Brien \\ Co" });
    const statement = upsertStatement(TABLE, [tricky, row('second', { offered: false, sqlText: null, binds: [], inputs: [], notOfferedReason: 'It has no question.', version: null })]);
    expect(statement).toContain(`MERGE INTO ${TABLE} t`);
    expect(statement).toContain('PARSE_JSON(column5) AS binds, PARSE_JSON(column6) AS inputs');
    expect(statement).toContain('TO_TIMESTAMP_TZ(column9) AS certified_at, PARSE_JSON(column10) AS tables_read');
    expect(statement).toContain('ON t.name = s.name');
    expect(statement).toContain('WHEN MATCHED THEN UPDATE SET question = s.question,');
    expect(statement).toContain('WHEN NOT MATCHED THEN INSERT (name, question, description, sql_text, binds, inputs, version, approver, certified_at, tables_read, offered, not_offered_reason, checks, written_at)');
    expect(statement).toContain('PARSE_JSON(column13) AS checks');
    const { strings, code } = lex(statement);
    expect(strings).toEqual(expect.arrayContaining([nasty, tricky.sqlText, "O'Brien \\ Co", '["year"]', JSON.stringify(tricky.inputs), '["SALES.PUBLIC.ORDERS"]', '2026-12-09T08:00:00.000Z', 'second', 'It has no question.', '[]']));
    // Outside the strings: only the statement's own code, never what was written.
    expect(code).not.toContain('$$');
    expect(code).not.toContain('--');
    expect(code).not.toContain('/*');
    expect(code).not.toContain('dollars');
    expect(code).toContain("('?', '?', '?', NULL, '?', '?', NULL, '?', '?', '?', FALSE, '?', NULL)");
  });

  it('removes by name, removes every other name on a refresh (all of them when none is left), and batches big lists', () => {
    expect(deleteStatement(TABLE, ['a', "it's"])).toBe(`DELETE FROM ${TABLE} WHERE name IN ('a', 'it''s')`);
    expect(deleteOthersStatement(TABLE, ['a'])).toBe(`DELETE FROM ${TABLE} WHERE name NOT IN ('a')`);
    expect(deleteOthersStatement(TABLE, [])).toBe(`DELETE FROM ${TABLE}`);
    const refresh = refreshStatements(TABLE, [row('a'), row('b')]);
    expect(refresh[0]).toBe(`DELETE FROM ${TABLE} WHERE name NOT IN ('a', 'b')`);
    expect(refresh.slice(1)).toHaveLength(1);
    expect(upsertStatements(TABLE, Array.from({ length: 250 }, (_, index) => row(`answer_${index}`)))).toHaveLength(3);
    const big = 'x'.repeat(150_000);
    expect(upsertStatements(TABLE, [row('a', { sqlText: big }), row('b', { sqlText: big }), row('c', { sqlText: big })])).toHaveLength(2);
    expect(certifiedAnswersTable('ZLENS_APP')).toBe(TABLE);
    expect(certifiedAnswersTable('My App')).toBe('"My App".CORE.CERTIFIED_ANSWERS');
    expect(certifiedAnswersTable('')).toBeNull();
  });
});

describe('keeping the table current', () => {
  const row = (name: string, version = 1): CertifiedAnswerRow => ({
    name, question: `${name}?`, description: null, sqlText: `SELECT ${version} FROM SALES.PUBLIC.ORDERS`, binds: [], inputs: [], version,
    approver: 'Jo Smith', certifiedAt: '2026-12-09T08:00:00.000Z', tables: ['SALES.PUBLIC.ORDERS'], offered: true, notOfferedReason: null,
  });

  function writer(initial: CertifiedAnswerRow[], options: { tableRows?: number; ready?: () => boolean } = {}) {
    let rows = initial;
    let refuse = false;
    let reads = 0;
    let gate: Promise<void> | undefined;
    const statements: string[] = [];
    const warnings: string[] = [];
    const list = new CertifiedAnswersList({
      appName: 'ZLENS_APP',
      query: async (sql) => {
        statements.push(sql);
        if (sql.startsWith('SHOW TABLES')) return [{ name: 'CERTIFIED_ANSWERS', rows: options.tableRows ?? 0 }];
        if (refuse) throw new Error('Insufficient privileges to operate on table CERTIFIED_ANSWERS');
        return [];
      },
      current: async () => {
        reads += 1;
        if (gate) await gate;
        return rows;
      },
      ...(options.ready ? { ready: options.ready } : {}),
      warn: (message) => warnings.push(message),
      now: () => new Date('2026-12-11T10:00:00.000Z'),
    });
    return {
      list, statements, warnings,
      reads: () => reads,
      hold: () => {
        let release!: () => void;
        gate = new Promise<void>((done) => { release = done; });
        return () => { gate = undefined; release(); };
      },
      set: (next: CertifiedAnswerRow[]) => { rows = next; },
      refuse: (value: boolean) => { refuse = value; },
      clear: () => { statements.length = 0; },
    };
  }

  it('rewrites the table at start, dropping stale rows first; then writes a new version and removes a withdrawn answer', async () => {
    const w = writer([row('wins'), row('losses')]);
    await w.list.refresh();
    expect(w.statements[0]).toBe(`DELETE FROM ${TABLE} WHERE name NOT IN ('wins', 'losses')`);
    expect(w.statements[1]).toContain('MERGE INTO');
    expect(w.statements).toHaveLength(2);
    expect(w.list.status()).toEqual({ state: 'written', table: TABLE, answers: 2, offered: 2, lastWrittenAt: '2026-12-11T10:00:00.000Z' });

    // Nothing changed: nothing written.
    w.clear();
    await w.list.sync();
    expect(w.statements).toEqual([]);

    // A new certified version replaces its row, and only that row is written.
    w.set([row('wins', 2), row('losses')]);
    await w.list.sync();
    expect(w.statements).toHaveLength(1);
    expect(w.statements[0]).toContain("'wins'");
    expect(w.statements[0]).toContain('SELECT 2 FROM');
    expect(w.statements[0]).not.toContain("'losses'");

    // Withdrawn: removed, nothing else written.
    w.clear();
    w.set([row('wins', 2)]);
    await w.list.sync();
    expect(w.statements).toEqual([`DELETE FROM ${TABLE} WHERE name IN ('losses')`]);
    expect(w.list.status()).toMatchObject({ state: 'written', answers: 1 });
  });

  it('wakes no warehouse when there is nothing to list and the table is empty, and empties it when it is not', async () => {
    const empty = writer([]);
    await empty.list.refresh();
    expect(empty.statements).toEqual(["SHOW TABLES LIKE 'CERTIFIED_ANSWERS' IN SCHEMA ZLENS_APP.CORE"]);
    expect(empty.list.status()).toMatchObject({ state: 'written', answers: 0 });

    const stale = writer([], { tableRows: 3 });
    await stale.list.refresh();
    expect(stale.statements.slice(1)).toEqual([`DELETE FROM ${TABLE}`]);
  });

  it('warns once when a write is refused, never throws, and rewrites everything once it can again', async () => {
    const w = writer([row('wins')]);
    w.refuse(true);
    await expect(w.list.refresh()).resolves.toBeUndefined();
    w.set([row('wins', 2)]);
    await expect(w.list.sync()).resolves.toBeUndefined();
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0]).toContain(`Could not write the certified answers for agents to ${TABLE}`);
    expect(w.warnings[0]).toContain('Insufficient privileges');
    expect(w.list.status()).toMatchObject({ state: 'failed', error: 'Insufficient privileges to operate on table CERTIFIED_ANSWERS' });

    w.refuse(false);
    w.clear();
    await w.list.sync();
    // After a failure the table may hold anything: the next write is a full refresh.
    expect(w.statements[0]).toBe(`DELETE FROM ${TABLE} WHERE name NOT IN ('wins')`);
    expect(w.list.status()).toMatchObject({ state: 'written' });
    expect(w.warnings).toHaveLength(1);
  });

  it('waits until the project points at Snowflake, writes one at a time, and stops when told', async () => {
    let ready = false;
    const w = writer([row('wins')], { ready: () => ready });
    await w.list.refresh();
    expect(w.statements).toEqual([]);
    expect(w.list.status().state).toBe('waiting');

    ready = true;
    // Three requests while one write runs: one more write after it, not three.
    const release = w.hold();
    const first = w.list.sync();
    await new Promise((done) => setImmediate(done));
    // The write that waited for Snowflake read nothing; this one is reading now.
    expect(w.reads()).toBe(1);
    const rest = [w.list.sync(), w.list.sync(), w.list.sync()];
    release();
    await Promise.all([first, ...rest]);
    expect(w.reads()).toBe(2);
    expect(w.statements.filter((sql) => sql.startsWith('DELETE FROM'))).toHaveLength(1);

    w.list.stop();
    w.clear();
    w.set([row('wins', 9)]);
    await w.list.refresh();
    expect(w.statements).toEqual([]);
  });

  it('is off, and sends nothing, when the app has no usable name', async () => {
    const statements: string[] = [];
    const list = new CertifiedAnswersList({ appName: '  ', query: async (sql) => { statements.push(sql); return []; }, current: async () => [row('wins')] });
    await list.refresh();
    await list.sync();
    expect(statements).toEqual([]);
    expect(list.status()).toEqual({ state: 'off', table: null, answers: 0, offered: 0 });
  });
});
