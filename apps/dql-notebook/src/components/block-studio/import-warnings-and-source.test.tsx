import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImportCandidateDetail, ImportSourceButton, ImportWarningsPill } from './BlockStudio';
import { importSourceSummary, importWarningsBadge } from './import-source';
import { themes } from '../../themes/notebook-theme';

/**
 * Power BI run 2, bug 3: each imported draft showed "2 WARNING" and the page never said what they were. Bug 14:
 * an uploaded .pbix, reopened from Import history, read "Pasted SQL".
 */
const noop = async () => {};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

const notes = [
  'From Power BI net-revenue-by-nation-1997.pbix, page Page 1, visual "Total net revenue, 1997". \'TPCH revenue\' is matched by its name and columns, TPCH.TPCH_REVENUE.',
  "The visual's filters, kept in the SQL: SHIP_YEAR is 1997. Compared with the visual's export, they count as stated filters.",
];

const candidate = {
  id: 'c1',
  name: 'Total net revenue, 1997',
  domain: 'net-revenue-by-nation-1997',
  owner: 'DATA_LEAD',
  description: 'Sum of NET_REVENUE where SHIP_YEAR is 1997.',
  tags: [],
  sql: 'select 1',
  dqlSource: 'block "Total net revenue, 1997" {\n  type = "custom"\n  query = """select 1"""\n}',
  sourcePath: 'net-revenue-by-nation-1997.pbix#Page 1/Total net revenue, 1997',
  confidence: 0.8,
  reviewStatus: 'draft',
  lineage: { sourceTables: [], parameters: [], warnings: notes, statementIndex: 1, totalStatements: 1 },
  warnings: notes,
  similarityMatches: [],
  parameterDecisions: [],
  filterBindings: [],
};

describe("an imported draft's warnings (run 2, bug 3)", () => {
  it('are written out in Review details, without opening Show context', () => {
    const html = renderToStaticMarkup(
      <ImportCandidateDetail
        session={{ id: 's1', candidates: [candidate] } as never}
        candidate={candidate as never}
        loading={false}
        onCandidateUpdated={() => {}}
        onRun={noop}
        onSave={noop}
        onCertify={noop}
        onReject={noop}
        onReviewInEditor={() => {}}
        themeMode="light"
        t={themes.paper}
      />,
    );
    expect(html).toContain('Show context');
    expect(html).toContain('data-testid="import-draft-warnings"');
    const shown = text(html);
    expect(shown).toContain('2 warnings');
    for (const note of notes) expect(shown).toContain(note);
    // In the review details, before the fields.
    expect(html.indexOf('import-draft-warnings"')).toBeLessThan(html.indexOf('>Name<'));
  });

  it('are named on the badge itself, in its tooltip', () => {
    expect(importWarningsBadge([])).toBeNull();
    expect(importWarningsBadge(['one'])!.label).toBe('1 warning');
    const badge = importWarningsBadge(notes)!;
    expect(badge.label).toBe('2 warnings');
    expect(badge.title).toBe(`2 warnings, listed under Review details:\n- ${notes[0]}\n- ${notes[1]}`);
    const html = renderToStaticMarkup(<ImportWarningsPill warnings={notes} t={themes.paper} />);
    expect(html).toContain('data-testid="import-draft-warnings-badge"');
    expect(html).toContain('title="2 warnings, listed under Review details:');
    expect(html).toContain('SHIP_YEAR is 1997');
    expect(renderToStaticMarkup(<ImportWarningsPill warnings={[]} t={themes.paper} />)).toBe('');
  });
});

describe("an import's source, reopened from Import history (run 2, bug 14)", () => {
  it('says an uploaded file was uploaded, and names it, whatever the form was left on', () => {
    const uploaded = { inputMode: 'upload' as const, inputPath: 'net-revenue-by-nation-1997.pbix', sourceFiles: ['net-revenue-by-nation-1997.pbix#Page 1/Total net revenue, 1997'] };
    expect(importSourceSummary({ session: uploaded, mode: 'paste' }).text).toBe('Uploaded files · net-revenue-by-nation-1997.pbix');
    const html = renderToStaticMarkup(<ImportSourceButton summary={importSourceSummary({ session: uploaded, mode: 'paste' })} onClick={() => {}} t={themes.paper} />);
    expect(text(html)).toBe('Uploaded files · net-revenue-by-nation-1997.pbix');
    expect(html).not.toContain('Pasted SQL');
  });

  it('names the files of an import kept before uploads were named, from what it read', () => {
    const older = { inputMode: 'upload' as const, inputPath: '1 uploaded file(s)', sourceFiles: ['net-revenue-by-nation-1997.pbix#Page 1/Net revenue by nation, 1997', 'net-revenue-by-nation-1997.pbix#Page 1/Total net revenue, 1997'] };
    expect(importSourceSummary({ session: older, mode: 'paste' }).text).toBe('Uploaded files · net-revenue-by-nation-1997.pbix');
    // With nothing read, the count is all there is.
    expect(importSourceSummary({ session: { ...older, sourceFiles: [] }, mode: 'paste' }).text).toBe('Uploaded files · 1 uploaded file(s)');
  });

  it('says pasted SQL and a local path as they were', () => {
    expect(importSourceSummary({ session: { inputMode: 'paste', inputPath: 'pasted SQL', sourceFiles: ['pasted.sql'] }, mode: 'upload' }).text).toBe('Pasted SQL');
    expect(importSourceSummary({ session: { inputMode: 'path', inputPath: 'queries', sourceFiles: [] }, mode: 'paste' }).text).toBe('Local path · queries');
    // Before an import is made, the form's own source.
    expect(importSourceSummary({ session: null, mode: 'upload', uploadCount: 2 }).text).toBe('Uploaded files · 2 file(s)');
  });
});
