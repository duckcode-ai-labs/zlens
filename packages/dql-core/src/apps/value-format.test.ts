import { describe, expect, it } from 'vitest';
import { alignedColumnMeta, formatChartValue, formatDisplayValue, formatQuarter, inferDisplayValueKind, isCurrencyOnlyByName, isIdentifierColumn } from './value-format.js';

describe('semantic value formatting', () => {
  it('renders monetary measures consistently', () => {
    expect(inferDisplayValueKind('lifetime_spend', [3089.8])).toBe('currency');
    expect(formatDisplayValue('lifetime_spend', 3089.8)).toBe('$3,089.80');
    expect(formatChartValue('total_revenue', 2_800_000)).toBe('$2.8M');
  });

  it('distinguishes counts, general decimals, and percentages', () => {
    expect(formatDisplayValue('order_count', 231)).toBe('231');
    expect(formatDisplayValue('average_items', 2.3456)).toBe('2.35');
    expect(formatDisplayValue('conversion_rate_pct', 0.082)).toBe('8.2%');
    expect(formatDisplayValue('market_share', 8.2)).toBe('8.2%');
    expect(formatDisplayValue('gross_margin', 1269392.42)).toBe('$1,269,392.42');
    expect(formatDisplayValue('margin_pct', 86.3)).toBe('86.3%');
  });

  // V11: seasons read "2,014" in App tiles and tables, and in the Ask and notebook grids.
  it('shows a season or year column as years, whatever number format the column carries', () => {
    expect(inferDisplayValueKind('SEASON', [2014, 2015])).toBe('year');
    expect(formatDisplayValue('SEASON', 2014, [2014, 2018])).toBe('2014');
    expect(formatDisplayValue('season', '2018')).toBe('2018');
    expect(formatDisplayValue('FISCAL_YEAR', 2018, [], { compact: true })).toBe('2018');
    expect(formatChartValue('SEASON', 2016)).toBe('2016');
    // A Dataset field's number contract does not make a year "2,014".
    expect(formatDisplayValue('SEASON', 2014, [], { meta: { kind: 'number' } })).toBe('2014');
    expect(formatDisplayValue('SEASON', 2014, [], { meta: { kind: 'count' } })).toBe('2014');
    // Money, shares and other numbers are unchanged.
    expect(formatDisplayValue('SEASON', 2014, [], { meta: { kind: 'currency' } })).toBe('$2,014.00');
    expect(formatDisplayValue('WINS', 2014)).toBe('2,014');
    expect(formatDisplayValue('POINTS_PER_SEASON', 2014)).toBe('2,014');
  });

  // V12: GAME_ID read "22,100,330" in the Ask grid.
  it('shows identifier columns as stored, with no thousands separator', () => {
    expect(formatDisplayValue('GAME_ID', 22100330, [22100330])).toBe('22100330');
    expect(formatDisplayValue('TEAM_ID', '1610612763')).toBe('1610612763');
    expect(formatDisplayValue('playerId', 201939, [], { compact: true })).toBe('201939');
    expect(formatDisplayValue('ZIP_CODE', 94105, [], { meta: { kind: 'number' } })).toBe('94105');
    expect(formatChartValue('GAME_ID', 22100330)).toBe('22100330');
    // A count of identifiers is a quantity.
    expect(isIdentifierColumn('COUNT(DISTINCT PLAYER_ID)')).toBe(false);
    expect(isIdentifierColumn('player_id_count')).toBe(false);
    expect(formatDisplayValue('COUNT(DISTINCT PLAYER_ID)', 2611)).toBe('2,611');
  });

  it('formats years, months, dates, and timestamps by their semantic role', () => {
    expect(formatDisplayValue('fiscal_year', 2006)).toBe('2006');
    expect(formatDisplayValue('fiscal_year', '2006')).toBe('2006');
    expect(formatDisplayValue('order_year', '2016-01-01T00:00:00.000Z')).toBe('2016');
    expect(formatDisplayValue('reporting_month', 1)).toBe('Jan');
    expect(formatDisplayValue('reporting_month', '2026-01')).toBe('Jan 2026');
    expect(formatDisplayValue('order_date', '2026-01-01')).toBe('Jan 1, 2026');
    expect(formatDisplayValue('ordered_at', '2026-01-01T00:00:00.000Z')).toBe('Jan 1, 2026');
    expect(formatDisplayValue('event_time', '2026-01-01T14:30:00Z')).toBe('Jan 1, 2026, 2:30 PM');
    expect(formatDisplayValue('monthly', '2016-09-01T00:00:00.000Z')).toBe('Sep 2016');
    expect(formatDisplayValue('cohort_month', '2017-03-01T00:00:00.000Z')).toBe('Mar 2017');
    expect(formatDisplayValue('snapshot', '2016-09-01T00:00:00.000Z', ['2016-09-01T00:00:00.000Z'])).toBe('Sep 1, 2016');
    expect(formatDisplayValue('event_time', '14:30:00')).toBe('2:30 PM');
    expect(formatDisplayValue('event_time', '2026-01-01T14:30:00')).toBe('Jan 1, 2026, 2:30 PM');
  });

  it('lets authored formatting override a neutral column name', () => {
    expect(formatDisplayValue('result', 42.5, [42.5], { format: 'currency' })).toBe('$42.50');
  });
});

