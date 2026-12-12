import { requestJson } from '../api/client';

/**
 * THE KEEP-RIGHT CHECK, ON THE PAGE: the ZLens app for Snowflake only.
 *
 * The app's own procedure re-runs each certified answer and holds one only when its logic breaks (it stops running,
 * a column it references is gone or changed kind, a join key that was unique now has duplicates, or it returns
 * nothing where it returned rows). A past period whose total moved by more than 1% is only a note to its approver.
 * The server (apps/cli/src/snowflake-keep-right.ts) reads the outcomes from the app's table; this module holds the
 * types, the two calls and the plain-words lines Saved queries shows. Nothing here is shown outside the app.
 */

export const KEEP_RIGHT_PATH = '/api/snowflake-app/keep-right';

export interface KeepRightAnswer {
  name: string;
  version: number | null;
  checkedAt: string | null;
  outcome: 'unchanged' | 'ok' | 'first_check' | 'held' | 'note' | 'not_checked' | string;
  reason: string | null;
  detail: string | null;
  tablesChanged: string[] | null;
  oldTotals: Record<string, number> | null;
  newTotals: Record<string, number> | null;
  foundAt: string | null;
  /** A held answer: its saved query, and the semantic views it was sent to (item 1). */
  path?: string;
  sentTo?: Array<{ view: string; entry: string }>;
}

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
  queryMs: number | null;
  stoppedEarly: boolean;
  tokenError: string | null;
  /** The first table whose columns the run could not list (judged on nothing), and why. */
  columnError?: string | null;
  error: string | null;
}

export interface KeepRightState {
  managed: boolean;
  read: 'ok' | 'failed';
  error?: string;
  running: boolean;
  answers: KeepRightAnswer[];
  lastRun: KeepRightRun | null;
}

/** The outcomes and the last run. Null outside the app, or when the server cannot answer. */
export async function fetchKeepRight(): Promise<KeepRightState | null> {
  try {
    const body = await requestJson<Partial<KeepRightState>>(KEEP_RIGHT_PATH);
    if (!body?.managed) return null;
    return {
      managed: true,
      read: body.read === 'ok' ? 'ok' : 'failed',
      ...(body.error ? { error: body.error } : {}),
      running: Boolean(body.running),
      answers: Array.isArray(body.answers) ? body.answers : [],
      lastRun: body.lastRun ?? null,
    };
  } catch {
    return null;
  }
}

/** Check now: starts the whole check in the background; the page reads again for the outcome. */
export async function checkKeepRightNow(): Promise<{ started: boolean; running: boolean }> {
  const body = await requestJson<{ started?: boolean; running?: boolean; error?: string }>(`${KEEP_RIGHT_PATH}/check`, { method: 'POST', body: '{}' });
  return { started: Boolean(body?.started), running: Boolean(body?.running) };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "14 Dec 2026", in UTC; null when there is no date. */
export function keepRightDay(iso: string | null | undefined): string | null {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
}

/** "14 Dec 2026, 06:00 UTC". */
function keepRightTime(iso: string | null | undefined): string | null {
  const day = keepRightDay(iso);
  if (!day) return null;
  const at = new Date(iso!);
  return `${day}, ${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')} UTC`;
}

/** A sentence that ends once. A loop, not a regular expression: linear in the text's length (it comes from the app). */
const sentence = (text: string) => {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || text[end - 1]!.trim() === '')) end -= 1;
  return `${text.slice(0, end).trim()}.`;
};

/** The held line on a card: "Held: Column NET_SALES in SALES_LINES is now text. Found 14 Dec 2026." */
export function keepRightHeldLine(answer: Pick<KeepRightAnswer, 'detail' | 'foundAt'>): string {
  const found = keepRightDay(answer.foundAt);
  return `Held: ${sentence(answer.detail ?? 'Its logic broke since it was approved')}${found ? ` Found ${found}.` : ''}`;
}

const total = (value: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);

/**
 * The note on a card about a past period: what moved and when, never as a problem. "Note: a past period it reports
 * changed since it was approved. NET_SALES 1,204,330 to 1,229,880. Found 14 Dec 2026."
 */
export function keepRightNoteLine(answer: Pick<KeepRightAnswer, 'oldTotals' | 'newTotals' | 'foundAt'>): string {
  const old = answer.oldTotals ?? {};
  const now = answer.newTotals ?? {};
  const moved = Object.keys(now)
    .filter((key) => typeof old[key] === 'number' && typeof now[key] === 'number' && old[key] !== now[key])
    .sort((left, right) => (left === 'rows' ? 1 : 0) - (right === 'rows' ? 1 : 0) || left.localeCompare(right))
    .slice(0, 3)
    .map((key) => `${key} ${total(old[key]!)} to ${total(now[key]!)}`);
  const found = keepRightDay(answer.foundAt);
  return `Note: a past period it reports changed since it was approved.${moved.length ? ` ${moved.join('; ')}.` : ''}${found ? ` Found ${found}.` : ''} It is still certified.`;
}

/** The held answers, by name. */
export function keepRightHeld(answers: ReadonlyArray<KeepRightAnswer>): KeepRightAnswer[] {
  return answers.filter((answer) => answer.outcome === 'held');
}

/**
 * The line beside Check now: when the last check ran, and its warehouse time. "Last check 14 Dec 2026, 06:00 UTC:
 * 12 answers looked at, 3 re-run, 8 s on the warehouse."
 */
export function keepRightLastCheckLine(state: Pick<KeepRightState, 'lastRun' | 'running' | 'read'>): string {
  if (state.running) return 'Checking now. This page shows the outcome when it is done.';
  const run = state.lastRun;
  const when = keepRightTime(run?.endedAt ?? run?.startedAt);
  if (!run || !when) return state.read === 'failed' ? 'ZLens could not read the last check.' : 'No check has run yet.';
  if (run.error) return `The last check, ${when}, did not finish: ${sentence(run.error)}`;
  const seconds = run.queryMs === null ? null : Math.max(0, Math.round(run.queryMs / 1000));
  const parts = [
    run.lookedAt !== null ? `${run.lookedAt} answer${run.lookedAt === 1 ? '' : 's'} looked at` : null,
    run.rerun !== null ? `${run.rerun} re-run` : null,
    seconds !== null ? `${seconds} s on the warehouse` : null,
  ].filter(Boolean);
  return `Last check ${when}${parts.length ? `: ${parts.join(', ')}` : ''}.${run.stoppedEarly ? ' It stopped early and finishes at the next check.' : ''}`;
}
