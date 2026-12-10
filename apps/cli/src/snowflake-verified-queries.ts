import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { normalizeQuestion } from '@zlens/agent';
import { blockCompanionRelativePath, loadDomainPackageRegistry, type SnowflakeVerifiedQuery } from '@zlens/core';
import { load as loadYaml } from 'js-yaml';

/**
 * THEIR VERIFIED QUERIES, AS DRAFTS, WITH A CHECK-UP: the ZLens app for Snowflake only.
 *
 * A Snowflake semantic view can hold verified queries: a question and the SQL someone in the customer's team said
 * answers it. Cortex Analyst reuses them. Snowflake never runs that SQL when it is saved, so a verified query can
 * read a column that does not exist, return nothing, or have nobody's name on it.
 *
 * When the app imports a view, each verified query becomes a draft saved query (`blocks/_drafts/`, or the domain's
 * drafts folder): the question, and their SQL unchanged behind the wrapper Cortex Analyst runs it in. A draft is
 * never certified; a person reviews and certifies it as any other draft. Then each draft is run once, read-only and
 * capped, and given its check-up: Runs, Broken, Empty, Can't read, No owner, Old, Same as certified or Differs from
 * certified. The check-up is kept in `.dql/local/` (the app's own state, never committed); where each draft came
 * from is also in its companion YAML.
 *
 * Only the app's import route calls this module. The standard import (`zlens semantic import snowflake`) never
 * asks for verified queries and lists them as left out, as before.
 */

/** The companion's `import.sourceKind` of a saved query drafted from a Snowflake verified query. */
export const VERIFIED_QUERY_SOURCE_KIND = 'snowflake-verified-query';

/** The check-up's limits: rows read per run, seconds per run, runs per import, and when a verified query is old. */
export const VERIFIED_QUERY_LIMITS = {
  maxRows: 1_000,
  deadlineMs: 60_000,
  maxChecks: 50,
  oldAfterDays: 180,
  concurrency: 4,
} as const;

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

/** What happened to a verified query's draft in this import. */
export type VerifiedQueryDraftState =
  /** A new draft was written. */
  | 'written'
  /** The draft an earlier import wrote, unchanged since, was written again with what Snowflake holds now. */
  | 'replaced'
  /** The draft an earlier import wrote is unchanged and already holds what Snowflake holds now. */
  | 'unchanged'
  /** A person changed the draft an earlier import wrote: it is theirs, and kept as it is. */
  | 'kept_edited'
  /** It was saved as more than a draft already (certified, or in review): nothing new is drafted. */
  | 'saved'
  /** No draft: it cannot be read as Cortex Analyst runs it. */
  | 'none';

export interface VerifiedQueryCheck {
  /** `"DB"."SCHEMA"."VIEW".NAME`. */
  objectId: string;
  name: string;
  /** `DB.SCHEMA.VIEW`. */
  view: string;
  question: string;
  verifiedBy?: string;
  /** When it was verified in Snowflake, ISO 8601. */
  verifiedAt?: string;
  onboardingQuestion?: boolean;
  /** The saved query that holds it, project-relative. Absent when it was not drafted. */
  path?: string;
  draft: VerifiedQueryDraftState;
  statuses: VerifiedQueryStatus[];
  /** Broken: the error the run gave. */
  error?: string;
  /** Can't read: why. */
  reason?: string;
  /** Rows the run read (at most the row cap). */
  rows?: number;
  /** The run returned more rows than the cap. */
  truncated?: boolean;
  /** The certified saved query recording the same question, and how their answers compare. */
  certified?: { name: string; path: string; detail: string };
  /** Why the answers were not compared, when a certified saved query records the same question. */
  certifiedNote?: string;
  /** When the check-up ran it. */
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

export interface VerifiedQueriesRecord {
  version: 1;
  /** When the last import that read verified queries ran. */
  importedAt: string;
  queries: VerifiedQueryCheck[];
}

/** One read-only run, capped by the caller: the column names in order, the rows, and whether there were more. */
export interface VerifiedQueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  truncated?: boolean;
}

/** A certified saved query of this project: the questions it records, and how to get its SQL when one matches. */
export interface CertifiedSavedQuery {
  name: string;
  path: string;
  /** Its recorded questions: examples, and a description that is a question. */
  questions: string[];
}

