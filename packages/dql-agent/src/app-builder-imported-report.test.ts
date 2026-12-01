import { describe, expect, it, vi } from 'vitest';
import { planAppBuildBrief, plannedComponentCoversRequirement } from './app-builder-orchestrator.js';
import { asIsResultShape } from './app-builder-result-shape.js';
import { importOriginNamedInRequest, importOriginWords } from './app-builder-source-match.js';
import type { AppSourceCatalogRecord, ImportedReportVisual } from './app-source-catalog.js';

/**
 * New-user test V18 p8, item 4: Describe with AI for "the same numbers as the Power BI report" picked 0 of the 3
 * certified queries drafted from that .pbix; added by hand, the plan drew Bar tiles of one-number queries ("no
 * number column") and every pick's "Why" quoted the nation query.
 */
const PBIX = { kind: 'powerbi-project', path: 'reports/net-revenue-by-nation-1997.pbix#Page 1' };

function savedQuery(
  id: string,
  title: string,
  outputs: string[],
  measures: string[],
  importedFrom: AppSourceCatalogRecord['importedFrom'] | null = PBIX,
): AppSourceCatalogRecord {
  return {
    sourceId: `app:block:revenue:${id}`,
    qualifiedIdentity: `revenue::block::${title}::${id}`,
    sourceRevision: `sha256:${id}`,
    snapshotId: 'snapshot-1',
    kind: 'block',
    lifecycle: 'certified',
    trust: 'certified',
    executable: true,
    name: title,
    title,
    description: `${title}, drafted from its Power BI visual.`,
    domain: 'revenue',
    sourcePath: `blocks/revenue/${id}.dql`,
    executionRef: `blocks/revenue/${id}.dql`,
    // The report's name as a tag: every query shares its words ("net revenue by nation 1997").
    tags: ['net-revenue-by-nation-1997'],
    capabilities: { measures, dimensions: [], outputs, filters: ['ship_year'], allowedVisualizations: [], parameters: [] },
    eligibility: { discoverable: true, localPreview: true, projectPublish: true, reasonCodes: [] },
    reasons: [],
    ...(importedFrom ? { importedFrom } : {}),
  };
}

const nation = savedQuery('nation', 'Net revenue by nation, 1997', ['Nation', 'Net revenue'], ['Net revenue']);
const total = savedQuery('total', 'Total net revenue, 1997', ['Total net revenue'], ['Total net revenue']);
const lineItems = savedQuery('line-items', 'Line items shipped, 1997', ['Line items shipped'], ['Line items shipped']);
const orderYear = savedQuery('order-year', 'Which nations had the most net revenue by order date in 1997', ['NATION', 'NET_REVENUE'], ['NET_REVENUE'], null);
const reportQueries = [nation, total, lineItems];
const PROMPT = 'the same numbers as the Power BI report';

describe('import origin words', () => {
  it('names the report a query was drafted from', () => {
    expect(importOriginWords(PBIX)).toBe('the Power BI report net-revenue-by-nation-1997.pbix');
    expect(importOriginWords({ kind: 'tableau-workbook', path: 'Sales.twbx#Overview' })).toBe('the Tableau report Sales.twbx');
    expect(importOriginWords(undefined)).toBeUndefined();
  });

  it('matches a request that names the tool, the file, or the report', () => {
    expect(importOriginNamedInRequest(PROMPT, nation)).toBe(true);
    expect(importOriginNamedInRequest('match net-revenue-by-nation-1997', nation)).toBe(true);
    expect(importOriginNamedInRequest('the same numbers as the old report', nation)).toBe(true);
    expect(importOriginNamedInRequest('a weekly sales report', nation)).toBe(false);
    expect(importOriginNamedInRequest('the Tableau workbook', nation)).toBe(false);
    expect(importOriginNamedInRequest(PROMPT, orderYear)).toBe(false);
  });
});

