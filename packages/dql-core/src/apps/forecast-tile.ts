/**
 * FORECAST TILES, THE "UNUSUAL" MARKER AND THEIR WORDS (advanced analytics in
 * Apps, proposal section 3.4).
 *
 * - A forecast tile shows a governed Dataset measure's history and what comes
 *   next, with a range. The numbers come from a fixed program over the
 *   measure's series (no AI): the forecast engine picks the second label line
 *   from its backtest, and refuses (Not in this data) when the history cannot
 *   support a forecast.
 * - The "unusual" marker on a line tile checks the latest complete period
 *   against the range the history before it expects.
 *
 * Both are switched on only where the server's `advancedAnalytics` switch is
 * on (ZLens for Snowflake). Every other install still reads a page that holds
 * them, so the page opens as before: the forecast tile shows a plain "not
 * available here" state and a line tile draws no marker.
 *
 * This file holds the stored shapes, their readers, the shapes the server
 * returns, and the sentences built from them. Pure: no I/O.
 */
import { resolveAnalysisLine, type AnalysisLineId } from '../trust/analysis-lines.js';
import { formatNumber, type NumberFormatSpec } from './value-format.js';

export type SeriesTileGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';
export const SERIES_TILE_GRAINS: readonly SeriesTileGrain[] = ['day', 'week', 'month', 'quarter', 'year'];

/** Periods a forecast tile may look ahead. The engine still refuses more than a third of the history. */
export const FORECAST_TILE_MAX_HORIZON = 12;
/** Range levels a forecast tile offers; 80% unless set (contract, section 2). */
export const FORECAST_TILE_LEVELS: readonly number[] = [0.8, 0.9, 0.95];
export const FORECAST_TILE_DEFAULT_LEVEL = 0.8;
/** Range levels the "unusual" marker and the monitor condition offer; 99% unless set (contract, section 3). */
export const UNUSUAL_MARKER_LEVELS: readonly number[] = [0.9, 0.95, 0.99];
export const UNUSUAL_MARKER_DEFAULT_LEVEL = 0.99;
export const MAX_FORECAST_TILE_FILTERS = 12;

/**
 * A forecast tile over its item's Dataset (`sourceId`): one approved measure
 * by one approved time field at one grain.
 */
export interface DashboardForecastDefinition {
  version: 1;
  /** Approved Dataset measure field. */
  measure: string;
  /** Approved Dataset time field. */
  timeField: string;
  /** Periods are calendar buckets in UTC, as Research reads them. */
  grain: SeriesTileGrain;
  /** Periods ahead: 1 unless set, at most `FORECAST_TILE_MAX_HORIZON`. */
  horizon?: number;
  /** The range's level, one of `FORECAST_TILE_LEVELS`; 0.8 unless set. */
  level?: number;
  /** Narrow the series, like a driver tile's filters. */
  filters?: Array<{ field: string; op: 'eq' | 'neq' | 'in' | 'not_in'; values: Array<string | number | boolean> }>;
}

/** The "unusual" marker on a line tile: check its latest complete period. */
export interface DashboardUnusualMarker {
  version: 1;
  /** One of `UNUSUAL_MARKER_LEVELS`; 0.99 unless set. */
  level?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Validate a forecast definition; the runtime checks its fields against the Dataset. */
export function readForecastDefinition(value: unknown, path: string, err: (message: string) => void): DashboardForecastDefinition | undefined {
  if (!isRecord(value)) {
    err(`${path} must be an object.`);
    return undefined;
  }
  let failed = 0;
  const fail = (message: string) => { failed += 1; err(`${path}.${message}`); };
  const text = (key: string) => (typeof value[key] === 'string' && (value[key] as string).trim() ? (value[key] as string).trim() : undefined);
  const measure = text('measure');
  const timeField = text('timeField');
  const grain = text('grain') as SeriesTileGrain | undefined;
  if (value.version !== 1) fail('version must be 1');
  if (!measure) fail('measure must name a Dataset measure');
  if (!timeField) fail('timeField must name a Dataset time field');
  if (!grain || !SERIES_TILE_GRAINS.includes(grain)) fail(`grain must be one of ${SERIES_TILE_GRAINS.join('|')}`);
  if (value.horizon !== undefined && !(Number.isInteger(value.horizon) && (value.horizon as number) >= 1 && (value.horizon as number) <= FORECAST_TILE_MAX_HORIZON)) {
    fail(`horizon must be a whole number from 1 to ${FORECAST_TILE_MAX_HORIZON}`);
  }
  if (value.level !== undefined && !FORECAST_TILE_LEVELS.includes(value.level as number)) fail(`level must be one of ${FORECAST_TILE_LEVELS.join('|')}`);
  const filters: NonNullable<DashboardForecastDefinition['filters']> = [];
  if (value.filters !== undefined) {
    if (!Array.isArray(value.filters) || value.filters.length > MAX_FORECAST_TILE_FILTERS) fail(`filters must list at most ${MAX_FORECAST_TILE_FILTERS} filters`);
    else value.filters.forEach((entry, index) => {
      const filter = isRecord(entry) ? entry : {};
      const field = typeof filter.field === 'string' ? filter.field.trim() : '';
      const op = filter.op;
      const values = Array.isArray(filter.values) ? filter.values.filter((item): item is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof item)) : [];
      if (!field || (op !== 'eq' && op !== 'neq' && op !== 'in' && op !== 'not_in') || values.length === 0 || values.length > 200) {
        fail(`filters[${index}] must name a field, an operator (eq|neq|in|not_in) and 1 to 200 values`);
        return;
      }
      filters.push({ field, op, values });
    });
  }
  if (failed > 0) return undefined;
  return {
    version: 1,
    measure: measure!,
    timeField: timeField!,
    grain: grain!,
    ...(value.horizon !== undefined ? { horizon: value.horizon as number } : {}),
    ...(value.level !== undefined ? { level: value.level as number } : {}),
    ...(filters.length ? { filters } : {}),
  };
}

