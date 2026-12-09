/**
 * WHAT A STATEMENT USED, AS THE WAREHOUSE SAID (AW2 part D). Athena reports, for every statement, the engine that
 * ran it (`duckdb`, or `trino` for engine version 3), the bytes it scanned, its engine and queue time and, on the
 * DuckDB engine, the DPUs it used (about 10 seconds after the result). The driver puts them on `QueryResult`; this is
 * the one shape they travel in to a notebook cell's or an Ask answer's run details, with the statement's query id so
 * the late DPU count can be read again (`POST /api/warehouse-stats`). Other warehouses report none, and their
 * results carry nothing new. No dollar figure is ever derived from them (decision D4).
 */
export interface WarehouseStatsView {
  /** `duckdb` or `trino` (Athena engine version 3). */
  engine?: string;
  scannedBytes?: number;
  engineMs?: number;
  queueMs?: number;
  dpuCount?: number;
  /** The warehouse's id for the statement, so its late figures can be read again. */
  queryId?: string;
}

const ENGINES = new Set(['duckdb', 'trino']);

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The figures a result (or a stats object) carries, kept to known fields and plain numbers; undefined when it carries
 * none, so a result from any other warehouse gains no field.
 */
export function warehouseStatsOf(result: unknown, queryId?: unknown): WarehouseStatsView | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const record = result as Record<string, unknown>;
  const raw = record.warehouseStats && typeof record.warehouseStats === 'object'
    ? record.warehouseStats as Record<string, unknown>
    : undefined;
  if (!raw) return undefined;
  const view: WarehouseStatsView = {};
  if (typeof raw.engine === 'string' && ENGINES.has(raw.engine)) view.engine = raw.engine;
  for (const key of ['scannedBytes', 'engineMs', 'queueMs', 'dpuCount'] as const) {
    const value = count(raw[key]);
    if (value !== undefined) view[key] = value;
  }
  const id = typeof queryId === 'string' ? queryId : typeof raw.queryId === 'string' ? raw.queryId : typeof record.queryId === 'string' ? record.queryId : undefined;
  if (Object.keys(view).length === 0) return undefined;
  if (id && /^[A-Za-z0-9._:-]{1,128}$/.test(id)) view.queryId = id;
  return view;
}

/** `{ warehouseStats }` to spread into a result, or nothing. */
export function withWarehouseStats(result: unknown): { warehouseStats?: WarehouseStatsView } {
  const stats = warehouseStatsOf(result);
  return stats ? { warehouseStats: stats } : {};
}
