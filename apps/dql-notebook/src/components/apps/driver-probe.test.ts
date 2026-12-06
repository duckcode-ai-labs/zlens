import { describe, expect, it } from 'vitest';
import { appTileQuestionsFor, driverPeriodLabel, isSemanticDatasetTile, driverProbeFor, explainablePeriod, filtersForNewDriverTile, formatDriverNumber, formatDriverShare, whyNotOffered } from './driver-probe';
import { appAiStarters, appTileQuestionsOffered } from './app-ai-focus';

const trend = {
  i: 'trend', x: 0, y: 0, w: 6, h: 4, sourceId: 'ds', viz: { type: 'line' },
  query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] },
} as never;
const tile = (rows: Array<Record<string, unknown>>) => ({ tileId: 'trend', status: 'ok', result: { columns: [], rows, rowCount: rows.length, executionTime: 1 } }) as never;
const today = new Date('2026-09-23T12:00:00Z');

describe('"Why did it move?" probe (RFC 0008 step 7)', () => {
  it('explains the latest period a trend tile shows', () => {
    const rows = [{ order_date_month: '2026-01-01T00:00:00.000Z' }, { order_date_month: '2026-03-01T00:00:00.000Z' }, { order_date_month: '2026-02-01' }];
    expect(driverProbeFor(trend, tile(rows), 'previous_period', today)).toEqual({
      version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month', anchor: '2026-03-01', comparison: 'previous_period', dimensions: ['*'],
    });
  });

  it('skips a period still running today', () => {
    expect(explainablePeriod(['2026-08-01', '2026-09-01'], 'month', today)).toBe('2026-08-01');
    expect(explainablePeriod(['2026-09-01'], 'month', today)).toBe('2026-09-01');
    expect(explainablePeriod(['2026-09-21', '2026-09-14'], 'week', today)).toBe('2026-09-14');
  });

  it('offers nothing for tiles without a time grain, without rows, or without a Dataset', () => {
    expect(driverProbeFor({ ...(trend as object), query: { dimensions: [{ field: 'region' }], measures: [{ measure: 'revenue' }] } } as never, tile([{ region: 'US' }]))).toBeNull();
    expect(driverProbeFor(trend, tile([]))).toBeNull();
    expect(driverProbeFor({ ...(trend as object), sourceId: undefined } as never, tile([{ order_date_month: '2026-03-01' }]))).toBeNull();
  });

  it('offers the App panel\'s tile questions where the driver analysis can run (wave 4, layer B)', () => {
    const rows = [{ order_date_month: '2026-07-01' }, { order_date_month: '2026-08-01' }];
    expect(appTileQuestionsFor(trend, tile(rows))).toEqual(['why', 'unusual', 'next']);
    // Split by a second field: one change to explain, no single series to check or forecast.
    const split = { ...(trend as object), query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }, { field: 'region' }], measures: [{ measure: 'revenue' }] } } as never;
    expect(appTileQuestionsFor(split, tile(rows.map((row) => ({ ...row, region: 'EU' }))))).toEqual(['why']);
    expect(appTileQuestionsFor(trend, tile([]))).toEqual([]);
    expect(appTileQuestionsFor({ ...(trend as object), sourceId: undefined } as never, tile(rows))).toEqual([]);
  });

  it('offers a semantic model\'s Dataset tile only "Is this unusual?": no starter that can only fail (layer B review)', () => {
    const rows = [{ order_date_month: '2026-07-01' }, { order_date_month: '2026-08-01' }];
    const semantic = { ...(trend as object), sourceId: 'app:semantic:commerce:74ff4456be9ecc206456' } as never;
    expect(isSemanticDatasetTile(semantic)).toBe(true);
    expect(isSemanticDatasetTile(trend)).toBe(false);
    expect(appTileQuestionsFor(semantic, tile(rows))).toEqual(['unusual']);
    const split = { ...(semantic as object), query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }, { field: 'region' }], measures: [{ measure: 'revenue' }] } } as never;
    expect(appTileQuestionsFor(split, tile(rows.map((row) => ({ ...row, region: 'EU' }))))).toEqual([]);
  });

  it('offers no "Why did it change?" where the page run says the tile\'s data cannot compare periods (B13)', () => {
    // Test 1: "Cancelled Flights by day", a line built from the fields of an Ask answer added to an App (a saved query),
    // offered "Why did it change?" and then refused: its data does not allow period comparisons.
    const rows = [{ order_date_month: '2026-07-01' }, { order_date_month: '2026-08-01' }];
    const reason = 'This tile is built on a saved query, which does not offer period comparisons, so ZLens cannot split its change by period.';
    const marked = (shown: Array<Record<string, unknown>>) => ({ ...(tile(shown) as object), questionsNotOffered: { why: reason } }) as never;
    expect(appTileQuestionsFor(trend, marked(rows))).toEqual(['unusual', 'next']);
    expect(whyNotOffered(marked(rows))).toBe(reason);
    const split = { ...(trend as object), query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }, { field: 'region' }], measures: [{ measure: 'revenue' }] } } as never;
    expect(appTileQuestionsFor(split, marked(rows.map((row) => ({ ...row, region: 'EU' }))))).toEqual([]);
    // The App panel's starters follow: "Is this unusual?" and "What's next?" with the new answers on, nothing with them off.
    const focus = { kind: 'tile' as const, tileId: 'trend', title: 'Cancelled Flights by day', source: 'dataset' as const, questions: appTileQuestionsFor(trend, marked(rows)) };
    expect(appTileQuestionsOffered(focus, true)).toEqual(['unusual', 'next']);
    expect(appTileQuestionsOffered(focus, false)).toEqual([]);
    expect(appAiStarters(focus, false, true).map((starter) => starter.label)).toEqual(['Is this unusual?', "What's next?", 'How was this computed?']);
    // Without the server's word (a Dataset that compares periods), nothing changes: "Why did it change?" in both versions.
    expect(whyNotOffered(tile(rows))).toBeUndefined();
    expect(appTileQuestionsFor(trend, tile(rows))).toEqual(['why', 'unusual', 'next']);
    const unmarked = { ...focus, questions: appTileQuestionsFor(trend, tile(rows)) };
    expect(appTileQuestionsOffered(unmarked, false)).toEqual(['why']);
    expect(appTileQuestionsOffered(unmarked, true)).toEqual(['why', 'unusual', 'next']);
  });

  it('labels periods and numbers for readers', () => {
    expect(driverPeriodLabel('2026-03-01T00:00:00.000Z', 'month')).toBe('Mar 2026');
    expect(driverPeriodLabel('2026-02-01', 'quarter')).toBe('Q1 2026');
    expect(driverPeriodLabel('2026-03-02', 'week')).toBe('Week of Mar 2, 2026');
    expect(formatDriverNumber('10', true)).toBe('+10');
    expect(formatDriverNumber('-1234.5', true)).toBe('−1,235');
    expect(formatDriverNumber(undefined)).toBe('—');
    expect(formatDriverShare('0.333333')).toBe('33%');
  });
});

describe('a new driver tile joins its source tile\'s filters (evaluation E1)', () => {
  it('adds the driver to every filter that lists the source tile, and leaves the rest', () => {
    const filters = [
      { id: 'region', type: 'select', datasetBindings: { ds1: { field: 'region', tileIds: ['trend', 'kpi'] }, ds2: { field: 'region' } } },
      { id: 'segment', type: 'select', scope: { tileIds: ['trend'] } },
      { id: 'channel', type: 'select', datasetBindings: { ds1: { field: 'channel', tileIds: ['kpi'] } } },
      { id: 'all', type: 'select', scope: { app: true } },
    ] as never;
    const updated = filtersForNewDriverTile(filters, 'trend', 'trend-why');
    expect(updated.map((filter) => filter.id)).toEqual(['region', 'segment']);
    expect(updated[0]!.datasetBindings).toEqual({ ds1: { field: 'region', tileIds: ['trend', 'kpi', 'trend-why'] }, ds2: { field: 'region' } });
    expect(updated[1]!.scope).toEqual({ tileIds: ['trend', 'trend-why'] });
    expect(filtersForNewDriverTile(updated as never, 'trend', 'trend-why')).toEqual([]);
  });
});
