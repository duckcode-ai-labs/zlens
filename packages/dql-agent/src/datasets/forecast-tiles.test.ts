import { describe, expect, it } from 'vitest';
import type { DashboardForecastDefinition, DatasetDescriptor, TileQuery } from '@zlens/core';
import { checkTileUnusual, completeSeriesPoints, foldForecastTile, planForecastTile, seriesUnitFromColumnsMeta } from './forecast-tiles.js';

const descriptor: DatasetDescriptor = {
  version: 1,
  id: 'app:block:commerce:orders',
  kind: 'block',
  sourceRevision: 'sha256:source-v1',
  snapshotId: 'snapshot-1',
  contractRef: { kind: 'block_source', id: 'commerce::block::orders', fingerprint: 'sha256:contract-v1' },
  binding: { sourceQualifiedId: 'commerce::block::orders', sourceRevision: 'sha256:source-v1', contractFingerprint: 'sha256:contract-v1', state: 'valid' },
  label: 'Orders',
  lifecycle: 'certified',
  trust: 'certified',
  grain: { entityIds: ['commerce:entity:order_line'], keyFields: ['order_line_id'] },
  fields: [
    { kind: 'physical', name: 'order_line_id', qualifiedId: 'commerce:field:order_line_id', type: 'string', role: 'key', status: 'approved' },
    { kind: 'physical', name: 'order_date', qualifiedId: 'commerce:field:order_date', type: 'date', role: 'time', status: 'approved', time: { grains: ['day', 'month'], primary: true } },
    { kind: 'physical', name: 'region', qualifiedId: 'commerce:field:region', type: 'string', role: 'dimension', status: 'approved' },
    { kind: 'physical', name: 'net_amount', qualifiedId: 'commerce:field:net_amount', type: 'number', role: 'attribute', status: 'approved' },
    {
      kind: 'measure', name: 'revenue', qualifiedId: 'commerce:measure:revenue', aggregation: 'sum', from: 'net_amount', dependsOn: ['net_amount'],
      additivity: { entities: 'additive', time: 'additive' }, allowedAggs: ['sum'], status: 'approved',
    },
    {
      kind: 'measure', name: 'draft_margin', qualifiedId: 'commerce:measure:draft_margin', aggregation: 'sum', from: 'net_amount', dependsOn: ['net_amount'],
      additivity: { entities: 'additive', time: 'additive' }, allowedAggs: ['sum'], status: 'review_required',
    },
  ],
  operations: ['filter', 'group', 'trend', 'compare'],
  execution: { route: 'governed_sql' },
};

const definition: DashboardForecastDefinition = { version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month', horizon: 2 };

/** A steady seasonal monthly series with growth, `months` long, ending the month before `endBefore`. */
function monthlyRows(months: number, endBefore = '2026-12-01', alias = 'period', valueAlias = 'value'): Array<Record<string, unknown>> {
  const season = [1.25, 0.85, 0.9, 1, 1, 1.05, 1.1, 0.95, 0.9, 1, 1.1, 1.2];
  const [year, month] = endBefore.split('-').map(Number) as [number, number];
  return Array.from({ length: months }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1 - months + index, 1));
    const wiggle = ((index * 7919) % 13 - 6) / 600;
    return { [alias]: date.toISOString(), [valueAlias]: Number((10000 * (1 + 0.012 * index) * season[date.getUTCMonth()]! * (1 + wiggle)).toFixed(2)) };
  });
}

const today = new Date('2026-12-02T12:00:00Z');

