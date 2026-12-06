import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { kpiRowsAreAverages, mergeDashboardTileChartConfig, normalizeDashboardChartType, summarizeDashboardKpiResult } from './dashboard-chart-config';
import { autoLayoutDashboardItems } from './dashboard-layout';
import { formatDashboardValue } from './dashboard-format';
import { isRepeatedResultStakeholderTile, isStakeholderHiddenReviewTile, prepareStakeholderItems, prepareStoryItems, stakeholderHiddenCounts, stakeholderHiddenNote } from './dashboard-presentation';
import { readerHiddenTiles } from '@zlens/core/apps/reader-view';
import { CHART_TYPE_OPTIONS } from '../output/ChartOutput';

async function dashboardHelpers() {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:3000' } });
  return import('./DashboardRenderer');
}

describe('Dashboard KPI display contract (UI-004)', () => {
  it('normalizes legacy field and documented valueField options to the KPI measure', () => {
    expect(mergeDashboardTileChartConfig({
      i: 'orders', x: 0, y: 0, w: 3, h: 2,
      title: 'Orders this month',
      viz: { type: 'kpi', options: { field: 'order_count' } },
    } as any, { chart: 'line', x: 'order_month', y: 'revenue' })).toMatchObject({
      chart: 'kpi',
      y: 'order_count',
    });

    expect(mergeDashboardTileChartConfig({
      i: 'revenue', x: 0, y: 0, w: 3, h: 2,
      title: 'Current revenue',
      viz: { type: 'single_value', options: { valueField: 'revenue', format: 'currency' } },
    } as any)).toMatchObject({ chart: 'kpi', y: 'revenue', format: 'currency' });
  });

  it('summarizes repeated KPI rows to the same total used by dashboard facts', () => {
    expect(summarizeDashboardKpiResult({
      columns: ['order_month', 'revenue'],
      rows: [
        { order_month: '2026-06-01', revenue: 120.25 },
        { order_month: '2026-07-01', revenue: 79.75 },
      ],
      rowCount: 2,
      executionTime: 4,
    }, 'revenue')).toEqual({
      columns: ['revenue'],
      rows: [{ revenue: 200 }],
      rowCount: 1,
      executionTime: 4,
    });
  });

  it('never adds up rows of an average or a per-game value into one KPI (new-user test V9)', () => {
    // Warriors points per game, 2016 regular season and playoffs: 235.18 is no one's points per game.
    const ppg = {
      columns: ['GAME_TYPE', 'POINTS_PER_GAME'],
      rows: [{ GAME_TYPE: 'Regular season', POINTS_PER_GAME: 115.89 }, { GAME_TYPE: 'Playoffs', POINTS_PER_GAME: 119.29 }],
      rowCount: 2,
      executionTime: 4,
    };
    expect(kpiRowsAreAverages(ppg, 'POINTS_PER_GAME')).toBe(true);
    expect(summarizeDashboardKpiResult(ppg, 'POINTS_PER_GAME')).toBe(ppg);
    expect(kpiRowsAreAverages({ ...ppg, columns: ['GAME_TYPE', 'avg_margin'], rows: [{ GAME_TYPE: 'Regular season', avg_margin: 10.8 }, { GAME_TYPE: 'Playoffs', avg_margin: 7.9 }] }, 'avg_margin')).toBe(true);
    // One row is its own value; a count still adds up.
    expect(kpiRowsAreAverages({ ...ppg, rows: [ppg.rows[0]!], rowCount: 1 }, 'POINTS_PER_GAME')).toBe(false);
    expect(kpiRowsAreAverages({ ...ppg, columns: ['GAME_TYPE', 'WINS'], rows: [{ GAME_TYPE: 'Regular season', WINS: 73 }, { GAME_TYPE: 'Playoffs', WINS: 15 }] }, 'WINS')).toBe(false);
  });
});

