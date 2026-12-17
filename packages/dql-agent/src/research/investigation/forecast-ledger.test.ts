import { describe, expect, it } from 'vitest';
import { forecastLedgerEntries, forecastTrackRecord, parseForecastLedgerEntry, type ForecastLedgerEntryV1 } from './forecast-ledger.js';
import type { SeriesAnswerV1 } from './series-answer.js';

const frame = { metric: { ref: 'metric:orders.revenue', label: 'Revenue' }, grain: 'month' as const, filters: '[]' };

const entry = (period: string, low: number, high: number, extra: Partial<ForecastLedgerEntryV1> = {}): ForecastLedgerEntryV1 => ({
  version: 1, runId: `run-${period}`, step: 1, issuedAt: `${period.slice(0, 7)}-02T00:00:00.000Z`.replace(/^(\d{4})-(\d{2})/, (_all, year, month) => {
    // Issued in the month before the period.
    const previous = Number(month) === 1 ? `${Number(year) - 1}-12` : `${year}-${String(Number(month) - 1).padStart(2, '0')}`;
    return previous;
  }),
  metric: frame.metric, grain: 'month', filters: '[]', horizon: 1, period, label: period, lastPeriod: '2000-01-01',
  value: (low + high) / 2, low, high, rounding: 10, level: 0.8, method: 'seasonal_naive', labelLine: 'baseline_forecast',
  ...extra,
});

const actuals = [
  { period: '2025-02-01', label: 'February 2025', value: 100 },
  { period: '2025-03-01', label: 'March 2025', value: 105 },
  { period: '2025-04-01', label: 'April 2025', value: 130 },
  { period: '2025-05-01', label: 'May 2025', value: 98 },
  { period: '2025-06-01', label: 'June 2025', value: 101 },
  { period: '2025-07-01', label: 'July 2025', value: 99 },
];

describe('the forecast ledger', () => {
  it('keeps one entry per period a forecast gave, with the figures as the answer stated them', () => {
    const analysis = {
      version: 1, program: 'forecast', trust: 'governed', checks: [], metric: frame.metric, grain: 'month', filters: '[]', text: '',
      line: { id: 'forecast_backtested', words: 'Forecast, backtested', sentence: 'x' },
      series: [{ period: '2025-07-01', label: 'July 2025', value: 99 }],
      forecast: {
        level: 0.8, horizon: 2, method: { id: 'holt_winters_additive', label: 'Holt-Winters' }, baseline: { id: 'seasonal_naive', label: 'same month last year' },
        points: [
          { period: '2025-08-01', label: 'August 2025', step: 1, value: 100, low: 90, high: 110, rounding: 10 },
          { period: '2025-09-01', label: 'September 2025', step: 2, value: 100, low: 80, high: 120, rounding: 10 },
        ],
        backtest: { origins: 10, tested: 8, held: 7 },
      },
    } as SeriesAnswerV1;
    const entries = forecastLedgerEntries(analysis, { runId: 'r1', issuedAt: '2025-08-21T00:00:00.000Z' });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ runId: 'r1', step: 1, period: '2025-08-01', lastPeriod: '2025-07-01', low: 90, high: 110, method: 'holt_winters_additive', labelLine: 'forecast_backtested', level: 0.8, grain: 'month' });
    expect(entries.map((stored) => parseForecastLedgerEntry(JSON.parse(JSON.stringify(stored))))).toEqual(entries);
    // A refused answer, or anything but a forecast, keeps nothing.
    expect(forecastLedgerEntries({ ...analysis, refused: { reason: 'short_history', message: 'm' } }, { runId: 'r2', issuedAt: 'x' })).toEqual([]);
    expect(forecastLedgerEntries({ ...analysis, program: 'unusual' }, { runId: 'r3', issuedAt: 'x' })).toEqual([]);
  });

  it('records the date field the forecast read, so Home can read the same one again', () => {
    const analysis = {
      version: 1, program: 'forecast', trust: 'governed', checks: [], metric: frame.metric, timeRef: 'dimension:orders.order_date', grain: 'day', filters: '[]', text: '',
      line: { id: 'baseline_forecast', words: 'Forecast', sentence: 'x' },
      series: [{ period: '2025-06-29', label: '29 Jun 2025', value: 40 }],
      forecast: {
        level: 0.8, horizon: 1, method: { id: 'seasonal_naive', label: 'same day last week' }, baseline: { id: 'seasonal_naive', label: 'same day last week' },
        points: [{ period: '2025-06-30', label: '30 Jun 2025', step: 1, value: 40, low: 30, high: 50, rounding: 1 }],
        backtest: { origins: 10, tested: 8, held: 7 },
      },
    } as SeriesAnswerV1;
    const [stored] = forecastLedgerEntries(analysis, { runId: 'r1', issuedAt: '2025-06-30T00:00:00.000Z' });
    expect(stored!.timeField).toBe('dimension:orders.order_date');
    expect(parseForecastLedgerEntry(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    // An entry stored before the field was recorded still reads, with no date field.
    const { timeField: _dropped, ...older } = stored!;
    expect(parseForecastLedgerEntry(JSON.parse(JSON.stringify(older)))).toEqual(older);
  });

  it('scores the periods that have happened: "inside the range in 5 of the last 6 months"', () => {
    const entries = [
      entry('2025-02-01', 90, 110), entry('2025-03-01', 95, 115), entry('2025-04-01', 95, 115),
      entry('2025-05-01', 90, 110), entry('2025-06-01', 90, 110), entry('2025-07-01', 90, 110),
      // Not happened yet: not scored.
      entry('2025-08-01', 90, 110),
    ];
    const record = forecastTrackRecord(entries, actuals, frame)!;
    expect(record).toMatchObject({ scored: 6, held: 5 });
    expect(record.periods.find((period) => period.period === '2025-04-01')?.held).toBe(false);
    expect(record.text).toBe('Track record: the actual value fell inside the forecast range in 5 of the last 6 months forecast here.');
  });

  it('a period counts once, by the latest forecast given for it; another series and a forecast made after the fact do not count', () => {
    const entries = [
      entry('2025-04-01', 95, 115, { issuedAt: '2025-03-02T00:00:00.000Z' }),
      entry('2025-04-01', 120, 140, { issuedAt: '2025-03-20T00:00:00.000Z' }),
      entry('2025-05-01', 0, 1, { filters: '[{"ref":"dimension:orders.region","op":"eq","values":["West"]}]' }),
      entry('2025-06-01', 0, 1, { grain: 'week' }),
      entry('2025-07-01', 0, 1, { lastPeriod: '2025-07-01' }),
    ];
    const record = forecastTrackRecord(entries, actuals, frame)!;
    expect(record).toMatchObject({ scored: 1, held: 1 });
    expect(record.text).toBe('Track record: the one month forecast here so far, 2025-04-01, came in inside its range.');
  });

  it('nothing to say before any forecast period has happened', () => {
    expect(forecastTrackRecord([entry('2025-09-01', 90, 110)], actuals, frame)).toBeUndefined();
    expect(forecastTrackRecord([], actuals, frame)).toBeUndefined();
  });

  it('a stored line that is not an entry is skipped', () => {
    expect(parseForecastLedgerEntry({ version: 2 })).toBeUndefined();
    expect(parseForecastLedgerEntry({ ...entry('2025-02-01', 1, 2), labelLine: 'certified' })).toBeUndefined();
    expect(parseForecastLedgerEntry('nope')).toBeUndefined();
  });
});