/** Validate the "unusual" marker on a line tile. */
export function readUnusualMarker(value: unknown, path: string, err: (message: string) => void): DashboardUnusualMarker | undefined {
  if (!isRecord(value)) {
    err(`${path} must be an object.`);
    return undefined;
  }
  if (value.version !== 1) {
    err(`${path}.version must be 1`);
    return undefined;
  }
  if (value.level !== undefined && !UNUSUAL_MARKER_LEVELS.includes(value.level as number)) {
    err(`${path}.level must be one of ${UNUSUAL_MARKER_LEVELS.join('|')}`);
    return undefined;
  }
  return { version: 1, ...(value.level !== undefined ? { level: value.level as number } : {}) };
}

// ─── What the server returns ────────────────────────────────────────────────

/** The measure's display unit, from the governed query's column metadata. */
export interface SeriesTileUnit { kind: 'currency' | 'percent' | 'number'; currency?: string }

/** The second label line, ready to show (`resolveAnalysisLine`). */
export interface SeriesTileLine { id: AnalysisLineId; words: string; sentence: string }

export interface SeriesTilePoint { period: string; label: string; value: number }

export interface SeriesTileCheck { id: string; status: 'passed' | 'failed' | 'not_run'; reason: string }

/** A figure stated to what its range supports: `step` 100 means to the nearest hundred. */
export interface SeriesTileRounded { value: number; low: number; high: number; step: number }

export interface ForecastTilePoint extends SeriesTilePoint {
  step: number;
  low: number;
  high: number;
  rounded: SeriesTileRounded;
}

interface SeriesTileBase {
  version: 1;
  measure: { field: string; label: string };
  grain: SeriesTileGrain;
  unit?: SeriesTileUnit;
  /** The history the program read, oldest first (complete periods only). */
  history: SeriesTilePoint[];
  /** The latest period was still running, so it was left out. */
  droppedPartial?: { period: string; label: string };
  /**
   * The result held more periods than one tile reads (the screen cap), so the
   * program read the latest `read` of `total`.
   */
  historyCut?: { read: number; total: number };
  checks: SeriesTileCheck[];
}

/**
 * Who vouches for the history a forecast read: its first label (contract section 2, settled 3 Dec 2026). The server
 * decides it from the history's own run evidence and where its source came from; the page only shows the words.
 * - `governed`: governed definitions. A semantic model's metric, or a certified saved query or Dataset that ran
 *   within what it certifies. From Metrics.
 * - `ai_generated`: SQL the AI wrote (an Ask answer added to an App, another generated draft) that nobody certified.
 *   AI-generated.
 * - `not_governed`: data a person made that nobody certified yet, or a certified source read beyond what it
 *   certifies. The contract does not decide this case. Until it does, it reads AI-generated, as Ask and the App
 *   panel's "What's next?" read the same data: never higher than the data's own label.
 * Never Certified, and no basis name carries that word either.
 */
export type ForecastTileBasis = 'governed' | 'ai_generated' | 'not_governed';

