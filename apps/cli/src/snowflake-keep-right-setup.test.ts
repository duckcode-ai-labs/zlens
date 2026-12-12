import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepRightChecks } from '@zlens/core';
import { describe, expect, it } from 'vitest';

/**
 * The keep-right check in the app package (setup.sql): its tables, its procedure, and its judge. The judge is a
 * JavaScript function in setup.sql; these tests run that same text. A certified answer is approved logic, not a
 * frozen number: a number that grows or dips never holds it; only a break in its logic does, and a past period that
 * moved by more than 1% is only a note. When unsure, the judge does not hold.
 */
const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'deploy', 'snowflake-app', 'app');
const setup = readFileSync(join(APP, 'setup.sql'), 'utf8');
const readme = readFileSync(join(APP, 'README.md'), 'utf8');
const architecture = readFileSync(join(APP, '..', 'ARCHITECTURE.md'), 'utf8');

const judgeText = setup.slice(setup.indexOf('// keep-right-judge: start'), setup.indexOf('// keep-right-judge: end'));
// Snowflake passes a JavaScript function's arguments in upper case, as the function body sees them.
const judgeFunction = new Function('BASE_FACTS', 'NOW_FACTS', 'CHECKS', judgeText) as (base: string, now: string, checks: string) => Record<string, unknown>;

type Facts = Record<string, unknown>;
const TABLE = 'SALES.RETAIL.STORE_SALES';
const CUSTOMERS = 'SALES.RETAIL.CUSTOMERS';
const checks = (extra: Facts = {}): Facts => ({ parsed: true, tables: { [TABLE]: ['AMOUNT', 'REGION'] }, joins: [], relative: false, latestDate: null, ...extra });
const baseline = (extra: Facts = {}): Facts => ({
  column_types: { [TABLE]: { AMOUNT: 'number', REGION: 'text' } },
  join_keys: [],
  ran: true,
  had_rows: true,
  past: false,
  ...extra,
});
const now = (run: Facts, extra: Facts = {}): Facts => ({
  column_types: { [TABLE]: { AMOUNT: 'number', REGION: 'text' } },
  join_keys: [],
  run,
  past: false,
  ...extra,
});
const judge = (base: Facts, current: Facts, watch: Facts = checks()) => judgeFunction(JSON.stringify(base), JSON.stringify(current), JSON.stringify(watch));
const ok = (rows: number, extra: Facts = {}): Facts => ({ state: 'ok', rows, filled: 2, ...extra });

