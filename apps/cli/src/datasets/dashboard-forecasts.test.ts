import { describe, expect, it } from 'vitest';
import { forecastTileTrustWords, savedQueryResultDescriptor, type DashboardGridItem, type DatasetDescriptor } from '@zlens/core';
import { buildAppDigest } from '../schedule/app-digest.js';
import {
  advancedTileOperationProblem,
  appSourceAiWritten,
  attachUnusualChecks,
  expandDashboardForecastItems,
  expectedRangeMonitorProblem,
  expectedRangeRequestsFor,
  expectedRangesFromTiles,
  foldDashboardForecastTiles,
  forecastSeriesTileId,
  forecastTileBasis,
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

describe('a forecast tile\'s first label: only what its data earned (B11)', () => {
  // Test 1: "Cancelled flights by day" was an Ask answer added to an App, so a saved query of SQL the AI wrote that
  // nobody certified (#443). Its tile said "Not certified yet"; the forecast built on it said "From Metrics".
  const askAnswer = savedQueryResultDescriptor({
    sourceId: 'app:block:general:ask-daily', sourceRevision: 'sha256:r1', savedQuery: 'cancelled_flights_by_day',
    qualifiedId: 'general::block::cancelled_flights_by_day', lifecycle: 'draft', certified: false,
    columns: [{ name: 'FL_DATE', type: 'DATE' }, { name: 'CANCELLED_FLIGHTS', type: 'BIGINT' }], groupBy: ['FL_DATE'], typesFrom: 'run',
  })!;
  const dailyForecast: DashboardGridItem = {
    i: 'cancellations-forecast', x: 0, y: 0, w: 6, h: 6, sourceId: askAnswer.id, sourceRevision: askAnswer.sourceRevision, title: 'Cancelled flights: forecast',
    forecast: { version: 1, measure: 'CANCELLED_FLIGHTS', timeField: 'FL_DATE', grain: 'month' },
    viz: { type: 'line' },
  };
  const covered = { outcome: 'covered', adaptations: [] };

  function forecastOver(input: { descriptor: DatasetDescriptor; item?: DashboardGridItem; aiWritten?: boolean; dataset: Record<string, unknown> }) {
    const item = input.item ?? dailyForecast;
    const expanded = expandDashboardForecastItems({
      items: [item], enabled: true, descriptorFor: () => input.descriptor, sourceErrorFor: () => undefined,
      ...(input.aiWritten === undefined ? {} : { aiWrittenFor: () => input.aiWritten! }),
    });
    const tiles: any[] = [{ tileId: forecastSeriesTileId(item.i), status: 'ok', result: { rows: seriesRows(), rowCount: 36 }, dataset: input.dataset }];
    foldDashboardForecastTiles(tiles, expanded.runs, today);
    expect(tiles[0]).toMatchObject({ tileId: item.i, tileType: 'forecast', status: 'ok', forecast: { status: 'answered' } });
    return tiles[0].forecast;
  }

  it('an Ask answer nobody certified is AI-generated, not From Metrics', () => {
    const forecast = forecastOver({ descriptor: askAnswer, aiWritten: true, dataset: { trust: 'review_required', validation: covered } });
    expect(forecast.basis).toBe('ai_generated');
    expect(forecastTileTrustWords(forecast)).toBe('AI-generated');
  });

  it('the same saved query once someone certified it is From Metrics: a certified query is a governed definition', () => {
    const certifiedAnswer = { ...askAnswer, lifecycle: 'certified', trust: 'certified' } as DatasetDescriptor;
    const forecast = forecastOver({ descriptor: certifiedAnswer, aiWritten: true, dataset: { trust: 'certified', validation: covered } });
    expect(forecast.basis).toBe('governed');
    expect(forecastTileTrustWords(forecast)).toBe('From Metrics');
  });

  it('a certified saved query read beyond what it certifies is not From Metrics', () => {
    const certifiedAnswer = { ...askAnswer, lifecycle: 'certified', trust: 'certified' } as DatasetDescriptor;
    const topRows = { outcome: 'adapted', adaptations: [{ kind: 'saved_query_rollup', message: 'Totals only the top rows.', topRowsOnly: 10 }] };
    expect(forecastOver({ descriptor: certifiedAnswer, aiWritten: false, dataset: { trust: 'certified', validation: topRows } }).basis).toBe('not_governed');
    expect(forecastOver({ descriptor: certifiedAnswer, aiWritten: true, dataset: { trust: 'certified', validation: topRows } }).basis).toBe('ai_generated');
  });

  it('a semantic model\'s metric is From Metrics, unless the history went through a join nobody certified', () => {
    const semantic = { ...descriptor, kind: 'semantic', lifecycle: 'draft', trust: 'review_required', execution: { route: 'semantic', adapterId: 'native' } } as unknown as DatasetDescriptor;
    const governed = forecastOver({ descriptor: semantic, item: forecastItem, dataset: { trust: 'review_required', validation: covered } });
    expect(governed.basis).toBe('governed');
    expect(forecastTileTrustWords(governed)).toBe('From Metrics');
    const joined = forecastOver({ descriptor: semantic, item: forecastItem, dataset: { trust: 'review_required', validation: covered, joins: [{ id: 'j', table: 'customers', trust: 'review_required', sentence: 'Drafted.' }] } });
    expect(joined.basis).toBe('not_governed');
  });

  it('a person\'s own data nobody certified (not decided by the contract) reads no higher than its own label', () => {
    const own = { ...descriptor, lifecycle: 'draft', trust: 'review_required' } as DatasetDescriptor;
    const forecast = forecastOver({ descriptor: own, item: forecastItem, aiWritten: false, dataset: { trust: 'review_required', validation: covered } });
    expect(forecast.basis).toBe('not_governed');
    expect(forecastTileTrustWords(forecast)).toBe('AI-generated');
    // Without the runtime saying who wrote the source, an uncertified source is never From Metrics either.
    expect(forecastOver({ descriptor: askAnswer, dataset: { trust: 'review_required', validation: covered } }).basis).toBe('not_governed');
  });

  it('a refused forecast stays Not in this data, whoever wrote its source', () => {
    const expanded = expandDashboardForecastItems({ items: [dailyForecast], enabled: true, descriptorFor: () => askAnswer, sourceErrorFor: () => undefined, aiWrittenFor: () => true });
    const tiles: any[] = [{ tileId: forecastSeriesTileId(dailyForecast.i), status: 'ok', result: { rows: seriesRows(10), rowCount: 10 }, dataset: { trust: 'review_required' } }];
    foldDashboardForecastTiles(tiles, expanded.runs, today);
    expect(tiles[0].forecast).toMatchObject({ status: 'refused' });
    expect(tiles[0].forecast.basis).toBeUndefined();
    expect(forecastTileTrustWords(tiles[0].forecast)).toBe('Not in this data');
  });

  it('switch off (standard OSS): runs no query and answers "not available here" exactly as before, with no first label from the data', () => {
    let asked = 0;
    const expanded = expandDashboardForecastItems({
      items: [trend, dailyForecast], enabled: false, descriptorFor: () => askAnswer, sourceErrorFor: () => undefined,
      aiWrittenFor: () => { asked += 1; return true; },
    });
    expect(expanded.executionItems).toEqual([trend]);
    expect(asked).toBe(0);
    const tiles: any[] = [];
    foldDashboardForecastTiles(tiles, expanded.runs, today);
    expect(tiles).toEqual([{
      tileId: 'cancellations-forecast', tileType: 'forecast', title: 'Cancelled flights: forecast', viz: { type: 'line' }, status: 'ok',
      forecast: { version: 1, status: 'unavailable', message: 'Forecast tiles are not available here, so this tile shows no data. The rest of the page is unchanged.' },
    }]);
    expect(forecastTileTrustWords(tiles[0].forecast)).toBe('Not available here');
  });

  it('reads who wrote a source from its block declaration, else from the tags its record carries', () => {
    const record = { kind: 'block', sourcePath: '_drafts/cancelled_flights_by_day.dql', tags: ['ask-generated', 'app-source'] };
    // An Ask answer added to an App (#443) carries the ask-generated tag.
    expect(appSourceAiWritten(record, [])).toBe(true);
    // Ask's own draft fields say so too, whatever its tags.
    expect(appSourceAiWritten({ ...record, tags: ['app-source'] }, [{ filePath: record.sourcePath, tags: ['app-source'], draftMetadata: { sourceQuestion: 'How many flights were cancelled each day?' } } as never])).toBe(true);
    // A person's own saved query, and a semantic model, are not AI-written.
    expect(appSourceAiWritten({ ...record, tags: ['finance'] }, [{ filePath: record.sourcePath, tags: ['finance'] } as never])).toBe(false);
    expect(appSourceAiWritten({ kind: 'semantic', sourcePath: 'semantic:orders', tags: ['ai-generated'] }, [])).toBe(false);
    expect(appSourceAiWritten(undefined, [])).toBe(false);
  });

  it('decides from the run\'s own evidence, never the tile\'s claims', () => {
    const query = { dimensions: [{ field: 'FL_DATE', timeGrain: 'month', alias: 'period' }], measures: [{ measure: 'CANCELLED_FLIGHTS', alias: 'value' }] } as never;
    // A series that ran as review-required is not governed, whatever the layout item says about itself.
    expect(forecastTileBasis({ query, series: { tileId: 's', status: 'ok', trustState: 'review_required', dataset: { trust: 'review_required', validation: covered } }, semantic: false, aiWritten: false })).toBe('not_governed');
    expect(forecastTileBasis({ query, series: { tileId: 's', status: 'ok', dataset: { trust: 'certified', validation: covered } }, semantic: false, aiWritten: true })).toBe('governed');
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

  it('the long-gap rule: a series with 14 months with no row is checked on the months after them, and the monitor fires', () => {
    // 60 months to November 2026, no row for the 14 months from October 2022, the latest month far below its range.
    const oldestFirst = seriesRows(60, 'order_date_month', 'revenue').reverse();
    const rows = oldestFirst.filter((_, index) => index < 10 || index >= 24).map((row, index, all) => (index === all.length - 1 ? { ...row, revenue: Number(row.revenue) * 0.6 } : row)).reverse();
    const tiles: any[] = [{ tileId: 'trend', status: 'ok', result: { rows, rowCount: rows.length } }];
    attachUnusualChecks({ tiles, items: [trend], enabled: true, requested: expectedRangeRequestsFor(monitors, ['trend']), additiveFor: () => true, today });
    const expected = expectedRangesFromTiles(monitors, tiles.map((tile) => ({ tileId: tile.tileId, raw: tile })));
    // Main did not check it ("14 months inside the series have no value (the first is December 2022)"), so it never fired.
    expect(expected['trend.revenue']).toMatchObject({ status: 'checked', unusual: true, startsAfterGap: { period: '2023-12-01' } });
    const digest = buildAppDigest({
      appTitle: 'Commerce', pageTitle: 'Overview', items: [{ i: 'trend', title: 'Revenue by month' }],
      tiles: [{ tileId: 'trend', status: 'ok', columns: [], rows: [], rowCount: rows.length, raw: tiles[0] }],
      catalog: {}, monitors: [monitors[0]!], expectedRanges: expected, previous: null, runAt: '2026-12-02T08:00:00.000Z',
    });
    expect(digest.firing).toHaveLength(1);
    expect(digest.firing[0]!.message).toMatch(/^Revenue in November 2026 is \$?[\d,.]+, below its expected range \(.*\)\. The history starts in December 2023: the 14 months before it have no rows\.$/);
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
