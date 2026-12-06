import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ForecastTileAnswered, UnusualTileChecked } from '@zlens/core/apps/forecast-tile';
import { ForecastView, UnusualMarkerNote } from './ForecastView';
import { canMarkUnusual, forecastDefinitionFor, forecastTileId } from './forecast-authoring';
import { ALERT_RULES, EXPECTED_RANGE_RULE, describeCondition, expectedRangeCondition, expectedRangeFigures } from './page-alerts';
import { withUnusualMarker } from './unusual-marker';

const answered: ForecastTileAnswered = {
  version: 1,
  status: 'answered',
  measure: { field: 'revenue', label: 'Revenue' },
  grain: 'month',
  unit: { kind: 'currency', currency: 'USD' },
  history: [
    { period: '2026-09-01', label: 'September 2026', value: 12829 },
    { period: '2026-10-01', label: 'October 2026', value: 13245 },
    { period: '2026-11-01', label: 'November 2026', value: 9186 },
  ],
  droppedPartial: { period: '2026-12-01', label: 'December 2026' },
  checks: [{ id: 'backtest', status: 'passed', reason: '21 origins tested' }],
  line: { id: 'forecast_backtested', words: 'Forecast, backtested', sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.' },
  level: 0.8,
  horizon: 1,
  points: [{ period: '2026-12-01', label: 'December 2026', step: 1, value: 12749.87, low: 11306.47, high: 14193.27, rounded: { value: 13000, low: 11000, high: 14000, step: 1000 } }],
  method: { id: 'holt_winters_additive', label: 'Holt-Winters smoothing (additive season)' },
  baseline: { id: 'seasonal_naive', label: 'the same period last season' },
  backtest: { origins: 21, tested: 45, held: 38, methodErrorPct: 7.8, baselineErrorPct: 11.1 },
  // The server found the history came from governed definitions (B11).
  basis: 'governed',
};

const text = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the forecast tile on the page (advanced analytics in Apps)', () => {
  it('shows both label lines, the number with its range, how often the range held, and the chart', () => {
    const html = renderToStaticMarkup(<ForecastView forecast={answered} />);
    const words = text(html);
    expect(words).toContain('From Metrics · Forecast, backtested');
    expect(words).toContain('Revenue in December 2026: about $13,000, most likely between $11,000 and $14,000 (an 80% range).');
    expect(words).toContain('In 38 of the last 45 forecasts tested, the actual value fell inside a range this wide.');
    expect(words).toContain('Assumes recent patterns continue.');
    expect(words).toContain('December 2026 is still running, so it was left out.');
    expect(words).not.toContain('12,749');
    expect(words).not.toMatch(/certified/i);
    expect(html).toContain('<svg');
  });

  it('says AI-generated, not From Metrics, when the server found the history came from SQL the AI wrote (B11)', () => {
    const words = text(renderToStaticMarkup(<ForecastView forecast={{ ...answered, basis: 'ai_generated' }} />));
    expect(words).toContain('AI-generated · Forecast, backtested');
    expect(words).not.toContain('From Metrics');
    expect(words).not.toMatch(/certified/i);
    // A forecast the server gave no basis never claims From Metrics.
    const { basis: _basis, ...withoutBasis } = answered;
    expect(text(renderToStaticMarkup(<ForecastView forecast={withoutBasis} />))).not.toContain('From Metrics');
  });

  it('a refusal is Not in this data with its reason, never an empty chart', () => {
    const html = renderToStaticMarkup(<ForecastView forecast={{ ...answered, status: 'refused', reason: 'short_history', message: 'The history holds 10 months (0 full seasons of 12); this needs at least 12 points and 2 full seasons, 24 months.' } as never} />);
    expect(text(html)).toContain('Not in this data');
    expect(text(html)).toContain('this needs at least 12 points and 2 full seasons');
    expect(html).not.toContain('<svg');
    expect(text(html)).not.toContain('Forecast, backtested');
  });

  it('where forecasts are switched off it says so plainly', () => {
    const html = renderToStaticMarkup(<ForecastView forecast={{ version: 1, status: 'unavailable', message: 'Forecast tiles are not available here, so this tile shows no data. The rest of the page is unchanged.' }} />);
    expect(text(html)).toContain('Not available here');
    expect(text(html)).toContain('Forecast tiles are not available here');
    expect(html).not.toContain('<svg');
  });
});