export interface DraftVerifiedQueriesInput {
  projectRoot: string;
  /** The verified queries the import read (`performSemanticImport(...).verifiedQueries`). */
  queries: SnowflakeVerifiedQuery[];
  /** The views this import read (`DB.SCHEMA.VIEW`): an untouched draft of theirs whose query is gone is removed. */
  views: string[];
  /** Who imported it: the draft's owner. */
  owner?: string;
  now?: Date;
  /** The app's read-only guard: why a statement may not run, or null. A refused query is not drafted. */
  refuse?: (sql: string) => string | null;
  /** Runs one read-only statement with the check-up's caps. Without it nothing is checked. */
  run?: (sql: string, signal?: AbortSignal) => Promise<VerifiedQueryResult>;
  /** The project's certified saved queries, for Same as / Differs from certified. */
  certified?: CertifiedSavedQuery[];
  /** The SQL a certified saved query runs, or why it cannot be compared (parameters, a compile error). */
  certifiedSql?: (path: string) => Promise<{ sql: string } | { reason: string }> | { sql: string } | { reason: string };
  /** Aborts the check-up: what has not run yet is marked not checked. */
  signal?: AbortSignal;
  limits?: Partial<typeof VERIFIED_QUERY_LIMITS>;
}

export interface DraftVerifiedQueriesResult {
  queries: VerifiedQueryCheck[];
  summary: VerifiedQueriesSummary;
  /** Untouched drafts removed because their verified query is no longer in its view. */
  removed: string[];
}

const RECORD_PATH = join('.dql', 'local', 'snowflake-verified-queries.json');

/** The mark a draft carries: a check over everything a person could change. */
const DRAFT_MARK = /^[ \t]*\/\/ Imported from Snowflake\. Importing again replaces it while it is unchanged \(check ([0-9a-f]{16})\)\.[ \t]*\r?\n?/m;

function draftCheck(content: string): string {
  const stable = content
    .replace(new RegExp(DRAFT_MARK.source, 'gm'), '')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
  return createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

/** Whether a draft this module wrote is still as written: `untouched`, `edited`, or undefined when it has no mark. */
export function verifiedQueryDraftState(content: string): 'untouched' | 'edited' | undefined {
  const mark = DRAFT_MARK.exec(content);
  if (!mark) return undefined;
  return mark[1] === draftCheck(content) ? 'untouched' : 'edited';
}

function escapeDqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** A block name from the entry's name: `NET_SALES_Q1_2025` → `net_sales_q1_2025`. */
export function verifiedQueryDraftName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).replace(/_+$/, '');
  if (!slug) return 'verified_query';
  return /^[a-z]/.test(slug) ? slug : `q_${slug}`;
}

/**
 * The draft saved query for one verified query: its question as the description and example, the SQL that runs it
 * as Cortex Analyst does (the wrapper, then their SQL unchanged), and status draft. The SQL sits between `"""` on
 * lines of its own, so a quoted name at its end never closes the string early.
 */
export function renderVerifiedQueryDraft(input: { name: string; domain: string; owner?: string; query: SnowflakeVerifiedQuery }): string {
  const question = input.query.question.replace(/\s+/g, ' ').trim();
  const body = `block "${escapeDqlString(input.name)}" {
    domain = "${escapeDqlString(input.domain)}"
    type = "custom"
    status = "draft"
    owner = "${escapeDqlString(input.owner ?? '')}"
    description = "${escapeDqlString(question)}"
    examples = [{ question = "${escapeDqlString(question)}" }]

    // Imported from a Snowflake verified query: ${input.query.objectId.replace(/[\r\n]+/g, ' ')}
    // This draft is NOT certified. Review what it returns, then certify it.
    // The WITH at the top defines the semantic view's logical tables, as Cortex Analyst does when it runs
    // verified SQL; the SQL after it is theirs, unchanged.

    query = """
${input.query.runnableSql ?? ''}
"""
}
`;
  // The mark goes last in the block; its check covers the draft as it reads without the mark.
  const head = body.replace(/\n}\n$/, '');
  return `${head}\n\n    // Imported from Snowflake. Importing again replaces it while it is unchanged (check ${draftCheck(`${head}\n\n}\n`)}).\n}\n`;
}

