import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { scopeAppCopilotRequest } from './app-copilot-scope.js';
import { focusAppViewOnTile, resolveAppTileScope } from './app-tile-scope.js';
import { appViewExecutorResult, appViewPageRead, asksAboutAppView, type AppViewContextV1, type AppViewTileV1 } from './app-view-answer.js';

const FIXTURE = fileURLToPath(new URL('../test/fixtures/app-datasets-pilot', import.meta.url));
const roots: string[] = [];

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'dql-app-tile-scope-'));
  roots.push(root);
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const page = {
  layout: {
    items: [
      { i: 'revenue-by-month', title: 'Revenue by month', sourceId: 'app:block:commerce:a1', sourceClass: 'certified_block', query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] } },
      { i: 'revenue-metrics', title: 'Revenue (Metrics)', sourceClass: 'governed_semantic', semantic: { id: 'revenue' } },
      { i: 'monthly-revenue', title: 'Monthly revenue', block: { blockId: 'monthly_revenue_block' } },
      { i: 'note', title: 'Note', text: { markdown: 'Read me' } },
    ],
  },
};

function tile(tileId: string, title: string, revenue: number, trust: 'certified' | 'review' = 'certified'): AppViewTileV1 {
  return {
    tileId,
    title,
    status: 'ok',
    source: { kind: 'dataset', name: 'Order lines' },
    trust: { state: trust, label: trust === 'certified' ? 'Certified' : 'Needs review', detail: '' } as AppViewTileV1['trust'],
    result: { columns: ['month', 'revenue'], rows: [{ month: '2026-11', revenue }], rowCount: 1 },
  };
}

const context: AppViewContextV1 = {
  version: 1,
  appId: 'commerce-pilot',
  appName: 'Commerce pilot',
  dashboardId: 'overview',
  dashboardTitle: 'Overview',
  runId: 'app_run_1',
  filters: [{ label: 'Region', value: 'EU' }],
  tiles: [tile('revenue-kpi', 'Revenue', 440658.7), tile('revenue-by-month', 'Revenue by month', 9186), tile('top-customers', 'Top customers', 120, 'review')],
  relations: ['main.order_lines', 'main.customers'],
};

describe('A question asked from one App tile (the Ask AI panel, wave 4 layer A)', () => {
  it('reads the tile from the page file, whatever it is built from', () => {
    expect(resolveAppTileScope(page, 'revenue-by-month')).toEqual({
      tileId: 'revenue-by-month', title: 'Revenue by month', kind: 'dataset', sourceId: 'app:block:commerce:a1',
      measures: ['revenue'], dimensions: [{ field: 'order_date', timeGrain: 'month' }], sourceClass: 'certified_block',
    });
    expect(resolveAppTileScope(page, 'revenue-metrics')).toEqual({
      tileId: 'revenue-metrics', title: 'Revenue (Metrics)', kind: 'semantic', semanticId: 'revenue', sourceClass: 'governed_semantic',
    });
    expect(resolveAppTileScope(page, 'monthly-revenue')).toEqual({
      tileId: 'monthly-revenue', title: 'Monthly revenue', kind: 'block', blockId: 'monthly_revenue_block',
    });
    // A text tile, a tile the page does not have, and no tile at all scope nothing.
    expect(resolveAppTileScope(page, 'note')).toBeUndefined();
    expect(resolveAppTileScope(page, 'elsewhere')).toBeUndefined();
    expect(resolveAppTileScope(page, undefined)).toBeUndefined();
    expect(resolveAppTileScope(null, 'revenue-by-month')).toBeUndefined();
  });

  it('carries the tile on the App scope, read from the App\'s files and not from the browser', () => {
    const request = {
      question: 'What does this tile show?',
      workspaceContext: { surface: 'apps', appId: 'commerce-pilot', dashboardId: 'overview', tileId: 'order-lines-dataset-chart-2', dashboardFilters: {} } as Record<string, unknown>,
    };
    const scope = scopeAppCopilotRequest(project(), request, { knownDomain: (domain) => domain === 'commerce' });
    expect(scope?.tile).toMatchObject({ tileId: 'order-lines-dataset-chart-2', title: 'Revenue by month', kind: 'dataset' });
    expect(scope?.tile?.dimensions?.some((dimension) => dimension.timeGrain === 'month')).toBe(true);
    // The question itself is unchanged: the tile narrows what is read, it adds no clause.
    expect(request.question).toBe('What does this tile show?');

    const unknownTile = { question: 'What does this show?', workspaceContext: { surface: 'apps', appId: 'commerce-pilot', dashboardId: 'overview', tileId: 'not-on-this-page' } as Record<string, unknown> };
    expect(scopeAppCopilotRequest(project(), unknownTile, { knownDomain: () => true })?.tile).toBeUndefined();
  });

  it('answers a tile question from that tile\'s results only, with that tile\'s tables and trust', () => {
    const focused = focusAppViewOnTile(context, 'revenue-by-month', { 'revenue-kpi': ['main.order_lines'], 'revenue-by-month': ['main.order_lines', 'main.order_lines'], 'top-customers': ['main.customers'] });
    expect('context' in focused).toBe(true);
    if (!('context' in focused)) return;
    expect(focused.context.tiles.map((entry) => entry.tileId)).toEqual(['revenue-by-month']);
    expect(focused.context.relations).toEqual(['main.order_lines']);
    // Read without a model: only the asked tile's figure, never the page's first tile. Values read as the tiles show
    // them (#465): 9186 is "$9,186.00", 440658.7 is "$440,658.70".
    const read = appViewPageRead(focused.context, 'Read directly from this page.');
    expect(read.answer).toContain('“Revenue by month” shows 1 row');
    expect(read.answer).toContain('$9,186.00');
    expect(read.answer).not.toContain('440,658');
    const result = appViewExecutorResult('run-1', focused.context, read, Date.now());
    expect(result.trustState).toBe('certified');
    expect(result.answer).toContain('“Revenue by month” reads Dataset Order lines');
    // The page focus keeps every tile, as "Ask about this App" did.
    expect(appViewPageRead(context, 'Read directly from this page.').answer).toContain('$440,658.70');
  });

  it('says plainly when the asked tile has no results, rather than answering from the rest of the page', () => {
    expect(focusAppViewOnTile(context, 'note')).toEqual({ unavailable: 'the tile it was asked from has no results in the page run on screen' });
    // Unknown tables stay unknown, so the model boundary treats them as unknown.
    const withoutRelations = focusAppViewOnTile(context, 'top-customers');
    expect('context' in withoutRelations && withoutRelations.context.relations).toBeNull();
  });

  it('treats the panel\'s tile starter as a question about the view', () => {
    expect(asksAboutAppView('What does this tile show?', { focusedTile: true })).toBe(true);
    expect(asksAboutAppView('Summarise this page.')).toBe(true);
    expect(asksAboutAppView('What stands out on this page?')).toBe(true);
  });
});
