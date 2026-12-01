import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImportMetricDraftsSection } from './BlockStudio';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { ComparisonResult, compareFormFor, comparePanelKey, comparisonVerdictLine, emptyCompareForm, pairOfferWords, ReportComparePanel, screenWords, shownValue, suggestedPairs, withColumnPair } from './ReportComparePanel';
import { SavedQueryReportCheck } from './SavedQueryReportCheck';
import { themes } from '../../themes/notebook-theme';
import type { ImportMetricDrafts, ReportComparison } from '../../store/types';

const t = themes.light;

const comparison = (overrides: Partial<ReportComparison['comparison']> = {}): ReportComparison => ({
  id: 'cmp_1',
  report: 'Sales by Region',
  file: { name: 'Sales by Region.xlsx', sha256: 'x', rows: 3 },
  comparedAt: '2026-10-31T10:00:00.000Z',
  mapping: { Region: 'the dimension region', 'Total Sales': 'the metric total_sales' },
  filters: { stated: ['ordered_at >= 2026-01-01'], waived: [], seen: ['ordered_at >= 2026-01-01'] },
  comparison: {
    verdict: 'differs',
    rows: { inFile: 3, inBoth: 3, onlyInFile: 0, onlyInZLens: 1, emptySetAside: 0, totalsSetAside: 1 },
    values: { compared: 3, equal: 2 },
    numbers: [{ column: 'Total Sales', name: 'total_sales', precision: 'the full value' }],
    differences: [{ key: ['West'], column: 'Total Sales', old: '200.004', zlens: 200 }],
    onlyInFile: [],
    onlyInZLens: [['Central']],
    missing: [],
    reasons: ['No filter was stated. Use --filter or --waive.'],
    notes: [],
    ...overrides,
  },
});

const result = (input: ReportComparison, recording: 'with-compare' | 'separate' | 'refused' | null, recorded = false) => renderToStaticMarkup(
  <ComparisonResult result={input} recording={recording} recorded={recorded} onRecord={vi.fn()} primaryButton={{}} t={t} />,
);

describe('reading a comparison on the screen', () => {
  it('says the verdict, the filters, each difference and the rows on one side', () => {
    const html = result(comparison(), 'with-compare', true);
    // A row only ZLens has is said in the verdict line, as on the record.
    expect(html).toContain('Differs: 1 of 3 values (row West, Total Sales). 3 of 3 rows found, 1 more in ZLens, with ordered_at &gt;= 2026-01-01.');
    expect(html).toContain('200.004');
    expect(html).toContain('Only in ZLens: Central');
    expect(html).toContain('1 total row set aside.');
    expect(html).toContain('Recorded beside each metric it compared. Approving a draft shows this result.');
  });

  it('says a saved query\'s result is recorded for the query, and shows on its receipt when certified', () => {
    const html = result({ ...comparison({ verdict: 'matches' }), target: { kind: 'query', name: 'warriors_regular_season_wins_2014_2018' } }, 'with-compare', true);
    expect(html).toContain('Recorded for the saved query warriors_regular_season_wins_2014_2018. When you certify it, its receipt shows this result.');
    expect(html).not.toContain('Recorded beside Sales by Region');
  });

  it('says which column it matched rows on, when it chose one', () => {
    const html = result(comparison({ verdict: 'matches', notes: ['Rows were matched on SEASON: no two rows share a value there. If another column says which row is which, name it with --key.'] }), 'with-compare', true);
    expect(html).toContain('If another column says which row is which, name it under More options, in Keys.');
    expect(screenWords('With no keys it must have one row, the total. If a column says which row is which, name it with --key.')).toBe('With no keys it must have one row, the total. If a column says which row is which, name it under More options, in Keys.');
  });

  it('names the fields of this panel, not the flags of the terminal', () => {
    expect(result(comparison(), null)).toContain('Use Filters or Waived filters.');
    expect(screenWords('Use --map, --key, --ignore, --file-rows, --dates dmy or --query.')).toBe("Use Column names, Keys, Ignore, Only the file's rows, Dates day first or a saved query.");
    expect(screenWords('Net revenue was not compared. The saved query\'s total_net_revenue may be the same number: map it with --map "Net revenue=total_net_revenue".'))
      .toBe('Net revenue was not compared. The saved query\'s total_net_revenue may be the same number: write "Net revenue=total_net_revenue" in Column names, under More options.');
  });

  it('offers recording as a second step on a server, and says why not when it is refused', () => {
    expect(result(comparison(), 'separate')).toContain('Record this result');
    const refused = result(comparison(), 'refused');
    expect(refused).toContain('this result is yours and is not recorded');
    expect(refused).not.toContain('Record this result');
    expect(result(comparison(), 'with-compare')).not.toContain('Record this result');
  });

  it('shows an old report\'s raw float like the ZLens column, and a printed cell as printed', () => {
    // A Power BI .xlsx holds 1362123458.1901999 for 1,362,123,458.19.
    const html = result(comparison({ differences: [{ key: ['FRANCE'], column: 'Net revenue', old: '1362123458.1901999', zlens: 1427069103.68 }] }), null);
    expect(html).toContain('1,362,123,458.1902');
    expect(html).toContain('1,427,069,103.68');
    expect(html).not.toContain('1362123458.1901999');
    expect(shownValue('$20.25')).toBe('$20.25');
    expect(shownValue('14.9%')).toBe('14.9%');
    expect(shownValue('')).toBe('(empty)');
    expect(shownValue(null)).toBe('(empty)');
  });

  it('names the waiver that answers a filter the export shows, in this panel\'s words', () => {
    const html = result(comparison({ verdict: 'not-proven', differences: [], missing: ['Nobody stated or waived the filter SHIP_YEAR is 1997. Waive it with --waive "SHIP_YEAR: reason".'] }), null);
    expect(html).toContain('Nobody stated or waived the filter SHIP_YEAR is 1997. To waive it, write &quot;SHIP_YEAR: reason&quot; in Waived filters.');
  });

  it('shows only so many differences, and says how many more', () => {
    const differences = Array.from({ length: 53 }, (_, index) => ({ key: [`Row ${index}`], column: 'Total Sales', old: '1', zlens: 2 }));
    const html = result(comparison({ differences }), null);
    expect(html).toContain('Row 49');
    expect(html).not.toContain('Row 50');
    expect(html).toContain('…and 3 more.');
  });
});

