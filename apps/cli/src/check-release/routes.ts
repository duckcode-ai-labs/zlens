import { blockSourceStatus } from '../certification-receipt.js';
import { readComparisonDetail, writeComparisonDetail, type MatchRecord } from '../report-match/record.js';
import { readExport } from '../report-match/read-export.js';
import type { CompareOutcome, CompareRequest } from '../report-match/run.js';
import { certificateLine } from './certificate.js';
import { checklistCounts, checklistRow, screenWords, type ChecklistRow } from './checklist.js';
import { readExportForm, TOOL_WORDS, type CheckTool } from './form.js';
import { matchExportsToTiles } from './names.js';
import { buildCheckedPage, type PageTile } from './page.js';
import { MAX_READINESS_FILES, readinessReport } from './readiness.js';
import {
  isCheckRunId,
  latestExportFor,
  listCheckRuns,
  newCheckRunId,
  readCheckRun,
  tileSourceFingerprint,
  writeCheckRun,
  type CheckRun,
  type CheckRunExport,
  type CheckRunTile,
  type ExportColumns,
} from './store.js';

/**
 * The check release's routes (`/api/check-release/…`), served only in the app
 * for Snowflake (switch.ts): without the switch the server never calls this,
 * and the paths answer as any unknown path does. Each route is the person's
 * own: a check lives in their private folder, and comparing, recording and
 * certifying go through the same code as the single-export screens.
 */

export const MAX_TILES = 200;
export const MAX_EXPORTS_PER_COMPARE = 20;

export interface CheckReleaseDeps {
  projectRoot: string;
  /** The person's private folder name, or null when nobody is signed in. */
  person: () => string | null;
  /** A saved query's file by its project path: its name and domain, or undefined when there is none. */
  savedQueryAt: (path: string) => { name: string; filePath: string; domain?: string } | undefined;
  /** The saved query's source on disk, or undefined when the file is gone. */
  readSource: (path: string) => string | undefined;
  /**
   * The import's pasted tiles that were not saved because a saved query of that name already exists: its path, and
   * whether its SQL is the pasted SQL. A second check of the same report reuses those; others are left out, saying why.
   */
  existingTiles?: (importId: string) => Array<{ name: string; path: string; sameSql: boolean }>;
  /** One export compared with one saved query, as the compare route does it. */
  compare: (request: CompareRequest, queryPath: string) => Promise<CompareOutcome>;
  /** Writes the project's match records for a comparison, or says why it can't stand for everyone. */
  record: (outcome: CompareOutcome) => { recorded: string[] } | { refused: string };
  /** The comparison in effect for a saved query, checked against the query as it is now: the receipt lines and the record. */
  matchInEffect: (source: string, path: string) => Promise<{ checks: string[]; warnings: string[]; record?: MatchRecord }>;
  /** Certifies one saved query with extra receipt lines: the same rules, receipt and files as Certify. */
  certify: (path: string, extraChecks: string[]) => Promise<{ ok: true; path: string } | { ok: false; error: string; blockers?: string[] }>;
  /** Builds the project's lineage again, once, after certifying. */
  refresh: () => void;
  /** Called after a page is built, so the App list sees it. */
  pageBuilt?: () => Promise<void> | void;
  now?: () => Date;
}

export interface CheckReleaseRequest {
  method: string;
  path: string;
  body: () => Promise<unknown>;
}

export interface CheckReleaseResponse {
  status: number;
  body: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): CheckReleaseResponse => ({ status, body: { error, ...extra } });

const MAX_COLUMN_CHOICES = 50;
const shortText = (value: unknown): string => (typeof value === 'string' ? value.trim().slice(0, 200) : '');

/** The columns a file's form pairs (`map`: export column → tile column) or names as the key (`keys`), as sent. */
function readColumns(raw: Record<string, unknown>): ExportColumns | undefined {
  const map = isRecord(raw.map)
    ? Object.fromEntries(Object.entries(raw.map).slice(0, MAX_COLUMN_CHOICES).map(([header, column]) => [header.trim().slice(0, 200), shortText(column)]).filter(([header, column]) => header && column))
    : {};
  const keys = Array.isArray(raw.keys) ? [...new Set(raw.keys.slice(0, MAX_COLUMN_CHOICES).map(shortText).filter(Boolean))] : [];
  if (!Object.keys(map).length && !keys.length) return undefined;
  return { ...(Object.keys(map).length ? { map } : {}), ...(keys.length ? { keys } : {}) };
}

