import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SnowflakeVerifiedQuery } from '@zlens/core';
import type { SendBackRecord, SendBackRecordSend } from './snowflake-verified-query-send.js';

/**
 * ARE THE ANSWERS ZLENS SENT IN THE VIEW? The ZLens app for Snowflake only.
 *
 * A certified answer sent to a semantic view becomes a verified query named `ZLENS_...` there (the send-back,
 * snowflake-verified-query-send.ts). ZLens never applies it: the view's owner runs the script or deploys the entry.
 * So each import keeps the view's `ZLENS_` entries, read from the same `DESC SEMANTIC VIEW` rows the import reads
 * everything else from (no other statement), in `.dql/local/` (the app's own state). They are ZLens's own: they are
 * never drafted as the customer's verified queries.
 *
 * Each sent answer then has one status per view, from what ZLens sent and the answer's certified version now:
 *
 * - In sync: the view holds what ZLens sent for the certified version.
 * - Not applied yet: sent, and not in the view when it was last imported (never applied, or gone since, as when a
 *   deploy from Git did not carry it). Also a removal prepared for an answer that stays certified (it is taken out of
 *   that view only), while the view still holds the entry.
 * - Older version: the view holds what ZLens sent for an earlier certified version.
 * - Changed in Snowflake: the view's entry is not what ZLens sent; each field that differs is named.
 * - Certified line out of date: the view holds what ZLens sent, but not with the Certified line the answer has now
 *   (D18 a). Either it was sent before ZLens wrote the line as a column of its verified queries, or the answer was
 *   certified again since (another approver or day). Sending it again puts the line right.
 * - No longer certified: the view still holds the entry of an answer that is no longer certified (or no longer in
 *   the project), so it can be removed.
 * - Not sent from here: a `ZLENS_` entry this app has no record of sending (another ZLens app, or lost app state).
 *
 * Snowflake's own `CA` extension, added to a view on its first apply from YAML, is not a verified query and is never
 * compared.
 */

/** The names ZLens gives its entries (decision D7). Snowflake upper-cases names, so they match in any case. */
export const ZLENS_ENTRY_PREFIX = 'ZLENS_';

export function isZlensEntryName(name: string): boolean {
  return name.toUpperCase().startsWith(ZLENS_ENTRY_PREFIX);
}

/** One `ZLENS_` entry as the import read it from the view. */
export interface ViewZlensEntry {
  name: string;
  question: string;
  sql: string;
  verifiedBy?: string;
  /** Unix seconds. */
  verifiedAt?: number;
}

export interface ZlensEntriesRecord {
  version: 1;
  /** By view (`DB.SCHEMA.VIEW`): the `ZLENS_` entries the last import that read it found. */
  views: Record<string, {
    /** When the import read the view. */
    readAt: string;
    entries: ViewZlensEntry[];
    /** Each entry name (upper case) and when an import last found it in the view. */
    lastSeen: Record<string, string>;
  }>;
}

export type VerifiedQuerySyncStatus =
  | 'in_sync'
  | 'not_applied'
  | 'older_version'
  | 'line_out_of_date'
  | 'changed_in_snowflake'
  | 'not_certified'
  | 'not_sent_here';

/** A sent answer as it stands now. */
export interface SyncAnswerState {
  /** Its saved query is still in the project. */
  exists: boolean;
  certified: boolean;
  name?: string;
  /** Its certified version in History, when History has one. */
  version?: number;
  /** The Certified line it is sent with now (verifiedQueryCertifiedLine), when that is known. */
  certifiedLine?: string;
}

export interface VerifiedQuerySyncDifference {
  field: 'question' | 'sql' | 'verified_by' | 'verified_at';
  /** What ZLens sent. */
  sent: string;
  /** What the view holds. */
  inView: string;
}