describe('metric drafts beside their comparison', () => {
  const item = (metric: string, extra: Partial<ImportMetricDrafts['items'][number]> = {}): ImportMetricDrafts['items'][number] => ({
    calculation: metric, formula: 'SUM(x)', language: 'tableau', sourcePath: 'a.twb', kind: 'simple', outcome: 'drafted', metric, path: `semantic-layer/metrics/_drafts/sales/${metric}.yaml`, value: 1, notes: [], ...extra,
  });
  const section = (items: ImportMetricDrafts['items']) => renderToStaticMarkup(
    <ImportMetricDraftsSection
      record={{ importId: 'i1', domain: 'sales', ranAt: '2026-10-31', written: true, checked: true, items, dimensions: [] }}
      done={{}}
      busy={null}
      message={null}
      onApprove={vi.fn()}
      onApproveAll={vi.fn()}
      onDiscard={vi.fn()}
      onCompared={vi.fn()}
      t={t}
    />,
  );

  it('shows each verdict, its words, and when the draft has changed since', () => {
    const html = section([
      item('total_sales', { match: { verdict: 'matches', words: 'Matches Sales by Region, 2026-10-31: 4 of 4 values', changed: false } }),
      item('orders', { match: { verdict: 'not-proven', words: 'Not proven against Sales by Region', changed: true } }),
    ]);
    expect(html).toContain('Matches Sales by Region, 2026-10-31: 4 of 4 values');
    expect(html).toContain('Not proven');
    expect(html).toContain('Changed since compared');
    expect(html).toContain('Compare with the old report');
  });

  it('counts Approve all as the server does, whatever the parts look like here', () => {
    const html = section([
      item('a'),
      item('b'),
      item('c', { heldBack: true, match: { verdict: 'differs', words: 'Differs from Sales', changed: false } }),
      item('ratio', { parts: ['d'], heldBack: true }),
      item('stale', { parts: ['c'] }),
    ]);
    expect(html).toContain('Approve all that ran (3)');
    expect(html).toContain('2 left out of Approve all');
  });
});

