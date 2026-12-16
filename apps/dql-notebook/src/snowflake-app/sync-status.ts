/**
 * ARE THE ANSWERS ZLENS SENT IN THE VIEWS? The words on the page: the ZLens app for Snowflake only.
 *
 * Each import keeps the semantic views' ZLENS_ entries, and the server (snowflake-verified-query-sync.ts) compares
 * them with what ZLens sent and with each answer's certified version now. This module turns those statuses into the
 * lines the certified answer's page ("FINANCE_SV: Certified v1, in sync. SALES_SV: not applied yet."), the check-up
 * list and the import card show. Every status is as of the last import that read the view. Nothing here is shown
 * outside the app.
 */

import { localDay, localDayTime } from './local-time';

export type VerifiedQuerySyncStatus =
  | 'in_sync'
  | 'not_applied'
  | 'older_version'
  | 'line_out_of_date'
  | 'changed_in_snowflake'
  | 'not_certified'
  | 'not_sent_here';

export interface VerifiedQuerySyncDifference {
  field: 'question' | 'sql' | 'verified_by' | 'verified_at';
  sent: string;
  inView: string;
}

export interface VerifiedQuerySync {
  view: string;
  entry: string;
  status: VerifiedQuerySyncStatus;
  answer?: { path: string; name: string };
  viewVersion?: number;
  certifiedVersion?: number;
  lastSend?: { action: 'add' | 'replace' | 'remove'; mode: 'script' | 'git'; version?: number; preparedAt: string; preparedBy?: string };
  readAt: string;
  sentAfterRead?: boolean;
  lastSeenAt?: string;
  differences?: VerifiedQuerySyncDifference[];
  question?: string;
  verifiedBy?: string;
  /** Certified line out of date: the line the view's entry was sent with (none when sent before ZLens wrote one). */
  sentLine?: string;
  /** Certified line out of date: the line the answer is sent with now. */
  certifiedLine?: string;
  /** Certified line out of date: prepared again since, and not in the view yet. */
  sentAgain?: boolean;
}

export interface VerifiedQuerySyncSummary {
  total: number;
  inSync: number;
  notApplied: number;
  olderVersion: number;
  lineOutOfDate: number;
  changedInSnowflake: number;
  notCertified: number;
  notSentHere: number;
}

/** The status words, as a chip or a label. */
export const VERIFIED_QUERY_SYNC_WORDS: Record<VerifiedQuerySyncStatus, string> = {
  in_sync: 'In sync',
  not_applied: 'Not applied yet',
  older_version: 'Older version',
  line_out_of_date: 'Certified line out of date',
  changed_in_snowflake: 'Changed in Snowflake',
  not_certified: 'No longer certified',
  not_sent_here: 'Not sent from here',
};

/** "10 Dec 2026" on the reader's clock, or null when it is not a time. */
export function syncDay(iso: string | undefined): string | null {
  return localDay(iso);
}

/** The view as a line names it: its own name, or its full name when another view in the lines has the same name. */
export function syncViewName(view: string, rows: ReadonlyArray<Pick<VerifiedQuerySync, 'view'>>): string {
  const short = (key: string) => key.split('.').pop() ?? key;
  const name = short(view);
  return rows.some((row) => row.view !== view && short(row.view).toUpperCase() === name.toUpperCase()) ? view : name;
}

/** What a view holds of one answer, after "SALES_SV: ". */
export function syncPhrase(row: VerifiedQuerySync): string {
  switch (row.status) {
    case 'in_sync':
      return row.viewVersion ? `Certified v${row.viewVersion}, in sync` : 'in sync';
    case 'not_applied':
      return row.lastSend?.action === 'remove' ? 'its removal is not applied yet' : 'not applied yet';
    case 'older_version':
      return `older version: it holds Certified v${row.viewVersion ?? '?'}, and v${row.certifiedVersion ?? '?'} is certified`;
    case 'line_out_of_date':
      return row.sentLine ? 'its Certified line is out of date' : 'sent without the Certified line';
    case 'changed_in_snowflake':
      return 'changed in Snowflake';
    case 'not_certified':
      return `still holds ${row.entry}, and the answer is no longer certified`;
    case 'not_sent_here':
      return `holds ${row.entry}, which this app did not send`;
  }
}

/** The page's line: "FINANCE_SV: Certified v1, in sync. SALES_SV: not applied yet." */
export function syncSummaryLine(rows: ReadonlyArray<VerifiedQuerySync>): string {
  return rows.map((row) => `${syncViewName(row.view, rows)}: ${syncPhrase(row)}.`).join(' ');
}

const FIELD_WORDS: Record<VerifiedQuerySyncDifference['field'], string> = {
  question: 'Question',
  sql: 'SQL',
  verified_by: 'Verified by',
  verified_at: 'Verified at',
};

