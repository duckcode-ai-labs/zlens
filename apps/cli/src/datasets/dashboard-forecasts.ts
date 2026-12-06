/**
 * Forecast tiles and the "unusual" marker in the App page run (advanced
 * analytics in Apps; ZLens for Snowflake only).
 *
 * Like a driver tile, a forecast tile never runs SQL of its own. The page run
 * swaps it for one ordinary governed Dataset tile (its measure by its time
 * field at its grain), runs that like any other Dataset tile, and folds the
 * rows back into one forecast tile through the forecast engine. Contract
 * checks, filters, caching and execution evidence are therefore exactly the
 * Dataset tile path.
 *
 * Everything here obeys the server's `advancedAnalytics` switch. With it off
 * (every standard install) a forecast tile runs no query and answers "not
 * available here", and no line tile is checked for unusual values, so a page
 * made in the Snowflake app still opens and every other tile runs as before.
 */
import {
  expectedRangeTileId,
  FORECAST_TILE_UNAVAILABLE_TEXT,
  readerTileTrust,
  UNUSUAL_MARKER_DEFAULT_LEVEL,
  UNUSUAL_MARKER_LEVELS,
  type DashboardGridItem,
  type DatasetDescriptor,
  type ForecastTileBasis,
  type ForecastTileV1,
  tileQueryOutputAliases,
  type ManifestBlock,
  type MonitorExpectedRanges,
  type ReaderTrustTile,
  type TileQuery,
  type UnusualTileCheckV1,
} from '@zlens/core';
import {
  checkTileUnusual,
  foldForecastTile,
  forecastUnitFromColumnsMeta,
  hasGeneratedAppSourceOrigin,
  planForecastTile,
  FORECAST_PERIOD_ALIAS,
  FORECAST_VALUE_ALIAS,
  type ForecastTilePlan,
} from '@zlens/agent';

export interface DashboardForecastRun {
  item: DashboardGridItem;
  plan?: ForecastTilePlan;
  error?: string;
  /** Advanced analytics is off here: the tile answers "not available here". */
  unavailable?: boolean;
  /** Where the history's Dataset came from, for the forecast's first label (`forecastTileBasis`). */
  source?: { semantic: boolean; aiWritten: boolean };
}

/**
 * Whether AI wrote an App source's SQL: Ask, an agent or notebook research left its origin on the saved query (the
 * question it answered, or a generated tag). An Ask answer added to an App is such a saved query (#443). Read from
 * the project's own block declaration where it has one, else from the tags the catalog record carries.
 */
export function appSourceAiWritten(
  source: { kind: string; sourcePath: string; tags?: readonly string[] } | undefined,
  blocks: ReadonlyArray<Pick<ManifestBlock, 'filePath' | 'tags' | 'draftMetadata'>>,
): boolean {
  if (!source || source.kind !== 'block') return false;
  const block = blocks.find((candidate) => candidate.filePath === source.sourcePath);
  return hasGeneratedAppSourceOrigin(block ?? { tags: [...(source.tags ?? [])] });
}

/**
 * Who vouches for a forecast's history (B11; contract section 2, settled 3 Dec 2026), from the series run's own
 * evidence: From Metrics only when the history came from governed definitions (a certified saved query or Dataset
 * that ran within what it certifies, or a semantic model's metric through certified joins); AI-generated when AI
 * wrote the SQL and nobody certified it. Anything else is `not_governed` (not decided by the contract; it reads no
 * higher than the data's own label). Never Certified.
 */
export function forecastTileBasis(input: {
  /** The series query the history came from. */
  query: TileQuery;
  /** The series run tile, with its Dataset evidence. */
  series: RunTile;
  semantic: boolean;
  aiWritten: boolean;
}): ForecastTileBasis {
  const dataTrust = readerTileTrust({ query: input.query }, input.series as unknown as ReaderTrustTile)?.state;
  if (dataTrust === 'certified') return 'governed';
  if (input.aiWritten) return 'ai_generated';
  const dataset = input.series.dataset as ReaderTrustTile['dataset'] | undefined;
  const outcome = dataset?.validation?.outcome;
  const joinsCertified = (dataset?.joins ?? []).every((join) => join.trust === 'certified');
  if (input.semantic && dataTrust !== 'blocked' && joinsCertified && outcome !== 'needs_review' && outcome !== 'rejected') return 'governed';
  return 'not_governed';
}

