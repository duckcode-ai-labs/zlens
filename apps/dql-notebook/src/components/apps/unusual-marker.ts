import type { UnusualTileCheckV1 } from '@zlens/core/apps/forecast-tile';
import type { CellChartConfig } from '../../store/types';

/**
 * The "unusual" marker on a line tile (advanced analytics): when the latest
 * complete period falls outside its expected range, the chart gets a dated
 * note on that period, through the chart's own annotations. A period inside
 * its range, or a series too short to check, draws nothing on the chart.
 */
export function withUnusualMarker(config: CellChartConfig, check: UnusualTileCheckV1 | undefined): CellChartConfig {
  if (!check || check.status !== 'checked' || !check.unusual) return config;
  const text = `Unusual: ${check.direction} its expected range`;
  const annotations = [...(config.style?.annotations ?? []), { at: check.target.period, text }];
  return { ...config, style: { ...(config.style ?? {}), annotations } };
}
