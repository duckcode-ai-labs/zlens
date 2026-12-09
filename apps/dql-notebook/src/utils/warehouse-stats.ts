/**
 * WHAT A STATEMENT USED, IN ONE LINE (AW2 part D). Athena says, for every statement, the engine that ran it, the bytes
 * it scanned, its time and, on the DuckDB engine, the DPUs it used:
 *
 *   on the DuckDB engine: "Athena (DuckDB engine) · 60 DPU · 13.1 s"
 *   on engine version 3:  "Athena (engine v3) · 19.0 GB scanned"
 *
 * No dollar figure (decision D4): prices differ by region and are preview prices. Athena reports the DPU count a
 * about 10 seconds after the result, so it is left out until it arrives (`needsLateDpuCount`).
 */
export interface WarehouseStats {
  /** `duckdb`, or `trino` for Athena engine version 3. */
  engine?: string;
  scannedBytes?: number;
  engineMs?: number;
  queueMs?: number;
  dpuCount?: number;
  /** The statement's id, to read its late DPU count again. */
  queryId?: string;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The known fields of a result's `warehouseStats`, or undefined when it has none (every other warehouse). */
export function readWarehouseStats(value: unknown): WarehouseStats | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const stats: WarehouseStats = {};
  if (raw.engine === 'duckdb' || raw.engine === 'trino') stats.engine = raw.engine;
  for (const key of ['scannedBytes', 'engineMs', 'queueMs', 'dpuCount'] as const) {
    const number = count(raw[key]);
    if (number !== undefined) stats[key] = number;
  }
  if (Object.keys(stats).length === 0) return undefined;
  if (typeof raw.queryId === 'string' && raw.queryId) stats.queryId = raw.queryId;
  return stats;
}

/** "19.0 GB": bytes in decimal units, one decimal place. */
export function formatScannedBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/** "13.1 s", "850 ms". */
export function formatEngineTime(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** The run details' line, or null for a statement whose warehouse said nothing about it. */
export function warehouseStatsLine(stats: WarehouseStats | null | undefined): string | null {
  if (!stats?.engine) return null;
  if (stats.engine === 'duckdb') {
    const parts = ['Athena (DuckDB engine)'];
    if (stats.dpuCount !== undefined) parts.push(`${Number.isInteger(stats.dpuCount) ? stats.dpuCount : stats.dpuCount.toFixed(1)} DPU`);
    if (stats.engineMs !== undefined) parts.push(formatEngineTime(stats.engineMs));
    return parts.join(' · ');
  }
  const parts = ['Athena (engine v3)'];
  if (stats.scannedBytes !== undefined) parts.push(`${formatScannedBytes(stats.scannedBytes)} scanned`);
  return parts.join(' · ');
}

/** A DuckDB-engine statement whose DPU count has not arrived yet, and can be read again. */
export function needsLateDpuCount(stats: WarehouseStats | null | undefined): boolean {
  return stats?.engine === 'duckdb' && stats.dpuCount === undefined && typeof stats.queryId === 'string' && stats.queryId.length > 0;
}
