import { requestJson } from '../api/client';
import type { VerifiedQuerySync } from './sync-status';

/**
 * THEIR VERIFIED QUERIES, ON THE PAGE: the ZLens app for Snowflake only.
 *
 * Importing a semantic view drafts each of its verified queries as a saved query and runs it once (the server's
 * snowflake-verified-queries.ts). This module holds the words the screens use for that: the import card's result
 * line, the Saved queries filter's chips, and a draft's "Verified in Snowflake by X on DATE" line. Who verified it in
 * Snowflake is where it came from, never a trust label: a draft is reviewed and certified in ZLens like any other.
 * Nothing here is shown outside the app.
 */

/** The companion's `import.sourceKind` the server writes on these drafts. */
export const VERIFIED_QUERY_SOURCE_KIND = 'snowflake-verified-query';

export type VerifiedQueryStatus =
  | 'runs'
  | 'broken'
  | 'empty'
  | 'cant_read'
  | 'no_owner'
  | 'old'
  | 'same_as_certified'
  | 'differs_from_certified'
  | 'not_checked';

export interface VerifiedQueryCheck {
  objectId: string;
  name: string;
  view: string;
  question: string;
  verifiedBy?: string;
  verifiedAt?: string;
  onboardingQuestion?: boolean;
  path?: string;
  draft: 'written' | 'replaced' | 'unchanged' | 'kept_edited' | 'saved' | 'none';
  statuses: VerifiedQueryStatus[];
  error?: string;
  reason?: string;
  rows?: number;
  truncated?: boolean;
  certified?: { name: string; path: string; detail: string };
  certifiedNote?: string;
  checkedAt?: string;
}

export interface VerifiedQueriesSummary {
  total: number;
  drafted: number;
  runs: number;
  broken: number;
  empty: number;
  cantRead: number;
  noOwner: number;
  old: number;
  sameAsCertified: number;
  differsFromCertified: number;
  notChecked: number;
}

/** The chips' words, in the order the chips show. */
export const VERIFIED_QUERY_STATUS_WORDS: Record<VerifiedQueryStatus, string> = {
  runs: 'Runs',
  broken: 'Broken',
  empty: 'Empty',
  cant_read: "Can't read",
  no_owner: 'No owner',
  old: 'Old',
  same_as_certified: 'Same as certified',
  differs_from_certified: 'Differs from certified',
  not_checked: 'Not checked',
};

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/**
 * The import card's line: "14 verified queries drafted: 3 broken, 9 with no owner". Only what needs a look is
 * named; a clean import says they all run.
 */
export function verifiedQueriesImportLine(summary: VerifiedQueriesSummary): string | null {
  if (summary.total === 0) return null;
  const parts = [
    summary.broken ? `${summary.broken.toLocaleString('en-US')} broken` : '',
    summary.empty ? `${summary.empty.toLocaleString('en-US')} empty` : '',
    summary.cantRead ? `${summary.cantRead.toLocaleString('en-US')} ZLens can't read` : '',
    summary.differsFromCertified ? `${plural(summary.differsFromCertified, 'differs', 'differ')} from certified` : '',
    summary.sameAsCertified ? `${summary.sameAsCertified.toLocaleString('en-US')} same as certified` : '',
    summary.noOwner ? `${summary.noOwner.toLocaleString('en-US')} with no owner` : '',
    summary.old ? `${summary.old.toLocaleString('en-US')} verified over 180 days ago` : '',
    summary.notChecked ? `${summary.notChecked.toLocaleString('en-US')} not checked` : '',
  ].filter(Boolean);
  const head = summary.drafted
    ? `${plural(summary.drafted, 'verified query', 'verified queries')} drafted`
    : `No verified query drafted of ${summary.total.toLocaleString('en-US')}`;
  if (parts.length) return `${head}: ${parts.join(', ')}.`;
  return `${head}; ${summary.drafted === 1 ? 'it runs' : 'they all run'}.`;
}