/** The synthetic id of a forecast tile's governed series query. */
export const forecastSeriesTileId = (tileId: string) => `${tileId}::forecast::series`;
export const isForecastExecutionTileId = (tileId: string) => tileId.includes('::forecast::');

/** Replace each forecast tile with the governed series tile that feeds it. */
export function expandDashboardForecastItems(input: {
  items: DashboardGridItem[];
  /** The server's `advancedAnalytics` switch. */
  enabled: boolean;
  descriptorFor: (item: DashboardGridItem) => DatasetDescriptor | undefined;
  sourceErrorFor: (item: DashboardGridItem) => string | undefined;
  /** Whether AI wrote the item's source (`appSourceAiWritten`); not AI-written when absent. */
  aiWrittenFor?: (item: DashboardGridItem) => boolean;
}): { executionItems: DashboardGridItem[]; runs: Map<string, DashboardForecastRun>; executionOwners: Map<string, string> } {
  const executionItems: DashboardGridItem[] = [];
  const runs = new Map<string, DashboardForecastRun>();
  const executionOwners = new Map<string, string>();
  for (const item of input.items) {
    if (!item.forecast) {
      executionItems.push(item);
      continue;
    }
    if (!input.enabled) {
      runs.set(item.i, { item, unavailable: true });
      continue;
    }
    const sourceError = input.sourceErrorFor(item);
    const descriptor = input.descriptorFor(item);
    if (sourceError || !descriptor) {
      runs.set(item.i, { item, error: sourceError ?? 'This forecast tile has no current governed Dataset.' });
      continue;
    }
    const planned = planForecastTile(item.forecast, descriptor);
    if (planned.status !== 'ready') {
      runs.set(item.i, { item, error: planned.reason });
      continue;
    }
    runs.set(item.i, { item, plan: planned.plan, source: { semantic: descriptor.kind === 'semantic', aiWritten: input.aiWrittenFor?.(item) ?? false } });
    const id = forecastSeriesTileId(item.i);
    executionItems.push({
      i: id,
      x: item.x,
      y: item.y,
      w: item.w,
      h: item.h,
      sourceId: item.sourceId,
      ...(item.sourceRevision ? { sourceRevision: item.sourceRevision } : {}),
      ...(item.filterBindings ? { filterBindings: item.filterBindings } : {}),
      ...(item.parameterBindings ? { parameterBindings: item.parameterBindings } : {}),
      ...(item.sourceClass ? { sourceClass: item.sourceClass } : {}),
      ...(item.trustState ? { trustState: item.trustState } : {}),
      ...(item.reviewStatus ? { reviewStatus: item.reviewStatus } : {}),
      query: planned.plan.query,
      viz: { type: 'line' },
      title: `${item.title ?? 'Forecast'} · history`,
    });
    executionOwners.set(id, item.i);
  }
  return { executionItems, runs, executionOwners };
}

type RunTile = { tileId: string; status: string; [key: string]: any };

/**
 * The columns of a series run that hold the forecast's period and value. The series query asks for `period` and
 * `value`, and a governed SQL Dataset run answers with them. A semantic Dataset run does not take output names from
 * a query: it answers with its own names for the same two selections, the time field at its grain and the measure
 * (`order_date_month`, `semantic_margin_amount`), the names every tile on that source reads and the "unusual" check
 * reads. So the asked name is read when the run has it, else the selection's own name; nothing else is guessed.
 */
