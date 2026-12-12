/**
 * THE NOTEBOOK'S BREAKDOWN AND FORECAST CELLS ON THE SERVER (advanced
 * analytics, the ZLens app for Snowflake only).
 *
 * Two routes, both behind the `advancedAnalytics` switch (the runtime does not
 * route them at all when it is off):
 *
 * - `POST /api/notebook/analysis-cells/fields` names the fields of a cell's
 *   source, so the person can pick the measure, the date and the fields to
 *   split by.
 * - `POST /api/notebook/analysis-cells/run` runs the cell: its statements in
 *   order (`@zlens/notebook` analysis-cells), each through the same execution
 *   boundary as a SQL cell, then the fold (`@zlens/agent`). The answer holds
 *   every statement exactly as executed and its rows (to the notebook's row
 *   limit), so the cell can show "SQL this ran" and its intermediate tables.
 *
 * The first label says who vouches for the numbers, from the source alone:
 * From Metrics for a certified saved query or a governed metric, AI-generated
 * for SQL the AI wrote, and "From your SQL" for a person's own SQL (none of the
 * trust labels fits it, and a forecast never carries the word Certified). A
 * notebook cell never shows Certified: a certified breakdown needs an approved
 * recipe (Ask), and a forecast is never Certified (D4). A refused result is Not
 * in this data with its reason.
 */
import type { SemanticLayer } from '@zlens/core';
import { TRUST_LABELS, type ForecastTileAnswered, type ForecastTileRefused } from '@zlens/core';
import {
  ANALYSIS_CELL_DEFAULT_LEVEL,
  ANALYSIS_CELL_MAX_DIMENSIONS,
  ANALYSIS_CELL_ROW_LIMIT,
  analysisBaseSql,
  analysisCellConfigProblems,
  analysisColumnRef,
  analysisFilterWords,
  breakdownPeriods,
  breakdownSegmentsStatement,
  breakdownTotalsStatement,
  coverageStatement,
  forecastDataLimit,
  forecastHistoryEnd,
  forecastHistoryStart,
  forecastSeriesStatement,
  formatCalendarDay,
  isAnalysisCellType,
  latestCompletePeriodStart,
  parseCalendarDay,
  periodLabel,
  readAnalysisCellConfig,
  readsAnotherCell,
  type AnalysisCellConfigV1,
  type AnalysisCellFilterV1,
  type AnalysisCellKind,
  type AnalysisCellSourceV1,
  type AnalysisFieldRef,
  type AnalysisSqlFilter,
  type AnalysisSqlMeasure,
  type AnalysisStatementPlan,
  type CalendarDay,
} from '@zlens/notebook';
import { foldBreakdownCell, foldForecastCell, type BreakdownCellResultV1 } from '@zlens/agent';

export const ANALYSIS_CELL_FIELDS_PATH = '/api/notebook/analysis-cells/fields';
export const ANALYSIS_CELL_RUN_PATH = '/api/notebook/analysis-cells/run';

type Rows = Array<Record<string, unknown>>;

/** Who vouches for a cell's numbers. Never Certified in a notebook cell. */
export type AnalysisCellTrustId = 'governed' | 'ai_generated' | 'own_sql' | 'not_in_this_data';

export const ANALYSIS_CELL_TRUST_WORDS: Record<AnalysisCellTrustId, string> = {
  governed: TRUST_LABELS.governed.base,
  ai_generated: 'AI-generated',
  own_sql: 'From your SQL',
  not_in_this_data: 'Not in this data',
};

/** The cell above, as the page holds it (the server cannot read a notebook that is not saved yet). */
export interface AnalysisSourceCellInput {
  name: string;
  type: 'sql' | 'dql';
  content: string;
  /** The page knows the AI wrote this cell (Ask AI, a chat cell, an accepted AI draft). */
  aiWritten?: boolean;
}

/** What the runtime gives this module: its compile of a cell, its warehouse, its semantic layer. */
export interface AnalysisCellDeps {
  driver?: string;
  today?: () => Date;
  /** The server's own compile of a SQL or DQL cell (a `@block(...)` reference included) to the SQL it runs. */
  compileCell(cell: { name: string; type: 'sql' | 'dql'; content: string }): Promise<CompiledAnalysisSource | { refused: string }>;
  semanticLayer(): SemanticLayer | undefined;
  tableMapping(): Promise<Record<string, string> | undefined>;
  /** Run one statement through the notebook's execution boundary; `executedSql` is the statement the warehouse received. */
  runStatement(sql: string): Promise<{ executedSql: string; columns: string[]; rows: Rows; rowCount: number }>;
}

