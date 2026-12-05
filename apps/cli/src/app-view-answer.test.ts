import { describe, expect, it } from 'vitest';
import { answerFromAppView, appViewPageRead, buildAppViewTiles, type AppViewContextV1 } from './app-view-answer.js';

/**
 * The page read ("What does this show?", "Summarise this page" with no model) writes each value the way its tile
 * shows it, with the run's units, and names each column as the tile does. What a model is given is unchanged.
 */

const certifiedDataset = { sourceClass: 'certified_block', certificationStatus: 'certified' };

type Items = Parameters<typeof buildAppViewTiles>[0];
type Tiles = Parameters<typeof buildAppViewTiles>[1];

function context(items: unknown[], runTiles: unknown[]): AppViewContextV1 {
  return {
    version: 1,
    appId: 'commerce-pilot',
    appName: 'Commerce pilot',
    dashboardId: 'overview',
    dashboardTitle: 'Overview',
    runId: 'run-1',
    filters: [],
    tiles: buildAppViewTiles(items as Items, runTiles as Tiles),
    relations: null,
  };
}

const monthlyRevenue = {
  item: { i: 'revenue-by-month', title: 'Revenue by month', sourceId: 'app:block:commerce:a1', query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] }, viz: { type: 'bar' } },
  tile: {
    tileId: 'revenue-by-month',
    status: 'ok',
    ...certifiedDataset,
    dataset: { sourceId: 'app:block:commerce:a1' },
    result: {
      columns: ['order_date_month', 'revenue'],
      columnsMeta: [
        { name: 'order_date_month', kind: 'date', grain: 'month' },
        { name: 'revenue', kind: 'currency', unit: 'USD' },
      ],
      rows: [
        { order_date_month: new Date('2023-12-01T00:00:00.000Z'), revenue: 146979.7000000001 },
        { order_date_month: '2023-11-01T00:00:00.000Z', revenue: 11891.689999999999 },
      ],
      rowCount: 2,
    },
  },
};