/** The companion YAML of a draft: where it came from (`source`, with who verified it and when) and the import record. */
function renderCompanion(input: { name: string; domain: string; owner?: string; query: SnowflakeVerifiedQuery }): string {
  const scalar = (value: string) => JSON.stringify(value);
  const query = input.query;
  const lines = [
    `name: ${scalar(input.name)}`,
    `block: ${scalar(input.name)}`,
    `domain: ${scalar(input.domain)}`,
    `description: ${scalar(query.question.replace(/\s+/g, ' ').trim())}`,
    ...(input.owner ? [`owner: ${scalar(input.owner)}`] : []),
    'source:',
    '  provider: snowflake',
    '  objectType: verified_query',
    `  objectId: ${scalar(query.objectId)}`,
    `  objectName: ${scalar(query.name)}`,
    '  extra:',
    ...(query.verifiedBy ? [`    verifiedBy: ${scalar(query.verifiedBy)}`] : []),
    ...(query.verifiedAt !== undefined ? [`    verifiedAt: ${scalar(new Date(query.verifiedAt * 1000).toISOString())}`] : []),
    ...(query.onboardingQuestion !== undefined ? [`    onboardingQuestion: ${query.onboardingQuestion}`] : []),
    'import:',
    `  sourceKind: ${scalar(VERIFIED_QUERY_SOURCE_KIND)}`,
    `  sourcePath: ${scalar(query.objectId)}`,
    'reviewStatus: draft',
  ];
  // An entry with nothing under `extra:` would read as null: leave the key out.
  return `${lines.filter((line, index) => !(line === '  extra:' && !lines[index + 1]?.startsWith('    '))).join('\n')}\n`;
}

/** The companion's `import:` and `source:` records, or undefined when it cannot be read. */
function readCompanion(projectRoot: string, companionPath: string | null): { sourceKind?: string; sourcePath?: string; extra?: Record<string, unknown>; objectType?: string } | undefined {
  if (!companionPath) return undefined;
  const absolute = join(projectRoot, companionPath);
  if (!existsSync(absolute)) return undefined;
  try {
    const parsed = loadYaml(readFileSync(absolute, 'utf-8')) as { import?: Record<string, unknown>; source?: Record<string, unknown> } | null;
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);
    const extra = parsed?.source?.extra;
    return {
      ...(text(parsed?.import?.sourceKind) ? { sourceKind: text(parsed?.import?.sourceKind) } : {}),
      ...(text(parsed?.import?.sourcePath) ? { sourcePath: text(parsed?.import?.sourcePath) } : {}),
      ...(text(parsed?.source?.objectType) ? { objectType: text(parsed?.source?.objectType) } : {}),
      ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? { extra: extra as Record<string, unknown> } : {}),
    };
  } catch {
    return undefined;
  }
}

interface ProjectBlockFile {
  /** Project-relative. */
  path: string;
  name: string;
  status: string;
  content: string;
  companion: string | null;
  objectId?: string;
}

/** Every saved query file under `blocks/` and `domains/`, with the verified query its companion says it came from. */
function projectBlockFiles(projectRoot: string): ProjectBlockFile[] {
  let registry: ReturnType<typeof loadDomainPackageRegistry> | undefined;
  const companionRegistry = { packageForPath: (filePath: string) => (registry ??= loadDomainPackageRegistry(projectRoot)).packageForPath(filePath) };
  const files: ProjectBlockFile[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(child, depth + 1);
        continue;
      }
      if (!entry.name.endsWith('.dql')) continue;
      const path = relative(projectRoot, child).replaceAll('\\', '/');
      let content = '';
      try {
        content = readFileSync(child, 'utf-8');
      } catch {
        continue;
      }
      const name = /^\s*block\s+"((?:[^"\\]|\\.)*)"/m.exec(content)?.[1];
      if (!name) continue;
      const companion = blockCompanionRelativePath(projectRoot, path, companionRegistry);
      const record = readCompanion(projectRoot, companion);
      files.push({
        path,
        name,
        status: /^\s*status\s*=\s*"([^"]+)"/m.exec(content)?.[1] ?? 'draft',
        content,
        companion,
        ...(record?.sourceKind === VERIFIED_QUERY_SOURCE_KIND && record.sourcePath ? { objectId: record.sourcePath } : {}),
      });
    }
  };
  walk(join(projectRoot, 'blocks'), 0);
  walk(join(projectRoot, 'domains'), 0);
  return files;
}

