/**
 * APPROVE THE RECIPE, SIGN THE FINDING (advanced analytics; the new answers, both versions since 4 Dec 2026).
 *
 * Under a breakdown answer: whether it is Certified and why not, the breakdown recipe and who approved it, and the
 * finding a person signed with their reason. Two actions, each one click to open and one to confirm. The server
 * decides everything shown here and records who did what; the reason is the person's own words, shown as written.
 * Only answers that carry an analysis (`payload.analysis`) show this: none do when the gate for the new answers
 * (`analysisAnswersEnabled`) is off for a test.
 */
import { useState } from 'react';
import type React from 'react';
import { api } from '../../api/client';
import type { Theme } from '../../themes/notebook-theme';
import { bylineDate, signedByline, type AnalysisRecipeView, type AnalysisSignedView, type AnalysisView } from './analysis-line-view';
import { announceStoredAnswerChanged } from './stored-answer-event';

const button = (t: Theme, primary = false): React.CSSProperties => ({
  fontSize: 11.5, fontWeight: 650, fontFamily: t.font, cursor: 'pointer', borderRadius: 7, padding: '4px 10px',
  border: primary ? '1px solid var(--accent)' : '1px solid var(--border-default)',
  background: primary ? 'var(--accent)' : 'var(--bg-2)', color: primary ? 'var(--accent-fg)' : t.textPrimary,
});

/** The reasons an answer is not Certified yet. A recipe approved here answers its own; the next answer says the rest. */
export function reasonsNotCertified(checks: AnalysisView['certifiedChecks'], approvedHere: boolean): AnalysisView['certifiedChecks'] {
  return checks.filter((check) => !check.passed && !(approvedHere && check.id === 'recipe_approved'));
}

