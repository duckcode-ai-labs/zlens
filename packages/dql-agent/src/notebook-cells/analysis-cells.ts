/**
 * NOTEBOOK BREAKDOWN AND FORECAST CELLS: FROM STATEMENT ROWS TO A LABELED
 * RESULT (advanced analytics, the ZLens app for Snowflake only).
 *
 * The notebook runs a cell's statements (`@zlens/notebook` analysis-cells)
 * and hands their rows here. The breakdown uses the same exact-decimal
 * arithmetic as Research and the App driver tile (`contributionTable`,
 * `mixRateSplit`); the forecast is the forecast tile's fold over the forecast
 * engine (`foldForecastTile`). No language model is asked anything: every
 * number is a query result or plain arithmetic on one, the checks choose the
 * second label line, and the words are built from the computed figures with
 * the breakdown verbs ("accounts for"), never a cause.
 *
 * The host calls this only with its `advancedAnalytics` switch on.
 */
import { ANALYSIS_LINES, breakdownWordingAllowed, formatNumber, type ForecastTileAnswered, type ForecastTileRefused, type SeriesTileGrain, type SeriesTileUnit } from '@zlens/core';
import {
  absDecimal, compareDecimal, divideDecimal, formatDecimal, multiplyDecimal, parseExactDecimal, percentChange, subtractDecimal, sumDecimals,
  type ExactDecimal,
} from '../analytical-execution-graph.js';
import { contributionTable, memberKey, memberLabel, mixRateSplit, type ContributionMemberInput, type RatioMemberInput } from '../research/investigation/contribution.js';
import { EXACT_RESIDUAL_FRACTION } from '../research/investigation/breakdown-answer.js';
import { foldForecastTile, FORECAST_PERIOD_ALIAS, FORECAST_VALUE_ALIAS, type ForecastTilePlan } from '../datasets/forecast-tiles.js';

type Rows = Array<Record<string, unknown>>;

export interface AnalysisCellPeriodV1 { start: string; end: string; label: string }

/** The periods a breakdown compares, as `@zlens/notebook` plans them. */
export interface BreakdownCellPeriodsV1 {
  grain: SeriesTileGrain;
  comparisonKind: 'previous_period' | 'year_earlier';
  current: AnalysisCellPeriodV1;
  comparison: AnalysisCellPeriodV1;
  yearEarlier?: { current: AnalysisCellPeriodV1; comparison: AnalysisCellPeriodV1 };
}

export interface BreakdownCellMeasureV1 {
  label: string;
  /** `rate` is a sum over a sum; `sum` and `count` add up across segments. */
  kind: 'sum' | 'count' | 'rate';
  unit?: SeriesTileUnit;
}

export interface BreakdownCellSegmentV1 {
  label: string;
  /** The segment's own value, so a reader can filter on it exactly (absent for an empty value). */
  value?: string | number | boolean;
  /** Exact decimals as text. A rate's `current`/`prior`/`delta` are its rates. */
  current?: string;
  prior?: string;
  delta?: string;
  /** Signed part of the whole change, 0..1 (additive measures only). */
  share?: string;
  /** Rate: the segment's part of the denominator in each period, 0..1. */
  currentWeight?: string;
  priorWeight?: string;
  role: 'driver' | 'offset' | 'flat';
  status: 'both' | 'new' | 'gone';
}

export interface BreakdownCellDimensionV1 {
  field: string;
  label: string;
  /** The statement whose rows these are. */
  statementId: string;
  /** Largest movement first (a rate: largest segments first). */
  segments: BreakdownCellSegmentV1[];
  /** The statement returned more segments than the notebook's row limit, so not every segment was read. */
  cut: boolean;
  /** Both periods' segments add up to the period totals exactly (undefined when not checked). */
  addsUp?: boolean;
  /** For a rate: how much of the change the mix of segments makes up, and how much their own rates. mix + rate = change. */
  mixRate?: { mix: string; rate: string; change: string };
  /** Why this dimension shows no segments. */
  problem?: string;
}