describe('asIsResultShape', () => {
  it('reads a one-number query as a KPI and a nation-and-value query as a bar by Nation', () => {
    expect(asIsResultShape(total)).toEqual({ view: 'kpi', y: 'Total net revenue', oneRow: true });
    expect(asIsResultShape(savedQuery('two', 'Two numbers', ['Revenue', 'Orders'], ['Revenue', 'Orders']))).toEqual({ view: 'table', oneRow: true });
    expect(asIsResultShape(nation)).toEqual({ view: 'bar', x: 'Nation', y: 'Net revenue' });
    expect(asIsResultShape(savedQuery('by-year', 'Revenue by ship year', ['SHIP_YEAR', 'Net revenue'], ['Net revenue']))).toEqual({ view: 'line', x: 'SHIP_YEAR', y: 'Net revenue' });
    expect(asIsResultShape(savedQuery('rows', 'Rows', ['Nation', 'Region', 'Net revenue'], ['Net revenue']))).toEqual({ view: 'table' });
  });

  it('says nothing when the outputs are not the whole result', () => {
    expect(asIsResultShape({ capabilities: { ...nation.capabilities, outputs: [] } })).toBeUndefined();
    expect(asIsResultShape({ capabilities: { ...nation.capabilities, dimensions: ['REGION'] } })).toBeUndefined();
  });
});

