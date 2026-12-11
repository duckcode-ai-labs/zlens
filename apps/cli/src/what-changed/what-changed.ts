/**
 * "WHAT CHANGED SINCE YOUR LAST VISIT" (advanced analytics, decision D8). The
 * ZLens app for Snowflake only: the server calls this only with its
 * `advancedAnalytics` switch on.
 *
 * In the app for Snowflake nothing can be pushed out (email, Slack and webhook
 * sends are refused) and the service sleeps when idle, so alerts start as a
 * short list computed when the app opens. It watches only what the person has
 * already said matters:
 *
 *   - certified saved queries with a time field (one reading each);
 *   - App tiles with a monitor (no reading: the schedule's last run decided them);
 *   - forecasts in the ledger whose actual value has since arrived (one reading
 *     per forecast series).
 *
 * A number changed when, since the last visit:
 *
 *   - a monitor the person set fired on its scheduled run (their own rule,
 *     listed as it fired);
 *   - its latest complete period is outside the range its history expects (the
 *     "unusual" engine, 99%);
 *   - a forecast's actual value landed outside the forecast's stated range.
 *
 * The engine checks are corrected for how many were made at once
 * (Benjamini-Hochberg at 1%): a value outside its own range stands out only
 * when it is far enough out that chance across every check is an unlikely
 * explanation. With one check this is exactly "outside its 99% range".
 *
 * It says where a number moved and how far, never why. A period still running
 * is never compared: a half-finished month read against whole ones looks like
 * a fall.
 *
 * Pure: the caller reads the warehouse and the files.
 */
import {
  checkTileUnusual,
  completeForecastPoints,
  forecastTrackRecord,
  type ForecastLedgerEntryV1,
} from '@zlens/agent';
import {
  resolveAnalysisLine,
  seriesFigureText,
  withoutTrailingDots,
  type AnalysisLineId,
  type AppMonitorCondition,
  type SeriesTileGrain,
  type SeriesTileUnit,
  type TileQuery,
  type UnusualTileChecked,
} from '@zlens/core';
import { periodEnd, periodWords } from './periods.js';
import { benjaminiHochberg, scoreAgainstRange, twoSidedNormalP } from './stats.js';

/** At most this many numbers are watched; the rest are named as not checked. */
export const WHAT_CHANGED_MAX_WATCHED = 25;
/** The expected share of false alarms among the numbers that stand out (Benjamini-Hochberg). */
export const WHAT_CHANGED_FALSE_ALARM_RATE = 0.01;
/** The "unusual" range each number's latest period is checked against (the engine's default). */
export const WHAT_CHANGED_UNUSUAL_LEVEL = 0.99;
/** Checks this close together belong to one visit: a refresh or a reload keeps the same "since". */
export const WHAT_CHANGED_SAME_VISIT_MS = 30 * 60_000;
/** The fixed sentence the list always carries. */
export const WHAT_CHANGED_WHEN_TEXT = 'Computed when the app opens, not while it is closed.';

export type WhatChangedSourceV1 =
  | { kind: 'certified_query'; name: string; path: string }
  | { kind: 'forecast_ledger'; metric: string }
  | { kind: 'app_monitor'; appId: string; appName: string; pageId: string; pageTitle: string; scheduleId: string; monitorId: string }
  | { kind: 'keep_right'; name: string; path?: string };

/**
 * The ZLens app for Snowflake (item 3): one certified answer the keep-right check holds (its logic broke), or one
 * about a past period with a note for its approver (a past total moved by more than 1%). Read from the app's own
 * table; never a number that grew or dipped.
 */
export interface WhatChangedKeepRightV1 {
  name: string;
  path?: string;
  version: number | null;
  outcome: 'held' | 'note';
  detail: string | null;
  foundAt: string | null;
  oldTotals?: Record<string, number> | null;
  newTotals?: Record<string, number> | null;
}

/** One number with a series to read: a certified saved query's measure, or a forecast series from the ledger. */
export interface WatchedSeriesV1 {
  /** Stable across visits, e.g. `query:monthly_revenue:revenue`. */
  id: string;
  label: string;
  source: Extract<WhatChangedSourceV1, { kind: 'certified_query' | 'forecast_ledger' }>;
  grain: SeriesTileGrain;
  unit?: SeriesTileUnit;
  /** One row per period, as read: `period` a day or timestamp, `value` a number. */
  rows: Array<{ period: string; value: number | null }>;
  /** The reading kept fewer rows than the query returned. */
  cut?: boolean;
  /** For a forecast series: the ledger entries of that series. */
  ledger?: ForecastLedgerEntryV1[];
}

