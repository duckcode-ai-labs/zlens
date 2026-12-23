import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { addCertifiedLineColumn, blockCompanionRelativePath, certifiedSourceState, mapCertifiedSqlToView, semanticViewYamlModel, withoutTrailingDots, wrapVerifiedQuerySql, type SemanticViewYamlModel } from '@zlens/core';
import { readCompanionCertification } from './certification-receipt.js';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { compareWithCertified, VERIFIED_QUERY_LIMITS, type VerifiedQueryResult } from './snowflake-verified-queries.js';
import { readZlensEntriesRecord, syncDifferences, type ZlensEntriesRecord } from './snowflake-verified-query-sync.js';

/**
 * SEND A CERTIFIED ANSWER BACK TO A SEMANTIC VIEW: the ZLens app for Snowflake only.
 *
 * A certified saved query becomes a verified query of a Snowflake semantic view the app imported, so Cortex Analyst
 * reuses the answer the team signed off. ZLens never changes the view itself. It prepares what the view's owner runs
 * or commits:
 *
 * - "Changed in Snowflake": a script to paste into a worksheet. It checks that the view is still the one ZLens read
 *   (the SHA-256 of its YAML), then applies the view's own YAML with the ZLens entry added, replaced or removed.
 * - "Deployed from Git": the entry to add to the view's YAML in their repository, and the same entry as a DDL
 *   `AI_VERIFIED_QUERIES` clause. ZLens opens no pull request.
 *
 * Before anything is prepared, the answer is written in the view's own names (mapCertifiedSqlToView, which refuses
 * when it cannot be sure), and both that SQL, inside the wrapper Cortex Analyst runs it in, and the certified SQL are
 * run once, read-only and capped. It is prepared only when both return the same values.
 *
 * The entry's SQL then gets the Certified line as one more column, a constant at the end of its outer SELECT list
 * (decision D18 a): `..., 'Certified: <name> (v<n>). Approved by <approver>, <D Mon YYYY>.' AS certified`, in the
 * words of the app's run tool (D19). An agent that answers from the verified query sees the line and gives it word for
 * word. Where ZLens cannot add it with certainty (addCertifiedLineColumn), the entry goes without it and the result
 * says so in one sentence.
 *
 * Each view's way (Git or Snowflake) and each send are kept in `.dql/local/` (the app's own state, never in the
 * shared model files). The last send of an answer to a view also keeps what the page showed (the script, or the Git
 * entry), so the page shows it again until ZLens sees it applied (run 26: shown once, then lost).
 */

/** How a view's definition is kept: asked once per view, then remembered. */
export type SendBackDeployment = 'git' | 'snowflake';

export interface SendBackView {
  database: string;
  schema: string;
  name: string;
}

/** A verified query entry, in the order the view's YAML lists the fields. No `use_as_onboarding_question`. */
export interface SendBackEntry {
  name: string;
  question: string;
  sql: string;
  verified_at: number;
  verified_by: string;
}

/** A certified answer, as it is sent. */
export interface SendBackAnswer {
  /** The saved query's project path. */
  path: string;
  /** The saved query's name. */
  name: string;
  /** The certified question, word for word. */
  question: string;
  /** The SQL the certified saved query runs. */
  sql: string;
  /** Its certified version in History. */
  version: number;
  /** When it was certified (ISO). */
  certifiedAt: string;
  /** Who certified it: the name shown in "verified by". */
  approver: string;
}

export interface SendBackResultSample {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
}

/** The before-send test: the answer in the view's names next to the certified answer. */
export interface SendBackTest {
  same: boolean;
  detail: string;
  /** The SQL that ran for the view: the mapped answer inside the wrapper. */
  sql: string;
  view: SendBackResultSample;
  certified: SendBackResultSample;
  /** The two answers name their columns differently (the values are what is compared). */
  columnNames?: string;
}

export interface SendBackGitSnippet {
  /** The entry, as a YAML list item to put under `verified_queries:`. */
  entryYaml: string;
  /** The same entry as a DDL clause. */
  ddl: string;
  /** Why VERIFIED_BY is not in the DDL clause. */
  ddlNote: string;
  fileName: string;
}

export type SendBackPrepared =
  | { status: 'refused'; view: string; reason: string; test?: SendBackTest }
  | {
    status: 'ready';
    view: string;
    deployment: SendBackDeployment;
    action: 'add' | 'replace' | 'remove';
    entryName: string;
    entry?: SendBackEntry;
    test?: SendBackTest;
    script?: string;
    scriptFileName?: string;
    git?: SendBackGitSnippet;
    removeNote?: string;
    yamlSha256: string;
    preparedAt: string;
    /** One sentence when the entry goes without the Certified line as a column. */
    lineNote?: string;
  };

/**
 * What the page showed when a send or removal was prepared: the script, or the Git entry, and the lines above it.
 * Kept on the last send of an answer to a view only, so the page shows it again (run 26: shown once, then lost).
 * The test's own rows are not kept: only whether it passed and its sentence.
 */
export interface SendBackShown {
  script?: string;
  scriptFileName?: string;
  git?: SendBackGitSnippet;
  removeNote?: string;
  lineNote?: string;
  test?: { same: boolean; detail: string; columnNames?: string };
}

/** What the app keeps of each send: PR-free, in the app's own state. */
export interface SendBackRecordSend {
  view: string;
  entry: string;
  action: 'add' | 'replace' | 'remove';
  mode: 'script' | 'git';
  answer: { path: string; name: string; question?: string; version?: number; certifiedAt?: string };
  preparedAt: string;
  preparedBy?: string;
  /** SHA-256 of the view's YAML as ZLens read it. */
  yamlSha256: string;
  /** SHA-256 of the YAML the script applies (Snowflake mode). */
  sentYamlSha256?: string;
  sql?: string;
  verifiedBy?: string;
  verifiedAt?: number;
  /**
   * The Certified line this send was made for (D18 a). A send from before ZLens wrote the line has none, and its
   * entry shows as "Certified line out of date" until it is sent again.
   */
  certifiedLine?: string;
  /** Why the SQL does not carry that line as a column, when it does not. */
  lineLeftOut?: string;
  /** What the page showed: on the last send of this answer to this view only. */
  shown?: SendBackShown;
}