describe('forecast tiles over a governed Dataset (advanced analytics in Apps)', () => {
  it('plans one governed query: the approved measure by the approved time field at the grain, newest first', () => {
    const planned = planForecastTile(definition, descriptor);
    expect(planned).toEqual({
      status: 'ready',
      plan: {
        query: {
          dimensions: [{ field: 'order_date', timeGrain: 'month', alias: 'period' }],
          measures: [{ measure: 'revenue', alias: 'value' }],
          orderBy: [{ alias: 'period', direction: 'desc' }],
        },
        measure: { field: 'revenue', label: 'Revenue' },
        grain: 'month',
        horizon: 2,
        level: 0.8,
        gaps: 'zero',
      },
    });
  });

  it('blocks a measure nobody approved, a field that is not time, and a grain the field does not have', () => {
    expect(planForecastTile({ ...definition, measure: 'draft_margin' }, descriptor)).toMatchObject({ status: 'blocked', reason: 'draft_margin is not an approved measure of Orders.' });
    expect(planForecastTile({ ...definition, timeField: 'region' }, descriptor)).toMatchObject({ status: 'blocked', reason: 'region is not an approved time field of Orders.' });
    expect(planForecastTile({ ...definition, grain: 'quarter' }, descriptor)).toMatchObject({ status: 'blocked', reason: 'order_date does not support quarter periods.' });
  });

  it('forecasts with the range the backtest earned, leaves the running month out, and never says Certified', () => {
    const planned = planForecastTile(definition, descriptor);
    if (planned.status !== 'ready') throw new Error(planned.reason);
    const rows = [...monthlyRows(36), { period: '2026-12-01T00:00:00.000Z', value: 900 }].reverse();
    const forecast = foldForecastTile({ plan: planned.plan, rows, unit: { kind: 'currency', currency: 'USD' }, today });
    expect(forecast.status).toBe('answered');
    if (forecast.status !== 'answered') return;
    expect(['forecast_backtested', 'baseline_forecast']).toContain(forecast.line.id);
    expect(forecast.droppedPartial).toEqual({ period: '2026-12-01', label: 'December 2026' });
    expect(forecast.history).toHaveLength(36);
    expect(forecast.history[0]).toMatchObject({ period: '2023-12-01', label: 'December 2023' });
    expect(forecast.points.map((point) => point.label)).toEqual(['December 2026', 'January 2027']);
    for (const point of forecast.points) expect(point.rounded.low).toBeLessThanOrEqual(point.rounded.value);
    expect(forecast.backtest.tested).toBeGreaterThan(0);
    expect(JSON.stringify(forecast)).not.toMatch(/certified/i);
  });

  it('a history too short for the engine is Not in this data with its reason, and no forecast', () => {
    const planned = planForecastTile(definition, descriptor);
    if (planned.status !== 'ready') throw new Error(planned.reason);
    const forecast = foldForecastTile({ plan: planned.plan, rows: monthlyRows(10), today });
    expect(forecast).toMatchObject({ status: 'refused', reason: 'short_history' });
    expect(forecast.status === 'refused' && forecast.message).toContain('needs at least 12 points and 2 full seasons');
    expect('points' in forecast).toBe(false);
  });

  it('says when a result cut at the screen cap held only the latest periods', () => {
    const planned = planForecastTile(definition, descriptor);
    if (planned.status !== 'ready') throw new Error(planned.reason);
    const forecast = foldForecastTile({ plan: planned.plan, rows: monthlyRows(30), today, totalRows: 48 });
    expect(forecast.historyCut).toEqual({ read: 30, total: 48 });
  });
});

const lineQuery: TileQuery = { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }], orderBy: [{ alias: 'order_date_month', direction: 'asc' }] };

describe('the "unusual" marker on a line tile', () => {
  const rows = (drop: number) => monthlyRows(36, '2026-12-01', 'order_date_month', 'revenue').map((row, index, all) => (index === all.length - 1 ? { ...row, revenue: Number(row.revenue) * drop } : row));

  it('marks a latest complete month far below its expected range, with the range, its level and how often it held', () => {
    const check = checkTileUnusual({ query: lineQuery, rows: rows(0.6), columnsMeta: [{ name: 'revenue', kind: 'currency', unit: 'USD' }], additive: true, today });
    expect(check).toMatchObject({ status: 'checked', unusual: true, direction: 'below', level: 0.99, column: 'revenue', target: { period: '2026-11-01', label: 'November 2026' } });
    if (check.status !== 'checked') return;
    expect(check.line.id).toBe('unusual_vs_history');
    expect(check.line.sentence).toMatch(/^Revenue in November 2026 was \$[\d,.]+, below the range expected from the last \d+ months \(\$[\d,]+ to \$[\d,]+, a 99% range\)\. A range built this way held for \d+ of the \d+ months checked before it\.$/);
  });

  it('leaves a normal latest month unmarked, and draws nothing when the history is too short', () => {
    expect(checkTileUnusual({ query: lineQuery, rows: rows(1), additive: true, today })).toMatchObject({ status: 'checked', unusual: false, direction: 'inside' });
    expect(checkTileUnusual({ query: lineQuery, rows: rows(1).slice(-10), additive: true, today })).toMatchObject({ status: 'not_checked', reason: 'short_history' });
  });

  it('checks only one series over time, and not a cut result that may miss the latest period', () => {
    expect(checkTileUnusual({ query: { ...lineQuery, dimensions: [...lineQuery.dimensions, { field: 'region' }] }, rows: rows(1), today }))
      .toMatchObject({ status: 'not_checked', reason: 'split_series' });
    expect(checkTileUnusual({ query: { dimensions: [{ field: 'region' }], measures: [{ measure: 'revenue' }] }, rows: [], today }))
      .toMatchObject({ status: 'not_checked', reason: 'not_a_series' });
    expect(checkTileUnusual({ query: lineQuery, rows: rows(0.6), additive: true, today, totalRows: 900 })).toMatchObject({ status: 'not_checked', reason: 'history_cut' });
    const newestFirst = { ...lineQuery, orderBy: [{ alias: 'order_date_month', direction: 'desc' as const }] };
    expect(checkTileUnusual({ query: newestFirst, rows: rows(0.6).reverse(), additive: true, today, totalRows: 900 })).toMatchObject({ status: 'checked', unusual: true });
  });
});