describe('App dashboard interaction contract', () => {
  it('gives every tile that shows data an "Ask" for the App\'s Ask AI panel, whatever it is built from', async () => {
    const { appAiTileFocus } = await dashboardHelpers();
    const base = { x: 0, y: 0, w: 6, h: 4, viz: { type: 'bar' } };
    const dataset = { ...base, i: 'revenue-by-month', title: 'Revenue by month', sourceId: 'app:block:commerce:a1', query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] } } as any;
    const semantic = { ...base, i: 'revenue-semantic', title: 'Revenue (Metrics)', semantic: { id: 'revenue' } } as any;
    const block = { ...base, i: 'monthly-revenue', title: 'Monthly revenue', block: { blockId: 'monthly_revenue_block' } } as any;
    const text = { ...base, i: 'note', title: 'Note', text: { markdown: 'Read me' }, viz: { type: 'text' } } as any;
    expect(appAiTileFocus(dataset, undefined)).toEqual({ kind: 'tile', tileId: 'revenue-by-month', title: 'Revenue by month', source: 'dataset' });
    expect(appAiTileFocus(semantic, undefined)).toEqual({ kind: 'tile', tileId: 'revenue-semantic', title: 'Revenue (Metrics)', source: 'semantic' });
    // A saved query tile names its block, so the question also carries it.
    expect(appAiTileFocus(block, undefined)).toEqual({ kind: 'tile', tileId: 'monthly-revenue', title: 'Monthly revenue', blockId: 'monthly_revenue_block', source: 'block' });
    // A text tile shows no data: no Ask.
    expect(appAiTileFocus(text, undefined)).toBeNull();
    expect(appAiTileFocus({ ...dataset, i: 'x' }, { tileId: 'x', tileType: 'text', status: 'ok' } as any)).toBeNull();
  });

  it('focuses the panel on a tile without "Why did it change?" where the page run says its data cannot compare periods (B13)', async () => {
    const { appAiTileFocus } = await dashboardHelpers();
    const daily = {
      i: 'cancelled-by-day', x: 0, y: 0, w: 6, h: 4, title: 'Cancelled Flights by day', sourceId: 'app:block:general:a1', viz: { type: 'line' },
      query: { dimensions: [{ field: 'FL_DATE', timeGrain: 'day' }], measures: [{ measure: 'CANCELLED_FLIGHTS' }] },
    } as any;
    const ran = {
      tileId: 'cancelled-by-day', status: 'ok', tileType: 'dataset',
      result: { columns: ['FL_DATE_day', 'CANCELLED_FLIGHTS'], rows: [{ FL_DATE_day: '2022-12-22', CANCELLED_FLIGHTS: 410 }, { FL_DATE_day: '2022-12-23', CANCELLED_FLIGHTS: 5281 }], rowCount: 2, executionTime: 1 },
    } as any;
    expect(appAiTileFocus(daily, ran)?.questions).toEqual(['why', 'unusual', 'next']);
    const marked = { ...ran, questionsNotOffered: { why: 'This tile is built on a saved query, which does not offer period comparisons, so ZLens cannot split its change by period.' } };
    expect(appAiTileFocus(daily, marked)).toEqual({ kind: 'tile', tileId: 'cancelled-by-day', title: 'Cancelled Flights by day', source: 'dataset', questions: ['unusual', 'next'] });
  });

  it('makes a published Dataset mark choose explicitly between its declared filter and hierarchy drill', async () => {
    const { TileBody } = await dashboardHelpers();
    const item = {
      i: 'customer-revenue', x: 0, y: 0, w: 6, h: 4,
      sourceId: 'source.orders', sourceRevision: 'sha256:orders',
      query: { dimensions: [{ field: 'customer_id' }], measures: [{ measure: 'revenue' }] },
      viz: { type: 'bar' },
    } as any;
    const markup = renderToStaticMarkup(createElement(TileBody, {
      item,
      tile: {
        tileId: item.i, status: 'ok', tileType: 'dataset',
        result: { columns: ['customer_id', 'revenue'], rows: [{ customer_id: 'C-001', revenue: 70 }], rowCount: 1, executionTime: 1 },
        dataset: { hierarchy: { activeSteps: [], candidates: [{ hierarchyId: 'commerce_customer_orders', fromField: 'customer_id', fromAlias: 'customer_id', toField: 'order_id' }] } },
      },
      loading: false,
      error: null,
      themeMode: 'paper',
      crossFilterFields: ['customer_id'],
      onSelectDatasetMark: vi.fn(),
      onDrillDatasetMark: vi.fn(),
    } as any));
    expect(markup).toContain('Click action');
    expect(markup).toContain('Filter linked tiles');
    expect(markup).toContain('Drill to Order Id');
  });

  it('keeps published Dataset scalar rendering actionable instead of hiding fields', async () => {
    const { datasetTileVisualizationDisplayError } = await dashboardHelpers();
    const base = {
      i: 'revenue-kpi', x: 0, y: 0, w: 3, h: 2,
      sourceId: 'source.orders', sourceRevision: 'source.v1',
      viz: { type: 'single_value' },
    } as any;

    expect(datasetTileVisualizationDisplayError({
      ...base,
      query: { dimensions: [], measures: [{ measure: 'revenue' }, { measure: 'order_count' }] },
    })).toContain('exactly one selected measure');
    expect(datasetTileVisualizationDisplayError({
      ...base,
      query: { dimensions: [{ field: 'region' }], measures: [{ measure: 'revenue' }] },
    })).toContain('can group only by one date');
    expect(datasetTileVisualizationDisplayError({
      ...base,
      query: { dimensions: [], measures: [{ measure: 'revenue' }] },
    })).toBeUndefined();
    expect(datasetTileVisualizationDisplayError({
      ...base,
      query: { dimensions: [], measures: [], detail: true, detailColumns: ['order_id'], limit: 50 },
      viz: { type: 'table' },
    })).toBeUndefined();
  });

  it('renders redacted Dataset execution evidence in the published viewer without relabeling the authored spec as DQL', async () => {
    const { TileEvidencePanel, canOpenTileInNotebook } = await dashboardHelpers();
    const item = {
      i: 'revenue-by-region', x: 0, y: 0, w: 6, h: 4,
      sourceId: 'source.order-lines', sourceRevision: 'sha256:source-a',
      query: {
        dimensions: [{ field: 'region' }], measures: [{ measure: 'revenue' }],
        comparison: {
          version: 1, timeField: 'order_date', timeRole: 'event_time', calendarId: 'calendar:gregorian', timezone: 'America/Chicago', grain: 'month', completenessPolicy: 'closed_period',
          periods: [
            { id: 'current_period', kind: 'absolute', start: '2026-03-01T06:00:00.000Z', end: '2026-04-01T05:00:00.000Z' },
            { id: 'comparison_period', kind: 'absolute', start: '2026-02-01T06:00:00.000Z', end: '2026-03-01T06:00:00.000Z' },
          ],
          basePeriodId: 'current_period', comparisonPeriodIds: ['comparison_period'], alignment: 'calendar_period', outputs: ['value', 'absolute_delta', 'percent_delta'], zeroDenominatorPolicy: 'null',
        },
      },
      viz: { type: 'bar' },
    } as any;
    const tile = {
      tileId: item.i, status: 'ok', tileType: 'dataset',
      result: { columns: ['region', 'revenue'], rows: [{ region: 'CA', revenue: 60 }], rowCount: 1, executionTime: 1 },
      // This is the real Dataset runtime envelope, intentionally different
      // from legacy `filter`/`skipped` output. Rendering the opened panel must
      // not assume legacy fields are present.
      filters: {
        applied: [{ field: 'region', op: 'in', values: ['CA'], placement: 'where' }],
        unbound: [{ filterId: 'period', code: 'DATASET_TILE_EXCLUDED', message: 'Period is explicitly excluded from this Dataset tile.' }],
      },
      artifact: {
        version: 1, sourceKind: 'dataset_query', name: 'Revenue by region', trustState: 'certified',
        authoredQuerySpec: '{"kind":"dataset_tile_query","boundParameterEvidence":[{"name":"as_of","valueFingerprint":"sha256:param"}]}',
        sql: 'SELECT region, SUM(net_amount) AS revenue FROM order_lines WHERE region = ?',
      },
      dataset: {
        sourceId: item.sourceId, sourceRevision: item.sourceRevision,
        authoredQueryFingerprint: 'a4a1566bdc6e9caa98db35667a38443af1a7a4e33b921fc20f6049d2e326dc84',
        parameterEvidence: [{ name: 'as_of', kind: 'string', valueFingerprint: 'sha256:param' }],
        executionProvenance: {
          version: 1, kind: 'block_runtime', sourceId: item.sourceId, sourceRevision: item.sourceRevision,
          contractFingerprint: 'sha256:contract', queryFingerprint: 'sha256:query', filterFingerprint: 'sha256:filter',
          executionFingerprint: 'sha256:execution', parameterFingerprint: 'sha256:params', targetFingerprint: 'sha256:target',
        },
      },
    } as any;

    // The concrete hash is supplied by the shared core helper rather than a
    // field-name fallback. This mirrors the server's nested response shape.
    const { tileQueryHash } = await import('@zlens/core/apps/tile-query');
    tile.dataset.authoredQueryFingerprint = tileQueryHash(item.query);
    const renderPanel = (tab: 'how' | 'dql' | 'sql') => renderToStaticMarkup(createElement(TileEvidencePanel, {
      item,
      tile,
      tab,
      onTab: () => undefined,
      onClose: () => undefined,
    }));
    const dql = renderPanel('dql');
    const sql = renderPanel('sql');
    const how = renderPanel('how');

    expect(dql).toContain('Authored query spec');
    expect(dql).toContain('dataset_tile_query');
    expect(dql).not.toContain('>DQL<');
    expect(sql).toContain('Executed SQL');
    expect(sql).toContain('SELECT region, SUM(net_amount)');
    expect(how).toContain('Bound parameters');
    expect(how).toContain('No provider execution receipt was returned');
    expect(how).toContain('region (in)');
    expect(how).toContain('1 explicitly unmapped dashboard filter');
    expect(how).toContain('Period comparison');
    expect(how).toContain('2026-03-01 to before 2026-04-01');
    expect(how).toContain('Field queries cannot be opened in Notebook yet.');
    expect(how).not.toContain('Open in Notebook');
    // The same predicate guards the click handler, so direct callers cannot
    // turn a declarative Dataset TileQuery into a fake sql_block handoff.
    expect(canOpenTileInNotebook(tile)).toBe(false);
    expect(canOpenTileInNotebook({
      tileId: 'legacy', status: 'ok', result: { columns: ['revenue'], rows: [{ revenue: 60 }], rowCount: 1, executionTime: 1 },
      artifact: { version: 1, sourceKind: 'certified_block', name: 'Revenue', trustState: 'certified', dql: 'block revenue {}' },
    })).toBe(true);
    expect(canOpenTileInNotebook({
      tileId: 'semantic', status: 'ok', result: { columns: ['revenue'], rows: [{ revenue: 60 }], rowCount: 1, executionTime: 1 },
      artifact: { version: 1, sourceKind: 'semantic_query', name: 'Revenue', trustState: 'certified', sql: 'SELECT 60 AS revenue' },
    })).toBe(true);
  });

  it('renders opened legacy and semantic evidence panels with their own runtime filter envelopes', async () => {
    const { TileEvidencePanel } = await dashboardHelpers();
    const legacyItem = {
      i: 'legacy-orders', x: 0, y: 0, w: 3, h: 2,
      block: { blockId: 'orders' }, viz: { type: 'kpi' }, title: 'Orders',
    } as any;
    const legacy = renderToStaticMarkup(createElement(TileEvidencePanel, {
      item: legacyItem,
      tile: {
        tileId: legacyItem.i, status: 'ok', tileType: 'block',
        result: { columns: ['orders'], rows: [{ orders: 6 }], rowCount: 1, executionTime: 1 },
        filters: {
          applied: [{ filter: 'region', binding: 'region', mode: 'predicate', paramNames: [] }],
          skipped: [{ filter: 'as_of', reason: 'not accepted by this saved block' }],
        },
        invocation: { resolvedParameters: [{ name: 'region', value: 'CA', source: 'surface' }], unresolvedParameters: [], auditId: 'legacy-run' },
        artifact: { version: 1, sourceKind: 'certified_block', name: 'Orders', trustState: 'certified' },
      } as any,
      tab: 'how', onTab: () => undefined, onClose: () => undefined,
    }));
    expect(legacy).toContain('region');
    expect(legacy).toContain('1 skipped');
    expect(legacy).toContain('region (surface)');

    const semanticItem = {
      i: 'semantic-revenue', x: 0, y: 0, w: 3, h: 2,
      sourceId: 'semantic.commerce', sourceRevision: 'sha256:semantic-a',
      query: { dimensions: [], measures: [{ measure: 'revenue' }] }, viz: { type: 'kpi' }, title: 'Semantic revenue',
    } as any;
    const { tileQueryHash } = await import('@zlens/core/apps/tile-query');
    const semantic = renderToStaticMarkup(createElement(TileEvidencePanel, {
      item: semanticItem,
      tile: {
        tileId: semanticItem.i, status: 'ok', tileType: 'dataset',
        result: { columns: ['revenue'], rows: [{ revenue: 60 }], rowCount: 1, executionTime: 1 },
        filters: { applied: [{ field: 'region', op: 'eq', values: ['CA'], placement: 'where' }], unbound: [] },
        artifact: { version: 1, sourceKind: 'dataset_query', name: 'Semantic revenue', trustState: 'certified', sql: 'SELECT SUM(net_amount) AS revenue FROM order_lines' },
        dataset: {
          sourceId: semanticItem.sourceId, sourceRevision: semanticItem.sourceRevision,
          authoredQueryFingerprint: tileQueryHash(semanticItem.query),
          executionProvenance: {
            version: 1, kind: 'semantic_runtime', sourceId: semanticItem.sourceId, sourceRevision: semanticItem.sourceRevision,
            contractFingerprint: 'sha256:contract', queryFingerprint: 'sha256:query', filterFingerprint: 'sha256:filter',
            executionFingerprint: 'sha256:execution', parameterFingerprint: 'sha256:parameters',
          },
          semanticReceipt: { receiptId: 'receipt-1', adapterId: 'native', outcome: 'succeeded' },
        },
      } as any,
      tab: 'how', onTab: () => undefined, onClose: () => undefined,
    }));
    expect(semantic).toContain('Metrics run');
    expect(semantic).toContain('native');
    expect(semantic).toContain('region (eq)');
  });

  it('merges an affected-tile refresh without retaining whole-dashboard evidence', async () => {
    const { mergePartialDashboardRun } = await dashboardHelpers();
    const previous = {
      appId: 'commerce', dashboardId: 'overview', persona: null,
      runId: 'run-full', snapshotId: 'snap', filterFingerprint: 'filter-a', resultFingerprint: 'result-a', personaFingerprint: 'persona',
      facts: [{ id: 'fact', tileId: 'orders', kind: 'value', label: 'Revenue', value: 10, evidenceRef: 'run-full', trustState: 'certified' }],
      story: { headline: 'Full story', paragraphs: [], claims: [], evidenceRefs: [], trustState: 'certified', generatedBy: 'deterministic' },
      filterOptions: [{ filterId: 'region', values: ['CA'], truncated: false, sourceTileIds: ['orders'] }],
      tiles: [
        { tileId: 'orders', status: 'ok', result: { columns: ['revenue'], rows: [{ revenue: 10 }], rowCount: 1, executionTime: 1 } },
        { tileId: 'customers', status: 'ok', result: { columns: ['customers'], rows: [{ customers: 3 }], rowCount: 1, executionTime: 1 } },
      ],
    } as any;
    const partial = {
      ...previous,
      runId: 'run-partial', filterFingerprint: 'filter-b', resultFingerprint: 'result-b',
      partial: true, executedTileIds: ['orders'], facts: [],
      story: { headline: 'Partial dashboard refresh', paragraphs: [], claims: [], evidenceRefs: [], trustState: 'draft_ready', generatedBy: 'deterministic' },
      tiles: [{ tileId: 'orders', status: 'ok', result: { columns: ['revenue'], rows: [{ revenue: 20 }], rowCount: 1, executionTime: 1 } }],
    } as any;

    const merged = mergePartialDashboardRun(previous, partial, [
      { i: 'orders', x: 0, y: 0, w: 6, h: 3, viz: { type: 'kpi' } },
      { i: 'customers', x: 6, y: 0, w: 6, h: 3, viz: { type: 'kpi' } },
    ] as any);

    expect(merged.partial).toBe(true);
    expect(merged.tiles.map((tile) => [tile.tileId, tile.result?.rows[0]])).toEqual([
      ['orders', { revenue: 20 }],
      ['customers', { customers: 3 }],
    ]);
    expect(merged.facts).toEqual([]);
    expect(merged.filterOptions).toBeUndefined();
  });

  it('prepares a clean auto-layout without mutating the saved layout', async () => {
        const saved = [
      { i: 'chart', x: 7, y: 8, w: 2, h: 1, viz: { type: 'bar' }, title: 'Chart' },
      { i: 'heading', x: 3, y: 4, w: 2, h: 2, viz: { type: 'heading' }, title: 'Summary' },
      { i: 'kpi', x: 9, y: 2, w: 8, h: 5, viz: { type: 'kpi' }, title: 'Revenue' },
    ] as any;

    const preview = autoLayoutDashboardItems(saved, 12);

    expect(preview.map((item) => item.i)).toEqual(['heading', 'kpi', 'chart']);
    expect(preview[0]).toMatchObject({ x: 0, y: 0 });
    expect(saved[0]).toMatchObject({ x: 7, y: 8, w: 2, h: 1 });
  });

  it('always offers table as a non-persistent viewer alternative for a generated chart', async () => {
    const { getGeneratedVizOptions } = await dashboardHelpers();
    const options = getGeneratedVizOptions({
      i: 'trend', x: 0, y: 0, w: 6, h: 3,
      viz: { type: 'line' },
      title: 'Revenue trend',
    } as any, { allowedVisualizations: ['line', 'area'] });

    expect(options.map((option) => option.value)).toEqual(['table', 'line', 'area']);
  });

  it('projects v1 geometry deterministically for medium and narrow containers', async () => {
    const { projectDashboardItems } = await dashboardHelpers();
    const wide = [
      { i: 'kpi', x: 0, y: 0, w: 3, h: 2, viz: { type: 'kpi' } },
      { i: 'trend', x: 3, y: 0, w: 9, h: 4, viz: { type: 'line' } },
    ] as any;

    expect(projectDashboardItems(wide, 6)).toMatchObject([
      { i: 'kpi', x: 0, y: 0, w: 2 },
      { i: 'trend', x: 0, y: 2, w: 5 },
    ]);
    expect(projectDashboardItems(wide, 1)).toMatchObject([
      { i: 'kpi', x: 0, y: 0, w: 1 },
      { i: 'trend', x: 0, y: 2, w: 1 },
    ]);
  });

  it('formats AI-pinned evidence and summaries with business meaning', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const rows = [
      { monthly: '2016-09-01T00:00:00.000Z', type: 'food_and_drink', revenue: 9839.34 },
      { monthly: '2016-09-01T00:00:00.000Z', type: 'drink', revenue: 6676.87 },
    ];

    expect(formatDashboardValue('monthly', rows[0].monthly, rows.map((row) => row.monthly))).toBe('Sep 2016');
    expect(formatDashboardValue('revenue', rows[0].revenue, rows.map((row) => row.revenue))).toBe('$9,839.34');
    expect(formatDashboardValue('type', rows[0].type, rows.map((row) => row.type))).toBe('food and drink');
    expect(computeTileInsight({
      status: 'ok',
      result: { columns: ['type', 'revenue'], rows, rowCount: 2, executionTime: 4 },
    } as any)).toBe('food and drink leads Revenue at $9.8K.');
  });

  it('never states a share of a total the rows do not prove (RFC 0008 evaluation P0)', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    // A driver tile's folded rows repeat March once per breakdown: summing
    // them made "$30 (25%)" of a $40 March. Its checked summary is used instead.
    const driverTile = {
      status: 'ok',
      tileType: 'driver',
      driver: { summary: 'Revenue rose by 10. The largest move was US (region): +10, 100% of the change.', dimensions: [] },
      result: {
        columns: ['dimension', 'member', 'current'],
        rows: [
          { dimension: 'region', member: 'US', current: 30 }, { dimension: 'region', member: 'CA', current: 10 },
          { dimension: 'customer', member: 'C-001', current: 30 }, { dimension: 'customer', member: 'C-002', current: 10 },
          { dimension: 'order', member: 'O-1', current: 30 }, { dimension: 'order', member: 'O-2', current: 10 },
        ],
        rowCount: 6,
        executionTime: 1,
      },
    } as any;
    expect(computeTileInsight(driverTile, { i: 'why', x: 0, y: 0, w: 6, h: 4, viz: { type: 'waterfall' }, driver: {} } as any))
      .toBe('Revenue rose by 10. The largest move was US (region): +10, 100% of the change.');
    // A block's distinct counts do not add up across rows, so no percent is shown.
    const distinct = computeTileInsight({
      status: 'ok',
      result: { columns: ['month', 'customers'], rows: [{ month: 'Jan', customers: 2 }, { month: 'Feb', customers: 2 }], rowCount: 2, executionTime: 1 },
    } as any);
    expect(distinct).not.toMatch(/%/);
  });

  it('keeps grouped Dataset insight at its displayed grain and uses governed percent metadata', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const insight = computeTileInsight({
      status: 'ok',
      tileType: 'dataset',
      result: {
        columns: ['order_month', 'margin_rate'],
        columnsMeta: [{ name: 'margin_rate', kind: 'percent', unit: 'fraction', decimals: 1 }],
        rows: [
          { order_month: '2026-01-01', margin_rate: 0.6 },
          { order_month: '2026-02-01', margin_rate: 0.5 },
        ],
        rowCount: 2,
        executionTime: 4,
      },
    } as any, {
      i: 'monthly-margin', x: 0, y: 0, w: 6, h: 4,
      query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'margin_rate' }] },
      viz: { type: 'bar' },
    } as any);

    expect(insight).toContain('60%');
    expect(insight).toBe('Highest month: Jan 2026, 60% margin rate.');
    expect(insight).not.toContain('(55%)');
  });
});