/** Where a new draft goes: the domain's drafts folder when the project has that domain, else `blocks/_drafts/`. */
function draftPathFor(projectRoot: string, domain: string, name: string): string {
  const folder = domain.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return folder && existsSync(join(projectRoot, 'domains', folder))
    ? `domains/${folder}/blocks/_drafts/${name}.dql`
    : `blocks/_drafts/${name}.dql`;
}

function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, 'utf-8');
  renameSync(temporary, path);
}

/** A value as the comparison reads it: numbers to `digits` significant digits, dates by their day when at midnight. */
function comparable(value: unknown, round?: 'cents'): string {
  const number = (input: number) => {
    if (!Number.isFinite(input)) return `n:${input}`;
    if (round === 'cents') return `n:${Math.round(input * 100) / 100}`;
    return `n:${Number(input.toPrecision(12))}`;
  };
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return number(value);
  if (typeof value === 'bigint') return number(Number(value));
  if (typeof value === 'boolean') return `b:${value}`;
  if (value instanceof Date) {
    const iso = value.toISOString();
    return `d:${iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso}`;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return number(Number(trimmed));
    const day = /^(\d{4}-\d{2}-\d{2})(?:[ T]00:00:00(?:\.0+)?(?:Z|[+-]00:?00)?)?$/.exec(trimmed);
    if (day) return `d:${day[1]}`;
    return `s:${value}`;
  }
  return `s:${JSON.stringify(value)}`;
}

function rowKeys(result: VerifiedQueryResult, round?: 'cents'): string[] {
  return result.rows.map((row) => JSON.stringify(result.columns.map((column) => comparable(row[column], round)))).sort();
}

/** How many rows of `left` have no partner in `right` (as multisets). */
function unmatched(left: string[], right: string[]): number {
  const counts = new Map<string, number>();
  for (const key of right) counts.set(key, (counts.get(key) ?? 0) + 1);
  let missing = 0;
  for (const key of left) {
    const count = counts.get(key) ?? 0;
    if (count > 0) counts.set(key, count - 1);
    else missing += 1;
  }
  return missing;
}

function shownValue(value: unknown): string {
  if (value === null || value === undefined) return 'empty';
  if (typeof value === 'number') return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
  if (value instanceof Date) return value.toISOString().replace('T00:00:00.000Z', '');
  return String(value);
}

/**
 * Their answer next to the certified one: the same values (rows in any order, columns by position, numbers to 12
 * significant digits) or how they differ. A difference only in rounding still differs; the detail says so.
 */
export function compareWithCertified(
  theirs: VerifiedQueryResult,
  certified: VerifiedQueryResult,
  labels: { theirs: string; certified: string } = { theirs: 'Their answer', certified: 'the certified saved query' },
): { same: boolean; detail: string } {
  if (theirs.columns.length !== certified.columns.length) {
    return { same: false, detail: `${labels.theirs} has ${theirs.columns.length} column${theirs.columns.length === 1 ? '' : 's'}; ${labels.certified} returns ${certified.columns.length}.` };
  }
  const left = rowKeys(theirs);
  const right = rowKeys(certified);
  if (left.length === right.length && unmatched(left, right) === 0) {
    return { same: true, detail: `Both return the same ${left.length === 1 ? 'value' : `${left.length} rows`}.` };
  }
  let detail: string;
  if (theirs.rows.length === 1 && certified.rows.length === 1 && theirs.columns.length === 1) {
    detail = `${labels.theirs} is ${shownValue(theirs.rows[0]![theirs.columns[0]!])}; ${labels.certified} gives ${shownValue(certified.rows[0]![certified.columns[0]!])}.`;
  } else {
    const differing = Math.max(unmatched(left, right), unmatched(right, left));
    detail = `${labels.theirs} has ${left.length} row${left.length === 1 ? '' : 's'} and ${labels.certified} ${right.length}; ${differing} ${differing === 1 ? 'row differs' : 'rows differ'}.`;
  }
  const roundedLeft = rowKeys(theirs, 'cents');
  const roundedRight = rowKeys(certified, 'cents');
  if (roundedLeft.length === roundedRight.length && unmatched(roundedLeft, roundedRight) === 0) detail += ' They match when rounded to 2 decimal places.';
  return { same: false, detail };
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split('\n').map((part) => part.trim()).find(Boolean) ?? 'The query failed.';
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

/** Runs `work` over `items`, at most `concurrency` at once, in order of start. */
async function inPool<T>(items: T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await work(item!);
    }
  });
  await Promise.all(lanes);
}