/** One App monitor, as its schedule's last run left it (no reading at open). */
export interface WatchedAlertV1 {
  id: string;
  label: string;
  source: Extract<WhatChangedSourceV1, { kind: 'app_monitor' }>;
  condition: AppMonitorCondition;
  /** When its schedule last ran, if ever. */
  lastRunAt?: string;
  /** When it started firing, if it was firing at that run. */
  firingSince?: string;
  /** The condition in words, from the figure that run stored. */
  message?: string;
}

export interface WhatChangedFollowUpV1 {
  id: 'why-did-it-change' | 'is-this-unusual';
  label: string;
  /** The question Ask answers (with the switch on: the breakdown, or the value against its history). */
  question: string;
}

export interface WhatChangedItemV1 {
  id: string;
  kind: 'unusual' | 'forecast_missed' | 'alert' | 'held' | 'past_changed';
  numberId: string;
  label: string;
  period?: { period: string; label: string };
  /** How the number moved: one sentence, every figure computed. For the keep-right check: what it found. */
  moved: string;
  /**
   * The first trust label: a series check is never Certified; an alert is the person's own rule. The keep-right
   * check: held (not certified now), or a note on an answer that is still certified.
   */
  trust: 'governed' | 'alert' | 'held' | 'note';
  /** The second label line that applies, with its sentence. */
  line?: { id: AnalysisLineId; words: string; sentence: string };
  /** More that applies (a forecast's track record, a period left out). */
  notes: string[];
  source: WhatChangedSourceV1;
  /** Corrected for the number of checks; undefined for an alert. */
  qValue?: number;
  followUps: WhatChangedFollowUpV1[];
}

export interface WhatChangedResultV1 {
  version: 1;
  computedAt: string;
  /** The previous visit the list compares with; absent on a first visit. */
  since?: string;
  watched: {
    /** Numbers watched (after the cap). */
    total: number;
    /** Numbers actually checked this time. */
    checked: number;
    /** Numbers that stand out now. */
    standOut: number;
    /** The cap, when it was hit: how many more were not checked. */
    cap?: { limit: number; left: number };
  };
  /** The engine checks made at once and the rate they were corrected to. */
  correction: { checks: number; rate: number };
  /** Warehouse queries this check ran. */
  queries: number;
  /** New since the last visit. */
  items: WhatChangedItemV1[];
  /** Still standing out, already listed at an earlier visit. */
  stillStanding: WhatChangedItemV1[];
  /** Outside their own range, but not far enough to stand out once the number of checks is counted. */
  belowCorrection: Array<{ label: string; period: string; kind: 'unusual' | 'forecast_missed' }>;
  /** Watched numbers that could not be checked, and why. */
  notChecked: Array<{ label: string; reason: string }>;
  text: { summary: string; nothing?: string; correction?: string; when: string; cap?: string };
}

const SERIES_QUERY: TileQuery = {
  dimensions: [{ field: 'period', timeGrain: 'month', alias: 'period' }],
  measures: [{ measure: 'value', alias: 'value' }],
} as TileQuery;

