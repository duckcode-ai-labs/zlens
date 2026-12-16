/**
 * The two-stage setup of a warehouse project (onboarding design "pick your
 * data, fast first, details later", P3):
 *
 * 1. "read": names, types, comments and declared keys of the schemas the
 *    person chose. Metadata only, no table is scanned. When it is done the
 *    project is Ready: Ask answers from the catalog alone ("draft first").
 * 2. "check": the data checks behind the drafted models (keys, joins, rules)
 *    and the search index, in the background. When they land, the drafts
 *    wait for review and answers get better.
 *
 * Each stage runs as a background operation. What they did is kept in
 * `.dql/local/warehouse-setup.json`, so a restart, an idle stop or an upgrade
 * knows where setup stands.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { launcherAskReadiness, type LauncherAskReadiness, type SetupStatusRow } from './setup-status-sql.js';

export type SetupStageState = 'running' | 'done' | 'failed' | 'stopped';

export interface SetupReadStage {
  state: SetupStageState;
  operationId?: string;
  startedAt?: string;
  at?: string;
  /** Tables and views read. */
  relations?: number;
  /** Optional reads that failed (keys, comments, views), in plain words. */
  warnings?: string[];
  error?: string;
}

export interface SetupCheckStage {
  state: SetupStageState | 'off';
  operationId?: string;
  startedAt?: string;
  at?: string;
  /** The drafts waiting for review. */
  proposalId?: string;
  drafted?: number;
  search?: 'meaning' | 'words';
  searchNote?: string;
  error?: string;
  /** What could not be checked, by table (onboarding design P4). */
  problems?: Array<{ relations: string[]; kind: string; text: string }>;
  /** Tables checked on a block sample (over the row budget). */
  sampled?: number;
  /** Statements answered from an earlier run: what a resume did not ask again. */
  resumed?: number;
  /**
   * "Check faster" (onboarding design P7): the size the checks ran on, whether the app's warehouse was resized
   * (and so must go back to X-Small), or why the resize was refused.
   */
  warehouse?: { size: string; resized: boolean; refused?: string };
  /**
   * What the drafts hold, in the words Guided Setup's "Draft my models" says (onboarding design D8): models
   * and joins drafted from so many tables, the Domain they go in, the staging copies left out.
   */
  summary?: {
    models: number;
    joins: number;
    relations: number;
    validated: boolean;
    sampled: number;
    /** Tables read but over the draft budget, left for Modeling to draft. */
    leftOut?: number;
    domain?: string;
    stagingHidden?: Array<{ relation: string; finalRelation: string }>;
    readNotes?: string[];
  };
}

export interface WarehouseSetupStateV1 {
  version: 1;
  connectionId: string;
  scopes: Array<{ catalogOrDatabase: string; schemas: string[] }>;
  /** Run the data checks in the background once names are read (decision D3: on by default). */
  check: boolean;
  /** "Check faster": the size of the app's own warehouse for the checks (decision D6); X-Small when absent. */
  checkSize?: string;
  /**
   * How the checks draft (Guided Setup's Rename and "Show staging tables", onboarding design D8): the Domain
   * the drafts go in, and staging copies drafted too. A check run again keeps them, and asks the warehouse
   * only what its earlier runs did not.
   */
  draft?: { domain?: string; includeStaging?: boolean };
  read: SetupReadStage;
  checks?: SetupCheckStage;
}

/** Words a driver uses when a statement ran into its time limit (Snowflake's own cancel, any driver's deadline). */
const TIME_LIMIT = /\bSQL execution canceled\b|exceeded the \d+ ?ms deadline|statement reached its statement or warehouse timeout|statement timed out/i;

/**
 * A setup error in plain words, for the Setup page, the strip, the banner and the launcher alike (they all read it
 * from here): a statement that ran into its time limit says so, never "SQL execution canceled" or "exceeded the
 * 60000ms deadline" (the Snowflake large test, 26 Nov 2026). Other errors keep their own words.
 */
export function plainSetupError(message: string): string {
  if (isStaleProposalError(message)) return DATA_CHANGED_WHILE_CHECKING;
  if (!TIME_LIMIT.test(message)) return message;
  const deadline = /exceeded the (\d+) ?ms deadline/i.exec(message);
  const seconds = deadline ? Math.round(Number(deadline[1]) / 1000) : undefined;
  return `a statement took longer than ${seconds ? `${seconds} seconds` : 'its time limit'}, so ZLens stopped it`;
}

