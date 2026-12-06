/**
 * A SERIES AS WHOLE, EQUAL PERIODS. The pipeline's rows become one value per
 * period, oldest first, each period the first day of its bucket and exactly
 * one bucket after the one before. A gap is refused, or counted as zero only
 * when the caller says the metric adds up and no run of gaps lasts a full
 * season: that long without a row is no data, not zero (B20). The floors every program shares
 * (12 points, 2 seasons) and the intermittency check live here too.
 */
import { formatDecimal, type ExactDecimal } from '../../../analytical-execution-graph.js';
import type { Grain } from '../../../ask-pipeline/intent.js';
import { addGrains, formatDay, parseDay, startOfGrain, windowLabel } from '../windows.js';
import { DEFAULT_SEASON_LENGTH, SERIES_THRESHOLDS } from './thresholds.js';
import type { PreparedSeriesV1, SeriesCheckV1, SeriesInputV1, SeriesRefusalReasonV1, SeriesRefusedV1 } from './types.js';

/** A span longer than this many periods is not a series these programs read. */
const MAX_PERIODS = 20_000;

const GRAIN_NAMES: Record<Grain, { one: string; many: string }> = {
  day: { one: 'day', many: 'days' },
  week: { one: 'week', many: 'weeks' },
  month: { one: 'month', many: 'months' },
  quarter: { one: 'quarter', many: 'quarters' },
  year: { one: 'year', many: 'years' },
};

export function grainWords(grain: Grain, count: number): string {
  return count === 1 ? GRAIN_NAMES[grain].one : GRAIN_NAMES[grain].many;
}

export function refused(reason: SeriesRefusalReasonV1, message: string, checks: SeriesCheckV1[] = []): SeriesRefusedV1 {
  return {
    status: 'refused', reason, message, checks,
    facts: [{ factId: 'f-refusal', kind: 'series_refusal', details: { reason, message } }],
  };
}

const isExactDecimal = (value: unknown): value is ExactDecimal =>
  typeof value === 'object' && value !== null && typeof (value as ExactDecimal).coefficient === 'bigint' && typeof (value as ExactDecimal).scale === 'number';

/** A cell as a number, or undefined when it holds no value. */
export function numericValue(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return undefined;
    const number = Number(text);
    return Number.isFinite(number) ? number : undefined;
  }
  if (isExactDecimal(value)) return Number(formatDecimal(value));
  return undefined;
}

/** The words a reader sees for one period of `grain` starting on `period`. */
export function periodLabel(period: string, grain: Grain): string {
  const start = parseDay(period)!;
  return windowLabel({ start: period, end: formatDay(addGrains(start, grain, 1)) }, grain);
}

/** The period `steps` buckets after `period`. */
export function periodAfter(period: string, grain: Grain, steps: number): string {
  return formatDay(addGrains(parseDay(period)!, grain, steps));
}

export type PreparedSeriesResult = { ok: true; series: PreparedSeriesV1; checks: SeriesCheckV1[] } | { ok: false; refusal: SeriesRefusedV1 };

export interface PrepareSeriesOptionsV1 {
  /**
   * A run of periods with no row a full season long: `refuse` the series (the default), or `report` it in
   * `noDataRuns`, counted as zero, for a program that reads only part of the series to judge against what it reads
   * (B23). Only for `gaps: 'zero'`; any gap still refuses otherwise.
   */
  noDataRuns?: 'refuse' | 'report';
}

/** The sentence for periods with no row that are no data: how many, and the first. */
export function noValueMessage(gaps: readonly string[], grain: Grain): string {
  return `${gaps.length} ${grainWords(grain, gaps.length)} inside the series have no value (the first is ${periodLabel(gaps[0]!, grain)})`;
}

/** A refusal for periods with no row that are no data, as the series preparation gives it. */
export function noValueRefusal(gaps: readonly string[], grain: Grain): SeriesRefusedV1 {
  const message = noValueMessage(gaps, grain);
  return refused('invalid_series', message, [{ id: 'series_shape', status: 'failed', reason: message }]);
}