export interface CompiledAnalysisSource {
  sql: string;
  /** The saved query a `@block(...)` cell reads, with its lifecycle status. */
  block?: { name: string; status?: string; tags?: string[] };
}

interface ResolvedSource {
  baseSql: string;
  trust: Exclude<AnalysisCellTrustId, 'not_in_this_data'>;
  label: string;
  /** A field of the source as SQL. */
  ref(name: string): AnalysisFieldRef;
  /** A metric source: what it measures, and whether it adds up over days and segments. */
  metric?: { name: string; label: string; additive: boolean };
  /** The filters the statements still apply (a metric applies its own when it compiles). */
  filters: AnalysisSqlFilter[];
  note?: string;
}

type Answer = { status: number; body: unknown };
const refuse = (status: number, code: string, error: string): Answer => ({ status, body: { ok: false, code, error } });

export interface AnalysisFieldV1 { name: string; kind: 'time' | 'number' | 'text' }

export interface AnalysisStatementRunV1 {
  id: string;
  purpose: AnalysisStatementPlan['purpose'];
  title: string;
  dimension?: string;
  /** The statement exactly as the warehouse received it. */
  sql: string;
  columns: string[];
  /** At most the notebook's row limit. */
  rows: Rows;
  rowCount: number;
  /** The statement returned more rows than the notebook keeps. */
  cut: boolean;
  durationMs: number;
  error?: string;
}

export interface AnalysisCellRunV1 {
  version: 1;
  kind: AnalysisCellKind;
  trust: { id: AnalysisCellTrustId; words: string };
  source: { kind: AnalysisCellSourceV1['kind']; label: string };
  result: BreakdownCellResultV1 | ForecastTileAnswered | ForecastTileRefused;
  statements: AnalysisStatementRunV1[];
  notes: string[];
  ranAt: string;
}

const SAFE_ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ADDITIVE_METRIC_TYPES = new Set(['sum', 'count']);
const humanLabel = (field: string) => field.replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim();

/** The page's source cell from a request body, or undefined. */
function readSourceCell(value: unknown): AnalysisSourceCellInput | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if ((record.type !== 'sql' && record.type !== 'dql') || typeof record.content !== 'string' || typeof record.name !== 'string') return undefined;
  return { name: record.name, type: record.type, content: record.content, ...(record.aiWritten === true ? { aiWritten: true } : {}) };
}

