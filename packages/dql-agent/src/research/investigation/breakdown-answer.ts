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
 * Only a host with the new answers on reads this (the host's `advancedAnalytics`
 * option). The investigation itself is unchanged.
 */
import { ANALYSIS_LINES } from '@zlens/core';
import { absDecimal, addDecimal, compareDecimal, multiplyDecimal, parseExactDecimal, subtractDecimal, type ExactDecimal } from '../../analytical-execution-graph.js';
import { bucketDayOf, decimalOf } from './intents.js';
import type { InvestigationQueryV1, InvestigationReportV1 } from './types.js';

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
   * only when all three of `certifiedBreakdownChecks` pass.
   */
  trust: 'certified' | 'governed' | 'ai_generated';
  checks: BreakdownCheckV1[];
  /** The change is spread out: every breakdown measured spread it in line with each member's size. */
  spreadOut?: { dimensions: string[]; text: string };
  /** The dimensions the change was broken down by (not the drills): what a recipe can approve. */
  dimensions?: Array<{ ref: string; label: string }>;
  /** The breakdown recipe for this metric and where it stands; set by the host. */
  recipe?: BreakdownRecipeStatusV1;
  /** The three conditions for Certified, each with its reason; set by the host. */
  certifiedChecks?: CertifiedBreakdownCheckV1[];
  /** The finding a person signed for the same metric and periods; set by the host. */
  signedFinding?: SignedFindingStatusV1;
  /**
   * The periods cannot be compared as they are (one has far fewer days of data, or is not over): this leads the
   * answer and replaces the list of segments, which would only show where the missing days are.
   */
  periodsIncomplete?: { text: string };
  /** Two members that moved hard in opposite directions while the total moved less than either. */
  offsetting?: Array<{ dimension: string; rising: string; falling: string; text: string }>;
  /** Every member's own rate moved one way while the total moved the other. */
  paradox?: { dimension: string; text: string };
}

/** What a breakdown is compared with: the period before, and the same change a year earlier. */
export const BREAKDOWN_COMPARISON = 'previous_period_and_year_earlier';

/** An approved (or once approved) breakdown recipe, as the host read it. */
export interface BreakdownRecipeRefV1 {
  metricRef: string;
  dimensions: Array<{ ref: string; label: string }>;
  compare: string;
  /** `certified`: approved and unchanged; `changed`: edited since it was approved. */
  state: 'certified' | 'changed' | 'uncertified';
  certifiedBy?: string;
  certifiedByName?: string;
  certifiedAt?: string;
}

export interface BreakdownRecipeStatusV1 {
  state: 'certified' | 'changed' | 'none';
  dimensions: Array<{ ref: string; label: string }>;
  by?: string;
  byName?: string;
  at?: string;
  /**
   * The recipe was approved from this answer. The stored answer keeps the approval, so a reload shows what the click
   * showed (test 1, B3); its own breakdown may name more dimensions than the recipe kept.
   */
  approvedHere?: true;
}

export interface SignedFindingStatusV1 {
  by: string;
  byName?: string;
  at: string;
  /** The signer's own words, exactly as they wrote them. */
  reason?: string;
  /** The figures signed are the figures measured now. */
  figuresMatch: boolean;
}

export type CertifiedBreakdownCheckId = 'certified_number' | 'adds_up_to_certified' | 'recipe_approved';

export interface CertifiedBreakdownCheckV1 {
  id: CertifiedBreakdownCheckId;
  passed: boolean;
  text: string;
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

  let periodsIncomplete: BreakdownAnswerV1['periodsIncomplete'];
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
      periodsIncomplete = { text: `${currentWindow.label} and ${priorWindow.label} cannot be compared as they are. ${text}` };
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

  const dimensions = [...new Map(topLevel.map((entry) => [entry.dimension.ref, { ref: entry.dimension.ref, label: entry.dimension.label }])).values()];
  const required = checks.filter((check) => check.required);
  const proven = material && !withheld && required.length > 0 && required.every((check) => check.passed);
  return {
    version: 1,
    ...(proven ? { line: { ...EXACT_BREAKDOWN_LINE } } : {}),
    ...(!proven && withheld ? { withheld } : {}),
    trust,
    checks,
    ...(spreadOut && !periodsIncomplete ? { spreadOut } : {}),
    ...(dimensions.length ? { dimensions } : {}),
    ...(periodsIncomplete ? { periodsIncomplete } : {}),
    ...(report.offsetting?.length && !periodsIncomplete ? {
      offsetting: report.offsetting.map((entry) => ({ dimension: entry.dimension.label, rising: entry.rising.label, falling: entry.falling.label, text: entry.text })),
    } : {}),
    ...(report.paradox && !periodsIncomplete ? { paradox: { dimension: report.paradox.dimension.label, text: report.paradox.text } } : {}),
  };
}