export function summarizeVerifiedQueries(queries: VerifiedQueryCheck[]): VerifiedQueriesSummary {
  const count = (status: VerifiedQueryStatus) => queries.filter((query) => query.statuses.includes(status)).length;
  return {
    total: queries.length,
    drafted: queries.filter((query) => query.draft === 'written' || query.draft === 'replaced' || query.draft === 'unchanged' || query.draft === 'kept_edited').length,
    runs: count('runs'),
    broken: count('broken'),
    empty: count('empty'),
    cantRead: count('cant_read'),
    noOwner: count('no_owner'),
    old: count('old'),
    sameAsCertified: count('same_as_certified'),
    differsFromCertified: count('differs_from_certified'),
    notChecked: count('not_checked'),
  };
}

/**
 * Draft each verified query and give it its check-up. One query can have several statuses: how its run went (Runs,
 * Empty, Broken, or Not checked past the cap), Can't read when it cannot run as Cortex Analyst runs it, No owner and
 * Old from what Snowflake records, and Same as / Differs from certified when a certified saved query of this project
 * records the same question.
 */
export async function draftVerifiedQueries(input: DraftVerifiedQueriesInput): Promise<DraftVerifiedQueriesResult> {
  const limits = { ...VERIFIED_QUERY_LIMITS, ...input.limits };
  const now = input.now ?? new Date();
  const files = projectBlockFiles(input.projectRoot);
  const byObjectId = new Map<string, ProjectBlockFile[]>();
  for (const file of files) if (file.objectId) byObjectId.set(file.objectId, [...(byObjectId.get(file.objectId) ?? []), file]);
  const takenNames = new Set(files.flatMap((file) => [file.name.toLowerCase(), file.path.split('/').pop()!.replace(/\.dql$/, '').toLowerCase()]));
  const takenPaths = new Set(files.map((file) => file.path));

  const checks: VerifiedQueryCheck[] = [];
  const runnable: Array<{ check: VerifiedQueryCheck; sql: string }> = [];
  for (const query of input.queries) {
    const check: VerifiedQueryCheck = {
      objectId: query.objectId,
      name: query.name,
      view: query.view,
      question: query.question,
      ...(query.verifiedBy ? { verifiedBy: query.verifiedBy } : {}),
      ...(query.verifiedAt !== undefined ? { verifiedAt: new Date(query.verifiedAt * 1000).toISOString() } : {}),
      ...(query.onboardingQuestion !== undefined ? { onboardingQuestion: query.onboardingQuestion } : {}),
      draft: 'none',
      statuses: [],
    };
    checks.push(check);
    const existing = byObjectId.get(query.objectId) ?? [];
    const saved = existing.find((file) => file.status !== 'draft');
    const edited = existing.find((file) => file.status === 'draft' && verifiedQueryDraftState(file.content) !== 'untouched');
    const untouched = existing.find((file) => file.status === 'draft' && verifiedQueryDraftState(file.content) === 'untouched');

    let reason = query.leftOut;
    const sql = query.runnableSql;
    if (!reason && sql !== undefined && sql.includes('"""')) reason = 'its SQL holds three double quotes in a row, which a saved query cannot hold';
    if (!reason && sql !== undefined) {
      const refused = input.refuse?.(sql);
      if (refused) reason = refused.replace(/\.$/, '');
    }
    if (reason || sql === undefined) {
      check.statuses.push('cant_read');
      check.reason = reason ?? 'it has no SQL ZLens can run';
      // A saved query a person keeps stays theirs; an untouched draft of a query that can no longer run stays too.
      const kept = saved ?? edited ?? untouched;
      if (kept) {
        check.path = kept.path;
        check.draft = saved ? 'saved' : edited ? 'kept_edited' : 'unchanged';
      }
    } else if (saved) {
      check.path = saved.path;
      check.draft = 'saved';
    } else if (edited) {
      check.path = edited.path;
      check.draft = 'kept_edited';
    } else {
      const domain = query.view.split('.')[1] ?? 'snowflake';
      let path = untouched?.path;
      let name = untouched?.name;
      if (!path || !name) {
        const base = verifiedQueryDraftName(query.name);
        name = base;
        for (let index = 2; takenNames.has(name) || takenPaths.has(draftPathFor(input.projectRoot, domain, name)); index += 1) name = `${base}_${index}`;
        path = draftPathFor(input.projectRoot, domain, name);
        takenNames.add(name);
        takenPaths.add(path);
      }
      const content = renderVerifiedQueryDraft({ name, domain, ...(input.owner ? { owner: input.owner } : {}), query });
      check.path = path;
      if (untouched && untouched.content === content) {
        check.draft = 'unchanged';
      } else {
        writeFileAtomic(join(input.projectRoot, path), content);
        const companion = blockCompanionRelativePath(input.projectRoot, path);
        if (companion) writeFileAtomic(join(input.projectRoot, companion), renderCompanion({ name, domain, ...(input.owner ? { owner: input.owner } : {}), query }));
        check.draft = untouched ? 'replaced' : 'written';
      }
    }
    if (sql !== undefined && !check.statuses.includes('cant_read')) runnable.push({ check, sql });
    if (!query.verifiedBy) check.statuses.push('no_owner');
    if (query.verifiedAt !== undefined && now.getTime() - query.verifiedAt * 1000 > limits.oldAfterDays * 86_400_000) check.statuses.push('old');
  }

  // An untouched draft whose verified query is gone from a view this import read is removed, as importing replaces
  // the last import. A draft a person changed, or saved, stays.
  const removed: string[] = [];
  const read = new Set(input.views);
  const present = new Set(input.queries.map((query) => query.objectId));
  for (const file of files) {
    if (!file.objectId || present.has(file.objectId) || file.status !== 'draft' || verifiedQueryDraftState(file.content) !== 'untouched') continue;
    const view = /^"((?:[^"]|"")*)"\."((?:[^"]|"")*)"\."((?:[^"]|"")*)"\./.exec(file.objectId);
    if (!view || !read.has([view[1], view[2], view[3]].map((part) => part!.replace(/""/g, '"')).join('.'))) continue;
    rmSync(join(input.projectRoot, file.path), { force: true });
    if (file.companion) rmSync(join(input.projectRoot, file.companion), { force: true });
    removed.push(file.path);
  }

  // The check-up: each runnable query once, read-only and capped, at most `maxChecks` per import.
  const run = input.run;
  const toRun = run ? runnable.slice(0, limits.maxChecks) : [];
  for (const { check } of runnable.slice(toRun.length)) check.statuses.unshift('not_checked');
  const certifiedRuns = new Map<string, Promise<VerifiedQueryResult | { reason: string }>>();
  const certifiedResult = (path: string) => {
    let pending = certifiedRuns.get(path);
    if (!pending) {
      pending = (async () => {
        try {
          const sql = (await input.certifiedSql?.(path)) ?? { reason: 'its SQL could not be read' };
          if ('reason' in sql) return sql;
          return await run!(sql.sql, input.signal);
        } catch (error) {
          return { reason: `it did not run: ${firstLine(error)}` };
        }
      })();
      certifiedRuns.set(path, pending);
    }
    return pending;
  };
  await inPool(toRun, limits.concurrency, async ({ check, sql }) => {
    if (input.signal?.aborted) {
      check.statuses.unshift('not_checked');
      return;
    }
    let result: VerifiedQueryResult;
    try {
      result = await run!(sql, input.signal);
    } catch (error) {
      if (input.signal?.aborted) {
        check.statuses.unshift('not_checked');
        return;
      }
      check.statuses.unshift('broken');
      check.error = firstLine(error);
      check.checkedAt = new Date().toISOString();
      return;
    }
    check.checkedAt = new Date().toISOString();
    check.rows = result.rows.length;
    if (result.truncated) check.truncated = true;
    check.statuses.unshift(result.rows.length === 0 ? 'empty' : 'runs');

    // Same as / Differs from certified: one certified saved query recording the same question, normalised.
    const asked = normalizeQuestion(check.question);
    const matches = asked ? (input.certified ?? []).filter((block) => block.questions.some((question) => normalizeQuestion(question) === asked)) : [];
    if (matches.length > 1) {
      check.certifiedNote = `${matches.length} certified saved queries record this question, so the answers were not compared.`;
      return;
    }
    const block = matches[0];
    if (!block) return;
    if (result.truncated) {
      check.certifiedNote = `Not compared with ${block.name}: their answer has more than ${limits.maxRows.toLocaleString('en-US')} rows.`;
      return;
    }
    const certified = await certifiedResult(block.path);
    if ('reason' in certified) {
      check.certifiedNote = `Not compared with ${block.name}: ${certified.reason}.`;
      return;
    }
    if (certified.truncated) {
      check.certifiedNote = `Not compared with ${block.name}: it returns more than ${limits.maxRows.toLocaleString('en-US')} rows.`;
      return;
    }
    const compared = compareWithCertified(result, certified);
    const position = check.statuses.findIndex((status) => status === 'no_owner' || status === 'old');
    check.statuses.splice(position < 0 ? check.statuses.length : position, 0, compared.same ? 'same_as_certified' : 'differs_from_certified');
    check.certified = { name: block.name, path: block.path, detail: compared.detail };
  });

  writeVerifiedQueriesRecord(input.projectRoot, checks, now);
  return { queries: checks, summary: summarizeVerifiedQueries(checks), removed };
}