export type BreakdownCellCheckId = 'adds_up' | 'periods_complete' | 'year_earlier';
export interface BreakdownCellCheckV1 { id: BreakdownCellCheckId; passed: boolean; required: boolean; text: string }

export interface BreakdownCellAnsweredV1 {
  version: 1;
  kind: 'breakdown';
  status: 'answered';
  measure: BreakdownCellMeasureV1;
  periods: BreakdownCellPeriodsV1;
  headline: { current: string; prior: string; delta: string; percentDelta?: string };
  dimensions: BreakdownCellDimensionV1[];
  /** "Exact breakdown", only when every required check passed and the measure changed. */
  line?: { id: 'exact_breakdown'; words: string; sentence: string };
  /** Why the line is not shown, in plain words. */
  withheld?: string;
  checks: BreakdownCellCheckV1[];
  /** Sentences built only from the figures above, with the breakdown verbs. */
  summary: string[];
}

/** Not in this data: a period has no rows, so there is nothing to compare. */
export interface BreakdownCellRefusedV1 {
  version: 1;
  kind: 'breakdown';
  status: 'refused';
  measure: BreakdownCellMeasureV1;
  periods: BreakdownCellPeriodsV1;
  message: string;
}

export type BreakdownCellResultV1 = BreakdownCellAnsweredV1 | BreakdownCellRefusedV1;

/** The notebook's row limit, as `@zlens/notebook` reads one row more to know a result was cut. */
export const ANALYSIS_CELL_SEGMENT_LIMIT = 500;

const ZERO: ExactDecimal = { coefficient: 0n, scale: 0 };
const exact = (value: unknown): ExactDecimal | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'bigint') return parseExactDecimal(value);
  return parseExactDecimal(typeof value === 'number' ? String(value) : value);
};
const text = (value: ExactDecimal | undefined) => (value === undefined ? undefined : formatDecimal(value));
const quotient = (numerator: ExactDecimal, denominator: ExactDecimal, scale = 15) => {
  const result = divideDecimal(numerator, denominator, scale);
  return result === undefined ? undefined : parseExactDecimal(result);
};
const larger = (left: ExactDecimal, right: ExactDecimal) => (compareDecimal(left, right) >= 0 ? left : right);
const sign = (value: ExactDecimal) => (value.coefficient > 0n ? 1 : value.coefficient < 0n ? -1 : 0);
/** Equal within the exact-breakdown tolerance: room for the last digits of floating-point sums, never for rows lost or counted twice. */
function sameExactly(left: ExactDecimal, right: ExactDecimal, scale: ExactDecimal): boolean {
  const allowed = multiplyDecimal(parseExactDecimal(EXACT_RESIDUAL_FRACTION)!, scale);
  return compareDecimal(absDecimal(subtractDecimal(left, right)), allowed) <= 0;
}

/** A column of a row, matching the name case-insensitively (a warehouse may return `VALUE` for `value`). */
function cell(row: Record<string, unknown> | undefined, name: string): unknown {
  if (!row) return undefined;
  if (name in row) return row[name];
  const key = Object.keys(row).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : row[key];
}

function dayText(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : undefined;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value.trim())) return value.trim().slice(0, 10);
  return undefined;
}

const dayBefore = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

function readableDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  return `${date.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** A figure for a sentence: grouped, at most two decimals, in the measure's unit. */
function figure(value: ExactDecimal, unit?: SeriesTileUnit): string {
  const number = Number(formatDecimal(value));
  if (unit?.kind === 'percent') return `${formatNumber(Math.abs(number) <= 1.5 ? number * 100 : number, { maxDecimals: 1 })}%`;
  if (unit?.kind === 'currency') return formatNumber(number, { style: 'currency', currency: unit.currency || 'USD' });
  return formatNumber(number, { maxDecimals: Number.isInteger(number) ? 0 : 2 });
}

/** A rate's change in points: "2.1 points" for 0.021 of a share. */
function points(value: ExactDecimal): string {
  const number = Math.abs(Number(formatDecimal(value))) * 100;
  return `${formatNumber(number, { maxDecimals: number >= 10 ? 1 : 2 })} point${number === 1 ? '' : 's'}`;
}

const percentText = (percent: string) => `${formatNumber(Math.abs(Number(percent)), { maxDecimals: 1 })}%`;
const signedPercent = (percent: string) => `${Number(percent) >= 0 ? '+' : '−'}${percentText(percent)}`;

interface PeriodTotal { value?: ExactDecimal; numerator?: ExactDecimal; denominator?: ExactDecimal; rows?: number; days?: number }

/** Research's coverage-gap rule: a period with data on under 80% of the days the other has (when that one has at least 80%). */
const COVERAGE_FULL = 0.8;

function daysBetween(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);
}

function periodTotals(rows: Rows, kind: BreakdownCellMeasureV1['kind']): Map<string, PeriodTotal> {
  const totals = new Map<string, PeriodTotal>();
  for (const row of rows) {
    const id = cell(row, 'period');
    if (typeof id !== 'string') continue;
    const count = Number(cell(row, 'row_count'));
    const days = Number(cell(row, 'days_with_data'));
    const counts = { ...(Number.isFinite(count) ? { rows: count } : {}), ...(Number.isFinite(days) ? { days } : {}) };
    totals.set(id, kind === 'rate'
      ? { numerator: exact(cell(row, 'numerator')), denominator: exact(cell(row, 'denominator')), ...counts }
      : { value: exact(cell(row, 'value')), ...counts });
  }
  return totals;
}

function totalValue(total: PeriodTotal | undefined, kind: BreakdownCellMeasureV1['kind']): ExactDecimal | undefined {
  if (!total) return undefined;
  if (kind !== 'rate') return total.value;
  return total.numerator && total.denominator && total.denominator.coefficient !== 0n ? quotient(total.numerator, total.denominator) : undefined;
}

const memberValue = (value: unknown) => (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : undefined);

/** One dimension's segments, added up against the period totals. */
function foldDimension(input: {
  field: string;
  label: string;
  statementId: string;
  rows?: Rows;
  rowCount?: number;
  error?: string;
  measure: BreakdownCellMeasureV1;
  current: PeriodTotal;
  prior: PeriodTotal;
}): BreakdownCellDimensionV1 {
  const base = { field: input.field, label: input.label, statementId: input.statementId };
  if (input.error || !input.rows) {
    return { ...base, segments: [], cut: false, problem: `Its statement did not run${input.error ? `: ${input.error}` : '.'}` };
  }
  const cut = input.rows.length > ANALYSIS_CELL_SEGMENT_LIMIT || (input.rowCount !== undefined && input.rowCount > ANALYSIS_CELL_SEGMENT_LIMIT);
  const rows = input.rows.slice(0, ANALYSIS_CELL_SEGMENT_LIMIT);

  if (input.measure.kind === 'rate') {
    const members: RatioMemberInput[] = rows.map((row) => {
      const member = cell(row, 'member');
      const pick = (name: string) => exact(cell(row, name));
      return {
        key: memberKey(member), label: memberLabel(member),
        ...(pick('current_numerator') ? { currentNumerator: pick('current_numerator') } : {}),
        ...(pick('current_denominator') ? { currentDenominator: pick('current_denominator') } : {}),
        ...(pick('comparison_numerator') ? { priorNumerator: pick('comparison_numerator') } : {}),
        ...(pick('comparison_denominator') ? { priorDenominator: pick('comparison_denominator') } : {}),
      };
    });
    const split = mixRateSplit(members);
    const add = (pick: (member: RatioMemberInput) => ExactDecimal | undefined) => sumDecimals(members.map((member) => pick(member) ?? ZERO));
    const addsUp = cut ? undefined : Boolean(
      input.current.numerator && input.current.denominator && input.prior.numerator && input.prior.denominator
      && sameExactly(add((member) => member.currentNumerator), input.current.numerator, absDecimal(input.current.numerator))
      && sameExactly(add((member) => member.currentDenominator), input.current.denominator, absDecimal(input.current.denominator))
      && sameExactly(add((member) => member.priorNumerator), input.prior.numerator, absDecimal(input.prior.numerator))
      && sameExactly(add((member) => member.priorDenominator), input.prior.denominator, absDecimal(input.prior.denominator)),
    );
    const change = split?.change;
    const segments: BreakdownCellSegmentV1[] = members.map((member, index) => {
      const row = split?.members[index];
      const delta = row?.currentRatio && row.priorRatio ? subtractDecimal(row.currentRatio, row.priorRatio) : undefined;
      const status: BreakdownCellSegmentV1['status'] = !member.priorDenominator || member.priorDenominator.coefficient === 0n ? 'new' : !member.currentDenominator || member.currentDenominator.coefficient === 0n ? 'gone' : 'both';
      const value = memberValue(cell(rows[index], 'member'));
      return {
        label: member.label,
        ...(value !== undefined ? { value } : {}),
        ...(row?.currentRatio ? { current: text(row.currentRatio) } : {}),
        ...(row?.priorRatio ? { prior: text(row.priorRatio) } : {}),
        ...(delta ? { delta: text(delta) } : {}),
        ...(row ? { currentWeight: text(row.currentWeight), priorWeight: text(row.priorWeight) } : {}),
        role: !delta || delta.coefficient === 0n ? 'flat' : !change || change.coefficient === 0n || sign(delta) === sign(change) ? 'driver' : 'offset',
        status,
      };
    });
    return {
      ...base, segments, cut,
      ...(addsUp !== undefined ? { addsUp } : {}),
      ...(split && !cut ? { mixRate: { mix: text(split.mix)!, rate: text(split.rate)!, change: text(split.change)! } } : {}),
    };
  }

  const memberRows: ContributionMemberInput[] = rows.map((row) => {
    const member = cell(row, 'member');
    const current = exact(cell(row, 'current_value'));
    const prior = exact(cell(row, 'comparison_value'));
    return { key: memberKey(member), value: member, label: memberLabel(member), ...(current ? { current } : {}), ...(prior ? { prior } : {}) };
  });
  const table = contributionTable({
    additivity: 'additive',
    members: memberRows,
    totalCurrent: input.current.value ?? ZERO,
    totalPrior: input.prior.value ?? ZERO,
  });
  const scale = larger(absDecimal(table.change), absDecimal(input.prior.value ?? ZERO));
  const addsUp = cut ? undefined : Boolean(
    input.current.value && input.prior.value
    && sameExactly(sumDecimals(table.rows.map((row) => row.current ?? ZERO)), input.current.value, scale)
    && sameExactly(sumDecimals(table.rows.map((row) => row.prior ?? ZERO)), input.prior.value, scale),
  );
  const segments: BreakdownCellSegmentV1[] = table.rows.map((row) => {
    const value = memberValue(row.value);
    return {
      label: row.label,
      ...(value !== undefined ? { value } : {}),
      ...(row.current !== undefined ? { current: text(row.current) } : {}),
      ...(row.prior !== undefined ? { prior: text(row.prior) } : {}),
      ...(row.delta !== undefined ? { delta: text(row.delta) } : {}),
      ...(row.share !== undefined ? { share: text(row.share) } : {}),
      role: row.role,
      status: row.status,
    };
  });
  return { ...base, segments, cut, ...(addsUp !== undefined ? { addsUp } : {}) };
}

/**
 * A breakdown cell's result from its statements' rows: the change between the
 * two periods, each dimension's segments, the checks, and the "Exact
 * breakdown" line only when parts add up and both periods are complete.
 */
export function foldBreakdownCell(input: {
  measure: BreakdownCellMeasureV1;
  periods: BreakdownCellPeriodsV1;
  /** The coverage statement's one row: `first_day`, `last_day`, `row_count`. */
  coverage: Record<string, unknown> | undefined;
  /** The totals statement's rows: one per period id. */
  totals: Rows;
  dimensions: Array<{ field: string; label: string; statementId: string; rows?: Rows; rowCount?: number; error?: string }>;
  today?: Date;
}): BreakdownCellResultV1 {
  const { measure, periods } = input;
  const totals = periodTotals(input.totals, measure.kind);
  const currentTotal = totals.get('current');
  const priorTotal = totals.get('comparison');
  const current = totalValue(currentTotal, measure.kind);
  const prior = totalValue(priorTotal, measure.kind);
  if (current === undefined || prior === undefined) {
    const empty = current === undefined ? periods.current : periods.comparison;
    return {
      version: 1, kind: 'breakdown', status: 'refused', measure, periods,
      message: `There is no ${measure.label.toLowerCase()} in ${empty.label} in this source, so there is no change to split.`,
    };
  }
  const delta = subtractDecimal(current, prior);
  const headline = {
    current: text(current)!, prior: text(prior)!, delta: text(delta)!,
    ...(prior.coefficient !== 0n ? { percentDelta: percentChange(delta, absDecimal(prior), 4) } : {}),
  };
  const dimensions = input.dimensions.map((dimension) => foldDimension({ ...dimension, measure, current: currentTotal!, prior: priorTotal! }));

  const checks: BreakdownCellCheckV1[] = [];
  let withheld: string | undefined;
  // Parts add up to the totals, in both periods.
  const measured = dimensions.filter((dimension) => !dimension.problem);
  const notRun = dimensions.filter((dimension) => dimension.problem);
  const cut = measured.filter((dimension) => dimension.cut);
  const notExact = measured.filter((dimension) => dimension.addsUp === false);
  if (!measured.length) {
    withheld = 'No breakdown could be measured.';
    checks.push({ id: 'adds_up', passed: false, required: true, text: withheld });
  } else if (notExact.length) {
    const textValue = `By ${listWords(notExact.map((dimension) => dimension.label))}, the parts do not add up to the period totals exactly.`;
    withheld = textValue;
    checks.push({ id: 'adds_up', passed: false, required: true, text: textValue });
  } else if (cut.length) {
    const textValue = `By ${listWords(cut.map((dimension) => dimension.label))}, there are more than ${ANALYSIS_CELL_SEGMENT_LIMIT} segments, more than the notebook reads, so the parts could not all be checked.`;
    withheld = textValue;
    checks.push({ id: 'adds_up', passed: false, required: true, text: textValue });
  } else if (notRun.length) {
    const textValue = `By ${listWords(notRun.map((dimension) => dimension.label))}, the statement did not run, so those parts were not checked.`;
    withheld = textValue;
    checks.push({ id: 'adds_up', passed: false, required: true, text: textValue });
  } else {
    checks.push({
      id: 'adds_up', passed: true, required: true,
      text: measure.kind === 'rate'
        ? `Each breakdown's numerators and denominators add up to the period totals exactly, so mix and rate add up to the change (${measured.length} breakdown${measured.length === 1 ? '' : 's'}).`
        : `Parts add up to both period totals exactly (${measured.length} breakdown${measured.length === 1 ? '' : 's'}).`,
    });
  }

  // Both periods complete, by Research's rules: the period has ended, the
  // data runs to its last day, and neither period has data on far fewer of
  // its days than the other (a period with fewer days of data can look like
  // a drop).
  const firstDay = dayText(cell(input.coverage, 'first_day'));
  const lastDay = dayText(cell(input.coverage, 'last_day'));
  const today = (input.today ?? new Date()).toISOString().slice(0, 10);
  const incomplete: string[] = [];
  if (periods.current.end > today) incomplete.push(`${capitalise(periods.current.label)} is still running (today is ${readableDay(today)}).`);
  else if (!lastDay || lastDay < dayBefore(periods.current.end)) incomplete.push(`The data runs only through ${lastDay ? readableDay(lastDay) : 'an unknown day'}, before ${periods.current.label} ends.`);
  const coverage = (total: PeriodTotal | undefined, range: AnalysisCellPeriodV1) => {
    const days = daysBetween(range.start, range.end);
    return total?.days !== undefined && days > 0 ? total.days / days : undefined;
  };
  const currentCoverage = coverage(currentTotal, periods.current);
  const priorCoverage = coverage(priorTotal, periods.comparison);
  if (currentCoverage !== undefined && priorCoverage !== undefined) {
    const gap = (thin: number, full: number) => full >= COVERAGE_FULL && thin < COVERAGE_FULL * full;
    const percent = (value: number) => `${Math.round(value * 100)}%`;
    if (gap(currentCoverage, priorCoverage)) incomplete.push(`${capitalise(periods.current.label)} has data on ${percent(currentCoverage)} of its days against ${percent(priorCoverage)} for ${periods.comparison.label}.`);
    else if (gap(priorCoverage, currentCoverage)) incomplete.push(`${capitalise(periods.comparison.label)} has data on ${percent(priorCoverage)} of its days against ${percent(currentCoverage)} for ${periods.current.label}.`);
  }
  if (incomplete.length) {
    checks.push({ id: 'periods_complete', passed: false, required: true, text: incomplete.join(' ') });
    withheld ??= `${capitalise(periods.current.label)} and ${periods.comparison.label} cannot be compared exactly. ${incomplete[0]!}`;
  } else {
    checks.push({
      id: 'periods_complete', passed: true, required: true,
      text: `${capitalise(periods.current.label)} is complete: the data runs ${firstDay ? `from ${readableDay(firstDay)} ` : ''}to ${readableDay(lastDay!)}.`,
    });
  }

  // The same periods a year earlier (informs; never required).
  if (periods.yearEarlier) {
    const yearCurrent = totalValue(totals.get('current_year_earlier'), measure.kind);
    const yearPrior = totalValue(totals.get('comparison_year_earlier'), measure.kind);
    if (yearCurrent !== undefined && yearPrior !== undefined && yearPrior.coefficient !== 0n) {
      const moved = percentChange(subtractDecimal(yearCurrent, yearPrior), absDecimal(yearPrior), 4);
      checks.push({
        id: 'year_earlier', passed: true, required: false,
        text: `The same periods a year earlier (${periods.yearEarlier.comparison.label} to ${periods.yearEarlier.current.label}) moved ${signedPercent(moved)}.`,
      });
    }
  }

  if (!withheld && delta.coefficient === 0n) withheld = `${capitalise(measure.label)} did not change between ${periods.comparison.label} and ${periods.current.label}, so there is no change to place.`;
  const required = checks.filter((check) => check.required);
  const proven = !withheld && required.length > 0 && required.every((check) => check.passed);
  const summary = breakdownSummary({ measure, periods, current, prior, delta, percentDelta: headline.percentDelta, dimensions: measured });
  return {
    version: 1, kind: 'breakdown', status: 'answered', measure, periods, headline, dimensions, checks,
    ...(proven ? { line: { id: 'exact_breakdown' as const, words: ANALYSIS_LINES.exact_breakdown.words, sentence: ANALYSIS_LINES.exact_breakdown.sentence! } } : {}),
    ...(!proven && withheld ? { withheld } : {}),
    // Built from figures with the breakdown verbs only; a sentence that would
    // name a cause is left out rather than shown.
    summary: summary.filter((sentence) => breakdownWordingAllowed(sentence)),
  };
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function breakdownSummary(input: {
  measure: BreakdownCellMeasureV1;
  periods: BreakdownCellPeriodsV1;
  current: ExactDecimal;
  prior: ExactDecimal;
  delta: ExactDecimal;
  percentDelta?: string;
  dimensions: BreakdownCellDimensionV1[];
}): string[] {
  const { measure, periods, delta } = input;
  const label = capitalise(measure.label);
  const span = `from ${periods.comparison.label} to ${periods.current.label}`;
  if (delta.coefficient === 0n) return [`${label} was ${figure(input.current, measure.unit)} in both ${periods.comparison.label} and ${periods.current.label}.`];
  const direction = delta.coefficient > 0n ? 'rose' : 'fell';
  const noun = delta.coefficient > 0n ? 'rise' : 'fall';
  const sentences: string[] = [];
  if (measure.kind === 'rate') {
    sentences.push(`${label} ${direction} ${points(delta)} ${span}, from ${figure(input.prior, { kind: 'percent' })} to ${figure(input.current, { kind: 'percent' })}.`);
    for (const dimension of input.dimensions) {
      if (!dimension.mixRate) continue;
      const mix = parseExactDecimal(dimension.mixRate.mix)!;
      const rate = parseExactDecimal(dimension.mixRate.rate)!;
      sentences.push(`By ${dimension.label.toLowerCase()}, the mix of segments accounts for ${sign(mix) < 0 ? '−' : '+'}${points(mix)} and the segments' own rates for ${sign(rate) < 0 ? '−' : '+'}${points(rate)}.`);
    }
    return sentences;
  }
  sentences.push(`${label} ${direction} ${figure(absDecimal(delta), measure.unit)}${input.percentDelta ? ` (${percentText(input.percentDelta)})` : ''} ${span}, from ${figure(input.prior, measure.unit)} to ${figure(input.current, measure.unit)}.`);
  for (const dimension of input.dimensions) {
    const lead = dimension.segments.find((segment) => segment.role === 'driver' && segment.delta !== undefined);
    if (!lead?.delta) continue;
    const leadDelta = parseExactDecimal(lead.delta)!;
    const share = lead.share !== undefined ? Math.round(Math.abs(Number(lead.share)) * 100) : undefined;
    sentences.push(`By ${dimension.label.toLowerCase()}, ${lead.label} accounts for ${figure(absDecimal(leadDelta), measure.unit)} of the ${noun}${share !== undefined ? ` (${share}%)` : ''}.`);
  }
  return sentences;
}

