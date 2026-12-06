import { describe, expect, it } from 'vitest';
import { parseDashboardDocument } from './dashboard-document.js';
import {
  FORECAST_TILE_FIRST_LABELS,
  FORECAST_TILE_UNAVAILABLE_TEXT,
  forecastErrorSentence,
  forecastHeldSentence,
  forecastPointSentence,
  forecastTileTrustWords,
  readForecastDefinition,
  readUnusualMarker,
  seriesFigureText,
  unusualCheckLine,
  unusualCheckSentence,
  type ForecastTileAnswered,
  type ForecastTileBasis,
  type UnusualTileChecked,
} from './forecast-tile.js';
import { evaluateMonitors, expectedRangeTileId, readAppMonitors } from './monitors.js';
import { isDataTileForTrust, readerTileTrust } from './reader-trust.js';

const forecast = { version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month' };

function page(items: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 3, id: 'overview', metadata: { title: 'Overview' },
    datasets: [{ id: 'orders', sourceId: 'app:block:orders', sourceRevision: 'r1', snapshotId: 's1', contractFingerprint: 'c1' }],
    layout: { kind: 'grid', cols: 12, rowHeight: 80, items },
    ...extra,
  });
}

const trend = { i: 'trend', x: 0, y: 0, w: 6, h: 4, sourceId: 'app:block:orders', sourceRevision: 'r1', query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] }, viz: { type: 'line' } };

