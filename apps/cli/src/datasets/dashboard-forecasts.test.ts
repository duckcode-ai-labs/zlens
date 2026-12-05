import { describe, expect, it } from 'vitest';
import type { DashboardGridItem, DatasetDescriptor } from '@zlens/core';
import { buildAppDigest } from '../schedule/app-digest.js';
import {
  advancedTileOperationProblem,
  attachUnusualChecks,
  expandDashboardForecastItems,
  expectedRangeMonitorProblem,
  expectedRangeRequestsFor,
  expectedRangesFromTiles,
  foldDashboardForecastTiles,
  forecastSeriesTileId,
  measureAddsUp,
  readExpectedRangeRequests,
} from './dashboard-forecasts.js';

const descriptor = {
  version: 1, id: 'orders', kind: 'block', sourceRevision: 'r1', snapshotId: 's1', label: 'Orders',
  contractRef: { kind: 'block_source', id: 'orders', fingerprint: 'c1' },
  binding: { sourceQualifiedId: 'orders', sourceRevision: 'r1', contractFingerprint: 'c1', state: 'valid' },
  lifecycle: 'certified', trust: 'certified', grain: { entityIds: ['order'], keyFields: ['order_id'] },
  fields: [
    { kind: 'physical', name: 'order_date', qualifiedId: 'o.order_date', type: 'date', role: 'time', status: 'approved', time: { grains: ['day', 'month'] } },
    { kind: 'physical', name: 'region', qualifiedId: 'o.region', type: 'string', role: 'dimension', status: 'approved' },
    { kind: 'measure', name: 'revenue', qualifiedId: 'o.revenue', aggregation: 'sum', from: 'amount', dependsOn: [], additivity: { entities: 'additive', time: 'additive' }, allowedAggs: ['sum'], status: 'approved' },
    { kind: 'measure', name: 'margin_rate', qualifiedId: 'o.margin_rate', aggregation: 'ratio', dependsOn: [], additivity: { entities: 'non_additive', time: 'non_additive' }, allowedAggs: ['ratio'], status: 'approved' },
  ],
  operations: ['filter', 'group', 'trend', 'compare'],
  execution: { route: 'governed_sql' },
} as unknown as DatasetDescriptor;

