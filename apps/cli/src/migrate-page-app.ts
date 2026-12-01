import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appNameTaken, type DashboardGridItem } from '@zlens/core';
import { planReportPage, type ReportTileKind, type ReportTilePlan } from './bi-import/report-page.js';
import type { ReportPageRecord } from './bi-import/report-drafts.js';
import {
  blockQueryText,
  loadBlockStudioImportSession,
  readBlockStudioImportCalculations,
  readBlockStudioImportCandidate,
  readImportBuiltApp,
  writeBlockStudioImportCandidate,
  writeImportBuiltApp,
  type BlockStudioImportCandidate,
} from './block-studio-import.js';
import { appExists, listSavedQueries, takenAppIdentities, writeNewAppPackage } from './apps-api.js';
import { sqlLogicFingerprint } from './sql-import-script.js';

/**
 * Build this page (Migration v1, M1, approved 30 Nov 2026). After a .pbix
 * import, one click makes an App with one page per report page and one tile
 * per visual, where the visual sat. Each data tile reads the saved query
 * drafted from its visual, by name: while that query is a draft the tile says
 * "Draft, not checked", and once it is certified the tile says Certified,
 * with no further step. A text box becomes a text tile.
 */

/** The `sourceEvidence` kind that marks a tile built from a report visual: its reader trust says "Draft, not checked" until certified. */
export const REPORT_VISUAL_EVIDENCE = 'report_visual';

/** The saved query a visual's tile reads. */
export interface PageSavedQuery {
  name: string;
  path: string;
  /** Its status as a trust word, not a flag: code scanning reads a `certified` field as certificate data. */
  status: 'certified' | 'draft';
}

export interface BuildReportPageOptions {
  /**
   * The saved query a draft's tile reads: the one already saved from this
   * candidate, or the one the import recommends reusing, else the draft saved
   * now. Null when there is none (the tile is left out, saying why).
   */
  savedQuery: (candidate: BlockStudioImportCandidate) => PageSavedQuery | null;
}

export type BuildReportPageResult =
  | {
    ok: true;
    appId: string;
    dashboardId: string;
    name: string;
    /** The App was built from this import before: it is opened, not built again. */
    existing: boolean;
    tiles: number;
    /** Data tiles whose saved query is not certified yet. */
    drafts: number;
    /** Visuals that got no tile, with why. */
    leftOut: Array<{ visual: string; reason: string }>;
  }
  | { ok: false; error: string };

const VIZ: Record<Exclude<ReportTileKind, 'text'>, DashboardGridItem['viz']['type']> = {
  bar: 'bar',
  column: 'bar',
  line: 'line',
  area: 'area',
  pie: 'pie',
  donut: 'donut',
  table: 'table',
  kpi: 'kpi',
};

