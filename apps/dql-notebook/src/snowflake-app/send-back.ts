import { requestJson, requestLong } from '../api/client';
import { syncViewName, type VerifiedQuerySync } from './sync-status';
import { localDay } from './local-time';

/**
 * SEND A CERTIFIED ANSWER BACK TO A SEMANTIC VIEW, ON THE PAGE: the ZLens app for Snowflake only.
 *
 * A certified saved query can become a verified query of a Snowflake semantic view the app imported, so Cortex
 * Analyst reuses the answer the team signed off. ZLens never changes the view: the server (snowflake-verified-
 * query-send.ts) reads the view's YAML, writes the answer in the view's own names, tests it against the certified
 * answer, and returns a script for the view's owner to run or the entry for their Git repository. This module holds
 * the words and the calls. Nothing here is shown outside the app.
 */

export type SendBackDeployment = 'git' | 'snowflake';

export interface SendBackSend {
  view: string;
  entry: string;
  action: 'add' | 'replace' | 'remove';
  mode: 'script' | 'git';
  answer: { path: string; name: string; version?: number };
  preparedAt: string;
  preparedBy?: string;
}

export interface SendBackOverview {
  answer: { path: string; name?: string; certified: boolean; entryName?: string; question?: string };
  views: Array<{
    view: string;
    deployment: SendBackDeployment | null;
    last: SendBackSend | null;
    /** The entry was put in the view and may still be there (also while its removal is prepared and not applied). */
    canRemove: boolean;
    /** The last send or removal prepared, as it was shown, until ZLens sees it applied: a reload shows it again. */
    prepared?: SendBackKept;
    /** When an import saw the last send applied: the time it read the view. Absent until then. */
    seenAppliedAt?: string;
  }>;
  /** Whether each view holds what was sent, as the last import read it (sync-status.ts). */
  sync?: VerifiedQuerySync[];
}

export interface SendBackResultSample {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
}

export interface SendBackTest {
  same: boolean;
  detail: string;
  sql: string;
  view: SendBackResultSample;
  certified: SendBackResultSample;
  columnNames?: string;
}

export interface SendBackEntry {
  name: string;
  question: string;
  sql: string;
  verified_at: number;
  verified_by: string;
}

/** A script or Git entry ready for the view's owner, as Prepare returns it. */
export interface SendBackReady {
  status: 'ready';
  view: string;
  deployment: SendBackDeployment;
  action: 'add' | 'replace' | 'remove';
  entryName: string;
  entry?: SendBackEntry;
  test?: SendBackTest;
  script?: string;
  scriptFileName?: string;
  git?: { entryYaml: string; ddl: string; ddlNote: string; fileName: string };
  removeNote?: string;
  preparedAt: string;
  /** One sentence when the entry goes without the Certified line as a column. */
  lineNote?: string;
}

/** What the server kept of a ready result, to show again: the test's pass and sentence, not its rows. */
export type SendBackKept = Omit<SendBackReady, 'entry' | 'test'> & { test?: Pick<SendBackTest, 'same' | 'detail' | 'columnNames'> };

export type SendBackPrepared =
  | { status: 'needs_deployment'; view: string }
  | { status: 'refused'; view: string; reason: string; test?: SendBackTest }
  | SendBackReady;

/** The two ways a view is kept: asked once per view, then remembered. */
export const SEND_BACK_DEPLOYMENT_WORDS: Record<SendBackDeployment, { label: string; detail: string }> = {
  git: {
    label: 'Deployed from Git',
    detail: 'Its YAML or DDL lives in a repository and is deployed from there. ZLens gives you the entry to add; it opens no pull request.',
  },
  snowflake: {
    label: 'Changed in Snowflake',
    detail: 'People change it in Snowflake. ZLens gives you a script to run in a worksheet as a role that owns the view.',
  },
};

export const SEND_BACK_INTRO = 'Make this certified answer a verified query of a semantic view this app imported, so Cortex Analyst reuses it. Its SQL carries the Certified line as a column named certified, so agents can give the line with the number. ZLens never changes the view: it tests the answer in the view\'s names, then prepares what the view\'s owner runs or commits.';

export const SEND_BACK_REMOVE_INTRO = 'This answer is no longer certified. Its verified query in these views can be removed.';

/** Beside the send on a certified answer whose entry is in a view (run 26, I1r): the same script flow, to remove it. */
export const SEND_BACK_REMOVE_LABEL = 'Remove from semantic view';