/** The check-ups on record: the last import's, and earlier ones of views it did not read. */
export function readVerifiedQueriesRecord(projectRoot: string): VerifiedQueriesRecord | null {
  const path = join(projectRoot, RECORD_PATH);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as VerifiedQueriesRecord;
    return parsed?.version === 1 && Array.isArray(parsed.queries) ? parsed : null;
  } catch {
    return null;
  }
}

function writeVerifiedQueriesRecord(projectRoot: string, checks: VerifiedQueryCheck[], now: Date): void {
  const views = new Set(checks.map((check) => check.view));
  const earlier = (readVerifiedQueriesRecord(projectRoot)?.queries ?? []).filter((check) => !views.has(check.view) && !checks.some((current) => current.objectId === check.objectId));
  const record: VerifiedQueriesRecord = { version: 1, importedAt: now.toISOString(), queries: [...checks, ...earlier] };
  writeFileAtomic(join(projectRoot, RECORD_PATH), `${JSON.stringify(record, null, 2)}\n`);
}

/** A project-relative block path a request named, or undefined when it leaves the project or is not a saved query. */
function safeBlockPath(path: string): string | undefined {
  const normalized = normalize(path).replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized || isAbsolute(path) || normalized.startsWith('../') || normalized === '..' || !normalized.endsWith('.dql')) return undefined;
  return normalized;
}