const checked: UnusualTileChecked = {
  version: 1, status: 'checked', measure: { field: 'revenue', label: 'Revenue' }, column: 'revenue', grain: 'month',
  unit: { kind: 'currency', currency: 'USD' }, level: 0.99, target: { period: '2026-11-01', label: 'November 2026', value: 9185.86 },
  expected: 15572.5, low: 14118.9, high: 17026.1, rounded: { value: 16000, low: 14000, high: 17000, step: 1000 },
  unusual: true, direction: 'below', historyPoints: 35, tested: 11, held: 11,
  line: { id: 'unusual_vs_history', words: 'Unusual versus history', sentence: 'Revenue in November 2026 was $9,185.86, below the range expected from the last 35 months ($14,000 to $17,000, a 99% range). A range built this way held for 11 of the 11 months checked before it.' },
};

describe('the "unusual" marker on a line tile', () => {
  it('notes the range and its level beside the chart, with the full sentence on hover', () => {
    const html = renderToStaticMarkup(<UnusualMarkerNote check={checked} />);
    expect(text(html)).toContain('Unusual versus history · November 2026 is below its expected range ($14,000 to $17,000, 99%).');
    expect(html).toContain('title="Revenue in November 2026 was $9,185.86');
    expect(renderToStaticMarkup(<UnusualMarkerNote check={{ version: 1, status: 'not_checked', reason: 'short_history', message: 'Too short.', level: 0.99 }} />)).toBe('');
  });

  it('dates a note on the chart only when the latest month is outside its range; otherwise the chart is unchanged', () => {
    const config = { chart: 'line', style: { labels: 'last' as const } };
    expect(withUnusualMarker(config, checked)).toEqual({ chart: 'line', style: { labels: 'last', annotations: [{ at: '2026-11-01', text: 'Unusual: below its expected range' }] } });
    expect(withUnusualMarker(config, { ...checked, unusual: false, direction: 'inside' })).toBe(config);
    expect(withUnusualMarker(config, undefined)).toBe(config);
  });
});

const trend = {
  i: 'trend', x: 0, y: 0, w: 6, h: 4, sourceId: 'orders', sourceRevision: 'r1', title: 'Revenue by month',
  query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] },
  viz: { type: 'line' },
} as never;

describe('authoring in App Studio', () => {
  it('a chart of a measure over time can get a forecast and, as a line, the marker', () => {
    expect(forecastDefinitionFor(trend)).toEqual({ version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month', horizon: 1, level: 0.8 });
    expect(canMarkUnusual(trend)).toBe(true);
    const byRegion = { ...(trend as object), query: { dimensions: [{ field: 'region' }], measures: [{ measure: 'revenue' }] } } as never;
    expect(forecastDefinitionFor(byRegion)).toBeNull();
    expect(canMarkUnusual({ ...(trend as object), viz: { type: 'bar' } } as never)).toBe(false);
    expect(forecastTileId('trend', new Set(['trend', 'trend-forecast']))).toBe('trend-forecast-2');
  });
});

describe('the alert "is outside its expected range"', () => {
  it('reads plainly and watches only one measure over time', () => {
    expect(describeCondition(expectedRangeCondition(0.99))).toBe('is outside its expected range (99% range)');
    expect(EXPECTED_RANGE_RULE.label).toBe('is outside its expected range');
    expect(expectedRangeFigures([trend, { ...(trend as object), i: 'split', query: { dimensions: [{ field: 'order_date', timeGrain: 'month' }, { field: 'region' }], measures: [{ measure: 'revenue' }] } } as never]))
      .toEqual([{ key: 'trend.revenue', label: 'Revenue by month' }]);
  });

  it('switch off (standard OSS): the rules on offer are exactly the five there were', () => {
    expect(ALERT_RULES.map((rule) => rule.rule)).toEqual(['below', 'above', 'falls', 'rises', 'changes']);
  });
});
