import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeWarehouseCatalog } from '@zlens/core';
import type { AppSourceCatalogRecord } from '@zlens/agent';
import { afterEach, describe, expect, it } from 'vitest';
import { demoPbix } from './bi-import/demo-pbix.test-helper.js';
import { createBlockStudioImportSession, readBlockStudioImportCalculations } from './block-studio-import.js';
import { reportVisualsShowing, withImportedReportVisuals } from './report-visual-origin.js';

/**
 * New-user test V18 p9, item 4: Describe with AI lays the queries drafted from the demo .pbix out as the report
 * did. The import's report page names each visual's draft, the key a saved query's companion records.
 */
describe('the report visuals that show a saved query', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  const imported = () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-report-visuals-'));
    roots.push(root);
    const revenue = { id: 'warehouse.analytics.tpch.tpch_revenue', name: 'TPCH_REVENUE', schema: 'TPCH', relation: 'ANALYTICS.TPCH.TPCH_REVENUE', kind: 'table' as const, columns: ['NATION', 'SHIP_YEAR', 'LINE_ITEMS', 'NET_REVENUE'].map((name) => ({ name })) };
    writeWarehouseCatalog(root, { version: 1, driver: 'duckdb', connectionId: 'test', scopes: [], capturedAt: '2026-11-30T00:00:00Z', relations: [revenue] });
    const session = createBlockStudioImportSession(root, {
      inputMode: 'upload',
      sources: [{ path: 'net-revenue-by-nation-1997.pbix', content: demoPbix().toString('base64'), encoding: 'base64' }],
    });
    return { root, session };
  };

  it('finds the bar chart and the table of the nation query, and the card of each single number, in report order', () => {
    const { root, session } = imported();
    const pages = readBlockStudioImportCalculations(root, session.id).reportPages ?? [];
    const draft = (name: string) => session.candidates.find((candidate) => candidate.name === name)!.sourcePath;
    expect(reportVisualsShowing(pages, draft('Net revenue by nation, 1997'))).toEqual([
      { title: 'Net revenue by nation, 1997', kind: 'bar', page: 'Page 1', x: 'Nation', y: 'Net revenue', order: 0, style: { units: 'millions', decimals: 1, labels: 'all' } },
      { title: 'Net revenue by Nation', kind: 'table', page: 'Page 1', x: 'Nation', y: 'Net revenue', order: 1 },
    ]);
    expect(reportVisualsShowing(pages, draft('Total net revenue, 1997'))).toEqual([
      { title: 'Total net revenue, 1997', kind: 'kpi', page: 'Page 1', y: 'Total net revenue, 1997', order: 2 },
    ]);
    expect(reportVisualsShowing(pages, 'elsewhere.pbix#Page 1/Gone')).toEqual([]);
  });

  it('adds them to a catalog record by the import and draft its companion names, and leaves any other record as it is', () => {
    const { root, session } = imported();
    const nation = session.candidates.find((candidate) => candidate.name === 'Net revenue by nation, 1997')!;
    const record = (importedFrom?: AppSourceCatalogRecord['importedFrom']) => ({ sourceId: 'app:block:revenue:nation', ...(importedFrom ? { importedFrom } : {}) }) as AppSourceCatalogRecord;
    const decorated = withImportedReportVisuals(root, record({ kind: 'powerbi-project', path: nation.sourcePath, importId: session.id }));
    expect(decorated.importedFrom?.visuals?.map((visual) => [visual.kind, visual.title])).toEqual([['bar', 'Net revenue by nation, 1997'], ['table', 'Net revenue by Nation']]);
    // Not imported, an import that is gone, or no import named: as it was.
    const plain = record();
    expect(withImportedReportVisuals(root, plain)).toBe(plain);
    const gone = record({ kind: 'powerbi-project', path: nation.sourcePath, importId: 'imp_gone' });
    expect(withImportedReportVisuals(root, gone)).toBe(gone);
    const unnamed = record({ kind: 'powerbi-project', path: nation.sourcePath });
    expect(withImportedReportVisuals(root, unnamed)).toBe(unnamed);
  });
});