describe('forecast tile definitions (advanced analytics in Apps)', () => {
  it('reads a forecast with its defaults left unset', () => {
    const errors: string[] = [];
    expect(readForecastDefinition(forecast, 'forecast', (message) => errors.push(message))).toEqual(forecast);
    expect(readForecastDefinition({ ...forecast, horizon: 3, level: 0.9, filters: [{ field: 'region', op: 'eq', values: ['US'] }] }, 'forecast', (message) => errors.push(message)))
      .toEqual({ ...forecast, horizon: 3, level: 0.9, filters: [{ field: 'region', op: 'eq', values: ['US'] }] });
    expect(errors).toEqual([]);
  });

  it('refuses a bad grain, horizon, level or filter', () => {
    const errors: string[] = [];
    expect(readForecastDefinition({ ...forecast, grain: 'hour' }, 'forecast', (message) => errors.push(message))).toBeUndefined();
    expect(readForecastDefinition({ ...forecast, horizon: 0 }, 'forecast', (message) => errors.push(message))).toBeUndefined();
    expect(readForecastDefinition({ ...forecast, horizon: 13 }, 'forecast', (message) => errors.push(message))).toBeUndefined();
    expect(readForecastDefinition({ ...forecast, level: 0.99 }, 'forecast', (message) => errors.push(message))).toBeUndefined();
    expect(readForecastDefinition({ ...forecast, filters: [{ field: 'order_date', op: 'gte', values: ['2026-01-01'] }] }, 'forecast', (message) => errors.push(message))).toBeUndefined();
    expect(errors).toHaveLength(5);
  });

  it('reads the unusual marker at an offered level only', () => {
    const errors: string[] = [];
    expect(readUnusualMarker({ version: 1 }, 'unusual', (message) => errors.push(message))).toEqual({ version: 1 });
    expect(readUnusualMarker({ version: 1, level: 0.95 }, 'unusual', (message) => errors.push(message))).toEqual({ version: 1, level: 0.95 });
    expect(readUnusualMarker({ version: 1, level: 0.5 }, 'unusual', (message) => errors.push(message))).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it('a page holding a forecast tile and a marked line parses, and the forecast tile may follow its Dataset filter', () => {
    const parsed = parseDashboardDocument(page([
      { ...trend, unusual: { version: 1 } },
      { i: 'trend-forecast', x: 6, y: 0, w: 6, h: 6, sourceId: 'app:block:orders', sourceRevision: 'r1', forecast, viz: { type: 'line' } },
    ], { filters: [{ id: 'region', type: 'select', datasetBindings: { orders: { field: 'region', tileIds: ['trend', 'trend-forecast'] } } }] }), 'overview.dqld');
    expect(parsed.errors).toEqual([]);
    expect(parsed.document?.layout.items[0]?.unusual).toEqual({ version: 1 });
    expect(parsed.document?.layout.items[1]?.forecast).toEqual(forecast);
  });

  it('a forecast needs its snapshot-bound Dataset and a marker needs a field query', () => {
    const noSource = parseDashboardDocument(page([{ i: 'f', x: 0, y: 0, w: 6, h: 6, forecast, viz: { type: 'line' } }]), 'overview.dqld');
    expect(noSource.errors.map((error) => error.message).join(' ')).toContain('forecast requires snapshot-bound sourceId and sourceRevision');
    const noQuery = parseDashboardDocument(page([{ i: 't', x: 0, y: 0, w: 6, h: 4, text: { markdown: 'hi' }, unusual: { version: 1 }, viz: { type: 'text' } }]), 'overview.dqld');
    expect(noQuery.errors.map((error) => error.message).join(' ')).toContain('unusual needs a Dataset field query');
  });

  it('switch off (standard OSS): a page without these keys parses exactly as before', () => {
    const parsed = parseDashboardDocument(page([trend]), 'overview.dqld');
    expect(parsed.errors).toEqual([]);
    const item = parsed.document!.layout.items[0]!;
    expect('forecast' in item).toBe(false);
    expect('unusual' in item).toBe(false);
    expect(item).toEqual({ ...trend, title: undefined });
  });
});

const answered: ForecastTileAnswered = {
  version: 1,
  status: 'answered',
  measure: { field: 'revenue', label: 'Revenue' },
  grain: 'month',
  unit: { kind: 'currency', currency: 'USD' },
  history: [{ period: '2025-11-01', label: 'November 2025', value: 1400 }, { period: '2025-12-01', label: 'December 2025', value: 1215 }],
  checks: [],
  line: { id: 'forecast_backtested', words: 'Forecast, backtested', sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.' },
  level: 0.8,
  horizon: 1,
  points: [{ period: '2026-01-01', label: 'January 2026', step: 1, value: 1407.81, low: 1342.81, high: 1472.81, rounded: { value: 1410, low: 1340, high: 1470, step: 10 } }],
  method: { id: 'holt_winters_additive', label: 'Holt-Winters smoothing (additive season)' },
  baseline: { id: 'seasonal_naive', label: 'the same period last season' },
  backtest: { origins: 21, tested: 45, held: 38, methodErrorPct: 3.616, baselineErrorPct: 10.633 },
};

describe('forecast tile words', () => {
  it('states the number with its range in one sentence, to the precision the range supports', () => {
    const sentence = forecastPointSentence(answered.points[0]!, 'Revenue', 0.8, answered.unit);
    expect(sentence).toBe('Revenue in January 2026: about $1,410, most likely between $1,340 and $1,470 (an 80% range).');
    expect(sentence).not.toContain('1,407');
    expect(sentence).not.toMatch(/certified/i);
  });

  it('says how often the range held and how it compared with the baseline, from computed figures only', () => {
    expect(forecastHeldSentence(answered)).toBe('In 38 of the last 45 forecasts tested, the actual value fell inside a range this wide.');
    expect(forecastErrorSentence(answered)).toBe('This method missed by 3.6% on average in the test, against 11% for the same period last season.');
    const baselineOnly: ForecastTileAnswered = { ...answered, method: { id: 'seasonal_naive', label: 'the same period last season' } };
    expect(forecastErrorSentence(baselineOnly)).toBe('Forecasting from the same period last season missed by 11% on average in the test.');
  });

  it('never shows Certified: From Metrics, Not in this data, or not available here', () => {
    expect(forecastTileTrustWords({ ...answered, basis: 'governed' })).toBe('From Metrics');
    expect(forecastTileTrustWords({ ...answered, status: 'refused', reason: 'short_history', message: 'Too short.' })).toBe('Not in this data');
    expect(forecastTileTrustWords({ version: 1, status: 'unavailable', message: FORECAST_TILE_UNAVAILABLE_TEXT })).toBe('Not available here');
  });

  it('says From Metrics only when the server found the history came from governed definitions (B11)', () => {
    // Test 1: a forecast over an uncertified saved query Ask wrote said "From Metrics" while its source tile said
    // "Not certified yet". The first label is the server's basis, never a constant.
    expect(forecastTileTrustWords({ ...answered, basis: 'ai_generated' })).toBe('AI-generated');
    // Not decided by the contract (a person's own data nobody certified): no higher than the data's own label.
    expect(forecastTileTrustWords({ ...answered, basis: 'not_governed' })).toBe('AI-generated');
    // A forecast with no basis (made before the server set one) never claims From Metrics.
    expect(forecastTileTrustWords(answered)).toBe('AI-generated');
    for (const basis of Object.keys(FORECAST_TILE_FIRST_LABELS) as ForecastTileBasis[]) {
      expect(forecastTileTrustWords({ ...answered, basis })).not.toMatch(/certif/i);
      // The basis travels in the forecast itself, which never carries the word.
      expect(basis).not.toMatch(/certif/i);
    }
  });

  it('writes figures in the measure unit without false precision', () => {
    expect(seriesFigureText(1407.81, undefined, 10)).toBe('1,408');
    expect(seriesFigureText(1410, undefined, 10)).toBe('1,410');
    expect(seriesFigureText(4_912_345, { kind: 'currency', currency: 'USD' }, 10_000)).toBe('$4.91M');
    expect(seriesFigureText(0.4567, { kind: 'percent' }, 0.01)).toBe('46%');
    expect(seriesFigureText(12.25, undefined, 0.1)).toBe('12.3');
  });
});

const checked: Omit<UnusualTileChecked, 'line'> = {
  version: 1,
  status: 'checked',
  measure: { field: 'revenue', label: 'Revenue' },
  column: 'revenue',
  grain: 'month',
  unit: { kind: 'currency', currency: 'USD' },
  level: 0.99,
  target: { period: '2025-12-01', label: 'December 2025', value: 1215 },
  expected: 1632.33,
  low: 1561.93,
  high: 1702.74,
  rounded: { value: 1630, low: 1560, high: 1700, step: 10 },
  unusual: true,
  direction: 'below',
  historyPoints: 35,
  tested: 11,
  held: 11,
};

describe('the unusual marker words', () => {
  it('states the value, the expected range with its level, and how often a range built this way held', () => {
    expect(unusualCheckSentence(checked)).toBe('Revenue in December 2025 was $1,215, below the range expected from the last 35 months ($1,560 to $1,700, a 99% range). A range built this way held for 11 of the 11 months checked before it.');
    expect(unusualCheckLine(checked)).toEqual({ id: 'unusual_vs_history', words: 'Unusual versus history', sentence: unusualCheckSentence(checked) });
  });
});

describe('a forecast tile is never Certified', () => {
  it('even on a certified Dataset, and a tile not available here carries no trust label', () => {
    const dataset = { trust: 'certified', validation: { outcome: 'valid' } };
    expect(readerTileTrust({ query: {} }, { status: 'ok', dataset })?.state).toBe('certified');
    expect(readerTileTrust({ forecast: {} }, { status: 'ok', tileType: 'forecast', dataset })).toMatchObject({ state: 'review' });
    expect(readerTileTrust({ forecast: {} }, { status: 'ok', tileType: 'forecast', forecast: { status: 'unavailable' } })).toBeNull();
    expect(isDataTileForTrust({ forecast: {} }, { tileType: 'forecast', forecast: { status: 'unavailable' } })).toBe(false);
    expect(isDataTileForTrust({ forecast: {} }, { tileType: 'forecast', forecast: { status: 'answered' } })).toBe(true);
    // Before any run (a Studio draft), a forecast tile still counts, as not certified.
    expect(isDataTileForTrust({ forecast: {} })).toBe(true);
    expect(readerTileTrust({ forecast: {} }, { status: 'ok', dataset })?.state).toBe('review');
  });
});

describe('monitor "outside the expected range"', () => {
  const monitor = { id: 'm1', binding: 'trend.revenue', when: { kind: 'outside_expected_range' as const } };

  it('is read beside threshold and percent change, at an offered level', () => {
    const errors: string[] = [];
    expect(readAppMonitors([monitor, { ...monitor, id: 'm2', when: { kind: 'outside_expected_range', level: 0.95 } }], 'schedules[0]', (message) => errors.push(message)))
      .toEqual([monitor, { ...monitor, id: 'm2', when: { kind: 'outside_expected_range', level: 0.95 } }]);
    expect(readAppMonitors([{ ...monitor, when: { kind: 'outside_expected_range', level: 0.5 } }], 'schedules[0]', (message) => errors.push(message))).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('fires outside the range, stays quiet inside it, and says why when it could not check', () => {
    const line = unusualCheckLine(checked);
    expect(evaluateMonitors([monitor], {}, {}, { 'trend.revenue': { ...checked, line } })[0]).toMatchObject({
      status: 'breached',
      label: 'Revenue',
      message: 'Revenue in December 2025 is $1,215, below its expected range ($1,560 to $1,700, a 99% range from the last 35 months).',
    });
    expect(evaluateMonitors([{ ...monitor, label: 'Revenue' }], {}, {}, { 'trend.revenue': { ...checked, unusual: false, direction: 'inside', target: { ...checked.target, value: 1600 }, line } })[0])
      .toMatchObject({ status: 'ok', message: 'Revenue in December 2025 is $1,600, inside its expected range ($1,560 to $1,700, a 99% range from the last 35 months).' });
    expect(evaluateMonitors([monitor], {}, {}, { 'trend.revenue': { version: 1, status: 'not_checked', reason: 'short_history', message: 'The history holds 10 months.', level: 0.99 } })[0])
      .toMatchObject({ status: 'no_baseline', message: 'trend.revenue could not be checked against an expected range. The history holds 10 months.' });
  });

  it('switch off (standard OSS): no check was computed, so it says it was not checked, and other monitors evaluate exactly as before', () => {
    expect(evaluateMonitors([monitor], {}, {})[0]).toMatchObject({ status: 'missing', message: 'trend.revenue was not checked: the expected range is not available here.' });
    const catalog = { 'kpi.revenue': { key: 'kpi.revenue', tileId: 'kpi', label: 'Revenue — revenue', kind: 'number' as const, value: 90, display: '$90' } };
    const threshold = { id: 't', binding: 'kpi.revenue', when: { kind: 'threshold' as const, op: '<' as const, value: 100 } };
    expect(evaluateMonitors([threshold], catalog, {}, {})).toEqual(evaluateMonitors([threshold], catalog, {}));
    expect(evaluateMonitors([threshold], catalog)[0]).toMatchObject({ status: 'breached', message: 'Revenue is $90, below $100.' });
  });

  it('finds the tile a binding names, the longest id first', () => {
    expect(expectedRangeTileId('trend.revenue', ['trend', 'kpi'])).toBe('trend');
    expect(expectedRangeTileId('a.b.revenue', ['a', 'a.b'])).toBe('a.b');
    expect(expectedRangeTileId('other.revenue', ['trend'])).toBeUndefined();
  });
});

describe('the marker in an App draft', () => {
  it('turning it off drops the key; any other edit keeps the tile exactly as it was', async () => {
    const { withoutClearedSeriesKeys } = await import('./app-build-draft.js');
    const marked = { ...trend, unusual: { version: 1 as const } } as never;
    const off = withoutClearedSeriesKeys({ ...(marked as object), unusual: null } as never);
    expect('unusual' in off).toBe(false);
    expect(off).toEqual({ ...trend });
    expect(withoutClearedSeriesKeys({ ...(marked as object), title: 'Revenue' } as never)).toEqual({ ...trend, unusual: { version: 1 }, title: 'Revenue' });
    const plain = { ...trend } as never;
    expect(withoutClearedSeriesKeys(plain)).toBe(plain);
  });
});

describe('page filters reach a forecast tile like its Dataset tiles', () => {
  it('a Dataset filter binding applies to the forecast tile on that Dataset', async () => {
    const { dashboardTileFilterChoice } = await import('./filter-reach.js');
    const pageShape = { datasets: [{ id: 'orders', sourceId: 'app:block:orders', sourceRevision: 'r1' }] };
    const filter = { id: 'region', datasetBindings: { orders: { field: 'region' } } };
    const tile = { i: 'trend-forecast', sourceId: 'app:block:orders', sourceRevision: 'r1', forecast, viz: { type: 'line' } };
    expect(dashboardTileFilterChoice(pageShape, tile, filter)).toEqual({ choice: 'applies' });
    expect(dashboardTileFilterChoice(pageShape, { ...tile, forecast: undefined }, filter)).toEqual({ choice: 'unlinked' });
  });
});

describe('a draft with a forecast tile never reads "All tiles certified"', () => {
  it('counts the forecast tile as not certified even on a certified source', async () => {
    const { appTrustAnswer } = await import('./app-trust.js');
    const source = { id: 'app:block:orders', kind: 'block', lifecycle: 'certified', trustState: 'certified', reviewStatus: 'not_required', capabilities: { dataset: {} } };
    const pages = [{ id: 'overview', layout: { items: [
      { i: 'trend', sourceId: 'app:block:orders', sourceRevision: 'r1', query: trend.query, viz: { type: 'line' } },
      { i: 'trend-forecast', sourceId: 'app:block:orders', sourceRevision: 'r1', forecast, viz: { type: 'line' } },
    ] } }];
    const answer = appTrustAnswer({ pages: pages as never, sourceFor: (id) => (id === source.id ? source : undefined) });
    expect(answer.allCertified).toBe(false);
    expect(answer.tiles.find((tile) => tile.tileId === 'trend-forecast')?.trust.state).toBe('review');
    const without = appTrustAnswer({ pages: [{ id: 'overview', layout: { items: [pages[0]!.layout.items[0]!] } }] as never, sourceFor: (id) => (id === source.id ? source : undefined) });
    expect(without.tiles.map((tile) => tile.tileId)).toEqual(['trend']);
  });
});