/** "net-revenue-by-nation-1997.pbix" → "Net revenue by nation 1997". */
export function reportAppName(file: string): string {
  const bare = file.split('/').pop()!.replace(/\.(pbix|pbit)$/i, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return bare ? `${bare[0]!.toUpperCase()}${bare.slice(1)}` : 'Power BI report';
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function uniqueId(base: string, taken: Set<string>): string {
  const root = base || 'tile';
  let id = root;
  for (let index = 2; taken.has(id); index += 1) id = `${root}-${index}`;
  taken.add(id);
  return id;
}

/** A data tile's chart: the visual's columns on its axes, bars across for a Power BI bar chart. */
function dataViz(tile: ReportTilePlan): DashboardGridItem['viz'] {
  const kind = tile.kind as Exclude<ReportTileKind, 'text'>;
  const type = VIZ[kind];
  const x = tile.groupBy?.[0];
  const y = tile.values?.[0];
  if (type === 'kpi') return { type, options: { ...(y ? { valueField: y } : {}), format: 'number' } };
  if (type === 'table') return { type };
  return {
    type,
    options: {
      ...(x ? { x } : {}),
      ...(y ? { y } : {}),
      ...(kind === 'bar' ? { orientation: 'horizontal' } : kind === 'column' ? { orientation: 'vertical' } : {}),
    },
    // Power BI's own label units and decimals (labelDisplayUnits, labelPrecision): every bar reads like the report, 1,362.1M.
    ...(tile.format?.displayUnits ? { style: labelStyle(tile.format) } : {}),
  };
}

function tileItem(tile: ReportTilePlan, id: string, query: PageSavedQuery, report: ReportPageRecord, candidate: BlockStudioImportCandidate): DashboardGridItem {
  const certified = query.status === 'certified';
  return {
    i: id,
    x: tile.x,
    y: tile.y,
    w: tile.w,
    h: tile.h,
    title: tile.title,
    block: { blockId: query.name },
    viz: dataViz(tile),
    sourceClass: certified ? 'certified_block' : 'exploratory_analysis',
    review: { status: certified ? 'not_required' : 'required' },
    trustState: certified ? 'certified' : 'review_required',
    reviewStatus: certified ? 'certified' : 'review_required',
    sourceEvidence: [{
      source: report.report,
      kind: REPORT_VISUAL_EVIDENCE,
      reason: `From Power BI ${report.report}, page ${report.page}, visual "${tile.title}" (${tile.visualType}).`,
      path: candidate.sourcePath,
      trustState: certified ? 'certified' : 'review_required',
    }],
  };
}

function textItem(tile: ReportTilePlan, id: string): DashboardGridItem {
  return {
    i: id,
    x: tile.x,
    y: tile.y,
    w: tile.w,
    h: tile.h,
    // A Power BI text box has no title; the tile's header says what it is.
    title: 'Note',
    text: { markdown: tile.markdown ?? '' },
    viz: { type: 'text' },
    sourceClass: 'narrative',
    trustState: 'draft_ready',
    reviewStatus: 'draft_ready',
  };
}

/**
 * Builds the App for an import's report pages, or opens the one already
 * built from it. The App is a private draft, like any new App: publishing it
 * is the person's step.
 */
export function buildReportPageApp(projectRoot: string, importId: string, options: BuildReportPageOptions): BuildReportPageResult {
  const built = readImportBuiltApp(projectRoot, importId);
  const session = loadBlockStudioImportSession(projectRoot, importId);
  if (built && appExists(projectRoot, built.appId)) {
    return { ok: true, appId: built.appId, dashboardId: built.dashboardId, name: built.appId, existing: true, tiles: 0, drafts: 0, leftOut: [] };
  }
  const pages = (readBlockStudioImportCalculations(projectRoot, importId).reportPages ?? [])
    .filter((page) => page.visuals.some((visual) => visual.draft) || page.texts.length);
  if (!pages.length) {
    return { ok: false, error: 'This import has no Power BI page with a drafted visual. Import a .pbix, match its tables, then build the page.' };
  }
  const byPath = new Map(session.candidates.map((candidate) => [candidate.sourcePath, candidate]));
  const leftOut: Array<{ visual: string; reason: string }> = [];
  const savedQueries = new Map<string, PageSavedQuery>();
  const pageIds = new Set<string>();
  let tiles = 0;
  let drafts = 0;
  const appPages = pages.map((page) => {
    const taken = new Set<string>();
    const items: DashboardGridItem[] = [];
    for (const visual of page.visuals) {
      if (visual.leftOut) leftOut.push({ visual: visual.title, reason: visual.leftOut });
    }
    for (const tile of planReportPage(page)) {
      if (tile.kind === 'text') {
        items.push(textItem(tile, uniqueId('note', taken)));
        continue;
      }
      const candidate = tile.draft ? byPath.get(tile.draft) : undefined;
      const query = candidate ? options.savedQuery(candidate) : null;
      if (!candidate || !query) {
        leftOut.push({ visual: tile.title, reason: candidate ? 'Its draft could not be saved.' : 'Its draft is no longer in this import.' });
        continue;
      }
      items.push(tileItem(tile, uniqueId(slug(tile.title), taken), query, page, candidate));
      savedQueries.set(query.path, query);
      if (query.status !== 'certified') drafts += 1;
    }
    tiles += items.length;
    return {
      id: uniqueId(slug(page.page) || 'page', pageIds),
      title: page.page,
      description: `Rebuilt from page ${page.page} of the Power BI report ${page.report}. Each tile reads the query drafted from its visual and says Certified once that query is certified.`,
      items,
    };
  });
  const report = pages[0]!.report;
  const domains = session.candidates.map((candidate) => candidate.domain).filter(Boolean);
  const domain = mostCommon(domains) ?? session.defaults.domain ?? 'imported';
  const base = reportAppName(report);
  // Never a name another App or App draft reads as, once case, punctuation and spacing are set aside (V18 p9).
  const takenNames = takenAppIdentities(projectRoot).names;
  let name = base;
  for (let index = 2; appExists(projectRoot, name) || appNameTaken(name, takenNames); index += 1) name = `${base} ${index}`;
  const written = writeNewAppPackage(projectRoot, {
    name,
    domain,
    purpose: `The Power BI report ${report}, rebuilt in ZLens. Each tile reads the query drafted from its visual.`,
    tags: ['from-power-bi'],
    pages: appPages,
    savedQueries: Array.from(savedQueries.values()).map((query) => ({ name: query.name, path: query.path, certified: query.status === 'certified' })),
  });
  if (!written.ok) return written;
  writeImportBuiltApp(projectRoot, importId, { appId: written.app.id, dashboardId: written.dashboardId, builtAt: new Date().toISOString() });
  return { ok: true, appId: written.app.id, dashboardId: written.dashboardId, name, existing: false, tiles, drafts, leftOut };
}

const declaredName = (source: string) => /^\s*block\s+"((?:[^"\\]|\\.)*)"/m.exec(source)?.[1];
const declaredStatus = (source: string) => /\bstatus\s*=\s*"([^"]+)"/.exec(source)?.[1] ?? 'draft';