describe('a declared units contract wins over the column name', () => {
  it('formats fractions, percentage points, counts, currency and grains by the meta', () => {
    expect(formatDisplayValue('drink_revenue_pct', 0.6263, [], { meta: { kind: 'percent', unit: 'fraction' } })).toBe('62.63%');
    expect(formatDisplayValue('revenue_growth_mom', 10.84, [], { meta: { kind: 'percent', unit: 'percentage_points', decimals: 1 } })).toBe('10.8 pp');
    // A share already on the 0-100 scale is a percent, never "pp" (V13, Q14); pp is for a difference of two percents.
    expect(formatDisplayValue('home_win_percent', 58.8, [], { meta: { kind: 'percent', unit: 'percent', decimals: 1 } })).toBe('58.8%');
    expect(formatDisplayValue('home_win_percent', 58.7, [], { meta: { kind: 'percent', unit: 'percent' } })).toBe('58.7%');
    expect(formatDisplayValue('orders', 2085, [], { meta: { kind: 'count' } })).toBe('2,085');
    expect(formatDisplayValue('aov', 10.7364, [], { meta: { kind: 'currency', unit: 'USD' } })).toBe('$10.74');
    expect(formatDisplayValue('eu_revenue', 10.7364, [], { meta: { kind: 'currency', unit: 'EUR' } })).toMatch(/€10\.74/);
    expect(formatDisplayValue('total_value', 42, [], { meta: { kind: 'count' } })).toBe('42');
    // Without meta the name heuristic still applies, exactly as before.
    expect(formatDisplayValue('total_value', 42, [])).toBe('$42.00');
  });
});

describe('a unit chosen on the tile', () => {
  it('reads every value in it, money with its symbol and a minus before it', () => {
    expect(formatDisplayValue('net_revenue', 1362123458.19, [], { meta: { kind: 'number', units: 'millions' } })).toBe('1,362.1M');
    expect(formatDisplayValue('line_items', 911395, [], { meta: { kind: 'count', units: 'thousands', fixedDecimals: 0 } })).toBe('911K');
    expect(formatDisplayValue('revenue', -2500000, [], { meta: { kind: 'currency', unit: 'EUR', units: 'millions' } })).toBe('-€2.5M');
    expect(formatDisplayValue('share', 0.25, [], { meta: { kind: 'percent', units: 'millions' } })).toBe('25%');
  });

  it('keeps the chosen decimals on short numbers', () => {
    expect(formatDisplayValue('total', 33116752392.08, [], { meta: { kind: 'number', notation: 'compact', fixedDecimals: 2 } })).toBe('33.12B');
  });

  it('keeps significant digits on short numbers only when asked, and never over the field’s own decimals', () => {
    expect(formatDisplayValue('total', 33116752392.08, [], { compact: true })).toBe('33.1B');
    expect(formatDisplayValue('total', 33116752392.08, [], { compact: true, significantDigits: 4 })).toBe('33.12B');
    expect(formatDisplayValue('revenue', 33116752392.08, [], { compact: true, significantDigits: 4 })).toBe('$33.12B');
    expect(formatDisplayValue('revenue', 33116752392.08, [], { compact: true, significantDigits: 4, meta: { kind: 'currency', unit: 'EUR' } })).toBe('€33.12B');
    expect(formatDisplayValue('total', 33116752392.08, [], { compact: true, significantDigits: 4, meta: { kind: 'number', fixedDecimals: 1, notation: 'compact' } })).toBe('33.1B');
    expect(formatDisplayValue('total', 12345.678, [], { significantDigits: 4 })).toBe('12,345.68');
  });
});