export interface SendBackRecord {
  version: 1;
  views: Record<string, { deployment: SendBackDeployment; chosenBy?: string; chosenAt: string }>;
  sends: SendBackRecordSend[];
}

export const SEND_BACK_RECORD_PATH = join('.dql', 'local', 'snowflake-send-back.json');
const MAX_SENDS = 500;
const SAMPLE_ROWS = 20;

/** `DB.SCHEMA.VIEW`, the key a view is known by in the record and on the page. */
export function sendBackViewKey(view: SendBackView): string {
  return `${view.database}.${view.schema}.${view.name}`;
}

/** `DB.SCHEMA.VIEW` back into its parts (names as Snowflake gives them, without quotes). */
export function parseSendBackViewKey(key: string): SendBackView | undefined {
  const parts = key.split('.');
  if (parts.length !== 3 || parts.some((part) => !part.trim())) return undefined;
  return { database: parts[0]!, schema: parts[1]!, name: parts[2]! };
}

const quoteIdentifier = (name: string) => `"${name.replace(/"/g, '""')}"`;
const simpleName = (name: string) => (/^[A-Z_][A-Z0-9_$]*$/.test(name) ? name : quoteIdentifier(name));

/** The statement that reads a view's YAML: the same one the import reads it with. */
export function readSemanticViewYamlSql(view: SendBackView): string {
  const fqn = `${quoteIdentifier(view.database)}.${quoteIdentifier(view.schema)}.${quoteIdentifier(view.name)}`;
  return `SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW(${sqlStringLiteral(fqn)}) AS VIEW_YAML`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A Snowflake single-quoted string: `\` and `'` doubled. */
export function sqlStringLiteral(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * A Snowflake single-quoted string inside a `$$ ... $$` block: `\` and `'` doubled, and each `$` that comes before
 * another written `\x24`, so the text can never close the block.
 */
export function scriptStringLiteral(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\$(?=\$)/g, '\\x24')}'`;
}

/** The verified query a certified saved query becomes: `ZLENS_` and its name, upper case. */
export function verifiedQueryEntryName(answerName: string): string {
  const slug = answerName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 200);
  return `ZLENS_${slug || 'ANSWER'}`;
}

