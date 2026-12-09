import { describe, expect, it } from 'vitest';
import { NO_ENGINE_CHANGES, readEngineChanges, readEngineRecheck, recheckButtonLabel } from './engine-changes';

describe('an Athena engine change, as the browser reads it', () => {
  it('keeps well-formed notices and notes only', () => {
    expect(readEngineChanges(null)).toBe(NO_ENGINE_CHANGES);
    expect(readEngineChanges({
      notices: [
        { connection: 'lake', from: 'trino', to: 'duckdb', at: '2026-12-09T10:00:00.000Z', blocks: ['a', 'b', 3], text: 'This Athena workgroup now runs on the DuckDB engine.', action: 'Re-check them' },
        { connection: 'lake' },
      ],
      blocks: {
        a: { connection: 'lake', state: 'unchecked', engine: 'duckdb', text: 'Not yet checked on the DuckDB engine.' },
        b: { connection: 'lake', state: 'demoted', engine: 'duckdb', text: 'x' },
      },
    })).toEqual({
      notices: [{ connection: 'lake', from: 'trino', to: 'duckdb', at: '2026-12-09T10:00:00.000Z', blocks: ['a', 'b'], text: 'This Athena workgroup now runs on the DuckDB engine.', action: 'Re-check them' }],
      blocks: { a: { connection: 'lake', state: 'unchecked', engine: 'duckdb', text: 'Not yet checked on the DuckDB engine.' } },
    });
  });

  it('reads a re-check\'s lines, and the button says how many blocks run', () => {
    expect(readEngineRecheck({ connection: 'lake', engine: 'duckdb', summary: '1 certified block re-checked: 1 differs.', lines: [{ block: 'a', status: 'differs', text: 'a: differs' }, { block: 'b', status: 'odd', text: 'b' }] }))
      .toEqual({ connection: 'lake', engine: 'duckdb', summary: '1 certified block re-checked: 1 differs.', lines: [{ block: 'a', status: 'differs', text: 'a: differs' }] });
    expect(recheckButtonLabel({ action: 'Re-check them', blocks: ['a', 'b'] })).toBe('Re-check them (2 blocks)');
    expect(recheckButtonLabel({ action: 'Re-check them', blocks: ['a'] })).toBe('Re-check them (1 block)');
  });
});