const percent = (value: number) => `${Math.abs(value) >= 10 ? Math.round(Math.abs(value)) : Number(Math.abs(value).toFixed(1))}%`;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The day an ISO time falls on, as people read it: "2 Dec 2026". */
export function visitDayWords(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** A label inside a sentence: "Order total" reads "order total", "MRR" stays "MRR". */
function subjectWords(label: string): string {
  return /^[A-Z][a-z]/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label;
}

function followUpsFor(label: string, periodLabel?: string): WhatChangedFollowUpV1[] {
  const subject = subjectWords(label);
  return [
    { id: 'why-did-it-change', label: 'Why did it change?', question: periodLabel ? `Why did ${subject} change in ${periodLabel}?` : `Why did ${subject} change?` },
    { id: 'is-this-unusual', label: 'Is this unusual?', question: periodLabel ? `Is ${subject} in ${periodLabel} unusual?` : `Is ${subject} unusual?` },
  ];
}

/** "Order total in November 2026 was $9,190, down 38% from October 2026 ($14,800)." */
function movementSentence(label: string, unit: SeriesTileUnit | undefined, grain: SeriesTileGrain, current: { period: string; value: number }, previous?: { period: string; value: number }): string {
  const now = `${capitalize(label)} in ${periodWords(current.period, grain)} was ${seriesFigureText(current.value, unit)}`;
  if (!previous) return `${now}.`;
  const before = periodWords(previous.period, grain);
  if (previous.value === current.value) return `${now}, the same as in ${before}.`;
  if (previous.value === 0) return `${now}, against ${seriesFigureText(previous.value, unit)} in ${before}.`;
  const change = ((current.value - previous.value) / Math.abs(previous.value)) * 100;
  return `${now}, ${change > 0 ? 'up' : 'down'} ${percent(change)} from ${before} (${seriesFigureText(previous.value, unit)}).`;
}

interface Check {
  numberId: string;
  kind: 'unusual' | 'forecast_missed';
  p: number;
  /** Outside its own stated range. */
  outside: boolean;
  item: WhatChangedItemV1;
}

interface SeriesOutcome {
  checks: Check[];
  notChecked?: string;
}

function checkSeries(series: WatchedSeriesV1, input: { now: Date; since?: string }): SeriesOutcome {
  if (series.cut) return { checks: [], notChecked: 'The reading kept fewer rows than the query returned, so its latest period may be missing.' };
  const rows = series.rows.map((row) => ({ period: row.period, value: row.value }));
  const columnsMeta = series.unit && series.unit.kind !== 'number'
    ? [{ name: 'value', kind: series.unit.kind, ...(series.unit.currency ? { unit: series.unit.currency } : {}) }]
    : undefined;
  const query = { ...SERIES_QUERY, dimensions: [{ field: 'period', timeGrain: series.grain, alias: 'period' }] } as TileQuery;
  const check = checkTileUnusual({
    query,
    rows,
    ...(columnsMeta ? { columnsMeta } : {}),
    level: WHAT_CHANGED_UNUSUAL_LEVEL,
    additive: false,
    measureLabel: series.label,
    today: input.now,
  });
  const complete = completeForecastPoints(rows, 'period', 'value', series.grain, input.now).points
    .filter((point): point is { period: string; value: number } => typeof point.value === 'number' && Number.isFinite(point.value));
  const checks: Check[] = [];
  let notChecked: string | undefined;

  // A forecast series is watched to score its forecasts; the number itself is checked against its history where a
  // certified saved query or a tile watches it, so one number is never listed twice.
  if (series.ledger) {
    checks.push(...forecastLandings(series, complete, input.since));
    return checks.length ? { checks } : { checks, notChecked: 'No forecast period has a complete figure yet.' };
  }
  if (check.status === 'checked') {
    checks.push(unusualCheck(series, check, complete));
  } else {
    notChecked = check.message;
  }
  return { checks, ...(notChecked ? { notChecked } : {}) };
}

function unusualCheck(series: WatchedSeriesV1, check: UnusualTileChecked, complete: Array<{ period: string; value: number }>): Check {
  const index = complete.findIndex((point) => point.period === check.target.period);
  const previous = index > 0 ? complete[index - 1] : undefined;
  const score = scoreAgainstRange(check.target.value, { centre: check.expected, halfWidth: check.high - check.expected, level: check.level });
  const p = score === undefined ? 1 : twoSidedNormalP(score);
  const notes = check.droppedPartial ? [`${capitalize(check.droppedPartial.label)} is not over yet, so it is not compared.`] : [];
  return {
    numberId: series.id,
    kind: 'unusual',
    p,
    outside: check.unusual,
    item: {
      id: `${series.id}:unusual:${check.target.period}`,
      kind: 'unusual',
      numberId: series.id,
      label: series.label,
      period: { period: check.target.period, label: check.target.label },
      moved: movementSentence(series.label, series.unit, series.grain, check.target, previous),
      trust: 'governed',
      line: { id: check.line.id, words: check.line.words, sentence: check.line.sentence },
      notes,
      source: series.source,
      followUps: followUpsFor(series.label, check.target.label),
    },
  };
}

/**
 * The forecasts of a ledger series whose period has happened since the last
 * visit (on a first visit, the latest one): each period counts once, by the
 * latest forecast made before its figure was known, as the track record counts.
 */
function forecastLandings(series: WatchedSeriesV1, complete: Array<{ period: string; value: number }>, since?: string): Check[] {
  const entries = series.ledger ?? [];
  if (!entries.length || !complete.length) return [];
  const actualBy = new Map(complete.map((point) => [point.period, point.value]));
  const latestFor = new Map<string, ForecastLedgerEntryV1>();
  for (const entry of entries) {
    if (entry.lastPeriod && entry.lastPeriod >= entry.period) continue;
    if (!actualBy.has(entry.period)) continue;
    const earlier = latestFor.get(entry.period);
    if (!earlier || entry.issuedAt > earlier.issuedAt) latestFor.set(entry.period, entry);
  }
  let landed = [...latestFor.values()].sort((left, right) => left.period.localeCompare(right.period));
  landed = since
    ? landed.filter((entry) => periodEnd(entry.period, series.grain) > since.slice(0, 10))
    : landed.slice(-1);
  if (!landed.length) return [];
  const first = entries[0]!;
  const record = forecastTrackRecord(entries, complete.map((point) => ({ period: point.period, label: periodWords(point.period, series.grain), value: point.value })), { metric: first.metric, grain: first.grain, filters: first.filters });
  return landed.map((entry) => {
    const actual = actualBy.get(entry.period)!;
    const outside = actual < entry.low || actual > entry.high;
    const score = scoreAgainstRange(actual, { centre: (entry.low + entry.high) / 2, halfWidth: (entry.high - entry.low) / 2, level: entry.level });
    const p = score === undefined ? 1 : twoSidedNormalP(score);
    const levelWords = `${Number((entry.level * 100).toFixed(1))}%`;
    const figure = (value: number) => seriesFigureText(value, series.unit, entry.rounding > 0 ? entry.rounding : undefined);
    const where = actual < entry.low ? 'below' : actual > entry.high ? 'above' : 'inside';
    const label = periodWords(entry.period, series.grain);
    const line = resolveAnalysisLine(entry.labelLine);
    const notes = [record?.text].filter((text): text is string => Boolean(text));
    return {
      numberId: series.id,
      kind: 'forecast_missed' as const,
      p,
      outside,
      item: {
        id: `${series.id}:forecast:${entry.period}`,
        kind: 'forecast_missed' as const,
        numberId: series.id,
        label: series.label,
        period: { period: entry.period, label },
        moved: `${capitalize(series.label)} in ${label} was ${seriesFigureText(actual, series.unit)}, ${where} the range forecast on ${visitDayWords(entry.issuedAt)} (${figure(entry.low)} to ${figure(entry.high)}, ${/^8/.test(levelWords) ? 'an' : 'a'} ${levelWords} range).`,
        trust: 'governed' as const,
        ...(line ? { line: { id: line.id, words: line.words, sentence: line.sentence ?? '' } } : {}),
        notes,
        source: series.source,
        followUps: followUpsFor(series.label, label),
      },
    };
  });
}

const totalWords = (value: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);

/** "NET_SALES 1,204,330 to 1,229,880; rows 1,204 to 1,230": the totals that moved, at most three. */
function movedTotals(oldTotals: Record<string, number> | null | undefined, newTotals: Record<string, number> | null | undefined): string | null {
  if (!oldTotals || !newTotals) return null;
  const moved = Object.keys(newTotals)
    .filter((key) => typeof oldTotals[key] === 'number' && typeof newTotals[key] === 'number' && oldTotals[key] !== newTotals[key])
    .sort((left, right) => (left === 'rows' ? 1 : 0) - (right === 'rows' ? 1 : 0) || left.localeCompare(right))
    .slice(0, 3)
    .map((key) => `${key === 'rows' ? 'rows' : key} ${totalWords(oldTotals[key]!)} to ${totalWords(newTotals[key]!)}`);
  return moved.length ? moved.join('; ') : null;
}

/** A sentence that ends once: "Column X is now text" and "Column X is now text." both end with one full stop. */
const sentence = (text: string) => `${withoutTrailingDots(text).trim()}.`;

function keepRightItem(entry: WhatChangedKeepRightV1): WhatChangedItemV1 {
  const found = entry.foundAt ? ` Found ${visitDayWords(entry.foundAt)}.` : '';
  const source = { kind: 'keep_right' as const, name: entry.name, ...(entry.path ? { path: entry.path } : {}) };
  const key = `keep-right:${entry.name}:v${entry.version ?? ''}:${entry.outcome}:${entry.foundAt ?? ''}`;
  if (entry.outcome === 'held') {
    return {
      id: key,
      kind: 'held',
      numberId: `keep-right:${entry.name}`,
      label: entry.name,
      moved: `Held: ${sentence(entry.detail ?? 'Its logic broke since it was approved')}${found}`,
      trust: 'held',
      notes: ['Not served as certified, to people or agents, until it is certified again or a later check finds it fixed.'],
      source,
      followUps: [],
    };
  }
  const totals = movedTotals(entry.oldTotals, entry.newTotals);
  return {
    id: key,
    kind: 'past_changed',
    numberId: `keep-right:${entry.name}`,
    label: entry.name,
    moved: `A past period it reports changed since it was approved${totals ? `: ${totals}` : ''}.${found}`,
    trust: 'note',
    notes: ['A note for its approver. It is still certified: its logic did not change.'],
    source,
    followUps: [],
  };
}

function alertItem(alert: WatchedAlertV1): WhatChangedItemV1 {
  const line = alert.condition.kind === 'outside_expected_range' ? resolveAnalysisLine('unusual_vs_history', alert.message) : undefined;
  const when = alert.lastRunAt ? ` on its scheduled run of ${visitDayWords(alert.lastRunAt)}` : '';
  return {
    id: `${alert.id}:${alert.firingSince ?? alert.lastRunAt ?? ''}`,
    kind: 'alert',
    numberId: alert.id,
    label: alert.label,
    moved: alert.message ?? `The alert “${alert.label}” fired${when}.`,
    trust: 'alert',
    ...(line?.sentence ? { line: { id: line.id, words: line.words, sentence: line.sentence } } : {}),
    notes: [`Alert you set on ${alert.source.appName} · ${alert.source.pageTitle}, checked${when || ' by its schedule'}.`],
    source: alert.source,
    followUps: followUpsFor(alert.label),
  };
}

export interface BuildWhatChangedInput {
  series: WatchedSeriesV1[];
  alerts: WatchedAlertV1[];
  /** Watched numbers whose reading failed or that are not one series, with why. */
  unreadable?: Array<{ label: string; reason: string }>;
  /** Numbers not checked because of the cap. */
  capLeft?: number;
  /** The previous visit; absent on a first visit. */
  since?: string;
  /** Item ids listed at the previous visit (new or still standing): an item is new when it is not among them. */
  seenBefore?: ReadonlySet<string>;
  /** The ZLens app for Snowflake: held answers and approver notes from the keep-right check. */
  keepRight?: ReadonlyArray<WhatChangedKeepRightV1>;
  queries: number;
  now: Date;
}

export function buildWhatChanged(input: BuildWhatChangedInput): WhatChangedResultV1 {
  const notChecked = [...(input.unreadable ?? [])];
  const checks: Check[] = [];
  const checkedNumbers = new Set<string>();
  for (const series of input.series) {
    const outcome = checkSeries(series, { now: input.now, ...(input.since ? { since: input.since } : {}) });
    if (outcome.checks.length) checkedNumbers.add(series.id);
    // A saved query's measure is named with its saved query, so two "Orders" from two queries can be told apart.
    const where = series.source.kind === 'certified_query' && series.source.name !== series.label ? ` (from ${series.source.name})` : '';
    if (outcome.notChecked && !outcome.checks.length) notChecked.push({ label: `${series.label}${where}`, reason: outcome.notChecked });
    checks.push(...outcome.checks);
  }

  const correction = benjaminiHochberg(checks.map((check) => check.p), WHAT_CHANGED_FALSE_ALARM_RATE);
  const seen = input.seenBefore ?? new Set<string>();
  const items: WhatChangedItemV1[] = [];
  const stillStanding: WhatChangedItemV1[] = [];
  const belowCorrection: WhatChangedResultV1['belowCorrection'] = [];
  const standingNumbers = new Set<string>();
  checks.forEach((check, index) => {
    if (!check.outside) return;
    if (!correction.passed[index]) {
      belowCorrection.push({ label: check.item.label, period: check.item.period?.label ?? '', kind: check.kind });
      return;
    }
    const item = { ...check.item, qValue: correction.qValues[index]! };
    standingNumbers.add(check.numberId);
    if (!seen.has(item.id)) items.push(item);
    else stillStanding.push(item);
  });

  let alertsChecked = 0;
  for (const alert of input.alerts) {
    if (alert.lastRunAt) alertsChecked += 1;
    if (!alert.firingSince) continue;
    const item = alertItem(alert);
    standingNumbers.add(alert.id);
    if (!seen.has(item.id)) items.unshift(item);
    else stillStanding.unshift(item);
  }
  for (const alert of input.alerts) if (!alert.lastRunAt) notChecked.push({ label: alert.label, reason: 'Its schedule has not run yet, so the alert has not been checked.' });

  const order = (left: WhatChangedItemV1, right: WhatChangedItemV1) => (left.kind === 'alert' ? -1 : 0) - (right.kind === 'alert' ? -1 : 0) || (left.qValue ?? 0) - (right.qValue ?? 0);
  items.sort(order);
  stillStanding.sort(order);

  // The keep-right check (the app for Snowflake): held answers first, approver notes last. Not numbers watched.
  const heldItems = (input.keepRight ?? []).filter((entry) => entry.outcome === 'held').map(keepRightItem);
  const noteItems = (input.keepRight ?? []).filter((entry) => entry.outcome === 'note').map(keepRightItem);
  for (const item of heldItems.reverse()) (seen.has(item.id) ? stillStanding : items).unshift(item);
  for (const item of noteItems) (seen.has(item.id) ? stillStanding : items).push(item);

  const total = input.series.length + input.alerts.length + (input.unreadable?.length ?? 0);
  const checked = checkedNumbers.size + alertsChecked;
  const standOut = standingNumbers.size;
  const numbers = (count: number) => `${count} number${count === 1 ? '' : 's'}`;
  const heldCount = (input.keepRight ?? []).filter((entry) => entry.outcome === 'held').length;
  const heldWords = heldCount ? ` ${heldCount === 1 ? '1 certified answer is' : `${heldCount} certified answers are`} held: ${heldCount === 1 ? 'its' : 'their'} logic broke.` : '';
  const summary = (total === 0
    ? 'Nothing is watched yet. Certify a saved query with a date, set an alert on an App page, or ask for a forecast, and it is checked here.'
    : `Checked ${numbers(checked)} you watch${checked < total ? ` (of ${total})` : ''}. ${standOut === 0 ? 'Nothing stands out.' : `${standOut} stand${standOut === 1 ? 's' : ''} out.`}`) + heldWords;
  const sinceWords = input.since ? ` since your last visit on ${visitDayWords(input.since)}` : '';
  const nothing = items.length
    ? undefined
    : stillStanding.length
      ? `Nothing new${sinceWords}. ${numbers(stillStanding.length)} still stand${stillStanding.length === 1 ? 's' : ''} out from before.`
      // On a first visit the summary already says "Nothing stands out."
      : total && input.since ? `Nothing stands out${sinceWords}.` : undefined;
  const correctionText = checks.length > 1
    ? `Corrected for the ${checks.length} checks made at once: a number stands out only when it is far enough outside its range that, on average, no more than 1 in ${Math.round(1 / WHAT_CHANGED_FALSE_ALARM_RATE)} numbers listed is a false alarm.`
    : undefined;
  const cap = input.capLeft && input.capLeft > 0
    ? `Watching the first ${WHAT_CHANGED_MAX_WATCHED} numbers; ${input.capLeft} more ${input.capLeft === 1 ? 'number was' : 'numbers were'} not checked.`
    : undefined;

  return {
    version: 1,
    computedAt: input.now.toISOString(),
    ...(input.since ? { since: input.since } : {}),
    watched: { total, checked, standOut, ...(input.capLeft && input.capLeft > 0 ? { cap: { limit: WHAT_CHANGED_MAX_WATCHED, left: input.capLeft } } : {}) },
    correction: { checks: checks.length, rate: WHAT_CHANGED_FALSE_ALARM_RATE },
    queries: input.queries,
    items,
    stillStanding,
    belowCorrection,
    notChecked,
    text: {
      summary,
      ...(nothing ? { nothing } : {}),
      ...(correctionText ? { correction: correctionText } : {}),
      when: WHAT_CHANGED_WHEN_TEXT,
      ...(cap ? { cap } : {}),
    },
  };
}
