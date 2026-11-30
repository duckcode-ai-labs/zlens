import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImportCandidateDetail, ReuseNotice } from './BlockStudio';
import { themes } from '../../themes/notebook-theme';

/**
 * Bug 13 (Power BI run 2, 30 Nov 2026): on a REUSE RECOMMENDED draft, "Reuse existing" was a disabled Save button,
 * so clicking it did nothing. It now reuses the saved query and says so.
 */
const noop = async () => {};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

const recommended = {
  id: 'c1',
  name: 'Net Revenue By Nation',
  domain: 'tpch',
  owner: 'DATA_LEAD',
  description: 'Sum of NET_REVENUE by NATION.',
  tags: [],
  sql: 'select 1',
  dqlSource: 'block "Net Revenue By Nation" {\n  type = "custom"\n  query = """select 1"""\n}',
  sourcePath: 'net-revenue-by-nation-1997.pbix#Page 1/Net revenue by Nation',
  confidence: 0.78,
  reviewStatus: 'review',
  lineage: { sourceTables: [], parameters: [], warnings: [], statementIndex: 1, totalStatements: 1 },
  recommendedAction: 'reuse_existing',
  similarityMatches: [{ kind: 'business_duplicate', name: 'tpch::block::Net Revenue By Nation', source: 'domains/tpch/blocks/net-revenue-by-nation.dql', score: 0.9, reason: 'same shape', recommendedAction: 'reuse_existing' }],
  draftSave: { status: 'skipped', reason: 'Reuse recommended.' },
  parameterDecisions: [],
  filterBindings: [],
};

const detail = (candidate: Record<string, unknown>, onReuse?: typeof noop) => renderToStaticMarkup(
  <ImportCandidateDetail
    session={{ id: 's1', candidates: [candidate] } as never}
    candidate={candidate as never}
    loading={false}
    onCandidateUpdated={() => {}}
    onRun={noop}
    onSave={noop}
    {...(onReuse ? { onReuse } : {})}
    onCertify={noop}
    onReject={noop}
    onReviewInEditor={() => {}}
    themeMode="light"
    t={themes.paper}
  />,
);

describe('Reuse existing', () => {
  it('is a button that can be clicked, and says which saved query already answers the SQL', () => {
    const html = detail(recommended, noop);
    const button = /<button[^>]*data-testid="import-reuse-existing"[^>]*>/.exec(html)?.[0] ?? '';
    expect(button).not.toContain('disabled');
    expect(text(html)).toContain('Net Revenue By Nation already answers this SQL. Reuse it instead of saving a duplicate.');
    expect(text(html)).not.toContain('Save draft');
  });

  it('once clicked, says the draft reuses it and nothing new was saved, with a way to open it', () => {
    const reused = { ...recommended, reusedQuery: { name: 'Net Revenue By Nation', path: 'domains/tpch/blocks/net-revenue-by-nation.dql', status: 'certified' as const } };
    const html = detail(reused, noop);
    expect(text(html)).toContain('Reusing Net Revenue By Nation (certified). No duplicate was saved.');
    expect(/<button[^>]*data-testid="import-reuse-existing"[^>]*>/.exec(html)?.[0]).toContain('disabled');
    expect(text(html)).toContain('reusing');
    const notice = renderToStaticMarkup(<ReuseNotice candidate={reused} onOpen={() => {}} t={themes.paper} />);
    expect(text(notice)).toContain('Open Net Revenue By Nation');
  });
});