describe('Describe with AI: "the same numbers as the Power BI report"', () => {
  it('picks every certified query drafted from that report when the AI picks none', async () => {
    const complete = vi.fn(async () => JSON.stringify({
      requirements: [{ id: 'r1', question: 'The same numbers as the Power BI report', role: 'evidence', required: true, measures: [], dimensions: [], filters: [] }],
      components: [],
      frame: { title: 'Power BI report match', goal: PROMPT },
    }));
    const brief = await planAppBuildBrief({
      prompt: PROMPT,
      candidates: [orderYear, ...reportQueries],
      requiredSourceIds: [],
      sourcePolicy: 'governed_only',
      complete,
    });
    // The planner was told where each query came from, and that it answers the request.
    const cards = JSON.parse(complete.mock.calls[0]![0].user).candidateCards as Array<Record<string, unknown>>;
    expect(cards.find((card) => card.sourceId === nation.sourceId)).toMatchObject({ importedFrom: 'the Power BI report net-revenue-by-nation-1997.pbix', answersPartOfRequest: true });
    expect(cards.find((card) => card.sourceId === orderYear.sourceId)).not.toHaveProperty('importedFrom');

    expect(brief.selectedSourceIds.sort()).toEqual(reportQueries.map((query) => query.sourceId).sort());
    const tile = (source: AppSourceCatalogRecord) => brief.components.find((component) => component.sourceId === source.sourceId)!;
    expect(tile(nation)).toMatchObject({ view: 'bar', axes: { x: 'Nation', y: 'Net revenue' }, requirementIds: ['r1'] });
    expect(tile(total)).toMatchObject({ view: 'kpi', role: 'kpi', axes: { y: 'Total net revenue' }, requirementIds: ['r1'] });
    expect(tile(lineItems)).toMatchObject({ view: 'kpi', axes: { y: 'Line items shipped' } });
    // Each reason names its own query.
    expect(tile(lineItems).rationale).toBe('“Line items shipped, 1997” is drafted from the Power BI report net-revenue-by-nation-1997.pbix · Certified saved query');
    expect(tile(total).rationale).toContain('“Total net revenue, 1997”');
    // And the request is covered by them, not listed as a gap.
    const requirement = brief.requirements.find((candidate) => candidate.id === 'r1')!;
    expect(plannedComponentCoversRequirement(tile(total), requirement, total)).toBe(true);
    expect(plannedComponentCoversRequirement(tile(total), requirement, orderYear)).toBe(false);
  });

  it('picks them without an AI too', async () => {
    const brief = await planAppBuildBrief({
      prompt: PROMPT,
      candidates: [orderYear, ...reportQueries],
      requiredSourceIds: [],
      sourcePolicy: 'governed_only',
    });
    expect(brief.selectedSourceIds).toEqual(expect.arrayContaining(reportQueries.map((query) => query.sourceId)));
    expect(brief.components.filter((component) => component.view === 'kpi').map((component) => component.sourceId).sort())
      .toEqual([lineItems.sourceId, total.sourceId].sort());
  });

  it('gives sources added by hand a KPI for one number, Nation by Net revenue, and a reason of their own', async () => {
    const brief = await planAppBuildBrief({
      prompt: PROMPT,
      candidates: reportQueries,
      requiredSourceIds: reportQueries.map((query) => query.sourceId),
      sourcePolicy: 'governed_only',
      complete: async () => JSON.stringify({
        requirements: [{ id: 'r1', question: 'Net revenue by nation, 1997', role: 'breakdown', required: true, measures: [], dimensions: [], filters: [] }],
        // What the V18 p8 plan proposed: a table of each, and bars of the one-number queries.
        components: [
          { id: 'c1', title: 'Net revenue by nation, 1997', sourceId: nation.sourceId, requirementIds: ['r1'], role: 'detail', view: 'table', rationale: 'Nation table' },
          { id: 'c2', title: 'Line items shipped, 1997', sourceId: lineItems.sourceId, requirementIds: [], role: 'detail', view: 'table', rationale: 'Line items table' },
          { id: 'c3', title: 'Total net revenue, 1997', sourceId: total.sourceId, requirementIds: [], role: 'detail', view: 'table', rationale: 'Total table' },
          { id: 'c4', title: 'Line items shipped, 1997', sourceId: lineItems.sourceId, requirementIds: [], role: 'breakdown', view: 'bar', rationale: 'Line items bar' },
          { id: 'c5', title: 'Total net revenue, 1997', sourceId: total.sourceId, requirementIds: [], role: 'breakdown', view: 'bar', rationale: 'Total bar' },
          { id: 'c6', title: 'Net revenue by nation, 1997', sourceId: nation.sourceId, requirementIds: ['r1'], role: 'breakdown', view: 'bar', rationale: 'Nation bar' },
        ],
      }),
    });
    const views = brief.components.map((component) => [component.sourceId, component.view]);
    // One KPI per one-number query, never a bar of it; the nation query keeps its table and its bar.
    expect(views).toEqual([
      [nation.sourceId, 'table'],
      [lineItems.sourceId, 'kpi'],
      [total.sourceId, 'kpi'],
      [nation.sourceId, 'bar'],
    ]);
    expect(brief.components.find((component) => component.view === 'bar')?.axes).toEqual({ x: 'Nation', y: 'Net revenue' });
  });

  it('never gives an added source another query\'s question as its reason', async () => {
    // Added by hand from anywhere: the reason comes from each query's own words.
    const added = reportQueries.map(({ importedFrom: _importedFrom, ...query }) => query);
    const brief = await planAppBuildBrief({
      prompt: 'Net revenue by nation, 1997',
      candidates: added,
      requiredSourceIds: added.map((query) => query.sourceId),
      sourcePolicy: 'governed_only',
      complete: async () => JSON.stringify({
        requirements: [{ id: 'r1', question: 'Net revenue by nation, 1997', role: 'breakdown', required: true, measures: [], dimensions: [], filters: [] }],
        components: [],
      }),
    });
    const reason = (source: AppSourceCatalogRecord) => brief.components.find((component) => component.sourceId === source.sourceId)!.rationale;
    expect(reason(nation)).toBe('You added “Net revenue by nation, 1997”, and it answers “Net revenue by nation, 1997” · Certified saved query');
    expect(reason(lineItems)).toBe('You added “Line items shipped, 1997” · Certified saved query');
    expect(reason(total)).toBe('You added “Total net revenue, 1997” · Certified saved query');
  });
});

