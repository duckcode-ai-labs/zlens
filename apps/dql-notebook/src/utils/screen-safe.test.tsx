import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NotebookProvider, useNotebookStore } from '../store/NotebookStore';
import { ConnectionPanel, type ConnectionInfo } from '../components/panels/ConnectionPanel';
import { observedTargetParts } from '../components/panels/connection-values';
import { withoutAccountFields } from './screen-safe';

/**
 * The Snowflake account identifier never reaches the screen (end-to-end run on V18 p25, L1: Settings › Database
 * showed it on the line under "Modeling catalog"). Made-up names, shaped like a real organization-account name and
 * an account locator.
 */
const ORG_ACCOUNT = 'EXAMPLEORG-EXAMPLEACCT';
const LOCATOR = 'QZ90817';

function settingsWith(observedTarget: Record<string, unknown>): string {
  const info = {
    default: 'default',
    connections: { default: { driver: 'snowflake', account: '${SNOWFLAKE_ACCOUNT}', host: '${SNOWFLAKE_HOST}', database: 'SALES_DB', schema: 'PUBLIC' } },
    dbtProfiles: [],
    modelingMode: 'warehouse-first',
    metadataStatus: {
      state: 'ready',
      relationCount: 12,
      columnCount: 140,
      scopes: [{ catalogOrDatabase: 'SALES_DB', schemas: ['PUBLIC'] }],
      observedTarget,
    },
  } as unknown as ConnectionInfo;
  return databaseSettings(info);
}

/**
 * Settings › Database. A server render reads the store's initial state (zustand's server snapshot), so the tab is set
 * on that object for the render and put back after it.
 */
function databaseSettings(info: ConnectionInfo): string {
  const initial = useNotebookStore.getInitialState();
  const before = initial.settingsTab;
  initial.settingsTab = 'database';
  try {
    return renderToStaticMarkup(<NotebookProvider><ConnectionPanel variant="page" initialInfo={info} /></NotebookProvider>);
  } finally {
    initial.settingsTab = before;
  }
}

describe('Settings › Database never shows the warehouse account (L1)', () => {
  it('the line under "Modeling catalog" names the role, warehouse, database and schema, not the account', () => {
    // An older server still sends the account: the page leaves it out all the same.
    const markup = settingsWith({ driver: 'snowflake', accountOrWorkspace: ORG_ACCOUNT, role: 'APP_ROLE', warehouse: 'APP_WH', defaultCatalogOrDatabase: 'SALES_DB', defaultSchema: 'PUBLIC' });
    expect(markup).toContain('APP_ROLE · APP_WH · SALES_DB · PUBLIC');
    expect(markup).not.toContain(ORG_ACCOUNT);
    expect(markup).not.toContain('EXAMPLEORG');
    // The saved connection's account and host are said in words, never shown.
    expect(markup).not.toContain('SNOWFLAKE_ACCOUNT');
    expect(markup).not.toContain('SNOWFLAKE_HOST');
  });

  it('observedTargetParts never includes the account, whatever the target carries', () => {
    const target = { driver: 'snowflake', accountOrWorkspace: LOCATOR, account: LOCATOR, role: 'R', warehouse: 'W', defaultCatalogOrDatabase: 'D', defaultSchema: 'S' };
    expect(observedTargetParts(target)).toEqual(['R', 'W', 'D', 'S']);
    expect(observedTargetParts(undefined)).toEqual([]);
  });

  it('a connection URL is masked in the connection rows', () => {
    const info = {
      default: 'pg',
      connections: { pg: { driver: 'postgresql', connectionString: ['postgresql://analyst:hunter2', 'db.internal.example:5432/sales'].join('@') } },
      dbtProfiles: [],
    } as unknown as ConnectionInfo;
    // The side panel's connection list.
    const markup = renderToStaticMarkup(<NotebookProvider><ConnectionPanel variant="panel" initialInfo={info} /></NotebookProvider>);
    expect(markup).toContain('connectionString');
    expect(markup).not.toContain('hunter2');
    expect(markup).not.toContain('db.internal.example');
  });
});

describe('evidence printed as JSON leaves out every account field (L1)', () => {
  it('a target binding, a saved runtime context and an account mismatch keep no account', () => {
    const evidence = {
      targetBinding: {
        executionTarget: {
          driver: 'snowflake',
          fingerprint: 'abc123',
          redactedContext: { account: ORG_ACCOUNT, accountLocator: LOCATOR, accountName: 'EXAMPLEACCT', organization: 'EXAMPLEORG', database: 'SALES_DB', role: 'APP_ROLE' },
        },
      },
      executionTargetContext: { account: ORG_ACCOUNT, warehouse: 'APP_WH' },
      observedTarget: { accountOrWorkspace: ORG_ACCOUNT, role: 'APP_ROLE' },
      mismatches: [{ field: 'account', expected: ORG_ACCOUNT, actual: LOCATOR }, { field: 'role', expected: 'A', actual: 'B' }],
    };
    const shown = JSON.stringify(evidence, withoutAccountFields, 2);
    expect(shown).not.toContain(ORG_ACCOUNT);
    expect(shown).not.toContain(LOCATOR);
    expect(shown).not.toContain('EXAMPLEORG');
    expect(shown).not.toContain('EXAMPLEACCT');
    expect(JSON.parse(shown)).toMatchObject({
      targetBinding: { executionTarget: { fingerprint: 'abc123', redactedContext: { database: 'SALES_DB', role: 'APP_ROLE' } } },
      executionTargetContext: { warehouse: 'APP_WH' },
      observedTarget: { role: 'APP_ROLE' },
      mismatches: [{ field: 'account' }, { field: 'role', expected: 'A', actual: 'B' }],
    });
  });
});

/** Every non-test source file of the page. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe('no page code reads an account field to show it (L1)', () => {
  it('nothing reads accountOrWorkspace, accountLocator or a target context\'s account', () => {
    const root = join(__dirname, '..');
    const readers = sources(root)
      .filter((path) => !path.endsWith(join('utils', 'screen-safe.ts')))
      .filter((path) => /accountOrWorkspace|accountLocator|accountOrHost|(?:Context|redactedContext)\??\.(?:account|accountName|organization)\b/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(root, path));
    expect(readers).toEqual([]);
  });
});