async function resolveSource(
  deps: AnalysisCellDeps,
  source: AnalysisCellSourceV1,
  sourceCell: AnalysisSourceCellInput | undefined,
  metricShape?: { timeField?: string; granularity: string; dimensions: string[]; filters?: AnalysisCellFilterV1[] },
): Promise<ResolvedSource | { refused: string }> {
  const quoted = (name: string) => analysisColumnRef(name, deps.driver);
  if (source.kind === 'metric') {
    const layer = deps.semanticLayer();
    const metric = layer?.getMetric(source.name);
    if (!layer || !metric) return { refused: `There is no metric named ${source.name} in this project.` };
    const additive = ADDITIVE_METRIC_TYPES.has(String(metric.type));
    if (!metricShape) return { baseSql: '', trust: 'governed', label: `the metric ${metric.label || metric.name}`, ref: (name) => name, metric: { name: metric.name, label: metric.label || humanLabel(metric.name), additive }, filters: [] };
    if (!metricShape.timeField) return { refused: 'Choose the metric\'s date field.' };
    const filters = metricShape.filters ?? [];
    for (const name of [metric.name, metricShape.timeField, ...metricShape.dimensions, ...filters.map((filter) => filter.field)]) {
      if (!SAFE_ALIAS.test(name)) return { refused: `${name} is not a plain field name, so this cell cannot read it from the metric.` };
    }
    // The metric applies the filters itself, as Ask's governed answers do: a filter it cannot apply refuses the cell.
    const composed = layer.composeQuery({
      metrics: [metric.name],
      dimensions: metricShape.dimensions,
      timeDimension: { name: metricShape.timeField, granularity: metricShape.granularity },
      ...(filters.length ? { filters: filters.map((filter) => ({ dimension: filter.field, operator: filter.op, values: [...filter.values] })) } : {}),
      driver: deps.driver,
      tableMapping: await deps.tableMapping(),
    });
    if (!composed?.sql) {
      return { refused: `${metric.label || metric.name} cannot be computed by ${[metricShape.timeField, ...metricShape.dimensions].join(', ')}${metricShape.granularity === 'day' ? '' : ` per ${metricShape.granularity}`}${filters.length ? ` with only the rows where ${filters.map(analysisFilterWords).join(' and ')}` : ''} here. Choose fields of the metric's own table and a period its date allows, or use a certified saved query.` };
    }
    if (composed.joins.length || (composed.joinPath?.length ?? 0) > 0 || composed.strategy === 'aggregate_islands') {
      return { refused: `${metric.label || metric.name} by these fields needs a join between tables, which this cell does not run. Choose fields of the metric's own table, or use a certified saved query.` };
    }
    const timeAlias = `${metricShape.timeField}_${metricShape.granularity}`;
    return {
      baseSql: composed.sql,
      trust: 'governed',
      label: `the metric ${metric.label || metric.name}`,
      // The compiler projects unquoted aliases: read them unquoted, so a warehouse that folds case (Snowflake) still finds them.
      ref: (name) => (name === metricShape.timeField ? timeAlias : name),
      metric: { name: metric.name, label: metric.label || humanLabel(metric.name), additive },
      filters: [],
    };
  }

  const cellInput = source.kind === 'saved_query'
    ? { name: source.name, type: 'dql' as const, content: `@block(${JSON.stringify(source.name)})` }
    : sourceCell && sourceCell.name === source.cellName ? sourceCell : undefined;
  if (!cellInput) return { refused: `The cell ${source.kind === 'cell' ? source.cellName : ''} is not above this one any more. Choose the source again.` };
  if (readsAnotherCell(cellInput.content)) return { refused: `The cell ${cellInput.name} reads another cell ({{…}}). Point this cell at a cell that runs on its own.` };
  const compiled = await deps.compileCell(cellInput);
  if ('refused' in compiled) return compiled;
  const certified = compiled.block?.status === 'certified';
  if (source.kind === 'saved_query') {
    if (!compiled.block) return { refused: `There is no saved query named ${source.name}.` };
    if (!certified) return { refused: `${compiled.block.name} is not certified${compiled.block.status ? ` (it is ${compiled.block.status.replace(/_/g, ' ')})` : ''}, so it cannot be a source here. Run it in a cell and choose that cell instead.` };
  }
  const aiWritten = source.kind === 'cell' && (sourceCell?.aiWritten === true || Boolean(compiled.block?.tags?.includes('ask-generated')));
  const trust: ResolvedSource['trust'] = certified ? 'governed' : aiWritten ? 'ai_generated' : 'own_sql';
  return {
    baseSql: compiled.sql,
    trust,
    label: source.kind === 'saved_query' || compiled.block
      // The label above says who vouches; the source line names the source only (a forecast never carries the word Certified).
      ? `the saved query ${compiled.block!.name}`
      : `the cell ${cellInput.name}`,
    ref: quoted,
    filters: (metricShape?.filters ?? []).map((filter) => ({ ref: quoted(filter.field), op: filter.op, values: [...filter.values] })),
  };
}

function classify(rows: Rows, column: string): AnalysisFieldV1['kind'] {
  let seen = 0;
  let dates = 0;
  let numbers = 0;
  for (const row of rows) {
    const value = row[column];
    if (value === null || value === undefined || value === '') continue;
    seen += 1;
    if (value instanceof Date || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}([ T]|$)/.test(value))) dates += 1;
    else if (typeof value === 'number' || typeof value === 'bigint' || (typeof value === 'string' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value))) numbers += 1;
  }
  if (seen === 0) return 'text';
  if (dates === seen) return 'time';
  if (numbers === seen) return 'number';
  return 'text';
}