/**
 * The checks drafted from the project as it was when they started, and the project changed before the drafts were
 * written (an import, a save): the drafting's own words, "Project sources changed before the authoring proposal was
 * previewed", said nothing a person could act on (bug 15, V18 p25). The strip and the Setup page say this instead,
 * and offer Check again.
 */
export const DATA_CHANGED_WHILE_CHECKING = 'your data changed while ZLens was checking it';
const STALE_PROPOSAL = /Project sources changed before the authoring proposal was previewed/i;

/** Whether a setup error is the project changing while the checks drafted (PROPOSAL_STALE). */
export function isStaleProposalError(message: string): boolean {
  return STALE_PROPOSAL.test(message);
}

/**
 * Draft, and when the project changed while it drafted (PROPOSAL_STALE), draft once more by itself from the project
 * as it is then. `draft` reads the project anew each time; the checks' kept answers make the second run quick. A
 * second change in a row fails as before, in plain words (`plainSetupError`).
 */
export async function draftOnceMoreIfDataChanged<T>(draft: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await draft();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'PROPOSAL_STALE' || signal?.aborted) throw error;
    console.warn('[zlens] The project changed while the checks drafted: drafting once more from the project as it is now.');
    return draft();
  }
}

/** Whether a check failure is a statement that ran into its time limit. */
export function isTimeLimitError(message: string): boolean {
  return TIME_LIMIT.test(message);
}

/** What the Setup page says of tables a background check skipped at its time limit, and that Ask still uses them. */
export function timeLimitProblemText(names: string, tables: number, seconds: number): string {
  const one = tables <= 1;
  return `${names}: not checked. A check took longer than the ${seconds}-second limit for background checks, so ZLens skipped it, and the drafts do not rely on it. Ask can still use ${one ? 'it' : 'them'}: ${one ? 'its' : 'their'} columns were read.`;
}

/** A value of one kind met a column of another: Snowflake's "Numeric value 'Components' is not recognized", and its kin. */
const KIND_MISMATCH = /\b(?:numeric|timestamp|date|time|boolean)(?: value)? '.*' is not recognized|is not recognized as a valid|can ?not convert|cannot be cast|invalid input syntax for|conversion error|could not convert|invalid argument types|operator does not exist|incompatible types?/i;
/** The role may not read a table, or the table is gone. */
const NO_ACCESS = /does not exist or not authorized|insufficient privileges|not authorized|permission denied|access denied/i;
/** A column the check names is not in the table (any more). */
const MISSING_COLUMN = /invalid identifier|column .* does not exist|referenced column .* not found/i;
/** The warehouse's own words for a failed statement, as a check kept them. */
const WAREHOUSE_WORDS = /^(?:Snowflake query failed|SQL compilation error|Snowflake connection failed)\b/i;

/**
 * A background check that failed, in plain words for Settings › Database and the Setup page: what it means for the
 * drafts, never the warehouse's own error (L2, V18 p25: "a check failed: Snowflake query failed: Numeric value
 * 'Components' is not recognized", eight times). The raw error goes to the server log where the check failed. A check
 * on two tables (or more) is a join's.
 */
export function plainCheckFailure(error: string, tables: number): string {
  const join = tables >= 2;
  if (KIND_MISMATCH.test(error)) {
    return join
      ? 'the columns that join these tables hold different kinds of values, so this join was skipped.'
      : 'a column holds a different kind of value than the check expected, so this check was skipped.';
  }
  if (NO_ACCESS.test(error)) return `ZLens may not read ${join ? 'one of these tables' : 'this table'}, so this ${join ? 'join' : 'check'} was skipped.`;
  if (MISSING_COLUMN.test(error)) return `a column this check reads is not in the table, so this ${join ? 'join' : 'check'} was skipped.`;
  return `the warehouse could not run this check, so this ${join ? 'join' : 'check'} was skipped.`;
}

/** Whether a join's validation note is the warehouse's own error (ZLens's own reasons start "not validated:"). */
export function isWarehouseError(text: string): boolean {
  return WAREHOUSE_WORDS.test(text.trim()) || KIND_MISMATCH.test(text) || NO_ACCESS.test(text) || MISSING_COLUMN.test(text);
}