describe('the keep-right judge', () => {
  it('never holds a number that grows or dips', () => {
    expect(judge(baseline(), now(ok(120)))).toEqual({ outcome: 'ok' });
    expect(judge(baseline(), now(ok(3)))).toEqual({ outcome: 'ok' });
  });

  it('only notes a past period: a 0.5% move is ok, a 2% move or a changed row count is a note with both totals', () => {
    const past = baseline({ past: true, row_count: 3, totals: { TOTAL: 1000, ORDERS: 40 } });
    const pastChecks = checks({ latestDate: '2024-12-31' });
    expect(judge(past, now(ok(3, { totals: { TOTAL: 1005, ORDERS: 40 } }), { past: true }), pastChecks)).toEqual({ outcome: 'ok' });
    expect(judge(past, now(ok(3, { totals: { TOTAL: 1020, ORDERS: 40 } }), { past: true }), pastChecks)).toEqual({
      outcome: 'note',
      reason: 'past_changed',
      detail: 'A past period changed since it was approved.',
      old_totals: { rows: 3, TOTAL: 1000, ORDERS: 40 },
      new_totals: { rows: 3, TOTAL: 1020, ORDERS: 40 },
    });
    expect(judge(past, now(ok(4, { totals: { TOTAL: 1000, ORDERS: 40 } }), { past: true }), pastChecks)).toMatchObject({ outcome: 'note', reason: 'past_changed' });
    // A total that was 0 and is not now moved.
    expect(judge(baseline({ past: true, row_count: 1, totals: { TOTAL: 0 } }), now(ok(1, { totals: { TOTAL: 5 } }), { past: true }), pastChecks)).toMatchObject({ outcome: 'note' });
    // Not a past period at the baseline, or not now: no note, whatever moved.
    expect(judge(baseline({ past: false }), now(ok(3, { totals: { TOTAL: 5000 } }), { past: true }), pastChecks)).toEqual({ outcome: 'ok' });
  });

  it('does not count a column it does not read, or a change of size in one it reads', () => {
    // The baseline saw REGION missing from this table (an unqualified column of another table): not a break now.
    const twoTables = baseline({ column_types: { [TABLE]: { AMOUNT: 'number', REGION: 'absent' }, [CUSTOMERS]: { REGION: 'text', AMOUNT: 'absent' } } });
    expect(judge(twoTables, now(ok(10), { column_types: { [TABLE]: { AMOUNT: 'number', REGION: 'absent' }, [CUSTOMERS]: { REGION: 'text', AMOUNT: 'absent' } } }))).toEqual({ outcome: 'ok' });
    // NUMBER(10,2) to NUMBER(18,4) stays a number.
    expect(judge(baseline(), now(ok(10), { column_types: { [TABLE]: { AMOUNT: 'number', REGION: 'text' } } }))).toEqual({ outcome: 'ok' });
    // A table it could not list this time (SHOW COLUMNS failed): not judged on its columns.
    expect(judge(baseline(), now(ok(10), { column_types: {} }))).toEqual({ outcome: 'ok' });
  });

  it('holds an answer when a column it reads is gone or changed type family, and names it', () => {
    expect(judge(baseline(), now(ok(10), { column_types: { [TABLE]: { AMOUNT: 'text', REGION: 'text' } } }))).toEqual({
      outcome: 'held', reason: 'column_changed', detail: 'Column AMOUNT in STORE_SALES is now text.',
    });
    expect(judge(baseline(), now({ state: 'error', code: 904, sqlstate: '42000', message: "SQL compilation error: error line 1 at position 7\ninvalid identifier 'REGION'" }, { column_types: { [TABLE]: { AMOUNT: 'number', REGION: 'absent' } } }))).toEqual({
      outcome: 'held', reason: 'column_changed', detail: 'Column REGION in STORE_SALES is gone.',
    });
    expect(judge(baseline({ column_types: { 'SALES."Retail"."Store ""A"""': { SOLD_AT: 'date or time' } } }), now(ok(1), { column_types: { 'SALES."Retail"."Store ""A"""': { SOLD_AT: 'number' } } }), checks({ tables: {} })))
      .toMatchObject({ detail: 'Column SOLD_AT in Store "A" is now a number.' });
  });

  it('holds a column an output alias shares its name with, and never holds on a name that is only an alias', () => {
    // Live, V18 p23: QUOTA.SALES_QUOTA went from NUMBER to VARCHAR and this answer came out ok.
    const quota = keepRightChecks('SELECT ROUND(SUM(SALES_QUOTA), 2) AS SALES_QUOTA FROM ERP.SALES.QUOTA') as unknown as Facts;
    const quotaBase = baseline({ column_types: { 'ERP.SALES.QUOTA': { SALES_QUOTA: 'number' } } });
    expect(judge(quotaBase, now(ok(1), { column_types: { 'ERP.SALES.QUOTA': { SALES_QUOTA: 'text' } } }), quota)).toEqual({
      outcome: 'held', reason: 'column_changed', detail: 'Column SALES_QUOTA in QUOTA is now text.',
    });
    expect(judge(quotaBase, now(ok(1), { column_types: { 'ERP.SALES.QUOTA': { SALES_QUOTA: 'number' } } }), quota)).toEqual({ outcome: 'ok' });
    // ORDER BY an alias that is not a column: absent at the baseline, so never judged, even if such a column appears.
    const ordered = keepRightChecks('SELECT REGION, SUM(AMOUNT) AS TOTAL FROM ERP.SALES.ORDERS GROUP BY REGION ORDER BY TOTAL') as unknown as Facts;
    expect((ordered.tables as Record<string, string[]>)['ERP.SALES.ORDERS']).toContain('TOTAL');
    const orderedBase = baseline({ column_types: { 'ERP.SALES.ORDERS': { AMOUNT: 'number', REGION: 'text', TOTAL: 'absent' } } });
    expect(judge(orderedBase, now(ok(3), { column_types: { 'ERP.SALES.ORDERS': { AMOUNT: 'number', REGION: 'text', TOTAL: 'absent' } } }), ordered)).toEqual({ outcome: 'ok' });
    expect(judge(orderedBase, now(ok(3), { column_types: { 'ERP.SALES.ORDERS': { AMOUNT: 'number', REGION: 'text', TOTAL: 'text' } } }), ordered)).toEqual({ outcome: 'ok' });
  });

  it('holds an empty answer only when it is about a past period, then and now, and had rows', () => {
    const past = baseline({ past: true });
    const pastNow = (run: Facts) => now(run, { past: true });
    const pastChecks = checks({ latestDate: '2024-12-31' });
    expect(judge(past, pastNow(ok(0)), pastChecks)).toEqual({ outcome: 'held', reason: 'now_empty', detail: 'It returns nothing now, where it returned rows when it was approved.' });
    // One row of empty values (a total over nothing) is empty too.
    expect(judge(past, pastNow(ok(1, { filled: 0 })), pastChecks)).toMatchObject({ outcome: 'held', reason: 'now_empty' });
    // An answer with no date at all ("open support tickets by priority", "overdue invoices") may be empty: ok.
    expect(judge(baseline(), now(ok(0)))).toEqual({ outcome: 'ok' });
    expect(judge(baseline(), now(ok(1, { filled: 0 })))).toEqual({ outcome: 'ok' });
    // An empty current month is normal.
    expect(judge(baseline(), now(ok(0)), checks({ relative: true }))).toEqual({ outcome: 'ok' });
    // A past period at the baseline, but not now (or the other way round): not judged as empty.
    expect(judge(past, now(ok(0)), pastChecks)).toEqual({ outcome: 'ok' });
    expect(judge(baseline(), pastNow(ok(0)), pastChecks)).toEqual({ outcome: 'ok' });
    // Empty when it was approved too.
    expect(judge(baseline({ past: true, had_rows: false }), pastNow(ok(0)), pastChecks)).toEqual({ outcome: 'ok' });
    // SQL ZLens could not read: never judged as empty.
    expect(judge(past, pastNow(ok(0)), { parsed: false })).toEqual({ outcome: 'ok' });
  });

  it('holds a join whose unique side now has duplicates, only on a side it watches', () => {
    const sides = (n: number, d: number, watch = true) => [{ sides: [
      { table: 'SALES.RETAIL.ORDERS', columns: ['CUSTOMER_ID'], filtered: false, watch: false, n: 900, d: 300 },
      { table: CUSTOMERS, columns: ['ID'], filtered: false, watch, n, d },
    ] }];
    const watched = baseline({ join_keys: sides(300, 300) });
    expect(judge(watched, now(ok(10), { join_keys: sides(301, 300) }))).toEqual({
      outcome: 'held', reason: 'join_doubles', detail: 'The join on ID in CUSTOMERS now matches more than one row, so it can count rows twice.',
    });
    expect(judge(watched, now(ok(10), { join_keys: sides(310, 310) }))).toEqual({ outcome: 'ok' });
    expect(judge(baseline({ join_keys: sides(300, 300, false) }), now(ok(10), { join_keys: sides(301, 300, false) }))).toEqual({ outcome: 'ok' });
    // A count that did not come back this time: not judged.
    expect(judge(watched, now(ok(10), { join_keys: [{ sides: [{}, { table: CUSTOMERS, columns: ['ID'] }] }] }))).toEqual({ outcome: 'ok' });
  });

  it('holds an answer that stops running on its logic, and says only the error\'s names, never a value', () => {
    expect(judge(baseline(), now({ state: 'error', code: 2003, sqlstate: '42S02', message: "SQL compilation error:\nObject 'SALES.RETAIL.STORE_SALES' does not exist or not authorized." }))).toEqual({
      outcome: 'held', reason: 'stopped_running', detail: "It stopped running: Object 'SALES.RETAIL.STORE_SALES' does not exist or not authorized.",
    });
    const dataError = judge(baseline(), now({ state: 'error', code: 100038, sqlstate: '22018', message: "Numeric value 'n/a' is not recognized" }));
    expect(dataError).toEqual({ outcome: 'held', reason: 'stopped_running', detail: 'It stopped running: a value in the data it reads no longer fits how it reads it (Snowflake error 100038).' });
    expect(String(dataError.detail)).not.toContain('n/a');
    // A date or time no longer recognized (22007) is a break too.
    expect(judge(baseline(), now({ state: 'error', code: 100040, sqlstate: '22007', message: "Date '31/12/2024' is not recognized" }))).toMatchObject({ outcome: 'held', reason: 'stopped_running' });
    // Not when it did not run when approved.
    expect(judge(baseline({ ran: null }), now({ state: 'error', code: 100038, sqlstate: '22018', message: "Numeric value 'n/a' is not recognized" }))).toMatchObject({ outcome: 'not_checked' });
    // The error's own words end with one full stop, however many dots and spaces it ended with.
    expect(judge(baseline(), now({ state: 'error', code: 2003, sqlstate: '42S02', message: "Object 'X' does not exist. . .   " }))).toMatchObject({ detail: "It stopped running: Object 'X' does not exist." });
  });

  it('never holds for other data errors, which live data or growth can cause: division by zero, a number out of range', () => {
    expect(judge(baseline(), now({ state: 'error', code: 100051, sqlstate: '22012', message: 'Division by zero' }))).toEqual({ outcome: 'not_checked', detail: 'Not checked this time: Snowflake could not run it (error 100051).' });
    expect(judge(baseline(), now({ state: 'error', code: 100046, sqlstate: '22003', message: 'Number out of representable range: type FIXED[SB16](38,0){nullable=true}, value 1e+39' }))).toMatchObject({ outcome: 'not_checked' });
    expect(judge(baseline(), now({ state: 'error', code: 100097, sqlstate: '22000', message: 'Something about the data' }))).toMatchObject({ outcome: 'not_checked' });
  });

  it('trims the end of an error in time that grows with its length only', () => {
    const long = `Object 'X' does not exist${'. '.repeat(50_000)}x`;
    const started = Date.now();
    judge(baseline(), now({ state: 'error', code: 2003, sqlstate: '42S02', message: long }));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(judgeText).not.toMatch(/\[\.\\s\]\+\$/);
  });

  it('never holds for a time-out, the warehouse, an error it cannot place, or an answer that did not run when approved', () => {
    expect(judge(baseline(), now({ state: 'timeout' }))).toEqual({ outcome: 'not_checked', detail: 'Not checked this time: it did not finish.' });
    expect(judge(baseline(), now({ state: 'error', code: 606, sqlstate: '57P03', message: 'No active warehouse selected in the current session.' }))).toMatchObject({ outcome: 'not_checked' });
    expect(judge(baseline(), now({ state: 'error', code: 604, sqlstate: '42000', message: 'Statement reached its statement or warehouse timeout of 60 second(s) and was canceled.' }))).toMatchObject({ outcome: 'not_checked' });
    expect(judge(baseline(), now({ state: 'error', code: 100132, sqlstate: 'P0000', message: 'JavaScript execution error' }))).toMatchObject({ outcome: 'not_checked' });
    expect(judge(baseline({ ran: null }), now({ state: 'error', code: 2003, sqlstate: '42S02', message: 'does not exist' }))).toMatchObject({ outcome: 'not_checked' });
    // Not run this time because an input had no default: judged on what it could see, never held for not running.
    expect(judge(baseline({ ran: null }), now({ state: 'skipped' }))).toEqual({ outcome: 'ok' });
    // Nothing it can read: ok, never a hold.
    expect(judgeFunction('', '', '')).toEqual({ outcome: 'ok' });
    expect(judgeFunction('not json', '{', 'null')).toEqual({ outcome: 'ok' });
  });

  it('stops starting answers after 12 minutes and queries after 14, so a run ends by about 15 minutes', () => {
    const procedure = setup.slice(setup.indexOf('CREATE OR REPLACE PROCEDURE app_public.keep_right_check('), setup.indexOf('GRANT USAGE ON PROCEDURE app_public.keep_right_check('));
    expect(procedure).toContain("IF (DATEDIFF('second', run_start, CURRENT_TIMESTAMP()) > 720) THEN");
    expect(procedure).toContain("IF (DATEDIFF('second', run_start, CURRENT_TIMESTAMP()) > 840) THEN");
    expect(procedure).not.toMatch(/> (2700|3300)\)/);
    expect(setup).toContain('no new answer after 12 minutes and no new query after 14');
  });

  it('is a pure function: no SQL, no Snowflake calls, nothing outside the facts it is given', () => {
    expect(judgeText.length).toBeGreaterThan(1000);
    expect(judgeText).not.toMatch(/snowflake\.|execute|createStatement|fetch|require|import /i);
  });
});

