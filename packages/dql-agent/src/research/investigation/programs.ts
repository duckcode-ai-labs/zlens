/**
 * THE FIRST PROGRAMS: how far the data runs, what the metric was in each
 * period, and whether each period is fully covered by data. Every figure is
 * an exact decimal taken from a result the pipeline produced.
 */
import type { ResultColumnMeta } from '../../ask-pipeline/execute.js';
import { divideDecimal, parseExactDecimal, sumDecimals, type ExactDecimal } from '../../analytical-execution-graph.js';
import { filtersInWords, whereWords, yearOfPeriodValue, type InvestigationFramePlan } from './frame.js';
import { bucketDayOf, decimalOf, investigationIntent, periodValueIntent, resultColumns, timeBucket, type InvestigationFrameCore } from './intents.js';
import { runInvestigationQuery, type InvestigationRun } from './context.js';
import type { InvestigationFrameV1, InvestigationMetric, InvestigationWindow } from './types.js';
import { addDays, addGrains, addMonths, bucketsIn, daysIn, formatDay, parseDay, windowLabel } from './windows.js';

const isZero = (value: ExactDecimal | undefined) => value === undefined || value.coefficient === 0n;

const rowHasValue = (row: Record<string, unknown>, columns: { value?: string; denominator?: string }): boolean =>
  columns.denominator ? !isZero(decimalOf(row[columns.denominator])) : !isZero(decimalOf(row[columns.value!]));

/** The metric over some rows: a sum, a ratio of sums, or the one value of a non-additive metric. */
export function figureOf(metric: InvestigationMetric, rows: Array<Record<string, unknown>>, columns: { value?: string; numerator?: string; denominator?: string }): ExactDecimal | undefined {
  if (metric.ratio) {
    const numerator = sumDecimals(rows.map((row) => decimalOf(row[columns.numerator!])).filter((value): value is ExactDecimal => Boolean(value)));
    const denominator = sumDecimals(rows.map((row) => decimalOf(row[columns.denominator!])).filter((value): value is ExactDecimal => Boolean(value)));
    const ratio = divideDecimal(numerator, denominator, 12);
    return ratio === undefined ? undefined : parseExactDecimal(ratio);
  }
  const values = rows.map((row) => decimalOf(row[columns.value!])).filter((value): value is ExactDecimal => Boolean(value));
  if (metric.additivity === 'non_additive') return values.length === 1 ? values[0] : undefined;
  return sumDecimals(values);
}

/**
 * The exclusive day after the last day the metric has data, from a monthly
 * series and then the days of its last month. When the days cannot be read,
 * the last month with data is treated as incomplete (`approximate`): a partial
 * month compared with a full one looks like a drop.
 */
export async function observeFreshness(run: InvestigationRun, plan: InvestigationFramePlan): Promise<{ observedThrough?: string; approximate?: boolean; queryIds: string[] }> {
  const core: InvestigationFrameCore = { metric: plan.metric, timeRef: plan.timeRef, grain: plan.grain, baseFilters: plan.baseFilters };
  const vocabulary = run.runtime.vocabulary();
  const allowAiSql = plan.lane === 'ai';
  // The question's filters, said in the readings an AI-written statement is drafted from (B34).
  const where = whereWords(filtersInWords(plan.baseFilters, vocabulary));
  const queryIds: string[] = [];
  const daysWithData = (rows: { columns: string[]; rows: Array<Record<string, unknown>>; columnsMeta?: ResultColumnMeta[] }): string[] => {
    const picked = resultColumns(rows, core, vocabulary, { time: true });
    if (!picked.ok) return [];
    const days = rows.rows
      .filter((row) => rowHasValue(row, picked.columns))
      .map((row) => bucketDayOf(row[picked.columns.time!]))
      .filter((day): day is string => Boolean(day));
    return [...new Set(days)].sort();
  };
  const lastDay = (rows: Parameters<typeof daysWithData>[0]): string | undefined => {
    const days = daysWithData(rows);
    return days[days.length - 1];
  };
  const monthly = await runInvestigationQuery(run, {
    purpose: 'freshness', programId: 'freshness', allowAiSql, label: `${plan.metric.label} by month, to find where the data ends`,
    intent: investigationIntent(core, { reading: `${plan.metric.label}${where} by month over all periods.`, timeGrain: 'month', groupBy: [timeBucket(core, 'month')], shape: 'trend' }),
  });
  if (monthly.status === 'answered' || monthly.status === 'no_rows' || monthly.status === 'unanswered') queryIds.push(monthly.id);
  if (monthly.status !== 'answered') return { queryIds };
  const lastMonth = lastDay(monthly.rows);
  if (!lastMonth) return { queryIds };
  const monthStart = parseDay(lastMonth)!;
  const monthEnd = formatDay(addMonths(monthStart, 1));
  // The days of the last two months with data: a table stamped once a month
  // (every row dated on the 1st) shows only first days, and its last month is
  // complete, not one day old.
  const spanStart = formatDay(addMonths(monthStart, -1));
  const daily = await runInvestigationQuery(run, {
    purpose: 'freshness', programId: 'freshness', allowAiSql, label: `${plan.metric.label} by day in the last two months with data`,
    intent: investigationIntent(core, { reading: `${plan.metric.label}${where} by day from ${spanStart} to ${monthEnd}.`, window: { start: spanStart, end: monthEnd }, timeGrain: 'day', groupBy: [timeBucket(core, 'day')], shape: 'trend' }),
  });
  if (daily.status === 'answered' || daily.status === 'no_rows' || daily.status === 'unanswered') queryIds.push(daily.id);
  const days = daily.status === 'answered' ? daysWithData(daily.rows) : [];
  if (days.length > 0 && days.every((day) => day.endsWith('-01'))) return { observedThrough: monthEnd, queryIds };
  const last = days[days.length - 1];
  return last ? { observedThrough: formatDay(addDays(parseDay(last)!, 1)), queryIds } : { observedThrough: lastMonth, approximate: true, queryIds };
}