const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, ' ').trim();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "11 Dec 2026", in UTC, as the run tool writes the day (DAY, then TO_CHAR 'Mon YYYY'); undefined when it is not a time. */
export function certifiedDay(iso: string): string | undefined {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return undefined;
  const day = new Date(at);
  return `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
}

/**
 * The Certified line of a sent answer (D18 a), in the run tool's words (D19): its name, its version, who approved it
 * and the day. "Certified: Net sales in Q1 2025 (v3). Approved by Dana Lee, 10 Dec 2026." A sent answer takes no
 * inputs (certifiedAnswerToSend refuses one that does), so there is no ", for <input> <value>" part.
 */
export function verifiedQueryCertifiedLine(answer: Pick<SendBackAnswer, 'name' | 'version' | 'approver' | 'certifiedAt'>): string {
  const approver = answer.approver.replace(/\s+/g, ' ').trim();
  return `Certified: ${answer.name.replace(/\s+/g, ' ').trim()} (v${answer.version}). Approved by ${approver || '?'}, ${certifiedDay(answer.certifiedAt) ?? '?'}.`;
}

/**
 * The entry's SQL with its Certified line as a column (D18 a), when ZLens can add it with certainty and the wrapper
 * Cortex Analyst runs it in still holds it; else the SQL as it is, and why.
 */
export function verifiedQuerySqlWithLine(answer: SendBackAnswer, sql: string, model?: SemanticViewYamlModel): { sql: string; line: string; leftOut?: string } {
  const line = verifiedQueryCertifiedLine(answer);
  const added = addCertifiedLineColumn(sql, line);
  if ('leftOut' in added) return { sql, line, leftOut: added.leftOut };
  if (model) {
    const wrapped = wrapVerifiedQuerySql(added.sql, model.wrapper);
    if ('leftOut' in wrapped) return { sql, line, leftOut: `the wrapper Cortex Analyst runs it in cannot hold it with the column (${wrapped.leftOut})` };
  }
  return { sql: added.sql, line };
}

/** The entry (decision D7): the certified question word for word, who approved it and when, in Unix seconds. */
export function buildVerifiedQueryEntry(answer: SendBackAnswer, sql: string): SendBackEntry {
  const certifiedAt = Date.parse(answer.certifiedAt);
  return {
    name: verifiedQueryEntryName(answer.name),
    question: answer.question,
    sql,
    verified_at: Number.isFinite(certifiedAt) ? Math.floor(certifiedAt / 1000) : 0,
    verified_by: `${oneLine(answer.approver)} via ZLens, Certified v${answer.version}`,
  };
}

/** The entry as a YAML list item, indented `indent` spaces. */
export function entryYaml(entry: SendBackEntry, indent = 0): string {
  const text = dumpYaml([{ ...entry }], { lineWidth: -1, noRefs: true });
  const pad = ' '.repeat(indent);
  return text.split('\n').map((line) => (line ? `${pad}${line}` : line)).join('\n');
}

/* ------------------------------------------------------------------------------------------------------------------
 * The view's YAML, edited as text: everything the view's owner wrote stays as Snowflake gave it.
 * ---------------------------------------------------------------------------------------------------------------- */

interface TopBlock { key: string; start: number; end: number }

const TOP_KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z_][\w-]*)\s*:(?=\s|$)/;

/** The document's top-level keys, each with its lines `[start, end)`. Undefined when ZLens cannot tell them apart. */
function topLevelBlocks(lines: string[]): TopBlock[] | undefined {
  const blocks: TopBlock[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim() || /^\s/.test(line) || line.startsWith('#') || line.startsWith('-')) continue;
    if (line === '---' && blocks.length === 0) continue;
    const match = TOP_KEY.exec(line);
    if (!match) return undefined;
    if (blocks.length) blocks.at(-1)!.end = index;
    const raw = match[1]!;
    blocks.push({ key: raw.startsWith('"') || raw.startsWith("'") ? String(loadYaml(raw)) : raw, start: index, end: lines.length });
  }
  return blocks;
}

const isZlensEntry = (item: unknown) => {
  const name = (item as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.toUpperCase().startsWith('ZLENS_');
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export type SendBackChange = { kind: 'put'; entry: SendBackEntry } | { kind: 'remove'; name: string };

export type EditedYaml = { yaml: string; action: 'add' | 'replace' | 'remove' } | { refused: string };

/**
 * The view's YAML with the change: `tags:` left out (Snowflake refuses them in a create-or-alter, and leaves the
 * view's tags as they are), and under `verified_queries:` the ZLens entry added, put in place of the one of that
 * name (any case), or removed. Every other line stays as it was read.
 */
export function editVerifiedQueriesYaml(source: string, change: SendBackChange): EditedYaml {
  const cannot = (why: string): EditedYaml => ({ refused: `ZLens cannot edit the view's YAML with certainty (${why})` });
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(loadYaml(source));
  } catch (error) {
    return cannot(`it does not read as YAML: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`);
  }
  if (!parsed) return cannot('it is not a mapping');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const hadFinalNewline = lines.at(-1) === '';
  if (hadFinalNewline) lines.pop();
  let blocks = topLevelBlocks(lines);
  if (!blocks) return cannot('a top-level line is not a key');

  // Leave `tags:` out.
  const tags = blocks.find((block) => block.key === 'tags');
  if (tags) {
    lines.splice(tags.start, tags.end - tags.start);
    blocks = topLevelBlocks(lines)!;
  }

  const list = Array.isArray(parsed.verified_queries) ? parsed.verified_queries : [];
  if (parsed.verified_queries !== undefined && parsed.verified_queries !== null && !Array.isArray(parsed.verified_queries)) return cannot('verified_queries is not a list');
  const name = change.kind === 'put' ? change.entry.name : change.name;
  const at = list.findIndex((item) => String(asRecord(item)?.name ?? '').toUpperCase() === name.toUpperCase());
  if (change.kind === 'remove' && at < 0) return { refused: `${name} is not in the view: there is nothing to remove` };
  const action: 'add' | 'replace' | 'remove' = change.kind === 'remove' ? 'remove' : at < 0 ? 'add' : 'replace';

  const block = blocks.find((candidate) => candidate.key === 'verified_queries');
  // The list style the view uses: items under a key at the key's own indent (as Snowflake writes it), or further in.
  const tablesBlock = blocks.find((candidate) => candidate.key === 'tables');
  const styleIndent = tablesBlock ? (/^(\s*)-/.exec(lines.slice(tablesBlock.start + 1, tablesBlock.end).find((line) => /^\s*-/.test(line)) ?? '')?.[1]?.length ?? 0) : 0;

  if (!block) {
    if (change.kind === 'remove') return { refused: `${name} is not in the view: there is nothing to remove` };
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    lines.push('verified_queries:', ...entryYaml(change.entry, styleIndent).replace(/\n$/, '').split('\n'));
    return { yaml: `${lines.join(newline)}${newline}`, action };
  }

  const header = lines[block.start]!;
  const afterColon = header.slice(header.indexOf(':') + 1).replace(/\s+#.*$/, '').trim();
  // `verified_queries:` with its items on the lines below; an empty list may be written `[]` on the key's line.
  if (afterColon !== '' && !(['[]', '~', 'null'].includes(afterColon) && list.length === 0)) return cannot('verified_queries is written in one line');
  if (afterColon !== '') lines[block.start] = 'verified_queries:';
  let itemIndent = styleIndent;
  const first = lines.slice(block.start + 1, block.end).find((line) => line.trim() && !line.trim().startsWith('#'));
  if (first !== undefined) {
    const match = /^(\s*)-(\s|$)/.exec(first);
    if (!match) return cannot('verified_queries holds something other than list items');
    itemIndent = match[1]!.length;
  }
  const itemStarts: number[] = [];
  for (let index = block.start + 1; index < block.end; index += 1) {
    const line = lines[index]!;
    if (line.startsWith(' '.repeat(itemIndent)) && /^-(\s|$)/.test(line.slice(itemIndent))) itemStarts.push(index);
  }
  if (itemStarts.length !== list.length) return cannot('its verified queries do not line up with the list');
  // Each item's text is the item the list holds.
  for (let index = 0; index < itemStarts.length; index += 1) {
    const end = index + 1 < itemStarts.length ? itemStarts[index + 1]! : block.end;
    const text = lines.slice(itemStarts[index]!, end).map((line) => line.slice(Math.min(itemIndent, line.length - line.trimStart().length))).join('\n');
    let item: unknown;
    try {
      item = (loadYaml(text) as unknown[] | undefined)?.[0];
    } catch {
      return cannot('one of its verified queries does not read on its own');
    }
    if (String(asRecord(item)?.name ?? '') !== String(asRecord(list[index])?.name ?? '')) return cannot('its verified queries do not line up with the list');
  }

  const itemEnd = (index: number) => {
    let end = index + 1 < itemStarts.length ? itemStarts[index + 1]! : block.end;
    // A blank line or comment after the last item belongs to what follows.
    if (index + 1 >= itemStarts.length) while (end > itemStarts[index]! + 1 && (!lines[end - 1]!.trim() || lines[end - 1]!.trim().startsWith('#'))) end -= 1;
    return end;
  };
  if (change.kind === 'remove') {
    if (itemStarts.length === 1) {
      // The last verified query: the key goes too.
      lines.splice(block.start, itemEnd(0) - block.start);
    } else {
      const start = itemStarts[at]!;
      lines.splice(start, itemEnd(at) - start);
    }
  } else {
    const entryLines = entryYaml(change.entry, itemIndent).replace(/\n$/, '').split('\n');
    if (at >= 0) {
      const start = itemStarts[at]!;
      lines.splice(start, itemEnd(at) - start, ...entryLines);
    } else if (itemStarts.length) {
      lines.splice(itemEnd(itemStarts.length - 1), 0, ...entryLines);
    } else {
      lines.splice(block.start + 1, 0, ...entryLines);
    }
  }
  return { yaml: `${lines.join(newline)}${hadFinalNewline ? newline : ''}`, action };
}