export function BreakdownTrustActions({ analysis, runId, metricLabel, t }: {
  analysis: AnalysisView;
  /** The stored answer the actions apply to. */
  runId: string;
  metricLabel: string;
  t: Theme;
}): JSX.Element {
  // What this view's own clicks returned. Until then the answer's own recipe and signature are shown, and they follow
  // the answer: after a reload the page draws the saved chat, then refreshes the answer from the server (B3).
  const [recipeNow, setRecipeNow] = useState<AnalysisRecipeView | undefined>();
  const [signedNow, setSignedNow] = useState<AnalysisSignedView | undefined>();
  const recipe = recipeNow ?? analysis.recipe;
  const signed = signedNow ?? analysis.signedFinding;
  const [open, setOpen] = useState<'recipe' | 'sign' | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(analysis.dimensions.map((dimension) => dimension.ref)));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvedNow, setApprovedNow] = useState(false);
  // Approved from this answer, now or before a reload: the stored answer keeps the approval (B3).
  const approvedHere = approvedNow || recipe?.approvedHere === true;
  const failing = reasonsNotCertified(analysis.certifiedChecks, approvedHere);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.certifyBreakdownRecipe(runId, [...chosen]);
      setRecipeNow(result.recipe);
      setApprovedNow(true);
      setOpen(null);
      announceStoredAnswerChanged(runId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const sign = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.signAnalysisFinding(runId, reason);
      setSignedNow(result.signedFinding);
      setOpen(null);
      announceStoredAnswerChanged(runId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const line: React.CSSProperties = { fontSize: 11.5, lineHeight: 1.5, color: t.textSecondary };
  return (
    <div role="group" aria-label="Approve or sign this breakdown" data-testid="breakdown-trust-actions" style={{ display: 'grid', gap: 8, padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--bg-1)' }}>
      {analysis.trust === 'certified' ? (
        <div style={{ ...line, color: t.textPrimary }}>
          <span style={{ fontWeight: 650 }}>Certified breakdown. </span>
          {analysis.certifiedChecks.map((check) => check.text).join(' ')}
        </div>
      ) : failing.length ? (
        <div style={line}>
          <span style={{ fontWeight: 650 }}>Not Certified yet: </span>
          {failing.map((check) => check.text).join(' ')}
        </div>
      ) : null}

      {/* The recipe: metric, dimensions, comparison. A Certified answer's reasons already name who approved it. */}
      {recipe?.state === 'certified' && analysis.trust === 'certified' && !approvedHere ? null : recipe?.state === 'certified' ? (
        <div style={line} data-testid="breakdown-recipe-approved">
          Recipe approved by {recipe.byName ?? recipe.by}{recipe.at ? `, ${bylineDate(recipe.at)}` : ''}: {metricLabel} by {recipe.dimensions.map((dimension) => dimension.label).join(', ')}, compared with the period before and a year earlier.
          {approvedHere ? ` The next answer about ${metricLabel} uses this recipe.` : ''}
        </div>
      ) : recipe?.state === 'changed' ? (
        <div style={{ ...line, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 11, fontWeight: 650, color: t.warning, border: `1px solid ${t.warning}40`, borderRadius: 999, padding: '1px 8px' }}>Changed since certified</span>
          <span>The approved recipe for {metricLabel} was edited after it was approved.</span>
          {open !== 'recipe' && analysis.dimensions.length ? <button type="button" onClick={() => setOpen('recipe')} style={button(t)}>Approve again</button> : null}
        </div>
      ) : analysis.dimensions.length && open !== 'recipe' ? (
        <div><button type="button" onClick={() => setOpen('recipe')} style={button(t)}>Approve this breakdown recipe</button></div>
      ) : null}
      {open === 'recipe' ? (
        <div style={{ display: 'grid', gap: 6 }}>
          <span style={{ ...line, color: t.textPrimary }}>Break down {metricLabel} by:</span>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {analysis.dimensions.map((dimension) => (
              <label key={dimension.ref} style={{ ...line, display: 'inline-flex', gap: 5, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={chosen.has(dimension.ref)}
                  onChange={(event) => {
                    const next = new Set(chosen);
                    if (event.target.checked) next.add(dimension.ref); else next.delete(dimension.ref);
                    setChosen(next);
                  }}
                />
                {dimension.label}
              </label>
            ))}
          </div>
          <span style={line}>Compared with the period before and the same period a year earlier.</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" disabled={busy || chosen.size === 0} onClick={() => void approve()} style={button(t, true)}>Approve</button>
            <button type="button" disabled={busy} onClick={() => setOpen(null)} style={button(t)}>Cancel</button>
          </div>
        </div>
      ) : null}

      {/* One finding, signed with the reason in the person's own words. */}
      {signed ? (
        <div style={line} data-testid="breakdown-signed-finding">
          <span style={{ fontWeight: 650 }}>{signedByline(signed)}</span>
          {signed.reason ? <>: <q>{signed.reason}</q></> : '.'}
          {signed.figuresMatch ? null : ' The figures have changed since it was signed.'}
        </div>
      ) : open !== 'sign' ? (
        <div><button type="button" onClick={() => setOpen('sign')} style={button(t)}>Sign this finding</button></div>
      ) : null}
      {open === 'sign' ? (
        <div style={{ display: 'grid', gap: 6 }}>
          <label style={{ ...line, display: 'grid', gap: 4 }}>
            The reason, in your own words (optional)
            <textarea
              value={reason}
              maxLength={600}
              rows={2}
              placeholder="We lost the Acme renewal."
              onChange={(event) => setReason(event.target.value)}
              style={{ fontFamily: t.font, fontSize: 12, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border-default)', background: 'var(--bg-0)', color: t.textPrimary, resize: 'vertical' }}
            />
          </label>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" disabled={busy} onClick={() => void sign()} style={button(t, true)}>Sign</button>
            <button type="button" disabled={busy} onClick={() => setOpen(null)} style={button(t)}>Cancel</button>
          </div>
        </div>
      ) : null}

      {error ? <div role="alert" style={{ ...line, color: t.error }}>{error}</div> : null}
    </div>
  );
}