export function forecastSeriesColumns(plan: ForecastTilePlan, columns: readonly string[]): { period: string; value: string } {
  const own = tileQueryOutputAliases({
    ...plan.query,
    dimensions: plan.query.dimensions.map(({ alias: _alias, ...dimension }) => dimension),
    measures: plan.query.measures.map(({ alias: _alias, ...measure }) => measure),
  });
  const returned = (name: string | undefined) => (name === undefined ? undefined
    : columns.find((column) => column === name) ?? columns.find((column) => column.toLowerCase() === name.toLowerCase()));
  return {
    period: returned(FORECAST_PERIOD_ALIAS) ?? returned(own.find((output) => output.kind === 'dimension')?.alias) ?? FORECAST_PERIOD_ALIAS,
    value: returned(FORECAST_VALUE_ALIAS) ?? returned(own.find((output) => output.kind === 'measure')?.alias) ?? FORECAST_VALUE_ALIAS,
  };
}

function resultColumnNames(result: { columns?: unknown; rows?: unknown }): string[] {
  if (Array.isArray(result.columns) && result.columns.length) {
    return result.columns.map((column) => (column && typeof column === 'object' && typeof (column as { name?: unknown }).name === 'string'
      ? (column as { name: string }).name
      : String(column)));
  }
  const first = Array.isArray(result.rows) ? result.rows[0] : undefined;
  return first && typeof first === 'object' ? Object.keys(first) : [];
}

/** Fold each series tile result back into one forecast tile. */
export function foldDashboardForecastTiles(tiles: RunTile[], runs: Map<string, DashboardForecastRun>, today: Date = new Date()): void {
  for (const [tileId, run] of runs) {
    const { item } = run;
    const header = { tileId, tileType: 'forecast', title: item.title, viz: item.viz };
    if (run.unavailable) {
      const forecast: ForecastTileV1 = { version: 1, status: 'unavailable', message: FORECAST_TILE_UNAVAILABLE_TEXT };
      tiles.push({ ...header, status: 'ok', forecast });
      continue;
    }
    if (!run.plan || run.error) {
      tiles.push({ ...header, status: 'error', error: run.error ?? 'This forecast tile could not be planned.' });
      continue;
    }
    const index = tiles.findIndex((tile) => tile.tileId === forecastSeriesTileId(tileId));
    const series = index >= 0 ? tiles.splice(index, 1)[0] : undefined;
    if (!series || series.status !== 'ok' || !series.result) {
      tiles.push({
        ...header,
        status: series?.status && series.status !== 'ok' ? series.status : 'error',
        error: series?.error ?? 'The history for this forecast did not run.',
      });
      continue;
    }
    const read = forecastSeriesColumns(run.plan, resultColumnNames(series.result));
    const unit = forecastUnitFromColumnsMeta(series.result.columnsMeta, read.value);
    const ran: Array<Record<string, unknown>> = series.result.rows ?? [];
    const rows = read.period === FORECAST_PERIOD_ALIAS && read.value === FORECAST_VALUE_ALIAS
      ? ran
      : ran.map((row) => ({ [FORECAST_PERIOD_ALIAS]: row[read.period], [FORECAST_VALUE_ALIAS]: row[read.value] }));
    const totalRows = Number(series.result.rowCount);
    const folded = foldForecastTile({
      plan: run.plan,
      rows,
      ...(unit ? { unit } : {}),
      today,
      ...(Number.isFinite(totalRows) && totalRows > rows.length ? { totalRows } : {}),
    });
    // The first label is the server's, from the history's own evidence (B11): never one its data did not earn.
    const forecast: ForecastTileV1 = folded.status === 'answered'
      ? { ...folded, basis: forecastTileBasis({ query: run.plan.query, series, semantic: run.source?.semantic ?? false, aiWritten: run.source?.aiWritten ?? false }) }
      : folded;
    tiles.push({
      ...header,
      status: 'ok',
      forecast,
      // The series query carries the governed evidence: its Dataset trust,
      // contract validation, SQL and result fingerprints. A forecast keeps
      // no `result`, so no story, export or binding can state its number
      // without its range.
      ...(series.dataset ? { dataset: series.dataset } : {}),
      ...(series.artifact ? { artifact: { ...series.artifact, name: item.title ?? series.artifact.name } } : {}),
      ...(series.filters ? { filters: series.filters } : {}),
      forecastEvidence: {
        rowCount: Number(series.result.rowCount ?? series.result.rows?.length ?? 0),
        resultFingerprint: series.result.resultFingerprint ?? series.dataset?.executionProvenance?.resultFingerprint,
        executedSqlFingerprint: series.dataset?.executionProvenance?.executedSqlFingerprint,
        executionTime: Number(series.result.executionTime) || 0,
      },
    });
  }
}

