export type ColumnType = 'string' | 'number' | 'boolean' | 'date' | 'datetime' | 'null' | 'unknown';

export interface ColumnMeta {
  name: string;
  type: ColumnType;
  driverType: string;
}

export type Row = Record<string, unknown>;

/**
 * What a statement is for: reading rows (`data`) or only the warehouse's
 * schema (`metadata`). A host's row policy (RFC 0010) can treat them apart.
 * `platform` marks a statement ZLens itself issues to keep its own objects (a
 * project's data-file views): with a host, statements a person or a model
 * writes only read, and DQL's own keep their shapes. It is never taken from
 * a request.
 */
export type QueryPurpose = 'data' | 'metadata' | 'platform';

export interface QueryExecutionOptions {
  signal?: AbortSignal;
  /** Defaults to `data`. */
  purpose?: QueryPurpose;
  /** Maximum rows returned to the caller. Connectors must enforce this. */
  maxRows?: number;
  /** Maximum serialized bytes returned to the caller. Connectors must enforce this. */
  maxBytes?: number;
  /** Maximum rows held in one streaming batch. */
  batchSize?: number;
  /** Relative deadline for connector execution and result consumption. */
  deadlineMs?: number;
  /**
   * Snowflake only, and only when given: the statement's own STATEMENT_TIMEOUT_IN_SECONDS, sent as a parameter of
   * that one statement (never set on the session, so no other statement gets it). The client then waits that long
   * plus a margin, in place of its usual deadline, so Snowflake's own timeout ends the statement first. Other
   * connectors ignore it.
   */
  statementTimeoutSeconds?: number;
}

export interface QueryBatch {
  columns: ColumnMeta[];
  rows: Row[];
  rowCount: number;
  byteCount: number;
  queryId?: string;
  truncated?: boolean;
}

/**
 * What the warehouse says a statement used, where it says so (Athena). Every field is optional: a driver fills in
 * what its warehouse reports.
 */
export interface WarehouseStats {
  /**
   * The SQL engine that ran the statement, for a connection whose warehouse can run more than one: Athena's
   * `duckdb` or `trino` (engine version 3), read from the warehouse's own answer for this statement.
   */
  engine?: string;
  /** Bytes the warehouse scanned. */
  scannedBytes?: number;
  /** Time the engine spent running the statement, in milliseconds. */
  engineMs?: number;
  /** Time the statement waited in the warehouse's queue, in milliseconds. */
  queueMs?: number;
  /** Data processing units used (Athena's DuckDB engine). Athena reports it a few seconds after the result. */
  dpuCount?: number;
}

export interface QueryResult {
  columns: ColumnMeta[];
  rows: Row[];
  rowCount: number;
  executionTimeMs: number;
  queryId?: string;
  sqlState?: string;
  vendorCode?: string;
  truncated?: boolean;
  /** Bytes of the result as received (not what the warehouse scanned: see `warehouseStats`). */
  bytesRead?: number;
  /** What the warehouse says the statement used, where the driver can read it. */
  warehouseStats?: WarehouseStats;
}

/**
 * Redacted structured connector error. Vendor fields required for diagnosis
 * survive transport without exposing SQL text, binds, or credentials.
 */
export class ConnectorQueryError extends Error {
  readonly driver: string;
  readonly code = 'CONNECTOR_QUERY_FAILED';
  readonly vendorCode?: string;
  readonly sqlState?: string;
  readonly queryId?: string;
  readonly line?: number;
  readonly position?: number;
  readonly retryable?: boolean;

  constructor(input: {
    driver: string;
    message: string;
    vendorCode?: string;
    sqlState?: string;
    queryId?: string;
    line?: number;
    position?: number;
    retryable?: boolean;
    cause?: Error;
  }) {
    super(input.message, input.cause ? { cause: input.cause } : undefined);
    this.name = 'ConnectorQueryError';
    this.driver = input.driver;
    this.vendorCode = input.vendorCode;
    this.sqlState = input.sqlState;
    this.queryId = input.queryId;
    this.line = input.line;
    this.position = input.position;
    this.retryable = input.retryable;
  }
}
