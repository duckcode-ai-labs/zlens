import type { DatabaseConnector, ConnectionConfig } from './connector.js';
import type { QueryExecutionOptions, QueryResult, WarehouseStats } from './result-types.js';
import { ConnectionPoolManager, type ConnectorLease } from './connection-pool.js';
import { buildParamValues, expandArrayParameters, normalizeSQLPlaceholders, type SQLParamSpec } from './sql-params.js';
import { recordObservedSqlEngine } from './sql-engine.js';

const CONNECTION_LOSS_PATTERNS = [
  /\bterminated connection\b/i,
  /\bconnection (?:is )?(?:closed|lost|terminated|reset)\b/i,
  /\bnot connected\b/i,
  /\bsession (?:has )?(?:expired|terminated)\b/i,
  /\binvalid session\b/i,
  // Snowflake (390114): the session outlived its sign-in; a reconnect signs in again (and re-reads a token file).
  /\bauthentication token has expired\b/i,
  /\bECONNRESET\b/i,
  /\bsocket hang up\b/i,
  /\bbroken pipe\b/i,
];

const UNSAFE_SQL_PATTERN = /\b(?:insert|update|delete|merge|upsert|replace|create|alter|drop|truncate|copy|put|get|remove|grant|revoke|call|execute|attach|detach|pragma|vacuum|optimize)\b/i;

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    return `${error.message}${cause ? ` ${errorMessage(cause)}` : ''}`;
  }
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function stripLeadingSqlComments(sql: string): string {
  let value = sql.trimStart();
  while (value.startsWith('--') || value.startsWith('/*')) {
    if (value.startsWith('--')) {
      const newline = value.indexOf('\n');
      value = newline >= 0 ? value.slice(newline + 1).trimStart() : '';
      continue;
    }
    const end = value.indexOf('*/', 2);
    if (end < 0) return '';
    value = value.slice(end + 2).trimStart();
  }
  return value;
}

/**
 * A reconnect may replay a statement, so it is limited to one read-only
 * statement. This deliberately rejects semicolon-separated scripts and any
 * data-changing keyword even when a connector reports a lost session.
 */
export function isReconnectSafeReadOnlySql(sql: string): boolean {
  const normalized = stripLeadingSqlComments(sql).replace(/;\s*$/, '').trim();
  if (!/^(?:select|with)\b/i.test(normalized)) return false;
  if (normalized.includes(';')) return false;
  return !UNSAFE_SQL_PATTERN.test(normalized);
}

export function isRecoverableConnectionLoss(error: unknown): boolean {
  const message = errorMessage(error);
  return CONNECTION_LOSS_PATTERNS.some((pattern) => pattern.test(message));
}

/** How many recent statements' late figures can still be read again (`QueryExecutor.warehouseStats`). */
const RECENT_STATEMENTS = 200;

export class QueryExecutor {
  private pool: ConnectionPoolManager;
  /**
   * Statements whose warehouse reported what they used (Athena), by query id, with the connector that ran them:
   * some figures arrive a few seconds after the result (Athena's DPU count), and are read again from there. Bounded,
   * newest last; a statement on any other warehouse is never kept.
   */
  private recentStatements = new Map<string, DatabaseConnector>();

  constructor(pool?: ConnectionPoolManager) {
    this.pool = pool ?? new ConnectionPoolManager();
  }

  async getConnector(config: ConnectionConfig): Promise<DatabaseConnector> {
    const connector = await this.pool.getConnector(config);
    recordObservedSqlEngine(config, connector.sqlEngine);
    return connector;
  }

  async executeQuery(
    sql: string,
    params: SQLParamSpec[],
    variables: Record<string, unknown>,
    config: ConnectionConfig,
    options?: QueryExecutionOptions,
  ): Promise<QueryResult> {
    const expanded = expandArrayParameters(sql, params ?? [], variables ?? {});
    const paramValues = buildParamValues(expanded.params, expanded.variables);
    return this.executePositional(expanded.sql, paramValues, config, options);
  }

