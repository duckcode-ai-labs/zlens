import { describe, expect, it } from 'vitest';
import { validateTileQuery, tileQueryValidationRuns, type DatasetDescriptor } from '@zlens/core';
import { planForecastTile } from '@zlens/agent';
import { askSeriesTileFor, type AskSeriesAnswer } from './ask-series-tile.js';

const dataset = {
  version: 1, id: 'app:semantic:sales', kind: 'semantic', sourceRevision: 'r1', snapshotId: 'target-required', label: 'Sales',
  contractRef: { kind: 'semantic_model', id: 'sales', fingerprint: 'r1' },
  binding: { sourceQualifiedId: 'sales', sourceRevision: 'r1', contractFingerprint: 'r1', state: 'target_required' },
  lifecycle: 'certified', trust: 'certified', grain: { entityIds: ['order'], keyFields: [] },
  fields: [
    { kind: 'physical', name: 'order_date', qualifiedId: 'sales.order_date', semanticReference: 'order_date', type: 'date', role: 'time', status: 'approved', time: { grains: ['day', 'week', 'month', 'quarter', 'year'] } },
    { kind: 'physical', name: 'ship_date', qualifiedId: 'sales.ship_date', semanticReference: 'ship_date', type: 'date', role: 'time', status: 'approved', time: { grains: ['day', 'month'] } },
    { kind: 'physical', name: 'channel', qualifiedId: 'sales.channel', semanticReference: 'channel', type: 'string', role: 'dimension', status: 'approved' },
    { kind: 'measure', name: 'revenue', qualifiedId: 'app:semantic:sales::measure::sales.revenue', semanticReference: 'sales.revenue', aggregation: 'sum', dependsOn: [], additivity: { entities: 'additive', time: 'additive' }, allowedAggs: ['sum'], metricId: 'sales.revenue', status: 'approved' },
  ],
  operations: ['filter', 'group', 'trend'],
  execution: { route: 'semantic' },
} as unknown as DatasetDescriptor;

const forecast: AskSeriesAnswer = {
  program: 'forecast', trust: 'governed', metric: { ref: 'metric:sales.revenue', label: 'revenue' },
  timeRef: 'dimension:sales.order_date', grain: 'month',
  filters: JSON.stringify([{ ref: 'dimension:sales.channel', op: 'eq', values: ['Online'] }]),
  forecast: { level: 0.8, horizon: 3 },
};

describe('an Ask series answer added to an App becomes a live tile (F3)', () => {
  it('a forecast becomes the forecast tile the App editor builds: same metric, date, grain, filter, horizon and range', () => {
    const tile = askSeriesTileFor(forecast, dataset);
    expect(tile).toEqual({
      kind: 'forecast',
      forecast: { version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month', horizon: 3, level: 0.8, filters: [{ field: 'channel', op: 'eq', values: ['Online'] }] },
    });
    expect(tile?.kind === 'forecast' && planForecastTile(tile.forecast, dataset).status).toBe('ready');
  });

  it('a "since when" or "unusual" answer becomes a line of the series with the unusual marker on (F4)', () => {
    const tile = askSeriesTileFor({ ...forecast, program: 'unusual', forecast: undefined, unusual: { level: 0.95 } }, dataset);
    expect(tile).toEqual({
      kind: 'line',
      query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }], filters: [{ field: 'channel', op: 'eq', values: ['Online'] }] },
      unusual: { version: 1, level: 0.95 },
    });
    expect(tile?.kind === 'line' && tileQueryValidationRuns(validateTileQuery(dataset, tile.query))).toBe(true);
    expect(askSeriesTileFor({ ...forecast, program: 'since_when', forecast: undefined }, dataset)).toMatchObject({ kind: 'line', unusual: { version: 1, level: 0.99 } });
  });

  it('reads the date the answer read, not the first date the Dataset has', () => {
    const tile = askSeriesTileFor({ ...forecast, timeRef: 'dimension:sales.ship_date', filters: '[]' }, dataset);
    expect(tile).toMatchObject({ kind: 'forecast', forecast: { timeField: 'ship_date' } });
    expect((tile as { forecast: object }).forecast).not.toHaveProperty('filters');
  });

  it('gives no live tile when anything does not map exactly, so the answer is added as its text as before', () => {
    // A filter the Dataset cannot apply is never dropped to make a tile.
    expect(askSeriesTileFor({ ...forecast, filters: JSON.stringify([{ ref: 'dimension:sales.region', op: 'eq', values: ['EMEA'] }]) }, dataset)).toBeNull();
    expect(askSeriesTileFor({ ...forecast, filters: JSON.stringify([{ ref: 'dimension:sales.channel', op: 'gt', values: [1] }]) }, dataset)).toBeNull();
    // Another metric, a date the Dataset does not have, a grain its date does not offer.
    expect(askSeriesTileFor({ ...forecast, metric: { ref: 'metric:sales.margin' } }, dataset)).toBeNull();
    expect(askSeriesTileFor({ ...forecast, timeRef: 'dimension:sales.due_date' }, dataset)).toBeNull();
    expect(askSeriesTileFor({ ...forecast, timeRef: 'dimension:sales.ship_date', grain: 'quarter' }, dataset)).toBeNull();
    // History from SQL the AI wrote, a refused answer, or another kind of answer.
    expect(askSeriesTileFor({ ...forecast, trust: 'ai_generated' }, dataset)).toBeNull();
    expect(askSeriesTileFor({ ...forecast, refused: { reason: 'too_short' } }, dataset)).toBeNull();
    expect(askSeriesTileFor({ ...forecast, program: 'why' }, dataset)).toBeNull();
    // A Dataset that is not a semantic model's.
    expect(askSeriesTileFor(forecast, { ...dataset, kind: 'block' } as DatasetDescriptor)).toBeNull();
  });
});