describe('the long-gap rule on tiles: a history with a full season or more with no row is read from after it, and says so', () => {
  // 60 months to November 2026 with no row for the 14 months from October 2022: 10 months, the gap, then 36 months.
  const withGap = (rows: Array<Record<string, unknown>>) => rows.filter((_, index) => index < 10 || index >= 24);
  const SENTENCE = 'The history starts in December 2023: the 14 months before it have no rows.';

  it('a forecast tile forecasts from the 36 months after the gap, as from those months alone, and says where they start', () => {
    const planned = planForecastTile(definition, descriptor);
    if (planned.status !== 'ready') throw new Error(planned.reason);
    const rows = monthlyRows(60);
    const forecast = foldForecastTile({ plan: planned.plan, rows: withGap(rows), today });
    // Main refused it: "14 months inside the series have no value (the first is December 2022)".
    if (forecast.status !== 'answered') throw new Error(forecast.status === 'refused' ? forecast.message : forecast.status);
    expect(forecast.startsAfterGap).toEqual({ period: '2023-12-01', label: 'December 2023', sentence: SENTENCE });
    expect(forecast.history).toHaveLength(36);
    expect(forecast.history[0]).toMatchObject({ period: '2023-12-01', label: 'December 2023' });
    const alone = foldForecastTile({ plan: planned.plan, rows: rows.slice(24), today });
    if (alone.status !== 'answered') throw new Error(alone.status);
    const { startsAfterGap, checks, ...rest } = forecast;
    const { checks: aloneChecks, ...aloneRest } = alone;
    expect(rest).toEqual(aloneRest);
    expect(checks.slice(1)).toEqual(aloneChecks.slice(1));
    expect(startsAfterGap?.sentence).toBe(SENTENCE);
  });

  it('a forecast tile whose history after the gap is too short is Not in this data, with both facts', () => {
    const planned = planForecastTile(definition, descriptor);
    if (planned.status !== 'ready') throw new Error(planned.reason);
    const forecast = foldForecastTile({ plan: planned.plan, rows: monthlyRows(60).filter((_, index) => index < 10 || index >= 45), today });
    expect(forecast).toMatchObject({ status: 'refused', reason: 'short_history' });
    expect(forecast.status === 'refused' && forecast.message).toMatch(/needs at least 12 points and 2 full seasons, 24 months\. The history starts in September 2025: the 35 months before it have no rows\.$/);
  });

  it('the "unusual" marker checks the latest month against the months after the gap, and its sentence says where they start', () => {
    const rows = monthlyRows(60, '2026-12-01', 'order_date_month', 'revenue').map((row, index, all) => (index === all.length - 1 ? { ...row, revenue: Number(row.revenue) * 0.6 } : row));
    for (const additive of [true, false]) {
      const check = checkTileUnusual({ query: lineQuery, rows: withGap(rows), additive, today });
      // Main did not check it ("14 months inside the series have no value (the first is December 2022)"): no marker.
      if (check.status !== 'checked') throw new Error(check.message);
      expect(check).toMatchObject({ unusual: true, direction: 'below', target: { period: '2026-11-01' }, startsAfterGap: { period: '2023-12-01', sentence: SENTENCE } });
      expect(check.line.sentence.endsWith(` ${SENTENCE}`)).toBe(true);
      const alone = checkTileUnusual({ query: lineQuery, rows: rows.slice(24), additive, today });
      if (alone.status !== 'checked') throw new Error(alone.message);
      expect(check.line.sentence).toBe(`${alone.line.sentence} ${SENTENCE}`);
      expect([check.expected, check.low, check.high, check.historyPoints, check.tested, check.held]).toEqual([alone.expected, alone.low, alone.high, alone.historyPoints, alone.tested, alone.held]);
    }
  });
});

describe('series helpers', () => {
  it('reads one value per complete period and the unit from the column metadata', () => {
    const series = completeSeriesPoints([
      { p: '2026-10-01T00:00:00.000Z', v: '10.5' },
      { p: new Date('2026-11-01T00:00:00Z'), v: null },
      { p: '2026-12-01', v: 3 },
    ], 'p', 'v', 'month', today);
    expect(series).toEqual({ points: [{ period: '2026-10-01', value: 10.5 }, { period: '2026-11-01', value: null }], droppedPartial: '2026-12-01' });
    expect(seriesUnitFromColumnsMeta([{ name: 'v', kind: 'currency', unit: 'EUR' }], 'v')).toEqual({ kind: 'currency', currency: 'EUR' });
    expect(seriesUnitFromColumnsMeta([{ name: 'v', kind: 'number' }], 'v')).toBeUndefined();
  });
});