/** The first place two parsed YAML values differ, as a path (`tables[0].facts[2].expr`); undefined when equal. */
function firstDifference(a: unknown, b: unknown, path: string): string | undefined {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime() ? undefined : path || '(the whole YAML)';
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return path || '(the whole YAML)';
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      if (index >= a.length || index >= b.length) return `${path}[${index}]`;
      const found = firstDifference(a[index], b[index], `${path}[${index}]`);
      if (found) return found;
    }
    return undefined;
  }
  const left = asRecord(a);
  const right = asRecord(b);
  if (left || right) {
    if (!left || !right) return path || '(the whole YAML)';
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      const child = path ? `${path}.${key}` : key;
      if (!(key in left) || !(key in right)) return child;
      const found = firstDifference(left[key], right[key], child);
      if (found) return found;
    }
    return undefined;
  }
  return Object.is(a, b) ? undefined : path || '(the whole YAML)';
}

/**
 * The safety rule (decision D10): read both YAML texts. Apart from the ZLens entries and the tags left out, they must
 * be equal; and the ZLens entries must be the view's own with exactly this change. Otherwise ZLens refuses and says
 * where they differ.
 */
export function checkSentYaml(read: string, sent: string, change: SendBackChange): { ok: true } | { refused: string } {
  let before: Record<string, unknown> | undefined;
  let after: Record<string, unknown> | undefined;
  try {
    before = asRecord(loadYaml(read));
    after = asRecord(loadYaml(sent));
  } catch (error) {
    return { refused: `the YAML to send does not read back (${(error instanceof Error ? error.message : String(error)).split('\n')[0]})` };
  }
  if (!before || !after) return { refused: 'the YAML to send does not read back as a view' };
  if ('tags' in after) return { refused: 'the YAML to send still holds tags, which Snowflake refuses here' };
  const listOf = (doc: Record<string, unknown>) => (Array.isArray(doc.verified_queries) ? doc.verified_queries : []);
  const rest = (doc: Record<string, unknown>) => {
    const copy: Record<string, unknown> = { ...doc };
    delete copy.tags;
    const theirs = listOf(doc).filter((item) => !isZlensEntry(item));
    if (theirs.length) copy.verified_queries = theirs;
    else delete copy.verified_queries;
    return copy;
  };
  const different = firstDifference(rest(before), rest(after), '');
  if (different) return { refused: `the YAML to send would change ${different}, which is not a ZLens entry` };

  const name = (change.kind === 'put' ? change.entry.name : change.name).toUpperCase();
  const ours = listOf(before).filter(isZlensEntry);
  const at = ours.findIndex((item) => String(asRecord(item)?.name ?? '').toUpperCase() === name);
  const expected = change.kind === 'remove'
    ? ours.filter((_, index) => index !== at)
    : at >= 0 ? ours.map((item, index) => (index === at ? { ...change.entry } : item)) : [...ours, { ...change.entry }];
  const zlensDifferent = firstDifference(expected, listOf(after).filter(isZlensEntry), 'verified_queries');
  if (zlensDifferent) return { refused: `the YAML to send would change the ZLens entries other than as asked (${zlensDifferent})` };
  return { ok: true };
}

/* ------------------------------------------------------------------------------------------------------------------
 * What the view's owner runs or commits.
 * ---------------------------------------------------------------------------------------------------------------- */

/**
 * The script for a view changed in Snowflake: paste into a worksheet and run as a role that owns the view. It stops,
 * changing nothing, when the view's YAML is no longer the one ZLens read (decision D15); otherwise it applies the
 * view's own YAML with the change (create or alter: grants, tags and creation time stay).
 */
export function sendBackScript(input: {
  view: SendBackView;
  readYamlSha256: string;
  yaml: string;
  action: 'add' | 'replace' | 'remove';
  entryName: string;
  /**
   * For a removal only: heldReason, the keep-right check holds the answer (the app for Snowflake), and why; or
   * stillCertified, the answer stays certified and is taken out of this view only.
   */
  answer: { name: string; version?: number; heldReason?: string; stillCertified?: boolean };
  preparedAt: string;
  preparedBy?: string;
}): string {
  const key = sendBackViewKey(input.view);
  const fqn = `${quoteIdentifier(input.view.database)}.${quoteIdentifier(input.view.schema)}.${quoteIdentifier(input.view.name)}`;
  const schema = `${simpleName(input.view.database)}.${simpleName(input.view.schema)}`;
  const what = input.action === 'remove'
    ? input.answer.stillCertified
      ? `removes verified query ${input.entryName} (the certified answer "${oneLine(input.answer.name)}" is taken out of this view only; it stays certified in ZLens)`
      : `removes verified query ${input.entryName} (the answer "${oneLine(input.answer.name)}" ${input.answer.heldReason
        ? `is held: ${withoutTrailingDots(oneLine(input.answer.heldReason))}` : 'is no longer certified'})`
    : `${input.action === 'add' ? 'adds' : 'replaces'} verified query ${input.entryName} (the certified answer "${oneLine(input.answer.name)}"${input.answer.version ? `, Certified v${input.answer.version}` : ''})`;
  const done = input.action === 'remove' ? `removed ${input.entryName} from ${key}` : `${input.action === 'add' ? 'added' : 'replaced'} ${input.entryName} in ${key}`;
  return [
    `-- ZLens: send certified answers to the semantic view ${oneLine(key)}`,
    `-- Prepared ${input.preparedAt}${input.preparedBy ? ` by ${oneLine(input.preparedBy)}` : ''}. ZLens did not run it and never changes the view itself.`,
    `-- What it does: ${what}. Nothing else in the view changes.`,
    '-- The view\'s tags are left out of the YAML because Snowflake refuses them here; the tags themselves stay as they are.',
    '-- The first time a view is applied from YAML, Snowflake adds a CA extension to it (DESC SEMANTIC VIEW shows it). That is expected.',
    // Run 27, item 2: a removal does not take the extension out, so the view is not byte for byte as before the add.
    ...(input.action === 'remove' ? ['-- Removing the entry leaves that CA extension in the view, so the view is not exactly as it was before the first ZLens script. That is expected.'] : []),
    '-- Run it as a role that owns the view. If the view changed after ZLens read it, the script stops and changes nothing.',
    'EXECUTE IMMEDIATE $$',
    'DECLARE',
    '  read_hash VARCHAR;',
    `  view_changed EXCEPTION (-20001, ${scriptStringLiteral('ZLens: the view changed after ZLens read it, so nothing was applied. Prepare the script again in ZLens.')});`,
    'BEGIN',
    `  SELECT SHA2(SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW(${scriptStringLiteral(fqn)}), 256) INTO :read_hash;`,
    `  IF (read_hash IS NULL OR read_hash <> ${scriptStringLiteral(input.readYamlSha256)}) THEN`,
    '    RAISE view_changed;',
    '  END IF;',
    `  CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_YAML(${scriptStringLiteral(schema)}, ${scriptStringLiteral(input.yaml)}, FALSE, TRUE);`,
    `  RETURN ${scriptStringLiteral(`ZLens: ${done}.`)};`,
    'END;',
    '$$;',
    '',
  ].join('\n');
}