describe('the keep-right check in setup.sql', () => {
  const procedure = setup.slice(setup.indexOf('CREATE OR REPLACE PROCEDURE app_public.keep_right_check('), setup.indexOf('GRANT USAGE ON PROCEDURE app_public.keep_right_check'));

  it('keeps its three tables through upgrades, with no grant on any of them, and adds checks to the list', () => {
    for (const table of ['keep_right_baselines', 'keep_right', 'keep_right_runs']) {
      expect(setup).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS core\\.${table} \\(`));
      expect(setup).not.toMatch(new RegExp(`CREATE OR REPLACE TABLE core\\.${table}\\b`, 'i'));
    }
    expect(setup).not.toMatch(/ON TABLE [a-z_.]*keep_right/i);
    expect(setup).not.toMatch(/GRANT [^;]*keep_right_(baselines|runs|judge)/i);
    expect(setup).not.toMatch(/GRANT [^;]*ON (TABLE|VIEW) [a-z_.]*keep_right\b/i);
    expect(setup).toContain('ALTER TABLE core.certified_answers ADD COLUMN IF NOT EXISTS checks VARIANT;');
    // The baseline keeps numbers and names, never rows: only a past period's row count and totals.
    const baselines = setup.match(/CREATE TABLE IF NOT EXISTS core\.keep_right_baselines \(([^;]*)\);/)![1]!;
    expect(baselines.split(',').map((column) => column.trim().split(/\s+/)[0])).toEqual(['name', 'version', 'taken_at', 'column_types', 'join_keys', 'ran', 'had_rows', 'tokens', 'past', 'row_count', 'totals']);
    // A run's first column read error: in a new install's table, and added to one an earlier version made.
    expect(setup).toMatch(/CREATE TABLE IF NOT EXISTS core\.keep_right_runs \([^;]*\n  column_error VARCHAR\n\);/);
    expect(setup).toContain('ALTER TABLE core.keep_right_runs ADD COLUMN IF NOT EXISTS column_error VARCHAR;');
  });

  it('records the first column list it could not read, judges that table on nothing, and never holds for it', () => {
    const showColumns = procedure.slice(procedure.indexOf("LET col_rs RESULTSET := (EXECUTE IMMEDIATE 'SHOW COLUMNS IN ' || :tname);"));
    const handler = showColumns.slice(showColumns.indexOf('EXCEPTION'), showColumns.indexOf('END;'));
    expect(handler).toContain("column_error := COALESCE(column_error, LEFT(:tname || ': ' || SQLERRM, 300));");
    expect(handler).not.toMatch(/NULL;/);
    expect(procedure).toContain('token_error = :token_error, column_error = :column_error');
    expect(procedure).toContain("'token_error', token_error, 'column_error', column_error)");
    // A table it could not list is left out of the columns the judge sees: the judge skips it.
    expect(judge(baseline(), now(ok(10), { column_types: {} }))).toEqual({ outcome: 'ok' });
  });

  it('runs as the app, granted to app_admin only, with the 100 cap, the 7-day and daily rules, each query in turn', () => {
    expect(procedure).toMatch(/^CREATE OR REPLACE PROCEDURE app_public\.keep_right_check\(only_name VARCHAR DEFAULT NULL, run_trigger VARCHAR DEFAULT 'check_now'\)\nRETURNS VARIANT\nLANGUAGE SQL\nEXECUTE AS OWNER\n/);
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.keep_right_check(VARCHAR, VARCHAR) TO APPLICATION ROLE app_admin;');
    expect(setup).not.toMatch(/keep_right_check\([^)]*\) TO APPLICATION ROLE app_user/);
    expect(procedure).toContain('QUALIFY pos <= 100');
    expect(procedure).toContain('now_ms - rerun_ms >= 7 * 86400000');
    expect(procedure).toContain('now_ms - rerun_ms >= 86400000');
    expect(procedure).toContain("DATEADD('hour', -23, CURRENT_TIMESTAMP())");
    expect(procedure).toContain('SYSTEM$LAST_CHANGE_COMMIT_TIME(:tname)');
    // Each query runs in turn, as a plain EXECUTE IMMEDIATE: no child job to watch or cancel.
    expect(procedure).not.toMatch(/\bASYNC\b|\bAWAIT\b|CANCEL res|SYSTEM\$WAIT\(/);
    expect(procedure).toContain("IN ('start', 'daily', 'check_now', 'task', 'certify')");
    // The judge decides; the procedure never writes a hold of its own.
    expect(procedure).toContain('SELECT core.keep_right_judge(:baseline_txt, :now_txt, :checks_txt) INTO :verdict;');
    expect(procedure).not.toMatch(/outcome := 'held'/);
    // Inputs are bound as values the way run_certified_answer binds them, never written into the SQL.
    expect(procedure).toContain('res := (EXECUTE IMMEDIATE :q USING (s1, s2, s3, s4, s5, s6, s7, s8));');
    expect(procedure).not.toMatch(/\|\|\s*s[1-8]\b/);
    // With no certified answers it wakes no warehouse.
    expect(procedure.indexOf("SHOW TABLES LIKE ''CERTIFIED_ANSWERS'' IN SCHEMA core")).toBeLessThan(procedure.indexOf('INSERT INTO core.keep_right_runs'));
  });

  it('never calls SYSTEM$GET_RESULTSET_STATUS', () => {
    // The app's setup refuses to create a procedure that calls it ("a function with side effects"), live, V18 p22.
    const code = setup.split('\n').filter((line) => !/^\s*--/.test(line)).join('\n');
    expect(code).not.toMatch(/GET_RESULTSET_STATUS/i);
  });

  it('records an answer as not checked before its queries run, so a run stopped mid-answer never holds it', () => {
    const marked = procedure.indexOf("detail = 'Not checked this time: it did not finish.'");
    const firstQuery = procedure.indexOf('res := (EXECUTE IMMEDIATE :q);');
    expect(marked).toBeGreaterThan(0);
    expect(marked).toBeLessThan(firstQuery);
    // Inside the branch for an answer that is due, before its columns are read and its queries run.
    expect(procedure.indexOf("outcome := 'unchanged';")).toBeLessThan(marked);
    expect(marked).toBeLessThan(procedure.indexOf("'SHOW COLUMNS IN '"));
    // A hold or a note stays as it is: only when it was checked moves.
    const before = procedure.slice(procedure.indexOf("outcome := 'unchanged';"), marked);
    expect(before).toContain("IF (COALESCE(GET(prev, 'outcome')::VARCHAR, '') IN ('held', 'note')) THEN\n          UPDATE core.keep_right SET checked_at = CURRENT_TIMESTAMP(), run_id = :this_run WHERE name = :aname;");
    // Nothing opens a transaction, so each write commits by itself.
    expect(procedure).not.toMatch(/BEGIN TRANSACTION|START TRANSACTION|\bCOMMIT\b|\bROLLBACK\b/i);
    // The first check that did not finish says so.
    expect(procedure).toContain("'Its first check did not finish. ZLens tries again at the next check.'");
  });

  it('names every reason, makes no task, and asks for nothing new', () => {
    for (const reason of ['stopped_running', 'column_changed', 'join_doubles', 'now_empty', 'past_changed']) expect(setup).toContain(reason);
    expect(setup).not.toMatch(/CREATE (OR REPLACE )?(TASK|DATABASE)\b/i);
    expect(setup).not.toMatch(/EXTERNAL_ACCESS_INTEGRATIONS|NETWORK RULE/i);
  });

  it('is documented in the readme and the architecture page', () => {
    expect(readme).toContain('### The keep-right check');
    // Called by hand, the session's statement timeout bounds it: the readme sets the 15 minutes ZLens's call has.
    expect(readme).toMatch(/```sql\nALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 900;\nCALL ZLENS_APP\.app_public\.keep_right_check\(\);/);
    expect(readme).toContain('`core.keep_right`');
    expect(architecture).toContain('`core.keep_right_judge`');
    expect(architecture).not.toContain('The app has no UDFs');
  });
});

describe('a held answer at the agent tools, in setup.sql', () => {
  const body = (name: string) => setup.slice(setup.indexOf(`CREATE OR REPLACE PROCEDURE app_public.${name}(`), setup.indexOf(`GRANT USAGE ON PROCEDURE app_public.${name}(`));

  it('shows each listed answer\'s hold to app_user in a view: held, the reason in plain words, when; no totals', () => {
    expect(setup).toMatch(/CREATE OR REPLACE VIEW app_public\.certified_answer_holds AS\n\s+SELECT c\.name, c\.version, COALESCE\(k\.outcome = 'held', FALSE\) AS held,\n\s+IFF\(k\.outcome = 'held', k\.detail, NULL\) AS held_reason, IFF\(k\.outcome = 'held', k\.found_at, NULL\) AS held_since\n\s+FROM core\.certified_answers c\n\s+LEFT JOIN core\.keep_right k ON k\.name = c\.name AND k\.version = c\.version;/);
    expect(setup).toContain('GRANT SELECT ON VIEW app_public.certified_answer_holds TO APPLICATION ROLE app_user;');
    const view = setup.slice(setup.indexOf('CREATE OR REPLACE VIEW app_public.certified_answer_holds'), setup.indexOf('GRANT SELECT ON VIEW app_public.certified_answer_holds'));
    expect(view).not.toMatch(/totals|row_count|tokens/);
    // After the tables it reads.
    expect(setup.indexOf('CREATE OR REPLACE VIEW app_public.certified_answer_holds')).toBeGreaterThan(setup.indexOf('CREATE TABLE IF NOT EXISTS core.keep_right ('));
  });

  it('lists a held answer in find, marked held with the reason, and never runs one in run', () => {
    const find = body('find_certified_answers');
    expect(find).toContain("IFF(h.line IS NULL, s0.answer, OBJECT_INSERT(s0.answer::OBJECT, 'held', h.line)) AS answer");
    expect(find).toContain("WHERE k.outcome = 'held'");
    expect(find).toContain('h.version = s0.answer:version::NUMBER');
    // find and run say the same about a held answer.
    expect(find).toContain("' It is not certified now. Do not call any result for it certified.'");
    const run = body('run_certified_answer');
    expect(run).toContain("' It is not certified now. Do not call any result for it certified.'");
    expect(run).toContain('FROM app_public.certified_answer_holds h');
    expect(run).toMatch(/RETURN OBJECT_CONSTRUCT\('status', 'held', 'answer', answer_name, 'reason', held_reason, 'held_since', held_since,/);
    // Checked before anything runs, and nothing it returns for a hold carries rows or a Certified line.
    expect(run.indexOf("'status', 'held'")).toBeLessThan(run.indexOf('EXECUTE IMMEDIATE'));
    const heldReturn = run.slice(run.indexOf("RETURN OBJECT_CONSTRUCT('status', 'held'"), run.indexOf('END IF;', run.indexOf("RETURN OBJECT_CONSTRUCT('status', 'held'")));
    expect(heldReturn).not.toMatch(/'rows'|'line'|Certified:/);
  });

  it('says so in both tool descriptions, in one short clause each', () => {
    expect(setup).toContain('One marked held is not certified now, so do not run it.');
    expect(setup).toContain('or status held with the reason when its logic broke.');
  });

  it('records a hold and a release in History\'s change log', () => {
    const procedure = body('keep_right_check');
    expect(procedure).toContain('INSERT INTO core.history_log (commit_id, changed_at, changed_by, item, kind, version, change, certified)');
    expect(procedure).toContain("IFF(:outcome = 'held', 'held: ' || COALESCE(:reason, ''), 'released'), FALSE);");
    expect(readme).toContain('a row when the keep-right check holds a certified answer');
  });
});
