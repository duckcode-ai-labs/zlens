import {
  forecastErrorSentence,
  forecastHeldSentence,
  forecastPointSentence,
  forecastTileTrustWords,
  seriesFigureText,
  type ForecastTileAnswered,
  type ForecastTileV1,
  type UnusualTileCheckV1,
} from '@zlens/core/apps/forecast-tile';

/**
 * A forecast tile (advanced analytics in Apps): a governed measure's history
 * and what comes next, with its range. The first line says who vouches for
 * the numbers (never Certified: a forecast has no report to check against),
 * the second what the method's backtest proves. Every number is stated to
 * what its range supports, and the range is in the same sentence as the
 * number. A refusal is Not in this data with the engine's reason, never an
 * empty chart.
 */
export function ForecastView({ forecast, compact = false }: { forecast: ForecastTileV1; compact?: boolean }): JSX.Element {
  if (forecast.status === 'unavailable') {
    return (
      <div className="dql-forecast" data-forecast-state="unavailable">
        <style>{FORECAST_STYLES}</style>
        <p className="dql-forecast-labels"><strong>{forecastTileTrustWords(forecast)}</strong></p>
        <p className="dql-forecast-note">{forecast.message}</p>
      </div>
    );
  }
  if (forecast.status === 'refused') {
    const from = forecast.history[0];
    const to = forecast.history.at(-1);
    return (
      <div className={`dql-forecast ${compact ? 'compact' : ''}`} data-forecast-state="refused">
        <style>{FORECAST_STYLES}</style>
        <p className="dql-forecast-labels"><strong>{forecastTileTrustWords(forecast)}</strong></p>
        <p className="dql-forecast-headline">{forecast.message}</p>
        {from && to && !compact ? (
          <p className="dql-forecast-note">
            History read: {forecast.history.length} {forecast.grain}{forecast.history.length === 1 ? '' : 's'} of {forecast.measure.label.toLowerCase()}, {from.label} to {to.label}.
            {forecast.droppedPartial ? ` ${forecast.droppedPartial.label} is still running, so it was left out.` : ''}
            {forecast.historyCut ? ` It read the latest ${forecast.historyCut.read} of ${forecast.historyCut.total} rows, the most one tile reads.` : ''}
          </p>
        ) : null}
      </div>
    );
  }
  const shown = forecast.points.length <= 3 ? forecast.points : [forecast.points[0]!, forecast.points.at(-1)!];
  const error = forecastErrorSentence(forecast);
  return (
    <div className={`dql-forecast ${compact ? 'compact' : ''}`} data-forecast-state="answered" data-analysis-line={forecast.line.id}>
      <style>{FORECAST_STYLES}</style>
      <p className="dql-forecast-labels">
        <strong>{forecastTileTrustWords(forecast)}</strong>
        <span aria-hidden="true"> · </span>
        <span className="dql-forecast-line">{forecast.line.words}</span>
      </p>
      {shown.map((point) => (
        <p key={point.period} className="dql-forecast-headline">{forecastPointSentence(point, forecast.measure.label, forecast.level, forecast.unit)}</p>
      ))}
      {!compact ? <ForecastChart forecast={forecast} /> : null}
      <p className="dql-forecast-note">{forecastHeldSentence(forecast)}{error ? ` ${error}` : ''}</p>
      <p className="dql-forecast-note">{forecast.line.sentence}</p>
      {forecast.startsAfterGap ? <p className="dql-forecast-note">{forecast.startsAfterGap.sentence}</p> : null}
      {!compact ? (
        <details className="dql-forecast-details">
          <summary>How this was checked</summary>
          <p>
            Method: {forecast.method.label}, compared with {forecast.baseline.label}, from {forecast.history.length} {forecast.grain}s of history
            {forecast.startsAfterShift ? ` (starting after the level shifted in ${forecast.startsAfterShift})` : ''}.
            {forecast.droppedPartial ? ` ${forecast.droppedPartial.label} is still running, so it was left out.` : ''}
            {forecast.historyCut ? ` The history had ${forecast.historyCut.total} rows, more than one tile reads, so the forecast read the latest ${forecast.historyCut.read}.` : ''}
          </p>
          <ul>
            {forecast.checks.map((check) => (
              <li key={check.id}><span className={`dql-forecast-check ${check.status}`}>{check.status === 'passed' ? 'Passed' : check.status === 'failed' ? 'Failed' : 'Not run'}</span> {check.reason}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** At most this many periods of history are drawn before the forecast. */
const HISTORY_DRAWN = 48;

/**
 * History as a line, the forecast as a thin dashed line inside its range. The
 * range widens from the last actual value; nothing is drawn past the horizon.
 */
function ForecastChart({ forecast }: { forecast: ForecastTileAnswered }): JSX.Element | null {
  const history = forecast.history.slice(-HISTORY_DRAWN);
  if (history.length < 2 || forecast.points.length === 0) return null;
  const width = 600;
  const height = 160;
  const pad = 6;
  const values = [...history.map((point) => point.value), ...forecast.points.flatMap((point) => [point.low, point.high])];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.abs(max) || 1;
  const count = history.length + forecast.points.length;
  const x = (index: number) => pad + (index / Math.max(1, count - 1)) * (width - pad * 2);
  const y = (value: number) => pad + (1 - (value - min) / span) * (height - pad * 2);
  const last = history.at(-1)!;
  const lastX = x(history.length - 1);
  const ahead = forecast.points.map((point, index) => ({ point, at: x(history.length + index) }));
  const historyPath = history.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`).join(' ');
  const band = [
    `${lastX.toFixed(1)},${y(last.value).toFixed(1)}`,
    ...ahead.map(({ point, at }) => `${at.toFixed(1)},${y(point.high).toFixed(1)}`),
    ...ahead.slice().reverse().map(({ point, at }) => `${at.toFixed(1)},${y(point.low).toFixed(1)}`),
  ].join(' ');
  const centre = [`M${lastX.toFixed(1)},${y(last.value).toFixed(1)}`, ...ahead.map(({ point, at }) => `L${at.toFixed(1)},${y(point.value).toFixed(1)}`)].join(' ');
  const step = forecast.points[0]!.rounded.step;
  // Axis ends to the forecast's rounding step: no more precision than the range supports.
  const figure = (value: number) => seriesFigureText(step > 0 ? Math.round(value / step) * step : value, forecast.unit, step);
  const levelText = `${Math.round(forecast.level * 100)}% range`;
  return (
    <figure className="dql-forecast-chart" aria-label={`${forecast.measure.label}: ${history.length} ${forecast.grain}s of history and the forecast with its ${levelText}`}>
      <div className="dql-forecast-axis-y" aria-hidden="true"><span>{figure(max)}</span><span>{figure(min)}</span></div>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-hidden="true">
        <line x1={lastX} x2={lastX} y1={pad} y2={height - pad} className="dql-forecast-now" vectorEffect="non-scaling-stroke" />
        <polygon points={band} className="dql-forecast-band" />
        <path d={historyPath} className="dql-forecast-history" vectorEffect="non-scaling-stroke" />
        <path d={centre} className="dql-forecast-centre" vectorEffect="non-scaling-stroke" />
      </svg>
      <figcaption className="dql-forecast-axis-x">
        <span>{history[0]!.label}</span>
        <span>{forecast.points.at(-1)!.label}</span>
      </figcaption>
      <p className="dql-forecast-legend"><i className="history" aria-hidden="true" /> Actual, to {last.label} <i className="band" aria-hidden="true" /> Forecast, {levelText}</p>
    </figure>
  );
}

/** The "unusual" marker beside a line tile: the latest period against its expected range. */
export function UnusualMarkerNote({ check }: { check: UnusualTileCheckV1 }): JSX.Element | null {
  if (check.status !== 'checked') return null;
  const level = `${Math.round(check.level * 1000) / 10}%`;
  const range = `${seriesFigureText(check.rounded.low, check.unit, check.rounded.step)} to ${seriesFigureText(check.rounded.high, check.unit, check.rounded.step)}`;
  return (
    <div className={`dql-unusual ${check.unusual ? 'unusual' : 'inside'}`} data-unusual={check.unusual ? check.direction : 'inside'} title={check.line.sentence}>
      <style>{FORECAST_STYLES}</style>
      <span className="dql-unusual-dot" aria-hidden="true" />
      <span>
        <strong>{check.line.words}</strong>
        {' · '}
        {check.unusual
          ? `${check.target.label} is ${check.direction} its expected range (${range}, ${level}).`
          : `${check.target.label} is inside its expected range (${range}, ${level}).`}
      </span>
    </div>
  );
}

const FORECAST_STYLES = `
.dql-forecast { --fc-ink: var(--dql-app-ink, var(--text-primary)); --fc-muted: var(--dql-app-muted, var(--text-secondary)); --fc-line: var(--dql-app-line, var(--border-subtle)); --fc-accent: var(--trust-governed, #3659c9); display: grid; gap: 8px; min-width: 0; width: 100%; color: var(--fc-ink); font: 400 13px/1.45 var(--font-ui, inherit); font-variant-numeric: tabular-nums; }
.dql-forecast.compact { gap: 6px; font-size: 12px; }
.dql-forecast p { margin: 0; }
.dql-forecast-labels { font-size: 12px; color: var(--fc-muted); }
.dql-forecast-labels strong { color: var(--fc-ink); font-weight: 600; }
.dql-forecast-line { color: var(--fc-ink); }
.dql-forecast-headline { font-size: 14px; font-weight: 500; text-wrap: pretty; }
.dql-forecast.compact .dql-forecast-headline { font-size: 13px; }
.dql-forecast-note { color: var(--fc-muted); font-size: 12px; text-wrap: pretty; }
.dql-forecast-chart { margin: 0; display: grid; grid-template-columns: auto 1fr; grid-template-rows: 140px auto auto; gap: 2px 8px; }
.dql-forecast-chart svg { grid-column: 2; grid-row: 1; width: 100%; height: 140px; overflow: visible; }
.dql-forecast-axis-y { grid-column: 1; grid-row: 1; display: flex; flex-direction: column; justify-content: space-between; color: var(--fc-muted); font-size: 11px; text-align: right; }
.dql-forecast-axis-x { grid-column: 2; grid-row: 2; display: flex; justify-content: space-between; color: var(--fc-muted); font-size: 11px; gap: 8px; }
.dql-forecast-legend { grid-column: 2; grid-row: 3; color: var(--fc-muted); font-size: 11px; display: flex; align-items: center; gap: 6px; }
.dql-forecast-legend i { display: inline-block; width: 14px; height: 8px; border-radius: 2px; }
.dql-forecast-legend i.history { height: 2px; background: var(--fc-accent); }
.dql-forecast-legend i.band { background: color-mix(in srgb, var(--fc-accent) 18%, transparent); margin-left: 8px; }
.dql-forecast-history { fill: none; stroke: var(--fc-accent); stroke-width: 2; }
.dql-forecast-centre { fill: none; stroke: var(--fc-accent); stroke-width: 1.25; stroke-dasharray: 4 3; opacity: 0.8; }
.dql-forecast-band { fill: color-mix(in srgb, var(--fc-accent) 18%, transparent); stroke: none; }
.dql-forecast-now { stroke: var(--fc-line); stroke-width: 1; }
.dql-forecast-details { color: var(--fc-muted); font-size: 12px; }
.dql-forecast-details summary { cursor: pointer; }
.dql-forecast-details ul { margin: 4px 0 0; padding-left: 16px; display: grid; gap: 2px; }
.dql-forecast-check { font-weight: 600; }
.dql-forecast-check.failed { color: #c2651f; }
.dql-unusual { display: flex; align-items: flex-start; gap: 6px; color: var(--dql-app-muted, var(--text-secondary)); font: 400 12px/1.4 var(--font-ui, inherit); font-variant-numeric: tabular-nums; }
.dql-unusual strong { color: var(--dql-app-ink, var(--text-primary)); font-weight: 600; }
.dql-unusual-dot { flex: none; width: 8px; height: 8px; margin-top: 4px; border-radius: 50%; border: 1.5px solid var(--dql-app-muted, var(--text-secondary)); }
.dql-unusual.unusual .dql-unusual-dot { border-color: #c2651f; background: #c2651f; }
`;
