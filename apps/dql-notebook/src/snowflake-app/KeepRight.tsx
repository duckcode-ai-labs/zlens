import { useState } from 'react';
import { AlertTriangle, Info, Loader2, RefreshCw } from 'lucide-react';
import type { Theme } from '../themes/notebook-theme';
import { keepRightHeld, keepRightHeldLine, keepRightLastCheckLine, keepRightNoteLine, type KeepRightAnswer, type KeepRightState } from './keep-right';
import { staysInViewLine } from './send-back';
import { SendToSemanticView } from './SendToSemanticView';

/**
 * The keep-right check on Saved queries' Certified tab: the ZLens app for Snowflake only. A bar with the Held count,
 * the last check (when, and its warehouse time) and Check now; and on a certified answer's row, what the check found:
 * held (what broke and when, with Edit, Certify again, Withdraw, and the removal script for a view it was sent to), or
 * a note about a past period (never a hold). A held answer sent to a semantic view says its entry stays there until
 * the removal script is applied, as Deprecate does (run 26: I12). Saved queries renders none of it outside the app.
 */

const button = (t: Theme, tone: 'plain' | 'primary' | 'danger' = 'plain'): React.CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  height: 26,
  padding: '0 10px',
  borderRadius: 6,
  border: `1px solid ${tone === 'primary' ? t.accent : tone === 'danger' ? `${t.error}66` : t.headerBorder}`,
  background: tone === 'primary' ? t.accent : t.cellBg,
  color: tone === 'primary' ? '#fff' : tone === 'danger' ? t.error : t.textSecondary,
  fontSize: 11.5,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: t.font,
  whiteSpace: 'nowrap',
});

/** The Held count, the last check and Check now. */
export function KeepRightBar({ state, checking, onCheckNow, t }: {
  state: KeepRightState;
  /** Check now was pressed and the call has not answered yet. */
  checking: boolean;
  onCheckNow: () => void;
  t: Theme;
}) {
  const held = keepRightHeld(state.answers).length;
  const busy = checking || state.running;
  return (
    <div data-testid="keep-right-bar" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12, color: t.textSecondary }}>
      <span
        data-testid="keep-right-held-count"
        style={{ fontWeight: 700, color: held ? 'var(--status-warning)' : t.textSecondary, border: `1px solid ${held ? 'var(--status-warning)' : t.headerBorder}`, borderRadius: 999, padding: '2px 9px' }}
      >
        Held ({held})
      </span>
      <span data-testid="keep-right-last-check" style={{ flex: '1 1 260px', minWidth: 0, lineHeight: 1.45 }}>{keepRightLastCheckLine(state)}</span>
      <button type="button" data-testid="keep-right-check-now" onClick={onCheckNow} disabled={busy} style={{ ...button(t), opacity: busy ? 0.7 : 1, cursor: busy ? 'default' : 'pointer' }}>
        {busy ? <Loader2 size={12} style={{ animation: 'dql-agent-run-spin 0.8s linear infinite' }} aria-hidden="true" /> : <RefreshCw size={12} aria-hidden="true" />}
        {busy ? 'Checking' : 'Check now'}
      </button>
    </div>
  );
}

/** What the check found on one certified answer: held, or a note. Nothing for any other outcome. */
export function KeepRightCard({ answer, onEdit, onCertifyAgain, onWithdraw, t }: {
  answer: KeepRightAnswer;
  /** Absent when this person may not change saved queries: the card then only says what it found. */
  onEdit?: () => void;
  onCertifyAgain?: () => void;
  onWithdraw?: () => Promise<void>;
  t: Theme;
}) {
  const [confirming, setConfirming] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (answer.outcome === 'note') {
    return (
      <div data-testid="keep-right-note" style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 12, color: t.textMuted, lineHeight: 1.5, padding: '0 14px 10px' }}>
        <Info size={13} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
        <span>{keepRightNoteLine(answer)}</span>
      </div>
    );
  }
  if (answer.outcome !== 'held') return null;
  // Sent to a semantic view: the entry stays there, where Cortex Analyst and agents still answer from it.
  const stays = answer.path && answer.sentTo?.length ? staysInViewLine(answer.sentTo) : '';
  const withdraw = () => {
    if (!onWithdraw) return;
    setWithdrawing(true);
    setError(null);
    void onWithdraw()
      .catch((failure: unknown) => setError(`ZLens could not withdraw it: ${failure instanceof Error ? failure.message : String(failure)}`))
      .finally(() => { setWithdrawing(false); setConfirming(false); });
  };
  return (
    <div data-testid="keep-right-held" role="status" style={{ display: 'grid', gap: 8, padding: '0 14px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 12.5, color: 'var(--status-warning)', lineHeight: 1.5 }}>
        <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
        <span>
          <span data-testid="keep-right-held-line" style={{ fontWeight: 600 }}>{keepRightHeldLine(answer)}</span>
          <span style={{ color: t.textMuted }}> Not served as certified, to people or agents, until you certify it again or a later check finds it fixed.</span>
        </span>
      </div>
      {stays ? <div data-testid="keep-right-stays" style={{ fontSize: 12, color: 'var(--status-warning)', lineHeight: 1.5 }}>{stays} Prepare it below.</div> : null}
      {onEdit || onCertifyAgain || onWithdraw ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {onEdit ? <button type="button" onClick={onEdit} style={button(t)}>Edit</button> : null}
          {onCertifyAgain ? <button type="button" onClick={onCertifyAgain} style={button(t, 'primary')}>Certify again</button> : null}
          {onWithdraw && !confirming ? <button type="button" onClick={() => setConfirming(true)} style={button(t, 'danger')}>Withdraw</button> : null}
          {onWithdraw && confirming ? (
            <span data-testid="keep-right-withdraw-confirm" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: t.textSecondary }}>
              Withdraw it? It goes back to Drafts and no longer answers anything as certified.{stays ? ` ${stays}` : ''}
              <button type="button" onClick={withdraw} disabled={withdrawing} style={{ ...button(t, 'danger'), opacity: withdrawing ? 0.7 : 1 }}>{withdrawing ? 'Withdrawing' : 'Withdraw'}</button>
              <button type="button" onClick={() => setConfirming(false)} disabled={withdrawing} style={button(t)}>Cancel</button>
            </span>
          ) : null}
        </div>
      ) : null}
      {error ? <div role="alert" style={{ fontSize: 12, color: t.error }}>{error}</div> : null}
      {/* Sent to a semantic view (item 1): the removal script for the view's owner. ZLens never runs it. */}
      {answer.path && answer.sentTo?.length ? (
        <div data-testid="keep-right-removal" style={{ borderTop: `1px dashed ${t.headerBorder}`, paddingTop: 8 }}>
          <SendToSemanticView blockPath={answer.path} t={t} />
        </div>
      ) : null}
    </div>
  );
}
