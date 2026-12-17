/**
 * THE FORECAST LEDGER (advanced analytics Phase 2, decision D4). The new
 * answers: only a host with them on keeps it.
 *
 * Every forecast the app gives is kept: the metric, the grain, the
 * restrictions, the period it forecast, the figures as the answer stated them
 * (value and range), the range's level, the method and the label line. When
 * the actual value for that period exists, a later answer about the same
 * series scores it, and the answer says how often the range held: "Track
 * record: the actual value fell inside the range in 5 of the last 6 months
 * forecast here." The track record is a forecast's version of certification;
 * it never makes the forecast Certified.
 *
 * Pure: the host stores and reads the entries (a file on the app's own
 * volume); this module only builds and scores them.
 */
import type { Grain } from '../../ask-pipeline/intent.js';
import type { SeriesAnswerV1, SeriesFrameV1, SeriesPointViewV1, ForecastTrackRecordV1 } from './series-answer.js';

export interface ForecastLedgerEntryV1 {
  version: 1;
  /** The answer that gave it, and which of its periods. */
  runId: string;
  step: number;
  issuedAt: string;
  metric: { ref: string; label: string };
  grain: Grain;
  /** The date field the history was measured on (a vocabulary ref), so Home reads the same one; absent on older entries. */
  timeField?: string;
  /** The restrictions the history was measured under, as stable JSON. */
  filters: string;
  horizon: number;
  /** The period forecast: its first day and its words. */
  period: string;
  label: string;
  /** The last period of history the forecast was made from. */
  lastPeriod: string;
  /** The figures as the answer stated them. */
  value: number;
  low: number;
  high: number;
  rounding: number;
  level: number;
  method: string;
  labelLine: 'forecast_backtested' | 'baseline_forecast';
}

/** How many scored periods a track record states, at most: the latest. */
export const TRACK_RECORD_MAX_PERIODS = 12;

const GRAIN_PLURAL: Record<Grain, [string, string]> = {
  day: ['day', 'days'], week: ['week', 'weeks'], month: ['month', 'months'], quarter: ['quarter', 'quarters'], year: ['year', 'years'],
};

/** Whether an entry is about the same series: the same metric, grain and restrictions. */
export function sameForecastSeries(entry: Pick<ForecastLedgerEntryV1, 'metric' | 'grain' | 'filters'>, frame: Pick<SeriesFrameV1, 'metric' | 'grain' | 'filters'>): boolean {
  return entry.metric.ref === frame.metric.ref && entry.grain === frame.grain && entry.filters === frame.filters;
}

/** The ledger entries for one forecast answer: one per period it forecast. Nothing for any other answer. */
export function forecastLedgerEntries(analysis: SeriesAnswerV1, input: { runId: string; issuedAt: string }): ForecastLedgerEntryV1[] {
  const forecast = analysis.forecast;
  const labelLine = analysis.line?.id;
  if (analysis.program !== 'forecast' || !forecast || analysis.refused || (labelLine !== 'forecast_backtested' && labelLine !== 'baseline_forecast')) return [];
  const lastPeriod = analysis.series?.[analysis.series.length - 1]?.period ?? '';
  return forecast.points.map((point) => ({
    version: 1,
    runId: input.runId,
    step: point.step,
    issuedAt: input.issuedAt,
    metric: { ref: analysis.metric.ref, label: analysis.metric.label },
    grain: analysis.grain,
    ...(analysis.timeRef ? { timeField: analysis.timeRef } : {}),
    filters: analysis.filters,
    horizon: forecast.horizon,
    period: point.period,
    label: point.label,
    lastPeriod,
    value: point.value,
    low: point.low,
    high: point.high,
    rounding: point.rounding,
    level: forecast.level,
    method: forecast.method.id,
    labelLine,
  }));
}

/** A stored entry read leniently: anything that is not one is skipped. */
export function parseForecastLedgerEntry(value: unknown): ForecastLedgerEntryV1 | undefined {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const metric = record?.metric && typeof record.metric === 'object' ? record.metric as Record<string, unknown> : undefined;
  const number = (key: string) => (typeof record?.[key] === 'number' && Number.isFinite(record[key]) ? record[key] as number : undefined);
  const text = (key: string) => (typeof record?.[key] === 'string' ? record[key] as string : undefined);
  const grain = text('grain');
  const labelLine = text('labelLine');
  if (!record || record.version !== 1 || typeof metric?.ref !== 'string' || !grain || !['day', 'week', 'month', 'quarter', 'year'].includes(grain)) return undefined;
  if (labelLine !== 'forecast_backtested' && labelLine !== 'baseline_forecast') return undefined;
  const fields = ['step', 'horizon', 'value', 'low', 'high', 'rounding', 'level'].map(number);
  if (fields.some((field) => field === undefined) || !text('period') || !text('runId') || !text('issuedAt')) return undefined;
  const [step, horizon, entryValue, low, high, rounding, level] = fields as number[];
  return {
    version: 1, runId: text('runId')!, step: step!, issuedAt: text('issuedAt')!,
    metric: { ref: metric.ref, label: typeof metric.label === 'string' ? metric.label : metric.ref },
    grain: grain as Grain, ...(text('timeField') ? { timeField: text('timeField')! } : {}), filters: text('filters') ?? '[]', horizon: horizon!,
    period: text('period')!, label: text('label') ?? text('period')!, lastPeriod: text('lastPeriod') ?? '',
    value: entryValue!, low: low!, high: high!, rounding: rounding!, level: level!, method: text('method') ?? '', labelLine,
  };
}

/**
 * The track record of the forecasts given here for one series, scored against the periods that have happened. Each
 * period counts once, by the latest forecast given for it; a period not yet complete is not scored. Undefined when
 * no forecast given here has an actual value yet.
 */
export function forecastTrackRecord(entries: ForecastLedgerEntryV1[], actuals: SeriesPointViewV1[], frame: Pick<SeriesFrameV1, 'metric' | 'grain' | 'filters'>): ForecastTrackRecordV1 | undefined {
  const actualBy = new Map(actuals.map((point) => [point.period, point]));
  const latestFor = new Map<string, ForecastLedgerEntryV1>();
  for (const entry of entries) {
    if (!sameForecastSeries(entry, frame)) continue;
    // Only a forecast made before its period's figure was known.
    if (entry.lastPeriod && entry.lastPeriod >= entry.period) continue;
    const earlier = latestFor.get(entry.period);
    if (!earlier || entry.issuedAt > earlier.issuedAt) latestFor.set(entry.period, entry);
  }
  const periods = [...latestFor.values()]
    .filter((entry) => actualBy.has(entry.period))
    .sort((left, right) => left.period.localeCompare(right.period))
    .slice(-TRACK_RECORD_MAX_PERIODS)
    .map((entry) => {
      const actual = actualBy.get(entry.period)!.value;
      return { period: entry.period, label: entry.label, actual, low: entry.low, high: entry.high, held: actual >= entry.low && actual <= entry.high };
    });
  if (!periods.length) return undefined;
  const held = periods.filter((period) => period.held).length;
  const [one, many] = GRAIN_PLURAL[frame.grain];
  const last = periods[periods.length - 1]!;
  const text = periods.length === 1
    ? `Track record: the one ${one} forecast here so far, ${last.label}, came in ${last.held ? 'inside' : 'outside'} its range.`
    : `Track record: the actual value fell inside the forecast range in ${held} of the last ${periods.length} ${many} forecast here.`;
  return { scored: periods.length, held, periods, text };
}
