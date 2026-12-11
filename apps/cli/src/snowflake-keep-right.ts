import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CertifiedAnswerHold } from '@zlens/core';
import { appCoreTable } from './history/history-sql-log.js';
import { sqlTextLiteral } from './snowflake-certified-answers.js';

/**
 * THE KEEP-RIGHT CHECK, FROM THE CONTAINER (the ZLens app for Snowflake only).
 *
 * A certified answer is approved logic, not a frozen number. The check itself is the app's procedure
 * `app_public.keep_right_check` (setup.sql): it re-runs each certified answer inside Snowflake and holds one only when
 * its logic breaks (it stops running, a column it references is gone or changed type, a join key that was unique has
 * duplicates, or it returns nothing where it had rows). A number that grows or dips never holds an answer; a past
 * period that moved by more than 1% is only a note to the approver. It works while ZLens is stopped, so an admin's
 * own daily task can call it too.
 *
 * The container calls it:
 * - right after it writes the list of certified answers (a certification or a new certified version), for the
 *   answers with no baseline yet (`certify`);
 * - when ZLens starts, after that first write, if the last run it knows of is over a day old (`start`);
 * - once a day while ZLens runs (`daily`);
 * - when the person presses Check now (`check_now`).
 *
 * These calls are server work, not someone using ZLens: they never touch the idle stop, so ZLens still stops after
 * its idle minutes. One call at a time; a refused or failed call warns once and changes nothing else. The procedure
 * itself does one run at a time, skips `start` and `daily` when a run ended in the last 23 hours, and spends nothing
 * when there are no certified answers.
 */

export const KEEP_RIGHT_ROUTE = '/api/snowflake-app/keep-right';
export const KEEP_RIGHT_CHECK_ROUTE = '/api/snowflake-app/keep-right/check';
export const KEEP_RIGHT_DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The run's limit, as the call's own Snowflake statement timeout: the procedure runs each query in turn and cannot
 * stop one itself, so its caller bounds the run. Sent with the CALL alone; ZLens's other statements keep their own
 * limits. An answer still running then stays "not checked" that day (the procedure records that before its queries).
 */
export const KEEP_RIGHT_CALL_TIMEOUT_SECONDS = 900;

export type KeepRightTrigger = 'start' | 'daily' | 'check_now' | 'certify';
export type KeepRightOutcome = 'unchanged' | 'ok' | 'first_check' | 'held' | 'note' | 'not_checked';
export type KeepRightReason = 'stopped_running' | 'column_changed' | 'join_doubles' | 'now_empty' | 'past_changed';

/** What the procedure returned. */
export interface KeepRightCallResult {
  status: 'done' | 'busy' | 'skipped' | 'nothing' | 'refused' | 'error' | 'failed';
  message?: string;
  runId?: string;
  lookedAt?: number;
  rerun?: number;
  held?: number;
  notes?: number;
  queryMs?: number;
  lastRunAt?: string;
}

/** One answer's latest outcome, as `core.keep_right` holds it. */
export interface KeepRightAnswer {
  name: string;
  version: number | null;
  checkedAt: string | null;
  outcome: KeepRightOutcome | string;
  reason: KeepRightReason | string | null;
  detail: string | null;
  tablesChanged: string[] | null;
  oldTotals: Record<string, number> | null;
  newTotals: Record<string, number> | null;
  foundAt: string | null;
}

/** The latest finished run, as `core.keep_right_runs` holds it. */
export interface KeepRightRun {
  startedAt: string | null;
  endedAt: string | null;
  trigger: string | null;
  onlyName: string | null;
  lookedAt: number | null;
  rerun: number | null;
  held: number | null;
  noted: number | null;
  elapsedMs: number | null;
  /** How long its queries ran on the warehouse. */
  queryMs: number | null;
  stoppedEarly: boolean;
  tokenError: string | null;
  /** The first table whose columns it could not list (that table was judged on nothing), and why. */
  columnError: string | null;
  error: string | null;
}

/** The app's own object `<app>.<schema>.<name>`, with the app's name quoted when it needs to be. */
function appObject(appName: string, schema: string, name: string): string | null {
  const table = appCoreTable(appName, name);
  return table ? `${table.slice(0, table.length - `.CORE.${name}`.length)}.${schema}.${name}` : null;
}

export function keepRightProcedure(appName: string): string | null {
  return appObject(appName, 'APP_PUBLIC', 'KEEP_RIGHT_CHECK');
}

