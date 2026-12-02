/**
 * AN INVESTIGATION AS A LABELED ANSWER (advanced analytics, Phase 1).
 *
 * Research measures where a change sits. This reads its finished report and
 * says, from the report's own checks only, what the answer proves: the
 * second label line ("Exact breakdown" and its fixed sentence), who vouches
 * for the figures, the checks behind both, and whether the change is spread
 * out with no segment standing out. No language model is asked anything here
 * and nothing here can raise a label.
 *
 * Only the ZLens app for Snowflake reads this (the host's `advancedAnalytics`
 * switch). The investigation itself is unchanged.
 */
import { ANALYSIS_LINES } from '@zlens/core';
import { absDecimal, compareDecimal, multiplyDecimal, parseExactDecimal, type ExactDecimal } from '../../analytical-execution-graph.js';
import type { InvestigationReportV1 } from './types.js';

/** The line's id, words and fixed sentence, from the canonical vocabulary (`@zlens/core`, trust/analysis-lines). */
export const EXACT_BREAKDOWN_LINE = {
  id: 'exact_breakdown' as const,
  words: ANALYSIS_LINES.exact_breakdown.words,
  sentence: ANALYSIS_LINES.exact_breakdown.sentence!,
};

/**
 * Parts "add up exactly" when what the members leave out is no more than this
 * fraction of the change (or of the prior total, when larger): room for the
 * last digits of floating-point sums, never for rows lost or counted twice.
 */
export const EXACT_RESIDUAL_FRACTION = '0.000000001';

/** The first-class result when every breakdown spreads the change in line with each member's size. */
export const SPREAD_OUT_SENTENCE = 'The change is spread out: no segment stands out.';

export type BreakdownCheckId = 'adds_up' | 'periods_complete' | 'year_earlier';

export interface BreakdownCheckV1 {
  id: BreakdownCheckId;
  passed: boolean;
  /** A required check must pass for the line to show; the others inform. */
  required: boolean;
  text: string;
}

export interface BreakdownAnswerV1 {
  version: 1;
  /** The second line, only when every required check passed. */
  line?: { id: 'exact_breakdown'; words: string; sentence: string };
  /** Why there is no second line, in plain words. */
  withheld?: string;
  /**
   * Who vouches for the figures, from the tiers the queries ran on: governed
   * definitions (From Metrics) or SQL the AI wrote (AI-generated). Certified
   * needs an approved recipe on top (Phase 1, PR C).
   */
  trust: 'governed' | 'ai_generated';
  checks: BreakdownCheckV1[];
  /** The change is spread out: every breakdown measured spread it in line with each member's size. */
  spreadOut?: { dimensions: string[]; text: string };
}

const listWords = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const decimal = (text: string | undefined): ExactDecimal | undefined => (text === undefined ? undefined : parseExactDecimal(text));
const larger = (left: ExactDecimal, right: ExactDecimal) => (compareDecimal(left, right) >= 0 ? left : right);
const signedPercent = (value: string) => `${Number(value) > 0 ? '+' : ''}${Number(value).toFixed(1)}%`;
const INCOMPLETE_CAVEATS = new Set(['partial_period', 'coverage_gap', 'freshness_unknown']);

/** Whether every figure came from governed definitions (a certified saved query, the semantic layer, governed joins). */
export function breakdownFiguresGoverned(report: InvestigationReportV1): boolean {
  const answered = report.queries.filter((query) => query.outcome === 'answered');
  return report.frame.lane === 'governed'
    && answered.length > 0
    && answered.every((query) => query.tier !== undefined && query.tier !== 'exploratory' && query.trust !== 'review_required');
}

/** Whether a breakdown's members add up to the change exactly (see EXACT_RESIDUAL_FRACTION). */
export function breakdownAddsUpExactly(report: InvestigationReportV1, residual: string | undefined): boolean {
  const left = decimal(residual);
  if (!left || left.coefficient === 0n) return true;
  const change = decimal(report.headline.delta?.value);
  const prior = decimal(report.headline.prior?.value);
  if (!change || !prior) return false;
  const allowed = multiplyDecimal(decimal(EXACT_RESIDUAL_FRACTION)!, larger(absDecimal(change), absDecimal(prior)));
  return compareDecimal(absDecimal(left), allowed) <= 0;
}

/**
 * What an answered investigation proves. Undefined when it measured nothing
 * (no data, stopped before the headline): the report's own text stands.
 */
