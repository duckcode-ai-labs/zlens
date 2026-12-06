import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { themes } from '../../themes/notebook-theme';
import type * as ActionsModule from './BreakdownTrustActions';
import type * as ReportModule from './InvestigationReport';
import type * as ViewModule from './investigation-view';
import { analysisOf, bylineDate, signedByline } from './analysis-line-view';

let actions: typeof ActionsModule;
let reportModule: typeof ReportModule;
let view: typeof ViewModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost', pathname: '/' } });
  actions = await import('./BreakdownTrustActions');
  reportModule = await import('./InvestigationReport');
  view = await import('./investigation-view');
});

const t = Object.values(themes)[0]!;
const CATEGORY = { ref: 'dimension:orders.category', label: 'Category' };
const LOCATION = { ref: 'dimension:orders.location', label: 'Location' };
const base = {
  version: 1,
  line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' },
  trust: 'governed',
  checks: [],
  dimensions: [CATEGORY, LOCATION],
  certifiedChecks: [
    { id: 'certified_number', passed: true, text: 'Revenue for August 2025 and July 2025 is exactly the certified saved query monthly_revenue (gross_revenue).' },
    { id: 'adds_up_to_certified', passed: true, text: "Every breakdown's parts add up to the certified total exactly, in both periods." },
    { id: 'recipe_approved', passed: false, text: 'No one has approved a breakdown recipe for Revenue yet.' },
  ],
  recipe: { state: 'none', dimensions: [CATEGORY, LOCATION] },
};
const render = (analysis: Record<string, unknown>) => renderToStaticMarkup(createElement(actions.BreakdownTrustActions, { analysis: analysisOf({ analysis })!, runId: 'run-1', metricLabel: 'Revenue', t }));

