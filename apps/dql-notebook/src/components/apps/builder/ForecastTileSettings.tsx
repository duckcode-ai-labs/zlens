import {
  FORECAST_TILE_DEFAULT_LEVEL, FORECAST_TILE_LEVELS, UNUSUAL_MARKER_DEFAULT_LEVEL, UNUSUAL_MARKER_LEVELS,
  type DashboardForecastDefinition, type DashboardUnusualMarker,
} from '@zlens/core/apps/forecast-tile';

const HORIZONS = [1, 2, 3, 6, 12];
const percent = (level: number) => `${Math.round(level * 100)}%`;

/**
 * Settings for a forecast tile (advanced analytics): how far ahead and how
 * wide a range. The measure, date and grain come from the chart it was added
 * from; every number is rerun from the governed Dataset each time the page
 * runs, and the backtest decides what the tile may claim.
 */
export function ForecastTileSettings({ forecast, available, disabled, onChange }: {
  forecast: DashboardForecastDefinition;
  /** Advanced analytics is switched on here. */
  available: boolean;
  disabled: boolean;
  onChange: (forecast: DashboardForecastDefinition) => void;
}): JSX.Element {
  if (!available) {
    return <section className="inspector-driver" aria-label="Forecast settings">
      <label>Forecast</label>
      <p className="field-help">Forecast tiles are not available here. The tile stays on the page and shows no data.</p>
    </section>;
  }
  return <section className="inspector-driver" aria-label="Forecast settings">
    <label>Forecasts</label>
    <p className="field-help">{forecast.measure.replace(/_/g, ' ')} by {forecast.timeField.replace(/_/g, ' ')}, one value per {forecast.grain}.</p>
    <label htmlFor="forecast-horizon">How far ahead</label>
    <select id="forecast-horizon" disabled={disabled} value={forecast.horizon ?? 1} onChange={(event) => onChange({ ...forecast, horizon: Number(event.target.value) })}>
      {HORIZONS.map((horizon) => <option key={horizon} value={horizon}>{horizon} {forecast.grain}{horizon === 1 ? '' : 's'}</option>)}
    </select>
    <label htmlFor="forecast-level">Range</label>
    <select id="forecast-level" disabled={disabled} value={forecast.level ?? FORECAST_TILE_DEFAULT_LEVEL} onChange={(event) => onChange({ ...forecast, level: Number(event.target.value) })}>
      {FORECAST_TILE_LEVELS.map((level) => <option key={level} value={level}>{percent(level)} range</option>)}
    </select>
    <small className="field-help">Further ahead needs more history: the forecast refuses more than a third of what the history holds. It is never certified; the page shows how often a range this wide held in past tests.</small>
  </section>;
}

/** The "unusual" marker on a line tile (advanced analytics). */
export function UnusualMarkerSetting({ marker, disabled, onChange }: {
  marker: DashboardUnusualMarker | undefined;
  disabled: boolean;
  onChange: (marker: DashboardUnusualMarker | null) => void;
}): JSX.Element {
  return <section className="inspector-driver" aria-label="Unusual value marker">
    <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <input type="checkbox" style={{ width: 'auto', margin: 0, flex: 'none' }} disabled={disabled} checked={Boolean(marker)} onChange={(event) => onChange(event.target.checked ? { version: 1, level: UNUSUAL_MARKER_DEFAULT_LEVEL } : null)} />
      <span>Mark the latest value when it is unusual</span>
    </label>
    {marker ? <>
      <label htmlFor="unusual-level">Expected range</label>
      <select id="unusual-level" disabled={disabled} value={marker.level ?? UNUSUAL_MARKER_DEFAULT_LEVEL} onChange={(event) => onChange({ version: 1, level: Number(event.target.value) })}>
        {UNUSUAL_MARKER_LEVELS.map((level) => <option key={level} value={level}>{percent(level)} range</option>)}
      </select>
    </> : null}
    <small className="field-help">Checks the latest complete period against the range its history expects. Needs at least 12 periods and two full seasons; with less, no marker is shown.</small>
  </section>;
}