/**
 * When a key repeats in the file (rows behind a visual, Power BI's underlying data), the column that tells the rows
 * apart: one whose values are all present and all different, named like an id. Offered, never used unasked.
 */
function suggestedKeys(bytes: Buffer, fileName: string, already: string[] = []): string[] | undefined {
  try {
    const table = readExport(bytes, fileName);
    const distinct = table.headers.filter((header, index) => {
      if (already.includes(header)) return false;
      const values = table.rows.map((row) => (row[index] ?? '').trim());
      return values.length > 1 && values.every(Boolean) && new Set(values).size === values.length;
    });
    const idLike = distinct.find((header) => /(^|[\s_.-])(id|key|number|no|code)$/i.test(header.trim()) || /^id$/i.test(header.trim()));
    return idLike ? [idLike] : undefined;
  } catch {
    return undefined;
  }
}

/** What the list of checks shows: no forms, no values. */
function runSummary(run: CheckRun) {
  return {
    id: run.id,
    report: run.report,
    tool: run.tool,
    createdAt: run.createdAt,
    tiles: run.tiles.length,
    exports: run.exports.length,
    ...(run.page ? { page: run.page } : {}),
  };
}

function tileStatus(source: string | undefined): ChecklistRow['status'] {
  if (source === undefined) return 'missing';
  return blockSourceStatus(source) === 'certified' ? 'certified' : 'draft';
}

/** The check's tiles as they are now: a tile renamed in its file keeps its place under its new name. */
function currentTiles(run: CheckRun, deps: CheckReleaseDeps): CheckRunTile[] {
  return run.tiles.map((tile) => ({ name: deps.savedQueryAt(tile.path)?.name ?? tile.name, path: tile.path }));
}

