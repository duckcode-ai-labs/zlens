import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabricksConnector, databricksWaitTimeout, normalizeDatabricksHost, resolveDatabricksWarehouseId } from './databricks.js';

describe('Databricks connection helpers', () => {
  it('normalizes workspace hosts to the URL origin', () => {
    expect(normalizeDatabricksHost('adb-123.4.azuredatabricks.net/')).toBe('https://adb-123.4.azuredatabricks.net');
    expect(normalizeDatabricksHost('https://adb-123.4.azuredatabricks.net/sql/warehouses/abc')).toBe('https://adb-123.4.azuredatabricks.net');
  });

  it('extracts the warehouse ID from dbt and JDBC HTTP paths', () => {
    expect(resolveDatabricksWarehouseId('/sql/1.0/warehouses/9196548d010cf14d')).toBe('9196548d010cf14d');
    expect(resolveDatabricksWarehouseId('https://adb.example.com/sql/1.0/warehouses/abc123?o=1234')).toBe('abc123');
  });

  it('keeps raw warehouse identifiers unchanged', () => {
    expect(resolveDatabricksWarehouseId('warehouse-prod-123')).toBe('warehouse-prod-123');
  });

  it('never waits for a first answer past the deadline, within the API range (0, or 5 to 50 seconds)', () => {
    expect(databricksWaitTimeout('50s')).toBe('50s');
    expect(databricksWaitTimeout('50s', 20_000)).toBe('20s');
    expect(databricksWaitTimeout('10s', 20_000)).toBe('10s');
    expect(databricksWaitTimeout('50s', 7_900)).toBe('7s');
    expect(databricksWaitTimeout('50s', 3_000)).toBe('0s');
    expect(databricksWaitTimeout('0s', 60_000)).toBe('0s');
  });
});

/**
 * The connector against a stand-in Statement Execution API (`fetch` replaced): submit, poll, result chunks and
 * cancel, with no Databricks workspace.
 */