describe('a table column’s numbers line up (R2)', () => {
  it('gives every row the decimals the column has, up to two', () => {
    const values = [1_362_123_458.19, 1_329_226_030.4, 1_326_055_452];
    const meta = alignedColumnMeta('Net revenue', values, { kind: 'number' });
    expect(values.map((value) => formatDisplayValue('Net revenue', value, values, { meta }))).toEqual(['1,362,123,458.19', '1,329,226,030.40', '1,326,055,452.00']);
  });

  it('leaves whole numbers, money, codes, years and an author’s own format alone', () => {
    expect(alignedColumnMeta('line_items', [911_395, 30_199])).toBeUndefined();
    expect(alignedColumnMeta('revenue', [1.5, 2])).toBeUndefined();
    expect(alignedColumnMeta('store_id', [1.5, 2], { kind: 'number' })).toBeUndefined();
    expect(alignedColumnMeta('share', [1.5, 2], { kind: 'number', fixedDecimals: 0 })).toBeUndefined();
  });

  // New-user test V18 p8: an Ask answer's NET_REVENUE came back as numeric strings described as text, and
  // ROMANIA read 1,355,017,930.9 under 1,364,501,605.47.
  it('lines up a column described as text whose every value is a number, keeping the trailing zero', () => {
    const values = ['1364501605.47', '1360438784.09', '1355461540.82', '1355017930.9', '1342843920.06'];
    const text = { kind: 'text' as const };
    expect(values.map((value) => formatDisplayValue('NET_REVENUE', value, values, { meta: text }))[3]).toBe('1,355,017,930.9');
    const meta = alignedColumnMeta('NET_REVENUE', values, text);
    expect(meta).toEqual({ kind: 'number', fixedDecimals: 2 });
    expect(values.map((value) => formatDisplayValue('NET_REVENUE', value, values, { meta }))).toEqual(['1,364,501,605.47', '1,360,438,784.09', '1,355,461,540.82', '1,355,017,930.90', '1,342,843,920.06']);
    expect(alignedColumnMeta('NET_REVENUE', [1_355_017_930.9, null, 1_342_843_920.06], text)).toEqual({ kind: 'number', fixedDecimals: 2 });
  });

  it('leaves real text, whole numbers and codes described as text alone', () => {
    const text = { kind: 'text' as const };
    expect(alignedColumnMeta('nation', ['FRANCE', 'PERU'], text)).toBeUndefined();
    expect(alignedColumnMeta('version', ['1.5', 'beta'], text)).toBeUndefined();
    expect(alignedColumnMeta('orders', ['12', '30'], text)).toBeUndefined();
    expect(alignedColumnMeta('nation_key', ['1.5', '2'], text)).toBeUndefined();
    expect(alignedColumnMeta('notes', [null, ''], text)).toBeUndefined();
  });
});

// New-user test V18 p10: a notebook column NET_REVENUE_M (in millions, no currency) read "$1,333.63", and its
// chart axis "$0 … $1.5K", while the App tile beside it read 1,333.63.
describe('a currency only its name suggests', () => {
  const values = [1333.63, 1329.23, 1344.88];

  it('is a number column whose name alone reads as money, with nothing declared', () => {
    expect(isCurrencyOnlyByName('NET_REVENUE_M', values)).toBe(true);
    expect(isCurrencyOnlyByName('avg_price', ['10.5', '12'])).toBe(true);
    // Declared money, a declared number, or a format asked for: the declaration decides.
    expect(isCurrencyOnlyByName('NET_REVENUE_M', values, { kind: 'currency', unit: 'USD' })).toBe(false);
    expect(isCurrencyOnlyByName('NET_REVENUE_M', values, { kind: 'number' })).toBe(false);
    expect(isCurrencyOnlyByName('NET_REVENUE_M', values, undefined, 'currency')).toBe(false);
    // Names read some other way, codes, and columns that are not all numbers are not money guesses.
    for (const column of ['LINE_ITEMS_K', 'margin_pct', 'order_year', 'price_id']) expect(isCurrencyOnlyByName(column, [1, 2]), column).toBe(false);
    expect(isCurrencyOnlyByName('price_band', ['low', 'high'])).toBe(false);
    expect(isCurrencyOnlyByName('revenue', [null, ''])).toBe(false);
  });

  it('reads as a plain number once described as one, and the name rule is unchanged for results that keep it', () => {
    expect(values.map((value) => formatDisplayValue('NET_REVENUE_M', value, values, { meta: { kind: 'number' } }))).toEqual(['1,333.63', '1,329.23', '1,344.88']);
    expect(formatChartValue('NET_REVENUE_M', 1500, undefined, { kind: 'number' })).toBe('1.5K');
    expect(formatDisplayValue('NET_REVENUE_M', 1333.63, values)).toBe('$1,333.63');
  });
});

describe('a quarter reads as the quarter (D1)', () => {
  it('shows a quarter column\'s first day as "Q1 2024", never "Jan 1, 2024"', () => {
    const meta = { kind: 'date' as const, grain: 'quarter' };
    expect(['2024-01-01', '2024-04-01', '2024-07-01T00:00:00.000Z', '2024-10-01'].map((value) => formatDisplayValue('order_quarter', value, [], { meta }))).toEqual(['Q1 2024', 'Q2 2024', 'Q3 2024', 'Q4 2024']);
    expect(formatQuarter('2025-06-29')).toBe('Q2 2025');
    expect(formatQuarter('not a date')).toBeUndefined();
    // A day stays a day.
    expect(formatDisplayValue('order_date', '2024-01-01', [], { meta: { kind: 'date', grain: 'day' } })).toBe('Jan 1, 2024');
  });
});
