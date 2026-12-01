import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { relatedFieldWords } from '@zlens/core/datasets/related-fields';
import { isSnowflakeApp } from '../../../snowflake-app/snowflake-app-mode';
import { studioErrorWords } from '../app-studio-words';

/**
 * A name in words: "order_total" → "Order Total"; a related field "location__location_name" → "Location Name" (design
 * D2). In the app for Snowflake a column is named in capitals: "POINTS_PER_GAME" reads "Points Per Game", not
 * "POINTS PER GAME" (V4 tester).
 */
export function humanize(value: string): string {
  const named = relatedFieldWords(value) ?? value;
  const spoken = isSnowflakeApp() && /[A-Z]/.test(named) && !/[a-z]/.test(named) ? named.toLowerCase() : named;
  return spoken.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * A saved query's or table's name as its author saved it (V2: "Top nations by order revenue, 1997" showed as
 * "Top Nations By Order Revenue, 1997"): a name with spaces is kept as written; an id ("top_customers") reads
 * "Top Customers".
 */
export function dataName(value: string): string {
  const trimmed = value.trim();
  return /\s/.test(trimmed) ? trimmed : humanize(trimmed);
}

export function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export function PanelTitle({ title, detail, action }: { title: string; detail: string; action?: ReactNode }): JSX.Element {
  return <header className="panel-title"><div><strong>{title}</strong><small>{detail}</small></div>{action}</header>;
}

/**
 * An error in plain words (F11): a known code becomes a sentence, with
 * Refresh when the App changed in another tab; the server's own words stay
 * under Technical details.
 */
export function StudioErrorBanner({ error, floating = false, onDismiss, onRefresh, lead, action, actions, technical }: {
  error: string;
  floating?: boolean;
  onDismiss?: () => void;
  onRefresh?: () => void;
  /** A sentence said before the error, e.g. what did not happen because of it. */
  lead?: string;
  /** One more way out, e.g. Try again. */
  action?: { label: string; onClick: () => void };
  /** More ways out, in order (e.g. Refresh this data, Choose it again). */
  actions?: Array<{ label: string; onClick: () => void }>;
  /** `error` is already plain words; this is the reason, shown only under Technical details. */
  technical?: string;
}): JSX.Element {
  const words = technical !== undefined ? { message: error, technical, refresh: false } : studioErrorWords(error);
  const buttons = [...(action ? [action] : []), ...(actions ?? [])];
  return <div className={`studio-error ${floating ? 'floating' : ''}`} role="alert">
    <div className="studio-error-body">
      <span>{lead ? `${lead} ${words.message}` : words.message}</span>
      {words.technical ? <details className="studio-error-technical"><summary>Technical details</summary><code>{words.technical}</code></details> : null}
    </div>
    {buttons.map((button) => <button key={button.label} type="button" className="studio-error-refresh" onClick={button.onClick}>{button.label}</button>)}
    {words.refresh && onRefresh ? <button type="button" className="studio-error-refresh" onClick={onRefresh}>Refresh</button> : null}
    {onDismiss ? <button type="button" aria-label="Dismiss" onClick={onDismiss}>×</button> : null}
  </div>;
}

/**
 * The Differs-since-certified warning in an App data picker row, the same pill a tile shows next to Certified
 * (run 2, bug 8). In a narrow row it reads short ("Differs since certified"), with the full sentence as its
 * accessible name and tooltip.
 */
export function DataDriftPill({ warning }: { warning: { warning: string; warningShort?: string; warningDetail?: string } | undefined }): JSX.Element | null {
  if (!warning) return null;
  return <span className="data-drift-line">
    <span className="tile-trust-warning data-drift-warning" role="status" aria-label={warning.warning} title={`${warning.warning}${warning.warningDetail ? `: ${warning.warningDetail}` : ''}. The receipt keeps what was true when it was certified.`}>
      <AlertTriangle size={11} aria-hidden="true" />
      <span className="data-drift-full">{warning.warning}</span>
      {warning.warningShort ? <span className="data-drift-short" aria-hidden="true">{warning.warningShort}</span> : null}
    </span>
  </span>;
}