/**
 * A setup state saved by an earlier build says its errors the same plain way: a time-out kept as a failed check
 * ("a check failed: Snowflake query failed: SQL execution canceled") reads as one, and any other failed check or
 * join reads in plain words, not in the warehouse's (L2).
 */
function withPlainErrors(state: WarehouseSetupStateV1, statementSeconds = 60): WarehouseSetupStateV1 {
  const read = state.read.error && isTimeLimitError(state.read.error) ? { ...state.read, error: plainSetupError(state.read.error) } : state.read;
  let checks = state.checks;
  if (checks?.error && (isTimeLimitError(checks.error) || isStaleProposalError(checks.error))) checks = { ...checks, error: plainSetupError(checks.error) };
  const raw = (problem: { kind: string; text: string }) => (problem.kind === 'failed' && problem.text.includes(': a check failed: '))
    || (problem.kind === 'join' && problem.text.includes(': join not checked: ') && isWarehouseError(problem.text.split(': join not checked: ').slice(1).join(': join not checked: ')));
  if (checks?.problems?.some(raw)) {
    checks = {
      ...checks,
      problems: checks.problems.map((problem) => {
        if (!raw(problem)) return problem;
        if (problem.kind === 'join') {
          const [names] = problem.text.split(': join not checked: ');
          return { ...problem, text: `${names}: ${plainCheckFailure(problem.text, Math.max(2, problem.relations.length))}` };
        }
        const [names = problem.text, ...rest] = problem.text.split(': a check failed: ');
        if (isTimeLimitError(problem.text)) return { ...problem, kind: 'too_big', text: timeLimitProblemText(names, problem.relations.length, statementSeconds) };
        return { ...problem, text: `${names}: ${plainCheckFailure(rest.join(': a check failed: '), problem.relations.length)}` };
      }),
    };
  }
  return read === state.read && checks === state.checks ? state : { ...state, read, ...(checks ? { checks } : {}) };
}

export function warehouseSetupStatePath(projectRoot: string): string {
  return join(projectRoot, '.dql', 'local', 'warehouse-setup.json');
}

export function readWarehouseSetupState(projectRoot: string): WarehouseSetupStateV1 | null {
  const path = warehouseSetupStatePath(projectRoot);
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf-8')) as WarehouseSetupStateV1;
    return value?.version === 1 && value.read && Array.isArray(value.scopes) ? withPlainErrors(value) : null;
  } catch {
    return null;
  }
}

