/**
 * WHAT AN ANSWER PROVES, AS THE PAGE READS IT (advanced analytics, Phase 1).
 *
 * The server decides the second label line from the method's own checks and
 * puts it on the answer (`payload.analysis`); the page never decides or
 * raises one. Only the ZLens app for Snowflake sends it, so a laptop's
 * answers have none and render exactly as before.
 *
 * The words come from the canonical vocabulary: a line whose id is not one of
 * the contract's is not shown.
 */
import { resolveAnalysisLine, type ResolvedAnalysisLine } from '@zlens/core/trust/analysis-lines';

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined);
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

export interface AnalysisCheckView {
  id: string;
  passed: boolean;
  required: boolean;
  text: string;
}

export interface AnalysisRecipeView {
  state: 'certified' | 'changed' | 'none';
  dimensions: Array<{ ref: string; label: string }>;
  by?: string;
  byName?: string;
  at?: string;
}

export interface AnalysisSignedView {
  by: string;
  byName?: string;
  at: string;
  /** The signer's own words. */
  reason?: string;
  figuresMatch: boolean;
}

export interface AnalysisView {
  /** The second line, with the canonical words and fixed sentence. */
  line?: ResolvedAnalysisLine;
  /** Why the answer has no second line. */
  withheld?: string;
  trust: 'certified' | 'governed' | 'ai_generated';
  checks: AnalysisCheckView[];
  spreadOut?: { dimensions: string[]; text: string };
  /** The dimensions the change was broken down by: what a recipe can approve. */
  dimensions: Array<{ ref: string; label: string }>;
  recipe?: AnalysisRecipeView;
  certifiedChecks: Array<{ id: string; passed: boolean; text: string }>;
  signedFinding?: AnalysisSignedView;
  /** The periods cannot be compared as they are: this leads, and no segments are listed. */
  periodsIncomplete?: { text: string };
  /** Two members that moved hard in opposite directions, per dimension. */
  offsetting: Array<{ dimension: string; text: string }>;
  /** Every member's own rate moved one way while the total moved the other. */
  paradox?: { dimension: string; text: string };
}

const refLabels = (value: unknown): Array<{ ref: string; label: string }> => (Array.isArray(value) ? value : [])
  .map(rec)
  .filter((item): item is Rec => Boolean(item && str(item.ref)))
  .map((item) => ({ ref: str(item.ref)!, label: str(item.label) ?? str(item.ref)! }));

export function recipeViewOf(value: unknown): AnalysisRecipeView | undefined {
  const recipe = rec(value);
  const state = str(recipe?.state);
  if (!recipe || (state !== 'certified' && state !== 'changed' && state !== 'none')) return undefined;
  return {
    state, dimensions: refLabels(recipe.dimensions),
    ...(str(recipe.by) ? { by: str(recipe.by) } : {}),
    ...(str(recipe.byName) ? { byName: str(recipe.byName) } : {}),
    ...(str(recipe.at) ? { at: str(recipe.at) } : {}),
  };
}

export function signedViewOf(value: unknown): AnalysisSignedView | undefined {
  const signed = rec(value);
  if (!signed || !str(signed.by) || !str(signed.at)) return undefined;
  return {
    by: str(signed.by)!, at: str(signed.at)!,
    ...(str(signed.byName) ? { byName: str(signed.byName) } : {}),
    ...(typeof signed.reason === 'string' && signed.reason.trim() ? { reason: signed.reason } : {}),
    figuresMatch: signed.figuresMatch !== false,
  };
}

/** "3 Dec 2026", the way a byline reads. */
export function bylineDate(iso: string | undefined): string {
  const at = iso ? new Date(iso) : undefined;
  return at && !Number.isNaN(at.getTime()) ? at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : iso ?? '';
}

/** "Reason added by DATA_LEAD, 3 Dec 2026", or "Signed by DATA_LEAD, 3 Dec 2026" without a reason. */
export function signedByline(signed: AnalysisSignedView): string {
  return `${signed.reason ? 'Reason added by' : 'Signed by'} ${signed.byName ?? signed.by}, ${bylineDate(signed.at)}`;
}

const TRUSTS = new Set(['certified', 'governed', 'ai_generated']);

/** The analysis an answer payload carries, or undefined (every answer outside the app for Snowflake). */
export function analysisOf(payload: unknown): AnalysisView | undefined {
  const analysis = rec(rec(payload)?.analysis);
  if (!analysis || analysis.version !== 1) return undefined;
  const lineRecord = rec(analysis.line);
  const line = lineRecord ? resolveAnalysisLine(lineRecord.id, str(lineRecord.sentence)) : undefined;
  const trust = str(analysis.trust);
  const spread = rec(analysis.spreadOut);
  const checks = (Array.isArray(analysis.checks) ? analysis.checks : [])
    .map(rec)
    .filter((check): check is Rec => Boolean(check && str(check.id) && str(check.text)))
    .map((check) => ({ id: str(check.id)!, passed: check.passed === true, required: check.required === true, text: str(check.text)! }));
  return {
    ...(line ? { line } : {}),
    ...(str(analysis.withheld) ? { withheld: str(analysis.withheld) } : {}),
    trust: trust && TRUSTS.has(trust) ? trust as AnalysisView['trust'] : 'ai_generated',
    checks,
    ...(spread && str(spread.text) ? {
      spreadOut: { dimensions: (Array.isArray(spread.dimensions) ? spread.dimensions : []).filter((item): item is string => typeof item === 'string'), text: str(spread.text)! },
    } : {}),
    dimensions: refLabels(analysis.dimensions),
    ...(recipeViewOf(analysis.recipe) ? { recipe: recipeViewOf(analysis.recipe) } : {}),
    certifiedChecks: (Array.isArray(analysis.certifiedChecks) ? analysis.certifiedChecks : [])
      .map(rec)
      .filter((check): check is Rec => Boolean(check && str(check.id) && str(check.text)))
      .map((check) => ({ id: str(check.id)!, passed: check.passed === true, text: str(check.text)! })),
    ...(signedViewOf(analysis.signedFinding) ? { signedFinding: signedViewOf(analysis.signedFinding) } : {}),
    ...(str(rec(analysis.periodsIncomplete)?.text) ? { periodsIncomplete: { text: str(rec(analysis.periodsIncomplete)?.text)! } } : {}),
    offsetting: (Array.isArray(analysis.offsetting) ? analysis.offsetting : [])
      .map(rec)
      .filter((item): item is Rec => Boolean(item && str(item.text)))
      .map((item) => ({ dimension: str(item.dimension) ?? '', text: str(item.text)! })),
    ...(str(rec(analysis.paradox)?.text) ? { paradox: { dimension: str(rec(analysis.paradox)?.dimension) ?? '', text: str(rec(analysis.paradox)?.text)! } } : {}),
  };
}

/** The analysis of a run: the first artifact that carries one. */
export function runAnalysisOf(run: { artifacts?: Array<{ payload?: unknown }> }): AnalysisView | undefined {
  for (const artifact of run.artifacts ?? []) {
    const analysis = analysisOf(artifact.payload);
    if (analysis) return analysis;
  }
  return undefined;
}

/** "Checked: Parts add up to the change exactly · August 2025 is complete · …", from the checks that passed. */
export function analysisCheckedLine(analysis: AnalysisView): string | undefined {
  const passed = analysis.checks.filter((check) => check.passed).map((check) => check.text.replace(/[.\s]+$/, ''));
  if (!passed.length) return undefined;
  return `Checked: ${passed.join(' · ')}.`;
}
