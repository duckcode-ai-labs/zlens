import { useEffect, useState } from 'react';
import type { Theme } from '../themes/notebook-theme';
import { fetchSendBack, staysInViewLine } from './send-back';

/**
 * DEPRECATE ASKS FIRST: the ZLens app for Snowflake only (run 26: I1r, bug 16). Deprecate took effect at one click and
 * said nothing of an entry already sent to a semantic view, which stayed there for Cortex Analyst and agents. Now it
 * asks, and says what happens: the answer stops being certified, and each entry sent stays in its view until its
 * removal script is applied. Once it is deprecated, the removal is offered right there. Outside the app Deprecate is
 * one click, as before.
 */

export const DEPRECATE_CONFIRM_LINE = 'Deprecate this saved query? It stops being certified: people and agents no longer get it as a certified answer.';

/** The confirm's words: what happens, and each entry that stays in a semantic view. */
export function deprecateConfirmLines(entries: ReadonlyArray<{ view: string; entry: string }>): string[] {
  const stays = staysInViewLine(entries);
  return [DEPRECATE_CONFIRM_LINE, ...(stays ? [`${stays} Once it is deprecated, prepare the removal script here.`] : [])];
}

const button = (t: Theme, danger = false): React.CSSProperties => ({
  height: 26,
  padding: '0 10px',
  borderRadius: 6,
  border: `1px solid ${danger ? `${t.error}66` : t.headerBorder}`,
  background: t.cellBg,
  color: danger ? t.error : t.textSecondary,
  fontSize: 11.5,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: t.font,
});

export function DeprecateConfirmView({ entries, busy, onConfirm, onCancel, t }: {
  entries: ReadonlyArray<{ view: string; entry: string }>;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  t: Theme;
}) {
  const lines = deprecateConfirmLines(entries);
  return (
    <div data-testid="deprecate-confirm" role="alertdialog" aria-label="Deprecate this saved query?" style={{ display: 'grid', gap: 8, padding: '10px 12px', borderRadius: 8, border: `1px solid ${t.error}44`, background: t.cellBg, fontFamily: t.font }}>
      {lines.map((line, index) => (
        <div key={line} style={{ fontSize: 12, lineHeight: 1.5, color: index === 0 ? t.textPrimary : 'var(--status-warning)', fontWeight: index === 0 ? 600 : 400 }}>{line}</div>
      ))}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" onClick={onConfirm} disabled={busy} style={{ ...button(t, true), opacity: busy ? 0.7 : 1 }}>{busy ? 'Deprecating...' : 'Deprecate'}</button>
        <button type="button" onClick={onCancel} disabled={busy} style={button(t)}>Cancel</button>
      </div>
    </div>
  );
}

/** The confirm, naming the entries this answer has in semantic views, as the server knows them. */
export function DeprecateConfirm({ blockPath, busy, onConfirm, onCancel, t }: {
  blockPath: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  t: Theme;
}) {
  const [entries, setEntries] = useState<Array<{ view: string; entry: string }>>([]);
  useEffect(() => {
    let cancelled = false;
    void fetchSendBack(blockPath).then((overview) => {
      if (cancelled || !overview) return;
      setEntries(overview.views.filter((view) => view.canRemove && view.last).map((view) => ({ view: view.view, entry: view.last!.entry })));
    });
    return () => { cancelled = true; };
  }, [blockPath]);
  return <DeprecateConfirmView entries={entries} busy={busy} onConfirm={onConfirm} onCancel={onCancel} t={t} />;
}