/**
 * Where a saved query came from, when a Snowflake verified query was drafted into it, with its check-up: the record
 * of the last check-up, or what its companion keeps (who verified it and when) when there is none. Undefined for any
 * other saved query.
 */
export function verifiedQueryForBlock(projectRoot: string, blockPath: string): VerifiedQueryCheck | undefined {
  const path = safeBlockPath(blockPath);
  if (!path) return undefined;
  const companion = readCompanion(projectRoot, blockCompanionRelativePath(projectRoot, path));
  if (companion?.sourceKind !== VERIFIED_QUERY_SOURCE_KIND || !companion.sourcePath) return undefined;
  const recorded = readVerifiedQueriesRecord(projectRoot)?.queries.find((check) => check.objectId === companion.sourcePath);
  if (recorded) return { ...recorded, path };
  const view = /^"((?:[^"]|"")*)"\."((?:[^"]|"")*)"\."((?:[^"]|"")*)"\.(.+)$/.exec(companion.sourcePath);
  const extra = companion.objectType === 'verified_query' ? companion.extra ?? {} : {};
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const verifiedBy = text(extra.verifiedBy);
  const verifiedAt = text(extra.verifiedAt);
  return {
    objectId: companion.sourcePath,
    name: view?.[4] ?? companion.sourcePath,
    view: view ? [view[1], view[2], view[3]].map((part) => part!.replace(/""/g, '"')).join('.') : '',
    question: '',
    ...(verifiedBy ? { verifiedBy } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(typeof extra.onboardingQuestion === 'boolean' ? { onboardingQuestion: extra.onboardingQuestion } : {}),
    path,
    draft: 'unchanged',
    statuses: [],
  };
}