const shownValue = (field: VerifiedQuerySyncDifference['field'], value: string) => {
  if (!value.trim()) return 'nothing';
  if (field === 'verified_at' && Number.isFinite(Date.parse(value))) return localDayTime(value, { seconds: true })!;
  return `"${value.replace(/\s+/g, ' ').trim()}"`;
};

/** Changed in Snowflake: one line per field that differs, ZLens's then the view's. */
export function syncDifferenceLines(row: Pick<VerifiedQuerySync, 'differences'>): string[] {
  return (row.differences ?? []).map((difference) => `${FIELD_WORDS[difference.field]}: ZLens sent ${shownValue(difference.field, difference.sent)}; the view has ${shownValue(difference.field, difference.inView)}.`);
}

/** "The script to add ZLENS_X (Certified v2) was prepared on 10 Dec 2026". */
function preparedWords(row: VerifiedQuerySync): string {
  const send = row.lastSend;
  if (!send) return `${row.entry} was prepared`;
  const verb = send.action === 'remove' ? 'remove' : send.action === 'replace' ? 'replace' : 'add';
  const what = send.mode === 'script' ? 'The script' : 'The Git entry';
  const version = send.version && send.action !== 'remove' ? ` (Certified v${send.version})` : '';
  const at = syncDay(send.preparedAt);
  return `${what} to ${verb} ${row.entry}${version} was prepared${at ? ` on ${at}` : ''}`;
}

/**
 * What to know or do next, in a sentence or two; null when it is in sync. `where` is the page (the answer's own page
 * or its held card, with the removal right below) or the check-up list.
 */
export function syncDetail(row: VerifiedQuerySync, where: 'page' | 'list' = 'list'): string | null {
  const read = syncDay(row.readAt);
  const imported = read ? `the import of ${read}` : 'the last import';
  switch (row.status) {
    case 'in_sync':
      return null;
    case 'not_applied': {
      if (row.sentAfterRead) return `${preparedWords(row)}, after ${imported} read the view. Import the view again once it is applied.`;
      // A removal of an answer that stays certified, prepared before that import, and the view still holds the entry.
      if (row.lastSend?.action === 'remove') return `${preparedWords(row)}; ${imported} still found it in the view. ${row.lastSend.mode === 'git' ? 'Remove the entry and deploy' : 'Run the script'}, then import the view again.`;
      const seen = syncDay(row.lastSeenAt);
      if (seen) return `It was in the view on ${seen} and ${imported} did not find it: a deploy may have replaced the view without it. Prepare it again, or add it back to the view's file.`;
      return `${preparedWords(row)}; ${imported} did not find it in the view. ${row.lastSend?.mode === 'git' ? 'Deploy the entry' : 'Run the script'}, then import the view again.`;
    }
    case 'older_version':
      return row.lastSend && row.lastSend.action !== 'remove' && (row.lastSend.version ?? 0) > (row.viewVersion ?? 0)
        ? `${preparedWords(row)} and is not applied yet.`
        : `Prepare it again to send v${row.certifiedVersion ?? '?'}.`;
    case 'line_out_of_date':
      if (row.sentAgain) return `${preparedWords(row)} and is not applied yet.`;
      return row.sentLine
        ? `It was sent with "${row.sentLine}"${row.certifiedLine ? `, and the answer is now "${row.certifiedLine}"` : ''}. Prepare it again to send the new line.`
        : 'It was sent before ZLens added the Certified line to its verified queries, so an agent that answers from it gives no line. Prepare it again to send it with the line.';
    case 'changed_in_snowflake':
      return `${row.entry} in the view is not what ZLens sent. Prepare it again to put the certified answer back, or ask who changed it.`;
    case 'not_certified':
      return row.lastSend?.action === 'remove'
        ? `${preparedWords(row)} and is not applied yet.`
        : where === 'page' ? 'Prepare its removal script below.' : 'Its removal can be prepared on the saved query\'s page.';
    case 'not_sent_here':
      return `This app has no record of sending it: another ZLens app may have, or this app's own state was reset.${row.verifiedBy ? ` Verified by: ${row.verifiedBy}.` : ''}`;
  }
}

/** The import card's line: "ZLens's answers in these views: 1 in sync, 1 not applied yet." Null when there are none. */
export function syncImportLine(summary: VerifiedQuerySyncSummary): string | null {
  if (!summary.total) return null;
  const parts = [
    summary.inSync ? `${summary.inSync} in sync` : '',
    summary.notApplied ? `${summary.notApplied} not applied yet` : '',
    summary.olderVersion ? `${summary.olderVersion} older version${summary.olderVersion === 1 ? '' : 's'}` : '',
    summary.lineOutOfDate ? `${summary.lineOutOfDate} with the Certified line out of date` : '',
    summary.changedInSnowflake ? `${summary.changedInSnowflake} changed in Snowflake` : '',
    summary.notCertified ? `${summary.notCertified} no longer certified` : '',
    summary.notSentHere ? `${summary.notSentHere} not sent from here` : '',
  ].filter(Boolean);
  return `ZLens's answers in these views: ${parts.join(', ')}.`;
}