/**
 * New-user test V18 p9, item 4: Describe with AI picked the 3 certified Power BI queries and made the two single
 * numbers KPIs, but showed the nation query, a bar chart and a table in the report, as one Table.
 */
describe('Describe with AI follows the report\'s own visuals (V18 p9)', () => {
  const ORIGIN = { ...PBIX, importId: 'imp_pbix' };
  const withVisuals = (source: AppSourceCatalogRecord, visuals: ImportedReportVisual[]): AppSourceCatalogRecord => ({
    ...source,
    importedFrom: { ...ORIGIN, visuals },
  });
  // The demo .pbix page: the bar chart and the table share the nation query (M7); one card per single number.
  const nationFromReport = withVisuals(nation, [
    { title: 'Net revenue by Nation', kind: 'table', x: 'Nation', y: 'Net revenue', order: 1 },
    { title: 'Net revenue by nation, 1997', kind: 'bar', x: 'Nation', y: 'Net revenue', order: 0, style: { units: 'millions', decimals: 1, labels: 'all' } },
  ]);
  const totalFromReport = withVisuals(total, [{ title: 'Total net revenue, 1997', kind: 'kpi', y: 'Total net revenue', order: 2 }]);
  const lineItemsFromReport = withVisuals(lineItems, [{ title: 'Line items shipped, 1997', kind: 'kpi', y: 'Line items shipped', order: 3 }]);
  const fromReport = [nationFromReport, totalFromReport, lineItemsFromReport];
  // What the V18 p9 plan proposed: two KPIs and a table of the nation query.
  const p9Plan = async () => JSON.stringify({
    requirements: [{ id: 'r1', question: 'The same numbers as the Power BI report', role: 'evidence', required: true, measures: [], dimensions: [], filters: [] }],
    components: [
      { id: 'c1', title: 'Total net revenue, 1997', sourceId: total.sourceId, requirementIds: ['r1'], role: 'kpi', view: 'kpi', rationale: 'Total' },
      { id: 'c2', title: 'Line items shipped, 1997', sourceId: lineItems.sourceId, requirementIds: ['r1'], role: 'kpi', view: 'kpi', rationale: 'Line items' },
      { id: 'c3', title: 'Net revenue by nation, 1997', sourceId: nation.sourceId, requirementIds: ['r1'], role: 'detail', view: 'table', rationale: 'Nations' },
    ],
    pages: [{ id: 'overview', title: 'Overview', componentIds: ['c1', 'c2', 'c3'] }],
  });

  it('gives each of the report\'s visuals its tile, in the report\'s order: the bar by Nation and Net revenue, the table, the cards', async () => {
    const brief = await planAppBuildBrief({ prompt: PROMPT, candidates: fromReport, requiredSourceIds: [], sourcePolicy: 'governed_only', complete: p9Plan });
    expect(brief.components.map((component) => [component.title, component.view])).toEqual([
      ['Net revenue by nation, 1997', 'bar'],
      ['Net revenue by Nation', 'table'],
      ['Total net revenue, 1997', 'kpi'],
      ['Line items shipped, 1997', 'kpi'],
    ]);
    const [bar, table, totalTile] = brief.components;
    // A Power BI bar chart's bars run across, with the report's label units.
    expect(bar).toMatchObject({ id: 'c3', sourceId: nation.sourceId, role: 'breakdown', axes: { x: 'Nation', y: 'Net revenue', orientation: 'horizontal' }, style: { units: 'millions', decimals: 1, labels: 'all' }, requirementIds: ['r1'] });
    expect(table).toMatchObject({ sourceId: nation.sourceId, role: 'breakdown', requirementIds: ['r1'] });
    expect(table!.axes).toBeUndefined();
    expect(totalTile).toMatchObject({ id: 'c1', role: 'kpi', axes: { y: 'Total net revenue' } });
    expect(bar!.rationale).toBe('“Net revenue by nation, 1997” is drafted from the Power BI report net-revenue-by-nation-1997.pbix, which shows it as a bar chart · Certified saved query');
    expect(table!.rationale).toContain('which shows it as a table “Net revenue by Nation”');
    // One page, in the report's order.
    expect(brief.pages).toHaveLength(1);
    expect(brief.pages[0]!.componentIds).toEqual(['c3', table!.id, 'c1', 'c2']);
    expect(new Set(brief.components.map((component) => component.id)).size).toBe(4);
    expect(brief.selectedSourceIds.sort()).toEqual(fromReport.map((source) => source.sourceId).sort());
  });

  it('keeps a report page\'s tiles on one page when the plan put the nation query on a page of details', async () => {
    const noPages = async () => JSON.stringify({ ...JSON.parse(await p9Plan()), pages: undefined });
    const brief = await planAppBuildBrief({ prompt: PROMPT, candidates: fromReport, requiredSourceIds: [], sourcePolicy: 'governed_only', complete: noPages });
    expect(brief.pages.map((page) => page.componentIds)).toEqual([['c3', 'c3-visual-2', 'c1', 'c2']]);
    expect(brief.pages[0]!.sections.flatMap((section) => section.componentIds).sort()).toEqual(['c1', 'c2', 'c3', 'c3-visual-2']);
  });

  it('follows them without an AI too, on one page', async () => {
    const brief = await planAppBuildBrief({ prompt: PROMPT, candidates: fromReport, requiredSourceIds: [], sourcePolicy: 'governed_only' });
    expect(brief.components.map((component) => [component.title, component.view])).toEqual([
      ['Net revenue by nation, 1997', 'bar'],
      ['Net revenue by Nation', 'table'],
      ['Total net revenue, 1997', 'kpi'],
      ['Line items shipped, 1997', 'kpi'],
    ]);
    expect(brief.pages.map((page) => page.componentIds.length)).toEqual([4]);
  });

  it('keeps the plan\'s tiles when the request names no report', async () => {
    const brief = await planAppBuildBrief({ prompt: 'Revenue for each nation in 1997, with the totals', candidates: fromReport, requiredSourceIds: fromReport.map((source) => source.sourceId), sourcePolicy: 'governed_only', complete: p9Plan });
    expect(brief.components.map((component) => [component.id, component.view])).toEqual([['c1', 'kpi'], ['c2', 'kpi'], ['c3', 'table']]);
  });

  it('keeps a one-number query a KPI and draws a chart only by columns the result has', async () => {
    const edited = withVisuals(savedQuery('nation-v2', 'Net revenue by nation, 1997', ['NATION_NAME', 'Revenue'], ['Revenue']), [
      { title: 'By nation', kind: 'column', x: 'Nation', y: 'Net revenue', order: 0 },
      { title: 'Revenue card', kind: 'kpi', y: 'Net revenue', order: 1 },
    ]);
    const shownAsBar = withVisuals(total, [{ title: 'Total as a bar', kind: 'bar', x: 'Nation', y: 'Total net revenue', order: 2 }]);
    const brief = await planAppBuildBrief({ prompt: PROMPT, candidates: [edited, shownAsBar], requiredSourceIds: [], sourcePolicy: 'governed_only' });
    expect(brief.components.map((component) => [component.title, component.view, component.axes])).toEqual([
      // Its columns renamed since the import: drawn by the result's own label and number, the card too.
      ['By nation', 'bar', { x: 'NATION_NAME', y: 'Revenue', orientation: 'vertical' }],
      ['Revenue card', 'bar', { x: 'NATION_NAME', y: 'Revenue' }],
      // One number is a KPI whatever the report drew.
      ['Total as a bar', 'kpi', { y: 'Total net revenue' }],
    ]);
  });
});
