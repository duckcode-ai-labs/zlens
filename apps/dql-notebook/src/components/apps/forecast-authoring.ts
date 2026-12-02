import { FORECAST_TILE_DEFAULT_LEVEL, type DashboardForecastDefinition } from '@zlens/core/apps/forecast-tile';
import type { DashboardDocumentResponse } from '../../api/client';

/**
 * Authoring forecast tiles and the "unusual" marker in App Studio (advanced
 * analytics; offered only where the server's switch is on). Pure: no React.
 */
type LayoutItem = DashboardDocumentResponse['dashboard']['layout']['items'][number];

const GRAINS = new Set(['day', 'week', 'month', 'quarter', 'year']);

type QueryShape = {
  dimensions?: Array<{ field: string; timeGrain?: string }>;
  measures?: Array<{ measure: string; alias?: string }>;
  detail?: boolean;
  comparison?: unknown;
};

/** The date dimension a Dataset tile groups by at a grain, when it has exactly one. */
function timeDimension(item: LayoutItem): { field: string; grain: DashboardForecastDefinition['grain'] } | null {
  const query = item.query as QueryShape | undefined;
  if (!query || !item.sourceId || query.detail || query.comparison) return null;
  const dated = (query.dimensions ?? []).filter((dimension) => dimension.timeGrain && GRAINS.has(dimension.timeGrain.toLowerCase()));
  if (dated.length !== 1) return null;
  return { field: dated[0]!.field, grain: dated[0]!.timeGrain!.toLowerCase() as DashboardForecastDefinition['grain'] };
}

/**
 * The forecast behind "Add a forecast" for a Dataset tile over time: its
 * first measure by its date at the tile's grain, one period ahead, an 80%
 * range. The server checks the fields again against the Dataset contract.
 */
export function forecastDefinitionFor(item: LayoutItem): DashboardForecastDefinition | null {
  const time = timeDimension(item);
  const measure = (item.query as QueryShape | undefined)?.measures?.[0]?.measure;
  if (!time || !measure) return null;
  return { version: 1, measure, timeField: time.field, grain: time.grain, horizon: 1, level: FORECAST_TILE_DEFAULT_LEVEL };
}

/** A line or area tile of one measure over one date, nothing else splitting the line, can carry the marker. */
export function canMarkUnusual(item: LayoutItem): boolean {
  if (item.viz.type !== 'line' && item.viz.type !== 'area') return false;
  const query = item.query as QueryShape | undefined;
  return Boolean(timeDimension(item) && query?.dimensions?.length === 1 && query.measures?.length);
}

/** The new forecast tile's id, next to the tile it forecasts. */
export function forecastTileId(sourceTileId: string, taken: ReadonlySet<string>): string {
  let id = `${sourceTileId}-forecast`;
  for (let n = 2; taken.has(id); n += 1) id = `${sourceTileId}-forecast-${n}`;
  return id;
}