export function prepareSeries(input: SeriesInputV1, options: PrepareSeriesOptionsV1 = {}): PreparedSeriesResult {
  const grain = input.grain;
  const seasonLength = input.seasonLength ?? DEFAULT_SEASON_LENGTH[grain];
  const label = input.label?.trim() || 'the metric';
  const fail = (message: string): PreparedSeriesResult => ({
    ok: false,
    refusal: refused('invalid_series', message, [{ id: 'series_shape', status: 'failed', reason: message }]),
  });
  if (!DEFAULT_SEASON_LENGTH[grain]) return fail(`"${String(grain)}" is not a period length these programs read`);
  if (!Number.isInteger(seasonLength) || seasonLength < 1) return fail(`a season of ${seasonLength} periods is not a whole number of periods`);

  const byPeriod = new Map<string, number | undefined>();
  for (const point of input.points) {
    const day = parseDay(point.period);
    if (!day) return fail(`the period "${String(point.period)}" is not a date`);
    const period = formatDay(day);
    if (formatDay(startOfGrain(day, grain)) !== period) return fail(`${period} is not the first day of a ${GRAIN_NAMES[grain].one}`);
    if (byPeriod.has(period)) return fail(`the series has two values for ${periodLabel(period, grain)}`);
    byPeriod.set(period, numericValue(point.value));
  }
  const known = [...byPeriod.entries()].filter(([, value]) => value !== undefined).map(([period]) => period).sort();
  if (known.length === 0) return fail(`the series has no values`);

  // Leading and trailing periods without a value are outside the series;
  // the ones inside the span are gaps. With a known end, the span runs up to it:
  // a complete period with no row just before the end is a gap too (B20).
  const first = known[0]!;
  const endDay = input.end ? parseDay(input.end) : undefined;
  if (input.end && !endDay) return fail(`the end "${String(input.end)}" is not a date`);
  const end = endDay ? formatDay(startOfGrain(endDay, grain)) : undefined;
  const last = end && periodAfter(known[known.length - 1]!, grain, 1) < end ? periodAfter(end, grain, -1) : known[known.length - 1]!;
  const points: PreparedSeriesV1['points'] = [];
  const gaps: string[] = [];
  let cursor = first;
  while (cursor <= last) {
    if (points.length >= MAX_PERIODS) return fail(`the series spans more than ${MAX_PERIODS} ${GRAIN_NAMES[grain].many}`);
    const value = byPeriod.get(cursor);
    if (value === undefined) gaps.push(cursor);
    points.push({ period: cursor, label: periodLabel(cursor, grain), value: value ?? 0 });
    cursor = periodAfter(cursor, grain, 1);
  }
  // Periods with no row at all count as zero only for a metric that adds up, and only in runs shorter than a season: a
  // full season with no row is no data (a table that skips ten months), never a season of zeros (B20). A program that
  // reads only part of the series asks for those runs instead, and refuses only when one is inside what it reads (B23).
  const runs = input.gaps === 'zero' ? gapRuns(gaps, grain).filter((run) => run.length >= seasonLength) : [];
  if (gaps.length && (input.gaps !== 'zero' || (runs.length && options.noDataRuns !== 'report'))) return { ok: false, refusal: noValueRefusal(gaps, grain) };
  const indexOf = new Map(points.map((point, index) => [point.period, index]));
  const noDataRuns = runs.map((run) => ({ from: indexOf.get(run.first)!, to: indexOf.get(run.first)! + run.length - 1 }));
  const span = `${points.length} ${grainWords(grain, points.length)} from ${points[0]!.label} to ${points[points.length - 1]!.label}`;
  // Reported runs a season long are no data, not zeros: the program that reads around them says what it read (B23).
  const noData = runs.reduce((total, run) => total + run.length, 0);
  const counted = gaps.length - noData;
  const checks: SeriesCheckV1[] = [{
    id: 'series_shape', status: 'passed',
    reason: !gaps.length
      ? `${span}, none missing`
      : noData
        ? `${span}; ${noData} with no rows in a full season or more are no data (the first is ${periodLabel(runs[0]!.first, grain)})${counted ? `; ${counted} other${counted === 1 ? '' : 's'} with no rows counted as zero` : ''}`
        : `${span}; ${gaps.length} with no rows counted as zero`,
  }];
  return {
    ok: true,
    series: { grain, seasonLength, label, points, values: points.map((point) => point.value), zeroFilled: gaps.length, noDataRuns, noRow: gaps.map((gap) => indexOf.get(gap)!) },
    checks,
  };
}

/** The runs of periods in a row among `periods` (sorted, oldest first): each run's first period and length. */
function gapRuns(periods: readonly string[], grain: Grain): Array<{ first: string; length: number }> {
  const runs: Array<{ first: string; length: number }> = [];
  for (let index = 0; index < periods.length; index += 1) {
    if (index > 0 && periodAfter(periods[index - 1]!, grain, 1) === periods[index]) runs[runs.length - 1]!.length += 1;
    else runs.push({ first: periods[index]!, length: 1 });
  }
  return runs;
}

/** The shared floors: at least 12 points and 2 full seasons. */
export function historyFloor(count: number, seasonLength: number, grain: Grain): { ok: boolean; check: SeriesCheckV1; message: string } {
  const seasons = seasonLength > 1 ? Math.floor(count / seasonLength) : undefined;
  const needed = Math.max(SERIES_THRESHOLDS.minPoints, seasonLength > 1 ? SERIES_THRESHOLDS.minSeasons * seasonLength : 0);
  const ok = count >= needed;
  const have = seasons === undefined ? `${count} ${grainWords(grain, count)}` : `${count} ${grainWords(grain, count)} (${seasons} full ${seasons === 1 ? 'season' : 'seasons'} of ${seasonLength})`;
  const need = seasonLength > 1
    ? `at least ${SERIES_THRESHOLDS.minPoints} points and ${SERIES_THRESHOLDS.minSeasons} full seasons, ${needed} ${grainWords(grain, needed)}`
    : `at least ${SERIES_THRESHOLDS.minPoints} points`;
  return {
    ok,
    check: { id: 'history_length', status: ok ? 'passed' : 'failed', reason: `${have}; needs ${need}` },
    message: `The history holds ${have}; this needs ${need}.`,
  };
}

/**
 * Intermittent: on average more than 1.32 periods per non-zero value. A
 * series of mostly zeros has no typical level to forecast or compare with.
 */
export function intermittency(values: readonly number[], grain: Grain): { intermittent: boolean; check: SeriesCheckV1; message: string } {
  const nonZero = values.filter((value) => value !== 0).length;
  const zeros = values.length - nonZero;
  const interval = nonZero === 0 ? Number.POSITIVE_INFINITY : values.length / nonZero;
  const intermittent = interval > SERIES_THRESHOLDS.intermittentInterval;
  const words = zeros === 0
    ? `no ${grainWords(grain, 2)} are zero`
    : `${zeros} of ${values.length} ${grainWords(grain, values.length)} are zero`;
  return {
    intermittent,
    check: {
      id: 'intermittent', status: intermittent ? 'failed' : 'passed',
      reason: intermittent ? `${words}: the series is intermittent` : words,
    },
    message: `${words.charAt(0).toUpperCase()}${words.slice(1)}, so the series is mostly empty periods and has no typical level to work from.`,
  };
}