/** The expected-range checks a scheduled run asks for: `[{ tileId, level }]`. Bad entries are dropped. */
export function readExpectedRangeRequests(raw: unknown): Array<{ tileId: string; level: number }> {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 40).flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as Record<string, unknown>;
    const tileId = typeof record.tileId === 'string' ? record.tileId.trim() : '';
    const level = record.level === undefined ? UNUSUAL_MARKER_DEFAULT_LEVEL : record.level;
    return tileId && typeof level === 'number' && UNUSUAL_MARKER_LEVELS.includes(level) ? [{ tileId, level }] : [];
  });
}

/**
 * The "unusual" check on each line tile that asks for it (its marker), and on
 * each tile a scheduled run's `outside_expected_range` monitor names. Only
 * with the switch on; the check reads the rows the tile already returned.
 */
export function attachUnusualChecks(input: {
  tiles: RunTile[];
  items: DashboardGridItem[];
  enabled: boolean;
  requested?: Array<{ tileId: string; level: number }>;
  additiveFor: (item: DashboardGridItem, measure: string) => boolean;
  today?: Date;
}): void {
  if (!input.enabled) return;
  const today = input.today ?? new Date();
  const byId = new Map(input.items.map((item) => [item.i, item]));
  const checkFor = (tile: RunTile, item: DashboardGridItem, level: number): UnusualTileCheckV1 => {
    const rows = tile.result?.rows ?? [];
    const totalRows = Number(tile.result?.rowCount);
    return checkTileUnusual({
      query: item.query as TileQuery,
      rows,
      columnsMeta: tile.result?.columnsMeta,
      level,
      additive: item.query?.measures[0] ? input.additiveFor(item, item.query.measures[0].measure) : false,
      today,
      ...(Number.isFinite(totalRows) && totalRows > rows.length ? { totalRows } : {}),
    });
  };
  for (const tile of input.tiles) {
    const item = byId.get(tile.tileId);
    if (!item?.query || tile.status !== 'ok' || !tile.result) continue;
    if (item.unusual) tile.unusual = checkFor(tile, item, item.unusual.level ?? UNUSUAL_MARKER_DEFAULT_LEVEL);
    const asked = (input.requested ?? []).filter((request) => request.tileId === item.i);
    if (asked.length) tile.expectedRangeChecks = asked.map((request) => checkFor(tile, item, request.level));
  }
}

/** Whether a Dataset measure adds up, so a period with no rows counts as zero. */
export function measureAddsUp(descriptor: DatasetDescriptor | undefined, measureName: string): boolean {
  const measure = descriptor?.fields.find((field) => field.kind === 'measure' && field.name === measureName) as
    | { aggregation?: string; numerator?: unknown; denominator?: unknown; additivity?: { entities?: string } }
    | undefined;
  return Boolean(measure && measure.aggregation !== 'ratio' && !(measure.numerator && measure.denominator) && measure.additivity?.entities === 'additive');
}

type MonitorLike = { binding: string; when: { kind: string; level?: number } };