describe('V2: the verdict line says what differs, then what was found', () => {
  const base = { ...comparison().comparison, rows: { ...comparison().comparison.rows, onlyInZLens: 0 }, onlyInZLens: [] };
  it('names the one value that differs and says every row was found', () => {
    const differs = { ...base, rows: { ...base.rows, inFile: 5, inBoth: 5 }, values: { compared: 5, equal: 4 }, differences: [{ key: ['FRANCE'], column: 'Order revenue', old: '10', zlens: 11 }] };
    expect(comparisonVerdictLine(differs)).toBe('Differs: 1 of 5 values (row FRANCE, Order revenue). 5 of 5 rows found.');
    // Never "5 of 5 rows, 4 of 5 values", which reads as if every row differed.
    expect(comparisonVerdictLine(differs)).not.toMatch(/^Differs: 5 of 5 rows/);
  });

  it('counts several differences without naming one, and keeps the stated filters', () => {
    const differs = { ...base, rows: { ...base.rows, inFile: 5, inBoth: 5 }, values: { compared: 10, equal: 7 }, differences: [] };
    expect(comparisonVerdictLine(differs, ['region = EU'])).toBe('Differs: 3 of 10 values. 5 of 5 rows found, with region = EU.');
  });

  it('says rows were missing when every value found matches', () => {
    const missing = { ...base, rows: { ...base.rows, inFile: 5, inBoth: 4 }, values: { compared: 4, equal: 4 }, differences: [] };
    expect(comparisonVerdictLine(missing)).toBe('Differs: 4 of 5 rows found; all 4 values in them match.');
  });

  it('a match says every value', () => {
    const matches = { ...base, verdict: 'matches' as const, rows: { ...base.rows, inFile: 5, inBoth: 5 }, values: { compared: 5, equal: 5 }, differences: [] };
    expect(comparisonVerdictLine(matches)).toBe('Matches: 5 of 5 rows, every value.');
    expect(comparisonVerdictLine({ ...matches, rows: { ...matches.rows, inFile: 1, inBoth: 1 }, values: { compared: 1, equal: 1 } })).toBe('Matches: 1 of 1 row, every value.');
  });

  it('says rows only ZLens has, so a Differs with every value equal never reads as a match', () => {
    const extra = { ...base, rows: { ...base.rows, inFile: 5, inBoth: 5, onlyInZLens: 2 }, values: { compared: 5, equal: 5 }, differences: [] };
    expect(comparisonVerdictLine(extra)).toBe('Differs: 5 of 5 rows found, 2 more in ZLens; all 5 values in them match.');
  });

  it('names the total when the difference is in it', () => {
    const total = { ...base, rows: { ...base.rows, inFile: 1, inBoth: 1 }, values: { compared: 1, equal: 0 }, differences: [{ key: [], column: 'Revenue', old: '1', zlens: 2 }] };
    expect(comparisonVerdictLine(total)).toBe('Differs: 1 of 1 value (the total, Revenue). 1 of 1 row found.');
  });
});

/** The elements a component returns, depth first (a function component with no hooks can be called as one). */
function elementsOf(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (!isValidElement(node)) return [];
  const props = node.props as { children?: ReactNode };
  return [node, ...elementsOf(props.children)];
}

