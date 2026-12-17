/**
 * An Ask forecast, "since when" or "is this unusual" answer added to an App
 * (advanced analytics; ZLens for Snowflake only).
 *
 * The answer read one governed metric by one date at one grain, with the
 * question's filters. When the App's data has a semantic Dataset with that
 * metric and that date, the tile is a live one on it, the same tile the App
 * editor builds: a forecast tile for a forecast (the series and its range),
 * and a line of the series with the "unusual" marker on for the other two.
 * Anything that does not map exactly (another metric, a date the Dataset does
 * not have, a filter it cannot apply) gives no live tile, and the answer is
 * added as its text, as before. A filter is never dropped to make a tile.
 *
 * Pure: the caller reads the run and the App's data.
 */
import {
  FORECAST_TILE_DEFAULT_LEVEL,
  FORECAST_TILE_LEVELS,
  FORECAST_TILE_MAX_HORIZON,
  UNUSUAL_MARKER_DEFAULT_LEVEL,
  UNUSUAL_MARKER_LEVELS,
  type DashboardForecastDefinition,
  type DashboardUnusualMarker,
  type DatasetDescriptor,
  type TileQuery,
} from '@zlens/core';

/** The parts of an Ask series answer (`SeriesAnswerV1`) a tile is made from. */
export interface AskSeriesAnswer {
  program: string;
  trust?: string;
  refused?: unknown;
  metric: { ref: string; label?: string };
  timeRef?: string;
  grain: string;
  /** Stable JSON of `{ ref, op, values }`. */
  filters?: string;
  forecast?: { level?: number; horizon?: number };
  unusual?: { level?: number };
}

export type AskSeriesTile =
  | { kind: 'forecast'; forecast: DashboardForecastDefinition }
  | { kind: 'line'; query: TileQuery; unusual: DashboardUnusualMarker };

const GRAINS = new Set(['day', 'week', 'month', 'quarter', 'year']);
const PROGRAMS = new Set(['forecast', 'since_when', 'unusual']);
const FILTER_OPS = new Set(['eq', 'neq', 'in', 'not_in']);

const lastSegment = (value: string) => value.toLowerCase().replace(/^[a-z_]+:/, '').split(/[.:/]/).filter(Boolean).pop() ?? '';
const withoutKind = (value: string) => value.toLowerCase().replace(/^[a-z_]+:/, '');

/** The Dataset field a vocabulary ref names: by its semantic reference, its qualified id, then its name. */
function fieldFor(ref: string, fields: ReadonlyArray<DatasetDescriptor['fields'][number]>): DatasetDescriptor['fields'][number] | undefined {
  const full = withoutKind(ref);
  const exact = fields.filter((field) => {
    const semantic = 'semanticReference' in field && typeof field.semanticReference === 'string' ? field.semanticReference.toLowerCase() : '';
    return semantic === full || field.qualifiedId.toLowerCase() === full || field.qualifiedId.toLowerCase().endsWith(`.${full}`);
  });
  if (exact.length === 1) return exact[0];
  const named = fields.filter((field) => field.name.toLowerCase() === lastSegment(ref));
  return named.length === 1 ? named[0] : undefined;
}

function closest<T extends number>(levels: readonly T[], wanted: number | undefined, fallback: number): number {
  if (typeof wanted !== 'number' || !Number.isFinite(wanted)) return fallback;
  return levels.reduce((best, level) => (Math.abs(level - wanted) < Math.abs(best - wanted) ? level : best), levels[0]!);
}

/**
 * The live tile for this answer on this Dataset, or null when the answer does
 * not map onto it exactly. Only a governed answer maps: an answer whose
 * history came from SQL the AI wrote has no Dataset field to read.
 */
export function askSeriesTileFor(answer: AskSeriesAnswer, dataset: DatasetDescriptor): AskSeriesTile | null {
  if (!PROGRAMS.has(answer.program) || answer.refused || answer.trust !== 'governed') return null;
  if (!GRAINS.has(answer.grain) || dataset.kind !== 'semantic') return null;
  const metricRef = withoutKind(answer.metric.ref);
  const measures = dataset.fields.filter((field) => field.kind === 'measure');
  const measure = measures.find((field) => ('semanticReference' in field && field.semanticReference?.toLowerCase() === metricRef))
    ?? (measures.filter((field) => field.name.toLowerCase() === lastSegment(answer.metric.ref)).length === 1
      ? measures.find((field) => field.name.toLowerCase() === lastSegment(answer.metric.ref))
      : undefined);
  if (!measure) return null;
  const dated = dataset.fields.filter((field) => field.kind === 'physical' && field.role === 'time');
  const time = answer.timeRef ? fieldFor(answer.timeRef, dated) : dated.length === 1 ? dated[0] : undefined;
  if (!time || time.kind !== 'physical') return null;
  const grains = time.time?.grains;
  if (grains?.length && !grains.map((grain) => grain.toLowerCase()).includes(answer.grain)) return null;

  let parsed: unknown = [];
  try { parsed = JSON.parse(answer.filters || '[]'); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const filters: NonNullable<DashboardForecastDefinition['filters']> = [];
  for (const entry of parsed) {
    const filter = entry && typeof entry === 'object' ? entry as { ref?: unknown; op?: unknown; values?: unknown } : {};
    if (typeof filter.ref !== 'string' || typeof filter.op !== 'string' || !FILTER_OPS.has(filter.op) || !Array.isArray(filter.values)) return null;
    const values = filter.values.filter((value): value is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof value));
    if (!values.length || values.length !== filter.values.length) return null;
    const field = fieldFor(filter.ref, dataset.fields.filter((candidate) => candidate.kind === 'physical'));
    if (!field) return null;
    filters.push({ field: field.name, op: filter.op as 'eq' | 'neq' | 'in' | 'not_in', values });
  }
  const grain = answer.grain as DashboardForecastDefinition['grain'];
  if (answer.program === 'forecast') {
    const horizon = Math.min(FORECAST_TILE_MAX_HORIZON, Math.max(1, Math.round(answer.forecast?.horizon ?? 1)));
    return {
      kind: 'forecast',
      forecast: {
        version: 1, measure: measure.name, timeField: time.name, grain, horizon,
        level: closest(FORECAST_TILE_LEVELS, answer.forecast?.level, FORECAST_TILE_DEFAULT_LEVEL),
        ...(filters.length ? { filters } : {}),
      },
    };
  }
  return {
    kind: 'line',
    query: {
      dimensions: [{ field: time.name, timeGrain: grain }],
      measures: [{ measure: measure.name }],
      ...(filters.length ? { filters: filters.map((filter) => ({ field: filter.field, op: filter.op, values: filter.values })) } : {}),
    },
    unusual: { version: 1, level: closest(UNUSUAL_MARKER_LEVELS, answer.unusual?.level, UNUSUAL_MARKER_DEFAULT_LEVEL) },
  };
}
