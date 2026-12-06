import { describe, expect, it } from 'vitest';
import { parseIntent, type AnalyticalIntentV1 } from '../intent.js';
import { buildVocabularyIndex, type VocabularySource } from '../vocabulary.js';
import { bindSemanticExecutionProgram, bindSemanticRequest } from './semantic.js';

/**
 * Snowflake test 1, B18: a semantic answer by period came back in the order the warehouse returned the groups. The
 * statement had no ORDER BY when the reading asked for no order, so the months were in order on a laptop's SQLite and
 * mixed on Snowflake. A reading grouped by a time dimension, with no order and no limit, now asks for ascending time.
 * These tests read the request itself, not a warehouse's order.
 */

const source: VocabularySource = {
  metrics: [
    { name: 'revenue', model: 'order_item', aggregation: 'sum', aggTimeDimension: 'ordered_at', physical: { relation: 'dev.order_items', expr: '"dev"."order_items"."product_price"', aggregate: 'sum' } },
  ],
  dimensions: [
    { name: 'ordered_at', model: 'order_item', dataType: 'timestamp', isTime: true, physical: { relation: 'dev.order_items', column: 'ordered_at' } },
    { name: 'store', model: 'order_item', dataType: 'text', physical: { relation: 'dev.order_items', column: 'store' } },
    { name: 'metric_time', model: 'order_item', dataType: 'timestamp', isTime: true },
  ],
};
const vocabulary = buildVocabularyIndex(source);
const ORDERED_AT = 'dimension:order_item.ordered_at';

function reading(raw: Record<string, unknown>): AnalyticalIntentV1 {
  const parsed = parseIntent({
    version: 1, kind: 'analytics', reading: 'revenue by month', measures: [{ ref: 'metric:order_item.revenue' }],
    groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'grouped', ...raw,
  });
  if (!parsed.intent) throw new Error(parsed.errors.map((error) => error.message).join('; '));
  return parsed.intent;
}

const byMonth = { groupBy: [{ ref: ORDERED_AT, role: 'time', grain: 'month' }] };

describe('a semantic reading by period asks for ascending time (B18)', () => {
  it('grouped by month with no order and no limit: the request orders by the month, earliest first', () => {
    const native = bindSemanticRequest(reading(byMonth), vocabulary, 'native').request!;
    expect(native.timeDimension).toEqual({ name: 'order_item.ordered_at', granularity: 'month' });
    expect(native.orderBy).toEqual([{ name: 'order_item.ordered_at', direction: 'asc' }]);
    // The same request otherwise: the same metric, grouping and no limit, so the same rows.
    expect(native).toEqual({ metrics: ['revenue'], dimensions: [], timeDimension: { name: 'order_item.ordered_at', granularity: 'month' }, orderBy: [{ name: 'order_item.ordered_at', direction: 'asc' }] });
    // On MetricFlow a measure's own time is metric_time, and the order names it the same way.
    const metricFlow = bindSemanticRequest(reading(byMonth), vocabulary, 'metricflow-cli').request!;
    expect(metricFlow.timeDimension).toEqual({ name: 'metric_time', granularity: 'month' });
    expect(metricFlow.orderBy).toEqual([{ name: 'metric_time', direction: 'asc' }]);
  });

  it('a time axis with a grain and a window (a research trend reading) is ordered the same way', () => {
    const trend = reading({ time: { ref: ORDERED_AT, grain: 'month', window: { start: '2025-01-01', end: '2026-01-01', expression: 'in 2025' } } });
    const request = bindSemanticRequest(trend, vocabulary, 'native').request!;
    expect(request.timeDimension).toEqual({ name: 'order_item.ordered_at', granularity: 'month' });
    expect(request.orderBy).toEqual([{ name: 'order_item.ordered_at', direction: 'asc' }]);
  });

  it('by month and store: ordered by the month only', () => {
    const request = bindSemanticRequest(reading({ groupBy: [...byMonth.groupBy, { ref: 'dimension:order_item.store', role: 'categorical' }] }), vocabulary, 'native').request!;
    expect(request.dimensions).toEqual(['order_item.store']);
    expect(request.orderBy).toEqual([{ name: 'order_item.ordered_at', direction: 'asc' }]);
  });
});

describe('what does not change (B18)', () => {
  it('an order the reading asked for is kept as asked', () => {
    const newestFirst = bindSemanticRequest(reading({ ...byMonth, ordering: { ref: ORDERED_AT, direction: 'desc' } }), vocabulary, 'native').request!;
    expect(newestFirst.orderBy).toEqual([{ name: 'order_item.ordered_at', direction: 'desc' }]);
    const biggestFirst = bindSemanticRequest(reading({ ...byMonth, ordering: { ref: 'measure:0', direction: 'desc' } }), vocabulary, 'native').request!;
    expect(biggestFirst.orderBy).toEqual([{ name: 'revenue', direction: 'desc' }]);
  });

  it('a limit with no order is left as it was: no order is added, so the same rows are kept', () => {
    const request = bindSemanticRequest(reading({ ...byMonth, limit: 3 }), vocabulary, 'native').request!;
    expect(request.limit).toBe(3);
    expect(request.orderBy).toBeUndefined();
  });

  it('a reading with no time grouping gets no order', () => {
    expect(bindSemanticRequest(reading({ groupBy: [{ ref: 'dimension:order_item.store', role: 'categorical' }] }), vocabulary, 'native').request!.orderBy).toBeUndefined();
    expect(bindSemanticRequest(reading({ expectedShape: 'scalar' }), vocabulary, 'native').request!.orderBy).toBeUndefined();
  });
});

describe('a comparison in two periods, by month (B18)', () => {
  const period = (start: string, end: string) => [
    { ref: ORDERED_AT, op: 'gte', values: [start], source: 'question' },
    { ref: ORDERED_AT, op: 'lt', values: [end], source: 'question' },
  ];
  const twoPeriods = (extra: Record<string, unknown> = {}) => reading({
    ...byMonth,
    measures: [
      { ref: 'metric:order_item.revenue', alias: 'this_year', scope: period('2025-01-01', '2026-01-01') },
      { ref: 'metric:order_item.revenue', alias: 'last_year', scope: period('2024-01-01', '2025-01-01') },
      { ref: 'change:this_year/last_year', alias: 'growth', change: { base: 'this_year', comparison: 'last_year', as: 'percent' } },
    ],
    ...extra,
  });

  it('with no order and no limit, each period is read in date order', () => {
    const program = bindSemanticExecutionProgram(twoPeriods(), vocabulary, 'native')!.program!;
    expect(program.branches).toHaveLength(2);
    expect(program.branches.map((branch) => branch.request.orderBy)).toEqual([
      [{ name: 'order_item.ordered_at', direction: 'asc' }],
      [{ name: 'order_item.ordered_at', direction: 'asc' }],
    ]);
  });

  it('ranked or limited, the periods are read unordered and ordered once after alignment, as before', () => {
    const ranked = bindSemanticExecutionProgram(twoPeriods({ ordering: { ref: 'measure:2', direction: 'desc' }, limit: 3 }), vocabulary, 'native')!.program!;
    expect(ranked.branches.every((branch) => branch.request.orderBy === undefined && branch.request.limit === undefined)).toBe(true);
    expect(ranked.postProcess).toMatchObject({ orderBy: { column: 'growth', direction: 'desc' }, limit: 3 });
    const limited = bindSemanticExecutionProgram(twoPeriods({ limit: 3 }), vocabulary, 'native')!.program!;
    expect(limited.branches.every((branch) => branch.request.orderBy === undefined)).toBe(true);
  });
});