/** The first label each basis shows. One place to change when the undecided case is decided. */
export const FORECAST_TILE_FIRST_LABELS: Readonly<Record<ForecastTileBasis, string>> = {
  governed: 'From Metrics',
  ai_generated: 'AI-generated',
  not_governed: 'AI-generated',
};

export interface ForecastTileAnswered extends SeriesTileBase {
  status: 'answered';
  /**
   * Who vouches for the history, set by the server's page run. Absent on a forecast made before the server set it:
   * read as `not_governed`, so a stored forecast never shows a label its data did not earn.
   */
  basis?: ForecastTileBasis;
  /** `forecast_backtested` or `baseline_forecast`, chosen by the backtest. Never Certified. */
  line: SeriesTileLine;
  level: number;
  horizon: number;
  points: ForecastTilePoint[];
  method: { id: string; label: string };
  baseline: { id: string; label: string };
  backtest: {
    origins: number;
    /** How often the shown method's range was scored, and held. */
    tested: number;
    held: number;
    /** Average miss as a percent of the actual values (WAPE), when the actuals are not all zero. */
    methodErrorPct?: number;
    baselineErrorPct?: number;
  };
  /** The history starts after a level shift on this period. */
  startsAfterShift?: string;
  /** The history is read from after its last full season or more with no row, and says so (the long-gap rule). */
  startsAfterGap?: SeriesTileStartsAfterGap;
}

/** Where a tile's history is read from when a full season or more with no row came before it, with its sentence. */
export interface SeriesTileStartsAfterGap {
  period: string;
  label: string;
  /** "The history starts on 2022-11-01: the 304 days before it have no rows." */
  sentence: string;
}

/** Not in this data: the engine refused, with its plain reason. No second line. */
export interface ForecastTileRefused extends SeriesTileBase {
  status: 'refused';
  reason: string;
  message: string;
}

/** A standard install reading a page that holds a forecast tile. */
export interface ForecastTileUnavailable {
  version: 1;
  status: 'unavailable';
  message: string;
}

export type ForecastTileV1 = ForecastTileAnswered | ForecastTileRefused | ForecastTileUnavailable;

export const FORECAST_TILE_UNAVAILABLE_TEXT = 'Forecast tiles are not available here, so this tile shows no data. The rest of the page is unchanged.';

/** The "unusual" check of one line tile's latest complete period. */
export interface UnusualTileChecked {
  version: 1;
  status: 'checked';
  measure: { field: string; label: string };
  /** The result column the check read. */
  column: string;
  grain: SeriesTileGrain;
  unit?: SeriesTileUnit;
  level: number;
  target: SeriesTilePoint;
  expected: number;
  low: number;
  high: number;
  rounded: SeriesTileRounded;
  unusual: boolean;
  direction: 'above' | 'below' | 'inside';
  /** History points the range was built from, and how often a range built this way held before. */
  historyPoints: number;
  tested: number;
  held: number;
  /** `unusual_vs_history` with its computed sentence. */
  line: SeriesTileLine;
  droppedPartial?: { period: string; label: string };
  /** The history is read from after its last full season or more with no row; the sentence says so. */
  startsAfterGap?: SeriesTileStartsAfterGap;
}

/** No marker: the tile is not one series, or the history cannot set a range (with the engine's reason). */
export interface UnusualTileNotChecked {
  version: 1;
  status: 'not_checked';
  reason: string;
  message: string;
  level: number;
  column?: string;
}

export type UnusualTileCheckV1 = UnusualTileChecked | UnusualTileNotChecked;

// ─── Words ───────────────────────────────────────────────────────────────────