export interface VerifiedQuerySync {
  /** `DB.SCHEMA.VIEW`. */
  view: string;
  /** The entry's name, as the view (or else the send) names it. */
  entry: string;
  status: VerifiedQuerySyncStatus;
  /** The certified answer the entry was sent for. Absent for an entry ZLens did not send from here. */
  answer?: { path: string; name: string };
  /** The certified version the view holds: of the send it matches, else as its "verified by" says. */
  viewVersion?: number;
  /** The answer's certified version now. Absent when it is no longer certified. */
  certifiedVersion?: number;
  /** The last thing prepared for this entry in this view. */
  lastSend?: { action: 'add' | 'replace' | 'remove'; mode: 'script' | 'git'; version?: number; preparedAt: string; preparedBy?: string };
  /** When the import read the view: every status is as of then. */
  readAt: string;
  /** Not applied yet: it was prepared after that import, so the view has not been read since. */
  sentAfterRead?: boolean;
  /** Not applied yet: an earlier import found it in the view (it is gone since). */
  lastSeenAt?: string;
  /** Changed in Snowflake: each field that differs from what ZLens last sent. */
  differences?: VerifiedQuerySyncDifference[];
  /** Not sent from here: the question and "verified by" the view holds. */
  question?: string;
  verifiedBy?: string;
  /** Certified line out of date: the line the view's entry was sent with (none when sent before ZLens wrote one). */
  sentLine?: string;
  /** Certified line out of date: the line the answer is sent with now. */
  certifiedLine?: string;
  /** Certified line out of date: it was prepared again since, with a line, and the view does not hold that yet. */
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

export const ZLENS_ENTRIES_RECORD_PATH = join('.dql', 'local', 'snowflake-zlens-entries.json');

const upper = (text: string) => text.toUpperCase();

function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, 'utf-8');
  renameSync(temporary, path);
}

export function readZlensEntriesRecord(projectRoot: string): ZlensEntriesRecord {
  const path = join(projectRoot, ZLENS_ENTRIES_RECORD_PATH);
  const empty: ZlensEntriesRecord = { version: 1, views: {} };
  if (!existsSync(path)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as ZlensEntriesRecord;
    if (parsed?.version !== 1 || !parsed.views || typeof parsed.views !== 'object' || Array.isArray(parsed.views)) return empty;
    return parsed;
  } catch {
    return empty;
  }
}

/**
 * Keeps the `ZLENS_` entries an import found. `read` are the views it read (a view it could not describe, or did
 * not write, is not read: what an earlier import found there stays). `chosen` are the views the import keeps: any
 * other view is forgotten, as the import forgets its model.
 */