/** The fields a source offers: time, number and text columns (or a metric's own fields). */
export async function describeAnalysisSource(deps: AnalysisCellDeps, body: Record<string, unknown>): Promise<Answer> {
  const config = readAnalysisCellConfig({ source: body.source });
  if (!config.source) return refuse(400, 'ANALYSIS_SOURCE_MISSING', 'Choose where the numbers come from.');
  const resolved = await resolveSource(deps, config.source, readSourceCell(body.sourceCell));
  if ('refused' in resolved) return refuse(422, 'ANALYSIS_SOURCE_REFUSED', resolved.refused);
  if (resolved.metric) {
    const layer = deps.semanticLayer()!;
    const metric = layer.getMetric(resolved.metric.name)!;
    const own = layer.listDimensions().filter((dimension) => dimension.table === metric.table && SAFE_ALIAS.test(dimension.name));
    const isTime = (dimension: { type?: string; isTimeDimension?: boolean }) => Boolean(dimension.isTimeDimension) || dimension.type === 'date';
    const fields: AnalysisFieldV1[] = [
      ...own.filter(isTime).map((dimension) => ({ name: dimension.name, kind: 'time' as const })),
      ...own.filter((dimension) => !isTime(dimension)).map((dimension) => ({ name: dimension.name, kind: 'text' as const })),
    ];
    return { status: 200, body: { ok: true, trust: { id: resolved.trust, words: ANALYSIS_CELL_TRUST_WORDS[resolved.trust] }, source: { kind: config.source.kind, label: resolved.label }, metric: { name: resolved.metric.name, label: resolved.metric.label, additive: resolved.metric.additive }, fields } };
  }
  const probe = await deps.runStatement(`WITH source AS (\n${analysisBaseSql(resolved.baseSql)}\n)\nSELECT *\nFROM source\nLIMIT 50`);
  const fields = probe.columns.map((name) => ({ name, kind: classify(probe.rows, name) }));
  return { status: 200, body: { ok: true, trust: { id: resolved.trust, words: ANALYSIS_CELL_TRUST_WORDS[resolved.trust] }, source: { kind: config.source.kind, label: resolved.label }, fields } };
}

async function runOne(deps: AnalysisCellDeps, plan: AnalysisStatementPlan): Promise<AnalysisStatementRunV1> {
  const started = Date.now();
  const base = { id: plan.id, purpose: plan.purpose, title: plan.title, ...(plan.dimension ? { dimension: plan.dimension } : {}) };
  try {
    const result = await deps.runStatement(plan.sql);
    const rowCount = Math.max(result.rowCount, result.rows.length);
    return {
      ...base, sql: result.executedSql, columns: result.columns,
      rows: result.rows.slice(0, ANALYSIS_CELL_ROW_LIMIT), rowCount: Math.min(rowCount, ANALYSIS_CELL_ROW_LIMIT + 1),
      cut: rowCount > ANALYSIS_CELL_ROW_LIMIT, durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ...base, sql: plan.sql, columns: [], rows: [], rowCount: 0, cut: false, durationMs: Date.now() - started,
      error: error instanceof Error && error.message ? error.message : 'The statement did not run.',
    };
  }
}

interface CellMeasure { sql: AnalysisSqlMeasure; field: string; label: string; kind: 'sum' | 'count' | 'rate'; additive: boolean }

function measureFor(resolved: ResolvedSource, config: AnalysisCellConfigV1): CellMeasure | { refused: string } {
  if (resolved.metric) return { sql: { kind: 'sum', value: resolved.ref(resolved.metric.name) }, field: resolved.metric.name, label: resolved.metric.label, kind: 'sum', additive: resolved.metric.additive };
  const measure = config.measure;
  if (!measure) return { refused: 'Choose what to measure.' };
  if (measure.kind === 'count') return { sql: { kind: 'count' }, field: 'rows', label: 'Rows', kind: 'count', additive: true };
  if (measure.kind === 'sum') return { sql: { kind: 'sum', value: resolved.ref(measure.column) }, field: measure.column, label: humanLabel(measure.column), kind: 'sum', additive: true };
  return {
    sql: { kind: 'rate', numerator: resolved.ref(measure.numerator), denominator: resolved.ref(measure.denominator) },
    field: measure.numerator,
    label: `${humanLabel(measure.numerator)} per ${humanLabel(measure.denominator)}`,
    kind: 'rate',
    additive: false,
  };
}

