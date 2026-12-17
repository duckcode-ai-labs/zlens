/**
 * WHAT IS WATCHED, AND ONE READING EACH ("What changed since your last
 * visit"; the ZLens app for Snowflake only).
 *
 * Only what the person has already said matters, never a scan of every table:
 *
 *   1. App monitors: read from the schedule's last run (no query at open).
 *   2. Forecast series in the ledger with a forecast period that has happened:
 *      one query each, through a governed semantic query (no AI).
 *   3. Certified saved queries with a time field: one query each, the saved
 *      query exactly as certified (no AI). Each measure it returns is one number.
 *
 * At most WHAT_CHANGED_MAX_WATCHED numbers, in that order; the rest are counted
 * and named as not checked.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  evaluateMonitors,
  figureLabel,
  findAppDocuments,
  findDashboardsForApp,
  loadAppDocument,
  loadDashboardDocument,
  type AppDocument,
  type AppMonitor,
  type DQLManifest,
  type ManifestBlock,
  type SeriesTileGrain,
  type SeriesTileUnit,
  type StoryBindingCatalog,
} from '@zlens/core';
import { forecastUnitFromColumnsMeta, type ForecastLedgerEntryV1 } from '@zlens/agent';
import { readDigestState } from '../schedule/app-digest.js';
import { dayOf, formatDay, inferGrain, isGrain, periodEnd, startOfPeriod } from './periods.js';
import { WHAT_CHANGED_MAX_WATCHED, type WatchedAlertV1 } from './what-changed.js';

/** A certified saved query to read once. */
export interface CertifiedQueryReading {
  kind: 'certified_query';
  key: string;
  name: string;
  path: string;
  label: string;
  timeField?: string;
  grain?: SeriesTileGrain;
  /** Numbers it is expected to return (its declared measures, else one). */
  numbers: number;
}

/** A forecast series from the ledger to read once: its metric by its date field at its grain. */
export interface LedgerSeriesReading {
  kind: 'forecast_ledger';
  key: string;
  metricRef: string;
  label: string;
  grain: SeriesTileGrain;
  /** The date field the forecast read, when its entries recorded it. */
  timeField?: string;
  filters: string;
  entries: ForecastLedgerEntryV1[];
  numbers: 1;
}

export type WatchedReading = CertifiedQueryReading | LedgerSeriesReading;

export interface WatchedPlan {
  readings: WatchedReading[];
  alerts: WatchedAlertV1[];
  /** Numbers left out by the cap. */
  capLeft: number;
  /** What a check will cost: numbers watched and warehouse queries. */
  estimate: { numbers: number; queries: number };
}