/** The latest season (or year) the metric has data for, from one query grouped by that field. */
export async function observeLatestPeriodValue(run: InvestigationRun, plan: InvestigationFramePlan): Promise<{ observedValue?: number; queryIds: string[] }> {
  const axis = plan.periodAxis!;
  const core = { metric: plan.metric, timeRef: plan.timeRef, grain: plan.grain, baseFilters: plan.baseFilters, periodAxis: axis };
  const result = await runInvestigationQuery(run, {
    purpose: 'freshness', programId: 'freshness', allowAiSql: plan.lane === 'ai', label: `${plan.metric.label} by ${axis.name}, to find the latest ${axis.name}`,
    intent: periodValueIntent(core, { reading: `${plan.metric.label} by ${axis.name}.`, grouped: true, shape: 'grouped' }),
  });
  const queryIds = result.status === 'stopped' ? [] : [result.id];
  if (result.status !== 'answered') return { queryIds };
  const picked = resultColumns(result.rows, core, run.runtime.vocabulary(), { dimensionRef: axis.ref });
  if (!picked.ok) return { queryIds };
  const values = result.rows.rows
    .filter((row) => rowHasValue(row, picked.columns))
    .map((row) => yearOfPeriodValue(row[picked.columns.dimension!]))
    .filter((value): value is number => value !== undefined);
  return values.length ? { observedValue: Math.max(...values), queryIds } : { queryIds };
}

export interface HeadlineFigures {
  current?: ExactDecimal;
  prior?: ExactDecimal;
  yearAgo?: ExactDecimal;
  yearAgoPrior?: ExactDecimal;
  valueMeta?: ResultColumnMeta;
  queryIds: string[];
  aiSql: boolean;
  /** Neither period has any row. */
  noData: boolean;
  /** Why the headline could not be measured, in the pipeline's words. */
  failure?: string;
  /** The run was stopped before every period was measured. */
  stopped?: boolean;
  /**
   * The year-earlier period holds no rows, so there is no year-earlier figure. The answer says so in one sentence
   * instead of leaving the comparison out silently (Snowflake test 1, B17).
   */
  yearAgoNoRows?: boolean;
  series?: { columns: string[]; rows: Array<Record<string, unknown>>; columnsMeta?: ResultColumnMeta[] };
}

type WindowKey = 'current' | 'prior' | 'yearAgo' | 'yearAgoPrior';
const WINDOW_KEYS: WindowKey[] = ['current', 'prior', 'yearAgo', 'yearAgoPrior'];

