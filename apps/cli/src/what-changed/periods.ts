/**
 * Periods for "What changed since your last visit": a period's first day, the
 * day after it, its words ("November 2026", "Q3 2026"), and the grain of a
 * saved query's date column when the query does not declare one.
 *
 * Calendar days in UTC, `YYYY-MM-DD`, as the series engines read them.
 * Pure: no I/O.
 */
import type { SeriesTileGrain } from '@zlens/core';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const WHAT_CHANGED_GRAINS: readonly SeriesTileGrain[] = ['day', 'week', 'month', 'quarter', 'year'];

export function isGrain(value: unknown): value is SeriesTileGrain {
  return typeof value === 'string' && (WHAT_CHANGED_GRAINS as readonly string[]).includes(value);
}

/** A calendar day from a date, a timestamp or a `YYYY-MM-DD…` string; undefined otherwise. */
export function dayOf(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(value.trim());
  if (!match) return undefined;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCMonth() === Number(match[2]) - 1 ? date : undefined;
}

export function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The first day of the `grain` period that holds `date` (weeks start on Monday). */
export function startOfPeriod(date: Date, grain: SeriesTileGrain): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  if (grain === 'year') return new Date(Date.UTC(year, 0, 1));
  if (grain === 'quarter') return new Date(Date.UTC(year, month - (month % 3), 1));
  if (grain === 'month') return new Date(Date.UTC(year, month, 1));
  const day = new Date(Date.UTC(year, month, date.getUTCDate()));
  if (grain === 'week') day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
}

/** The first day after the `grain` period starting on `period`. */
export function periodEnd(period: string, grain: SeriesTileGrain): string {
  const start = dayOf(period);
  if (!start) return period;
  const next = new Date(start);
  if (grain === 'year') next.setUTCFullYear(next.getUTCFullYear() + 1);
  else if (grain === 'quarter') next.setUTCMonth(next.getUTCMonth() + 3);
  else if (grain === 'month') next.setUTCMonth(next.getUTCMonth() + 1);
  else if (grain === 'week') next.setUTCDate(next.getUTCDate() + 7);
  else next.setUTCDate(next.getUTCDate() + 1);
  return formatDay(next);
}

/** The words for one period, as the series engines write them. */
export function periodWords(period: string, grain: SeriesTileGrain): string {
  const start = dayOf(period);
  if (!start) return period;
  if (grain === 'month') return `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}`;
  if (grain === 'quarter') return `Q${Math.floor(start.getUTCMonth() / 3) + 1} ${start.getUTCFullYear()}`;
  if (grain === 'year') return String(start.getUTCFullYear());
  if (grain === 'week') return `the week of ${period}`;
  return period;
}

/**
 * The grain of a series of period starts, read from the days themselves: every
 * day the first of a year, of a quarter or of a month, or every day a Monday.
 * Undefined when the days repeat (more than one row per period, so not one
 * series) or fit no grain.
 */
export function inferGrain(days: readonly Date[]): SeriesTileGrain | undefined {
  if (days.length < 2) return undefined;
  const keys = days.map(formatDay);
  if (new Set(keys).size !== keys.length) return undefined;
  const firstOfMonth = days.every((day) => day.getUTCDate() === 1);
  if (firstOfMonth && days.every((day) => day.getUTCMonth() === 0)) return 'year';
  if (firstOfMonth && days.every((day) => day.getUTCMonth() % 3 === 0)) {
    // Months that happen to fall on quarter starts: quarters only when no two are closer than three months.
    const sorted = [...days].sort((left, right) => left.getTime() - right.getTime());
    const monthsApart = sorted.slice(1).map((day, index) => (day.getUTCFullYear() - sorted[index]!.getUTCFullYear()) * 12 + day.getUTCMonth() - sorted[index]!.getUTCMonth());
    if (monthsApart.every((gap) => gap >= 3)) return 'quarter';
  }
  if (firstOfMonth) return 'month';
  if (days.every((day) => day.getUTCDay() === 1)) return 'week';
  return 'day';
}