/**
 * The answer when the periods cannot be compared as they are: that comes first, then the measured figures, and no
 * segments (they would show where the missing days are, not where a change is). Other notes follow.
 */
export function incompletePeriodAnswerText(report: InvestigationReportV1, analysis: BreakdownAnswerV1): string {
  if (!analysis.periodsIncomplete) return report.text;
  const incomplete = new Set(report.caveats.filter((caveat) => INCOMPLETE_CAVEATS.has(caveat.code)).map((caveat) => caveat.text));
  const notes = [...report.frame.notes, ...report.caveats.filter((caveat) => !incomplete.has(caveat.text)).map((caveat) => caveat.text)];
  return [analysis.periodsIncomplete.text, `Measured as they are: ${report.headline.text}`, ...(notes.length ? [notes.join(' ')] : [])].join('\n\n');
}

const withinExact = (left: ExactDecimal, right: ExactDecimal, scale: ExactDecimal) => {
  const allowed = multiplyDecimal(decimal(EXACT_RESIDUAL_FRACTION)!, absDecimal(scale));
  return compareDecimal(absDecimal(subtractDecimal(left, right)), allowed) <= 0;
};

/**
 * A breakdown's own totals for the two periods, summed from the rows its
 * queries returned (kept on the report). Undefined when that cannot be done
 * exactly: a result that was cut, or a column that cannot be told apart.
 */
export function breakdownPeriodTotals(report: InvestigationReportV1, entry: Pick<NonNullable<InvestigationReportV1['breakdowns']>[number], 'dimension'>): { current: ExactDecimal; prior: ExactDecimal } | undefined {
  const { frame } = report;
  const { current: currentWindow, prior: priorWindow } = frame.windows;
  // Found by what they group by, not by id: breakdowns that run at the same time can share a query id.
  const queries = report.queries.filter((query): query is InvestigationQueryV1 => query.purpose === 'contribution'
    && query.outcome === 'answered' && Boolean(query.result)
    && query.intent.groupBy.some((group) => group.ref === entry.dimension.ref && group.role !== 'time'));
  if (!queries.length || frame.metric.ratio) return undefined;
  let current: ExactDecimal = { coefficient: 0n, scale: 0 };
  let prior: ExactDecimal = { coefficient: 0n, scale: 0 };
  const leaf = (ref: string) => ref.split(/[:.]/).pop()!.toLowerCase();
  for (const query of queries) {
    const result = query.result!;
    if (result.truncated || result.rowCount > result.rows.length) return undefined;
    const metas = result.columnsMeta ?? [];
    const dimension = metas.find((meta) => meta.ref === entry.dimension.ref)?.name ?? result.columns.find((column) => column.toLowerCase() === leaf(entry.dimension.ref));
    const periodRef = frame.periodAxis?.ref ?? frame.timeRef;
    const time = metas.find((meta) => meta.ref === periodRef)?.name ?? (frame.periodAxis ? undefined : metas.find((meta) => meta.kind === 'date')?.name);
    const rest = result.columns.filter((column) => column !== dimension && column !== time);
    const value = metas.find((meta) => meta.ref === frame.metric.ref)?.name ?? (rest.length === 1 ? rest[0] : undefined);
    if (!dimension || !value) return undefined;
    // Without a period column, the query's own window says which period its rows are.
    const window = query.intent.time?.window;
    const whole = !time ? (window?.start === currentWindow.start && window?.end === currentWindow.end ? 'current' : window?.start === priorWindow.start && window?.end === priorWindow.end ? 'prior' : undefined) : undefined;
    if (!time && !whole) return undefined;
    for (const row of result.rows) {
      let place: 'current' | 'prior' | undefined = whole;
      if (time && frame.periodAxis) {
        const period = Number(row[time]);
        place = period === Number(currentWindow.start) ? 'current' : period === Number(priorWindow.start) ? 'prior' : undefined;
      } else if (time) {
        const day = bucketDayOf(row[time]);
        place = day !== undefined && day >= currentWindow.start && day < currentWindow.end ? 'current'
          : day !== undefined && day >= priorWindow.start && day < priorWindow.end ? 'prior' : undefined;
      }
      if (!place) continue;
      const amount = decimalOf(row[value]);
      if (amount === undefined) continue;
      if (place === 'current') current = addDecimal(current, amount);
      else prior = addDecimal(prior, amount);
    }
  }
  return { current, prior };
}

