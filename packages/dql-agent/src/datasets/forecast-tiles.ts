/**
 * FORECAST TILES AND THE "UNUSUAL" MARKER FOR DATASET TILES (advanced
 * analytics in Apps; ZLens for Snowflake only).
 *
 * A forecast tile reads one governed Dataset query, the measure by its time
 * field at one grain, and runs the forecast engine over that series. A line
 * tile's "unusual" marker runs the "is this unusual" engine over the rows the
 * tile already returned. No AI takes part: every figure is a governed query
 * result or the engine's arithmetic on one, the engine's checks choose the
 * second label line, and a refusal is Not in this data with the engine's own
 * reason.
 *
 * Nothing here runs unless the server's `advancedAnalytics` switch is on; the
 * runtime decides that before it calls this module.
 */
import type {
  DashboardForecastDefinition, DatasetDescriptor, ForecastTileAnswered, ForecastTileRefused, ForecastTileV1, SeriesTileCheck,
  SeriesTileGrain, SeriesTilePoint, SeriesTileUnit, TileQuery, UnusualTileCheckV1,
} from '@zlens/core';
import {
  datasetMeasureField, datasetPhysicalField, resolveAnalysisLine, tileQueryOutputAliases, unusualCheckLine,
  FORECAST_TILE_DEFAULT_LEVEL, UNUSUAL_MARKER_DEFAULT_LEVEL,
} from '@zlens/core';
import { checkUnusual, forecastSeries, prepareSeries } from '../research/investigation/series/index.js';
import { numericValue } from '../research/investigation/series/prepare.js';
import { formatDay, parseDay, startOfGrain } from '../research/investigation/windows.js';

export const FORECAST_PERIOD_ALIAS = 'period';
export const FORECAST_VALUE_ALIAS = 'value';

const GRAINS = new Set<SeriesTileGrain>(['day', 'week', 'month', 'quarter', 'year']);

export interface ForecastTilePlan {
  /** One governed Dataset query: the measure by the time field at the grain, oldest first. */
  query: TileQuery;
  measure: { field: string; label: string };
  grain: SeriesTileGrain;
  horizon: number;
  level: number;
  /** A period with no rows is zero for an additive measure, and unknown (refused) otherwise. */
  gaps: 'zero' | 'refuse';
}

export type ForecastTilePlanResult = { status: 'ready'; plan: ForecastTilePlan } | { status: 'blocked'; reason: string };

const humanLabel = (field: string) => field.replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^./, (first) => first.toUpperCase());

/** Plan the governed query behind a forecast tile, checked against the Dataset contract. */
export function planForecastTile(definition: DashboardForecastDefinition, descriptor: DatasetDescriptor): ForecastTilePlanResult {
  const measure = datasetMeasureField(descriptor, definition.measure);
  if (!measure || measure.status !== 'approved') return { status: 'blocked', reason: `${definition.measure} is not an approved measure of ${descriptor.label}.` };
  const time = datasetPhysicalField(descriptor, definition.timeField);
  if (!time || time.role !== 'time' || time.status !== 'approved') return { status: 'blocked', reason: `${definition.timeField} is not an approved time field of ${descriptor.label}.` };
  if (time.time?.grains?.length && !time.time.grains.some((grain) => grain.toLowerCase() === definition.grain)) {
    return { status: 'blocked', reason: `${time.name} does not support ${definition.grain} periods.` };
  }
  const additive = measure.aggregation !== 'ratio' && !(measure.numerator && measure.denominator) && measure.additivity.entities === 'additive';
  return {
    status: 'ready',
    plan: {
      query: {
        dimensions: [{ field: time.name, timeGrain: definition.grain, alias: FORECAST_PERIOD_ALIAS }],
        measures: [{ measure: measure.name, alias: FORECAST_VALUE_ALIAS }],
        ...(definition.filters?.length ? { filters: definition.filters.map((filter) => ({ field: filter.field, op: filter.op, values: [...filter.values] })) } : {}),
        // Newest first: a result cut at the screen's row cap keeps the latest
        // periods, which is all a forecast reads.
        orderBy: [{ alias: FORECAST_PERIOD_ALIAS, direction: 'desc' }],
      },
      measure: { field: measure.name, label: humanLabel(measure.name) },
      grain: definition.grain,
      horizon: definition.horizon ?? 1,
      level: definition.level ?? FORECAST_TILE_DEFAULT_LEVEL,
      gaps: additive ? 'zero' : 'refuse',
    },
  };
}

type Rows = Array<Record<string, unknown>>;

/** The measure's display unit from the governed result's column metadata. */
export function seriesUnitFromColumnsMeta(columnsMeta: unknown, column: string): SeriesTileUnit | undefined {
  if (!Array.isArray(columnsMeta)) return undefined;
  const entry = columnsMeta.find((meta) => meta && typeof meta === 'object' && (meta as { name?: unknown }).name === column) as { kind?: string; unit?: string } | undefined;
  if (entry?.kind === 'currency') return { kind: 'currency', ...(entry.unit ? { currency: entry.unit } : {}) };
  if (entry?.kind === 'percent') return { kind: 'percent' };
  return undefined;
}

