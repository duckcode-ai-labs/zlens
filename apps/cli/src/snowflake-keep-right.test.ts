import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KEEP_RIGHT_CALL_TIMEOUT_SECONDS,
  KeepRightCheck,
  keepRightAnswersFrom,
  keepRightCallStatement,
  keepRightHoldsFrom,
  keepRightReadStatements,
  keepRightResultFrom,
  keepRightRunFrom,
} from './snowflake-keep-right.js';

/**
 * The keep-right check, from the container (the ZLens app for Snowflake only): the CALL it sends, what it reads back,
 * and when it calls. Made-up names; nothing reaches Snowflake.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function stateFile(content?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-keep-right-'));
  roots.push(root);
  const file = join(root, 'local', 'keep-right.json');
  if (content !== undefined) {
    writeFileSync(join(root, 'keep-right.json'), JSON.stringify(content));
    return join(root, 'keep-right.json');
  }
  return file;
}

describe('the keep-right statements', () => {
  it('calls the app\'s own procedure with the trigger, the name as a string value, and the app name quoted when needed', () => {
    expect(keepRightCallStatement('ZLENS_APP', 'start')).toBe("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'start')");
    expect(keepRightCallStatement('ZLENS_APP', 'check_now', "it's")).toBe("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK('it''s', 'check_now')");
    expect(keepRightCallStatement('My App', 'daily')).toBe("CALL \"My App\".APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'daily')");
    expect(keepRightCallStatement('', 'daily')).toBeNull();
    const reads = keepRightReadStatements('ZLENS_APP')!;
    // Only the outcome of the version listed now: certifying again clears an old hold or note.
    expect(reads.answers).toContain('FROM ZLENS_APP.CORE.KEEP_RIGHT k JOIN ZLENS_APP.CORE.CERTIFIED_ANSWERS c ON c.name = k.name AND c.version = k.version ORDER BY k.name');
    expect(reads.lastRun).toContain('FROM ZLENS_APP.CORE.KEEP_RIGHT_RUNS WHERE ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1');
    // The call never names the list's own table, so the list's writes stay the only statements on it.
    expect(keepRightCallStatement('ZLENS_APP', 'certify')).not.toMatch(/CERTIFIED_ANSWERS/i);
  });

  it('reads the outcomes, the last run and the procedure\'s answer whatever case the driver gives', () => {
    expect(keepRightAnswersFrom([
      { NAME: 'sales_by_year', VERSION: '3', CHECKED_AT: new Date('2026-12-14T06:00:00Z'), OUTCOME: 'held', REASON: 'column_changed', DETAIL: 'Column AMOUNT in SALES.RETAIL.STORE_SALES is now text.', TABLES_CHANGED: '["SALES.RETAIL.STORE_SALES"]', OLD_TOTALS: null, NEW_TOTALS: null, FOUND_AT: '2026-12-14T06:00:00.000Z' },
      { name: 'q4_total', version: 1, outcome: 'note', reason: 'past_changed', old_totals: { rows: 1, TOTAL: 100 }, new_totals: '{"rows":1,"TOTAL":102}' },
      { name: '' },
    ])).toEqual([
      { name: 'sales_by_year', version: 3, checkedAt: '2026-12-14T06:00:00.000Z', outcome: 'held', reason: 'column_changed', detail: 'Column AMOUNT in SALES.RETAIL.STORE_SALES is now text.', tablesChanged: ['SALES.RETAIL.STORE_SALES'], oldTotals: null, newTotals: null, foundAt: '2026-12-14T06:00:00.000Z' },
      { name: 'q4_total', version: 1, checkedAt: null, outcome: 'note', reason: 'past_changed', detail: null, tablesChanged: null, oldTotals: { rows: 1, TOTAL: 100 }, newTotals: { rows: 1, TOTAL: 102 }, foundAt: null },
    ]);
    expect(keepRightRunFrom([])).toBeNull();
    expect(keepRightRunFrom([{ STARTED_AT: '2026-12-14T06:00:00Z', ENDED_AT: '2026-12-14T06:01:00Z', RUN_TRIGGER: 'daily', LOOKED_AT: 4, RERUN: 2, HELD: 0, NOTED: 1, ELAPSED_MS: 60000, QUERY_MS: 4200, STOPPED_EARLY: false }]))
      .toMatchObject({ trigger: 'daily', lookedAt: 4, rerun: 2, held: 0, noted: 1, queryMs: 4200, stoppedEarly: false, columnError: null, error: null });
    // A column list it could not read is shown, so it can be seen whether the column check works.
    expect(keepRightRunFrom([{ ENDED_AT: '2026-12-14T06:01:00Z', COLUMN_ERROR: 'SALES.RETAIL.STORE_SALES: Insufficient privileges' }]))
      .toMatchObject({ columnError: 'SALES.RETAIL.STORE_SALES: Insufficient privileges', tokenError: null });
    expect(keepRightResultFrom([{ KEEP_RIGHT_CHECK: '{"status":"done","looked_at":3,"rerun":1,"held":1,"notes":0,"query_ms":900}' }]))
      .toEqual({ status: 'done', lookedAt: 3, rerun: 1, held: 1, notes: 0, queryMs: 900 });
    expect(keepRightResultFrom([{ KEEP_RIGHT_CHECK: { status: 'skipped', last_run_at: '2026-12-14T06:00:00Z' } }]))
      .toEqual({ status: 'skipped', lastRunAt: '2026-12-14T06:00:00.000Z' });
    expect(keepRightResultFrom([])).toMatchObject({ status: 'failed' });
    expect(keepRightResultFrom([{ X: '{"status":"surprise"}' }])).toMatchObject({ status: 'failed' });
  });
});

describe('when the container calls the keep-right check', () => {
  const answer = (status: string, extra: Record<string, unknown> = {}) => [{ KEEP_RIGHT_CHECK: JSON.stringify({ status, ...extra }) }];

  it('runs the whole check after the first write when the last run is over a day old, then only new answers', async () => {
    const calls: string[] = [];
    const file = stateFile();
    const now = new Date('2026-12-14T06:00:00Z');
    const check = new KeepRightCheck({ appName: 'ZLENS_APP', query: async (sql) => { if (sql.startsWith('CALL')) calls.push(sql); return answer('done'); }, stateFile: file, now: () => now, log: () => undefined });
    await check.afterListWritten();
    await check.afterListWritten();
    expect(calls).toEqual([
      "CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'start')",
      "CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'certify')",
    ]);
    // It keeps the time of the whole check it ran, so the next start does not wake the warehouse to ask.
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ lastRunAt: '2026-12-14T06:00:00.000Z' });
  });

  it('skips the start run when a run ended in the last day, and keeps the time the procedure gives when it skips', async () => {
    const calls: string[] = [];
    const recent = new KeepRightCheck({ appName: 'ZLENS_APP', query: async (sql) => { if (sql.startsWith('CALL')) calls.push(sql); return answer('done'); }, stateFile: stateFile({ lastRunAt: '2026-12-14T00:00:00.000Z' }), now: () => new Date('2026-12-14T06:00:00Z'), log: () => undefined });
    await recent.afterListWritten();
    expect(calls).toEqual(["CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'certify')"]);

    const file = stateFile();
    const skipped = new KeepRightCheck({ appName: 'ZLENS_APP', query: async () => answer('skipped', { last_run_at: '2026-12-13T22:00:00Z' }), stateFile: file, log: () => undefined });
    await skipped.run('daily');
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ lastRunAt: '2026-12-13T22:00:00.000Z' });
  });

  it('makes one call at a time, and the same call asked for again while it waits is the same call', async () => {
    const calls: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => { release = done; });
    const check = new KeepRightCheck({ appName: 'ZLENS_APP', query: async (sql) => { if (sql.startsWith('CALL')) calls.push(sql); await gate; return answer('done'); }, log: () => undefined });
    const first = check.run('check_now');
    const second = check.run('certify');
    const third = check.run('certify');
    expect(third).toBe(second);
    expect(check.running()).toBe(true);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual([
      "CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'check_now')",
      "CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'certify')",
    ]);
    expect(check.running()).toBe(false);
  });

  it('bounds the run with a statement timeout of 900 seconds on its CALL alone', async () => {
    const sent: Array<[string, unknown]> = [];
    const check = new KeepRightCheck({ appName: 'ZLENS_APP', query: async (sql, options) => { sent.push([sql, options]); return answer('done'); }, log: () => undefined });
    await check.run('check_now');
    expect(KEEP_RIGHT_CALL_TIMEOUT_SECONDS).toBe(900);
    expect(sent.filter(([sql]) => sql.startsWith('CALL'))).toEqual([["CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'check_now')", { statementTimeoutSeconds: 900 }]]);
    // The reads of the holds after it keep the usual limit.
    expect(sent.filter(([sql]) => !sql.startsWith('CALL')).every(([, options]) => options === undefined)).toBe(true);
  });

  it('warns once when the call is refused, never throws, and waits for Snowflake to be connected', async () => {
    const warnings: string[] = [];
    let ready = false;
    let calls = 0;
    const check = new KeepRightCheck({ appName: 'ZLENS_APP', ready: () => ready, query: async () => { calls += 1; throw new Error('Insufficient privileges'); }, warn: (message) => warnings.push(message) });
    expect(await check.run('daily')).toBeUndefined();
    expect(calls).toBe(0);
    ready = true;
    expect(await check.run('daily')).toMatchObject({ status: 'failed', message: 'Insufficient privileges' });
    await check.run('check_now');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('The keep-right check did not run (Insufficient privileges)');
  });

  it('runs daily while ZLens runs, and stops when told', async () => {
    const calls: string[] = [];
    const check = new KeepRightCheck({ appName: 'ZLENS_APP', query: async (sql) => { if (sql.startsWith('CALL')) calls.push(sql); return answer('done'); }, dailyMs: 20, log: () => undefined });
    check.startDaily();
    await new Promise((done) => setTimeout(done, 70));
    check.stop();
    const seen = calls.length;
    expect(seen).toBeGreaterThan(0);
    expect(calls.every((sql) => sql.endsWith("'daily')"))).toBe(true);
    await new Promise((done) => setTimeout(done, 50));
    expect(calls.length).toBe(seen);
    expect(await check.run('check_now')).toBeUndefined();
  });

  it('reads the holds after each call, keeps them for the next start, and keeps the last ones when a read fails', async () => {
    const file = stateFile();
    const seen: Array<Record<string, unknown>> = [];
    let failRead = false;
    const outcomes = [
      { NAME: 'sales_by_year', VERSION: 2, OUTCOME: 'held', REASON: 'join_doubles', DETAIL: 'The join on ID in CUSTOMERS now matches more than one row, so it can count rows twice.', FOUND_AT: '2026-12-14T06:00:00Z' },
      { NAME: 'q4_total', VERSION: 1, OUTCOME: 'note', REASON: 'past_changed' },
      { NAME: 'orders', VERSION: 1, OUTCOME: 'ok' },
    ];
    const query = async (sql: string) => {
      if (sql.startsWith('CALL')) return answer('done');
      if (failRead) throw new Error('warehouse suspended');
      return outcomes;
    };
    const check = new KeepRightCheck({ appName: 'ZLENS_APP', query, stateFile: file, onHolds: (holds) => seen.push(holds), log: () => undefined });
    await check.run('check_now');
    const held = { sales_by_year: { reason: 'The join on ID in CUSTOMERS now matches more than one row, so it can count rows twice.', foundAt: '2026-12-14T06:00:00.000Z', version: 2 } };
    expect(seen).toEqual([held]);
    // A note is never a hold.
    expect(keepRightHoldsFrom(keepRightAnswersFrom(outcomes))).toEqual(held);
    failRead = true;
    await check.run('daily');
    expect(seen).toHaveLength(1);
    // The next start serves them before it reads again.
    const restarted: Array<Record<string, unknown>> = [];
    new KeepRightCheck({ appName: 'ZLENS_APP', query, stateFile: file, onHolds: (holds) => restarted.push(holds) });
    expect(restarted).toEqual([held]);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ lastRunAt: expect.any(String), holds: held });
  });

  it('is off, and sends nothing, when the app has no usable name', async () => {
    let calls = 0;
    const check = new KeepRightCheck({ appName: '', query: async () => { calls += 1; return []; } });
    expect(check.enabled).toBe(false);
    check.startDaily();
    expect(await check.afterListWritten()).toBeUndefined();
    expect(await check.run('check_now')).toBeUndefined();
    expect(calls).toBe(0);
  });
});