/** A time zone the reader's page named ("America/Chicago"), when it is a real one; anything else is no zone. */
export function readerTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return undefined;
  try { return new Intl.DateTimeFormat('en-GB', { timeZone: value.trim() }).resolvedOptions().timeZone; } catch { return undefined; }
}

/**
 * "5 Dec 2026" on the reader's calendar: in their zone when the request named it, else in the host's own. UTC put an
 * approval made at 18:03 on 5 Dec in Chicago on 6 Dec (test 1, B4).
 */
export function dayWords(iso: string | undefined, timeZone?: string): string | undefined {
  const at = iso ? new Date(iso) : undefined;
  if (!at || Number.isNaN(at.getTime())) return undefined;
  const zone = readerTimeZone(timeZone);
  return at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', ...(zone ? { timeZone: zone } : {}) });
}

/**
 * WHEN A BREAKDOWN MAY SAY CERTIFIED (decision D3): all three, each checked
 * here from the report and the recipe a person approved, never by a model.
 * 1. The number explained is a certified number: a certified saved query
 *    answered every headline query.
 * 2. The parts add up to that certified total exactly: the line is "Exact
 *    breakdown", and each breakdown's own rows sum to the certified figure in
 *    both periods.
 * 3. A named person approved the recipe: this metric, these dimensions, this
 *    comparison, unchanged since it was approved.
 */
/**
 * Whether the investigation explains the number a certified answer gave: in
 * that answer's rows, the current period's value and the prior period's value
 * are exactly the investigation's figures, in the same column. The answer is
 * the stored run the investigation started from, read by the host.
 */
export function matchesCertifiedAnswer(report: InvestigationReportV1, certified: { columns: string[]; rows: Array<Record<string, unknown>>; columnsMeta?: Array<{ name: string; kind?: string }> }): string | undefined {
  const current = decimal(report.headline.current?.value);
  const prior = decimal(report.headline.prior?.value);
  if (!current || !prior || report.frame.periodAxis) return undefined;
  const { current: currentWindow, prior: priorWindow } = report.frame.windows;
  const dated = certified.columns.filter((column) => certified.columnsMeta?.find((meta) => meta.name === column)?.kind === 'date'
    || certified.rows.some((row) => bucketDayOf(row[column]) !== undefined && typeof row[column] !== 'number'));
  for (const time of dated) {
    const rowAt = (start: string) => certified.rows.filter((row) => bucketDayOf(row[time]) === start);
    const now = rowAt(currentWindow.start);
    const before = rowAt(priorWindow.start);
    if (now.length !== 1 || before.length !== 1) continue;
    for (const column of certified.columns.filter((name) => name !== time)) {
      const a = decimalOf(now[0]![column]);
      const b = decimalOf(before[0]![column]);
      if (a && b && withinExact(a, current, current) && withinExact(b, prior, prior)) return column;
    }
  }
  return undefined;
}