/** The saved query at a path, as a tile reads it. */
export function savedQueryAt(projectRoot: string, path: string): (PageSavedQuery & { source: string }) | undefined {
  const file = join(projectRoot, path);
  if (!existsSync(file)) return undefined;
  const source = readFileSync(file, 'utf-8');
  const name = declaredName(source);
  return name ? { name, path, status: declaredStatus(source) === 'certified' ? 'certified' : 'draft', source } : undefined;
}

/**
 * The saved query a visual's tile reads, saving its draft first when the
 * import has not (`saveDraft` returns the candidate as saved):
 * - reuse recommended: the saved query that already answers it;
 * - saved: where it was saved, or, once certified and moved, the saved query
 *   of its name whose SQL is still the draft's;
 * - else the draft, saved now.
 */
export function reportPageSavedQuery(
  projectRoot: string,
  candidate: BlockStudioImportCandidate,
  saveDraft: (candidate: BlockStudioImportCandidate) => BlockStudioImportCandidate,
): PageSavedQuery | null {
  const listed = () => listSavedQueries(projectRoot);
  const strip = (query: PageSavedQuery & { source?: string }): PageSavedQuery => ({ name: query.name, path: query.path, status: query.status });
  // The person chose Reuse existing: the query it reuses, as it is now.
  if (candidate.reusedQuery) {
    const reused = savedQueryAt(projectRoot, candidate.reusedQuery.path);
    if (reused) return strip(reused);
  }
  if (candidate.recommendedAction === 'reuse_existing') {
    const at = recommendedReuse(projectRoot, candidate);
    if (at) return at;
  }
  if (candidate.savedPath) {
    const at = savedQueryAt(projectRoot, candidate.savedPath);
    if (at) return strip(at);
  }
  const sql = blockQueryText(candidate.dqlSource);
  const fingerprint = sql ? sqlLogicFingerprint(sql) : undefined;
  for (const query of listed().filter((entry) => entry.name === candidate.name)) {
    const at = savedQueryAt(projectRoot, query.path);
    const text = at ? blockQueryText(at.source) : undefined;
    if (at && fingerprint && text && sqlLogicFingerprint(text) === fingerprint) return strip(at);
  }
  const saved = saveDraft(candidate);
  const at = saved.savedPath ? savedQueryAt(projectRoot, saved.savedPath) : undefined;
  return at ? strip(at) : null;
}