/** For a view deployed from Git: the entry to add to its YAML, and the same entry as a DDL clause. */
export function sendBackGitSnippet(entry: SendBackEntry): SendBackGitSnippet {
  const ddlString = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  const ddl = [
    'AI_VERIFIED_QUERIES (',
    `  ${simpleName(entry.name)} AS (`,
    `    QUESTION ${ddlString(entry.question)}`,
    `    VERIFIED_AT ${entry.verified_at}`,
    `    SQL ${ddlString(entry.sql)}`,
    '  )',
    ')',
  ].join('\n');
  return {
    entryYaml: entryYaml(entry),
    ddl,
    ddlNote: `VERIFIED_BY is left out of the DDL: there it takes the form '(<purpose> = <contact>)', not a name. The YAML entry says "${entry.verified_by}". If the view's DDL already has AI_VERIFIED_QUERIES, put this entry inside that list.`,
    fileName: `${entry.name.toLowerCase()}.yaml`,
  };
}

/* ------------------------------------------------------------------------------------------------------------------
 * The record, in the app's own state.
 * ---------------------------------------------------------------------------------------------------------------- */

function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, 'utf-8');
  renameSync(temporary, path);
}

export function readSendBackRecord(projectRoot: string): SendBackRecord {
  const path = join(projectRoot, SEND_BACK_RECORD_PATH);
  const empty: SendBackRecord = { version: 1, views: {}, sends: [] };
  if (!existsSync(path)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as SendBackRecord;
    if (parsed?.version !== 1) return empty;
    return { version: 1, views: asRecord(parsed.views) as SendBackRecord['views'] ?? {}, sends: Array.isArray(parsed.sends) ? parsed.sends : [] };
  } catch {
    return empty;
  }
}

function writeSendBackRecord(projectRoot: string, record: SendBackRecord): void {
  writeFileAtomic(join(projectRoot, SEND_BACK_RECORD_PATH), `${JSON.stringify({ ...record, sends: record.sends.slice(-MAX_SENDS) }, null, 2)}\n`);
}

/** Remembers how a view is kept (decision D13): asked once, changed only when someone chooses again. */
export function rememberDeployment(projectRoot: string, view: string, deployment: SendBackDeployment, by: string | undefined, now = new Date()): void {
  const record = readSendBackRecord(projectRoot);
  record.views[view] = { deployment, ...(by ? { chosenBy: by } : {}), chosenAt: now.toISOString() };
  writeSendBackRecord(projectRoot, record);
}

export function recordSend(projectRoot: string, send: SendBackRecordSend): void {
  const record = readSendBackRecord(projectRoot);
  // What the page showed is kept on the last send of this answer to this view only: the record stays small.
  const sameAnswer = (other: SendBackRecordSend) => other.view === send.view && other.answer.path === send.answer.path;
  record.sends = record.sends.map((other) => {
    if (!other.shown || !sameAnswer(other)) return other;
    const { shown: _shown, ...rest } = other;
    return rest;
  });
  record.sends.push(send);
  writeSendBackRecord(projectRoot, record);
}

/** The last send of an answer to a view, whatever it did. */
export function lastSend(record: SendBackRecord, view: string, path: string): SendBackRecordSend | undefined {
  return [...record.sends].reverse().find((send) => send.view === view && send.answer.path === path);
}

/** The last time an answer was put in a view (added or replaced), whether a removal was prepared since or not. */
export function lastPutEntry(record: SendBackRecord, view: string, path: string): SendBackRecordSend | undefined {
  return [...record.sends].reverse().find((send) => send.view === view && send.answer.path === path && send.action !== 'remove');
}

/** What the last import that read a view found there: when it read it, and the view's ZLENS_ entries. */
export type ViewEntriesRead = ZlensEntriesRecord['views'][string];

/** The last import's read of one view (names in any case), or undefined when no import read it. */
export function viewEntriesRead(entries: ZlensEntriesRecord, view: string): ViewEntriesRead | undefined {
  return Object.entries(entries.views).find(([key]) => key.toUpperCase() === view.toUpperCase())?.[1];
}

const readAfter = (read: ViewEntriesRead, iso: string) => Date.parse(read.readAt) > Date.parse(iso);
const holdsEntry = (read: ViewEntriesRead, name: string) => read.entries.some((entry) => entry.name.toUpperCase() === name.toUpperCase());

/**
 * Whether ZLens has seen a send applied, as the last import read the view: a removal when an import after it no
 * longer found the entry; an add or replace when the view holds the entry as it was sent. Until then the page keeps
 * what was prepared.
 */
export function sendSeenApplied(send: SendBackRecordSend, read: ViewEntriesRead | undefined): boolean {
  if (!read) return false;
  if (send.action === 'remove') return readAfter(read, send.preparedAt) && !holdsEntry(read, send.entry);
  const inView = read.entries.find((entry) => entry.name.toUpperCase() === send.entry.toUpperCase());
  return Boolean(inView) && syncDifferences(send, inView!).length === 0;
}

/**
 * The ZLens entry an answer was put in a view as, while it may still be there: there was an add or replace, and no
 * import that read the view after the answer's last send found the entry gone. A removal prepared and not seen
 * applied keeps it (run 26: the removal's row left the page at once, with its script).
 */
