/** AW2 part F: `zlens certify --recheck-engine [--connection <name>]` parses and prints one line per block. */
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../args.js';
import { formatRecheckEngineLines } from '../commands/certify.js';

describe('zlens certify --recheck-engine', () => {
  it('parses, with a connection name', () => {
    const parsed = parseArgs(['certify', '--recheck-engine', '--connection', 'lake']);
    expect(parsed.command).toBe('certify');
    expect(parsed.flags.recheckEngine).toBe(true);
    expect(parsed.flags.connection).toBe('lake');
    expect(parseArgs(['certify', 'blocks/a.dql']).flags.recheckEngine).toBeUndefined();
  });

  it('prints one line per block and the count', () => {
    expect(formatRecheckEngineLines({
      connection: 'lake',
      engine: 'duckdb',
      lines: [
        { block: 'failed_share', status: 'matches', text: 'failed_share: matches its last result on engine v3.' },
        { block: 'failed_share_whole', status: 'differs', text: 'failed_share_whole: differs from engine v3 at row 1, column failed_share: 1 on engine v3, 1.86 on the DuckDB engine.' },
        { block: 'broken', status: 'could_not_run', text: 'broken: could not run on the DuckDB engine: Table not found.' },
      ],
      summary: '3 certified blocks re-checked: 1 matches, 1 differs, 1 could not run.',
    })).toEqual([
      '  Re-checking certified blocks on lake (the DuckDB engine).',
      '  ✓ failed_share: matches its last result on engine v3.',
      '  ✗ failed_share_whole: differs from engine v3 at row 1, column failed_share: 1 on engine v3, 1.86 on the DuckDB engine.',
      '  ! broken: could not run on the DuckDB engine: Table not found.',
      '  3 certified blocks re-checked: 1 matches, 1 differs, 1 could not run.',
    ]);
  });
});
