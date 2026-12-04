import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Verdict } from '../report-match/compare.js';
import type { CheckTool, ExportForm } from './form.js';

/**
 * A check: one migrated report's tiles, the exports compared with them, and
 * the page built from them. It lives in the person's private folder beside
 * their comparisons (`.dql/local/private/`), because the forms name who was
 * signed in and the comparisons it points to hold the old report's values.
 * What the project keeps for everyone is the comparison record of each tile
 * and, once certified, its receipt.
 */

export interface CheckRunTile {
  name: string;
  /** The saved query's file in the project. */
  path: string;
}

export interface CheckRunExport {
  fileName: string;
  sha256?: string;
  /** When it was compared (or refused). */
  at: string;
  tileName?: string;
  tilePath?: string;
  matchedBy?: 'sheet' | 'file name';
  form?: ExportForm;
  /** The comparison's id: its values are in the person's comparison detail. */
  comparisonId?: string;
  verdict?: Verdict;
  /** The tile's source at that moment (its status line set aside), so a later edit is seen. */
  tileSourceSha256?: string;
  /** Why it was not compared: no tile by that name, a form problem, or the comparison stopped. */
  stopped?: string;
  /** The columns the person paired (export column → tile column) or named as the key, for this file. */
  columns?: ExportColumns;
  /** A pairing or key the comparison suggests, for the person to accept by comparing again with it. */
  suggested?: ExportColumns;
}

export interface ExportColumns {
  map?: Record<string, string>;
  keys?: string[];
}

export interface CheckRun {
  id: string;
  report: string;
  tool: CheckTool;
  createdAt: string;
  /** The import that made the tiles' drafts. */
  importId?: string;
  tiles: CheckRunTile[];
  /** Oldest first: the newest for a tile is the one the checklist reads. */
  exports: CheckRunExport[];
  page?: { appId: string; dashboardId: string; builtAt: string };
}

const RUN_ID = /^chk_[a-f0-9]{16}$/;

export function newCheckRunId(): string {
  return `chk_${randomBytes(8).toString('hex')}`;
}

function runFile(projectRoot: string, person: string, id: string): string {
  if (!RUN_ID.test(id)) throw new Error(`Invalid check id: ${id}`);
  if (!/^[A-Za-z0-9_-]+$/.test(person)) throw new Error('Invalid person folder.');
  return join(projectRoot, '.dql', 'local', 'private', 'check-release', person, `${id}.json`);
}

export function isCheckRunId(id: string): boolean {
  return RUN_ID.test(id);
}

export function writeCheckRun(projectRoot: string, person: string, run: CheckRun): void {
  const file = runFile(projectRoot, person, run.id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`, 'utf-8');
}

export function readCheckRun(projectRoot: string, person: string, id: string): CheckRun | null {
  const file = runFile(projectRoot, person, id);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf-8')) as CheckRun;
}

/** The person's checks, newest first. A file that can't be read is skipped. */
export function listCheckRuns(projectRoot: string, person: string): CheckRun[] {
  if (!/^[A-Za-z0-9_-]+$/.test(person)) return [];
  const dir = join(projectRoot, '.dql', 'local', 'private', 'check-release', person);
  if (!existsSync(dir)) return [];
  const runs: CheckRun[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json') || !RUN_ID.test(entry.slice(0, -5))) continue;
    try {
      runs.push(JSON.parse(readFileSync(join(dir, entry), 'utf-8')) as CheckRun);
    } catch {
      // Another check's unreadable file says nothing about this list.
    }
  }
  return runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** The newest export compared (or refused) for a tile in this check. */
export function latestExportFor(run: CheckRun, tilePath: string): CheckRunExport | undefined {
  for (let index = run.exports.length - 1; index >= 0; index -= 1) {
    if (run.exports[index]!.tilePath === tilePath) return run.exports[index];
  }
  return undefined;
}

/** A tile's source as compared: the status line set aside, so certifying is not an edit. */
export function tileSourceFingerprint(source: string): string {
  const withoutStatus = source.replace(/^\s*status\s*=\s*"[^"]*"\s*$/m, '').trim();
  return createHash('sha256').update(withoutStatus).digest('hex');
}