export function recordZlensEntries(projectRoot: string, input: { read: string[]; chosen: string[]; queries: SnowflakeVerifiedQuery[]; now: Date }): ZlensEntriesRecord {
  const before = readZlensEntriesRecord(projectRoot);
  const chosen = new Set(input.chosen.map(upper));
  const read = new Set(input.read.map(upper));
  const views: ZlensEntriesRecord['views'] = {};
  for (const [view, held] of Object.entries(before.views)) if (chosen.has(upper(view)) && !read.has(upper(view))) views[view] = held;
  const at = input.now.toISOString();
  for (const view of input.read) {
    const earlier = Object.entries(before.views).find(([key]) => upper(key) === upper(view))?.[1];
    const entries = input.queries
      .filter((query) => upper(query.view) === upper(view) && isZlensEntryName(query.name))
      .map((query): ViewZlensEntry => ({
        name: query.name,
        question: query.question,
        sql: query.sql,
        ...(query.verifiedBy ? { verifiedBy: query.verifiedBy } : {}),
        ...(query.verifiedAt !== undefined ? { verifiedAt: query.verifiedAt } : {}),
      }));
    const lastSeen = { ...(earlier?.lastSeen ?? {}) };
    for (const entry of entries) lastSeen[upper(entry.name)] = at;
    views[view] = { readAt: at, entries, lastSeen };
  }
  const record: ZlensEntriesRecord = { version: 1, views };
  writeFileAtomic(join(projectRoot, ZLENS_ENTRIES_RECORD_PATH), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
/** SQL as compared: runs of white space as one space, and no closing semicolon. */
const comparableSql = (sql: string) => oneLine(sql).replace(/\s*;$/, '');
const atTime = (seconds: number | undefined) => (seconds === undefined ? '' : new Date(seconds * 1000).toISOString());

/** "Jo Smith via ZLens, Certified v2" → 2. */
export function certifiedVersionIn(verifiedBy: string | undefined): number | undefined {
  const match = /\bCertified v(\d+)\b/i.exec(verifiedBy ?? '');
  return match ? Number(match[1]) : undefined;
}

/**
 * Where the view's entry differs from what ZLens sent: the question, the SQL (white space aside), who verified it
 * and when. A send kept in Git may have gone in through DDL, which has no free-text VERIFIED_BY: an entry without
 * one is then not a difference.
 */
export function syncDifferences(sent: SendBackRecordSend, inView: ViewZlensEntry): VerifiedQuerySyncDifference[] {
  const differences: VerifiedQuerySyncDifference[] = [];
  if (oneLine(sent.answer.question ?? '') !== oneLine(inView.question)) differences.push({ field: 'question', sent: sent.answer.question ?? '', inView: inView.question });
  if (comparableSql(sent.sql ?? '') !== comparableSql(inView.sql)) differences.push({ field: 'sql', sent: sent.sql ?? '', inView: inView.sql });
  const viewBy = inView.verifiedBy?.trim() ?? '';
  if (!(sent.mode === 'git' && !viewBy) && oneLine(sent.verifiedBy ?? '') !== oneLine(viewBy)) differences.push({ field: 'verified_by', sent: sent.verifiedBy ?? '', inView: viewBy });
  if (sent.verifiedAt !== inView.verifiedAt) differences.push({ field: 'verified_at', sent: atTime(sent.verifiedAt), inView: atTime(inView.verifiedAt) });
  return differences;
}

/**
 * The status of each entry ZLens sent (and of each `ZLENS_` entry it did not), per view the imports read. `views`
 * keeps only those views (the ones the app imports now). Nothing is read from Snowflake here.
 */
export function verifiedQuerySync(input: {
  entries: ZlensEntriesRecord;
  sends: SendBackRecord;
  answer: (path: string) => SyncAnswerState;
  views?: string[];
}): VerifiedQuerySync[] {
  const only = input.views ? new Set(input.views.map(upper)) : undefined;
  const rows: VerifiedQuerySync[] = [];
  for (const [view, held] of Object.entries(input.entries.views)) {
    if (only && !only.has(upper(view))) continue;
    const here = input.sends.sends.filter((send) => upper(send.view) === upper(view));
    // Each answer's last send to this view: an answer renamed since is expected under its new entry only.
    const lastOfAnswer = new Map<string, SendBackRecordSend>();
    for (const send of here) lastOfAnswer.set(send.answer.path, send);
    const names = [...new Set([...held.entries.map((entry) => upper(entry.name)), ...here.map((send) => upper(send.entry))])];
    for (const name of names) {
      const inView = held.entries.find((entry) => upper(entry.name) === name);
      const sent = here.filter((send) => upper(send.entry) === name);
      const puts = sent.filter((send) => send.action !== 'remove');
      const last = sent.at(-1);
      const base = { view, entry: inView?.name ?? last?.entry ?? name, readAt: held.readAt };
      if (!last || (inView && !puts.length)) {
        // A ZLENS_ entry this app has no record of sending (or no longer holds what it sent).
        if (!inView) continue;
        const version = certifiedVersionIn(inView.verifiedBy);
        rows.push({
          ...base,
          status: 'not_sent_here',
          question: inView.question,
          ...(inView.verifiedBy ? { verifiedBy: inView.verifiedBy } : {}),
          ...(version ? { viewVersion: version } : {}),
        });
        continue;
      }
      const state = input.answer(last.answer.path);
      const sentVersions = here.filter((send) => send.answer.path === last.answer.path && send.action !== 'remove').map((send) => send.answer.version ?? 0);
      const certifiedVersion = state.certified ? state.version ?? (Math.max(0, ...sentVersions) || undefined) : undefined;
      const common = {
        ...base,
        answer: { path: last.answer.path, name: state.name ?? last.answer.name },
        ...(certifiedVersion ? { certifiedVersion } : {}),
        lastSend: {
          action: last.action,
          mode: last.mode,
          ...(last.answer.version ? { version: last.answer.version } : {}),
          preparedAt: last.preparedAt,
          ...(last.preparedBy ? { preparedBy: last.preparedBy } : {}),
        },
      };
      if (!inView) {
        // Nothing in the view: expected only for the answer's current entry, sent and still certified.
        if (last.action === 'remove' || !state.certified || lastOfAnswer.get(last.answer.path) !== last) continue;
        const seen = held.lastSeen?.[name];
        rows.push({
          ...common,
          status: 'not_applied',
          ...(Date.parse(last.preparedAt) > Date.parse(held.readAt) ? { sentAfterRead: true } : {}),
          ...(seen ? { lastSeenAt: seen } : {}),
        });
        continue;
      }
      const matched = [...puts].reverse().find((send) => syncDifferences(send, inView).length === 0);
      const viewVersion = matched?.answer.version ?? certifiedVersionIn(inView.verifiedBy);
      const withView = { ...common, ...(viewVersion ? { viewVersion } : {}) };
      if (state.exists && state.certified && last.action === 'remove' && lastOfAnswer.get(last.answer.path) === last) {
        // Its removal from this view was prepared and the view still holds it: not applied yet, though still certified.
        rows.push({ ...withView, status: 'not_applied', ...(Date.parse(last.preparedAt) > Date.parse(held.readAt) ? { sentAfterRead: true } : {}) });
      } else if (!state.exists || !state.certified) {
        rows.push({ ...withView, status: 'not_certified' });
      } else if (!matched) {
        rows.push({ ...withView, status: 'changed_in_snowflake', differences: syncDifferences(puts.at(-1)!, inView) });
      } else {
        const older = matched.answer.version !== undefined && certifiedVersion !== undefined && matched.answer.version < certifiedVersion;
        // What ZLens sends now carries the Certified line (D18 a): a send from before it, or one for a line the answer
        // no longer has (certified again by someone else or on another day), is not what ZLens would send now.
        const lineOff = !older && (!matched.certifiedLine || (state.certifiedLine !== undefined && matched.certifiedLine !== state.certifiedLine));
        if (lineOff) {
          rows.push({
            ...withView,
            status: 'line_out_of_date',
            ...(matched.certifiedLine ? { sentLine: matched.certifiedLine } : {}),
            ...(state.certifiedLine ? { certifiedLine: state.certifiedLine } : {}),
            ...(last !== matched && last.action !== 'remove' && last.certifiedLine ? { sentAgain: true } : {}),
          });
        } else {
          rows.push({ ...withView, status: older ? 'older_version' : 'in_sync' });
        }
      }
    }
  }
  return rows;
}

/**
 * One answer's rows: what it was sent as, and, while it is certified, a `ZLENS_` entry under its name that this app
 * did not send.
 */
export function syncForAnswer(rows: VerifiedQuerySync[], input: { path: string; entryName?: string; certified: boolean }): VerifiedQuerySync[] {
  return rows.filter((row) => row.answer?.path === input.path
    || (input.certified && row.status === 'not_sent_here' && input.entryName !== undefined && upper(row.entry) === upper(input.entryName)));
}

export function summarizeSync(rows: VerifiedQuerySync[]): VerifiedQuerySyncSummary {
  const count = (status: VerifiedQuerySyncStatus) => rows.filter((row) => row.status === status).length;
  return {
    total: rows.length,
    inSync: count('in_sync'),
    notApplied: count('not_applied'),
    olderVersion: count('older_version'),
    lineOutOfDate: count('line_out_of_date'),
    changedInSnowflake: count('changed_in_snowflake'),
    notCertified: count('not_certified'),
    notSentHere: count('not_sent_here'),
  };
}