describe('Databricks connector (stand-in statement API)', () => {
  const HOST = 'https://dbc-test.example.com';
  const columns = [{ name: 'id', type_text: 'BIGINT' }, { name: 'day', type_text: 'DATE' }];
  const row = (n: number) => [String(n), '2024-01-31'];

  interface Call { method: string; path: string; body?: Record<string, unknown> }
  let calls: Call[] = [];
  type Handler = (call: Call) => unknown | Promise<unknown>;

  /** Replace `fetch` with a handler answering each request; an aborted request fails as the real one does. */
  function standIn(handler: Handler): void {
    calls = [];
    vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string; signal?: AbortSignal } = {}) => {
      if (init.signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError');
      const call: Call = { method: init.method ?? 'GET', path: new URL(url).pathname, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
      calls.push(call);
      const payload = await handler(call);
      return new Response(JSON.stringify(payload ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
  }

  const connect = async () => {
    const connector = new DatabricksConnector();
    await connector.connect({ driver: 'databricks', host: HOST, token: 'test-token', httpPath: '/sql/1.0/warehouses/w1' });
    return connector;
  };
  const submitted = () => calls.find((call) => call.method === 'POST' && call.path === '/api/2.0/sql/statements')!.body!;
  const polls = () => calls.filter((call) => call.method === 'GET' && /^\/api\/2\.0\/sql\/statements\/[^/]+$/.test(call.path));
  const cancels = () => calls.filter((call) => call.method === 'POST' && call.path.endsWith('/cancel'));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs a statement as before: polls until it succeeds, reads every chunk, sends no limit and no cancel', async () => {
    let polled = 0;
    standIn((call) => {
      if (call.method === 'POST') return { statement_id: 'stmt-1', status: { state: 'PENDING' } };
      if (call.path === '/api/2.0/sql/statements/stmt-1') {
        polled += 1;
        return { statement_id: 'stmt-1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns } }, result: { data_array: [row(1), row(2)], next_chunk_internal_link: '/api/2.0/sql/statements/stmt-1/result/chunks/1' } };
      }
      if (call.path === '/api/2.0/sql/statements/stmt-1/result/chunks/1') return { data_array: [row(3)] };
      throw new Error(`unexpected ${call.method} ${call.path}`);
    });
    const connector = await connect();
    const result = await connector.execute('SELECT id, day FROM orders');
    expect(polled).toBe(1);
    expect(submitted()).toMatchObject({ statement: 'SELECT id, day FROM orders', warehouse_id: 'w1', format: 'JSON_ARRAY', disposition: 'INLINE', wait_timeout: '50s', on_wait_timeout: 'CONTINUE' });
    expect(submitted()).not.toHaveProperty('row_limit');
    expect(result.rows).toEqual([{ id: '1', day: '2024-01-31' }, { id: '2', day: '2024-01-31' }, { id: '3', day: '2024-01-31' }]);
    expect(result.rowCount).toBe(3);
    expect(result.columns.map((column) => column.type)).toEqual(['number', 'date']);
    expect(result.truncated).toBeUndefined();
    expect(cancels()).toHaveLength(0);
  });

  it('sends the row cap as row_limit and reports the cut Databricks made', async () => {
    standIn((call) => {
      if (call.method === 'POST') {
        return { statement_id: 'stmt-2', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns }, truncated: true }, result: { data_array: [row(1), row(2), row(3)] } };
      }
      throw new Error(`unexpected ${call.method} ${call.path}`);
    });
    const connector = await connect();
    const result = await connector.execute('SELECT id, day FROM orders', undefined, { maxRows: 2 });
    expect(submitted().row_limit).toBe(3);
    expect(result.rows).toEqual([{ id: '1', day: '2024-01-31' }, { id: '2', day: '2024-01-31' }]);
    expect(result.truncated).toBe(true);
  });

  it('caps the rows itself and stops reading chunks once the cap is proven', async () => {
    standIn((call) => {
      // A warehouse that ignores row_limit: every chunk links to another.
      if (call.method === 'POST') {
        return { statement_id: 'stmt-3', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns } }, result: { data_array: [row(1)], next_chunk_internal_link: '/api/2.0/sql/statements/stmt-3/result/chunks/1' } };
      }
      if (call.path === '/api/2.0/sql/statements/stmt-3/result/chunks/1') return { data_array: [row(2), row(3)], next_chunk_internal_link: '/api/2.0/sql/statements/stmt-3/result/chunks/2' };
      if (call.path === '/api/2.0/sql/statements/stmt-3/result/chunks/2') return { data_array: [row(4), row(5)] };
      throw new Error(`unexpected ${call.method} ${call.path}`);
    });
    const connector = await connect();
    const result = await connector.execute('SELECT id, day FROM orders', undefined, { maxRows: 2 });
    expect(result.rows.map((entry) => entry.id)).toEqual(['1', '2']);
    expect(result.truncated).toBe(true);
    expect(calls.map((call) => call.path)).not.toContain('/api/2.0/sql/statements/stmt-3/result/chunks/2');
  });

  it('stops polling at the deadline and cancels the statement on the server', async () => {
    standIn((call) => {
      if (call.method === 'POST' && call.path.endsWith('/cancel')) return {};
      if (call.method === 'POST') return { statement_id: 'stmt-slow', status: { state: 'PENDING' } };
      return { statement_id: 'stmt-slow', status: { state: 'RUNNING' } };
    });
    const connector = await connect();
    await expect(connector.execute('SELECT slow', undefined, { deadlineMs: 1_200 })).rejects.toThrow(/deadline/);
    // Under 5 seconds left: the first answer comes back at once with the statement's id.
    expect(submitted().wait_timeout).toBe('0s');
    expect(cancels().map((call) => call.path)).toEqual(['/api/2.0/sql/statements/stmt-slow/cancel']);
    const polledAtDeadline = polls().length;
    expect(polledAtDeadline).toBeGreaterThanOrEqual(1);
    await wait(1_200);
    expect(polls()).toHaveLength(polledAtDeadline);
  });

  it('cancels the statement on the server when the caller aborts', async () => {
    standIn((call) => {
      if (call.method === 'POST' && call.path.endsWith('/cancel')) return {};
      if (call.method === 'POST') return { statement_id: 'stmt-abort', status: { state: 'PENDING' } };
      return { statement_id: 'stmt-abort', status: { state: 'RUNNING' } };
    });
    const connector = await connect();
    const controller = new AbortController();
    setTimeout(() => controller.abort('stopped by the user'), 700);
    await expect(connector.execute('SELECT slow', undefined, { signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(cancels().map((call) => call.path)).toEqual(['/api/2.0/sql/statements/stmt-abort/cancel']);
    const polledAtAbort = polls().length;
    await wait(1_200);
    expect(polls()).toHaveLength(polledAtAbort);
  });

  it('cancels a statement whose first answer arrives after the abort, as soon as its id is known', async () => {
    standIn(async (call) => {
      if (call.method === 'POST' && call.path.endsWith('/cancel')) return {};
      if (call.method === 'POST') {
        await wait(300);
        return { statement_id: 'stmt-late', status: { state: 'RUNNING' } };
      }
      return { statement_id: 'stmt-late', status: { state: 'RUNNING' } };
    });
    const connector = await connect();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(connector.execute('SELECT slow', undefined, { signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(cancels()).toHaveLength(0);
    await wait(500);
    expect(cancels().map((call) => call.path)).toEqual(['/api/2.0/sql/statements/stmt-late/cancel']);
    expect(polls()).toHaveLength(0);
  });

  it('sends nothing for a caller that has already given up', async () => {
    standIn(() => {
      throw new Error('no request expected');
    });
    const connector = await connect();
    const controller = new AbortController();
    controller.abort();
    await expect(connector.execute('SELECT 1', undefined, { signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(calls).toHaveLength(0);
  });
});