/** A day as people read it: "6 Dec 2025". */
export function verifiedOnDay(iso: string | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** The provenance line on a draft's page: who verified it in Snowflake, and when. Never a trust label. */
export function verifiedInSnowflakeLine(entry: Pick<VerifiedQueryCheck, 'verifiedBy' | 'verifiedAt' | 'view'>): string {
  const day = verifiedOnDay(entry.verifiedAt);
  const by = entry.verifiedBy ? ` by ${entry.verifiedBy}` : '';
  const on = day ? ` on ${day}` : '';
  const view = entry.view ? ` (semantic view ${entry.view})` : '';
  return `Verified in Snowflake${by}${on}${view}${entry.verifiedBy ? '' : '. Nobody is named as who verified it'}.`;
}

/** One sentence per status a draft's check-up gave, in the chips' order. */
export function verifiedQueryCheckUpLines(entry: VerifiedQueryCheck): string[] {
  const lines: string[] = [];
  const rows = entry.rows ?? 0;
  for (const status of entry.statuses) {
    if (status === 'runs') lines.push(`Runs: ${entry.truncated ? `more than ${rows.toLocaleString('en-US')} rows (the first ${rows.toLocaleString('en-US')} were read)` : plural(rows, 'row')}.`);
    if (status === 'empty') lines.push('Empty: it runs and returns no rows.');
    if (status === 'broken') lines.push(`Broken: ${entry.error ?? 'it did not run'}.`.replace(/\.\.$/, '.'));
    if (status === 'cant_read') lines.push(`Can't read: ${entry.reason ?? 'ZLens cannot run it as Cortex Analyst does'}.`.replace(/\.\.$/, '.'));
    if (status === 'no_owner') lines.push('No owner: nobody is named as who verified it in Snowflake.');
    if (status === 'old') lines.push('Old: verified in Snowflake over 180 days ago.');
    if (status === 'same_as_certified' && entry.certified) lines.push(`Same as certified: ${entry.certified.name}. ${entry.certified.detail}`);
    if (status === 'differs_from_certified' && entry.certified) lines.push(`Differs from certified: ${entry.certified.name}. ${entry.certified.detail}`);
    if (status === 'not_checked') lines.push('Not checked: an import runs at most 50 verified queries; import again to check the rest.');
  }
  if (entry.certifiedNote) lines.push(entry.certifiedNote);
  return lines;
}

/** `"DB"."SCHEMA"."VIEW".NAME` → `VIEW`, the name the Saved queries list shows after "From Snowflake". */
export function verifiedQueryViewName(objectId: string | undefined): string | null {
  if (!objectId) return null;
  const match = /^"(?:[^"]|"")*"\."(?:[^"]|"")*"\."((?:[^"]|"")*)"\./.exec(objectId);
  return match ? match[1]!.replace(/""/g, '"') : null;
}

/** The statuses that have drafts, with how many, in the chips' order. */
export function verifiedQueryStatusCounts(entries: ReadonlyArray<Pick<VerifiedQueryCheck, 'statuses'>>): Array<{ status: VerifiedQueryStatus; count: number }> {
  return (Object.keys(VERIFIED_QUERY_STATUS_WORDS) as VerifiedQueryStatus[])
    .map((status) => ({ status, count: entries.filter((entry) => entry.statuses.includes(status)).length }))
    .filter((item) => item.count > 0);
}

/**
 * The Saved queries rows "From Snowflake" keeps: saved queries drafted from a verified query, and with a status
 * chip picked, only those whose last check-up gave it.
 */
export function fromSnowflakeRows<Row extends { path: string; kind: string }>(
  rows: ReadonlyArray<Row>,
  blocks: ReadonlyArray<{ path: string; importedFrom?: { kind: string; path?: string } }>,
  entries: ReadonlyArray<Pick<VerifiedQueryCheck, 'objectId' | 'statuses'>>,
  status: VerifiedQueryStatus | null,
): Row[] {
  const objectIdOf = new Map(blocks
    .filter((block) => block.importedFrom?.kind === VERIFIED_QUERY_SOURCE_KIND)
    .map((block) => [block.path, block.importedFrom?.path ?? '']));
  const statusesOf = new Map(entries.map((entry) => [entry.objectId, entry.statuses]));
  return rows.filter((row) => {
    if (row.kind !== 'query' || !objectIdOf.has(row.path)) return false;
    return !status || (statusesOf.get(objectIdOf.get(row.path)!) ?? []).includes(status);
  });
}

/**
 * The check-ups on record, for Saved queries' filter, and the answers ZLens sent to the views with their sync status
 * (sync-status.ts). Empty outside the app.
 */
export async function fetchVerifiedQueries(): Promise<{ queries: VerifiedQueryCheck[]; sync: VerifiedQuerySync[] }> {
  try {
    const answer = await requestJson<{ queries?: VerifiedQueryCheck[]; sync?: VerifiedQuerySync[] }>('/api/snowflake-app/verified-queries');
    return { queries: answer.queries ?? [], sync: answer.sync ?? [] };
  } catch {
    return { queries: [], sync: [] };
  }
}

/** One saved query's: where it came from and its check-up; null when it was not drafted from a verified query. */
export async function fetchVerifiedQueryFor(path: string): Promise<VerifiedQueryCheck | null> {
  try {
    return (await requestJson<{ entry?: VerifiedQueryCheck | null }>(`/api/snowflake-app/verified-queries?path=${encodeURIComponent(path)}`)).entry ?? null;
  } catch {
    return null;
  }
}
