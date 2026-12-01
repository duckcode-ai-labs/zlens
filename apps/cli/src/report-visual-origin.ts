import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { AppSourceCatalogRecord, ImportedReportVisual } from '@zlens/agent';
import type { ReportPageRecord } from './bi-import/report-drafts.js';
import { planReportPage } from './bi-import/report-page.js';
import { readBlockStudioImportCalculations } from './block-studio-import.js';
import { currentRecordOwner } from './host/record-owner.js';
import { labelStyle } from './migrate-page-app.js';

/**
 * The visuals of an imported report that show a saved query (new-user test V18 p9, item 4): Describe with AI
 * lays a query drafted from "the Power BI report" out as the report did, the way Build this page does, from the
 * same record: the import's report pages, each visual with the draft it became. A saved query's companion YAML
 * names its import and that draft (`import.importId`, `import.sourcePath`).
 *
 * The import is read as its owner reads it (RFC 0010): with a host, someone else's import adds nothing, and that
 * query's tiles stay as planned.
 */

const pagesCache = new Map<string, { stamp: string; pages: ReportPageRecord[] }>();

/** The report pages an import kept, as the reader may read them; none when the import is gone or not theirs. */
function importReportPages(projectRoot: string, importId: string): ReportPageRecord[] {
  if (!/^imp_[A-Za-z0-9_-]+$/.test(importId)) return [];
  const root = join(projectRoot, '.dql', 'imports', importId);
  try {
    const owner = currentRecordOwner();
    const stamp = `${statSync(join(root, 'manifest.json')).mtimeMs}:${statSync(join(root, 'calculations.json')).mtimeMs}:${owner === undefined ? '' : String(owner)}`;
    const cached = pagesCache.get(root);
    if (cached?.stamp === stamp) return cached.pages;
    let pages: ReportPageRecord[] = [];
    try {
      pages = readBlockStudioImportCalculations(projectRoot, importId).reportPages ?? [];
    } catch {
      // Not the reader's import (or unreadable): no visuals.
    }
    if (pagesCache.size > 200) pagesCache.clear();
    pagesCache.set(root, { stamp, pages });
    return pages;
  } catch {
    return [];
  }
}

/**
 * The visuals among these report pages that show the draft at `draftPath` (`report.pbix#Page 1/Title`), in report
 * order: page by page, then as Build this page places them, top to bottom and left to right. A text box shows no
 * query.
 */
export function reportVisualsShowing(pages: ReportPageRecord[], draftPath: string): ImportedReportVisual[] {
  const visuals: ImportedReportVisual[] = [];
  pages.forEach((page, pageIndex) => {
    let tiles: ReturnType<typeof planReportPage>;
    try {
      tiles = planReportPage(page);
    } catch {
      return;
    }
    const ordered = [...tiles].sort((left, right) => left.y - right.y || left.x - right.x);
    ordered.forEach((tile, index) => {
      if (tile.kind === 'text' || tile.draft !== draftPath) return;
      const chart = tile.kind !== 'table' && tile.kind !== 'kpi';
      visuals.push({
        title: tile.title,
        kind: tile.kind,
        page: page.page,
        ...(tile.groupBy?.[0] ? { x: tile.groupBy[0] } : {}),
        ...(tile.values?.[0] ? { y: tile.values[0] } : {}),
        order: pageIndex * 1000 + index,
        // The report's own label units and decimals, as Build this page keeps them on a chart.
        ...(chart && tile.format?.displayUnits ? { style: labelStyle(tile.format) } : {}),
      });
    });
  });
  return visuals;
}

/**
 * A catalog record with the visuals of the report its saved query was drafted from (see `ImportedReportVisual`);
 * the record as it is when it was not imported from a report, or its import is gone or not the reader's.
 */
export function withImportedReportVisuals(projectRoot: string, record: AppSourceCatalogRecord): AppSourceCatalogRecord {
  const origin = record.importedFrom;
  if (!origin?.importId || !origin.path || origin.visuals) return record;
  const visuals = reportVisualsShowing(importReportPages(projectRoot, origin.importId), origin.path);
  return visuals.length ? { ...record, importedFrom: { ...origin, visuals } } : record;
}
