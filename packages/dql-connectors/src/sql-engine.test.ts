import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig, DatabaseConnector } from './connector.js';
import type { ConnectionPoolManager } from './connection-pool.js';
import { QueryExecutor } from './query-executor.js';
import { observedSqlEngine, onSqlEngineChange, recordObservedSqlEngine, resetObservedSqlEngines, sameSqlEngineTarget, type SqlEngineChange } from './sql-engine.js';

/** A stand-in pool whose one connector reports the engine the test sets. */
function poolReporting(engine: { current?: string }): ConnectionPoolManager {
  const connector = {
    driverName: 'athena',
    get sqlEngine() { return engine.current; },
    connect: async () => undefined,
    execute: async () => ({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1, ...(engine.current ? { warehouseStats: { engine: engine.current } } : {}) }),
    disconnect: async () => undefined,
    ping: async () => true,
  } as unknown as DatabaseConnector;
  return { getConnector: async () => connector, removeConnector: async () => undefined, disconnectAll: async () => undefined } as unknown as ConnectionPoolManager;
}

const athena: ConnectionConfig = { driver: 'athena', region: 'us-east-1', workgroup: 'example-wg' };

describe('the SQL engine a connection runs on', () => {
  afterEach(() => resetObservedSqlEngines());

  it('is recorded from each statement and followed through a switch, with each change heard once', async () => {
    const engine: { current?: string } = { current: 'trino' };
    const executor = new QueryExecutor(poolReporting(engine));
    const changes: SqlEngineChange[] = [];
    onSqlEngineChange((change) => changes.push(change));
    expect(observedSqlEngine(athena)).toBeUndefined();
    await executor.executePositional('SELECT 1', [], athena);
    expect(observedSqlEngine(athena)).toBe('trino');
    await executor.executePositional('SELECT 1', [], athena);
    engine.current = 'duckdb';
    await executor.executePositional('SELECT 1', [], athena);
    expect(observedSqlEngine(athena)).toBe('duckdb');
    expect(changes.map((change) => [change.from, change.to])).toEqual([[undefined, 'trino'], ['trino', 'duckdb']]);
  });

  it('is kept apart per connection, and only for Athena', () => {
    recordObservedSqlEngine(athena, 'duckdb');
    expect(observedSqlEngine({ ...athena, workgroup: 'other-wg' })).toBeUndefined();
    recordObservedSqlEngine({ driver: 'duckdb', filepath: ':memory:' }, 'duckdb');
    expect(observedSqlEngine({ driver: 'duckdb', filepath: ':memory:' })).toBeUndefined();
  });

  it('never fails a statement when a listener throws', async () => {
    onSqlEngineChange(() => { throw new Error('listener broke'); });
    const executor = new QueryExecutor(poolReporting({ current: 'duckdb' }));
    await expect(executor.executePositional('SELECT 1', [], athena)).resolves.toMatchObject({ rowCount: 0 });
    expect(observedSqlEngine(athena)).toBe('duckdb');
  });

  it('names the same workgroup the same, whatever else the settings hold, and never another driver', () => {
    expect(sameSqlEngineTarget(athena, { ...athena, database: 'sales', name: 'default' } as ConnectionConfig)).toBe(true);
    expect(sameSqlEngineTarget(athena, { ...athena, workgroup: 'other-wg' })).toBe(false);
    expect(sameSqlEngineTarget(athena, { ...athena, region: 'us-east-2' })).toBe(false);
    expect(sameSqlEngineTarget({ driver: 'duckdb', filepath: ':memory:' }, { driver: 'duckdb', filepath: ':memory:' })).toBe(false);
  });
});

describe('a statement\'s late figures', () => {
  afterEach(() => resetObservedSqlEngines());

  /** A connector whose statement reports no DPU count at first; Athena reports it a few seconds later. */
  function lateDpuPool(calls: string[]): ConnectionPoolManager {
    const connector = {
      driverName: 'athena',
      sqlEngine: 'duckdb',
      connect: async () => undefined,
      execute: async () => ({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1, queryId: 'q-1', warehouseStats: { engine: 'duckdb', engineMs: 13_100 } }),
      warehouseStats: async (queryId: string) => {
        calls.push(queryId);
        return { engine: 'duckdb', engineMs: 13_100, dpuCount: 60 };
      },
      disconnect: async () => undefined,
      ping: async () => true,
    } as unknown as DatabaseConnector;
    return { getConnector: async () => connector, removeConnector: async () => undefined, disconnectAll: async () => undefined } as unknown as ConnectionPoolManager;
  }

  it('are read again from the connector that ran the statement, and only for a statement this executor ran', async () => {
    const calls: string[] = [];
    const executor = new QueryExecutor(lateDpuPool(calls));
    expect(await executor.warehouseStats('q-1')).toBeUndefined();
    const result = await executor.executePositional('SELECT 1', [], athena);
    expect(result.warehouseStats).toEqual({ engine: 'duckdb', engineMs: 13_100 });
    expect(await executor.warehouseStats('q-1')).toEqual({ engine: 'duckdb', engineMs: 13_100, dpuCount: 60 });
    expect(await executor.warehouseStats('q-someone-else')).toBeUndefined();
    expect(calls).toEqual(['q-1']);
  });

  it('are never kept for a warehouse that reports none', async () => {
    const connector = {
      driverName: 'duckdb',
      connect: async () => undefined,
      execute: async () => ({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1, queryId: 'q-2' }),
      warehouseStats: async () => ({ engine: 'duckdb' }),
      disconnect: async () => undefined,
      ping: async () => true,
    } as unknown as DatabaseConnector;
    const executor = new QueryExecutor({ getConnector: async () => connector, removeConnector: async () => undefined, disconnectAll: async () => undefined } as unknown as ConnectionPoolManager);
    await executor.executePositional('SELECT 1', [], { driver: 'duckdb', filepath: ':memory:' });
    expect(await executor.warehouseStats('q-2')).toBeUndefined();
  });
});
