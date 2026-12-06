/**
 * APPROVE THE FORECAST RECIPE (advanced analytics Phase 2; the new answers, both versions since 4 Dec 2026).
 *
 * Under a forecast: the recipe a person approved (metric, grain, horizon, method, range) and who approved it, or
 * what changed since, and one action to approve this forecast's recipe. Approving never changes the forecast's
 * label: a forecast is never Certified (D4); its track record is what builds trust. Only answers that carry a
 * forecast analysis (`payload.analysis.program === 'forecast'`) show this: none do when the gate for the new
 * answers (`analysisAnswersEnabled`) is off for a test.
 */
import { useState } from 'react';
import type React from 'react';
import { api } from '../../api/client';
import type { Theme } from '../../themes/notebook-theme';
import { bylineDate, type AnalysisView, type ForecastRecipeView } from './analysis-line-view';
import { announceStoredAnswerChanged } from './stored-answer-event';

const GRAIN_ADVERB: Record<string, string> = { day: 'daily', week: 'weekly', month: 'monthly', quarter: 'quarterly', year: 'yearly' };

/** "monthly, 1 ahead, Holt-Winters (additive)". */
export function forecastRecipeWords(recipe: Pick<ForecastRecipeView, 'grain' | 'horizon' | 'method' | 'methodLabel'>): string {
  return `${GRAIN_ADVERB[recipe.grain] ?? recipe.grain}, ${recipe.horizon} ahead, ${recipe.methodLabel ?? recipe.method}`;
}

export function ForecastRecipeActions({ analysis, runId, metricLabel, t }: {
  analysis: AnalysisView;
  runId: string;
  metricLabel: string;
  t: Theme;
}): JSX.Element | null {
  // What this view's own click returned. Until then the forecast's own recipe is shown, and it follows the answer:
  // after a reload the page draws the saved chat, then refreshes the answer from the server (B3).
  const [recipeNow, setRecipeNow] = useState<ForecastRecipeView | undefined>();
  const recipe = recipeNow ?? analysis.forecastRecipe;
  const [approvedNow, setApprovedNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const forecast = analysis.forecast;
  if (!forecast) return null;

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.approveForecastRecipe(runId);
      setRecipeNow(result.recipe);
      setApprovedNow(true);
      announceStoredAnswerChanged(runId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const line: React.CSSProperties = { fontSize: 11.5, lineHeight: 1.5, color: t.textSecondary };
  const approveButton = (label: string) => (
    <button
      type="button"
      disabled={busy}
      onClick={() => { void approve(); }}
      style={{ fontSize: 11.5, fontWeight: 650, fontFamily: t.font, cursor: busy ? 'default' : 'pointer', borderRadius: 7, padding: '4px 10px', border: '1px solid var(--border-default)', background: 'var(--bg-2)', color: t.textPrimary }}
    >
      {busy ? 'Approving…' : label}
    </button>
  );
  return (
    <div role="group" aria-label="Approve this forecast recipe" data-testid="forecast-recipe-actions" style={{ display: 'grid', gap: 6, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--bg-1)' }}>
      {recipe?.state === 'approved' ? (
        <div style={line} data-testid="forecast-recipe-approved">
          Forecast recipe approved by {recipe.byName ?? recipe.by}{recipe.at ? `, ${bylineDate(recipe.at)}` : ''}: {metricLabel}, {forecastRecipeWords(recipe)}.
          {approvedNow ? ' The forecast keeps its forecast label; its track record builds as the months come in.' : ''}
        </div>
      ) : recipe?.state === 'changed' ? (
        <div style={{ ...line, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 11, fontWeight: 650, color: t.warning, border: `1px solid ${t.warning}40`, borderRadius: 999, padding: '1px 8px' }}>Changed since approved</span>
          <span>{recipe.changed ? `${recipe.changed.charAt(0).toUpperCase()}${recipe.changed.slice(1)}.` : `The approved recipe for ${metricLabel} was edited after it was approved.`}</span>
          {approveButton('Approve this recipe instead')}
        </div>
      ) : (
        <div style={{ ...line, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {approveButton('Approve this forecast recipe')}
          <span>{metricLabel}, {forecastRecipeWords({ grain: forecast.grain, horizon: forecast.horizon, method: forecast.method, methodLabel: forecast.methodLabel })}. The forecast keeps its forecast label.</span>
        </div>
      )}
      {error ? <div role="alert" style={{ ...line, color: t.error }}>{error}</div> : null}
    </div>
  );
}