/** "A and B", "A, B and C". */
const andList = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/**
 * What happens to an entry already sent when an answer stops being certified (Deprecate, a hold, Withdraw): it stays
 * in the view until its removal script is applied. "ZLENS_X stays in SALES_SV until its removal script is applied
 * there, so Cortex Analyst and agents can still answer from it." Empty when nothing was sent.
 */
export function staysInViewLine(entries: ReadonlyArray<{ view: string; entry: string }>): string {
  if (!entries.length) return '';
  const byEntry = new Map<string, string[]>();
  for (const item of entries) {
    const name = syncViewName(item.view, entries);
    const views = byEntry.get(item.entry) ?? [];
    if (!views.includes(name)) views.push(name);
    byEntry.set(item.entry, views);
  }
  const one = byEntry.size === 1;
  const parts = [...byEntry].map(([entry, views]) => `${entry} stays in ${andList(views)}`);
  return `${andList(parts)} until ${one ? 'its removal script is' : 'their removal scripts are'} applied there, so Cortex Analyst and agents can still answer from ${one ? 'it' : 'them'}.`;
}

/** "Script prepared to add ZLENS_X, 10 Dec 2026, by JSMITH". */
export function lastSendLine(send: SendBackSend): string {
  const verb = send.action === 'remove' ? 'remove' : send.action === 'replace' ? 'replace' : 'add';
  const what = send.mode === 'script' ? 'Script prepared' : 'Git entry prepared';
  const at = localDay(send.preparedAt) ?? undefined;
  return `${what} to ${verb} ${send.entry}${at ? `, ${at}` : ''}${send.preparedBy ? `, by ${send.preparedBy}` : ''}.`;
}

/**
 * The view's line once an import saw the last send applied (run 27, gap 3: it kept "Script prepared to remove ..."
 * after the import found the entry gone): "Removed ZLENS_X from SALES_SV (seen on import, 16 Dec 2026)." Until then,
 * what was prepared (lastSendLine). `viewName` is the view as the page names it (syncViewName).
 */
export function sendStatusLine(send: SendBackSend, seenAppliedAt: string | undefined, viewName: string): string {
  if (!seenAppliedAt) return lastSendLine(send);
  const done = send.action === 'remove' ? `Removed ${send.entry} from` : send.action === 'replace' ? `Replaced ${send.entry} in` : `Added ${send.entry} to`;
  const at = localDay(seenAppliedAt);
  return `${done} ${viewName} (seen on import${at ? `, ${at}` : ''}).`;
}

/** "Changed in Snowflake" or "Not chosen yet". */
export function deploymentLine(deployment: SendBackDeployment | null): string {
  return deployment ? SEND_BACK_DEPLOYMENT_WORDS[deployment].label : 'Not chosen yet';
}

/** What the ready result says above the script or the entry. */
export function preparedLine(prepared: SendBackReady | SendBackKept): string {
  const verb = prepared.action === 'remove' ? 'removes' : prepared.action === 'replace' ? 'replaces' : 'adds';
  return prepared.deployment === 'snowflake'
    ? `This script ${verb} ${prepared.entryName} in ${prepared.view}. Run it in a Snowsight worksheet as a role that owns the view. ZLens did not run it. If the view changed after ZLens read it, the script stops and changes nothing. The first time a view is applied this way, Snowflake also adds a CA extension to it; that is expected.`
    : prepared.action === 'remove'
      ? `Remove ${prepared.entryName} from ${prepared.view} in your repository, then deploy as you do.`
      : `Add this entry to ${prepared.view} in your repository, then deploy as you do. ZLens opens no pull request.`;
}

/** A value of a test result, as the small table shows it. */
export function shownCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export async function fetchSendBack(path: string): Promise<SendBackOverview | null> {
  try {
    const answer = await requestJson<SendBackOverview & { managed?: boolean }>(`/api/snowflake-app/verified-queries/send-back?path=${encodeURIComponent(path)}`);
    return answer.managed === false ? null : { answer: answer.answer, views: answer.views ?? [], sync: answer.sync ?? [] };
  } catch {
    return null;
  }
}

export async function prepareSendBack(input: { path: string; view: string; deployment?: SendBackDeployment; action?: 'send' | 'remove' }): Promise<SendBackPrepared> {
  return requestLong<SendBackPrepared>('/api/snowflake-app/verified-queries/send-back/prepare', { method: 'POST', body: JSON.stringify(input) });
}

/** Saves text as a file the browser downloads. */
export function downloadText(fileName: string, text: string, type = 'text/plain'): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
