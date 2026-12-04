import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { NotebookProvider } from '../../store/NotebookStore';
import { PAGE_NAMES } from '../shell/page-title';
import { CheckReleasePage } from './CheckReleasePage';
import { isCheckRelease, setCheckRelease } from './check-release-mode';
import { CHECK_WORDS, columnsWords, exportFileProblem, formProblems, parseKeys, parsePairs, sheetFromFileName, stateLabel, toolWords } from './check-release-words';

/**
 * Check a moved report (the ZLens app for Snowflake only): the switch the launch check sets, the entry on the
 * Apps page, the page's words, and what the export form asks before anything is sent.
 */
afterEach(() => setCheckRelease(false));

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf-8');
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

describe('the switch', () => {
  it('is off until the launch check says the app for Snowflake has it', () => {
    expect(isCheckRelease()).toBe(false);
    setCheckRelease(true);
    expect(isCheckRelease()).toBe(true);
    expect(read('../shell/AppShell.tsx')).toMatch(/if \(launch\.checkRelease\) setCheckRelease\(true\);/);
  });

  it('shows the page only with the switch on, and the Apps entry only with it on and for people who author Apps', () => {
    expect(read('../shell/AppShell.tsx')).toMatch(/state\.mainView === 'check_release' && checkRelease \? \(/);
    expect(read('../apps/AppsView.tsx')).toMatch(/\{canAuthor && checkRelease \? \(\s*<button[\s\S]{0,200}data-testid="apps-check-release"/);
    expect(PAGE_NAMES.check_release).toBe('Check a moved report');
  });
});

describe('the words', () => {
  it('say check and match, never converted, migrated or equivalent, and no tool names the feature', () => {
    const all = Object.values(CHECK_WORDS).join(' ');
    expect(all).not.toMatch(/equivalent|convert|migrat/i);
    expect(CHECK_WORDS.title).not.toMatch(/Tableau|Power BI/);
    expect(CHECK_WORDS.entry).not.toMatch(/Tableau|Power BI/);
    expect(CHECK_WORDS.intro).toContain('Works with Tableau and Power BI exports.');
    expect(stateLabel('not-checked')).toBe('Not checked');
    expect(toolWords('powerbi').sheet).toBe('visual');
  });

  it('render on the page: two tabs, and the first step when there is no check yet', () => {
    const html = text(renderToStaticMarkup(<NotebookProvider><CheckReleasePage /></NotebookProvider>));
    expect(html).toContain('Check a moved report');
    expect(html).toContain('Check a report');
    expect(html).toContain('Readiness report');
    expect(html).not.toMatch(/equivalent|converted|migrated/i);
  });
});

describe('the export form', () => {
  it('names the worksheet from the file a download made', () => {
    expect(sheetFromFileName('Revenue by Region_crosstab (1).csv')).toBe('Revenue by Region');
    expect(sheetFromFileName('orders_by_month - Data.xlsx')).toBe('orders by month');
    expect(exportFileProblem('report.pdf')).toBe('report.pdf is not an export ZLens reads: use CSV, TSV, TXT or XLSX.');
    expect(exportFileProblem('a.TSV')).toBeNull();
  });

  it('says what is missing before anything is sent', () => {
    expect(formProblems({ tool: 'tableau', sheet: '', signedInAs: '', filters: '', exportedAt: '' })).toEqual([
      'Name the worksheet each file was exported from.',
      'Say who was signed in to Tableau when exporting: the numbers are what that person saw.',
      'Write the filters as they were on screen, or none.',
      'Say when the files were exported.',
    ]);
    expect(formProblems({ tool: 'powerbi', sheet: 'Sales', signedInAs: 'a', filters: 'none', exportedAt: '2026-12-03T10:00' })).toEqual([]);
  });
});

describe('columns whose names differ', () => {
  it('reads the pairs and the key as a person writes them, and says them back', () => {
    expect(parsePairs('Count of order_id = orders; Average of amount=average_order;  ; bad')).toEqual({ 'Count of order_id': 'orders', 'Average of amount': 'average_order' });
    expect(parseKeys('key: order_id, region, order_id')).toEqual(['order_id', 'region']);
    expect(parseKeys('')).toEqual([]);
    expect(columnsWords({ map: { 'Count of order_id': 'orders' }, keys: ['order_id'] })).toBe('Count of order_id as orders, order_id as the key');
  });

  it('offers to compare again with a suggestion only with the file at hand, and never pairs unasked', () => {
    const page = read('./CheckReleasePage.tsx');
    expect(page).toMatch(/row\.suggested \? \(\s*held \?/);
    expect(page).toContain('data-testid="check-release-compare-again"');
  });

  it('replaces the compared file line after Compare again, so the list above the checklist does not contradict it', () => {
    const page = read('./CheckReleasePage.tsx');
    // The results list lives in the check view; Compare again merges its answer in by file name.
    expect(page).toMatch(/onResults=\{\(next\) => showResults\(next, false\)\}/);
    expect(page).toMatch(/onSent\(\[next\]\);\s*onResults\(answer\.results\);/);
    expect(page).toMatch(/next\.find\(\(result\) => result\.fileName === item\.fileName\) \?\? item/);
  });
});
