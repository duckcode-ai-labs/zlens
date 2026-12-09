/**
 * AW2 part F, the parts without a server: an engine change kept per connection name, the comparison of a block's
 * result on the new engine with its last result on the old one, the line a re-check prints, and what is shown.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareEngineResults, sameValue } from './compare.js';
import { earlierEngineResult, engineResultRecord, ENGINE_RESULT_MAX_ROWS, readEngineResults, withEngineResult, type EngineResultRecord } from './engine-results.js';
import { dismissSqlEngineChange, noteSqlEngine, readSqlEngineState, recordBlockRechecks, sqlEngineStatePath } from './engine-state.js';
import { blockEngineNotes, engineChangeNotices } from './notice.js';
import { recheckCertifiedBlock, recheckSummary } from './recheck.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-engine-state-'));
  roots.push(root);
  return root;
}

function v3(rows: Array<Record<string, unknown>>, columns = Object.keys(rows[0] ?? {})): EngineResultRecord {
  return { engine: 'trino', target: 'connection:sales', resultFingerprint: 'fp-v3', columns, rows, rowCount: rows.length, ranAt: '2026-12-01T00:00:00.000Z' };
}

describe('the engine kept per connection name', () => {
  it('stores a first sighting without calling it a change, and records a change to another engine', () => {
    const root = project();
    expect(noteSqlEngine(root, 'lake', 'trino', '2026-12-01T00:00:00.000Z')).toBeUndefined();
    expect(readSqlEngineState(root).connections.lake).toEqual({ engine: 'trino', seenAt: '2026-12-01T00:00:00.000Z' });
    expect(noteSqlEngine(root, 'lake', 'trino')).toBeUndefined();
    expect(noteSqlEngine(root, 'lake', 'duckdb', '2026-12-09T10:00:00.000Z')).toEqual({ from: 'trino', to: 'duckdb', at: '2026-12-09T10:00:00.000Z' });
    expect(readSqlEngineState(root).connections.lake.change).toEqual({ from: 'trino', to: 'duckdb', at: '2026-12-09T10:00:00.000Z' });
    // The project's local state, never its config file; no key or hash in it.
    expect(sqlEngineStatePath(root)).toBe(join(root, '.dql', 'local', 'sql-engines.json'));
    expect(readFileSync(sqlEngineStatePath(root), 'utf-8')).not.toMatch(/[0-9a-f]{24}/);
  });

  it('keeps no engine it does not know, nor a name that is not one', () => {
    const root = project();
    expect(noteSqlEngine(root, 'lake', 'presto')).toBeUndefined();
    expect(noteSqlEngine(root, '__proto__', 'duckdb')).toBeUndefined();
    expect(readSqlEngineState(root).connections).toEqual({});
  });

  it('is dismissed, and keeps re-check outcomes on the engine they ran on', () => {
    const root = project();
    noteSqlEngine(root, 'lake', 'trino');
    noteSqlEngine(root, 'lake', 'duckdb', '2026-12-09T10:00:00.000Z');
    expect(dismissSqlEngineChange(root, 'lake', '2026-12-09T11:00:00.000Z')).toBe(true);
    expect(dismissSqlEngineChange(root, 'lake')).toBe(false);
    recordBlockRechecks(root, 'lake', 'duckdb', { failed_share: { status: 'differs', message: 'failed_share: differs', at: '2026-12-09T12:00:00.000Z' } });
    const entry = readSqlEngineState(root).connections.lake;
    expect(entry.change?.dismissedAt).toBe('2026-12-09T11:00:00.000Z');
    expect(entry.recheck).toEqual({ engine: 'duckdb', blocks: { failed_share: { status: 'differs', message: 'failed_share: differs', at: '2026-12-09T12:00:00.000Z' } } });
    // Back to engine v3: a new change, and the DuckDB re-checks no longer apply.
    noteSqlEngine(root, 'lake', 'trino', '2026-12-10T00:00:00.000Z');
    expect(readSqlEngineState(root).connections.lake).toEqual({ engine: 'trino', seenAt: '2026-12-10T00:00:00.000Z', change: { from: 'duckdb', to: 'trino', at: '2026-12-10T00:00:00.000Z' } });
  });
});

describe('a block\'s result on each engine', () => {
  it('is kept only for a run Athena reported the engine of', () => {
    expect(engineResultRecord({ columns: ['n'], rows: [{ n: 1 }], rowCount: 1 }, 'connection:pg')).toBeUndefined();
    expect(engineResultRecord({ columns: ['n'], rows: [{ n: 1 }], rowCount: 1, warehouseStats: { engine: 'duckdb' } }, undefined)).toBeUndefined();
    const record = engineResultRecord({ columns: ['n'], rows: [{ n: 1 }], rowCount: 1, resultFingerprint: 'fp', warehouseStats: { engine: 'duckdb' } }, 'connection:sales', new Date('2026-12-09T00:00:00.000Z'));
    expect(record).toEqual({ engine: 'duckdb', target: 'connection:sales', resultFingerprint: 'fp', columns: ['n'], rows: [{ n: 1 }], rowCount: 1, ranAt: '2026-12-09T00:00:00.000Z' });
  });

  it('keeps at most the first 500 rows, and the other engine\'s result beside it', () => {
    const rows = Array.from({ length: ENGINE_RESULT_MAX_ROWS + 20 }, (_, n) => ({ n }));
    const record = engineResultRecord({ columns: ['n'], rows, rowCount: rows.length, warehouseStats: { engine: 'trino' } }, 'connection:sales')!;
    expect(record.rows).toHaveLength(ENGINE_RESULT_MAX_ROWS);
    expect(record.truncated).toBe(true);
    const both = withEngineResult({ duckdb: { ...record, engine: 'duckdb' } }, record);
    expect(Object.keys(readEngineResults(both)).sort()).toEqual(['duckdb', 'trino']);
    expect(earlierEngineResult(both, 'duckdb', 'connection:sales')?.engine).toBe('trino');
    // Never one on other data.
    expect(earlierEngineResult(both, 'duckdb', 'connection:other')).toBeUndefined();
  });
});

describe('comparing a block\'s result on the new engine with its last on the old', () => {
  it('matches by fingerprint, then by value, through the two engines\' spellings', () => {
    expect(compareEngineResults(v3([{ n: 1 }]), { columns: ['n'], rows: [{ n: 1 }], rowCount: 1, resultFingerprint: 'fp-v3' }))
      .toMatchObject({ status: 'matches', how: 'fingerprint' });
    // Upper-case column on DuckDB, a decimal written as text on v3, a date with its midnight time, a float sum's last bits.
    const before = v3([{ region: 'EU', failed_share: '1.86', day: '2026-12-01 00:00:00.000', total: 0.30000000000000004 }]);
    expect(compareEngineResults(before, { columns: ['REGION', 'FAILED_SHARE', 'DAY', 'TOTAL'], rows: [{ REGION: 'EU', FAILED_SHARE: 1.86, DAY: '2026-12-01', TOTAL: 0.3 }], rowCount: 1 }))
      .toMatchObject({ status: 'matches', how: 'values' });
    expect(compareEngineResults(v3([{ k: 'a' }, { k: 'b' }]), { columns: ['k'], rows: [{ k: 'b' }, { k: 'a' }], rowCount: 2 }))
      .toMatchObject({ status: 'matches', how: 'values_other_order' });
    expect(sameValue(null, undefined)).toBe(true);
    expect(sameValue(0, null)).toBe(false);
  });

  it('names the first differing row and column: 1 on engine v3, 1.86 on the DuckDB engine', () => {
    const before = v3([{ region: 'EU', failed_share: 1 }, { region: 'US', failed_share: 2 }]);
    expect(compareEngineResults(before, { columns: ['region', 'failed_share'], rows: [{ region: 'EU', failed_share: 1.86 }, { region: 'US', failed_share: 2.4 }], rowCount: 2 }))
      .toEqual({ status: 'differs', kind: 'value', row: 1, column: 'failed_share', before: 1, after: 1.86 });
    expect(compareEngineResults(before, { columns: ['region'], rows: [{ region: 'EU' }], rowCount: 1 })).toMatchObject({ status: 'differs', kind: 'columns' });
    expect(compareEngineResults(before, { columns: ['region', 'failed_share'], rows: [{ region: 'EU', failed_share: 1 }], rowCount: 1 })).toMatchObject({ status: 'differs', kind: 'row_count' });
    expect(compareEngineResults({ ...before, rows: undefined }, { columns: ['region', 'failed_share'], rows: [], rowCount: 2 })).toMatchObject({ status: 'differs', kind: 'fingerprint_only' });
  });
});

describe('one line per block', () => {
  const tests = { passed: 1, failed: 0, failures: [] };
  const run = (value: number, engine = 'duckdb') => async () => ({ engine, result: { columns: ['failed_share'], rows: [{ failed_share: value }], rowCount: 1 }, tests });
  const records = { trino: v3([{ failed_share: 1 }]) };

  it('says it differs, it matches, there was no earlier result, or it could not run', async () => {
    const base = { target: 'connection:sales', previousEngine: 'trino', currentEngine: 'duckdb' };
    const differs = await recheckCertifiedBlock({ ...base, block: { name: 'failed_share' }, records, run: run(1.86) });
    expect(differs).toMatchObject({ status: 'differs', engine: 'duckdb', comparedWith: 'trino' });
    expect(differs.text).toBe('failed_share: differs from engine v3 at row 1, column failed_share: 1 on engine v3, 1.86 on the DuckDB engine.');
    const matches = await recheckCertifiedBlock({ ...base, block: { name: 'failed_share' }, records, run: run(1) });
    expect(matches.text).toBe('failed_share: matches its last result on engine v3.');
    const none = await recheckCertifiedBlock({ ...base, block: { name: 'new_block' }, records: {}, run: run(1) });
    expect(none).toMatchObject({ status: 'no_earlier_result' });
    expect(none.text).toBe('new_block: no earlier result to compare; its test passes on the DuckDB engine.');
    const failing = await recheckCertifiedBlock({ ...base, block: { name: 'new_block' }, records: {}, run: async () => ({ engine: 'duckdb', result: { columns: [], rows: [], rowCount: 0 }, tests: { passed: 0, failed: 1, failures: ['row_count > 0'] } }) });
    expect(failing).toMatchObject({ status: 'tests_failed' });
    const broken = await recheckCertifiedBlock({ ...base, block: { name: 'broken' }, records, run: async () => { throw new Error('Table not found: example_orders.'); } });
    expect(broken).toMatchObject({ status: 'could_not_run' });
    expect(broken.text).toBe('broken: could not run on the DuckDB engine: Table not found: example_orders.');
    expect(recheckSummary([differs, matches, none, broken])).toBe('4 certified blocks re-checked: 1 matches, 1 differs, 1 with no earlier result, 1 could not run.');
  });

  it('says how many rows it compared when it kept fewer than the result had', async () => {
    // 600 rows on both engines; 500 were kept on engine v3, and the fingerprints differ.
    const rows = Array.from({ length: 500 }, (_, index) => ({ failed_share: index }));
    const kept = { trino: { ...v3(rows), rowCount: 600, truncated: true, resultFingerprint: 'fp-v3' } };
    const line = await recheckCertifiedBlock({
      target: 'connection:sales', previousEngine: 'trino', currentEngine: 'duckdb', block: { name: 'big' }, records: kept,
      run: async () => ({ engine: 'duckdb', result: { columns: ['failed_share'], rows: [...rows, ...rows.slice(0, 100)], rowCount: 600, resultFingerprint: 'fp-duckdb' }, tests }),
    });
    expect(line.status).toBe('matches');
    expect(line.text).toBe('big: its first 500 of 600 rows match its last result on engine v3.');
  });
});

describe('what a person is shown', () => {
  it('a notice saying how many certified blocks a re-check runs, and a note on each until it is re-checked', () => {
    const root = project();
    noteSqlEngine(root, 'lake', 'trino');
    noteSqlEngine(root, 'lake', 'duckdb', '2026-12-09T10:00:00.000Z');
    const blocks = [
      { name: 'failed_share', owner: 'ops-team', certifiedAt: '2026-11-01T00:00:00.000Z' },
      { name: 'revenue', certifiedAt: '2026-11-01T00:00:00.000Z' },
      // Certified on the new engine, after the change: nothing to re-check.
      { name: 'fresh', certifiedAt: '2026-12-09T11:00:00.000Z' },
    ];
    const [notice] = engineChangeNotices(readSqlEngineState(root), () => blocks);
    expect(notice).toMatchObject({ connection: 'lake', from: 'trino', to: 'duckdb', blocks: ['failed_share', 'revenue'], action: 'Re-check them' });
    expect(notice.text).toBe('This Athena workgroup now runs on the DuckDB engine. 2 certified blocks were last checked on engine v3.');
    expect(blockEngineNotes(readSqlEngineState(root), 'lake', blocks)).toEqual({
      failed_share: { connection: 'lake', state: 'unchecked', engine: 'duckdb', text: 'Not yet checked on the DuckDB engine.' },
      revenue: { connection: 'lake', state: 'unchecked', engine: 'duckdb', text: 'Not yet checked on the DuckDB engine.' },
    });

    recordBlockRechecks(root, 'lake', 'duckdb', {
      failed_share: { status: 'differs', message: 'failed_share: differs from engine v3 at row 1.', at: '2026-12-09T12:00:00.000Z' },
      revenue: { status: 'matches', message: 'revenue: matches.', at: '2026-12-09T12:00:00.000Z' },
    });
    // Re-checked: the notice goes; the block that differs is flagged for its owner, and keeps its badge.
    expect(engineChangeNotices(readSqlEngineState(root), () => blocks)).toEqual([]);
    expect(blockEngineNotes(readSqlEngineState(root), 'lake', blocks)).toEqual({
      failed_share: { connection: 'lake', state: 'differs', engine: 'duckdb', text: 'Differs on the DuckDB engine: needs its owner (ops-team).', detail: 'failed_share: differs from engine v3 at row 1.' },
    });
    // Its owner certifies it again on the new engine: the flag goes.
    expect(blockEngineNotes(readSqlEngineState(root), 'lake', [{ ...blocks[0], certifiedAt: '2026-12-10T00:00:00.000Z' }])).toEqual({});
  });

  it('nothing for a connection whose engine never changed, and nothing once dismissed', () => {
    const root = project();
    noteSqlEngine(root, 'lake', 'duckdb');
    expect(engineChangeNotices(readSqlEngineState(root), () => [{ name: 'revenue' }])).toEqual([]);
    expect(blockEngineNotes(readSqlEngineState(root), 'lake', [{ name: 'revenue' }])).toEqual({});
    noteSqlEngine(root, 'lake', 'trino');
    dismissSqlEngineChange(root, 'lake');
    expect(engineChangeNotices(readSqlEngineState(root), () => [{ name: 'revenue' }])).toEqual([]);
    // Dismissing the notice keeps the block's note until it is re-checked.
    expect(blockEngineNotes(readSqlEngineState(root), 'lake', [{ name: 'revenue' }]).revenue?.state).toBe('unchecked');
  });
});