describe('tile captions read as a person would say them (new-user round 3, problem 9)', () => {
  it('names the top row and what it is, and leaves a KPI to its own title', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const top = computeTileInsight({
      status: 'ok',
      tileType: 'dataset',
      result: {
        columns: ['customer__customer_name', 'lifetime_spend'],
        columnsMeta: [{ name: 'lifetime_spend', kind: 'currency', currency: 'USD' }],
        rows: [{ customer__customer_name: 'Maria Lopez', lifetime_spend: 3100 }, { customer__customer_name: 'Bob', lifetime_spend: 900 }],
        rowCount: 2,
        executionTime: 1,
      },
    } as any, { i: 'top', x: 0, y: 0, w: 6, h: 4, query: { dimensions: [{ field: 'customer__customer_name' }], measures: [{ measure: 'lifetime_spend' }] }, viz: { type: 'bar' } } as any);
    expect(top).toBe('Top customer: Maria Lopez, $3.1K lifetime spend.');
    const kpi = computeTileInsight({
      status: 'ok',
      tileType: 'dataset',
      result: { columns: ['lifetime_spend'], rows: [{ lifetime_spend: 671425 }], rowCount: 1, executionTime: 1 },
    } as any, { i: 'kpi', x: 0, y: 0, w: 3, h: 2, title: 'Total revenue', query: { dimensions: [], measures: [{ measure: 'lifetime_spend' }] }, viz: { type: 'single_value' } } as any);
    expect(kpi).toBeNull();
  });
});

