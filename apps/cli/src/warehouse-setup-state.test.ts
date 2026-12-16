import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DATA_CHANGED_WHILE_CHECKING,
  draftOnceMoreIfDataChanged,
  plainCheckFailure,
  plainSetupError,
  readWarehouseSetupState,
  setupStatusLine,
  timeLimitProblemText,
  warehouseSetupStatePath,
} from './warehouse-setup-state.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('setup errors in plain words (the Snowflake large test, 26 Nov 2026)', () => {
  it('says a statement ran into its time limit, never the driver\'s words', () => {
    expect(plainSetupError('Snowflake query failed: SQL execution canceled')).toBe('a statement took longer than its time limit, so ZLens stopped it');
    expect(plainSetupError('Snowflake query exceeded the 60000ms deadline.')).toBe('a statement took longer than 60 seconds, so ZLens stopped it');
    expect(plainSetupError('Statement reached its statement or warehouse timeout of 60 second(s) and was canceled.')).toBe('a statement took longer than its time limit, so ZLens stopped it');
    // Any other error keeps its own words.
    expect(plainSetupError('Snowflake query failed: SQL compilation error: Object does not exist')).toBe('Snowflake query failed: SQL compilation error: Object does not exist');
  });

  it('says what a skipped check means: not checked, the drafts do not rely on it, Ask still uses it', () => {
    expect(timeLimitProblemText('LINEITEM', 1, 60)).toBe('LINEITEM: not checked. A check took longer than the 60-second limit for background checks, so ZLens skipped it, and the drafts do not rely on it. Ask can still use it: its columns were read.');
    expect(timeLimitProblemText('LINEITEM and ORDERS', 2, 60)).toContain('Ask can still use them: their columns were read.');
  });

  it('a state an earlier build saved reads the same plain way, on the page and on the launcher', () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-setup-state-'));
    roots.push(root);
    const path = warehouseSetupStatePath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      version: 1,
      connectionId: 'default',
      scopes: [{ catalogOrDatabase: 'SALES', schemas: ['PUBLIC'] }],
      check: true,
      read: { state: 'failed', error: 'Snowflake query failed: SQL execution canceled' },
      checks: {
        state: 'done',
        problems: [
          { relations: ['SALES.VIEWS.LINEITEM', 'SALES.VIEWS.ORDERS'], kind: 'failed', text: 'LINEITEM and ORDERS: a check failed: Snowflake query failed: SQL execution canceled' },
          { relations: ['SALES.PUBLIC.EVENTS'], kind: 'failed', text: 'EVENTS: a check failed: Snowflake query failed: SQL compilation error: invalid identifier' },
          { relations: ['SALES.PUBLIC.PRODUCT_CATEGORY', 'SALES.PUBLIC.PURCHASE_LINES'], kind: 'failed', text: "PRODUCT_CATEGORY and PURCHASE_LINES: a check failed: Snowflake query failed: Numeric value 'Components' is not recognized" },
          { relations: ['SALES.PUBLIC.A', 'SALES.PUBLIC.B'], kind: 'join', text: 'A → B: join not checked: Snowflake query failed: Insufficient privileges to operate on table B' },
          { relations: ['SALES.PUBLIC.C', 'SALES.PUBLIC.D'], kind: 'join', text: 'C → D: join not checked: D has 9,000,000 rows, over the read budget' },
        ],
        error: 'Project sources changed before the authoring proposal was previewed.',
      },
    }));
    const state = readWarehouseSetupState(root)!;
    expect(state.read.error).toBe('a statement took longer than its time limit, so ZLens stopped it');
    expect(state.checks?.problems).toEqual([
      { relations: ['SALES.VIEWS.LINEITEM', 'SALES.VIEWS.ORDERS'], kind: 'too_big', text: timeLimitProblemText('LINEITEM and ORDERS', 2, 60) },
      // L2 (V18 p25): a failed check or join an earlier build kept in the warehouse's words reads in plain words.
      { relations: ['SALES.PUBLIC.EVENTS'], kind: 'failed', text: 'EVENTS: a column this check reads is not in the table, so this check was skipped.' },
      { relations: ['SALES.PUBLIC.PRODUCT_CATEGORY', 'SALES.PUBLIC.PURCHASE_LINES'], kind: 'failed', text: 'PRODUCT_CATEGORY and PURCHASE_LINES: the columns that join these tables hold different kinds of values, so this join was skipped.' },
      { relations: ['SALES.PUBLIC.A', 'SALES.PUBLIC.B'], kind: 'join', text: 'A → B: ZLens may not read one of these tables, so this join was skipped.' },
      // ZLens's own reason stays as it was.
      { relations: ['SALES.PUBLIC.C', 'SALES.PUBLIC.D'], kind: 'join', text: 'C → D: join not checked: D has 9,000,000 rows, over the read budget' },
    ]);
    expect(state.checks?.error).toBe(DATA_CHANGED_WHILE_CHECKING);
    expect(JSON.stringify(state)).not.toMatch(/SQL execution canceled|Snowflake query failed|authoring proposal/);
    const line = setupStatusLine(state, null, null);
    expect(line.line).toBe('ZLens could not read the chosen schemas: a statement took longer than its time limit, so ZLens stopped it');
  });
});