/** The metric in the current period, the one before, and the same two a year earlier. */
export async function measureHeadline(run: InvestigationRun, frame: InvestigationFrameV1): Promise<HeadlineFigures> {
  if (frame.periodAxis) return measureHeadlineBySeason(run, frame, frame.periodAxis);
  const vocabulary = run.runtime.vocabulary();
  const { windows, grain, metric } = frame;
  const figures: HeadlineFigures = { queryIds: [], aiSql: false, noData: false };
  const seen = new Set<WindowKey>();
  /** Periods that start before the first bucket with data: their figures are unknown. */
  const unknown = new Set<WindowKey>();
  /** Periods with no rows: none in the series, all of it before the data starts, or none from their own query. */
  const noRows = new Set<WindowKey>();

  const bucketed = WINDOW_KEYS.every((key) => bucketsIn(windows[key], grain));
  if (bucketed) {
    const span = { start: windows.yearAgoPrior.start, end: windows.current.end };
    const result = await runInvestigationQuery(run, {
      purpose: 'headline', programId: 'headline', allowAiSql: true,
      // A month with no rows is not a month of 0: the trend lists the months that hold data.
      fillGaps: false,
      label: `${metric.label} by ${grain} from ${windows.yearAgoPrior.label} to ${windows.current.label}`,
      intent: investigationIntent(frame, { reading: `${metric.label} by ${grain} from ${windows.yearAgoPrior.label} to ${windows.current.label}.`, window: span, groupBy: [timeBucket(frame)], shape: 'trend' }),
    });
    if (result.status !== 'stopped') figures.queryIds.push(result.id);
    if (result.status === 'answered') {
      figures.aiSql ||= result.aiSql;
      const picked = resultColumns(result.rows, frame, vocabulary, { time: true });
      if (picked.ok) {
        figures.valueMeta = picked.columns.valueMeta;
        figures.series = { columns: result.rows.columns, rows: result.rows.rows, ...(result.rows.columnsMeta ? { columnsMeta: result.rows.columnsMeta } : {}) };
        const inWindow = (window: InvestigationWindow) => result.rows.rows.filter((row) => {
          const day = bucketDayOf(row[picked.columns.time!]);
          return day !== undefined && day >= window.start && day < window.end;
        });
        // A warehouse or engine can still return buckets that read 0 before
        // the data starts: the data starts at the first bucket that holds a value.
        const firstBucket = result.rows.rows
          .filter((row) => rowHasValue(row, picked.columns))
          .map((row) => bucketDayOf(row[picked.columns.time!]))
          .filter((day): day is string => Boolean(day))
          .sort()[0];
        for (const key of WINDOW_KEYS) {
          const window = windows[key];
          const rows = inWindow(window);
          if (rows.length === 0 || (firstBucket !== undefined && window.end <= firstBucket)) noRows.add(key);
          // A period that starts before the first bucket with data is covered
          // in part or not at all: its figure is unknown, never the sum of the
          // part the data happens to hold.
          if (firstBucket && window.start < firstBucket) {
            unknown.add(key);
            if (key === 'current' || key === 'prior') {
              const first = windowLabel({ start: firstBucket, end: formatDay(addGrains(parseDay(firstBucket)!, grain, 1)) }, grain);
              figures.failure ??= `${window.label} starts before the data does (the first ${grain} with data is ${first})`;
            }
            continue;
          }
          // The two compared periods are zero when the series has data but
          // not there; a year earlier with no rows is unknown.
          if (rows.length === 0 && (key === 'yearAgo' || key === 'yearAgoPrior' || metric.additivity !== 'additive')) continue;
          const value = figureOf(metric, rows, picked.columns);
          if (value !== undefined) { figures[key] = value; seen.add(key); }
        }
        if (inWindow(windows.current).length === 0 && inWindow(windows.prior).length === 0 && !unknown.has('current') && !unknown.has('prior')) figures.noData = true;
      } else {
        figures.failure = picked.reason;
      }
    } else if (result.status === 'no_rows') {
      figures.noData = true;
      return figures;
    } else if (result.status === 'unanswered') {
      figures.failure = result.message;
    } else {
      figures.stopped = true;
      return figures;
    }
  }

  // One period at a time, for windows the series could not settle.
  for (const key of WINDOW_KEYS) {
    if (seen.has(key) || unknown.has(key) || figures.noData) continue;
    if ((key === 'yearAgo' || key === 'yearAgoPrior') && (!seen.has('current') || !seen.has('prior'))) continue;
    const window = windows[key];
    const result = await runInvestigationQuery(run, {
      purpose: 'headline', programId: 'headline', allowAiSql: true, label: `${metric.label} in ${window.label}`,
      intent: investigationIntent(frame, { reading: `${metric.label} in ${window.label}.`, window, shape: 'scalar' }),
    });
    if (result.status === 'stopped') { figures.stopped = true; break; }
    figures.queryIds.push(result.id);
    if (result.status === 'answered') {
      figures.aiSql ||= result.aiSql;
      const picked = resultColumns(result.rows, frame, vocabulary);
      if (!picked.ok) { figures.failure ??= picked.reason; continue; }
      figures.valueMeta ??= picked.columns.valueMeta;
      const value = figureOf(metric, result.rows.rows, picked.columns);
      if (value !== undefined) { figures[key] = value; seen.add(key); }
    } else if (result.status === 'no_rows') {
      noRows.add(key);
      if ((key === 'current' || key === 'prior') && metric.additivity === 'additive') { figures[key] = { coefficient: 0n, scale: 0 }; seen.add(key); }
    } else if (key === 'current' || key === 'prior') {
      figures.failure ??= result.message;
    }
  }
  if (figures.current === undefined && figures.prior === undefined && !figures.failure && !figures.stopped) figures.noData = true;
  if (figures.current !== undefined && figures.prior !== undefined && isZero(figures.current) && isZero(figures.prior) && metric.additivity === 'additive') figures.noData = true;
  if (figures.yearAgo === undefined && noRows.has('yearAgo')) figures.yearAgoNoRows = true;
  return figures;
}