/** Run a breakdown or forecast cell: its statements in order, then the fold. */
export async function runAnalysisCell(deps: AnalysisCellDeps, body: Record<string, unknown>): Promise<Answer> {
  if (!isAnalysisCellType(body.kind)) return refuse(400, 'ANALYSIS_CELL_KIND', 'Unknown analysis cell.');
  const kind = body.kind;
  const config = readAnalysisCellConfig(body.config);
  const problems = analysisCellConfigProblems(kind, config);
  if (problems.length) return refuse(422, 'ANALYSIS_CELL_INCOMPLETE', problems.join(' '));
  const today = deps.today?.() ?? new Date();
  const dimensions = (config.dimensions ?? []).slice(0, ANALYSIS_CELL_MAX_DIMENSIONS);
  const resolved = await resolveSource(deps, config.source!, readSourceCell(body.sourceCell), {
    timeField: config.timeField,
    granularity: kind === 'breakdown' ? 'day' : config.grain!,
    dimensions: kind === 'breakdown' ? dimensions : [],
    ...(config.filters?.length ? { filters: config.filters } : {}),
  });
  if ('refused' in resolved) return refuse(422, 'ANALYSIS_SOURCE_REFUSED', resolved.refused);
  const measure = measureFor(resolved, config);
  if ('refused' in measure) return refuse(422, 'ANALYSIS_CELL_INCOMPLETE', measure.refused);
  const notes: string[] = [];
  const filterWords = (config.filters ?? []).map(analysisFilterWords);
  if (filterWords.length) notes.push(`Only the rows where ${filterWords.join(' and ')}.`);
  const sqlInput = {
    baseSql: resolved.baseSql, driver: deps.driver, time: resolved.ref(config.timeField!), measure: measure.sql,
    ...(resolved.filters.length ? { filters: resolved.filters } : {}),
  };
  const statements: AnalysisStatementRunV1[] = [];
  // A statement that did not run stops the cell; the answer still lists every statement so far, as executed.
  const failed = (run: AnalysisStatementRunV1): Answer => ({ status: 422, body: { ok: false, code: 'ANALYSIS_STATEMENT_FAILED', error: `${run.title} did not run: ${run.error}`, details: { statements } } });
  const sourceView = { kind: config.source!.kind, label: resolved.label };

  if (kind === 'forecast') {
    // Where the data ends first: the history is read back from the data's last day, never from today's date (G2).
    const coverage = await runOne(deps, coverageStatement(sqlInput));
    statements.push(coverage);
    if (coverage.error) return failed(coverage);
    const lastDataDay = parseCalendarDay(coverage.rows[0] ? Object.entries(coverage.rows[0]).find(([key]) => key.toLowerCase() === 'last_day')?.[1] : undefined);
    const forecastMeasure = { field: measure.field, label: measure.label };
    if (!lastDataDay) {
      const message = `The source has no rows with a ${humanLabel(config.timeField!)}${filterWords.length ? ` where ${filterWords.join(' and ')} (values are matched exactly, capitals included)` : ''}, so there is no history to forecast from.`;
      const result: ForecastTileRefused = { version: 1, status: 'refused', measure: forecastMeasure, grain: config.grain!, history: [], checks: [], reason: 'no_history', message };
      const run: AnalysisCellRunV1 = { version: 1, kind, trust: { id: 'not_in_this_data', words: ANALYSIS_CELL_TRUST_WORDS.not_in_this_data }, source: sourceView, result, statements, notes, ranAt: today.toISOString() };
      return { status: 200, body: { ok: true, run } };
    }
    const todayDay = dayOf(today);
    const end = forecastHistoryEnd({ grain: config.grain!, lastDataDay, today: todayDay });
    const limit = forecastDataLimit({ lastDataDay, today: todayDay });
    const series = await runOne(deps, forecastSeriesStatement({ ...sqlInput, grain: config.grain!, from: forecastHistoryStart({ grain: config.grain!, today: end }) }));
    statements.push(series);
    if (series.error) return failed(series);
    const result = foldForecastCell({
      measure: forecastMeasure,
      grain: config.grain!,
      horizon: config.horizon ?? 1,
      level: config.level ?? ANALYSIS_CELL_DEFAULT_LEVEL,
      additive: measure.additive,
      // A metric's statement returns one value whatever its type; only a rate returns its parts.
      rate: measure.kind === 'rate',
      rows: series.rows,
      ...(series.cut ? { totalRows: series.rowCount } : {}),
      ...(measure.kind === 'rate' ? { unit: { kind: 'percent' as const } } : {}),
      // A period the data has not reached the end of is still running, as on the day the data ends.
      today: new Date(Date.UTC(limit.year, limit.month - 1, limit.day)),
    });
    if (formatCalendarDay(limit) < formatCalendarDay(todayDay)) {
      notes.push(`The data runs through ${periodLabel(lastDataDay, 'day')}, so the history ends there and the forecast starts after it.`);
    }
    notes.push('A forecast has no report to check against, so its range is checked against past periods instead.');
    const trust = result.status === 'refused' ? 'not_in_this_data' as const : resolved.trust;
    const run: AnalysisCellRunV1 = { version: 1, kind, trust: { id: trust, words: ANALYSIS_CELL_TRUST_WORDS[trust] }, source: sourceView, result, statements, notes, ranAt: today.toISOString() };
    return { status: 200, body: { ok: true, run } };
  }

  // Breakdown.
  if (resolved.metric && !resolved.metric.additive) {
    return refuse(422, 'ANALYSIS_SOURCE_REFUSED', `${resolved.metric.label} does not add up over days and segments, so a breakdown cell cannot split it exactly. Use a saved query that returns its parts (a numerator and a denominator) and measure it as a rate.`);
  }
  const coverage = await runOne(deps, coverageStatement(sqlInput));
  statements.push(coverage);
  if (coverage.error) return failed(coverage);
  const lastDataDay = parseCalendarDay(coverage.rows[0] ? Object.entries(coverage.rows[0]).find(([key]) => key.toLowerCase() === 'last_day')?.[1] : undefined);
  if (!lastDataDay) {
    const run: AnalysisCellRunV1 = {
      version: 1, kind, trust: { id: 'not_in_this_data', words: ANALYSIS_CELL_TRUST_WORDS.not_in_this_data }, source: sourceView,
      result: {
        version: 1, kind: 'breakdown', status: 'refused', measure: { label: measure.label, kind: measure.kind },
        periods: breakdownPeriods({ grain: config.grain!, anchor: dayOf(today), comparison: config.comparison ?? 'previous_period' }),
        message: `The source has no rows with a ${humanLabel(config.timeField!)}${filterWords.length ? ` where ${filterWords.join(' and ')} (values are matched exactly, capitals included)` : ''}, so there is no change to split.`,
      },
      statements, notes, ranAt: today.toISOString(),
    };
    return { status: 200, body: { ok: true, run } };
  }
  const chosen = config.period && config.period !== 'latest' ? parseCalendarDay(config.period) : undefined;
  const anchor = chosen ?? latestCompletePeriodStart({ grain: config.grain!, lastDataDay, today: dayOf(today) });
  const periods = breakdownPeriods({ grain: config.grain!, anchor, comparison: config.comparison ?? 'previous_period' });
  const totals = await runOne(deps, breakdownTotalsStatement({ ...sqlInput, periods }));
  statements.push(totals);
  if (totals.error) return failed(totals);
  const segmentRuns: AnalysisStatementRunV1[] = [];
  for (const [index, name] of dimensions.entries()) {
    const run = await runOne(deps, breakdownSegmentsStatement({ ...sqlInput, periods, dimension: { name, ref: resolved.ref(name) }, index }));
    segmentRuns.push(run);
    statements.push(run);
  }
  const result = foldBreakdownCell({
    measure: { label: measure.label, kind: measure.kind, ...(measure.kind === 'rate' ? { unit: { kind: 'percent' as const } } : {}) },
    periods,
    coverage: coverage.rows[0],
    totals: totals.rows,
    dimensions: segmentRuns.map((run, index) => ({
      field: dimensions[index]!, label: humanLabel(dimensions[index]!), statementId: run.id,
      ...(run.error ? { error: run.error } : { rows: run.rows, rowCount: run.rowCount }),
    })),
    today,
  });
  if (resolved.trust === 'governed') notes.push('A breakdown in a notebook is not Certified: a certified breakdown needs an approved recipe, which is approved from an answer in Ask.');
  const trust = result.status === 'refused' ? 'not_in_this_data' as const : resolved.trust;
  const run: AnalysisCellRunV1 = { version: 1, kind, trust: { id: trust, words: ANALYSIS_CELL_TRUST_WORDS[trust] }, source: sourceView, result, statements, notes, ranAt: today.toISOString() };
  return { status: 200, body: { ok: true, run } };
}

function dayOf(date: Date): CalendarDay {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
