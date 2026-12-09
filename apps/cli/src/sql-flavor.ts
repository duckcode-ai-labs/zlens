import { observedSqlEngine, type ConnectionConfig } from '@zlens/connectors';
import { sqlFlavor } from '@zlens/core';

/**
 * Which SQL to write, parse and check for this connection (AW2): its driver, or `athena_duckdb` when the Athena
 * workgroup last ran a statement on Athena's DuckDB engine. Use `connection.driver` itself for which database it
 * is (catalog names, credentials, driver packages); use this for the SQL.
 */
export function connectionSqlFlavor(connection: Pick<ConnectionConfig, 'driver'> & Partial<ConnectionConfig>): string;
export function connectionSqlFlavor(connection: (Pick<ConnectionConfig, 'driver'> & Partial<ConnectionConfig>) | undefined | null): string | undefined;
export function connectionSqlFlavor(connection: (Pick<ConnectionConfig, 'driver'> & Partial<ConnectionConfig>) | undefined | null): string | undefined {
  if (!connection?.driver) return connection?.driver;
  return sqlFlavor(connection.driver, observedSqlEngine(connection)) ?? connection.driver;
}
