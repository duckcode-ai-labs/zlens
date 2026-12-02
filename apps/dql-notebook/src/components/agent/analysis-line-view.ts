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

export interface AnalysisView {
  /** The second line, with the canonical words and fixed sentence. */
  line?: ResolvedAnalysisLine;
  /** Why the answer has no second line. */
  withheld?: string;
  trust: 'certified' | 'governed' | 'ai_generated';
  checks: AnalysisCheckView[];
  spreadOut?: { dimensions: string[]; text: string };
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