/**
 * The metric by season (or year), one query over the seasons compared. A
 * season the data does not hold is unknown, never zero: a season that has not
 * happened yet is not a season with no points.
 */
async function measureHeadlineBySeason(run: InvestigationRun, frame: InvestigationFrameV1, axis: { ref: string; name: string }): Promise<HeadlineFigures> {
  const { windows, metric } = frame;
  const figures: HeadlineFigures = { queryIds: [], aiSql: false, noData: false };
  const from = Number(windows.yearAgoPrior.start);
  const to = Number(windows.current.end);
  const result = await runInvestigationQuery(run, {
    purpose: 'headline', programId: 'headline', allowAiSql: true,
    label: `${metric.label} by ${axis.name} from ${windows.yearAgoPrior.label} to ${windows.current.label}`,
    intent: periodValueIntent({ ...frame, periodAxis: axis }, { reading: `${metric.label} by ${axis.name} from ${from} to ${to - 1}.`, from, to, grouped: true, shape: 'grouped' }),
  });
  if (result.status === 'stopped') { figures.stopped = true; return figures; }
  figures.queryIds.push(result.id);
  if (result.status === 'no_rows') { figures.noData = true; return figures; }
  if (result.status === 'unanswered') { figures.failure = result.message; return figures; }
  figures.aiSql = result.aiSql;
  const picked = resultColumns(result.rows, frame, run.runtime.vocabulary(), { dimensionRef: axis.ref });
  if (!picked.ok) { figures.failure = picked.reason; return figures; }
  figures.valueMeta = picked.columns.valueMeta;
  const seasonOf = (row: Record<string, unknown>) => yearOfPeriodValue(row[picked.columns.dimension!]);
  const ordered = [...result.rows.rows].sort((left, right) => (seasonOf(left) ?? 0) - (seasonOf(right) ?? 0));
  figures.series = { columns: result.rows.columns, rows: ordered, ...(result.rows.columnsMeta ? { columnsMeta: result.rows.columnsMeta } : {}) };
  for (const key of WINDOW_KEYS) {
    const rows = result.rows.rows.filter((row) => seasonOf(row) === Number(windows[key].start));
    if (rows.length === 0) {
      if (key === 'yearAgo') figures.yearAgoNoRows = true;
      continue;
    }
    const value = figureOf(metric, rows, picked.columns);
    if (value !== undefined) figures[key] = value;
  }
  if (figures.current === undefined && figures.prior === undefined) figures.noData = true;
  else if (figures.current === undefined || figures.prior === undefined) {
    figures.failure = `the data holds no ${metric.label} for ${(figures.current === undefined ? windows.current : windows.prior).label}`;
  }
  return figures;
}

export interface CoverageFigures { current?: number; prior?: number; queryIds: string[] }

/**
 * The share of each period's days that have data. The check may draft SQL
 * whenever the headline had to: a coverage figure from the same lane as the
 * headline is the one that tells whether that headline is complete.
 */
export async function checkCoverage(run: InvestigationRun, frame: InvestigationFrameV1, options: { allowAiSql: boolean }): Promise<CoverageFigures> {
  const coverage: CoverageFigures = { queryIds: [] };
  // A season has no days to count.
  if (frame.grain === 'day' || frame.periodAxis) return coverage;
  const { current, prior } = frame.windows;
  const result = await runInvestigationQuery(run, {
    purpose: 'coverage', programId: 'coverage', allowAiSql: options.allowAiSql, label: `${frame.metric.label} by day across both periods`,
    intent: investigationIntent(frame, { reading: `${frame.metric.label} by day from ${prior.label} to ${current.label}.`, window: { start: prior.start, end: current.end }, timeGrain: 'day', groupBy: [timeBucket(frame, 'day')], shape: 'trend' }),
  });
  if (result.status === 'stopped') return coverage;
  coverage.queryIds.push(result.id);
  if (result.status === 'no_rows') return { ...coverage, current: 0, prior: 0 };
  if (result.status !== 'answered' || result.rows.truncated) return coverage;
  const picked = resultColumns(result.rows, frame, run.runtime.vocabulary(), { time: true });
  if (!picked.ok) return coverage;
  const days = (window: InvestigationWindow) => new Set(result.rows.rows
    .filter((row) => rowHasValue(row, picked.columns))
    .map((row) => bucketDayOf(row[picked.columns.time!]))
    .filter((day): day is string => day !== undefined && day >= window.start && day < window.end)).size;
  return { ...coverage, current: days(current) / Math.max(1, daysIn(current)), prior: days(prior) / Math.max(1, daysIn(prior)) };
}