export function certifiedBreakdownChecks(report: InvestigationReportV1, analysis: BreakdownAnswerV1, recipe: BreakdownRecipeRefV1 | undefined, certifiedSource?: { name: string; column: string }, options: { timeZone?: string } = {}): { certified: boolean; checks: CertifiedBreakdownCheckV1[] } {
  const metric = report.frame.metric.label;
  const Metric = `${metric.charAt(0).toUpperCase()}${metric.slice(1)}`;
  const headlines = report.queries.filter((query) => query.purpose === 'headline' && query.outcome === 'answered');
  const answeredCertified = headlines.length > 0 && headlines.every((query) => query.tier === 'certified' && query.trust === 'certified');
  const certifiedNumber = answeredCertified || Boolean(certifiedSource);
  const { current: currentWindow, prior: priorWindow } = report.frame.windows;
  const checks: CertifiedBreakdownCheckV1[] = [{
    id: 'certified_number', passed: certifiedNumber,
    text: answeredCertified
      ? `${Metric} comes from a certified saved query.`
      : certifiedSource
        ? `${Metric} for ${currentWindow.label} and ${priorWindow.label} is exactly the certified saved query ${certifiedSource.name} (${certifiedSource.column}).`
        : `${Metric} is not a certified number here: no certified saved query gives it for these periods.`,
  }];

  const current = decimal(report.headline.current?.value);
  const prior = decimal(report.headline.prior?.value);
  const topLevel = (report.breakdowns ?? []).filter((entry) => !entry.within && entry.reconciles !== undefined);
  let addsUp = Boolean(analysis.line) && topLevel.length > 0 && current !== undefined && prior !== undefined;
  let addsUpWhy = !analysis.line ? `It is not an exact breakdown.${analysis.withheld ? ` ${analysis.withheld}` : ''}` : !topLevel.length ? 'No breakdown adds up to a total: the metric has no parts that sum.' : '';
  if (addsUp) {
    for (const entry of topLevel) {
      const totals = breakdownPeriodTotals(report, entry);
      if (!totals) { addsUp = false; addsUpWhy = `By ${entry.dimension.label}, the parts could not be summed exactly to check them against the certified total.`; break; }
      if (!withinExact(totals.current, current!, current!) || !withinExact(totals.prior, prior!, prior!)) {
        addsUp = false; addsUpWhy = `By ${entry.dimension.label}, the parts do not add up to the certified total exactly.`; break;
      }
    }
  }
  checks.push({ id: 'adds_up_to_certified', passed: addsUp, text: addsUp ? `Every breakdown's parts add up to the ${certifiedNumber ? 'certified ' : ''}total exactly, in both periods.` : addsUpWhy.replace('the certified total', certifiedNumber ? 'the certified total' : 'the total') });

  const analysed = analysis.dimensions ?? [];
  const recipeRefs = new Set(recipe?.dimensions.map((dimension) => dimension.ref) ?? []);
  const sameRecipe = Boolean(recipe && recipe.metricRef === report.frame.metric.ref && recipe.compare === BREAKDOWN_COMPARISON);
  const covered = analysed.length > 0 && analysed.every((dimension) => recipeRefs.has(dimension.ref));
  const approved = sameRecipe && recipe!.state === 'certified' && covered;
  const by = recipe?.certifiedByName ?? recipe?.certifiedBy;
  checks.push({
    id: 'recipe_approved', passed: approved,
    text: approved
      ? `${by ?? 'A named person'} approved the recipe${dayWords(recipe!.certifiedAt, options.timeZone) ? ` on ${dayWords(recipe!.certifiedAt, options.timeZone)}` : ''}: ${metric} by ${recipe!.dimensions.map((dimension) => dimension.label).join(', ')}, compared with the period before and a year earlier.`
      : !recipe || !sameRecipe ? `No one has approved a breakdown recipe for ${metric} yet.`
      : recipe.state !== 'certified' ? `The approved recipe for ${metric} was changed after it was approved.`
      : 'This breakdown used a dimension the approved recipe does not name.',
  });
  return { certified: checks.every((check) => check.passed), checks };
}

/** The recipe's status, as an answer shows it. */
export function breakdownRecipeStatus(analysis: BreakdownAnswerV1, recipe: BreakdownRecipeRefV1 | undefined): BreakdownRecipeStatusV1 {
  if (!recipe) return { state: 'none', dimensions: analysis.dimensions ?? [] };
  return {
    state: recipe.state === 'certified' ? 'certified' : recipe.state === 'changed' ? 'changed' : 'none',
    dimensions: recipe.state === 'uncertified' ? analysis.dimensions ?? [] : recipe.dimensions,
    ...(recipe.certifiedBy ? { by: recipe.certifiedBy } : {}),
    ...(recipe.certifiedByName ? { byName: recipe.certifiedByName } : {}),
    ...(recipe.certifiedAt ? { at: recipe.certifiedAt } : {}),
  };
}

/**
 * The signed finding's line: "Reason added by <name>, <date>: “…”", or "Signed
 * by <name>, <date>." without a reason. The reason is the signer's own words,
 * quoted exactly; a model never writes or edits it.
 */
export function signedFindingLine(signed: SignedFindingStatusV1, timeZone?: string): string {
  const name = signed.byName ?? signed.by;
  const when = dayWords(signed.at, timeZone) ?? signed.at;
  const line = signed.reason ? `Reason added by ${name}, ${when}: “${signed.reason}”` : `Signed by ${name}, ${when}.`;
  return signed.figuresMatch ? line : `${line} The figures have changed since it was signed.`;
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