/**
 * One value per period from result rows, oldest first. The period still
 * running today (or a later one) is left out: a half-finished period read
 * against whole ones looks like a fall.
 */
export function completeSeriesPoints(rows: Rows, periodColumn: string, valueColumn: string, grain: SeriesTileGrain, today: Date): {
  points: Array<{ period: string; value: number | null }>;
  droppedPartial?: string;
} {
  const byPeriod = new Map<string, number | null>();
  for (const row of rows) {
    const day = parseDay(row[periodColumn]);
    if (!day) continue;
    const period = formatDay(startOfGrain(day, grain));
    const value = numericValue(row[valueColumn]);
    // A grouped query returns one row per period; a repeat adds up, and a
    // period with no value stays empty for the engine to judge.
    if (value === undefined) {
      if (!byPeriod.has(period)) byPeriod.set(period, null);
      continue;
    }
    byPeriod.set(period, (byPeriod.get(period) ?? 0) + value);
  }
  const current = formatDay(startOfGrain({ year: today.getUTCFullYear(), month: today.getUTCMonth() + 1, day: today.getUTCDate() }, grain));
  const periods = [...byPeriod.keys()].sort();
  const kept = periods.filter((period) => period < current);
  const dropped = periods.filter((period) => period >= current);
  return {
    points: kept.map((period) => ({ period, value: byPeriod.get(period) ?? null })),
    ...(dropped.length ? { droppedPartial: dropped[0]! } : {}),
  };
}

const checksOf = (checks: ReadonlyArray<{ id: string; status: 'passed' | 'failed' | 'not_run'; reason: string }>): SeriesTileCheck[] =>
  checks.map((check) => ({ id: check.id, status: check.status, reason: check.reason }));

/** The labelled history a reader sees, as the engines label periods. */
function labelledHistory(points: Array<{ period: string; value: number | null }>, grain: SeriesTileGrain, gaps: 'zero' | 'refuse'): SeriesTilePoint[] {
  const prepared = prepareSeries({ points, grain, gaps });
  if (prepared.ok) return prepared.series.points.map((point) => ({ period: point.period, label: point.label, value: point.value }));
  return points.filter((point): point is { period: string; value: number } => point.value !== null)
    .map((point) => ({ period: point.period, label: point.period, value: point.value }));
}

/** Where the history read starts after a long gap, as a tile carries it. */
const tileStart = (start: { period: string; label: string; sentence: string }) => ({ period: start.period, label: start.label, sentence: start.sentence });

const partialLabel = (period: string | undefined, grain: SeriesTileGrain) => {
  if (!period) return undefined;
  const prepared = prepareSeries({ points: [{ period, value: 0 }], grain });
  return { period, label: prepared.ok ? prepared.series.points[0]!.label : period };
};

/** Run the forecast engine over the governed series and shape what the tile shows. */
export function foldForecastTile(input: {
  plan: ForecastTilePlan;
  rows: Rows;
  unit?: SeriesTileUnit;
  today?: Date;
  /** The query counted more rows than the result kept (the screen cap). */
  totalRows?: number;
}): ForecastTileAnswered | ForecastTileRefused {
  const { plan } = input;
  const today = input.today ?? new Date();
  const series = completeSeriesPoints(input.rows, FORECAST_PERIOD_ALIAS, FORECAST_VALUE_ALIAS, plan.grain, today);
  const history = labelledHistory(series.points, plan.grain, plan.gaps);
  const droppedPartial = partialLabel(series.droppedPartial, plan.grain);
  const base = {
    version: 1 as const,
    measure: plan.measure,
    grain: plan.grain,
    ...(input.unit ? { unit: input.unit } : {}),
    history,
    ...(droppedPartial ? { droppedPartial } : {}),
    ...(input.totalRows !== undefined && input.totalRows > input.rows.length ? { historyCut: { read: input.rows.length, total: input.totalRows } } : {}),
  };
  const result = forecastSeries({
    points: series.points,
    grain: plan.grain,
    horizon: plan.horizon,
    level: plan.level,
    gaps: plan.gaps,
    label: plan.measure.label,
  });
  if (result.status === 'refused') {
    return { ...base, status: 'refused', reason: result.reason, message: result.message, checks: checksOf(result.checks) };
  }
  // The engine's checks chose the line and its sentence; a line the shared
  // vocabulary cannot resolve is not shown as anything else.
  const line = resolveAnalysisLine(result.labelLine, result.lineSentence);
  if (!line) {
    return { ...base, status: 'refused', reason: 'no_line', message: 'The forecast could not say what its test proves, so it is not shown.', checks: checksOf(result.checks) };
  }
  return {
    ...base,
    status: 'answered',
    line,
    level: result.level,
    horizon: result.horizon,
    points: result.points.map((point) => ({
      period: point.period, label: point.label, step: point.step, value: point.value, low: point.low, high: point.high, rounded: { ...point.rounded },
    })),
    method: { id: result.method.id, label: result.method.label },
    baseline: { id: result.baseline.id, label: result.baseline.label },
    backtest: {
      origins: result.backtest.origins,
      tested: result.backtest.tested,
      held: result.backtest.held,
      ...(result.backtest.methodScore.errorPct !== undefined ? { methodErrorPct: result.backtest.methodScore.errorPct } : {}),
      ...(result.backtest.baselineScore.errorPct !== undefined ? { baselineErrorPct: result.backtest.baselineScore.errorPct } : {}),
    },
    ...(result.history.startsAfterShift ? { startsAfterShift: result.history.startsAfterShift } : {}),
    ...(result.history.startsAfterGap ? { startsAfterGap: tileStart(result.history.startsAfterGap) } : {}),
    checks: checksOf(result.checks),
  };
}