// ── Forecast ───────────────────────────────────────────────────────────────

export interface ForecastCellInputV1 {
  measure: { field: string; label: string };
  grain: SeriesTileGrain;
  horizon: number;
  level: number;
  /** A sum or count adds up, so a period with no rows is zero; any other measure's gap is unknown and refused. */
  additive: boolean;
  /** A rate's statement returns its parts; every other measure (a metric of any type included) returns one `value`. */
  rate: boolean;
  /** The series statement's rows: `period` and `value`, or `period`, `numerator` and `denominator` for a rate. */
  rows: Rows;
  /** The statement returned more rows than were kept. */
  totalRows?: number;
  unit?: SeriesTileUnit;
  today?: Date;
}

/**
 * A forecast cell's result: the forecast tile's fold over the forecast engine,
 * so the checks, the line (`forecast_backtested` or `baseline_forecast`) and a
 * refusal's reason are exactly what the engine chose. Never Certified.
 */
export function foldForecastCell(input: ForecastCellInputV1): ForecastTileAnswered | ForecastTileRefused {
  const rows = input.rows.map((row) => {
    const period = cell(row, 'period');
    // What the statement returned decides what is read (a distinct count is one value, not a rate's parts).
    if (!input.rate) return { [FORECAST_PERIOD_ALIAS]: period, [FORECAST_VALUE_ALIAS]: cell(row, 'value') };
    const numerator = exact(cell(row, 'numerator'));
    const denominator = exact(cell(row, 'denominator'));
    const ratio = numerator && denominator && denominator.coefficient !== 0n ? divideDecimal(numerator, denominator, 15) : undefined;
    return { [FORECAST_PERIOD_ALIAS]: period, [FORECAST_VALUE_ALIAS]: ratio === undefined ? null : Number(ratio) };
  });
  const plan: ForecastTilePlan = {
    // The cell ran its own statement; the plan's query is not used by the fold.
    query: { dimensions: [], measures: [] },
    measure: input.measure,
    grain: input.grain,
    horizon: input.horizon,
    level: input.level,
    gaps: input.additive ? 'zero' : 'refuse',
  };
  return foldForecastTile({
    plan,
    rows,
    ...(input.unit ? { unit: input.unit } : {}),
    ...(input.today ? { today: input.today } : {}),
    ...(input.totalRows !== undefined ? { totalRows: input.totalRows } : {}),
  });
}