describe('V18 p8: the compare box belongs to one saved query', () => {
  const nation = { name: 'Net revenue by nation, 1997', path: 'blocks/revenue/net_revenue_by_nation_1997.dql' };
  const total = { name: 'Total net revenue, 1997', path: 'blocks/revenue/total_net_revenue_1997.dql' };

  it('switching queries gives the other query an empty box: no file, pair, options or result carried over', () => {
    const differs = { ...comparison(), target: { kind: 'query' as const, name: 'Which nations had the most net revenue by order date in 1997' } };
    const filled = {
      ...emptyCompareForm(comparePanelKey(nation.name, nation.path)),
      file: { name: 'powerbi-export-bar-chart.xlsx' } as File,
      names: 'Sum of NET_REVENUE=Net revenue',
      waived: 'SHIP_YEAR: kept by the query',
      tolerance: '0.5%',
      fileRows: true,
      moreOpen: true,
      result: differs,
      recording: 'with-compare' as const,
      recorded: true,
    };
    // The same query keeps what it holds.
    expect(compareFormFor(filled, comparePanelKey(nation.name, nation.path))).toBe(filled);
    // Another query (Total, then the nation query's own file under another name) starts empty.
    const other = compareFormFor(filled, comparePanelKey(total.name, total.path));
    expect(other).toEqual(emptyCompareForm(comparePanelKey(total.name, total.path)));
    expect(other.file).toBeNull();
    expect(other.names).toBe('');
    expect(other.result).toBeNull();
    expect(comparePanelKey(nation.name, 'blocks/other/net_revenue_by_nation_1997.dql')).not.toBe(comparePanelKey(nation.name, nation.path));
  });

  it('gives each saved query\'s page its own box (keyed by the query), with only its own last stored comparison', () => {
    const page = (query: typeof nation, words: string) => elementsOf(SavedQueryReportCheck({
      name: query.name, path: query.path, certified: true, status: { match: { verdict: 'matches', words, report: 'x', comparedAt: '2026-11-30T20:00:00Z' } }, onRecorded: vi.fn(), primaryButton: {}, t,
    }));
    const panelOf = (elements: ReactElement[]) => elements.find((element) => element.type === ReportComparePanel)!;
    const first = page(nation, 'Matches x · every value compared (25 of 25 at the full value, 2026-11-30)');
    const second = page(total, 'Matches card · every value compared (1 of 1 at the full value, 2026-11-30)');
    expect(panelOf(first).key).toBe(comparePanelKey(nation.name, nation.path));
    expect(panelOf(second).key).toBe(comparePanelKey(total.name, total.path));
    expect(panelOf(first).key).not.toBe(panelOf(second).key);
    expect(renderToStaticMarkup(<>{page(total, 'Matches card · every value compared (1 of 1 at the full value, 2026-11-30)')[0]}</>)).toContain('Last compared: Matches card');
  });
});

describe('V18 p8: a suggested column pair is one click', () => {
  const summarized = (verdict: 'not-proven' | 'matches' = 'not-proven'): ReportComparison => ({
    ...comparison({
      verdict,
      missing: verdict === 'matches' ? [] : ['Sum of NET_REVENUE was not compared. The saved query\'s Net revenue may be the same number: map it with --map "Sum of NET_REVENUE=Net revenue".'],
      differences: [],
      reasons: [],
    }),
    target: { kind: 'query', name: 'Net revenue by nation, 1997' },
    suggestedMap: { 'Sum of NET_REVENUE': 'Net revenue' },
  });

  it('offers the pair as a button that names both columns, and the message stops at the suggestion', () => {
    const html = renderToStaticMarkup(<ComparisonResult result={summarized()} recording="with-compare" recorded onRecord={vi.fn()} onUsePair={vi.fn()} primaryButton={{}} t={t} />);
    expect(html).toContain('data-testid="compare-suggested-pair"');
    expect(html).toContain('Compare Sum of NET_REVENUE with Net revenue');
    expect(html).toContain('The saved query&#x27;s Net revenue may be the same number.');
    expect(html).not.toContain('in Column names, under More options');
    expect(suggestedPairs(summarized())).toEqual([{ header: 'Sum of NET_REVENUE', column: 'Net revenue', label: 'Compare Sum of NET_REVENUE with Net revenue' }]);
  });

  it('never pairs on its own: no button once it matches, or where nobody can press it', () => {
    expect(suggestedPairs(summarized('matches'))).toEqual([]);
    const passive = renderToStaticMarkup(<ComparisonResult result={summarized()} recording="with-compare" recorded onRecord={vi.fn()} primaryButton={{}} t={t} />);
    expect(passive).not.toContain('compare-suggested-pair');
    expect(passive).toContain('write &quot;Sum of NET_REVENUE=Net revenue&quot; in Column names, under More options');
  });

  it('writes the pair in Column names, once, keeping the others, so it is seen', () => {
    expect(withColumnPair('', 'Sum of NET_REVENUE', 'Net revenue')).toBe('Sum of NET_REVENUE=Net revenue');
    expect(withColumnPair('Nation=NATION\nSum of NET_REVENUE=old', 'Sum of NET_REVENUE', 'Net revenue')).toBe('Nation=NATION\nSum of NET_REVENUE=Net revenue');
    expect(pairOfferWords('Net revenue was not compared. The saved query\'s total may be the same number: map it with --map "Net revenue=total".')).toBe('Net revenue was not compared. The saved query\'s total may be the same number.');
  });
});
