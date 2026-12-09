import { describe, expect, it } from 'vitest';
import { formatScannedBytes, needsLateDpuCount, readWarehouseStats, warehouseStatsLine } from './warehouse-stats';

describe('what an Athena statement used, in one line (AW2 part D)', () => {
  it('on the DuckDB engine: DPUs and time; without the DPU count until it arrives', () => {
    expect(warehouseStatsLine({ engine: 'duckdb', dpuCount: 60, engineMs: 13_100 })).toBe('Athena (DuckDB engine) · 60 DPU · 13.1 s');
    expect(warehouseStatsLine({ engine: 'duckdb', engineMs: 13_100, queryId: 'q-1' })).toBe('Athena (DuckDB engine) · 13.1 s');
    expect(warehouseStatsLine({ engine: 'duckdb', engineMs: 850 })).toBe('Athena (DuckDB engine) · 850 ms');
  });

  it('on engine version 3: bytes scanned', () => {
    expect(warehouseStatsLine({ engine: 'trino', scannedBytes: 19.0e9, engineMs: 4_400 })).toBe('Athena (engine v3) · 19.0 GB scanned');
    expect(warehouseStatsLine({ engine: 'trino' })).toBe('Athena (engine v3)');
    expect(formatScannedBytes(170_000_000)).toBe('170.0 MB');
    expect(formatScannedBytes(512)).toBe('512 B');
  });

  it('never a dollar figure, and nothing for a warehouse that said nothing', () => {
    expect(warehouseStatsLine({ engine: 'duckdb', dpuCount: 60, engineMs: 13_100 })).not.toMatch(/\$|USD|cost/i);
    expect(warehouseStatsLine(undefined)).toBeNull();
    expect(warehouseStatsLine({ scannedBytes: 10 })).toBeNull();
    expect(readWarehouseStats(undefined)).toBeUndefined();
    expect(readWarehouseStats({ engine: 'presto', dpuCount: -1 })).toBeUndefined();
  });

  it('reads the DPU count again only for a DuckDB-engine statement that has none yet and a query id', () => {
    expect(needsLateDpuCount({ engine: 'duckdb', engineMs: 1, queryId: 'q-1' })).toBe(true);
    expect(needsLateDpuCount({ engine: 'duckdb', dpuCount: 4, queryId: 'q-1' })).toBe(false);
    expect(needsLateDpuCount({ engine: 'duckdb', engineMs: 1 })).toBe(false);
    expect(needsLateDpuCount({ engine: 'trino', queryId: 'q-1' })).toBe(false);
  });
});