describe('tile captions never treat a rank, an id or a year as the measure (0.1.0 re-test #1)', () => {
  const ranked = [
    { rank: 1, player_name: 'James Harden', points_2016: 2646, points_2017: 2888, total_points_2016_2017: 5534 },
    { rank: 2, player_name: 'LeBron James', points_2016: 2511, points_2017: 2820, total_points_2016_2017: 5331 },
    { rank: 3, player_name: 'Russell Westbrook', points_2016: 2610, points_2017: 2642, total_points_2016_2017: 5252 },
    { rank: 4, player_name: 'Stephen Curry', points_2016: 2863, points_2017: 2388, total_points_2016_2017: 5251 },
    { rank: 5, player_name: 'Kevin Durant', points_2016: 2850, points_2017: 1985, total_points_2016_2017: 4835 },
  ];
  const tile = (rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
    status: 'ok',
    result: { columns: Object.keys(rows[0]!), rows, rowCount: rows.length, executionTime: 1 },
    ...extra,
  }) as any;

  it('a ranked top-N table is led by the player ranked first, on the measure it ranks', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const caption = computeTileInsight(tile(ranked));
    expect(caption).toMatch(/^James Harden is ranked first, with Total Points 2016 2017 at /);
    expect(caption).not.toMatch(/Rank at|Kevin Durant/);
    // Row order does not decide who leads.
    expect(computeTileInsight(tile([...ranked].reverse()))).toMatch(/^James Harden is ranked first/);
  });

  it('a declared measure is the one the caption reports', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    expect(computeTileInsight(tile(ranked, { declaredMeasures: ['points_2017'] }))).toMatch(/^James Harden is ranked first, with Points 2017 at /);
  });

  it('a rank and a name alone say who is ranked first, with no number', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    expect(computeTileInsight(tile(ranked.map(({ rank, player_name }) => ({ rank, player_name }))))).toBe('James Harden is ranked first.');
  });

  it('a table of only ids and years gets no caption', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    expect(computeTileInsight(tile([
      { player_id: 201935, season: 2016, game_year: 2017, team_code: 7 },
      { player_id: 2544, season: 2016, game_year: 2017, team_code: 3 },
    ]))).toBeNull();
  });
  it('a top 5 with no rank column is led on the measure its source orders by', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const top5 = ranked.map(({ player_name, total_points_2016_2017 }, index) => ({ player_name, total_points: total_points_2016_2017, games_played: 189 + index * 7 }));
    expect(computeTileInsight(tile(top5, { ordering: { kind: 'top_n', reason: 'order_limit', orderColumn: 'total_points', direction: 'desc' } })))
      .toMatch(/^James Harden leads Total Points at /);
    // A bottom N is led by its smallest value, and says so.
    expect(computeTileInsight(tile([...top5].reverse(), { ordering: { kind: 'top_n', reason: 'order_limit', orderColumn: 'total_points', direction: 'asc' } })))
      .toMatch(/^Kevin Durant is lowest, with Total Points at /);
  });
});