describe('a failed check in plain words, the raw error in the log (L2, V18 p25)', () => {
  it('says what each kind of failure means for the drafts', () => {
    expect(plainCheckFailure("Snowflake query failed: Numeric value 'Components' is not recognized", 2))
      .toBe('the columns that join these tables hold different kinds of values, so this join was skipped.');
    expect(plainCheckFailure("Snowflake query failed: Timestamp 'n/a' is not recognized", 1))
      .toBe('a column holds a different kind of value than the check expected, so this check was skipped.');
    expect(plainCheckFailure("Snowflake query failed: SQL compilation error: Object 'SALES.PUBLIC.X' does not exist or not authorized.", 1))
      .toBe('ZLens may not read this table, so this check was skipped.');
    expect(plainCheckFailure("Snowflake query failed: SQL compilation error: error line 1 at position 7 invalid identifier 'X'", 2))
      .toBe('a column this check reads is not in the table, so this join was skipped.');
    expect(plainCheckFailure('Snowflake query failed: Warehouse is suspended', 2)).toBe('the warehouse could not run this check, so this join was skipped.');
    for (const tables of [1, 2]) {
      for (const raw of ["Numeric value 'Components' is not recognized", 'invalid identifier', 'Insufficient privileges', 'anything else']) {
        expect(plainCheckFailure(`Snowflake query failed: ${raw}`, tables)).not.toMatch(/Snowflake|recognized|identifier|privileges/);
      }
    }
  });
});

describe('the project changed while the checks drafted (bug 15, V18 p25)', () => {
  const stale = () => Object.assign(new Error('Project sources changed before the authoring proposal was previewed.'), { code: 'PROPOSAL_STALE' });

  it('says so in plain words', () => {
    expect(plainSetupError('Project sources changed before the authoring proposal was previewed.')).toBe(DATA_CHANGED_WHILE_CHECKING);
    expect(DATA_CHANGED_WHILE_CHECKING).toBe('your data changed while ZLens was checking it');
  });

  it('drafts once more by itself, reading the project anew', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let snapshots = 0;
    const draft = vi.fn(async () => {
      snapshots += 1;
      if (snapshots === 1) throw stale();
      return { drafted: snapshots };
    });
    await expect(draftOnceMoreIfDataChanged(draft)).resolves.toEqual({ drafted: 2 });
    expect(draft).toHaveBeenCalledTimes(2);
  });

  it('only once, and never for another error or after Stop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const always = vi.fn(async () => { throw stale(); });
    await expect(draftOnceMoreIfDataChanged(always)).rejects.toThrow('Project sources changed');
    expect(always).toHaveBeenCalledTimes(2);
    const other = vi.fn(async () => { throw new Error('Warehouse is suspended'); });
    await expect(draftOnceMoreIfDataChanged(other)).rejects.toThrow('Warehouse is suspended');
    expect(other).toHaveBeenCalledTimes(1);
    const stopped = new AbortController();
    stopped.abort();
    const afterStop = vi.fn(async () => { throw stale(); });
    await expect(draftOnceMoreIfDataChanged(afterStop, stopped.signal)).rejects.toThrow('Project sources changed');
    expect(afterStop).toHaveBeenCalledTimes(1);
  });
});