export function breakdownAnswer(report: InvestigationReportV1): BreakdownAnswerV1 | undefined {
  if (report.status !== 'answered' || !report.headline.current || !report.headline.prior || !report.headline.delta) return undefined;
  const { current: currentWindow, prior: priorWindow } = report.frame.windows;
  const trust = breakdownFiguresGoverned(report) ? 'governed' : 'ai_generated';
  const material = report.headline.verdict === 'change' || report.headline.verdict === 'seasonal';
  const checks: BreakdownCheckV1[] = [];

  // Parts add up to the total.
  const breakdowns = report.breakdowns ?? [];
  const additive = breakdowns.filter((entry) => entry.reconciles !== undefined);
  const notExact = additive.filter((entry) => entry.reconciles === false || !breakdownAddsUpExactly(report, entry.residual));
  const nonAdditive = breakdowns.filter((entry) => entry.reconciles === undefined);
  const name = (entry: (typeof breakdowns)[number]) => (entry.within ? `${entry.dimension.label} within ${entry.within.member}` : entry.dimension.label);
  let withheld: string | undefined;
  if (!material) {
    withheld = `${report.frame.metric.label.charAt(0).toUpperCase()}${report.frame.metric.label.slice(1)} did not change enough to break the change down.`;
  } else if (!breakdowns.length && !report.mixRate) {
    withheld = 'No breakdown of the change could be measured.';
  } else if (nonAdditive.length && !report.mixRate) {
    withheld = `${report.frame.metric.label.charAt(0).toUpperCase()}${report.frame.metric.label.slice(1)} does not add up across members, so no breakdown can add up to the change.`;
    checks.push({ id: 'adds_up', passed: false, required: true, text: withheld });
  } else if (notExact.length) {
    const text = `By ${listWords(notExact.map(name))}, the parts do not add up to the change exactly.`;
    withheld = text;
    checks.push({ id: 'adds_up', passed: false, required: true, text });
  } else {
    const parts = additive.length + (report.mixRate ? 1 : 0);
    checks.push({
      id: 'adds_up', passed: true, required: true,
      text: report.mixRate && !additive.length
        ? 'Mix and rate add up to the change exactly.'
        : `Parts add up to the change exactly (${parts} breakdown${parts === 1 ? '' : 's'}).`,
    });
  }

  // Both periods complete.
  if (material) {
    const incomplete = report.caveats.filter((caveat) => INCOMPLETE_CAVEATS.has(caveat.code));
    if (incomplete.length) {
      const text = incomplete.map((caveat) => caveat.text).join(' ');
      checks.push({ id: 'periods_complete', passed: false, required: true, text });
      withheld ??= `${currentWindow.label} and ${priorWindow.label} cannot be compared exactly: ${incomplete[0]!.text.charAt(0).toLowerCase()}${incomplete[0]!.text.slice(1)}`;
    } else {
      const observed = report.frame.observedThrough && report.frame.observedThrough >= currentWindow.end;
      checks.push({
        id: 'periods_complete', passed: true, required: true,
        text: observed ? `${currentWindow.label} is complete.` : `Neither ${currentWindow.label} nor ${priorWindow.label} was found incomplete.`,
      });
    }
  }

  // The same change a year earlier (informs; never required).
  const seasonality = report.seasonality;
  if (material && seasonality?.yearAgoPct !== undefined) {
    checks.push({
      id: 'year_earlier', passed: true, required: false,
      text: seasonality.seasonal
        ? `The same change happened a year earlier (${signedPercent(seasonality.yearAgoPct)}).`
        : `The same periods a year earlier moved ${signedPercent(seasonality.yearAgoPct)}.`,
    });
  }

  // Spread out: a first-class result, not an empty list of where.
  const topLevel = breakdowns.filter((entry) => !entry.within);
  const anyDriver = report.drivers.some((driver) => driver.role === 'driver');
  const spreadOut = material && topLevel.length > 0 && !anyDriver && topLevel.every((entry) => entry.verdict === 'ruled_out')
    ? (() => {
      const dimensions = topLevel.map((entry) => entry.dimension.label);
      return { dimensions, text: SPREAD_OUT_SENTENCE };
    })()
    : undefined;

  const required = checks.filter((check) => check.required);
  const proven = material && !withheld && required.length > 0 && required.every((check) => check.passed);
  return {
    version: 1,
    ...(proven ? { line: { ...EXACT_BREAKDOWN_LINE } } : {}),
    ...(!proven && withheld ? { withheld } : {}),
    trust,
    checks,
    ...(spreadOut ? { spreadOut } : {}),
  };
}

/**
 * The answer's words with what it proves: the headline, then the spread-out
 * result when there is one, the rest of the text, and the line's fixed
 * sentence last. The text is the report's own (or a verified narration); no
 * new figure is added.
 */
export function breakdownAnswerText(text: string, analysis: BreakdownAnswerV1 | undefined): string {
  if (!analysis) return text;
  const split = text.indexOf('\n\n');
  const head = split >= 0 ? text.slice(0, split) : text;
  const rest = split >= 0 ? text.slice(split) : '';
  const parts = [head, ...(analysis.spreadOut ? [`\n\n${analysis.spreadOut.text}`] : []), rest, ...(analysis.line ? [`\n\n${analysis.line.sentence}`] : [])];
  return parts.join('');
}