/**
 * The saved query an import recommends reusing for a draft: the top match, at
 * its path, else by its name when one saved query has it (a certified one
 * first). Undefined when it is no longer in the project.
 */
export function recommendedReuse(projectRoot: string, candidate: Pick<BlockStudioImportCandidate, 'similarityMatches'>): PageSavedQuery | undefined {
  const match = candidate.similarityMatches?.find((item) => item.recommendedAction === 'reuse_existing') ?? candidate.similarityMatches?.[0];
  if (!match) return undefined;
  const byPath = match.source ? savedQueryAt(projectRoot, match.source) : undefined;
  // The catalog names it `<domain>::block::<name>`.
  const name = match.name.replace(/^[^:]*::block::/, '');
  const named = byPath ? [] : listSavedQueries(projectRoot).filter((query) => query.name === name);
  const found = named.find((query) => query.status === 'certified') ?? (named.length === 1 ? named[0] : undefined);
  const at = byPath ?? (found ? savedQueryAt(projectRoot, found.path) : undefined);
  return at ? { name: at.name, path: at.path, status: at.status } : undefined;
}

/**
 * Reuse existing (bug 13): the draft reuses the saved query the import
 * recommends instead of saving a duplicate. Nothing is written to the
 * project; the import remembers the choice, and Build this page puts the
 * visual's tile on that query.
 */
export function reuseImportCandidate(projectRoot: string, importId: string, candidateId: string): BlockStudioImportCandidate {
  const candidate = readBlockStudioImportCandidate(projectRoot, importId, candidateId);
  const reused = recommendedReuse(projectRoot, candidate);
  if (!reused) {
    const named = candidate.similarityMatches?.[0]?.name?.replace(/^[^:]*::block::/, '');
    throw new Error(named
      ? `${named} is no longer a saved query in this project, so there is nothing to reuse. Save this draft instead.`
      : 'ZLens found no saved query that already answers this draft. Save it as a draft instead.');
  }
  const next: BlockStudioImportCandidate = {
    ...candidate,
    reusedQuery: reused,
    draftSave: { status: 'skipped', reason: `Reusing ${reused.name}. No duplicate was saved.` },
  };
  writeBlockStudioImportCandidate(projectRoot, importId, next);
  return next;
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const POWER_BI_UNITS: Record<number, 'none' | 'thousands' | 'millions' | 'billions'> = { 1: 'none', 1000: 'thousands', 1000000: 'millions', 1000000000: 'billions' };

/** A visual's data labels as the tile's style: Power BI's unit and decimals, or short numbers for a unit ZLens has no name for. */
export function labelStyle(format: { displayUnits?: number; precision?: number }): { units?: 'none' | 'thousands' | 'millions' | 'billions'; format?: 'compact'; decimals?: number; labels: 'all' } {
  const units = format.displayUnits !== undefined ? POWER_BI_UNITS[format.displayUnits] : undefined;
  const decimals = format.precision !== undefined && Number.isInteger(format.precision) && format.precision >= 0 && format.precision <= 6 ? format.precision : undefined;
  return { ...(units ? { units } : { format: 'compact' as const }), ...(decimals !== undefined ? { decimals } : {}), labels: 'all' };
}