  async executePositional(
    sql: string,
    paramValues: unknown[],
    config: ConnectionConfig,
    options?: QueryExecutionOptions,
  ): Promise<QueryResult> {
    const values = paramValues && paramValues.length > 0 ? paramValues : undefined;
    // With nothing to bind, a `$1` is the SQL's own (Snowflake's `->> … FROM $1` reads the result
    // before it), never a placeholder: rewriting it to `?` broke the statement (live, 2026-11-07).
    const normalizedSQL = values ? normalizeSQLPlaceholders(sql, config.driver) : sql;
    // In use from the moment the pool hands it over until the statement is over: the pool never evicts it meanwhile.
    const lease = await this.lease(config);
    const connector = lease.connector;
    const startedAt = Date.now();
    try {
      return this.observedEngine(config, connector, await connector.execute(normalizedSQL, values, options));
    } catch (error) {
      const retryable = !options?.signal?.aborted
        && isReconnectSafeReadOnlySql(normalizedSQL)
        && isRecoverableConnectionLoss(error);
      if (!retryable) throw error;

      // One bounded retry after evicting the exact failed session. The pool's
      // expected-connector guard prevents concurrent recovery from evicting a
      // healthy replacement established by another request. The new session
      // signs in with this statement's own settings: for a per-person sign-in,
      // the token the host gave for this statement, never the one the lost
      // session signed in with.
      lease.release();
      await this.pool.removeConnector(config, connector);
      const replacement = await this.lease(config);
      try {
        const remainingDeadline = options?.deadlineMs === undefined
          ? undefined
          : options.deadlineMs - (Date.now() - startedAt);
        if (remainingDeadline !== undefined && remainingDeadline <= 0) throw error;
        return this.observedEngine(config, replacement.connector, await replacement.connector.execute(
          normalizedSQL,
          values,
          remainingDeadline === undefined ? options : { ...options, deadlineMs: remainingDeadline },
        ));
      } finally {
        replacement.release();
      }
    } finally {
      lease.release();
    }
  }

  /** A connector for one statement; a pool that can count statements in flight (`acquire`) is told when it is over. */
  private async lease(config: ConnectionConfig): Promise<ConnectorLease> {
    const pool = this.pool as ConnectionPoolManager & { acquire?: ConnectionPoolManager['acquire'] };
    if (typeof pool.acquire === 'function') return pool.acquire(config);
    return { connector: await this.pool.getConnector(config), release: () => undefined };
  }

  /**
   * A statement's figures read again, by its `queryId`, for a statement this executor ran and whose warehouse
   * reported what it used: Athena's DPU count arrives a few seconds after the result. Asked of the connector that ran
   * it, so nothing reconnects and no statement runs. Undefined for a statement this executor did not run, a
   * warehouse that reports no figures, or one that no longer knows the statement.
   */
  async warehouseStats(queryId: string): Promise<WarehouseStats | undefined> {
    const connector = typeof queryId === 'string' ? this.recentStatements.get(queryId) : undefined;
    if (!connector || typeof connector.warehouseStats !== 'function') return undefined;
    try {
      return await connector.warehouseStats(queryId);
    } catch {
      return undefined;
    }
  }

  /** Note the engine the statement ran on (Athena reports it), so SQL written next for this connection matches it. */
  private observedEngine(config: ConnectionConfig, connector: DatabaseConnector, result: QueryResult): QueryResult {
    recordObservedSqlEngine(config, result.warehouseStats?.engine ?? connector.sqlEngine);
    if (result.queryId && result.warehouseStats && typeof connector.warehouseStats === 'function') {
      this.recentStatements.delete(result.queryId);
      this.recentStatements.set(result.queryId, connector);
      while (this.recentStatements.size > RECENT_STATEMENTS) {
        const oldest = this.recentStatements.keys().next().value;
        if (oldest === undefined) break;
        this.recentStatements.delete(oldest);
      }
    }
    return result;
  }

  async disconnect(): Promise<void> {
    this.recentStatements.clear();
    await this.pool.disconnectAll();
  }
}