describe('Dashboard visualization vocabulary and icons (UI-004)', () => {
  it('gives every renderable chart type its own icon', async () => {
    const { iconForChartType } = await dashboardHelpers();
    // Ten of sixteen types used to fall through to the same bar glyph, and the
    // viz switcher renders one button per allowed type — so a single tile could
    // show a row of seven identical bar icons.
    const icons = CHART_TYPE_OPTIONS.map((option) => {
      const element = iconForChartType(option.value) as { type: unknown };
      return element.type;
    });
    expect(new Set(icons).size).toBe(icons.length);
  });

  it('keeps every renderable chart type and falls back only for types it cannot draw', () => {
    for (const option of CHART_TYPE_OPTIONS) {
      expect(normalizeDashboardChartType(option.value)).toBe(option.value);
    }
    // Underscore and legacy spellings normalize rather than degrade.
    expect(normalizeDashboardChartType('stacked_bar')).toBe('stacked-bar');
    expect(normalizeDashboardChartType('single_value')).toBe('kpi');
    // The client has no renderer for these, so `table` is the honest fallback.
    expect(normalizeDashboardChartType('pivot')).toBe('table');
    expect(normalizeDashboardChartType('map')).toBe('table');
  });
});

// V12: "Warriors 2016 scoring" showed "Max POINTS PER GAME by game type" beside "POINTS PER GAME by game type".
describe('A reader sees a chart of the same numbers from the same data once', () => {
  const path = 'blocks/warriors_ppg_regular_vs_playoffs_2016.dql';
  const rows = (columns: string[], data: Array<Record<string, unknown>>) => ({ columns, rows: data, rowCount: data.length, executionTime: 1 });
  // A field tile over the certified saved query, and the saved query's own tile: the same file, both certified.
  const fieldTile = (result: unknown, trust: 'certified' | 'review_required' = 'certified', sourceId = 'app:block:nba:ppg') => ({ status: 'ok', tileType: 'dataset', result, citation: { kind: 'dataset_query', name: 'PPG', path }, dataset: { sourceId, trust, validation: { outcome: 'accepted' } } });
  const blockTile = (result: unknown) => ({ status: 'ok', tileType: 'block', result, blockPath: path, certificationStatus: 'certified' });
  const items = [
    { i: 'intro', x: 0, y: 0, w: 12, h: 2, text: { markdown: '# Warriors 2016 scoring' }, viz: { type: 'text' } },
    { i: 'max-ppg', x: 0, y: 2, w: 6, h: 4, sourceId: 'app:block:nba:ppg', query: { dimensions: [{ field: 'GAME_TYPE' }], measures: [{ measure: 'POINTS_PER_GAME' }] }, title: 'Max POINTS PER GAME by game type', viz: { type: 'bar' } },
    { i: 'ppg', x: 6, y: 2, w: 6, h: 4, block: { blockId: 'warriors_ppg_regular_vs_playoffs_2016' }, title: 'POINTS PER GAME by game type', viz: { type: 'bar' } },
    { i: 'ppg-table', x: 0, y: 6, w: 12, h: 3, sourceId: 'app:block:nba:ppg', query: { dimensions: [{ field: 'GAME_TYPE' }], measures: [{ measure: 'POINTS_PER_GAME' }] }, title: 'Points per game', viz: { type: 'table' } },
    { i: 'wins', x: 0, y: 9, w: 6, h: 3, sourceId: 'app:block:nba:wins', query: { dimensions: [{ field: 'GAME_TYPE' }], measures: [{ measure: 'WINS' }] }, title: 'Wins by game type', viz: { type: 'bar' } },
  ];
  const ppg = (playoffs: number) => [{ GAME_TYPE: 'Playoffs', points: playoffs }, { GAME_TYPE: 'Regular Season', points: 115.8902439024 }];
  const results = new Map<string, unknown>([
    ['max-ppg', fieldTile(rows(['GAME_TYPE', 'max_points_per_game'], ppg(119.2857142857).map(({ GAME_TYPE, points }) => ({ GAME_TYPE, max_points_per_game: points }))))],
    ['ppg', blockTile(rows(['GAME_TYPE', 'POINTS_PER_GAME'], ppg(119.2857142857).reverse().map(({ GAME_TYPE, points }) => ({ GAME_TYPE, POINTS_PER_GAME: points }))))],
    ['ppg-table', fieldTile(rows(['GAME_TYPE', 'POINTS_PER_GAME'], ppg(119.2857142857).map(({ GAME_TYPE, points }) => ({ GAME_TYPE, POINTS_PER_GAME: points }))))],
    ['wins', fieldTile(rows(['GAME_TYPE', 'WINS'], [{ GAME_TYPE: 'Playoffs', WINS: 15 }, { GAME_TYPE: 'Regular Season', WINS: 67 }]), 'certified', 'app:block:nba:wins')],
  ]);

  it('hides the later chart whose rows are the same numbers of the same data, keeps a table of them, and closes the gap', () => {
    const visible = prepareStakeholderItems(items as never, results as never, 12);
    expect(visible.map((item) => item.i)).toEqual(['intro', 'max-ppg', 'ppg-table', 'wins']);
    expect(isRepeatedResultStakeholderTile(items[2] as never, items as never, results as never)).toBe(true);
    expect(isRepeatedResultStakeholderTile(items[4] as never, items as never, results as never)).toBe(false);
    // Different numbers are never folded.
    const other = new Map(results);
    other.set('ppg', blockTile(rows(['GAME_TYPE', 'POINTS_PER_GAME'], [{ GAME_TYPE: 'Regular Season', POINTS_PER_GAME: 110 }, { GAME_TYPE: 'Playoffs', POINTS_PER_GAME: 119.2857142857 }])));
    expect(prepareStakeholderItems(items as never, other as never, 12).map((item) => item.i)).toEqual(['intro', 'max-ppg', 'ppg', 'ppg-table', 'wins']);
  });

  // V13 retest: "1 tile is hidden … because a certified tile already answers the same question" while both showed.
  it('says how many tiles are hidden and why, from what the page really shows', () => {
    const visible = prepareStakeholderItems(items as never, results as never, 12);
    const counts = stakeholderHiddenCounts(items as never, visible, results as never);
    expect(counts).toEqual({ notCertified: 0, repeats: 1 });
    expect(stakeholderHiddenNote(counts)).toBe('1 tile is hidden from this stakeholder view because it shows the same numbers as another tile on this page. Switch to Edit to see everything on this page.');
    // A page told in story sections shows the same numbers once too, so its line counts the same tile.
    const story = prepareStoryItems(items as never, results as never);
    expect(story.map((item) => item.i)).toEqual(['intro', 'max-ppg', 'ppg-table', 'wins']);
    expect(stakeholderHiddenCounts(items as never, story, results as never)).toEqual({ notCertified: 0, repeats: 1 });
    // Nothing hidden: no line. Both reasons: each said.
    expect(stakeholderHiddenNote(stakeholderHiddenCounts(items as never, items as never, results as never))).toBeUndefined();
    expect(stakeholderHiddenNote({ notCertified: 2, repeats: 0 })).toBe('2 tiles are hidden from this stakeholder view because they are not certified yet. Switch to Edit to see everything on this page.');
    expect(stakeholderHiddenNote({ notCertified: 1, repeats: 1 })).toBe('2 tiles are hidden from this stakeholder view: 1 not certified yet, and 1 showing the same numbers as another tile. Switch to Edit to see everything on this page.');
  });

  it('never hides a tile with other trust or from other data, nor a single number that happens to agree', () => {
    const same = rows(['GAME_TYPE', 'WINS'], [{ GAME_TYPE: 'Playoffs', WINS: 15 }, { GAME_TYPE: 'Regular Season', WINS: 67 }]);
    const pair = [
      { i: 'a', x: 0, y: 0, w: 6, h: 4, sourceId: 'app:block:nba:wins', query: { dimensions: [{ field: 'GAME_TYPE' }], measures: [{ measure: 'WINS' }] }, title: 'Wins', viz: { type: 'bar' } },
      { i: 'b', x: 6, y: 0, w: 6, h: 4, sourceId: 'app:block:nba:wins', query: { dimensions: [{ field: 'GAME_TYPE' }], measures: [{ measure: 'WINS' }] }, title: 'Wins again', viz: { type: 'bar' } },
    ];
    // The same data, but the later tile reads Not certified yet: it stays, so the reader sees every such tile.
    const otherTrust = new Map<string, unknown>([['a', fieldTile(same, 'certified', 'app:block:nba:wins')], ['b', fieldTile(same, 'review_required', 'app:block:nba:wins')]]);
    expect(prepareStakeholderItems(pair as never, otherTrust as never, 12).map((item) => item.i)).toEqual(['a', 'b']);
    // Other data with the same numbers stays.
    const otherData = new Map<string, unknown>([['a', fieldTile(same, 'certified', 'app:block:nba:wins')], ['b', { ...fieldTile(same, 'certified', 'app:block:orders:totals'), citation: { kind: 'dataset_query', name: 'Orders', path: 'blocks/orders.dql' } }]]);
    const otherPair = [pair[0]!, { ...pair[1]!, sourceId: 'app:block:orders:totals' }];
    expect(prepareStakeholderItems(otherPair as never, otherData as never, 12).map((item) => item.i)).toEqual(['a', 'b']);
    // The publish journey's App: a certified Total spend KPI and a not-certified Order total KPI with the same sum.
    const kpis = [
      { i: 'spend', x: 0, y: 0, w: 3, h: 2, sourceId: 'app:block:orders:customers', query: { dimensions: [], measures: [{ measure: 'lifetime_spend' }] }, title: 'Total spend', viz: { type: 'kpi' } },
      { i: 'orders', x: 3, y: 0, w: 3, h: 2, sourceId: 'app:block:orders:customers', query: { dimensions: [], measures: [{ measure: 'order_total' }] }, title: 'Order total', viz: { type: 'kpi' } },
    ];
    const total = rows(['total'], [{ total: 1234.5 }]);
    const kpiResults = new Map<string, unknown>([['spend', fieldTile(total, 'certified', 'app:block:orders:customers')], ['orders', fieldTile(total, 'certified', 'app:block:orders:customers')]]);
    expect(prepareStakeholderItems(kpis as never, kpiResults as never, 12).map((item) => item.i)).toEqual(['spend', 'orders']);
  });

  // A2: the server's page answer reads only what the reader sees, by the same rule (`readerHiddenTiles` in core).
  it('hides, for the server, exactly the tiles this page hides from a reader, and says why', () => {
    const pin = { i: 'pin', x: 6, y: 9, w: 6, h: 3, aiPin: { id: 'pin_1' }, title: 'Wins per game (AI)', viz: { type: 'table' } };
    const draft = { i: 'draft', x: 0, y: 12, w: 12, h: 2, text: { markdown: 'Draft ready for review.' }, title: 'Generated section', viz: { type: 'text' }, display: { component: 'NarrativePanel', trustState: 'review_required' } };
    const page = [...items, pin, draft];
    const pageResults = new Map<string, unknown>([...results, ['pin', { status: 'ok', tileType: 'aiPin', result: rows(['team', 'wins_per_game'], [{ team: 'A', wins_per_game: 0.9 }, { team: 'B', wins_per_game: 0.8 }]), aiPin: { certification: 'ai_generated', reviewStatus: 'needs_review' } }]]);
    const base = page.filter((item) => !isStakeholderHiddenReviewTile(item as never));
    const shown = new Set(prepareStakeholderItems(base as never, pageResults as never, 12).map((item) => item.i));
    const hidden = readerHiddenTiles({ layout: { items: page } } as never, pageResults as never);
    expect(Array.from(hidden.keys())).toEqual(page.map((item) => item.i).filter((id) => !shown.has(id)));
    expect(Object.fromEntries(hidden)).toEqual({ ppg: 'repeat', pin: 'not_certified', draft: 'not_certified' });
    // A page told in story sections shows every tile but a repeat; a canvas page places every tile itself.
    const storyShown = new Set(prepareStoryItems(page as never, pageResults as never).map((item) => item.i));
    const sections = readerHiddenTiles({ layout: { items: page }, sections: [{ id: 'insight' }] } as never, pageResults as never);
    expect(Array.from(sections.keys())).toEqual(page.map((item) => item.i).filter((id) => !storyShown.has(id)));
    expect(readerHiddenTiles({ layout: { items: page }, narrative: { presentation: 'canvas' }, canvas: {} } as never, pageResults as never).size).toBe(0);
    expect(Array.from(readerHiddenTiles({ layout: { items: page }, narrative: { presentation: 'story' } } as never, pageResults as never).keys())).toEqual(Array.from(hidden.keys()));
  });
});

