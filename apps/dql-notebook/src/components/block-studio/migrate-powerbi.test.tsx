import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BlockStudioImportSession } from '../../store/types';
import { themes } from '../../themes/notebook-theme';
import { buildPageWords, ImportResult, reportPagesToBuild } from './BlockStudio';
import { POWERBI_MIGRATION_HANDOFF_KEY, POWERBI_MIGRATION_WORDS, powerBiMigrationRequested, requestPowerBiMigration } from './migration-start';

/**
 * Migration v1 (approved 30 Nov 2026): "Migrate a Power BI report" opens Import on Upload files (M8), and after a
 * .pbix's drafts, Build this page makes the App page (M1).
 */
const t = themes.paper;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe('Migrate a Power BI report', () => {
  it('leaves Import a note to open on Upload files, read once', () => {
    const storage = memoryStorage();
    expect(powerBiMigrationRequested({ storage })).toBe(false);
    requestPowerBiMigration(storage);
    expect(storage.getItem(POWERBI_MIGRATION_HANDOFF_KEY)).toBe('1');
    expect(powerBiMigrationRequested({ storage, consume: true })).toBe(true);
    expect(powerBiMigrationRequested({ storage })).toBe(false);
  });

  it('is on the welcome screen and on the Apps start page, and Import says what to drop', () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf-8');
    expect(read('../modals/SetupOnboarding.tsx')).toMatch(/title=\{POWERBI_MIGRATION_WORDS\.title\}[^\n]*onClick=\{finishToMigration\}/);
    expect(read('../apps/AppsView.tsx')).toMatch(/data-testid="apps-migrate-powerbi"/);
    expect(read('./BlockStudio.tsx')).toMatch(/powerBiMigrationRequested\(\{ consume: true \}\) \? 'upload'|migrating \? 'upload' : 'paste'/);
    expect(POWERBI_MIGRATION_WORDS.title).toBe('Migrate a Power BI report');
    // Founder voice: plain and short, no long dashes.
    for (const words of Object.values(POWERBI_MIGRATION_WORDS)) expect(words).not.toMatch(/[—–]/);
  });
});

describe('Build this page', () => {
  const session = (pages: BlockStudioImportSession['reportPages'], candidates = 4) => ({ reportPages: pages, candidates: Array.from({ length: candidates }) as BlockStudioImportSession['candidates'] });

  it('is offered for each page of a report with a drafted visual', () => {
    expect(reportPagesToBuild(session([{ report: 'r.pbix', page: 'Page 1', drafted: 4, textBoxes: 1 }]))).toBe(1);
    expect(reportPagesToBuild(session([{ report: 'r.pbix', page: 'Page 1', drafted: 4, textBoxes: 1 }, { report: 'r.pbix', page: 'Page 2', drafted: 0, textBoxes: 2 }]))).toBe(1);
    expect(reportPagesToBuild(session([{ report: 'r.pbix', page: 'Page 1', drafted: 4, textBoxes: 0 }], 0))).toBe(0);
    expect(reportPagesToBuild(session(undefined))).toBe(0);
    expect(buildPageWords(2).button).toBe('Build these 2 pages');
  });

  it('sits beside Review on the import result, and says the tiles are drafts until certified', () => {
    const html = renderToStaticMarkup(<ImportResult queryDrafts={4} metricDrafts={0} leftOut={1} onReview={() => undefined} buildPage={{ pages: 1, busy: false, onBuild: () => undefined }} t={t} />);
    expect(text(html)).toContain('Review the 4 drafts Build this page');
    expect(text(html)).toContain('one tile per visual, where it sat in the report. Each tile says Draft, not checked until you certify its query.');
    expect(html).toContain('data-testid="build-report-page"');
    const busy = renderToStaticMarkup(<ImportResult queryDrafts={4} metricDrafts={0} leftOut={0} onReview={() => undefined} buildPage={{ pages: 1, busy: true, error: 'App already exists', onBuild: () => undefined }} t={t} />);
    expect(text(busy)).toContain('Building the page…');
    expect(busy).toContain('role="alert"');
    // A SQL import has no page to build.
    expect(renderToStaticMarkup(<ImportResult queryDrafts={2} metricDrafts={0} leftOut={0} onReview={() => undefined} t={t} />)).not.toContain('build-report-page');
  });
});