export function entryMayBeInView(record: SendBackRecord, entries: ZlensEntriesRecord, view: string, path: string): SendBackRecordSend | undefined {
  const put = lastPutEntry(record, view, path);
  if (!put) return undefined;
  const last = lastSend(record, view, path)!;
  const read = viewEntriesRead(entries, view);
  if (read && readAfter(read, last.preparedAt) && !holdsEntry(read, put.entry)) return undefined;
  return put;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Preparing a send.
 * ---------------------------------------------------------------------------------------------------------------- */

/** A reason as the end of a sentence: one full stop. */
const sentence = (reason: string) => `${reason.replace(/[\s.:;,]+$/, '')}.`;
const sample = (result: VerifiedQueryResult): SendBackResultSample => ({ columns: result.columns, rows: result.rows.slice(0, SAMPLE_ROWS), rowCount: result.rows.length });
const firstLine = (error: unknown) => {
  const line = (error instanceof Error ? error.message : String(error)).split('\n').map((part) => part.trim()).find(Boolean) ?? 'it failed';
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
};

/**
 * The before-send test: the answer in the view's names, inside the wrapper Cortex Analyst runs verified SQL in, and
 * the certified SQL, each run once (read-only, capped as the check-up is). Passes only when both return the same
 * values; when they differ, both are shown.
 */
export async function beforeSendTest(input: {
  mappedSql: string;
  certifiedSql: string;
  model: SemanticViewYamlModel;
  run: (sql: string) => Promise<VerifiedQueryResult>;
}): Promise<{ test: SendBackTest } | { refused: string }> {
  const wrapped = wrapVerifiedQuerySql(input.mappedSql, input.model.wrapper);
  if ('leftOut' in wrapped) return { refused: `the wrapper Cortex Analyst runs it in cannot hold it: ${wrapped.leftOut}` };
  const [view, certified] = await Promise.all([
    input.run(wrapped.sql).then((result) => ({ result }), (error: unknown) => ({ error: firstLine(error) })),
    input.run(input.certifiedSql).then((result) => ({ result }), (error: unknown) => ({ error: firstLine(error) })),
  ]);
  if ('error' in view) return { refused: `in the view's names it did not run: ${view.error}` };
  if ('error' in certified) return { refused: `the certified answer did not run: ${certified.error}` };
  if (view.result.truncated || certified.result.truncated) {
    return { refused: `ZLens compares answers of up to ${VERIFIED_QUERY_LIMITS.maxRows.toLocaleString('en-US')} rows, and this one returns more` };
  }
  const compared = compareWithCertified(view.result, certified.result, { theirs: 'In the view\'s names it', certified: 'the certified answer' });
  const names = (result: VerifiedQueryResult) => result.columns.map((column) => column.toUpperCase()).join(', ');
  const columnNames = names(view.result) !== names(certified.result)
    ? `Its columns are named ${view.result.columns.join(', ')}; the certified answer's are ${certified.result.columns.join(', ')}. The values are what is compared.`
    : undefined;
  return {
    test: {
      same: compared.same,
      detail: compared.detail,
      sql: wrapped.sql,
      view: sample(view.result),
      certified: sample(certified.result),
      ...(columnNames ? { columnNames } : {}),
    },
  };
}

export interface PrepareSendBackInput {
  projectRoot: string;
  view: SendBackView;
  deployment: SendBackDeployment;
  /**
   * Send a certified answer, or remove its entry: one that is no longer certified, or (stillCertified) one that stays
   * certified and is taken out of this view only.
   */
  change: { kind: 'send'; answer: SendBackAnswer } | { kind: 'remove'; answer: { path: string; name: string }; heldReason?: string; stillCertified?: boolean };
  /** The connection's database and schema: what a table named without them is read from. */
  defaults: { database?: string; schema?: string };
  preparedBy?: string;
  /** Reads the view's YAML (the only read of the view). */
  readYaml: () => Promise<string>;
  /** One read-only, capped run. */
  run: (sql: string) => Promise<VerifiedQueryResult>;
  now?: Date;
}

/** Prepares one send (or removal) for one view, records it, and returns what the page shows. Never changes the view. */
export async function prepareSendBack(input: PrepareSendBackInput): Promise<SendBackPrepared> {
  const key = sendBackViewKey(input.view);
  const now = input.now ?? new Date();
  const refused = (reason: string, test?: SendBackTest): SendBackPrepared => ({ status: 'refused', view: key, reason, ...(test ? { test } : {}) });
  const record = readSendBackRecord(input.projectRoot);

  let entryName: string;
  if (input.change.kind === 'send') {
    entryName = verifiedQueryEntryName(input.change.answer.name);
    const path = input.change.answer.path;
    // Another saved query whose last send to this view put an entry of this name there, and did not remove it.
    const lastByPath = new Map<string, SendBackRecordSend>();
    for (const sent of record.sends) if (sent.view === key && sent.entry.toUpperCase() === entryName.toUpperCase()) lastByPath.set(sent.answer.path, sent);
    const other = [...lastByPath.values()].find((sent) => sent.answer.path !== path && sent.action !== 'remove');
    if (other) return refused(`${entryName} in ${key} already holds another certified answer (${other.answer.path}). Rename one of the two saved queries.`);
  } else {
    // The entry it was last put there as, also when a removal was prepared before (it can be prepared again).
    const last = lastPutEntry(record, key, input.change.answer.path);
    if (!last) return refused(`ZLens has not sent this answer to ${key}, so there is nothing of it to remove`);
    entryName = last.entry;
  }

  let yamlText: string;
  try {
    yamlText = await input.readYaml();
  } catch (error) {
    return refused(`ZLens could not read the view's YAML: ${firstLine(error)}`);
  }
  if (typeof yamlText !== 'string' || !yamlText.trim()) return refused('ZLens could not read the view\'s YAML: Snowflake returned none');
  const yamlSha256 = sha256Hex(yamlText);

  let model: SemanticViewYamlModel;
  try {
    model = semanticViewYamlModel(yamlText);
  } catch (error) {
    return refused(`ZLens cannot read the view's YAML: ${firstLine(error)}`);
  }

  let change: SendBackChange;
  let entry: SendBackEntry | undefined;
  let test: SendBackTest | undefined;
  let lined: ReturnType<typeof verifiedQuerySqlWithLine> | undefined;
  if (input.change.kind === 'send') {
    const answer = input.change.answer;
    const mapped = mapCertifiedSqlToView(answer.sql, model, { view: key, ...(input.defaults.database ? { defaultDatabase: input.defaults.database } : {}), ...(input.defaults.schema ? { defaultSchema: input.defaults.schema } : {}) });
    if ('refused' in mapped) return refused(`ZLens cannot write this answer in the view's names: ${sentence(mapped.refused)}`);
    const tested = await beforeSendTest({ mappedSql: mapped.sql, certifiedSql: answer.sql, model, run: input.run });
    if ('refused' in tested) return refused(`The test before sending did not pass: ${sentence(tested.refused)}`);
    test = tested.test;
    if (!test.same) return refused('The test before sending did not pass: in the view\'s names it does not return what the certified answer returns.', test);
    // The test ran the answer as mapped; the entry also carries the Certified line, a constant column (D18 a).
    lined = verifiedQuerySqlWithLine(answer, mapped.sql, model);
    entry = buildVerifiedQueryEntry(answer, lined.sql);
    change = { kind: 'put', entry };
  } else {
    change = { kind: 'remove', name: entryName };
  }

  const edited = editVerifiedQueriesYaml(yamlText, change);
  if ('refused' in edited) return refused(edited.refused, test);
  const preparedAt = now.toISOString();
  const base = {
    status: 'ready' as const,
    view: key,
    deployment: input.deployment,
    action: edited.action,
    entryName,
    ...(entry ? { entry } : {}),
    ...(test ? { test } : {}),
    yamlSha256,
    preparedAt,
    ...(lined?.leftOut ? { lineNote: `ZLens sends it without the Certified line as a column, because ${sentence(lined.leftOut)}` } : {}),
  };
  const answerRecord = input.change.kind === 'send'
    ? { path: input.change.answer.path, name: input.change.answer.name, question: input.change.answer.question, version: input.change.answer.version, certifiedAt: input.change.answer.certifiedAt }
    : { path: input.change.answer.path, name: input.change.answer.name };

  let prepared: SendBackPrepared;
  let sentYamlSha256: string | undefined;
  if (input.deployment === 'snowflake') {
    const safe = checkSentYaml(yamlText, edited.yaml, change);
    if ('refused' in safe) return refused(`ZLens stopped before writing the script: ${sentence(safe.refused)}`, test);
    sentYamlSha256 = sha256Hex(edited.yaml);
    prepared = {
      ...base,
      script: sendBackScript({
        view: input.view,
        readYamlSha256: yamlSha256,
        yaml: edited.yaml,
        action: edited.action,
        entryName,
        answer: {
          name: answerRecord.name,
          ...(input.change.kind === 'send' ? { version: input.change.answer.version } : {}),
          ...(input.change.kind === 'remove' && input.change.heldReason ? { heldReason: input.change.heldReason } : {}),
          ...(input.change.kind === 'remove' && input.change.stillCertified ? { stillCertified: true } : {}),
        },
        preparedAt,
        ...(input.preparedBy ? { preparedBy: input.preparedBy } : {}),
      }),
      scriptFileName: `zlens_${edited.action}_${entryName.toLowerCase()}.sql`,
    };
  } else {
    prepared = entry
      ? { ...base, git: sendBackGitSnippet(entry) }
      : { ...base, removeNote: `In the view's YAML in your repository, remove the entry named ${entryName} under verified_queries (in DDL, remove ${entryName} AS (...) from AI_VERIFIED_QUERIES).` };
  }

  const shown: SendBackShown = {
    ...(prepared.script ? { script: prepared.script } : {}),
    ...(prepared.scriptFileName ? { scriptFileName: prepared.scriptFileName } : {}),
    ...(prepared.git ? { git: prepared.git } : {}),
    ...(prepared.removeNote ? { removeNote: prepared.removeNote } : {}),
    ...(prepared.lineNote ? { lineNote: prepared.lineNote } : {}),
    ...(test ? { test: { same: test.same, detail: test.detail, ...(test.columnNames ? { columnNames: test.columnNames } : {}) } } : {}),
  };
  recordSend(input.projectRoot, {
    view: key,
    entry: entryName,
    action: edited.action,
    mode: input.deployment === 'snowflake' ? 'script' : 'git',
    answer: answerRecord,
    preparedAt,
    ...(input.preparedBy ? { preparedBy: input.preparedBy } : {}),
    yamlSha256,
    ...(sentYamlSha256 ? { sentYamlSha256 } : {}),
    ...(entry ? { sql: entry.sql, verifiedBy: entry.verified_by, verifiedAt: entry.verified_at } : {}),
    ...(lined ? { certifiedLine: lined.line, ...(lined.leftOut ? { lineLeftOut: lined.leftOut } : {}) } : {}),
    shown,
  });
  return prepared;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Which answer, and the page's overview.
 * ---------------------------------------------------------------------------------------------------------------- */

/** A project-relative saved query path a request named, or undefined when it leaves the project or is not one. */
export function sendBackBlockPath(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.trim()) return undefined;
  const normalized = normalize(path).replaceAll('\\', '/').replace(/^\/+/, '');
  if (isAbsolute(path) || normalized.startsWith('../') || normalized === '..' || !normalized.endsWith('.dql')) return undefined;
  return normalized;
}

/** A saved query's file and its companion YAML, as they are on disk. */
export function readAnswerFiles(projectRoot: string, path: string): { source: string; companion: string | null } | undefined {
  const absolute = join(projectRoot, path);
  if (!existsSync(absolute)) return undefined;
  const companionPath = blockCompanionRelativePath(projectRoot, path);
  const companion = companionPath && existsSync(join(projectRoot, companionPath)) ? readFileSync(join(projectRoot, companionPath), 'utf-8') : null;
  return { source: readFileSync(absolute, 'utf-8'), companion };
}

/**
 * The certified question, the one reader of it for the app's agent list (and so the keep-right check and Use in your
 * agents) and for Send to a semantic view: the saved query's first example question; else the question Ask answered
 * when it was saved from Ask (`source_question`, which the manifest keeps as `draftMetadata.sourceQuestion`); else its
 * description when that asks one. Ask's save writes `source_question` and no example, so without it every answer
 * certified from Ask had no question and was not offered.
 */
export function certifiedQuestionOf(block: {
  examples?: Array<{ question?: string }>;
  description?: string;
  draftMetadata?: { sourceQuestion?: string };
}): string | undefined {
  const example = (block.examples ?? []).map((item) => item.question?.trim()).find((question): question is string => Boolean(question));
  if (example) return example;
  const asked = block.draftMetadata?.sourceQuestion?.replace(/\s+/g, ' ').trim();
  if (asked) return asked;
  const description = block.description?.trim();
  return description && description.endsWith('?') ? description : undefined;
}

/**
 * The answer to send, when it may be sent (decision D9): certified as it stands now (its file is the one the
 * certification receipt names), with a question, compiling to one SQL with no parameters, and with a certified
 * version in History. The approver is who certified it.
 */
export function certifiedAnswerToSend(input: {
  path: string;
  name: string;
  status?: string;
  question?: string;
  source: string;
  companion: string | null;
  compiled: { sql: string } | { reason: string };
  certifiedVersion?: number;
}): { answer: SendBackAnswer } | { refused: string } {
  if (input.status !== 'certified') return { refused: 'It is not certified. Only certified answers are sent to a semantic view.' };
  const receipt = readCompanionCertification(input.companion);
  if (!receipt) return { refused: 'It has no certification record (who certified it, and when), so ZLens cannot say who verified it.' };
  if (certifiedSourceState(input.source, input.companion) === 'changed') return { refused: 'It was edited after it was certified. Certify it again before sending it.' };
  if (!input.question) return { refused: 'It has no question to send. Give it an example question, word for word as people ask it, and certify it again.' };
  if ('reason' in input.compiled) return { refused: `It cannot be run as it stands: ${input.compiled.reason}.` };
  if (!input.certifiedVersion) return { refused: 'ZLens cannot tell which certified version it is: History has no certified version of it.' };
  return {
    answer: {
      path: input.path,
      name: input.name,
      question: input.question,
      sql: input.compiled.sql,
      version: input.certifiedVersion,
      certifiedAt: receipt.certifiedAt,
      approver: receipt.certifiedByName ?? receipt.certifiedBy,
    },
  };
}

/** A prepared send or removal, as the page shows it again: what Prepare returned, without the test's rows. */
export type SendBackPreparedAgain = Omit<Extract<SendBackPrepared, { status: 'ready' }>, 'entry' | 'test' | 'yamlSha256'> & {
  test?: { same: boolean; detail: string; columnNames?: string };
};

export interface SendBackOverview {
  answer: { path: string; name?: string; certified: boolean; entryName?: string; question?: string };
  views: Array<{
    view: string;
    deployment: SendBackDeployment | null;
    /** The last send of this answer to this view (without what the page showed: that is `prepared`). */
    last: Omit<SendBackRecordSend, 'shown'> | null;
    /**
     * The entry can be removed: it was put in the view and may still be there (no import that read the view after
     * the last send found it gone). Also while its removal is prepared and not seen applied.
     */
    canRemove: boolean;
    /**
     * The last send or removal prepared for this answer and view, as the page showed it, until ZLens sees it applied.
     * A send is shown again only while the answer is certified with the line it was prepared for.
     */
    prepared?: SendBackPreparedAgain;
    /**
     * When an import saw the last send applied (an add or replace in the view as sent, a removal gone from it): the
     * time that import read the view. Absent until then. Run 27, gap 3: the line kept "Script prepared to remove ..."
     * after the import had found the entry gone.
     */
    seenAppliedAt?: string;
  }>;
}

/** What the page shows again of a send: undefined when nothing was kept, or it no longer applies. */
function preparedAgain(send: SendBackRecordSend, read: ViewEntriesRead | undefined, answer: { certified: boolean; certifiedLine?: string }): SendBackPreparedAgain | undefined {
  const shown = send.shown;
  if (!shown || sendSeenApplied(send, read)) return undefined;
  // A send for a version, approver or day the answer no longer has, or for an answer no longer certified, must not
  // be applied: the page says to prepare it again instead (sync status).
  if (send.action !== 'remove' && !(answer.certified && send.certifiedLine && send.certifiedLine === answer.certifiedLine)) return undefined;
  return {
    status: 'ready',
    view: send.view,
    deployment: send.mode === 'git' ? 'git' : 'snowflake',
    action: send.action,
    entryName: send.entry,
    preparedAt: send.preparedAt,
    ...shown,
  };
}

/** What the page shows before anything is read from Snowflake: the views the app imported and this answer's sends. */
export function sendBackOverview(projectRoot: string, input: {
  path: string;
  name?: string;
  certified: boolean;
  question?: string;
  views: SendBackView[];
  /** The Certified line the answer is sent with now: a send prepared for another line is not shown again. */
  certifiedLine?: string;
}): SendBackOverview {
  const record = readSendBackRecord(projectRoot);
  const entries = readZlensEntriesRecord(projectRoot);
  return {
    answer: {
      path: input.path,
      ...(input.name ? { name: input.name, entryName: verifiedQueryEntryName(input.name) } : {}),
      certified: input.certified,
      ...(input.question ? { question: input.question } : {}),
    },
    views: input.views.map((view) => {
      const key = sendBackViewKey(view);
      const found = lastSend(record, key, input.path);
      const deployment = record.views[key]?.deployment ?? null;
      const read = viewEntriesRead(entries, key);
      const prepared = found ? preparedAgain(found, read, { certified: input.certified, ...(input.certifiedLine ? { certifiedLine: input.certifiedLine } : {}) }) : undefined;
      const seenAppliedAt = found && read && sendSeenApplied(found, read) ? read.readAt : undefined;
      let last: Omit<SendBackRecordSend, 'shown'> | null = null;
      if (found) {
        const { shown: _shown, ...rest } = found;
        last = rest;
      }
      return {
        view: key,
        deployment,
        last,
        canRemove: Boolean(entryMayBeInView(record, entries, key, input.path)),
        ...(prepared ? { prepared } : {}),
        ...(seenAppliedAt ? { seenAppliedAt } : {}),
      };
    }),
  };
}