describe('approve the recipe, sign the finding (the app for Snowflake only)', () => {
  it('offers the two actions in plain words, and says why the answer is not Certified yet', () => {
    const html = render(base);
    expect(html).toContain('Not Certified yet: </span>No one has approved a breakdown recipe for Revenue yet.');
    expect(html).toContain('Approve this breakdown recipe');
    expect(html).toContain('Sign this finding');
  });

  it('shows who approved the recipe, and who signed the finding with the reason in their own words', () => {
    const html = render({
      ...base,
      trust: 'certified',
      certifiedChecks: base.certifiedChecks.map((check) => ({ ...check, passed: true })),
      recipe: { state: 'certified', dimensions: [CATEGORY, LOCATION], by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z' },
      signedFinding: { by: 'DATA_LEAD', at: '2026-12-03T11:00:00.000Z', reason: 'We lost the Acme renewal.', figuresMatch: true },
    });
    expect(html).toContain('Certified breakdown. </span>');
    // A Certified answer's reasons already say who approved the recipe: it is not said twice.
    expect(html).not.toContain('Recipe approved by');
    expect(html).toContain('Reason added by DATA_LEAD, 3 Dec 2026</span>: <q>We lost the Acme renewal.</q>');
    expect(html).not.toContain('Approve this breakdown recipe');
    expect(html).not.toContain('Sign this finding');
  });

  it('says who approved the recipe on an answer that is not Certified for another reason', () => {
    const html = render({ ...base, certifiedChecks: [{ ...base.certifiedChecks[0], passed: false, text: 'Revenue is not a certified number here.' }], recipe: { state: 'certified', dimensions: [CATEGORY, LOCATION], by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z' } });
    expect(html).toContain('Not Certified yet: </span>Revenue is not a certified number here.');
    expect(html).toContain('Recipe approved by DATA_LEAD, 3 Dec 2026: Revenue by Category, Location, compared with the period before and a year earlier.');
  });

  it('says "Changed since certified" when the approved recipe was edited, and offers to approve it again', () => {
    const html = render({ ...base, recipe: { state: 'changed', dimensions: [CATEGORY], by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z' } });
    expect(html).toContain('Changed since certified');
    expect(html).toContain('Approve again');
  });

  it('writes the byline the contract asks for', () => {
    expect(signedByline({ by: 'DATA_LEAD', at: '2026-12-03T11:00:00.000Z', reason: 'x', figuresMatch: true })).toBe('Reason added by DATA_LEAD, 3 Dec 2026');
    expect(signedByline({ by: 'DATA_LEAD', byName: 'Dana Lead', at: '2026-12-03T11:00:00.000Z', figuresMatch: true })).toBe('Signed by Dana Lead, 3 Dec 2026');
  });

  it('shows nothing on a report without an analysis (every laptop), or without the answer it belongs to', () => {
    const investigation = {
      version: 1, question: 'q', status: 'answered',
      frame: { reading: 'r', lane: 'governed', windowBasis: 'stated', metric: { ref: 'metric:orders.revenue', label: 'Revenue' }, windows: { current: { label: 'August 2025' }, prior: { label: 'July 2025' }, yearAgo: { label: 'August 2024' } } },
      headline: { text: 'Revenue fell.', metric: { ref: 'metric:orders.revenue', label: 'Revenue' }, current: { value: '850', formatted: '850.00' }, prior: { value: '1000', formatted: '1000.00' }, verdict: 'change', queryIds: [] },
      drivers: [], ruledOut: [], inconclusive: [], notInvestigated: [], caveats: [], confidence: { level: 'high', reasons: [] }, queries: [], text: '',
    };
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const laptop = renderToStaticMarkup(createElement(reportModule.InvestigationReport, { report, t, themeMode: 'light', runId: 'run-1' }));
    expect(laptop).not.toContain('breakdown-trust-actions');
    const noRun = renderToStaticMarkup(createElement(reportModule.InvestigationReport, { report, t, themeMode: 'light', analysis: analysisOf({ analysis: base }) }));
    expect(noRun).not.toContain('breakdown-trust-actions');
    const app = renderToStaticMarkup(createElement(reportModule.InvestigationReport, { report, t, themeMode: 'light', analysis: analysisOf({ analysis: base }), runId: 'run-1' }));
    expect(app).toContain('breakdown-trust-actions');
  });
});

describe('after approving here', () => {
  it('drops the reason the approval answered, and keeps the others', () => {
    const checks = [
      { id: 'certified_number', passed: false, text: 'Revenue is not a certified number here.' },
      { id: 'adds_up_to_certified', passed: true, text: 'x' },
      { id: 'recipe_approved', passed: false, text: 'No one has approved a breakdown recipe for Revenue yet.' },
    ];
    expect(actions.reasonsNotCertified(checks, false).map((check) => check.id)).toEqual(['certified_number', 'recipe_approved']);
    expect(actions.reasonsNotCertified(checks, true).map((check) => check.id)).toEqual(['certified_number']);
  });
});

describe('Snowflake test 1: an approval after a reload, and its date (B3, B4)', () => {
  it('B3: a stored answer whose recipe was approved from it shows the approval, not "Approve" and the reason it lacked', () => {
    // What the server now keeps on the stored answer when a person approves from it (one of its two dimensions).
    const html = render({ ...base, recipe: { state: 'certified', dimensions: [CATEGORY], by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z', approvedHere: true } });
    expect(html).toContain('Recipe approved by DATA_LEAD, 3 Dec 2026: Revenue by Category, compared with the period before and a year earlier. The next answer about Revenue uses this recipe.');
    expect(html).not.toContain('No one has approved a breakdown recipe');
    expect(html).not.toContain('Approve this breakdown recipe');
  });

  it('B4: the date is the reader\'s own day, not the UTC one', () => {
    // 18:03 on 5 Dec 2026 in Chicago is 00:03 on 6 Dec in UTC.
    expect(bylineDate('2026-12-06T00:03:00.000Z', 'America/Chicago')).toBe('5 Dec 2026');
    expect(bylineDate('2026-12-06T00:03:00.000Z', 'Asia/Tokyo')).toBe('6 Dec 2026');
  });
});