/** The expected-range checks a schedule's `outside_expected_range` monitors need from the page run. */
export function expectedRangeRequestsFor(monitors: ReadonlyArray<MonitorLike>, tileIds: Iterable<string>): Array<{ tileId: string; level: number }> {
  const ids = [...tileIds];
  const out = new Map<string, { tileId: string; level: number }>();
  for (const monitor of monitors) {
    if (monitor.when.kind !== 'outside_expected_range') continue;
    const tileId = expectedRangeTileId(monitor.binding, ids);
    const level = monitor.when.level ?? UNUSUAL_MARKER_DEFAULT_LEVEL;
    if (tileId) out.set(`${tileId}@${level}`, { tileId, level });
  }
  return [...out.values()];
}

/**
 * The checks the page run returned, by monitor binding. A monitor whose
 * measure is not the one the tile's check read gets a plain "not checked".
 */
export function expectedRangesFromTiles(
  monitors: ReadonlyArray<MonitorLike>,
  tiles: ReadonlyArray<{ tileId: string; raw?: Record<string, unknown> }>,
): MonitorExpectedRanges {
  const out: MonitorExpectedRanges = {};
  const ids = tiles.map((tile) => tile.tileId);
  for (const monitor of monitors) {
    if (monitor.when.kind !== 'outside_expected_range') continue;
    const tileId = expectedRangeTileId(monitor.binding, ids);
    const tile = tiles.find((candidate) => candidate.tileId === tileId);
    const level = monitor.when.level ?? UNUSUAL_MARKER_DEFAULT_LEVEL;
    const checks = Array.isArray(tile?.raw?.expectedRangeChecks) ? tile!.raw!.expectedRangeChecks as UnusualTileCheckV1[] : [];
    const check = checks.find((entry) => entry && entry.level === level);
    if (!check) continue;
    const field = monitor.binding.slice(tileId!.length + 1);
    out[monitor.binding] = check.status === 'checked' && check.column !== field
      ? { version: 1, status: 'not_checked', reason: 'other_measure', message: `The expected range is checked for ${check.measure.label} on this tile, not ${field}.`, level }
      : check;
  }
  return out;
}

/**
 * Why a new `outside_expected_range` alert cannot watch this binding, or
 * undefined when it can: it must name a Dataset line tile of this page, by
 * the first measure the tile's check reads.
 */
export function expectedRangeMonitorProblem(items: ReadonlyArray<DashboardGridItem>, binding: string): string | undefined {
  const tileId = expectedRangeTileId(binding, items.map((item) => item.i));
  const item = items.find((candidate) => candidate.i === tileId);
  if (!item?.query) return 'An expected-range alert watches a chart over time built from a Dataset on this page.';
  const time = item.query.dimensions.filter((dimension) => Boolean(dimension.timeGrain));
  if (time.length !== 1 || item.query.dimensions.length !== 1 || item.query.detail || item.query.comparison) {
    return 'An expected-range alert watches a chart of one measure over time, with no other split.';
  }
  const measure = item.query.measures[0];
  const alias = measure ? measure.alias ?? measure.measure : undefined;
  if (!alias || binding !== `${item.i}.${alias}`) return `An expected-range alert on this chart watches ${alias ?? 'its first measure'}.`;
  return undefined;
}

/**
 * Why a Studio edit may not add a forecast tile or the "unusual" marker here,
 * or undefined. Only edits that add one are refused where the switch is off;
 * a page that already holds one can still be edited (it shows "not
 * available here" and runs everything else as before).
 */
export function advancedTileOperationProblem(operations: ReadonlyArray<unknown>): string | undefined {
  const adds = operations.some((entry) => {
    const operation = entry && typeof entry === 'object' ? entry as { type?: unknown; tile?: Record<string, unknown>; patch?: Record<string, unknown> } : {};
    if (operation.type === 'add_tile') return Boolean(operation.tile?.forecast || operation.tile?.unusual);
    if (operation.type === 'update_tile') return Boolean(operation.patch?.forecast || operation.patch?.unusual);
    return false;
  });
  return adds ? 'Forecast tiles and the unusual marker are not available here.' : undefined;
}