export function checkReleaseChecklist(run: CheckRun, person: string, deps: CheckReleaseDeps) {
  const rows = currentTiles(run, deps).map((tile) => {
    const source = deps.readSource(tile.path);
    const latest = latestExportFor(run, tile.path);
    const detail = latest?.comparisonId ? readComparisonDetail(deps.projectRoot, person, latest.comparisonId) : undefined;
    return checklistRow({
      name: tile.name,
      path: tile.path,
      status: tileStatus(source),
      ...(source !== undefined ? { sourceNow: tileSourceFingerprint(source) } : {}),
      ...(latest ? { latest } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  });
  // Files the last compare could not pair with a tile, or refused, so the person can fix the name or the form.
  const unmatched = run.exports.filter((entry) => !entry.tilePath).slice(-MAX_EXPORTS_PER_COMPARE).map((entry) => ({ fileName: entry.fileName, at: entry.at, why: entry.stopped ?? 'It was not compared.' }));
  return { ...runSummary(run), rows, counts: checklistCounts(rows), unmatched };
}

async function createRun(body: unknown, person: string, deps: CheckReleaseDeps): Promise<CheckReleaseResponse> {
  if (!isRecord(body)) return refuse(400, 'Send the report, its tool and its tiles.');
  const report = text(body.report);
  if (!report) return refuse(400, 'Name the report you are checking.');
  if (report.length > 200) return refuse(400, 'The report name is longer than 200 characters.');
  const tool = body.tool === 'tableau' || body.tool === 'powerbi' ? (body.tool as CheckTool) : undefined;
  if (!tool) return refuse(400, 'Say which tool the old report is in: tableau or powerbi.');
  const importId = text(body.importId);
  const existing = importId && deps.existingTiles ? deps.existingTiles(importId) : [];
  const reused = existing.filter((tile) => tile.sameSql);
  const leftOut = existing.filter((tile) => !tile.sameSql).map((tile) => ({
    name: tile.name,
    why: `A saved query named ${tile.name} already exists with other SQL, so this tile was left out. Change its SQL in Saved queries and compare again in the check that has it, or give the tile another name.`,
  }));
  const asked = [...(Array.isArray(body.tiles) ? body.tiles : []), ...reused.map((tile) => ({ path: tile.path }))];
  if (!asked.length) {
    return refuse(400, leftOut[0]?.why ?? 'Bring in at least one tile: paste its SQL with a -- name: line, and save the drafts.', leftOut.length ? { leftOut } : {});
  }
  if (asked.length > MAX_TILES) return refuse(400, `A check holds up to ${MAX_TILES} tiles. Split the report into two checks.`);
  const tiles: CheckRunTile[] = [];
  const seen = new Set<string>();
  for (const item of asked) {
    const path = isRecord(item) ? text(item.path) : '';
    const saved = path ? deps.savedQueryAt(path) : undefined;
    if (!saved) return refuse(400, `There is no saved query at ${path || '(no path)'}.`);
    if (seen.has(saved.filePath)) continue;
    seen.add(saved.filePath);
    tiles.push({ name: saved.name, path: saved.filePath });
  }
  const run: CheckRun = {
    id: newCheckRunId(),
    report,
    tool,
    createdAt: (deps.now?.() ?? new Date()).toISOString(),
    ...(importId ? { importId } : {}),
    tiles,
    exports: [],
  };
  writeCheckRun(deps.projectRoot, person, run);
  return {
    status: 201,
    body: {
      run: checkReleaseChecklist(run, person, deps),
      ...(reused.length ? { reused: reused.map((tile) => tile.name) } : {}),
      ...(leftOut.length ? { leftOut } : {}),
    },
  };
}

/** Each export with its form, paired with a tile by name, compared and recorded. One file's problem never stops the others. */
async function compareExports(run: CheckRun, body: unknown, person: string, deps: CheckReleaseDeps): Promise<CheckReleaseResponse> {
  const files = isRecord(body) && Array.isArray(body.files) ? body.files : [];
  if (!files.length) return refuse(400, 'Add at least one export, with its form.');
  if (files.length > MAX_EXPORTS_PER_COMPARE) return refuse(400, `Compare up to ${MAX_EXPORTS_PER_COMPARE} exports at a time.`);
  const now = deps.now?.() ?? new Date();
  const prepared = files.map((file) => {
    const raw = isRecord(file) ? file : {};
    const fileName = text(raw.name).split(/[\\/]/).pop() ?? '';
    const base64 = typeof raw.base64 === 'string' ? raw.base64 : '';
    const { form, problems } = readExportForm(raw.form, now);
    return { fileName, base64, form, problems, columns: readColumns(raw) };
  });
  const tiles = currentTiles(run, deps);
  const pairs = matchExportsToTiles(prepared.map((file) => ({ fileName: file.fileName, ...(file.form ? { sheet: file.form.sheet } : {}) })), tiles);
  const results: CheckRunExport[] = [];
  for (const [index, file] of prepared.entries()) {
    const pair = pairs[index]!.match;
    const entry: CheckRunExport = { fileName: file.fileName || `file ${index + 1}`, at: now.toISOString(), ...(file.form ? { form: file.form } : {}), ...(file.columns ? { columns: file.columns } : {}) };
    const stop = (why: string) => results.push({ ...entry, stopped: why });
    if (!file.fileName || !file.base64) {
      stop('The file is empty or has no name.');
      continue;
    }
    if (!file.form || file.problems.length) {
      stop(`Its form is not complete: ${file.problems.join(' ')}`);
      continue;
    }
    if (file.form.tool !== run.tool) {
      stop(`This check is of a ${TOOL_WORDS[run.tool].tool} report, and the form says ${TOOL_WORDS[file.form.tool].tool}.`);
      continue;
    }
    if ('problem' in pair) {
      stop(pair.problem);
      continue;
    }
    const tile = pair.tile;
    const paired = { ...entry, tileName: tile.name, tilePath: tile.path, matchedBy: pair.by };
    const source = deps.readSource(tile.path);
    if (source === undefined) {
      results.push({ ...paired, stopped: 'Its saved query is no longer in the project.' });
      continue;
    }
    const bytes = Buffer.from(file.base64, 'base64');
    try {
      const compared = await deps.compare({
        file: { name: file.fileName, bytes },
        query: tile.name,
        report: `${run.report} · ${file.form.sheet}`,
        ...(file.columns?.map ? { map: file.columns.map } : {}),
        ...(file.columns?.keys ? { keys: file.columns.keys } : {}),
        // The tile's SQL applies what was on screen, as the form says: the export's own filter line is answered.
        ...(file.form.tileAppliesFilters ? { waive: [`Applied filters: the tile's SQL applies the filters on screen, as its form says (${file.form.filters.slice(0, 200)})`] } : {}),
      }, tile.path);
      const outcome: CompareOutcome = { ...compared, tool: file.form.tool, worksheet: file.form.sheet, exportForm: file.form };
      writeComparisonDetail(deps.projectRoot, person, outcome);
      const recorded = deps.record(outcome);
      results.push({
        ...paired,
        at: outcome.comparedAt,
        sha256: outcome.file.sha256,
        comparisonId: outcome.id,
        verdict: outcome.comparison.verdict,
        tileSourceSha256: tileSourceFingerprint(source),
        ...(outcome.suggestedMap && outcome.comparison.verdict === 'not-proven' ? { suggested: { map: outcome.suggestedMap } } : {}),
        ...('refused' in recorded ? { stopped: recorded.refused } : {}),
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const keys = /repeats in the file/.test(why) ? suggestedKeys(bytes, file.fileName, file.columns?.keys) : undefined;
      results.push({ ...paired, stopped: why, ...(keys ? { suggested: { keys } } : {}) });
    }
  }
  const latest = readCheckRun(deps.projectRoot, person, run.id) ?? run;
  const updated: CheckRun = { ...latest, exports: [...latest.exports, ...results] };
  writeCheckRun(deps.projectRoot, person, updated);
  return {
    status: 200,
    body: {
      results: results.map((result) => ({
        fileName: result.fileName,
        ...(result.tileName ? { tileName: result.tileName, matchedBy: result.matchedBy } : {}),
        ...(result.verdict ? { verdict: result.verdict } : {}),
        ...(result.stopped ? { stopped: screenWords(result.stopped) } : {}),
        ...(result.suggested ? { suggested: result.suggested } : {}),
      })),
      run: checkReleaseChecklist(updated, person, deps),
    },
  };
}

export type CertifyOutcome =
  | { name: string; path: string; outcome: 'certified' }
  | { name: string; path: string; outcome: 'already certified' }
  | { name: string; path: string; outcome: 'skipped'; why: string }
  | { name: string; path: string; outcome: 'refused'; why: string; blockers?: string[] };

/**
 * Certify all that match: each tile whose newest export in this check matches,
 * whose SQL has not changed since, and whose comparison in effect is that same
 * comparison, re-checked by the receipt's own rule (`matchInEffect`). A tile
 * that differs, was not checked, or changed is left as it is and says why.
 */
async function certifyMatches(run: CheckRun, body: unknown, person: string, deps: CheckReleaseDeps): Promise<CheckReleaseResponse> {
  const only = isRecord(body) && Array.isArray(body.paths) ? new Set(body.paths.filter((path): path is string => typeof path === 'string')) : undefined;
  const results: CertifyOutcome[] = [];
  const tiles = currentTiles(run, deps).filter((tile) => !only || only.has(tile.path));
  const moved = new Map<string, string>();
  for (const tile of tiles) {
    const base = { name: tile.name, path: tile.path };
    const skip = (why: string) => results.push({ ...base, outcome: 'skipped', why });
    const source = deps.readSource(tile.path);
    if (source === undefined) {
      skip('Its saved query is no longer in the project.');
      continue;
    }
    if (blockSourceStatus(source) === 'certified') {
      results.push({ ...base, outcome: 'already certified' });
      continue;
    }
    const latest = latestExportFor(run, tile.path);
    if (!latest) {
      skip('No export was compared with it.');
      continue;
    }
    if (latest.stopped || latest.verdict !== 'matches' || !latest.form) {
      skip(latest.stopped ? `It was not compared: ${latest.stopped}` : latest.verdict === 'differs' ? 'It differs from the export.' : 'It is not proven against the export.');
      continue;
    }
    if (latest.tileSourceSha256 && latest.tileSourceSha256 !== tileSourceFingerprint(source)) {
      skip(`Its SQL changed after it was compared with ${latest.fileName}. Compare it again.`);
      continue;
    }
    const inEffect = await deps.matchInEffect(source, tile.path);
    const record = inEffect.record;
    if (!record || record.verdict !== 'matches' || !inEffect.checks.length) {
      skip(inEffect.warnings[0] ?? 'Its comparison in effect does not stand as a match. Compare it again.');
      continue;
    }
    if (record.file.sha256 !== latest.sha256 || record.comparedAt !== latest.at) {
      skip('A later comparison of this saved query is in effect. Compare it here again.');
      continue;
    }
    const detail = latest.comparisonId ? readComparisonDetail(deps.projectRoot, person, latest.comparisonId) : null;
    const line = certificateLine({
      report: record.report,
      comparedAt: record.comparedAt,
      precision: record.precision,
      rows: record.rows,
      values: record.values,
      filters: record.filters,
      exportForm: latest.form,
      ...(detail ? { numberColumns: detail.comparison.numbers.map((number) => number.column) } : {}),
    });
    try {
      const done = await deps.certify(tile.path, [line]);
      if (done.ok) {
        results.push({ ...base, path: done.path, outcome: 'certified' });
        if (done.path !== tile.path) moved.set(tile.path, done.path);
      } else {
        results.push({ ...base, outcome: 'refused', why: done.error, ...(done.blockers?.length ? { blockers: done.blockers } : {}) });
      }
    } catch (error) {
      results.push({ ...base, outcome: 'refused', why: error instanceof Error ? error.message : String(error) });
    }
  }
  const certified = results.filter((result) => result.outcome === 'certified').length;
  // A draft certified moves to its published place: the check follows it, and so do its exports.
  const latest = readCheckRun(deps.projectRoot, person, run.id) ?? run;
  const follow = (path: string | undefined) => (path && moved.has(path) ? moved.get(path)! : path);
  const updated: CheckRun = {
    ...latest,
    tiles: latest.tiles.map((tile) => ({ ...tile, path: follow(tile.path)! })),
    exports: latest.exports.map((entry) => (entry.tilePath && moved.has(entry.tilePath) ? { ...entry, tilePath: follow(entry.tilePath)! } : entry)),
  };
  if (moved.size) writeCheckRun(deps.projectRoot, person, updated);
  if (certified) deps.refresh();
  return {
    status: 200,
    body: {
      results,
      counts: {
        certified,
        alreadyCertified: results.filter((result) => result.outcome === 'already certified').length,
        skipped: results.filter((result) => result.outcome === 'skipped').length,
        refused: results.filter((result) => result.outcome === 'refused').length,
      },
      run: checkReleaseChecklist(updated, person, deps),
    },
  };
}

/** The result's key and number columns, from a comparison's mapping and number columns. */
function columnsOf(detail: CompareOutcome | null | undefined): { keys: string[]; numbers: string[] } {
  if (!detail) return { keys: [], numbers: [] };
  const numbers = detail.comparison.numbers.map((number) => number.name);
  const keys = Object.values(detail.mapping)
    .map((words) => /^the column (.+?)(?:, as the key)?$/.exec(words)?.[1])
    .filter((name): name is string => Boolean(name) && !numbers.includes(name!));
  return { keys, numbers };
}

async function buildPage(run: CheckRun, body: unknown, person: string, deps: CheckReleaseDeps): Promise<CheckReleaseResponse> {
  const domainAsked = isRecord(body) ? text(body.domain) : '';
  const checklist = checkReleaseChecklist(run, person, deps);
  const tiles: PageTile[] = [];
  let domain = domainAsked;
  for (const row of checklist.rows) {
    if (row.status === 'missing') continue;
    const latest = latestExportFor(run, row.path);
    const detail = latest?.comparisonId ? readComparisonDetail(deps.projectRoot, person, latest.comparisonId) : null;
    const { keys, numbers } = columnsOf(detail);
    domain ||= deps.savedQueryAt(row.path)?.domain ?? '';
    tiles.push({
      name: row.name,
      path: row.path,
      status: row.status === 'certified' ? 'certified' : 'draft',
      keys,
      numbers,
      ...(row.form?.sheet ? { sheet: row.form.sheet } : {}),
      ...(row.status !== 'certified' ? { state: row.state === 'matches' ? 'it matches the export and waits for a person to certify it' : row.why.replace(/\.$/, '') } : {}),
    });
  }
  const built = buildCheckedPage(deps.projectRoot, { report: run.report, tool: run.tool, domain: domain || 'imported', tiles });
  if (!built.ok) return refuse(400, built.error);
  const latest = readCheckRun(deps.projectRoot, person, run.id) ?? run;
  const updated: CheckRun = { ...latest, page: { appId: built.appId, dashboardId: built.dashboardId, builtAt: (deps.now?.() ?? new Date()).toISOString() } };
  writeCheckRun(deps.projectRoot, person, updated);
  await deps.pageBuilt?.();
  return { status: 201, body: { page: built, run: checkReleaseChecklist(updated, person, deps) } };
}

function readiness(body: unknown, deps: CheckReleaseDeps): CheckReleaseResponse {
  const files = isRecord(body) && Array.isArray(body.files) ? body.files : [];
  if (!files.length) return refuse(400, 'Add a Tableau workbook (.twb, .twbx) or a Power BI file (.pbix, .pbit).');
  if (files.length > MAX_READINESS_FILES) return refuse(400, `Read up to ${MAX_READINESS_FILES} files at a time.`);
  const uploads = files.map((file) => {
    const raw = isRecord(file) ? file : {};
    return { name: text(raw.name), bytes: Buffer.from(typeof raw.base64 === 'string' ? raw.base64 : '', 'base64') };
  });
  return { status: 200, body: { readiness: readinessReport(deps.projectRoot, uploads, deps.now?.() ?? new Date()) } };
}

/** Answers a `/api/check-release/…` request, or null for any other path. */
export async function routeCheckRelease(request: CheckReleaseRequest, deps: CheckReleaseDeps): Promise<CheckReleaseResponse | null> {
  const { method, path } = request;
  if (path !== '/api/check-release' && !path.startsWith('/api/check-release/')) return null;
  const person = deps.person();
  if (person === null) return refuse(403, 'Sign in to check a report.');
  try {
    if (path === '/api/check-release/runs') {
      if (method === 'GET') return { status: 200, body: { runs: listCheckRuns(deps.projectRoot, person).map(runSummary) } };
      if (method === 'POST') return await createRun(await request.body(), person, deps);
      return refuse(405, 'Use GET or POST.');
    }
    if (path === '/api/check-release/readiness') {
      if (method !== 'POST') return refuse(405, 'Use POST.');
      return readiness(await request.body(), deps);
    }
    const match = /^\/api\/check-release\/runs\/([^/]+)(?:\/(compare|certify|page))?$/.exec(path);
    if (!match) return refuse(404, 'Not found.');
    const id = decodeURIComponent(match[1]!);
    if (!isCheckRunId(id)) return refuse(400, 'That is not a check id.');
    const run = readCheckRun(deps.projectRoot, person, id);
    if (!run) return refuse(404, 'There is no such check.');
    const action = match[2];
    if (!action) {
      if (method !== 'GET') return refuse(405, 'Use GET.');
      return { status: 200, body: { run: checkReleaseChecklist(run, person, deps) } };
    }
    if (method !== 'POST') return refuse(405, 'Use POST.');
    const body = await request.body();
    if (action === 'compare') return await compareExports(run, body, person, deps);
    if (action === 'certify') return await certifyMatches(run, body, person, deps);
    return await buildPage(run, body, person, deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return refuse(/too large|exceeds/i.test(message) ? 413 : 500, message);
  }
}
