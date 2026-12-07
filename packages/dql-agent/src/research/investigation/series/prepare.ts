/**
 * A SERIES AS WHOLE, EQUAL PERIODS. The pipeline's rows become one value per
 * period, oldest first, each period the first day of its bucket and exactly
 * one bucket after the one before. A long run of periods with no row (a full
 * season, or four weeks of days) is no data, never zeros (B20): the series is
 * read from the first period after the last such run, and nothing before it is
 * read (the long-gap rule). In what is read, a gap is refused, or counted as
 * zero when the caller says the metric adds up. The floors every program shares
 * (12 points, 2 seasons) and the intermittency check live here too.
 */
import { formatDecimal, type ExactDecimal } from '../../../analytical-execution-graph.js';
import type { Grain } from '../../../ask-pipeline/intent.js';
import { addGrains, formatDay, parseDay, startOfGrain, windowLabel } from '../windows.js';
import { DEFAULT_SEASON_LENGTH, LONG_GAP_PERIODS, SERIES_THRESHOLDS } from './thresholds.js';
import type { AskNarrationFactV1 } from '../../../ask-result-narration.js';
import type { PreparedSeriesV1, SeriesCheckV1, SeriesInputV1, SeriesRefusalReasonV1, SeriesRefusedV1, SeriesStartsAfterGapV1 } from './types.js';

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

/** The sentence for periods with no row that are no data: how many, and the first. */
export function noValueMessage(gaps: readonly string[], grain: Grain): string {
  return `${gaps.length} ${grainWords(grain, gaps.length)} inside the series have no value (the first is ${periodLabel(gaps[0]!, grain)})`;
}

/** A refusal for periods with no row that are no data, as the series preparation gives it. */
export function noValueRefusal(gaps: readonly string[], grain: Grain): SeriesRefusedV1 {
  const message = noValueMessage(gaps, grain);
  return refused('invalid_series', message, [{ id: 'series_shape', status: 'failed', reason: message }]);
}

/** "on 2022-11-01", "with the week of 2022-10-31", "in November 2022": where a period of `grain` is placed in words. */
function atPeriod(label: string, grain: Grain): string {
  return grain === 'day' ? `on ${label}` : grain === 'week' ? `with ${label}` : `in ${label}`;
}

/** The first period read after the last long gap, and the sentence every answer from it says. */
function startsAfterGap(first: { period: string; label: string }, noRow: number, notRead: number, grain: Grain): SeriesStartsAfterGapV1 {
  return {
    period: first.period, label: first.label, noRow, notRead,
    sentence: `The history starts ${atPeriod(first.label, grain)}: the ${noRow} ${grainWords(grain, noRow)} before it ${noRow === 1 ? 'has' : 'have'} no rows.`,
  };
}

/** The computed fact behind the sentence, so a narration of it is checked like every other figure. */
function startsAfterGapFact(start: SeriesStartsAfterGapV1, grain: Grain): AskNarrationFactV1 {
  return {
    factId: 'f-history-start', kind: 'series_history_start',
    values: { noRowPeriods: start.noRow, notReadPeriods: start.notRead },
    details: { start: start.label, grain },
  };
}

/** A sentence after a message that may end without a full stop. */
function joinSentence(message: string, sentence: string): string {
  return `${message}${/[.!?]$/.test(message.trim()) ? '' : '.'} ${sentence}`;
}

/**
 * An answer, or a refusal, from a series read after its last long gap says so in its own text, with the fact behind
 * it; its history carries where it starts. Anything else is returned as it is.
 */
export function withStartsAfterGap<T extends { status: string; facts: AskNarrationFactV1[] }>(result: T, series: PreparedSeriesV1): T {
  const start = series.startsAfterGap;
  if (!start) return result;
  const facts = [...result.facts, startsAfterGapFact(start, series.grain)];
  if (result.status === 'refused') {
    const refusal = result as unknown as SeriesRefusedV1;
    return { ...result, message: joinSentence(refusal.message, start.sentence), facts };
  }
  const answer = result as unknown as { text: string; history?: Record<string, unknown> };
  return {
    ...result, facts,
    text: joinSentence(answer.text, start.sentence),
    ...(answer.history ? { history: { ...answer.history, startsAfterGap: start } } : {}),
  };
}

export function prepareSeries(input: SeriesInputV1): PreparedSeriesResult {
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
  // A long run of periods with no row (`LONG_GAP_PERIODS`: a full season, or four weeks of days) is no data (a table
  // that skips ten months), never a run of zeros (B20). The series is read from the first period after the last such
  // run; nothing before it is read. A run that reaches the end of the history leaves nothing to read after it, so the
  // series is refused, as before.
  const runs = gapRuns(gaps, grain).filter((run) => run.length >= LONG_GAP_PERIODS[grain]);
  const lastRun = runs[runs.length - 1];
  let from = 0;
  let start: SeriesStartsAfterGapV1 | undefined;
  if (lastRun) {
    const runEnd = points.findIndex((point) => point.period === lastRun.first) + lastRun.length - 1;
    if (runEnd >= points.length - 1) return { ok: false, refusal: noValueRefusal(gaps, grain) };
    from = runEnd + 1;
    start = startsAfterGap(points[from]!, lastRun.length, from - lastRun.length, grain);
  }
  const read = points.slice(from);
  const left = gaps.filter((gap) => gap >= read[0]!.period);
  // In what is read, a period with no row counts as zero only for a metric that adds up (runs shorter than a season).
  if (left.length && input.gaps !== 'zero') {
    const refusal = noValueRefusal(left, grain);
    return { ok: false, refusal: start ? { ...refusal, message: joinSentence(refusal.message, start.sentence), facts: [...refusal.facts, startsAfterGapFact(start, grain)] } : refusal };
  }
  const span = `${read.length} ${grainWords(grain, read.length)} from ${read[0]!.label} to ${read[read.length - 1]!.label}`;
  const notRead = start ? `; ${start.sentence.charAt(0).toLowerCase()}${start.sentence.slice(1, -1)}, and the ${start.notRead} ${grainWords(grain, start.notRead)} before those ${start.notRead === 1 ? 'is' : 'are'} not read` : '';
  const checks: SeriesCheckV1[] = [{
    id: 'series_shape', status: 'passed',
    reason: `${span}${left.length ? `; ${left.length} with no rows counted as zero` : ', none missing'}${notRead}`,
  }];
  return {
    ok: true,
    series: { grain, seasonLength, label, points: read, values: read.map((point) => point.value), zeroFilled: left.length, ...(start ? { startsAfterGap: start } : {}) },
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
