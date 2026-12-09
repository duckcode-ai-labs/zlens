/**
 * THE ENGINE EACH ATHENA CONNECTION LAST RAN ON, AND ITS CHANGES (AW2 part F). An Athena workgroup runs engine
 * version 3 (Trino) or the DuckDB engine and can be switched at any time; the same SQL can then give a different
 * number (`100 * a / b` was 1.86 on DuckDB and 1 on v3 in the proof run). The connectors package hears the engine
 * from every statement, in memory only; this keeps the last one per connection NAME in the project's local state
 * (`.dql/local/sql-engines.json`, never the config file, never a key or the in-memory hash), so a change is noticed
 * across restarts. A first sighting just stores the engine. A different engine records the change
 * `{ connection, from, to, at }`, which stays until its certified blocks are re-checked or the notice is dismissed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type RecheckStatus = 'matches' | 'differs' | 'tests_failed' | 'no_earlier_result' | 'could_not_run';

/** One block's re-check on the connection's current engine. */
export interface BlockRecheckRecord {
  path?: string;
  status: RecheckStatus;
  /** The line the re-check printed for it. */
  message: string;
  at: string;
}

export interface SqlEngineChangeRecord {
  from: string;
  to: string;
  at: string;
  /** The notice was dismissed; the blocks' notes stay until they are re-checked. */
  dismissedAt?: string;
}

export interface ConnectionSqlEngineState {
  /** The engine last seen: `duckdb`, or `trino` (Athena engine version 3). */
  engine: string;
  seenAt: string;
  /** The last change, kept until its blocks are re-checked (the notice can be dismissed sooner). */
  change?: SqlEngineChangeRecord;
  /** Re-checks of certified blocks on `engine`, by block name. */
  recheck?: { engine: string; blocks: Record<string, BlockRecheckRecord> };
}

export interface SqlEngineState {
  version: 1;
  connections: Record<string, ConnectionSqlEngineState>;
}

const ENGINES = new Set(['duckdb', 'trino']);
const STATUSES = new Set<RecheckStatus>(['matches', 'differs', 'tests_failed', 'no_earlier_result', 'could_not_run']);
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function sqlEngineStatePath(projectRoot: string): string {
  return join(projectRoot, '.dql', 'local', 'sql-engines.json');
}

/** A connection or block name usable as a key here. */
export function isStateKey(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 200 && !UNSAFE_KEYS.has(name) && !/[\u0000-\u001f]/.test(name);
}

function empty(): SqlEngineState {
  return { version: 1, connections: {} };
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function readSqlEngineState(projectRoot: string): SqlEngineState {
  const path = sqlEngineStatePath(projectRoot);
  if (!existsSync(path)) return empty();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { version?: unknown; connections?: unknown };
    if (raw.version !== 1 || !raw.connections || typeof raw.connections !== 'object') return empty();
    const state = empty();
    for (const [name, value] of Object.entries(raw.connections as Record<string, unknown>)) {
      if (!isStateKey(name) || !value || typeof value !== 'object') continue;
      const entry = value as Record<string, unknown>;
      const engine = text(entry.engine);
      const seenAt = text(entry.seenAt);
      if (!engine || !ENGINES.has(engine) || !seenAt) continue;
      const connection: ConnectionSqlEngineState = { engine, seenAt };
      const change = entry.change as Record<string, unknown> | undefined;
      if (change && ENGINES.has(String(change.from)) && ENGINES.has(String(change.to)) && text(change.at)) {
        connection.change = {
          from: String(change.from),
          to: String(change.to),
          at: String(change.at),
          ...(text(change.dismissedAt) ? { dismissedAt: String(change.dismissedAt) } : {}),
        };
      }
      const recheck = entry.recheck as { engine?: unknown; blocks?: unknown } | undefined;
      if (recheck && ENGINES.has(String(recheck.engine)) && recheck.blocks && typeof recheck.blocks === 'object') {
        const blocks: Record<string, BlockRecheckRecord> = {};
        for (const [block, record] of Object.entries(recheck.blocks as Record<string, unknown>)) {
          const item = record as Record<string, unknown> | null;
          if (!isStateKey(block) || !item || !STATUSES.has(item.status as RecheckStatus) || !text(item.message) || !text(item.at)) continue;
          blocks[block] = {
            ...(text(item.path) ? { path: String(item.path) } : {}),
            status: item.status as RecheckStatus,
            message: String(item.message),
            at: String(item.at),
          };
        }
        connection.recheck = { engine: String(recheck.engine), blocks };
      }
      state.connections[name] = connection;
    }
    return state;
  } catch {
    return empty();
  }
}

function writeSqlEngineState(projectRoot: string, state: SqlEngineState): void {
  const path = sqlEngineStatePath(projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  renameSync(temp, path);
}

/**
 * The engine a connection's statement ran on. Nothing stored: it is stored (a first sighting is not a change). The
 * same engine: nothing. Another engine: stored, with the change, which replaces any earlier one and its re-checks.
 * Returns the change it recorded, if any.
 */
export function noteSqlEngine(projectRoot: string, connection: string, engine: string, at: string = new Date().toISOString()): SqlEngineChangeRecord | undefined {
  if (!isStateKey(connection) || !ENGINES.has(engine)) return undefined;
  const state = readSqlEngineState(projectRoot);
  const before = state.connections[connection];
  if (before?.engine === engine) return undefined;
  if (!before) {
    state.connections[connection] = { engine, seenAt: at };
    writeSqlEngineState(projectRoot, state);
    return undefined;
  }
  const change: SqlEngineChangeRecord = { from: before.engine, to: engine, at };
  state.connections[connection] = { engine, seenAt: at, change };
  writeSqlEngineState(projectRoot, state);
  return change;
}

/** Hide a connection's change notice. Its blocks keep their "not yet checked" note until they are re-checked. */
export function dismissSqlEngineChange(projectRoot: string, connection: string, at: string = new Date().toISOString()): boolean {
  const state = readSqlEngineState(projectRoot);
  const entry = isStateKey(connection) ? state.connections[connection] : undefined;
  if (!entry?.change || entry.change.dismissedAt) return false;
  entry.change.dismissedAt = at;
  writeSqlEngineState(projectRoot, state);
  return true;
}

/**
 * Keep blocks' re-check outcomes on `engine`. Outcomes on an engine other than the connection's current one replace
 * nothing (the workgroup moved on meanwhile).
 */
export function recordBlockRechecks(projectRoot: string, connection: string, engine: string, outcomes: Record<string, BlockRecheckRecord>): void {
  if (!isStateKey(connection) || !ENGINES.has(engine)) return;
  const state = readSqlEngineState(projectRoot);
  const entry = state.connections[connection] ?? { engine, seenAt: new Date().toISOString() };
  if (entry.engine !== engine) {
    // A re-check that ran on another engine than the one stored: Athena is the truth, so it is a change too.
    entry.change = { from: entry.engine, to: engine, at: new Date().toISOString() };
    entry.engine = engine;
    entry.seenAt = entry.change.at;
    delete entry.recheck;
  }
  const blocks = entry.recheck?.engine === engine ? { ...entry.recheck.blocks } : {};
  for (const [block, outcome] of Object.entries(outcomes)) if (isStateKey(block)) blocks[block] = outcome;
  entry.recheck = { engine, blocks };
  state.connections[connection] = entry;
  writeSqlEngineState(projectRoot, state);
}