export function keepRightCallStatement(appName: string, trigger: KeepRightTrigger, onlyName?: string): string | null {
  const procedure = keepRightProcedure(appName);
  return procedure ? `CALL ${procedure}(${onlyName ? sqlTextLiteral(onlyName) : 'NULL'}, '${trigger}')` : null;
}

/**
 * The two reads the Saved queries page needs: the latest outcome of each answer for the version listed now (an outcome
 * of an earlier version, or of an answer no longer listed, is not shown: certifying again clears it), and the latest
 * finished run.
 */
export function keepRightReadStatements(appName: string): { answers: string; lastRun: string } | null {
  const outcomes = appCoreTable(appName, 'KEEP_RIGHT');
  const runs = appCoreTable(appName, 'KEEP_RIGHT_RUNS');
  const listed = appCoreTable(appName, 'CERTIFIED_ANSWERS');
  if (!outcomes || !runs || !listed) return null;
  return {
    answers: `SELECT k.name, k.version, k.checked_at, k.outcome, k.reason, k.detail, k.tables_changed, k.old_totals, k.new_totals, k.found_at FROM ${outcomes} k JOIN ${listed} c ON c.name = k.name AND c.version = k.version ORDER BY k.name`,
    lastRun: `SELECT started_at, ended_at, run_trigger, only_name, looked_at, rerun, held, noted, elapsed_ms, query_ms, stopped_early, token_error, column_error, error FROM ${runs} WHERE ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
  };
}

/** A column read from a row whatever case the driver gives its name in. */
function field(row: Record<string, unknown>, name: string): unknown {
  if (name in row) return row[name];
  const upper = name.toUpperCase();
  if (upper in row) return row[upper];
  const found = Object.keys(row).find((key) => key.toLowerCase() === name.toLowerCase());
  return found ? row[found] : undefined;
}

/** A VARIANT as the driver gives it: an object, or JSON text. */
function variant(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const count = (value: unknown): number | null => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
};
const time = (value: unknown): string | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  return null;
};
const totals = (value: unknown): Record<string, number> | null => {
  const parsed = variant(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const number = count(entry);
    if (number !== null) out[key] = number;
  }
  return out;
};

export function keepRightAnswersFrom(rows: Array<Record<string, unknown>>): KeepRightAnswer[] {
  return rows.flatMap((row) => {
    const name = text(field(row, 'name'));
    if (!name) return [];
    const changed = variant(field(row, 'tables_changed'));
    return [{
      name,
      version: count(field(row, 'version')),
      checkedAt: time(field(row, 'checked_at')),
      outcome: text(field(row, 'outcome')) ?? 'not_checked',
      reason: text(field(row, 'reason')),
      detail: text(field(row, 'detail')),
      tablesChanged: Array.isArray(changed) ? changed.filter((entry): entry is string => typeof entry === 'string') : null,
      oldTotals: totals(field(row, 'old_totals')),
      newTotals: totals(field(row, 'new_totals')),
      foundAt: time(field(row, 'found_at')),
    }];
  });
}

export function keepRightRunFrom(rows: Array<Record<string, unknown>>): KeepRightRun | null {
  const row = rows[0];
  if (!row) return null;
  const stopped = field(row, 'stopped_early');
  return {
    startedAt: time(field(row, 'started_at')),
    endedAt: time(field(row, 'ended_at')),
    trigger: text(field(row, 'run_trigger')),
    onlyName: text(field(row, 'only_name')),
    lookedAt: count(field(row, 'looked_at')),
    rerun: count(field(row, 'rerun')),
    held: count(field(row, 'held')),
    noted: count(field(row, 'noted')),
    elapsedMs: count(field(row, 'elapsed_ms')),
    queryMs: count(field(row, 'query_ms')),
    stoppedEarly: stopped === true || stopped === 'true' || stopped === 1,
    tokenError: text(field(row, 'token_error')),
    columnError: text(field(row, 'column_error')),
    error: text(field(row, 'error')),
  };
}

/** The procedure's answer: the first value of the first row, an object or its JSON. */
export function keepRightResultFrom(rows: Array<Record<string, unknown>>): KeepRightCallResult {
  const first = rows[0];
  const value = first ? variant(Object.values(first)[0]) : null;
  if (!value || typeof value !== 'object') return { status: 'failed', message: 'The keep-right check gave no answer.' };
  const result = value as Record<string, unknown>;
  const status = text(result.status);
  const known = ['done', 'busy', 'skipped', 'nothing', 'refused', 'error'] as const;
  return {
    status: (known as readonly string[]).includes(status ?? '') ? status as KeepRightCallResult['status'] : 'failed',
    ...(text(result.message) ? { message: text(result.message)! } : {}),
    ...(text(result.run_id) ? { runId: text(result.run_id)! } : {}),
    ...(count(result.looked_at) !== null ? { lookedAt: count(result.looked_at)! } : {}),
    ...(count(result.rerun) !== null ? { rerun: count(result.rerun)! } : {}),
    ...(count(result.held) !== null ? { held: count(result.held)! } : {}),
    ...(count(result.notes) !== null ? { notes: count(result.notes)! } : {}),
    ...(count(result.query_ms) !== null ? { queryMs: count(result.query_ms)! } : {}),
    ...(time(result.last_run_at) ? { lastRunAt: time(result.last_run_at)! } : {}),
  };
}

export interface KeepRightCheckOptions {
  /** The installed app's name (its database), from ZLENS_SNOWFLAKE_APP_NAME. */
  appName: string;
  /** A statement on the app's connection; the CALL passes its own statement timeout. */
  query: (sql: string, options?: { statementTimeoutSeconds?: number }) => Promise<Array<Record<string, unknown>>>;
  /** Whether the app can be reached now (the project's connection is Snowflake's). */
  ready?: () => boolean;
  /** Where the last run ZLens knows of is kept (`.dql/local/keep-right.json`), so a start does not wake the warehouse to ask. */
  stateFile?: string;
  /** Once a day by default. */
  dailyMs?: number;
  warn?: (message: string) => void;
  log?: (message: string) => void;
  now?: () => Date;
  /**
   * The held answers, by name, each time ZLens reads them: at start from the state file (the last ones it read), then
   * after each call and each read for the page. The server serves them as not certified.
   */
  onHolds?: (holds: Record<string, CertifiedAnswerHold>) => void;
}

/** The held answers among the outcomes, by name: what broke, when it was found, and the version it holds. */
export function keepRightHoldsFrom(answers: KeepRightAnswer[]): Record<string, CertifiedAnswerHold> {
  const holds: Record<string, CertifiedAnswerHold> = {};
  for (const answer of answers) {
    if (answer.outcome !== 'held') continue;
    holds[answer.name] = {
      reason: answer.detail ?? 'Its logic changed since it was certified.',
      ...(answer.foundAt ? { foundAt: answer.foundAt } : {}),
      ...(answer.version !== null ? { version: answer.version } : {}),
    };
  }
  return holds;
}

interface KeepRightState {
  lastRunAt?: string;
  holds?: Record<string, CertifiedAnswerHold>;
}

/**
 * Calls the app's keep-right check from the container (see the top of this file). Off the app (no usable name), it
 * does nothing.
 */
export class KeepRightCheck {
  private readonly procedure: string | null;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, Promise<KeepRightCallResult | undefined>>();
  private inFlight = 0;
  private startPending = true;
  private warned = false;
  private stopped = false;
  private daily: ReturnType<typeof setInterval> | undefined;
  private last: KeepRightCallResult | undefined;

  constructor(private readonly options: KeepRightCheckOptions) {
    this.procedure = keepRightProcedure(options.appName);
    // The holds ZLens last read, until it reads them again: a held answer is never served as certified at a start.
    const saved = this.procedure ? this.readState().holds : undefined;
    if (saved && Object.keys(saved).length) this.options.onHolds?.(saved);
  }

  get enabled(): boolean {
    return Boolean(this.procedure) && !this.stopped;
  }

  /** A call is going, or waiting for one. */
  running(): boolean {
    return this.inFlight > 0;
  }

  lastResult(): KeepRightCallResult | undefined {
    return this.last;
  }

  private readState(): KeepRightState {
    if (!this.options.stateFile || !existsSync(this.options.stateFile)) return {};
    try {
      const saved = JSON.parse(readFileSync(this.options.stateFile, 'utf-8')) as { lastRunAt?: unknown; holds?: unknown };
      const holds = saved.holds && typeof saved.holds === 'object' && !Array.isArray(saved.holds)
        ? Object.fromEntries(Object.entries(saved.holds as Record<string, CertifiedAnswerHold>).filter(([, hold]) => hold && typeof hold.reason === 'string'))
        : undefined;
      return { ...(typeof saved.lastRunAt === 'string' ? { lastRunAt: saved.lastRunAt } : {}), ...(holds ? { holds } : {}) };
    } catch {
      return {};
    }
  }

  private writeState(change: KeepRightState): void {
    if (!this.options.stateFile) return;
    try {
      mkdirSync(dirname(this.options.stateFile), { recursive: true });
      writeFileSync(this.options.stateFile, `${JSON.stringify({ ...this.readState(), ...change }, null, 2)}\n`, 'utf-8');
    } catch {
      // Not kept: the next start asks the procedure, which skips when a run is recent, and reads the holds again.
    }
  }

  /** The last full run ZLens knows of (its own, or one the procedure told it about). */
  lastRunAt(): string | undefined {
    return this.readState().lastRunAt;
  }

  private remember(at: string): void {
    this.writeState({ lastRunAt: at });
  }

  /** Takes the outcomes ZLens just read: the held answers go to the server, and are kept for the next start. */
  applyAnswers(answers: KeepRightAnswer[]): void {
    if (!this.enabled) return;
    const holds = keepRightHoldsFrom(answers);
    this.writeState({ holds });
    this.options.onHolds?.(holds);
  }

  /** Reads the outcomes again (one short read on the app's warehouse). Never throws; keeps the last holds on a failure. */
  async refreshHolds(): Promise<KeepRightAnswer[] | undefined> {
    const reads = keepRightReadStatements(this.options.appName);
    if (!reads || !this.enabled || (this.options.ready && !this.options.ready())) return undefined;
    try {
      const answers = keepRightAnswersFrom(await this.options.query(reads.answers));
      this.applyAnswers(answers);
      return answers;
    } catch {
      return undefined;
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * After the list of certified answers was written. The first time since ZLens started, the start run when the last
   * one is over a day old; otherwise (and after that) a check of the answers with no baseline yet.
   */
  afterListWritten(): Promise<KeepRightCallResult | undefined> {
    if (!this.enabled) return Promise.resolve(undefined);
    if (this.startPending) {
      this.startPending = false;
      const last = Date.parse(this.lastRunAt() ?? '');
      if (Number.isNaN(last) || this.now().getTime() - last >= KEEP_RIGHT_DAY_MS) return this.run('start');
    }
    return this.run('certify');
  }

  /** Once a day while ZLens runs. Server work: it never counts as someone using ZLens. */
  startDaily(): void {
    if (!this.enabled || this.daily) return;
    this.daily = setInterval(() => { void this.run('daily'); }, this.options.dailyMs ?? KEEP_RIGHT_DAY_MS);
    this.daily.unref?.();
  }

  /** One call at a time; the same call asked for again while it waits is the same call. */
  run(trigger: KeepRightTrigger, onlyName?: string): Promise<KeepRightCallResult | undefined> {
    const statement = keepRightCallStatement(this.options.appName, trigger, onlyName);
    if (!statement || this.stopped) return Promise.resolve(undefined);
    const waiting = this.pending.get(statement);
    if (waiting) return waiting;
    this.inFlight += 1;
    const next = this.tail.then(async () => {
      this.pending.delete(statement);
      try {
        return await this.call(statement, trigger, onlyName);
      } finally {
        this.inFlight -= 1;
      }
    });
    this.pending.set(statement, next);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async call(statement: string, trigger: KeepRightTrigger, onlyName: string | undefined): Promise<KeepRightCallResult | undefined> {
    if (this.stopped) return undefined;
    if (this.options.ready && !this.options.ready()) return undefined;
    let result: KeepRightCallResult;
    try {
      result = keepRightResultFrom(await this.options.query(statement, { statementTimeoutSeconds: KEEP_RIGHT_CALL_TIMEOUT_SECONDS }));
    } catch (error) {
      result = { status: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
    this.last = result;
    const full = !onlyName && trigger !== 'certify';
    if (full && (result.status === 'done' || result.status === 'nothing')) this.remember(this.now().toISOString());
    if (full && result.status === 'skipped' && result.lastRunAt) this.remember(result.lastRunAt);
    // What the check found (or a run an admin's task made since): the holds, read again.
    if (result.status !== 'failed' && result.status !== 'error' && result.status !== 'refused') await this.refreshHolds();
    if (result.status === 'failed' || result.status === 'error') {
      if (!this.warned) {
        this.warned = true;
        (this.options.warn ?? console.warn)(
          `[zlens] The keep-right check did not run (${result.message ?? 'no reason given'}). Certified answers work as before; it is tried again at the next check.`,
        );
      }
    } else if (result.status === 'done') {
      (this.options.log ?? console.log)(
        `[zlens] Keep-right check (${trigger}): looked at ${result.lookedAt ?? 0}, re-ran ${result.rerun ?? 0}, held ${result.held ?? 0}, notes ${result.notes ?? 0}.`,
      );
    }
    return result;
  }

  stop(): void {
    this.stopped = true;
    if (this.daily) clearInterval(this.daily);
    this.daily = undefined;
  }
}