// V18 p9: on the migrated Power BI page, Nation = FRANCE hid the bar and the table it narrowed, and France showed nowhere.
describe('A filter never hides the tiles it narrows', () => {
  const blockId = 'Net revenue by nation, 1997';
  const path = 'blocks/net_revenue_by_nation_1997.dql';
  const nationRows = (data: Array<[string, number]>) => ({
    columns: ['Nation', 'Net revenue'],
    rows: data.map(([Nation, revenue]) => ({ Nation, 'Net revenue': revenue })),
    rowCount: data.length,
    executionTime: 1,
  });
  const france = nationRows([['FRANCE', 1_362_123_458.19]]);
  const all = nationRows([['FRANCE', 1_362_123_458.19], ['INDONESIA', 1_360_964_193.12], ['JORDAN', 1_359_041_606.25]]);
  const narrowed = { applied: [{ filter: 'Nation', values: ['FRANCE'], mode: 'predicate' as const }] };
  const blockTile = (result: unknown, filters?: unknown) => ({ status: 'ok', tileType: 'block', result, blockPath: path, certificationStatus: 'certified', ...(filters ? { filters } : {}) });
  const kpi = (value: number) => ({ status: 'ok', tileType: 'block', result: { columns: ['TOTAL'], rows: [{ TOTAL: value }], rowCount: 1, executionTime: 1 }, blockPath: 'blocks/total.dql', certificationStatus: 'certified' });
  const items = [
    { i: 'bar', x: 0, y: 0, w: 5, h: 9, block: { blockId }, title: 'Net revenue by nation, 1997', viz: { type: 'bar' } },
    { i: 'table', x: 5, y: 0, w: 4, h: 9, block: { blockId }, title: 'Net revenue by Nation', viz: { type: 'table' } },
    { i: 'total', x: 9, y: 0, w: 3, h: 2, block: { blockId: 'Total net revenue, 1997' }, title: 'Total net revenue, 1997', viz: { type: 'kpi' } },
    { i: 'lines', x: 9, y: 2, w: 3, h: 2, block: { blockId: 'Line items shipped, 1997' }, title: 'Line items shipped, 1997', viz: { type: 'kpi' } },
  ];

  it('shows France on both nation tiles when the session filter narrows both, and hides nothing', () => {
    const results = new Map<string, unknown>([
      ['bar', blockTile(france, narrowed)],
      ['table', blockTile(france, narrowed)],
      ['total', kpi(33_116_752_392.08)],
      ['lines', kpi(911_400)],
    ]);
    const visible = prepareStakeholderItems(items as never, results as never, 12);
    expect(visible.map((item) => item.i)).toEqual(['bar', 'table', 'total', 'lines']);
    const counts = stakeholderHiddenCounts(items as never, visible, results as never);
    expect(counts).toEqual({ notCertified: 0, repeats: 0 });
    expect(stakeholderHiddenNote(counts)).toBeUndefined();
  });

  it('shows both nation tiles with no filter set', () => {
    const results = new Map<string, unknown>([['bar', blockTile(all)], ['table', blockTile(all)], ['total', kpi(1)], ['lines', kpi(2)]]);
    expect(prepareStakeholderItems(items as never, results as never, 12).map((item) => item.i)).toEqual(['bar', 'table', 'total', 'lines']);
  });

  it('keeps a static tile of every nation beside the one France row a filter left', () => {
    // France leads all nations, so the first rows agree; the static tile still shows 24 more nations.
    const results = new Map<string, unknown>([['bar', blockTile(france, narrowed)], ['table', blockTile(all)], ['total', kpi(1)], ['lines', kpi(2)]]);
    expect(prepareStakeholderItems(items as never, results as never, 12).map((item) => item.i)).toEqual(['bar', 'table', 'total', 'lines']);
  });

  it('still folds a static copy into the tile a filter reaches, and never both of a pair', () => {
    // The table reads the same saved query with no filter and shows exactly the filtered numbers: the reader sees them once.
    const results = new Map<string, unknown>([['bar', blockTile(france, narrowed)], ['table', blockTile(france)], ['total', kpi(1)], ['lines', kpi(2)]]);
    const visible = prepareStakeholderItems(items as never, results as never, 12);
    expect(visible.map((item) => item.i)).toEqual(['bar', 'total', 'lines']);
    expect(stakeholderHiddenCounts(items as never, visible, results as never)).toEqual({ notCertified: 0, repeats: 1 });
    // Static before filtered, with the same numbers twice over: one rule folds the static tile into the later filtered
    // one, the other folds the later tile into the earlier one. Only the later one is folded.
    const pair = [
      { i: 'first', x: 0, y: 0, w: 6, h: 4, block: { blockId }, title: 'Net revenue', viz: { type: 'bar' } },
      { i: 'second', x: 6, y: 0, w: 6, h: 4, block: { blockId }, title: 'Net revenue again', viz: { type: 'bar' } },
    ];
    const both = new Map<string, unknown>([['first', blockTile(all)], ['second', blockTile(all, narrowed)]]);
    expect(prepareStakeholderItems(pair as never, both as never, 12).map((item) => item.i)).toEqual(['first']);
  });
});