export function writeWarehouseSetupState(projectRoot: string, state: WarehouseSetupStateV1): void {
  const path = warehouseSetupStatePath(projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  renameSync(temporary, path);
}

/** A stage that was running when ZLens stopped did not finish: it says so. */
export function settleInterruptedStages(state: WarehouseSetupStateV1, running: (operationId: string | undefined) => boolean): WarehouseSetupStateV1 {
  const interrupted = 'ZLens stopped before this finished. Start it again to continue.';
  const read = state.read.state === 'running' && !running(state.read.operationId)
    ? { ...state.read, state: 'failed' as const, error: interrupted }
    : state.read;
  const checks = state.checks?.state === 'running' && !running(state.checks.operationId)
    ? { ...state.checks, state: 'failed' as const, error: interrupted }
    : state.checks;
  return read === state.read && checks === state.checks ? state : { ...state, read, ...(checks ? { checks } : {}) };
}

/**
 * Where setup stands, in one word:
 * - `choose`: nothing read yet, the person chooses what ZLens reads;
 * - `reading`: names are being read;
 * - `ready`: names are read, Ask works; the checks are off or not started;
 * - `checking`: ready, and the checks run in the background;
 * - `checked`: the checks are done; their drafts wait for review until someone saves or discards them;
 * - `failed` / `stopped`: the read failed or was stopped (a failed or stopped
 *   check leaves setup `ready`, with the check's own state saying why).
 */
export type WarehouseSetupStage = 'choose' | 'reading' | 'ready' | 'checking' | 'checked' | 'failed' | 'stopped';

export function warehouseSetupStage(state: WarehouseSetupStateV1 | null): WarehouseSetupStage {
  if (!state) return 'choose';
  if (state.read.state === 'running') return 'reading';
  if (state.read.state === 'failed') return 'failed';
  if (state.read.state === 'stopped') return 'stopped';
  if (state.checks?.state === 'running') return 'checking';
  if (state.checks?.state === 'done') return 'checked';
  return 'ready';
}

/**
 * Setup in one line, with numbers where there are any: what the launcher page
 * shows before ZLens opens (onboarding design P5, `core.setup_status`). With
 * Ask's readiness (fix plan risk 3), the row carries it for the launcher, and
 * a line that says "ZLens is ready to ask." says Ask's own headline instead
 * while Ask's Snowflake Cortex is not set up.
 *
 * `draftsWaiting` says whether drafts still wait for review (asked only once
 * the checks are done). Without it, the checks' own drafts are taken to wait.
 */
export function setupStatusLine(
  state: WarehouseSetupStateV1 | null,
  operation: { status: string; progress: number; message: string; type: string } | null,
  askReadiness?: Parameters<typeof launcherAskReadiness>[0],
  options: { draftsWaiting?: () => boolean } = {},
): SetupStatusRow & { stage: WarehouseSetupStage } {
  return withAskReadiness(setupStageLine(state, operation, options.draftsWaiting), launcherAskReadiness(askReadiness));
}

function withAskReadiness<T extends SetupStatusRow>(row: T, ask: LauncherAskReadiness | undefined): T {
  if (!ask) return row;
  const notReady = ask.state !== 'ready' && ask.headline;
  return { ...row, ...(notReady ? { line: row.line.replace('ZLens is ready to ask.', ask.headline!) } : {}), askReadiness: ask };
}

function setupStageLine(
  state: WarehouseSetupStateV1 | null,
  operation: { status: string; progress: number; message: string; type: string } | null,
  draftsWaiting?: () => boolean,
): { stage: WarehouseSetupStage; line: string; percent: number | null } {
  const stage = warehouseSetupStage(state);
  const running = operation && (operation.status === 'running' || operation.status === 'queued') ? operation : null;
  switch (stage) {
    case 'choose':
      return { stage, line: 'Open ZLens and choose the data it reads.', percent: null };
    case 'reading': {
      // The operation's own words, without the database's name: the launcher's row names nothing of the person's.
      const words = running?.message && /^Reading (names|keys and comments)/.test(running.message) ? running.message : 'Reading names.';
      return { stage, line: words.replace(/ in [^:(]+?(?= ?[:(])/, ''), percent: running?.progress ?? null };
    }
    case 'failed':
      return { stage, line: `ZLens could not read the chosen schemas: ${state?.read.error ?? 'unknown error'}`, percent: null };
    case 'stopped':
      return { stage, line: 'Reading was stopped. Open ZLens to start it again.', percent: null };
    case 'checking': {
      // The check stage's share of its own work: 50–92 of the operation's 0–100 is the checks, then the index.
      const percent = running ? Math.max(0, Math.min(100, Math.round(((running.progress - 50) / 49) * 100))) : null;
      return { stage, line: `ZLens is ready to ask. Background checks: ${percent ?? 0}%.`, percent };
    }
    case 'checked': {
      const problems = state?.checks?.problems?.length ?? 0;
      const notChecked = problems ? `; ${problems} ${problems === 1 ? 'table' : 'tables'} not checked` : '';
      // Drafts saved or discarded wait for no one: the line stops saying they do (V18 p2 test, 28 Nov 2026).
      const waiting = draftsWaiting ? draftsWaiting() : Boolean(state?.checks?.proposalId);
      return { stage, line: `ZLens is ready to ask. Background checks done${waiting ? ': drafts wait for review' : ''}${notChecked}.`, percent: 100 };
    }
    default: {
      // Between the read and the checks it asked for, the checks are about to start, not off.
      if (state?.check && (state.checks?.state ?? 'off') === 'off') return { stage, line: 'ZLens is ready to ask. Background checks are starting.', percent: 0 };
      const why = state?.checks?.state === 'stopped' ? 'were stopped' : state?.checks?.state === 'failed' ? 'did not finish' : 'are off';
      return { stage, line: `ZLens is ready to ask. The background checks ${why}.`, percent: null };
    }
  }
}
