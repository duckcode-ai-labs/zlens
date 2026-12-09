import { createHash } from 'node:crypto';
import type { ConnectionConfig } from './connector.js';

/**
 * THE SQL ENGINE A CONNECTION RUNS ON, AS THE WAREHOUSE LAST REPORTED IT. Most connections name their engine in
 * `driver`. An Athena workgroup does not: it runs engine version 3 (Trino) or, in preview since December 2026,
 * DuckDB, and can be switched at any time. The Athena driver reads the engine from Athena's answer to every
 * statement (`QueryResult.warehouseStats.engine`); `QueryExecutor` records it here, per connection, in memory only.
 * It is never written to the project's connection settings: the workgroup is the truth.
 */

export interface SqlEngineChange {
  /** Which workgroup: a hash of its driver, region, name and sign-in profile or key id. */
  connectionKey: string;
  driver: string;
  /** The engine seen before, or undefined when this is the first one this process saw. */
  from?: string;
  to: string;
  at: string;
}

type Listener = (change: SqlEngineChange, connection: ConnectionConfig) => void;

const observed = new Map<string, string>();
const listeners = new Set<Listener>();

/**
 * The engine belongs to the workgroup, not to one copy of the connection's settings: a person's own connection
 * (with a host) and the project's connection to the same workgroup share it. The sign-in's profile or key id keeps
 * two accounts' same-named workgroups apart.
 */
function workgroupKey(connection: Partial<ConnectionConfig>): string {
  const parts = [connection.driver, connection.region ?? 'us-east-1', connection.workgroup ?? 'primary', connection.profile ?? '', connection.accessKeyId ?? ''];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/**
 * Whether two connection settings reach the same Athena workgroup, whose engine they then share (a person's own
 * connection with a host, the project's named one, the one a server was started on). Never true for other drivers.
 */
export function sameSqlEngineTarget(
  left: Pick<ConnectionConfig, 'driver'> & Partial<ConnectionConfig>,
  right: Pick<ConnectionConfig, 'driver'> & Partial<ConnectionConfig>,
): boolean {
  if (left.driver !== 'athena' || right.driver !== 'athena') return false;
  return workgroupKey(left) === workgroupKey(right);
}

/** The engine `connection` last ran a statement on, when its warehouse reports one (Athena: `duckdb` or `trino`). */
export function observedSqlEngine(connection: Pick<ConnectionConfig, 'driver'> & Partial<ConnectionConfig>): string | undefined {
  if (connection.driver !== 'athena') return undefined;
  return observed.get(workgroupKey(connection));
}

/**
 * Record the engine a statement on `connection` ran on. Listeners hear of every change, including the first engine
 * this process sees (`from` undefined), so a caller can compare it with one it kept from before.
 */
export function recordObservedSqlEngine(connection: ConnectionConfig, engine: string | undefined): void {
  if (!engine || connection.driver !== 'athena') return;
  const key = workgroupKey(connection);
  const before = observed.get(key);
  if (before === engine) return;
  observed.set(key, engine);
  const change: SqlEngineChange = { connectionKey: key, driver: connection.driver, ...(before ? { from: before } : {}), to: engine, at: new Date().toISOString() };
  for (const listener of listeners) {
    try {
      listener(change, connection);
    } catch {
      // A listener's failure never fails the statement that reported the engine.
    }
  }
}

/** Hear of every engine change (and each connection's first engine). Returns a function that stops listening. */
export function onSqlEngineChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** For tests: forget every recorded engine and listener. */
export function resetObservedSqlEngines(): void {
  observed.clear();
  listeners.clear();
}
