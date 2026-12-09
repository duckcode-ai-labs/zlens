import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, normalizeQueryResultPayload } from '../../api/client';
import { LATE_DPU_READS_MS, readLateWarehouseStats, resetLateWarehouseStatsForTests, WarehouseStatsLine } from './WarehouseStatsLine';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return { ...actual, api: { readWarehouseStats: vi.fn(async () => null) } };
});

describe('the run details line for an Athena statement', () => {
  it('shows what the statement used, and nothing for another warehouse', () => {
    expect(renderToStaticMarkup(<WarehouseStatsLine stats={{ engine: 'duckdb', dpuCount: 60, engineMs: 13_100 }} />)).toContain('Athena (DuckDB engine) · 60 DPU · 13.1 s');
    expect(renderToStaticMarkup(<WarehouseStatsLine stats={undefined} />)).toBe('');
  });

  it('is carried from the server\'s result to the cell, and only when the server sent it', () => {
    const athena = normalizeQueryResultPayload({ columns: ['n'], rows: [{ n: 1 }], rowCount: 1, executionTime: 5, warehouseStats: { engine: 'trino', scannedBytes: 19e9, queryId: 'q-1' } });
    expect(athena.warehouseStats).toEqual({ engine: 'trino', scannedBytes: 19e9, queryId: 'q-1' });
    const other = normalizeQueryResultPayload({ columns: ['n'], rows: [{ n: 1 }], rowCount: 1, executionTime: 5 });
    expect(other).not.toHaveProperty('warehouseStats');
  });
});

describe('the late DPU count', () => {
  const read = vi.mocked(api.readWarehouseStats);
  const base = { engine: 'duckdb', engineMs: 296, queryId: 'q-late' };
  afterEach(() => {
    vi.useRealTimers();
    read.mockReset();
    read.mockImplementation(async () => null);
    resetLateWarehouseStatsForTests();
  });

  // In the live check on Athena the DPU count came 10 to 12 s after the result; one read at 3 s never saw it.
  it('is read again until it arrives, as late as Athena sends it', async () => {
    vi.useFakeTimers();
    read.mockResolvedValueOnce(base).mockResolvedValueOnce(base).mockResolvedValueOnce({ ...base, dpuCount: 1 });
    const late = readLateWarehouseStats('q-late');
    await vi.advanceTimersByTimeAsync(LATE_DPU_READS_MS[1]);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(LATE_DPU_READS_MS[2] - LATE_DPU_READS_MS[1]);
    await expect(late).resolves.toEqual({ ...base, dpuCount: 1 });
    expect(read).toHaveBeenCalledTimes(3);
    // Every place that shows the statement shares the one read.
    await expect(readLateWarehouseStats('q-late')).resolves.toEqual({ ...base, dpuCount: 1 });
    expect(read).toHaveBeenCalledTimes(3);
    expect(LATE_DPU_READS_MS[LATE_DPU_READS_MS.length - 1]).toBeGreaterThanOrEqual(15_000);
  });

  it('stops when the server no longer knows the statement, and tries a failed read again', async () => {
    vi.useFakeTimers();
    read.mockResolvedValueOnce(base).mockResolvedValueOnce(null);
    const forgotten = readLateWarehouseStats('q-late');
    await vi.advanceTimersByTimeAsync(LATE_DPU_READS_MS[LATE_DPU_READS_MS.length - 1]);
    await expect(forgotten).resolves.toEqual(base);
    expect(read).toHaveBeenCalledTimes(2);

    read.mockReset();
    read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ...base, queryId: 'q-retry', dpuCount: 4 });
    const retried = readLateWarehouseStats('q-retry');
    await vi.advanceTimersByTimeAsync(LATE_DPU_READS_MS[1]);
    await expect(retried).resolves.toEqual({ ...base, queryId: 'q-retry', dpuCount: 4 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last read with what it has', async () => {
    vi.useFakeTimers();
    read.mockResolvedValue(base);
    const never = readLateWarehouseStats('q-late');
    await vi.advanceTimersByTimeAsync(LATE_DPU_READS_MS[LATE_DPU_READS_MS.length - 1] + 60_000);
    await expect(never).resolves.toEqual(base);
    expect(read).toHaveBeenCalledTimes(LATE_DPU_READS_MS.length);
  });
});
