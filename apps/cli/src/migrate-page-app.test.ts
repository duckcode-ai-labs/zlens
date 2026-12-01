import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseDashboardDocument, writeWarehouseCatalog } from '@zlens/core';
import { afterEach, describe, expect, it } from 'vitest';
import { demoPbix } from './bi-import/demo-pbix.test-helper.js';
import { createBlockStudioImportSession, readBlockStudioImportCandidate, writeBlockStudioImportCandidate, type BlockStudioImportCandidate } from './block-studio-import.js';
import { buildReportPageApp, labelStyle, reportAppName, reportPageSavedQuery, reuseImportCandidate, REPORT_VISUAL_EVIDENCE } from './migrate-page-app.js';
import { createStoredAppBuildDraft } from './apps-api.js';

/**
 * Build this page (Migration v1, M1): the demo .pbix (five visuals: a bar
 * chart, a table, two cards and a text box) imported, then built as an App.
 */
describe('Build this page', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const revenue = { id: 'warehouse.analytics.tpch.tpch_revenue', name: 'TPCH_REVENUE', schema: 'TPCH', relation: 'ANALYTICS.TPCH.TPCH_REVENUE', kind: 'table' as const, columns: ['NATION', 'SHIP_YEAR', 'LINE_ITEMS', 'NET_REVENUE'].map((name) => ({ name })) };

  const imported = () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-build-page-'));
    roots.push(root);
    writeWarehouseCatalog(root, { version: 1, driver: 'duckdb', connectionId: 'test', scopes: [], capturedAt: '2026-11-30T00:00:00Z', relations: [revenue] });
    const session = createBlockStudioImportSession(root, {
      inputMode: 'upload',
      sources: [{ path: 'net-revenue-by-nation-1997.pbix', content: demoPbix().toString('base64'), encoding: 'base64' }],
    });
    return { root, session };
  };

  /** What the import screen's draft save does, as far as a tile needs: the draft's DQL, in `blocks/_drafts`. */
  const saved: string[] = [];
  const saveDraft = (root: string) => (candidate: BlockStudioImportCandidate): BlockStudioImportCandidate => {
    const path = `blocks/_drafts/${candidate.id}.dql`;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), candidate.dqlSource, 'utf-8');
    saved.push(path);
    return { ...candidate, savedPath: path };
  };

  it("makes one tile per visual and a text tile, each data tile on its visual's saved query by name", () => {
    const { root, session } = imported();
    expect(session.reportPages).toEqual([{ report: 'net-revenue-by-nation-1997.pbix', page: 'Page 1', drafted: 4, textBoxes: 1 }]);
    const built = buildReportPageApp(root, session.id, { savedQuery: (candidate) => reportPageSavedQuery(root, candidate, saveDraft(root)) });
    expect(built).toMatchObject({ ok: true, existing: false, name: 'Net revenue by nation 1997', tiles: 5, drafts: 4, leftOut: [] });
    // The bar chart and the table ask the same (M7): three queries for four data tiles.
    expect(session.candidates).toHaveLength(3);
    if (!built.ok) throw new Error(built.error);

    const app = JSON.parse(readFileSync(join(root, 'apps', built.appId, 'dql.app.json'), 'utf-8'));
    expect(app).toMatchObject({ name: 'Net revenue by nation 1997', visibility: 'private', lifecycle: 'draft', homepage: { type: 'dashboard', id: 'page-1' } });
    const text = readFileSync(join(root, 'apps', built.appId, 'dashboards', 'page-1.dqld'), 'utf-8');
    const parsed = parseDashboardDocument(text);
    expect(parsed.errors ?? []).toEqual([]);
    const items = JSON.parse(text).layout.items as Array<Record<string, any>>;
    expect(items.map((item) => [item.title, item.viz.type, item.x, item.y, item.w, item.h])).toEqual([
      ['Net revenue by nation, 1997', 'bar', 0, 0, 6, 9],
      ['Net revenue by Nation', 'table', 6, 0, 3, 9],
      ['Total net revenue, 1997', 'kpi', 9, 0, 3, 2],
      ['Line items shipped, 1997', 'kpi', 9, 2, 3, 2],
      ['Note', 'text', 9, 4, 3, 5],
    ]);
    // Bound by name with no pinned revision: a later certification shows on the tile with no further step.
    // The bar chart and the table read the same query, by its column names.
    expect(items[0]!.block).toEqual({ blockId: 'Net revenue by nation, 1997' });
    expect(items[1]!.block).toEqual({ blockId: 'Net revenue by nation, 1997' });
    expect(items[0]!).not.toHaveProperty('sourceRevision');
    expect(items[0]!.viz).toMatchObject({ options: { x: 'Nation', y: 'Net revenue', orientation: 'horizontal' }, style: { units: 'millions', decimals: 1, labels: 'all' } });
    expect(items[2]!.viz).toEqual({ type: 'kpi', options: { valueField: 'Total net revenue, 1997', format: 'number' } });
    expect(items[0]!.sourceEvidence).toEqual([expect.objectContaining({ kind: REPORT_VISUAL_EVIDENCE, source: 'net-revenue-by-nation-1997.pbix', path: 'net-revenue-by-nation-1997.pbix#Page 1/Net revenue by nation, 1997' })]);
    expect(items[0]!).toMatchObject({ trustState: 'review_required', sourceClass: 'exploratory_analysis' });
    expect(items[4]!.text.markdown).toContain('**How this report counts revenue**');
    // The three drafts were saved for their tiles, once each.
    expect(saved).toHaveLength(3);

    // Building again opens the same App.
    const again = buildReportPageApp(root, session.id, { savedQuery: () => { throw new Error('not asked'); } });
    expect(again).toMatchObject({ ok: true, existing: true, appId: built.appId, dashboardId: 'page-1' });
    saved.length = 0;
  });

  // V18 p9: "Net revenue by nation, 1997" and "Net revenue by nation 1997" side by side in the Apps list.
  it('never takes a name another App draft reads as, whatever its punctuation', () => {
    const { root, session } = imported();
    createStoredAppBuildDraft(root, { name: 'Net revenue by nation, 1997', goal: 'the same numbers as the Power BI report', authoringMode: 'ai', template: 'operational_dashboard' });
    const built = buildReportPageApp(root, session.id, { savedQuery: (candidate) => reportPageSavedQuery(root, candidate, saveDraft(root)) });
    expect(built).toMatchObject({ ok: true, name: 'Net revenue by nation 1997 2' });
    saved.length = 0;
  });

  it('finds a draft certified since under its name, never saving a second copy, and takes a recommended reuse', () => {
    const { root, session } = imported();
    const candidate = session.candidates[0]!;
    const draft = saveDraft(root)(candidate);
    // Certified: moved out of _drafts, status certified, same name and SQL.
    const certifiedPath = 'blocks/revenue/net_revenue_by_nation.dql';
    mkdirSync(join(root, 'blocks', 'revenue'), { recursive: true });
    writeFileSync(join(root, certifiedPath), candidate.dqlSource.replace(/status\s*=\s*"[^"]+"/, 'status = "certified"'), 'utf-8');
    rmSync(join(root, draft.savedPath!));
    const noSave = () => { throw new Error('saved a second copy'); };
    expect(reportPageSavedQuery(root, draft, noSave)).toEqual({ name: candidate.name, path: certifiedPath, status: 'certified' });
    // A query of the same name whose SQL is not the draft's is someone else's: the draft is saved.
    writeFileSync(join(root, certifiedPath), candidate.dqlSource.replace('SHIP_YEAR = 1997', 'SHIP_YEAR = 1996'), 'utf-8');
    expect(reportPageSavedQuery(root, draft, saveDraft(root))).toMatchObject({ path: `blocks/_drafts/${candidate.id}.dql`, status: 'draft' });

    const reuse = { ...session.candidates[1]!, recommendedAction: 'reuse_existing' as const, similarityMatches: [{ kind: 'business_duplicate' as const, name: candidate.name, source: certifiedPath, score: 0.9, reason: 'same shape', recommendedAction: 'reuse_existing' as const }] };
    expect(reportPageSavedQuery(root, reuse, noSave)).toMatchObject({ name: candidate.name, path: certifiedPath });
    saved.length = 0;
  });

  it('Reuse existing makes the draft reuse the saved query that already answers it, and its tile reads that query (bug 13)', () => {
    const { root, session } = imported();
    const certifiedPath = 'blocks/revenue/net_revenue_by_nation.dql';
    mkdirSync(join(root, 'blocks', 'revenue'), { recursive: true });
    writeFileSync(join(root, certifiedPath), session.candidates[0]!.dqlSource.replace(/status\s*=\s*"[^"]+"/, 'status = "certified"'), 'utf-8');
    // A second import of the same report: its draft is recommended for reuse.
    const recommended = { ...session.candidates[0]!, recommendedAction: 'reuse_existing' as const, similarityMatches: [{ kind: 'business_duplicate' as const, name: session.candidates[0]!.name, source: certifiedPath, score: 0.9, reason: 'same shape', recommendedAction: 'reuse_existing' as const }] };
    writeBlockStudioImportCandidate(root, session.id, recommended);

    const reused = reuseImportCandidate(root, session.id, recommended.id);
    expect(reused.reusedQuery).toEqual({ name: recommended.name, path: certifiedPath, status: 'certified' });
    expect(reused.draftSave).toEqual({ status: 'skipped', reason: `Reusing ${recommended.name}. No duplicate was saved.` });
    // The import remembers it, and nothing new is saved for the tile.
    expect(readBlockStudioImportCandidate(root, session.id, recommended.id).reusedQuery?.path).toBe(certifiedPath);
    expect(reportPageSavedQuery(root, reused, () => { throw new Error('saved a duplicate'); })).toEqual({ name: recommended.name, path: certifiedPath, status: 'certified' });

    // Gone since: it says so and asks for a save instead.
    rmSync(join(root, certifiedPath));
    expect(() => reuseImportCandidate(root, session.id, recommended.id)).toThrow(/is no longer a saved query in this project, so there is nothing to reuse/);
    // Found by its plain name when the match names it as the catalog does.
    writeFileSync(join(root, certifiedPath), session.candidates[0]!.dqlSource.replace(/status\s*=\s*"[^"]+"/, 'status = "certified"'), 'utf-8');
    const byName = { ...recommended, similarityMatches: [{ ...recommended.similarityMatches[0]!, name: `tpch::block::${recommended.name}`, source: 'gone/elsewhere.dql' }] };
    writeBlockStudioImportCandidate(root, session.id, byName);
    expect(reuseImportCandidate(root, session.id, byName.id).reusedQuery?.path).toBe(certifiedPath);
    // No match at all.
    expect(() => reuseImportCandidate(root, session.id, session.candidates[1]!.id)).toThrow('ZLens found no saved query that already answers this draft.');
  });

  it('says so when the import has no page to build', () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-build-page-'));
    roots.push(root);
    const session = createBlockStudioImportSession(root, { inputMode: 'paste', sources: [{ path: 'pasted.sql', content: 'SELECT 1 AS one' }] });
    const built = buildReportPageApp(root, session.id, { savedQuery: () => null });
    expect(built).toEqual({ ok: false, error: expect.stringContaining('no Power BI page') });
    expect(existsSync(join(root, 'apps'))).toBe(false);
  });

  it('names the App after the report file', () => {
    expect(reportAppName('reports/net-revenue-by-nation-1997.pbix')).toBe('Net revenue by nation 1997');
    expect(reportAppName('Sales_Q4.pbit')).toBe('Sales Q4');
    expect(reportAppName('.pbix')).toBe('Power BI report');
  });
});

describe('a visual\'s data labels as the tile\'s style', () => {
  it('keeps Power BI\'s unit and decimals, and falls back to short numbers for a unit ZLens does not name', () => {
    expect(labelStyle({ displayUnits: 1000000, precision: 1 })).toEqual({ units: 'millions', decimals: 1, labels: 'all' });
    expect(labelStyle({ displayUnits: 1000 })).toEqual({ units: 'thousands', labels: 'all' });
    expect(labelStyle({ displayUnits: 1, precision: 2 })).toEqual({ units: 'none', decimals: 2, labels: 'all' });
    expect(labelStyle({ displayUnits: 1000000000000, precision: 9 })).toEqual({ format: 'compact', labels: 'all' });
  });
});