describe('the page read writes values the way their tiles show them', () => {
  it('writes a sum of floats as money and a month as a month, with no raw decimals or ISO timestamps', () => {
    const read = appViewPageRead(context([monthlyRevenue.item], [monthlyRevenue.tile]), 'Read directly from this page.');
    expect(read.mode).toBe('deterministic_page_read');
    expect(read.answer).toContain('1. order date month Dec 2023, revenue $146,979.70; 2. order date month Nov 2023, revenue $11,891.69.');
    expect(read.answer).not.toMatch(/146979|11891\.68|T00:00:00|\.000Z/);
  });

  it('writes a KPI as its card does, a count with separators, and a plain number as the table lines it up', () => {
    const items = [
      { i: 'revenue', title: 'Revenue', sourceId: 'app:block:commerce:a1', query: { dimensions: [], measures: [{ measure: 'revenue' }] }, viz: { type: 'kpi' } },
      { i: 'orders-by-region', title: 'Orders by region', sourceId: 'app:block:commerce:a1', query: { dimensions: [{ field: 'region' }], measures: [{ measure: 'orders' }, { measure: 'margin_ratio' }] }, viz: { type: 'table' } },
    ];
    const tiles = [
      { tileId: 'revenue', status: 'ok', ...certifiedDataset, dataset: { sourceId: 'app:block:commerce:a1' }, result: { columns: ['revenue'], columnsMeta: [{ name: 'revenue', kind: 'currency', unit: 'USD' }], rows: [{ revenue: 1362123.4500000002 }], rowCount: 1 } },
      {
        tileId: 'orders-by-region', status: 'ok', ...certifiedDataset, dataset: { sourceId: 'app:block:commerce:a1' },
        result: {
          columns: ['region', 'orders', 'margin_ratio'],
          columnsMeta: [{ name: 'region', kind: 'text' }, { name: 'orders', kind: 'count' }, { name: 'margin_ratio', kind: 'number' }],
          rows: [{ region: 'EMEA', orders: 12840, margin_ratio: 0.4 }, { region: 'APAC', orders: 9311, margin_ratio: 0.3125 }],
          rowCount: 2,
        },
      },
    ];
    const read = appViewPageRead(context(items, tiles), 'Read directly from this page.');
    // The KPI card's figure: short from 100,000 up, four significant digits.
    expect(read.answer).toContain('“Revenue” shows 1 row in this order: 1. revenue $1.362M.');
    // A table's column keeps one decimals rule (0.40 under 0.31), and a count has a thousands separator.
    expect(read.answer).toContain('1. region EMEA, orders 12,840, margin ratio 0.40; 2. region APAC, orders 9,311, margin ratio 0.31.');
    expect(read.answer).not.toContain('1362123');
  });

  it('names a column by the label its tile gives it, else by its name in words', () => {
    const item = { i: 'customers', title: 'Customers', sourceId: 'app:block:commerce:a1', query: { dimensions: [{ field: 'order_date', timeGrain: 'day' }], measures: [{ measure: 'customers' }] }, viz: { type: 'table' } };
    const tile = {
      tileId: 'customers', status: 'ok', ...certifiedDataset, dataset: { sourceId: 'app:block:commerce:a1' },
      result: {
        columns: ['order_date_day', 'COUNT(DISTINCT customer_id)'],
        columnsMeta: [{ name: 'order_date_day', kind: 'date', grain: 'day', label: 'Order day' }],
        rows: [{ order_date_day: '2024-03-05T00:00:00.000Z', 'COUNT(DISTINCT customer_id)': 1204 }],
        rowCount: 1,
      },
    };
    const read = appViewPageRead(context([item], [tile]), 'Read directly from this page.');
    expect(read.answer).toContain('1. Order day Mar 5, 2024, distinct customer ID count 1,204.');
  });

  it('keeps an unavailable value unavailable, and a value with no units as the tile reads it by name', () => {
    const item = { i: 'block-tile', title: 'Top customers (block)', block: { blockId: 'top_customers' }, viz: { type: 'table' } };
    const tile = {
      tileId: 'block-tile', status: 'ok', blockId: 'top_customers', certificationStatus: 'certified',
      result: { columns: ['customer_name', 'revenue', 'customer_id'], rows: [{ customer_name: 'Acme', revenue: null, customer_id: 22100330 }], rowCount: 1 },
    };
    const read = appViewPageRead(context([item], [tile]), 'Read directly from this page.');
    // An identifier is a code, written as stored.
    expect(read.answer).toContain('1. customer name Acme, revenue unavailable, customer ID 22100330.');
  });

  it('changes no value the tile holds, so a model is given exactly the run’s values as before', async () => {
    const built = context([monthlyRevenue.item], [monthlyRevenue.tile]);
    expect(built.tiles[0]!.result!.rows).toEqual([
      { order_date_month: '2023-12-01T00:00:00.000Z', revenue: 146979.7000000001 },
      { order_date_month: '2023-11-01T00:00:00.000Z', revenue: 11891.689999999999 },
    ]);
    const prompts: string[] = [];
    await answerFromAppView({
      context: built,
      question: 'What does this page show?',
      resolveProvider: async () => ({
        valuesMayReachProvider: true,
        provider: {
          name: 'test',
          generate: async (messages: Array<{ content: string }>) => {
            prompts.push(messages.map((message) => message.content).join('\n'));
            return '{"answerable": true, "answer": "Revenue by month.", "tileIds": ["revenue-by-month"]}';
          },
        } as never,
      }),
    });
    const sent = JSON.parse(prompts[0]!.slice(prompts[0]!.indexOf('APP_VIEW_CONTEXT:\n') + 'APP_VIEW_CONTEXT:\n'.length));
    expect(sent.tiles[0]).toEqual({
      tileId: 'revenue-by-month',
      title: 'Revenue by month',
      source: { kind: 'dataset' },
      trust: expect.any(String),
      status: 'ok',
      columns: ['order_date_month', 'revenue'],
      rowCount: 2,
      rowsShown: [
        { order_date_month: '2023-12-01T00:00:00.000Z', revenue: 146979.7000000001 },
        { order_date_month: '2023-11-01T00:00:00.000Z', revenue: 11891.689999999999 },
      ],
    });
  });
});
