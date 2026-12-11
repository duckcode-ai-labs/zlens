import React, { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, BellRing, Info, Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { useAdvancedAnalytics } from '../agent/advanced-analytics-mode';
import { loadWhatChanged, type WhatChangedItem, type WhatChangedPhase, type WhatChangedResult } from './what-changed-api';

/**
 * "WHAT CHANGED SINCE YOUR LAST VISIT" on the home page (advanced analytics,
 * decision D8; the ZLens app for Snowflake only). With the server's switch off
 * it renders nothing and asks nothing.
 *
 * It asks only after the page is usable (when the browser is idle), so the app
 * opens as fast as before. The list from the last visit shows at once, dimmed,
 * while a fresh check runs, with an estimate of how many numbers it checks.
 * Each item's follow-ups ask Ask the question ("Why did it change?", "Is this
 * unusual?"), which answers with the breakdown or the check against history.
 */
export function WhatChanged({ onAsk, onOpenApp }: { onAsk: (question: string) => void; onOpenApp?: (appId: string, pageId?: string) => void }): JSX.Element | null {
  const enabled = useAdvancedAnalytics();
  const [state, setState] = useState<WhatChangedPhase>({ phase: 'checking' });
  const run = useCallback((reason: 'open' | 'refresh') => {
    let live = true;
    void loadWhatChanged({ enabled, reason, report: (next) => { if (live) setState(next); } });
    return () => { live = false; };
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return undefined;
    let stop: (() => void) | undefined;
    const start = () => { stop = run('open'); };
    // After the page is usable: the browser's idle time, or a short delay where there is none.
    const idle = typeof window !== 'undefined' && 'requestIdleCallback' in window
      ? (window as Window & { requestIdleCallback: (callback: () => void, options?: { timeout: number }) => number }).requestIdleCallback(start, { timeout: 2_000 })
      : undefined;
    const timer = idle === undefined ? setTimeout(start, 300) : undefined;
    return () => {
      if (idle !== undefined && 'cancelIdleCallback' in window) (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(idle);
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [enabled, run]);
  if (!enabled) return null;
  return <WhatChangedView state={state} onRefresh={() => { setState((current) => ({ phase: 'checking', ...(current.phase === 'done' ? { kept: current.result } : current.phase !== 'off' && current.kept ? { kept: current.kept } : {}) })); run('refresh'); }} onAsk={onAsk} {...(onOpenApp ? { onOpenApp } : {})} />;
}

const box: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 14px', borderRadius: 10,
  border: '1px solid var(--border-subtle)', background: 'var(--bg-2)', minWidth: 0,
};
const heading: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: 'var(--text-tertiary)' };
const muted: React.CSSProperties = { color: 'var(--text-secondary)', fontSize: 12, lineHeight: 1.45 };
const chip: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 999, border: '1px solid var(--border-default)', fontSize: 11, fontWeight: 650, color: 'var(--text-secondary)', whiteSpace: 'nowrap' };
const askButton: React.CSSProperties = { padding: '4px 9px', borderRadius: 7, border: '1px solid var(--border-default)', background: 'var(--bg-1)', color: 'var(--text-primary)', fontSize: 12, fontWeight: 600, cursor: 'pointer' };

const clock = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

function sourceWords(item: WhatChangedItem): string {
  const { source } = item;
  if (source.kind === 'certified_query') return `From the certified saved query ${source.name}`;
  if (source.kind === 'forecast_ledger') return 'From a forecast given in Ask';
  if (source.kind === 'keep_right') return `The keep-right check, on the saved query ${source.name}`;
  return `${source.appName} · ${source.pageTitle}`;
}

/** The first label on an item. */
function trustWords(item: WhatChangedItem): string {
  if (item.trust === 'alert') return 'Alert you set';
  if (item.trust === 'held') return 'Not certified now';
  if (item.trust === 'note') return 'Note for the approver';
  return 'From Metrics';
}

/** An item still listed from before, in a few words. */
function stillWords(item: WhatChangedItem): string {
  if (item.kind === 'alert') return 'alert you set';
  if (item.kind === 'forecast_missed') return `forecast for ${item.period?.label ?? 'its period'}`;
  if (item.kind === 'held') return 'held';
  if (item.kind === 'past_changed') return 'note for the approver';
  return item.period?.label ?? '';
}

function ItemRow({ item, onAsk, onOpenApp }: { item: WhatChangedItem; onAsk: (question: string) => void; onOpenApp?: (appId: string, pageId?: string) => void }): JSX.Element {
  const Icon = item.kind === 'alert' ? BellRing : item.kind === 'forecast_missed' ? AlertTriangle : item.kind === 'held' ? ShieldAlert : item.kind === 'past_changed' ? Info : Activity;
  return (
    <li data-what-changed-item={item.kind} style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0', borderTop: '1px solid var(--border-subtle)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <Icon size={13} aria-hidden="true" style={{ color: 'var(--accent)', flexShrink: 0 }} />
        <span style={{ fontWeight: 650, fontSize: 13 }}>{item.label}{item.period ? ` · ${item.period.label}` : ''}</span>
        <span style={chip}>{trustWords(item)}</span>
        {item.line ? <span style={chip} data-analysis-line={item.line.id}>{item.line.words}</span> : null}
      </div>
      <span style={{ fontSize: 13, lineHeight: 1.45, color: 'var(--text-primary)' }}>{item.moved}</span>
      {item.line?.sentence ? <span style={muted}>{item.line.sentence}</span> : null}
      {item.notes.map((note) => <span key={note} style={muted}>{note}</span>)}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {item.followUps.map((followUp) => (
          <button key={followUp.id} type="button" style={askButton} title={followUp.question} onClick={() => onAsk(followUp.question)}>{followUp.label}</button>
        ))}
        {item.source.kind === 'app_monitor' && onOpenApp
          ? <button type="button" style={{ ...askButton, border: 'none', background: 'transparent', color: 'var(--accent)' }} onClick={() => { const source = item.source as Extract<WhatChangedItem['source'], { kind: 'app_monitor' }>; onOpenApp(source.appId, source.pageId); }}>Open {sourceWords(item)}</button>
          : <span style={{ ...muted, fontSize: 11.5 }}>{sourceWords(item)}</span>}
      </div>
    </li>
  );
}

function ResultBody({ result, onAsk, onOpenApp }: { result: WhatChangedResult; onAsk: (question: string) => void; onOpenApp?: (appId: string, pageId?: string) => void }): JSX.Element {
  return (
    <>
      <span style={{ fontSize: 13, fontWeight: 600 }} data-what-changed-summary>{result.text.summary}</span>
      {result.text.nothing ? <span style={{ fontSize: 13 }} data-what-changed-nothing>{result.text.nothing}</span> : null}
      {result.items.length ? (
        <ul style={{ margin: 0, padding: 0 }}>
          {result.items.map((item) => <ItemRow key={item.id} item={item} onAsk={onAsk} {...(onOpenApp ? { onOpenApp } : {})} />)}
        </ul>
      ) : null}
      {result.stillStanding.length ? (
        <span style={muted}>Still standing out from before: {result.stillStanding.map((item) => `${item.label} (${stillWords(item)})`).join(', ')}.</span>
      ) : null}
      {result.belowCorrection.length ? (
        <span style={muted} data-what-changed-below-correction>
          Outside its own range, but not far enough to stand out with {result.correction.checks} checks made at once: {result.belowCorrection.map((entry) => `${entry.label}${entry.period ? ` (${entry.period})` : ''}`).join(', ')}.
        </span>
      ) : null}
      {result.text.cap ? <span style={muted} data-what-changed-cap>{result.text.cap}</span> : null}
      {result.notChecked.length ? (
        <details style={muted}>
          <summary style={{ cursor: 'pointer' }}>{result.notChecked.length === 1 ? '1 number could not be checked' : `${result.notChecked.length} numbers could not be checked`}</summary>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {result.notChecked.map((entry) => <li key={`${entry.label}:${entry.reason}`}>{entry.label}: {entry.reason}</li>)}
          </ul>
        </details>
      ) : null}
      {result.text.correction ? <span style={{ ...muted, fontSize: 11.5 }}>{result.text.correction}</span> : null}
    </>
  );
}

/** The list itself, without loading: what a test renders. */
export function WhatChangedView({ state, onRefresh, onAsk, onOpenApp }: {
  state: WhatChangedPhase;
  onRefresh: () => void;
  onAsk: (question: string) => void;
  onOpenApp?: (appId: string, pageId?: string) => void;
}): JSX.Element | null {
  if (state.phase === 'off') return null;
  const shown = state.phase === 'done' ? state.result : state.kept;
  const checking = state.phase === 'checking';
  return (
    <section
      aria-label="What changed since your last visit"
      aria-busy={checking}
      data-testid="what-changed"
      data-what-changed-phase={state.phase}
      style={{ padding: '16px 20px 0', maxWidth: 1080, width: '100%', margin: '0 auto', boxSizing: 'border-box' }}
    >
      <div style={{ ...box, maxHeight: '42vh', overflow: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={heading}><Activity size={12} aria-hidden="true" /> What changed since your last visit</div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={checking}
            aria-label="Check again"
            title="Check again"
            style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 8px', borderRadius: 7, border: '1px solid var(--border-subtle)', background: 'transparent', color: 'var(--text-secondary)', fontSize: 11.5, cursor: checking ? 'default' : 'pointer', opacity: checking ? 0.6 : 1 }}
          >
            {checking ? <Loader2 size={12} style={{ animation: 'dql-agent-run-spin 0.8s linear infinite' }} /> : <RefreshCw size={12} />} {checking ? 'Checking' : 'Check again'}
          </button>
        </div>
        {checking ? (
          <span style={{ ...muted, display: 'flex', alignItems: 'center', gap: 6 }} data-what-changed-estimate>
            {state.estimate
              ? state.estimate.numbers
                ? `Checking about ${state.estimate.numbers} number${state.estimate.numbers === 1 ? '' : 's'} you watch (${state.estimate.queries === 0 ? 'no warehouse queries' : `${state.estimate.queries} warehouse quer${state.estimate.queries === 1 ? 'y' : 'ies'}`})…`
                : 'Checking what you watch…'
              : 'Checking what you watch…'}
            {state.kept ? ` Showing the list from ${clock(state.kept.computedAt)} until it is done.` : ''}
          </span>
        ) : null}
        {state.phase === 'failed' ? <span style={{ ...muted, color: 'var(--text-primary)' }} role="alert">{state.error}</span> : null}
        {shown ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, opacity: checking ? 0.55 : 1 }}>
            <ResultBody result={shown} onAsk={onAsk} {...(onOpenApp ? { onOpenApp } : {})} />
          </div>
        ) : null}
        <span style={{ ...muted, fontSize: 11.5 }} data-what-changed-when>
          {shown ? `${shown.text.when} Last computed ${clock(shown.computedAt)}${shown.since ? `, compared with your visit of ${clock(shown.since)}` : ''}.` : 'Computed when the app opens, not while it is closed.'}
        </span>
      </div>
    </section>
  );
}