/** Decimals that show a figure to its rounding step and no further. */
function stepDecimals(step: number | undefined): number {
  if (!step || !Number.isFinite(step) || step >= 1) return 0;
  return Math.min(6, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
}

/**
 * A series figure in the measure's unit, to its rounding step (no false
 * precision): from a million up in short form with the digits the step
 * supports ("$4.92M" for a step of 10,000), otherwise grouped ("1,410").
 * Through the one number formatter.
 */
export function seriesFigureText(value: number, unit?: SeriesTileUnit, step?: number): string {
  if (!Number.isFinite(value)) return '—';
  if (unit?.kind === 'percent') {
    // Ratios are stored 0..1.
    const points = Math.abs(value) <= 1.5 ? value * 100 : value;
    const pointStep = step !== undefined && Math.abs(value) <= 1.5 ? step * 100 : step;
    return `${formatNumber(points, { decimals: stepDecimals(pointStep) })}%`;
  }
  const spec: NumberFormatSpec = unit?.kind === 'currency' ? { style: 'currency', currency: unit.currency || 'USD' } : {};
  if (Math.abs(value) >= 1_000_000) {
    const magnitude = Math.floor(Math.log10(Math.abs(value)));
    const stepMagnitude = step && step > 0 ? Math.floor(Math.log10(step)) : magnitude - 2;
    const significantDigits = Math.min(6, Math.max(2, magnitude - stepMagnitude + 1));
    return formatNumber(value, { ...spec, notation: 'compact', significantDigits });
  }
  const decimals = step === undefined ? (Number.isInteger(value) ? 0 : 2) : stepDecimals(step);
  return formatNumber(value, { ...spec, decimals });
}

/** "months", "a month": a count of periods at a grain. */
export function grainCountWords(grain: SeriesTileGrain, count: number): string {
  return `${count} ${grain}${count === 1 ? '' : 's'}`;
}

const percentLevel = (level: number) => `${formatNumber(level * 100, { maxDecimals: 1 })}%`;
const errorPercent = (value: number) => `${formatNumber(value, { maxDecimals: value >= 10 ? 0 : 1 })}%`;

/** "about $1,410, most likely between $1,340 and $1,470 (an 80% range)": the number and its range in one sentence. */
export function forecastPointSentence(point: ForecastTilePoint, measureLabel: string, level: number, unit?: SeriesTileUnit): string {
  const figure = (value: number) => seriesFigureText(value, unit, point.rounded.step);
  return `${measureLabel} in ${point.label}: about ${figure(point.rounded.value)}, most likely between ${figure(point.rounded.low)} and ${figure(point.rounded.high)} (${/^8/.test(percentLevel(level)) ? 'an' : 'a'} ${percentLevel(level)} range).`;
}

/** How often a range this wide held when the method forecast periods it had not seen. */
export function forecastHeldSentence(view: ForecastTileAnswered): string {
  const { tested, held } = view.backtest;
  return tested > 0
    ? `In ${held} of the last ${tested} forecasts tested, the actual value fell inside a range this wide.`
    : 'There were too few past periods to test how often a range this wide held.';
}

/** The miss against "same period last season", only from computed errors. */
export function forecastErrorSentence(view: ForecastTileAnswered): string | undefined {
  const { methodErrorPct, baselineErrorPct } = view.backtest;
  if (baselineErrorPct === undefined) return undefined;
  if (view.method.id === view.baseline.id || methodErrorPct === undefined) {
    return `Forecasting from ${view.baseline.label} missed by ${errorPercent(baselineErrorPct)} on average in the test.`;
  }
  return `This method missed by ${errorPercent(methodErrorPct)} on average in the test, against ${errorPercent(baselineErrorPct)} for ${view.baseline.label}.`;
}

/** The "unusual" sentence: the value, the expected range and its level, and how often a range built this way held. */
export function unusualCheckSentence(check: Omit<UnusualTileChecked, 'line'>): string {
  const figure = (value: number) => seriesFigureText(value, check.unit, check.rounded.step);
  const where = check.direction === 'inside' ? 'inside' : check.direction;
  const article = /^8/.test(percentLevel(check.level)) ? 'an' : 'a';
  const value = seriesFigureText(check.target.value, check.unit);
  const range = `${figure(check.rounded.low)} to ${figure(check.rounded.high)}, ${article} ${percentLevel(check.level)} range`;
  const held = check.tested > 0
    ? ` A range built this way held for ${check.held} of the ${grainCountWords(check.grain, check.tested)} checked before it.`
    : '';
  const start = check.startsAfterGap ? ` ${check.startsAfterGap.sentence}` : '';
  return `${check.measure.label} in ${check.target.label} was ${value}, ${where} the range expected from the last ${grainCountWords(check.grain, check.historyPoints)} (${range}).${held}${start}`;
}

/** The `unusual_vs_history` line for a check, with its computed sentence. */
export function unusualCheckLine(check: Omit<UnusualTileChecked, 'line'>): SeriesTileLine {
  return resolveAnalysisLine('unusual_vs_history', unusualCheckSentence(check))!;
}

/**
 * The trust label a forecast tile shows first: never Certified (D4). From Metrics only when the server found the
 * history came from governed definitions (`basis`); Not in this data when the engine refused.
 */
export function forecastTileTrustWords(view: ForecastTileV1): string {
  if (view.status === 'answered') return FORECAST_TILE_FIRST_LABELS[view.basis ?? 'not_governed'];
  if (view.status === 'refused') return 'Not in this data';
  return 'Not available here';
}