/** A forecast tile on an install where advanced analytics is off. */
export function unavailableForecastTile(message: string): ForecastTileV1 {
  return { version: 1, status: 'unavailable', message };
}

const notChecked = (reason: string, message: string, level: number, column?: string): UnusualTileCheckV1 => ({
  version: 1, status: 'not_checked', reason, message, level, ...(column ? { column } : {}),
});

/**
 * "Is the latest point unusual?" for one Dataset line tile, from the rows it
 * returned. The tile must be one series: one date at a grain and a measure,
 * nothing else splitting the line. The check reads the tile's first measure.
 */
export function checkTileUnusual(input: {
  query: TileQuery;
  rows: Rows;
  columnsMeta?: unknown;
  level?: number;
  /** The measure adds up, so a period with no rows is zero. */
  additive?: boolean;
  measureLabel?: string;
  today?: Date;
  /** The query counted more rows than the result kept (the screen cap). */
  totalRows?: number;
}): UnusualTileCheckV1 {
  const level = input.level ?? UNUSUAL_MARKER_DEFAULT_LEVEL;
  const { query } = input;
  if (query.detail || query.comparison) return notChecked('not_a_series', 'This tile is not a series over time, so there is nothing to check.', level);
  const aliases = tileQueryOutputAliases(query);
  const timeIndex = query.dimensions.findIndex((dimension) => dimension.timeGrain && GRAINS.has(dimension.timeGrain.toLowerCase() as SeriesTileGrain));
  if (timeIndex < 0) return notChecked('not_a_series', 'This tile has no date grouped by day, week, month, quarter or year, so it has no history to check.', level);
  const others = query.dimensions.filter((_, index) => index !== timeIndex);
  if (others.length) {
    return notChecked('split_series', `This tile splits the line by ${others.map((dimension) => humanLabel(dimension.field)).join(' and ')}, so there is no single series to check.`, level);
  }
  const measure = query.measures[0];
  const valueColumn = aliases.find((alias) => alias.kind === 'measure')?.alias;
  const periodColumn = aliases[timeIndex]?.alias;
  if (!measure || !valueColumn || !periodColumn) return notChecked('not_a_series', 'This tile has no measure to check.', level);
  const grain = query.dimensions[timeIndex]!.timeGrain!.toLowerCase() as SeriesTileGrain;
  // A cut result keeps its first rows: only newest-first does it still hold the latest period.
  const newestFirst = query.orderBy?.[0]?.alias === periodColumn && query.orderBy[0].direction === 'desc';
  if (input.totalRows !== undefined && input.totalRows > input.rows.length && !newestFirst) {
    return notChecked('history_cut', `This chart has ${input.totalRows} rows, more than one tile reads (${input.rows.length}), so its latest period may not be among them. Sort it newest first or use a coarser grain.`, level, valueColumn);
  }
  const label = input.measureLabel ?? humanLabel(measure.measure);
  const series = completeSeriesPoints(input.rows, periodColumn, valueColumn, grain, input.today ?? new Date());
  const result = checkUnusual({ points: series.points, grain, level, gaps: input.additive ? 'zero' : 'refuse', label });
  if (result.status === 'refused') return notChecked(result.reason, result.message, level, valueColumn);
  const unit = seriesUnitFromColumnsMeta(input.columnsMeta, valueColumn);
  const droppedPartial = partialLabel(series.droppedPartial, grain);
  const check = {
    version: 1 as const,
    status: 'checked' as const,
    measure: { field: measure.measure, label },
    column: valueColumn,
    grain,
    ...(unit ? { unit } : {}),
    level: result.range.level,
    target: { period: result.target.period, label: result.target.label, value: result.target.value },
    expected: result.expected,
    low: result.range.low,
    high: result.range.high,
    rounded: { ...result.rounded },
    unusual: result.unusual,
    direction: result.direction,
    historyPoints: result.history.points,
    tested: result.history.tested,
    held: result.history.held,
    ...(droppedPartial ? { droppedPartial } : {}),
    ...(result.history.startsAfterGap ? { startsAfterGap: tileStart(result.history.startsAfterGap) } : {}),
  };
  return { ...check, line: unusualCheckLine(check) };
}