describe('Stakeholder view hides review-required pins, edit mode does not (UI-018)', () => {
  const pinItem = { i: 'ai-pin-1', x: 0, y: 0, w: 6, h: 3, aiPin: { id: 'pin-1' }, viz: { type: 'table' }, title: 'Revenue by region' };
  const blockItem = { i: 'revenue', x: 0, y: 3, w: 6, h: 3, block: { blockId: 'Total Revenue' }, viz: { type: 'kpi' }, title: 'Revenue' };

  it('filters an unreviewed pin out of the stakeholder view', async () => {
        const results = new Map([['ai-pin-1', { tileId: 'ai-pin-1', status: 'ok', tileType: 'aiPin', aiPin: { certification: 'ai_generated', reviewStatus: 'needs_review' } }]] as never);
    const visible = prepareStakeholderItems([pinItem, blockItem] as never, results as never, 12);
    expect(visible.map((item) => item.i)).toEqual(['revenue']);
  });

  it('keeps a certified pin in the stakeholder view', async () => {
        const results = new Map([['ai-pin-1', { tileId: 'ai-pin-1', status: 'ok', tileType: 'aiPin', aiPin: { certification: 'certified', reviewStatus: 'certified' } }]] as never);
    const visible = prepareStakeholderItems([pinItem, blockItem] as never, results as never, 12);
    // Adding a certified result must not vanish from the page it was added to.
    expect(visible.map((item) => item.i).sort()).toEqual(['ai-pin-1', 'revenue']);
  });

  it('keeps the author placement and closes the gap a hidden tile leaves (RFC 0008 step 5)', () => {
    const tile = (i: string, x: number, y: number, w: number, h: number, extra: Record<string, unknown> = {}) => ({ i, x, y, w, h, title: i, viz: { type: 'bar' }, ...extra });
    const items = [
      tile('chart', 0, 0, 8, 4, { block: { blockId: 'b1' } }),
      tile('kpi', 8, 0, 4, 2, { block: { blockId: 'b2' } }),
      tile('pin', 0, 4, 12, 3, { aiPin: { question: 'q' } }),
      tile('table', 0, 7, 12, 3, { block: { blockId: 'b3' } }),
    ];
    const results = new Map([['pin', { tileId: 'pin', status: 'ok', tileType: 'aiPin', aiPin: { certification: 'ai_generated', reviewStatus: 'needs_review' } }]] as never);
    const visible = prepareStakeholderItems(items as never, results as never, 12);
    expect(visible.map((item) => [item.i, item.x, item.y, item.w, item.h])).toEqual([
      ['chart', 0, 0, 8, 4],
      ['kpi', 8, 0, 4, 2],
      ['table', 0, 4, 12, 3],
    ]);
  });
});