const trend: DashboardGridItem = {
  i: 'trend', x: 0, y: 0, w: 6, h: 4, sourceId: 'orders', sourceRevision: 'r1',
  query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] },
  viz: { type: 'line' },
};
const forecastItem: DashboardGridItem = {
  i: 'trend-forecast', x: 6, y: 0, w: 6, h: 6, sourceId: 'orders', sourceRevision: 'r1', title: 'Revenue: forecast',
  forecast: { version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month' },
  viz: { type: 'line' },
};
const today = new Date('2026-12-02T12:00:00Z');

/** 36 months of a steady seasonal series, newest first as the series query returns them. */
function seriesRows(months = 36, alias = 'period', valueAlias = 'value') {
  const season = [1.25, 0.85, 0.9, 1, 1, 1.05, 1.1, 0.95, 0.9, 1, 1.1, 1.2];
  return Array.from({ length: months }, (_, index) => {
    const date = new Date(Date.UTC(2026, 10 - months + 1 + index, 1));
    return { [alias]: date.toISOString(), [valueAlias]: Number((10000 * (1 + 0.012 * index) * season[date.getUTCMonth()]! * (1 + ((index * 7919) % 13 - 6) / 600)).toFixed(2)) };
  }).reverse();
}

describe('forecast tiles in the page run (advanced analytics in Apps)', () => {
  it('switch off (standard OSS): runs no query for a forecast tile and answers "not available here"; every other tile runs as before', () => {
    const expanded = expandDashboardForecastItems({ items: [trend, forecastItem], enabled: false, descriptorFor: () => descriptor, sourceErrorFor: () => undefined });
    expect(expanded.executionItems).toEqual([trend]);
    expect(expanded.executionOwners.size).toBe(0);
    const tiles: any[] = [{ tileId: 'trend', status: 'ok', result: { rows: [] } }];
    foldDashboardForecastTiles(tiles, expanded.runs, today);
    expect(tiles).toEqual([
      { tileId: 'trend', status: 'ok', result: { rows: [] } },
      { tileId: 'trend-forecast', tileType: 'forecast', title: 'Revenue: forecast', viz: { type: 'line' }, status: 'ok', forecast: { version: 1, status: 'unavailable', message: 'Forecast tiles are not available here, so this tile shows no data. The rest of the page is unchanged.' } },
    ]);
  });

  it('switch off (standard OSS): a page with no forecast tile expands to exactly its own items', () => {
    const items = [trend, { ...trend, i: 'kpi', viz: { type: 'kpi' as const } }];
    for (const enabled of [false, true]) {
      const expanded = expandDashboardForecastItems({ items, enabled, descriptorFor: () => descriptor, sourceErrorFor: () => undefined });
      expect(expanded.executionItems).toEqual(items);
      expect(expanded.runs.size).toBe(0);
    }
  });

  it('switch on: swaps the forecast tile for its governed series query and folds the rows back into one forecast', () => {
    const expanded = expandDashboardForecastItems({ items: [trend, forecastItem], enabled: true, descriptorFor: () => descriptor, sourceErrorFor: () => undefined });
    const series = expanded.executionItems.find((item) => item.i === forecastSeriesTileId('trend-forecast'));
    expect(series?.query).toEqual({ dimensions: [{ field: 'order_date', timeGrain: 'month', alias: 'period' }], measures: [{ measure: 'revenue', alias: 'value' }], orderBy: [{ alias: 'period', direction: 'desc' }] });
    expect(expanded.executionOwners.get(series!.i)).toBe('trend-forecast');
    const tiles: any[] = [
      { tileId: 'trend', status: 'ok', result: { rows: [] } },
      { tileId: series!.i, status: 'ok', result: { rows: seriesRows(), rowCount: 36, columnsMeta: [{ name: 'value', kind: 'currency', unit: 'USD' }] }, dataset: { trust: 'certified' } },
    ];
    foldDashboardForecastTiles(tiles, expanded.runs, today);
    expect(tiles.map((tile) => tile.tileId)).toEqual(['trend', 'trend-forecast']);
    const tile = tiles[1];
    expect(tile).toMatchObject({ tileType: 'forecast', status: 'ok', dataset: { trust: 'certified' }, forecast: { status: 'answered', unit: { kind: 'currency', currency: 'USD' } } });
    expect(tile.result).toBeUndefined();
    expect(tile.forecastEvidence).toMatchObject({ rowCount: 36 });
  });

  it('reads a semantic Dataset run, which answers with its own output names, not the asked period and value', () => {
    // A semantic run ignores the output names a query asks for: the series comes back under the names every
    // tile on that source reads (the time field and grain, the measure), so the forecast read no values.
    const semantic = { ...descriptor, kind: 'semantic', execution: { route: 'semantic', adapterId: 'native' } } as unknown as DatasetDescriptor;
    const expanded = expandDashboardForecastItems({ items: [forecastItem], enabled: true, descriptorFor: () => semantic, sourceErrorFor: () => undefined });
    const seriesId = forecastSeriesTileId('trend-forecast');
    const rows = seriesRows(36, 'order_date_month', 'revenue');
    const tiles: any[] = [{
      tileId: seriesId, status: 'ok', dataset: { trust: 'certified' },
      result: { columns: ['order_date_month', 'revenue'], rows, rowCount: 36, columnsMeta: [{ name: 'revenue', kind: 'currency', unit: 'USD', ref: 'measure:o.revenue' }] },
    }];
    foldDashboardForecastTiles(tiles, expanded.runs, today);
    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toMatchObject({ tileId: 'trend-forecast', status: 'ok', forecast: { status: 'answered', unit: { kind: 'currency', currency: 'USD' } } });
    expect(tiles[0].forecast.history).toHaveLength(36);
    expect(tiles[0].forecast.history[35].value).toBe(rows[0]!.revenue);
  });

  it('reads the asked names first, and no other column, so a result holding neither still reads no values', () => {
    const expanded = expandDashboardForecastItems({ items: [forecastItem], enabled: true, descriptorFor: () => descriptor, sourceErrorFor: () => undefined });
    const seriesId = forecastSeriesTileId('trend-forecast');
    // Both names present: the asked ones win.
    const both = seriesRows().map((row, index) => ({ ...row, order_date_month: '1999-01-01', revenue: index }));
    const asked: any[] = [{ tileId: seriesId, status: 'ok', result: { columns: ['period', 'value', 'order_date_month', 'revenue'], rows: both, rowCount: 36 } }];
    foldDashboardForecastTiles(asked, expanded.runs, today);
    expect(asked[0].forecast.history[35].value).toBe(seriesRows()[0]!.value);
    // Some other names: nothing is guessed.
    const other: any[] = [{ tileId: seriesId, status: 'ok', result: { columns: ['month_start', 'amount'], rows: seriesRows(36, 'month_start', 'amount'), rowCount: 36 } }];
    foldDashboardForecastTiles(other, expanded.runs, today);
    expect(other[0].forecast).toMatchObject({ status: 'refused', history: [] });
  });

  it('a tile the Dataset contract does not allow, or whose history did not run, says why', () => {
    const blocked = expandDashboardForecastItems({ items: [{ ...forecastItem, forecast: { ...forecastItem.forecast!, grain: 'quarter' } }], enabled: true, descriptorFor: () => descriptor, sourceErrorFor: () => undefined });
    const tiles: any[] = [];
    foldDashboardForecastTiles(tiles, blocked.runs, today);
    expect(tiles[0]).toMatchObject({ status: 'error', error: 'order_date does not support quarter periods.' });
    const ran = expandDashboardForecastItems({ items: [forecastItem], enabled: true, descriptorFor: () => descriptor, sourceErrorFor: () => undefined });
    const failed: any[] = [{ tileId: forecastSeriesTileId('trend-forecast'), status: 'error', error: 'The warehouse is asleep.' }];
    foldDashboardForecastTiles(failed, ran.runs, today);
    expect(failed).toEqual([{ tileId: 'trend-forecast', tileType: 'forecast', title: 'Revenue: forecast', viz: { type: 'line' }, status: 'error', error: 'The warehouse is asleep.' }]);
  });
});

describe('the "unusual" marker in the page run', () => {
  const marked = { ...trend, unusual: { version: 1 as const } };
  const rows = () => seriesRows(36, 'order_date_month', 'revenue').reverse().map((row, index) => (index === 35 ? { ...row, revenue: Number(row.revenue) * 0.6 } : row));

  it('switch off (standard OSS): leaves every tile exactly as it ran', () => {
    const tiles: any[] = [{ tileId: 'trend', status: 'ok', result: { rows: rows(), rowCount: 36 } }];
    const before = structuredClone(tiles);
    attachUnusualChecks({ tiles, items: [marked], enabled: false, requested: [{ tileId: 'trend', level: 0.99 }], additiveFor: () => true, today });
    expect(tiles).toEqual(before);
  });

  it('switch on: checks a marked line and any tile a scheduled monitor asks for, and nothing else', () => {
    const tiles: any[] = [
      { tileId: 'trend', status: 'ok', result: { rows: rows(), rowCount: 36 } },
      { tileId: 'plain', status: 'ok', result: { rows: rows(), rowCount: 36 } },
    ];
    attachUnusualChecks({ tiles, items: [marked, { ...trend, i: 'plain' }], enabled: true, requested: [{ tileId: 'plain', level: 0.95 }], additiveFor: () => true, today });
    expect(tiles[0].unusual).toMatchObject({ status: 'checked', unusual: true, direction: 'below', level: 0.99 });
    expect(tiles[0].expectedRangeChecks).toBeUndefined();
    expect(tiles[1].unusual).toBeUndefined();
    expect(tiles[1].expectedRangeChecks).toEqual([expect.objectContaining({ status: 'checked', level: 0.95 })]);
  });

  it('reads the requests a scheduled run sends, dropping bad ones', () => {
    expect(readExpectedRangeRequests([{ tileId: 'trend' }, { tileId: 'x', level: 0.95 }, { tileId: '', level: 0.99 }, { tileId: 'y', level: 0.5 }, 'nope'])).toEqual([
      { tileId: 'trend', level: 0.99 },
      { tileId: 'x', level: 0.95 },
    ]);
    expect(readExpectedRangeRequests(undefined)).toEqual([]);
  });

  it('knows which measures add up', () => {
    expect(measureAddsUp(descriptor, 'revenue')).toBe(true);
    expect(measureAddsUp(descriptor, 'margin_rate')).toBe(false);
    expect(measureAddsUp(undefined, 'revenue')).toBe(false);
  });
});

describe('monitor "outside the expected range" in a scheduled run', () => {
  const monitors = [
    { id: 'm1', binding: 'trend.revenue', when: { kind: 'outside_expected_range' as const } },
    { id: 'm2', binding: 'trend.revenue', when: { kind: 'threshold' as const, op: '<' as const, value: 1 } },
  ];

  it('asks the page run for the checks its monitors need, and nothing for other conditions', () => {
    expect(expectedRangeRequestsFor(monitors, ['trend', 'kpi'])).toEqual([{ tileId: 'trend', level: 0.99 }]);
    expect(expectedRangeRequestsFor([monitors[1]!], ['trend'])).toEqual([]);
  });

  it('reads the check the page run returned, and fires in the digest when the latest month is outside its range', () => {
    const rows = seriesRows(36, 'order_date_month', 'revenue').reverse().map((row, index) => (index === 35 ? { ...row, revenue: Number(row.revenue) * 0.6 } : row));
    const tiles: any[] = [{ tileId: 'trend', status: 'ok', result: { rows, rowCount: 36 } }];
    attachUnusualChecks({ tiles, items: [trend], enabled: true, requested: expectedRangeRequestsFor(monitors, ['trend']), additiveFor: () => true, today });
    const expected = expectedRangesFromTiles(monitors, tiles.map((tile) => ({ tileId: tile.tileId, raw: tile })));
    expect(expected['trend.revenue']).toMatchObject({ status: 'checked', unusual: true });
    const digest = buildAppDigest({
      appTitle: 'Commerce', pageTitle: 'Overview', items: [{ i: 'trend', title: 'Revenue by month' }],
      tiles: [{ tileId: 'trend', status: 'ok', columns: [], rows: [], rowCount: 36, raw: tiles[0] }],
      catalog: {}, monitors: [monitors[0]!], expectedRanges: expected, previous: null, runAt: '2026-12-02T08:00:00.000Z',
    });
    expect(digest.firing).toHaveLength(1);
    expect(digest.firing[0]!.message).toMatch(/^Revenue in November 2026 is \$?[\d,.]+, below its expected range/);
  });

  it('switch off (standard OSS): the runtime returned no check, so the monitor says it was not checked and the digest stays quiet', () => {
    const tiles = [{ tileId: 'trend', raw: { tileId: 'trend', status: 'ok' } }];
    const expected = expectedRangesFromTiles(monitors, tiles);
    expect(expected).toEqual({});
    const digest = buildAppDigest({
      appTitle: 'Commerce', pageTitle: 'Overview', items: [{ i: 'trend', title: 'Revenue by month' }],
      tiles: [{ tileId: 'trend', status: 'ok', columns: [], rows: [], rowCount: 0, raw: tiles[0]!.raw }],
      catalog: {}, monitors: [monitors[0]!], expectedRanges: expected, previous: null, runAt: '2026-12-02T08:00:00.000Z',
    });
    expect(digest.firing).toEqual([]);
    expect(digest.evaluations[0]).toMatchObject({ status: 'missing', message: 'trend.revenue was not checked: the expected range is not available here.' });
  });

  it('a new alert must watch one measure over time on this page', () => {
    expect(expectedRangeMonitorProblem([trend], 'trend.revenue')).toBeUndefined();
    expect(expectedRangeMonitorProblem([trend], 'trend.orders')).toBe('An expected-range alert on this chart watches revenue.');
    expect(expectedRangeMonitorProblem([{ ...trend, query: { ...trend.query!, dimensions: [...trend.query!.dimensions, { field: 'region' }] } }], 'trend.revenue'))
      .toBe('An expected-range alert watches a chart of one measure over time, with no other split.');
    expect(expectedRangeMonitorProblem([forecastItem], 'trend-forecast.revenue')).toBe('An expected-range alert watches a chart over time built from a Dataset on this page.');
  });
});

describe('Studio may add these only where the switch is on', () => {
  it('names an edit that adds a forecast tile or the marker, and lets every other edit through', () => {
    expect(advancedTileOperationProblem([{ type: 'add_tile', pageId: 'p', tile: forecastItem }])).toBe('Forecast tiles and the unusual marker are not available here.');
    expect(advancedTileOperationProblem([{ type: 'update_tile', pageId: 'p', tileId: 'trend', patch: { unusual: { version: 1 } } }])).toBe('Forecast tiles and the unusual marker are not available here.');
    expect(advancedTileOperationProblem([{ type: 'update_tile', pageId: 'p', tileId: 'trend', patch: { unusual: null } }])).toBeUndefined();
    expect(advancedTileOperationProblem([{ type: 'set_layout', pageId: 'p', layout: { items: [forecastItem] } }, { type: 'add_tile', pageId: 'p', tile: trend }])).toBeUndefined();
  });
});