const humanLabel = (name: string) => {
  const words = name.replace(/[_\s]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
};

const TIME_CHARTS = new Set(['line', 'area']);

/** A certified saved query with a time field, or undefined when it is not one. */
export function certifiedQueryReading(projectRoot: string, block: ManifestBlock): CertifiedQueryReading | undefined {
  if (block.status !== 'certified' || block.certificationSourceChanged) return undefined;
  // A saved query that needs a value from the person cannot be read on its own.
  if ((block.parameters ?? []).some((parameter) => parameter.required && parameter.default === undefined)) return undefined;
  // A Dataset keyed by anything besides its date (order lines, customer by day) is a source for tiles, not one
  // number over time: only a Dataset with one row per period is watched.
  const grainKeys = block.datasetGrain?.keys ?? [];
  const dateNames = new Set([block.datasetGrain?.timeBucketBy, ...(block.datasetFields ?? []).filter((field) => field.role === 'time').map((field) => field.name)].filter(Boolean));
  if (grainKeys.some((key) => !dateNames.has(key))) return undefined;
  let source = '';
  try { source = readFileSync(join(projectRoot, block.filePath), 'utf-8'); } catch { return undefined; }
  const semantic = /\btype\s*=\s*"semantic"/i.test(source);
  const declared = (key: string) => new RegExp(`\\b${key}\\s*=\\s*"([^"]+)"`, 'i').exec(source)?.[1]?.trim();
  const granularity = semantic ? declared('granularity')?.toLowerCase() : undefined;
  const timeField = (semantic ? declared('time_dimension') : undefined)
    ?? block.datasetFields?.find((field) => field.role === 'time' || field.type === 'date' || field.type === 'timestamp')?.name;
  const grainHint = [granularity, block.datasetGrain?.timeGrain?.toLowerCase(), block.grain?.toLowerCase()].find(isGrain);
  const hasTime = Boolean(timeField || grainHint || block.pattern === 'trend' || TIME_CHARTS.has(block.chartType ?? ''));
  if (!hasTime) return undefined;
  const semanticMetrics = semantic ? (/\bmetrics\s*=\s*\[([^\]]*)\]/i.exec(source)?.[1]?.match(/"[^"]+"/g)?.length ?? 0) : 0;
  return {
    kind: 'certified_query',
    key: `query:${block.name}`,
    name: block.name,
    path: block.filePath,
    label: humanLabel(block.name),
    ...(timeField ? { timeField } : {}),
    ...(grainHint ? { grain: grainHint } : {}),
    numbers: Math.max(1, semanticMetrics || block.datasetMeasures?.length || 1),
  };
}

/**
 * The ledger's forecast series with a forecast period that has happened (and,
 * after a first visit, happened since the last one), each read once.
 */
export function ledgerSeriesReadings(entries: readonly ForecastLedgerEntryV1[], input: { now: Date; since?: string }): LedgerSeriesReading[] {
  const today = formatDay(input.now);
  const groups = new Map<string, ForecastLedgerEntryV1[]>();
  for (const entry of entries) {
    // A forecast read on another date field is another series.
    const key = `${entry.metric.ref}|${entry.grain}|${entry.filters}${entry.timeField ? `|${entry.timeField}` : ''}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const out: LedgerSeriesReading[] = [];
  for (const [key, group] of groups) {
    const first = group[0]!;
    if (!isGrain(first.grain)) continue;
    const happened = group.some((entry) => {
      const end = periodEnd(entry.period, first.grain);
      return end <= today && (!entry.lastPeriod || entry.lastPeriod < entry.period) && (!input.since || end > input.since.slice(0, 10));
    });
    if (!happened) continue;
    out.push({ kind: 'forecast_ledger', key: `forecast:${key}`, metricRef: first.metric.ref, label: humanLabel(first.metric.label), grain: first.grain, ...(first.timeField ? { timeField: first.timeField } : {}), filters: first.filters, entries: group, numbers: 1 });
  }
  return out.sort((left, right) => left.key.localeCompare(right.key));
}

/** A monitor's condition in words, from the figure its schedule's last run stored (only for a threshold). */
function storedMessage(monitor: AppMonitor, stored: { value: number | string | null; display: string; label: string } | undefined): string | undefined {
  if (!stored || monitor.when.kind !== 'threshold') return undefined;
  const catalog: StoryBindingCatalog = {
    [monitor.binding]: {
      key: monitor.binding,
      tileId: monitor.binding.split('.')[0] ?? monitor.binding,
      label: stored.label,
      kind: typeof stored.value === 'number' ? 'number' : 'text',
      value: stored.value,
      display: stored.display,
      ...(stored.display.trim().endsWith('%') ? { unit: { kind: 'percent' as const } } : {}),
    },
  };
  const [evaluation] = evaluateMonitors([monitor], catalog);
  return evaluation?.status === 'breached' ? evaluation.message : undefined;
}

/** Every monitor on the Apps this person may open, as its schedule's last run left it. */
export async function watchedAlerts(projectRoot: string, options: { baselineOwner?: string; mayOpenApp?: (app: AppDocument) => Promise<boolean> | boolean } = {}): Promise<WatchedAlertV1[]> {
  const alerts: WatchedAlertV1[] = [];
  for (const file of findAppDocuments(projectRoot)) {
    const { document } = loadAppDocument(file);
    if (!document?.schedules?.some((schedule) => schedule.monitors?.length)) continue;
    if (options.mayOpenApp && !(await options.mayOpenApp(document))) continue;
    const titles = new Map(findDashboardsForApp(file.slice(0, -'/dql.app.json'.length))
      .map((path) => loadDashboardDocument(path).document)
      .filter((page): page is NonNullable<typeof page> => Boolean(page))
      .map((page) => [page.id, page.metadata.title] as const));
    for (const schedule of document.schedules ?? []) {
      if (schedule.enabled === false || !schedule.monitors?.length) continue;
      const state = readDigestState(projectRoot, document.id, options.baselineOwner ? `${schedule.id}~${options.baselineOwner}` : schedule.id);
      for (const monitor of schedule.monitors) {
        const stored = state?.values[monitor.binding];
        const label = monitor.label ?? (stored ? figureLabel(stored.label) : humanLabel(monitor.binding.split('.').slice(1).join('.') || monitor.binding));
        const firingSince = state?.firingSince?.[monitor.id];
        const message = firingSince ? storedMessage(monitor, stored) : undefined;
        alerts.push({
          id: `alert:${document.id}:${schedule.id}:${monitor.id}`,
          label,
          source: { kind: 'app_monitor', appId: document.id, appName: document.name, pageId: schedule.dashboard, pageTitle: titles.get(schedule.dashboard) ?? schedule.dashboard, scheduleId: schedule.id, monitorId: monitor.id },
          condition: monitor.when,
          ...(state?.runAt ? { lastRunAt: state.runAt } : {}),
          ...(firingSince ? { firingSince } : {}),
          ...(message ? { message } : {}),
        });
      }
    }
  }
  return alerts.sort((left, right) => left.id.localeCompare(right.id));
}

/** What to watch, in order, within the cap. Reads files only: no warehouse query. */
export async function planWatched(input: {
  projectRoot: string;
  manifest: DQLManifest | undefined;
  ledger: readonly ForecastLedgerEntryV1[];
  now: Date;
  since?: string;
  baselineOwner?: string;
  mayOpenApp?: (app: AppDocument) => Promise<boolean> | boolean;
  max?: number;
}): Promise<WatchedPlan> {
  const max = input.max ?? WHAT_CHANGED_MAX_WATCHED;
  let numbers = 0;
  let capLeft = 0;
  const alerts: WatchedAlertV1[] = [];
  for (const alert of await watchedAlerts(input.projectRoot, { ...(input.baselineOwner ? { baselineOwner: input.baselineOwner } : {}), ...(input.mayOpenApp ? { mayOpenApp: input.mayOpenApp } : {}) })) {
    if (numbers < max) { alerts.push(alert); numbers += 1; } else capLeft += 1;
  }
  const candidates: WatchedReading[] = [
    ...ledgerSeriesReadings(input.ledger, { now: input.now, ...(input.since ? { since: input.since } : {}) }),
    ...Object.values(input.manifest?.blocks ?? {})
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((block) => certifiedQueryReading(input.projectRoot, block))
      .filter((reading): reading is CertifiedQueryReading => Boolean(reading)),
  ];
  const readings: WatchedReading[] = [];
  for (const reading of candidates) {
    if (numbers < max) { readings.push(reading); numbers += reading.numbers; } else capLeft += reading.numbers;
  }
  return { readings, alerts, capLeft, estimate: { numbers: Math.min(numbers, max), queries: readings.length } };
}

// ─── Readings into series ────────────────────────────────────────────────────

export interface ResultLike {
  columns: unknown[];
  rows: unknown[];
  truncated?: boolean;
  columnsMeta?: unknown;
}

export interface ReadSeries {
  column: string;
  label: string;
  grain: SeriesTileGrain;
  unit?: SeriesTileUnit;
  rows: Array<{ period: string; value: number | null }>;
  cut?: boolean;
}

const NUMERIC_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

function numberOf(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && NUMERIC_TEXT.test(value.trim())) return Number(value.trim());
  if (typeof value === 'object' && !(value instanceof Date)) {
    const text = String(value);
    return NUMERIC_TEXT.test(text) ? Number(text) : undefined;
  }
  return undefined;
}

function columnName(column: unknown): string {
  if (typeof column === 'string') return column;
  const name = column && typeof column === 'object' ? (column as { name?: unknown }).name : undefined;
  return typeof name === 'string' ? name : '';
}

/**
 * The series in a reading: one date column and each numeric column by it.
 * Refused, with why, when the result is not one series over time (another
 * column splits it, or a period has more than one row).
 */
export function seriesFromResult(result: ResultLike, hints: { timeField?: string; grain?: SeriesTileGrain } = {}): { series: ReadSeries[] } | { problem: string } {
  const names = result.columns.map(columnName);
  const records = result.rows.map((row) => (Array.isArray(row)
    ? Object.fromEntries(names.map((name, index) => [name, row[index]]))
    : (row && typeof row === 'object' ? row as Record<string, unknown> : {})));
  if (!records.length) return { problem: 'The saved query returned no rows.' };
  const lower = (name: string) => name.toLowerCase();
  const isDateColumn = (name: string) => {
    const values = records.map((record) => record[name]).filter((value) => value !== null && value !== undefined);
    return values.length > 0 && values.every((value) => dayOf(value) !== undefined);
  };
  const hinted = hints.timeField ? names.find((name) => lower(name) === lower(hints.timeField!) || lower(name).startsWith(`${lower(hints.timeField!)}_`)) : undefined;
  const timeColumn = hinted && isDateColumn(hinted) ? hinted : names.find(isDateColumn);
  if (!timeColumn) return { problem: 'The saved query returns no date column, so it has no history to check.' };
  const numeric = names.filter((name) => name !== timeColumn && records.every((record) => numberOf(record[name]) !== undefined) && records.some((record) => typeof numberOf(record[name]) === 'number'));
  if (!numeric.length) return { problem: 'The saved query returns no number by date.' };
  const splitting = names.filter((name) => name !== timeColumn && !numeric.includes(name)
    && new Set(records.map((record) => String(record[name] ?? ''))).size > 1);
  if (splitting.length) return { problem: `The saved query splits its numbers by ${splitting.map((name) => humanLabel(name).toLowerCase()).join(' and ')}, so there is no single number over time to check.` };
  const days = records.map((record) => dayOf(record[timeColumn])!);
  const grain = hints.grain ?? inferGrain(days);
  if (!grain) return { problem: 'The saved query has more than one row for a date, so it is not one series over time.' };
  const periods = days.map((day) => formatDay(startOfPeriod(day, grain)));
  if (new Set(periods).size !== periods.length) return { problem: `The saved query has more than one row for a ${grain}, so it is not one series over time.` };
  return {
    series: numeric.map((column) => {
      const unit = forecastUnitFromColumnsMeta(result.columnsMeta, column);
      return {
        column,
        label: humanLabel(column),
        grain,
        ...(unit ? { unit } : {}),
        rows: records.map((record, index) => ({ period: periods[index]!, value: numberOf(record[column]) ?? null })),
        ...(result.truncated ? { cut: true } : {}),
      };
    }),
  };
}

// ─── A ledger series as a governed semantic query ───────────────────────────

interface SemanticLayerLike {
  getMetric(name: string): { name: string; table: string; cube?: string; aggTimeDimension?: string } | undefined;
  listTimeDimensions(): Array<{ name: string; table: string; cube?: string; primaryTime?: boolean; granularities?: string[] }>;
}

const SAFE_VALUE = /^[^"\n\r,[\]=]{1,120}$/;

/**
 * The semantic query that reads a ledger series again: its metric by its one
 * date field at its grain, under the forecast's own filters. Refused, with
 * why, when the metric, its date field or a filter cannot be stated that way.
 */
export function ledgerSeriesSource(layer: SemanticLayerLike | undefined, reading: Pick<LedgerSeriesReading, 'metricRef' | 'grain' | 'filters' | 'key' | 'timeField'>): { source: string; timeField: string } | { problem: string } {
  if (!layer) return { problem: 'There is no semantic layer to read the forecast metric from.' };
  const ref = reading.metricRef.replace(/^metric:/, '');
  const metric = layer.getMetric(ref.split('.').pop() ?? ref) ?? layer.getMetric(ref);
  if (!metric) return { problem: 'The forecast metric is no longer in the semantic layer.' };
  const dates = layer.listTimeDimensions().filter((dimension) => (metric.cube && dimension.cube === metric.cube) || dimension.table === metric.table);
  // The metric's own date field decides (its aggregation time dimension); else the one primary or only date of its table.
  const own = metric.aggTimeDimension ? dates.filter((dimension) => dimension.name === metric.aggTimeDimension) : [];
  if (metric.aggTimeDimension && !own.length) dates.push({ name: metric.aggTimeDimension, table: metric.table, ...(metric.cube ? { cube: metric.cube } : {}) });
  const primary = dates.filter((dimension) => dimension.primaryTime);
  // The date field the forecast recorded decides first: it is the one its history was read on.
  const recorded = reading.timeField ? reading.timeField.replace(/^[a-z_]+:/i, '').split('.').pop() : undefined;
  if (recorded && !dates.some((dimension) => dimension.name === recorded)) {
    return { problem: `The forecast read its history by ${recorded.replace(/_+/g, ' ')}, which is no longer a date field of the forecast metric.` };
  }
  const choices = recorded
    ? dates.filter((dimension) => dimension.name === recorded)
    : metric.aggTimeDimension ? dates.filter((dimension) => dimension.name === metric.aggTimeDimension) : primary.length ? primary : dates;
  const names = [...new Set(choices.map((dimension) => dimension.name))];
  if (names.length !== 1) return { problem: names.length ? 'The forecast metric has more than one date field, so the list cannot tell which one the forecast read.' : 'The forecast metric has no date field.' };
  const time = choices.find((dimension) => dimension.name === names[0])!;
  if (time.granularities?.length && !time.granularities.includes(reading.grain)) return { problem: `The date field of the forecast metric has no ${reading.grain}s.` };
  let filters: Array<{ ref?: unknown; op?: unknown; values?: unknown }> = [];
  try { filters = JSON.parse(reading.filters || '[]'); } catch { return { problem: 'The forecast filters could not be read.' }; }
  const requested: string[] = [];
  for (const filter of Array.isArray(filters) ? filters : []) {
    const values = Array.isArray(filter.values) ? filter.values.map(String) : [];
    const dimension = typeof filter.ref === 'string' ? filter.ref.replace(/^dimension:/, '').split('.').pop() : undefined;
    if (!dimension || !/^[A-Za-z0-9_]+$/.test(dimension) || !['eq', 'in'].includes(String(filter.op)) || values.length !== 1 || !SAFE_VALUE.test(values[0]!)) {
      return { problem: 'The forecast was asked with a filter this list cannot read again. Ask it again in Ask to score it.' };
    }
    requested.push(`"${dimension} = ${values[0]!.trim()}"`);
  }
  const blockName = `what_changed_${metric.name.replace(/[^A-Za-z0-9_]/g, '_')}_${reading.grain}`;
  const source = [
    '// dql-format: 1',
    '',
    `block "${blockName}" {`,
    '  type = "semantic"',
    `  metrics = ["${metric.name}"]`,
    `  time_dimension = "${time.name}"`,
    `  granularity = "${reading.grain}"`,
    ...(requested.length ? [`  requested_filters = [${requested.join(', ')}]`] : []),
    '}',
    '',
  ].join('\n');
  return { source, timeField: time.name };
}