describe('Reader tile CSV download', () => {
  it('writes the settled columns in order and quotes commas, quotes, and line breaks', async () => {
    const { resultToCsv } = await dashboardHelpers();
    expect(resultToCsv({
      columns: ['region', 'revenue', 'note'],
      rows: [
        { region: 'US', revenue: 70, note: 'north, east' },
        { region: 'CA', revenue: null, note: 'said "hi"\nthen left' },
      ],
    })).toBe('region,revenue,note\nUS,70,"north, east"\nCA,,"said ""hi""\nthen left"');
  });
});

describe('App story wording follows source trust (F2)', () => {
  it('says verified only when every source behind the story is certified', async () => {
    const { storySourceChipLabel } = await dashboardHelpers();
    expect(storySourceChipLabel({ generatedBy: 'deterministic', trustState: 'certified' })).toBe('Verified result summary');
    expect(storySourceChipLabel({ generatedBy: 'deterministic', trustState: 'review_required' })).toBe('Result summary · some sources not certified yet');
    expect(storySourceChipLabel({ generatedBy: 'ai', trustState: 'review_required' })).not.toMatch(/verified/i);
  });
});

describe('the line under a tile reads like the tile (R2)', () => {
  const rows = [{ nation: 'FRANCE', net_revenue: 1_362_123_458.19 }, { nation: 'JORDAN', net_revenue: 1_359_041_606.25 }];
  const tile = { status: 'ok', result: { columns: ['nation', 'net_revenue'], rows, rowCount: 2, executionTime: 1, columnsMeta: [{ name: 'nation', kind: 'text' }, { name: 'net_revenue', kind: 'number' }] } } as any;

  it('uses the tile’s own units: 1,362.1M under bars that say 1,362.1M, not 1.4B', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const bar = { i: 'bar', x: 0, y: 0, w: 6, h: 9, viz: { type: 'bar', style: { units: 'millions', decimals: 1 } } } as any;
    expect(computeTileInsight(tile, bar)).toBe('FRANCE leads Net Revenue at 1,362.1M.');
    // A table's line keeps the table's full number.
    expect(computeTileInsight(tile, { ...bar, viz: { type: 'table' } })).toBe('FRANCE leads Net Revenue at 1,362,123,458.19.');
  });

  it('adds no line repeating a number tile’s figure, whatever its data', async () => {
    const { computeTileInsight } = await dashboardHelpers();
    const total = { status: 'ok', result: { columns: ['TOTAL'], rows: [{ TOTAL: 33_116_752_392.08 }], rowCount: 1, executionTime: 1 } } as any;
    expect(computeTileInsight(total, { i: 'card', x: 9, y: 0, w: 3, h: 2, viz: { type: 'kpi' }, block: { blockId: 'Total Net Revenue, 1997' } } as any)).toBeNull();
  });
});
