import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { normalizeQueryResultPayload } from '../../api/client';
import { WarehouseStatsLine } from './WarehouseStatsLine';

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
