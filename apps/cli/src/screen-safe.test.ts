import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetScreenSafeAccountNames, withoutAccountIdentity } from './screen-safe.js';

/**
 * The Snowflake account identifier never leaves the server (end-to-end run on V18 p25, L1). Made-up names, shaped
 * like a real organization-account name, an account locator and an account host.
 */
const ORG_ACCOUNT = 'EXAMPLEORG-EXAMPLEACCT';
const LOCATOR = 'QZ90817';
const HOST = ['qz90817', 'us-east-1', 'snowflake' + 'computing', 'com'].join('.');

function shown(value: unknown): string {
  return JSON.stringify(value, withoutAccountIdentity);
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetScreenSafeAccountNames();
});

describe('what the browser is sent about the warehouse account (L1)', () => {
  it('a target binding, a saved runtime and a metadata read keep their role, warehouse and database, never the account', () => {
    const value = {
      targetBinding: {
        executionTarget: {
          driver: 'snowflake',
          fingerprint: 'abc123',
          redactedContext: { account: ORG_ACCOUNT, accountLocator: LOCATOR, accountName: 'EXAMPLEACCT', organization: 'EXAMPLEORG', database: 'SALES_DB', schema: 'PUBLIC', role: 'APP_ROLE', warehouse: 'APP_WH' },
        },
      },
      dbtCloud: { executionTargetContext: { account: ORG_ACCOUNT, warehouse: 'APP_WH' } },
      metadataStatus: { observedTarget: { driver: 'snowflake', accountOrWorkspace: ORG_ACCOUNT, role: 'APP_ROLE' } },
      identity: { accountOrHost: HOST, database: 'SALES_DB' },
    };
    const text = shown(value);
    for (const secret of [ORG_ACCOUNT, LOCATOR, 'EXAMPLEORG', 'EXAMPLEACCT', HOST]) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toEqual({
      targetBinding: {
        executionTarget: {
          driver: 'snowflake',
          fingerprint: 'abc123',
          redactedContext: { database: 'SALES_DB', schema: 'PUBLIC', role: 'APP_ROLE', warehouse: 'APP_WH' },
        },
      },
      dbtCloud: { executionTargetContext: { warehouse: 'APP_WH' } },
      metadataStatus: { observedTarget: { driver: 'snowflake', role: 'APP_ROLE' } },
      identity: { database: 'SALES_DB' },
    });
  });

  it('an account mismatch says the account differs without either value', () => {
    const details = { mismatches: [{ field: 'account', expected: ORG_ACCOUNT, actual: LOCATOR }, { field: 'role', expected: 'A', actual: 'B' }] };
    expect(JSON.parse(shown(details))).toEqual({ mismatches: [{ field: 'account' }, { field: 'role', expected: 'A', actual: 'B' }] });
  });

  it('an error or message names no Snowflake host and none of the account names the server signs in with', () => {
    vi.stubEnv('SNOWFLAKE_ACCOUNT', LOCATOR);
    vi.stubEnv('SNOWFLAKE_HOST', HOST);
    resetScreenSafeAccountNames();
    const text = shown({
      error: `Snowflake connection failed: could not reach https://${HOST}/session (account ${LOCATOR}).`,
      run: { message: `Account ${LOCATOR} refused the statement.` },
      // A query's rows are the person's data: never changed.
      rows: [{ NOTE: `${LOCATOR} at ${HOST}` }],
    });
    const parsed = JSON.parse(text) as { error: string; run: { message: string }; rows: Array<{ NOTE: string }> };
    expect(parsed.error).toBe('Snowflake connection failed: could not reach your Snowflake account (account your Snowflake account).');
    expect(parsed.run.message).toBe('Account your Snowflake account refused the statement.');
    expect(parsed.rows[0]!.NOTE).toBe(`${LOCATOR} at ${HOST}`);
  });

  it('leaves everything else as it is', () => {
    const value = { error: "Numeric value 'Components' is not recognized", storage: { azure: { accountName: 'acmelake' } }, count: 3 };
    expect(JSON.parse(shown(value))).toEqual(value);
  });
});
