/**
 * A CERTIFIED BLOCK'S LAST RESULT ON EACH ATHENA ENGINE (AW2 part F, decision D6). What ZLens already kept for a
 * block's run is its Block Studio run summary (row count, columns, time: no values, no fingerprint), written when the
 * block is run, saved or certified there; its certification receipt says who certified it and for which source, not
 * what it returned. To re-check a certified block on a new engine against its last result on the old one, the run
 * summary now also keeps, for a statement Athena ran, the result itself per engine: its fingerprint, its rows (the
 * screen's first 500, when they fit) and its row count. A summary for any other warehouse is written as before.
 */
import { createHash } from 'node:crypto';

/** The result a block returned on one engine. */
export interface EngineResultRecord {
  /** `duckdb`, or `trino` (Athena engine version 3). */
  engine: string;
  /** Which data it read: the connection's reference (driver, catalog, database; never a credential or the engine). */
  target: string;
  /** The result's fingerprint as ZLens computed it for the run. */
  resultFingerprint: string;
  columns: string[];
  /** The rows, when they were few enough to keep; absent otherwise (the fingerprint and count are still kept). */
  rows?: Array<Record<string, unknown>>;
  rowCount: number;
  /** The rows kept are the first of more. */
  truncated?: boolean;
  ranAt: string;
}

/** The most rows, and the most bytes of rows, kept per engine for one block. */
export const ENGINE_RESULT_MAX_ROWS = 500;
export const ENGINE_RESULT_MAX_BYTES = 512 * 1024;

const ENGINES = new Set(['duckdb', 'trino']);

/** The result's own fingerprint, when the run did not carry one. */
export function engineResultFingerprint(result: { columns: string[]; rows: Array<Record<string, unknown>>; rowCount: number }): string {
  return createHash('sha256').update(JSON.stringify({ columns: result.columns, rows: result.rows, rowCount: result.rowCount })).digest('hex');
}

/**
 * The record of a run on an Athena engine, or undefined for a run whose warehouse did not say which engine ran it
 * (every other warehouse): nothing new is kept for those.
 */
export function engineResultRecord(
  result: { columns?: unknown; rows?: unknown; rowCount?: unknown; resultFingerprint?: unknown; truncated?: unknown; warehouseStats?: { engine?: unknown } },
  target: string | undefined,
  now: Date = new Date(),
): EngineResultRecord | undefined {
  const engine = typeof result.warehouseStats?.engine === 'string' ? result.warehouseStats.engine : undefined;
  if (!engine || !ENGINES.has(engine) || !target) return undefined;
  const columns = Array.isArray(result.columns) ? result.columns.filter((column): column is string => typeof column === 'string') : [];
  const rows = Array.isArray(result.rows) ? (result.rows as Array<Record<string, unknown>>).slice(0, ENGINE_RESULT_MAX_ROWS) : [];
  const rowCount = typeof result.rowCount === 'number' && Number.isFinite(result.rowCount) ? result.rowCount : rows.length;
  const fingerprint = typeof result.resultFingerprint === 'string' && result.resultFingerprint
    ? result.resultFingerprint
    : engineResultFingerprint({ columns, rows, rowCount });
  const keepRows = JSON.stringify(rows).length <= ENGINE_RESULT_MAX_BYTES;
  return {
    engine,
    target,
    resultFingerprint: fingerprint,
    columns,
    ...(keepRows ? { rows } : {}),
    rowCount,
    ...(result.truncated === true || rowCount > rows.length ? { truncated: true } : {}),
    ranAt: now.toISOString(),
  };
}

/** The per-engine records a stored summary holds, keeping only well-formed ones. */
export function readEngineResults(value: unknown): Record<string, EngineResultRecord> {
  const out: Record<string, EngineResultRecord> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [engine, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!ENGINES.has(engine) || !raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (record.engine !== engine || typeof record.target !== 'string' || typeof record.resultFingerprint !== 'string'
      || !Array.isArray(record.columns) || typeof record.rowCount !== 'number' || typeof record.ranAt !== 'string') continue;
    out[engine] = {
      engine,
      target: record.target,
      resultFingerprint: record.resultFingerprint,
      columns: record.columns.filter((column): column is string => typeof column === 'string'),
      ...(Array.isArray(record.rows) ? { rows: record.rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && !Array.isArray(row)) } : {}),
      rowCount: record.rowCount,
      ...(record.truncated === true ? { truncated: true } : {}),
      ranAt: record.ranAt,
    };
  }
  return out;
}

/** The records with this run's replacing the one for its engine; the other engine's record is kept. */
export function withEngineResult(
  existing: Record<string, EngineResultRecord> | undefined,
  record: EngineResultRecord,
): Record<string, EngineResultRecord> {
  return { ...(existing ?? {}), [record.engine]: record };
}

/**
 * The record to compare a run on `engine` against: the block's last result on another engine, on the same data.
 * `preferred` (the engine the workgroup ran before its change) wins; otherwise the newest other engine's.
 */
export function earlierEngineResult(
  records: Record<string, EngineResultRecord>,
  engine: string | undefined,
  target: string,
  preferred?: string,
): EngineResultRecord | undefined {
  const others = Object.values(records).filter((record) => record.engine !== engine && record.target === target);
  return others.find((record) => record.engine === preferred)
    ?? others.sort((left, right) => right.ranAt.localeCompare(left.ranAt))[0];
}
