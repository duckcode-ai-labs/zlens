import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QueryExecutor, QueryResult } from '@zlens/connectors';
import { certifiedSourceSha256 } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';
import type { CertifiedAnswersList } from './snowflake-certified-answers.js';

/**
 * "Use in your agents" in the server: the ZLens app for Snowflake answers with what to copy, filled in with the app's
 * name and the tables its certified answers read, and with where things stand. It reads one row of the app's own
 * core.agent_tools and changes nothing. Off the switch (a laptop install, or Snowflake's sign-in without the app's
 * settings) the path answers 404 and sends no statement. Made-up names; no live account.
 */
const CERTIFIED = 'block "sales_by_year" {\n    domain = "retail"\n    type = "custom"\n    status = "certified"\n    owner = "jsmith"\n    description = "Sales by store in a year"\n    examples = [{ question = "What were sales by store in 2024?" }]\n    params { year: number = 2024 }\n    query = """\nSELECT STORE_NAME, SUM(AMOUNT) AS total FROM SALES.RETAIL.STORE_SALES WHERE YEAR(SOLD_AT) = ${year} GROUP BY STORE_NAME\n"""\n}\n';
const COMPANION = `name: sales_by_year
block: sales_by_year
reviewStatus: certified
certification:
  certifiedBy: jsmith
  certifiedByName: Jo Smith
  certifiedAt: '2026-12-09T08:00:00.000Z'
  via: block-studio
  rules: oss
  sourceSha256: ${certifiedSourceSha256(CERTIFIED)}
`;
// A row count in two places: listed as not offered, so its table gets no grant.
const TOP = 'block "top_stores" {\n    domain = "retail"\n    type = "custom"\n    status = "certified"\n    owner = "jsmith"\n    description = "Top stores by sales"\n    examples = [{ question = "Which stores sold the most?" }]\n    params { top_n: number = 5 }\n    query = """\nSELECT * FROM (SELECT STORE_NAME, SUM(AMOUNT) AS total FROM HR.PEOPLE.STORE_STAFF GROUP BY STORE_NAME ORDER BY total DESC LIMIT ${top_n}) x ORDER BY total LIMIT ${top_n}\n"""\n}\n';
const TOP_COMPANION = COMPANION.replace(/sales_by_year/g, 'top_stores').replace(/sourceSha256: .*/, `sourceSha256: ${certifiedSourceSha256(TOP)}`);

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type RecordRow = { [column: string]: unknown };

async function start(mode: 'app' | 'laptop' | 'sign-in-only', record: RecordRow[] | Error = []) {
  const root = mkdtempSync(join(tmpdir(), 'zlens-agent-tools-page-'));
  roots.push(root);
  const files: { [path: string]: string } = {
    'blocks/sales_by_year.dql': CERTIFIED,
    'semantic-layer/blocks/sales_by_year.yaml': COMPANION,
    'blocks/top_stores.dql': TOP,
    'semantic-layer/blocks/top_stores.yaml': TOP_COMPANION,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify(mode === 'laptop'
    ? { project: 'laptop', connections: { default: { driver: 'duckdb', filepath: ':memory:' } } }
    : { project: 'sf', connections: { default: { driver: 'snowflake', account: 'test-account', username: 'app', database: 'SALES' } } }));
  const statements: string[] = [];
  const run = async (sql: string): Promise<QueryResult> => {
    statements.push(sql);
    if (sql.includes('CURRENT_ACCOUNT()')) return { columns: [], rows: [{ DQL_ACCOUNT: 'ORG-TEST', DQL_DATABASE: 'SALES', DQL_ROLE: 'APP', DQL_WAREHOUSE: 'WH' }], rowCount: 1, executionTimeMs: 1 };
    return { columns: [], rows: [], rowCount: 0, executionTimeMs: 1 };
  };
  const executor = { executePositional: (sql: string) => run(sql), executeQuery: (sql: string) => run(sql), disconnect: async () => undefined } as unknown as QueryExecutor;
  const appQuery: SnowflakeAppQuery = (async (sql: string) => {
    statements.push(sql);
    if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'jsmith' }];
    if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
    if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'RETAIL' }];
    if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'STORE_SALES' }];
    if (sql.includes('AGENT_TOOLS')) {
      if (record instanceof Error) throw record;
      return record;
    }
    return [];
  }) as SnowflakeAppQuery;
  vi.stubEnv('ZLENS_SNOWFLAKE_APP_SETTINGS', '');
  let list: CertifiedAnswersList | undefined;
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor, preferredPort: 0, host: '127.0.0.1',
    ...(mode === 'app'
      ? { snowflakeIngress: {}, snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 } }
      : mode === 'sign-in-only' ? { snowflakeIngress: {} } : {}),
    snowflakeAppQuery: appQuery,
    certifiedAnswersList: { refreshDelayMs: 0, capture: (captured) => { list = captured; } },
    captureServer: (created) => { servers.push(created); },
  });
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'Sf-Context-Current-User': 'JSMITH', 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const toolStatements = () => statements.filter((sql) => /AGENT_TOOLS|ZLENS_TOOLS|MCP SERVER|CALLER/i.test(sql));
  return { call, statements, toolStatements, list: () => list };
}

describe('Use in your agents, in the server', () => {
  it('answers with the snippets for this app and its answers, after one read of the app\'s record, and changes nothing', async () => {
    const app = await start('app', [{ CHOSEN_WAREHOUSE: null, SERVER_STATUS: 'created', SERVER_WAREHOUSE: 'ZLENS_APP_WH', SERVER_ERROR: null, WAREHOUSE_GRANT: 'granted', CHECKED_AT: '2026-12-11T10:00:00.000Z' }]);
    await vi.waitFor(() => expect(app.list()?.status().state).toBe('written'), { timeout: 10_000, interval: 50 });
    // Nothing about the page is read until it is opened.
    expect(app.toolStatements()).toEqual([]);
    const before = app.statements.length;

    const response = await app.call('/api/snowflake-app/agent-tools');
    expect(response.status).toBe(200);
    const body = await response.json() as {
      managed: boolean; appName: string;
      list: { state: string; answers: number; offered: number; lastWrittenAt?: string; current: { answers: number; offered: number } };
      notOffered: Array<{ name: string; reason: string; path?: string }>;
      server: { status: string; warehouse?: string };
      warehouse: { name: string; chosen: boolean; known: boolean; ownWarehouseGrant?: string };
      snippets: { grants: string; check: string; mcpSpec: string; procedureSpec: string; instructions: string };
    };
    // One statement, a read of row 1 of the app's own record: nothing is granted, made or written. (Each request
    // also reads who the app serves and what it was granted, as every request in the app does.)
    expect(app.statements.slice(before).filter((sql) => !/^(SELECT SYS_CONTEXT\('SNOWFLAKE\$APPLICATION'|SHOW TERSE )/.test(sql))).toEqual(['SELECT chosen_warehouse, chosen_at, server_status, server_warehouse, server_error, warehouse_grant, checked_at FROM ZLENS_APP.CORE.AGENT_TOOLS WHERE id = 1']);
    expect(body).toMatchObject({ managed: true, appName: 'ZLENS_APP' });
    expect(body.list).toMatchObject({ state: 'written', answers: 2, offered: 1, current: { answers: 2, offered: 1 } });
    expect(body.list.lastWrittenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.notOffered).toEqual([{ name: 'top_stores', path: 'blocks/top_stores.dql', reason: 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.' }]);
    expect(body.server).toMatchObject({ status: 'created', warehouse: 'ZLENS_APP_WH' });
    expect(body.warehouse).toEqual({ name: 'ZLENS_APP_WH', chosen: false, known: true, ownWarehouseGrant: 'granted' });
    expect(body.snippets.grants).toContain('GRANT APPLICATION ROLE ZLENS_APP.APP_USER TO ROLE <your_role>;');
    expect(body.snippets.grants).toContain('GRANT CALLER USAGE ON DATABASE SALES TO APPLICATION ZLENS_APP;');
    expect(body.snippets.grants).toContain('GRANT CALLER USAGE ON SCHEMA SALES.RETAIL TO APPLICATION ZLENS_APP;');
    expect(body.snippets.grants).toContain('GRANT CALLER SELECT ON TABLE SALES.RETAIL.STORE_SALES TO APPLICATION ZLENS_APP;');
    // The answer not offered never runs, so its table gets no grant.
    expect(body.snippets.grants).not.toContain('HR.PEOPLE');
    expect(body.snippets.check).toContain("CALL ZLENS_APP.APP_PUBLIC.RUN_CERTIFIED_ANSWER('sales_by_year', '{}');");
    expect(body.snippets.mcpSpec).toContain('name: "ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS"');
    expect(body.snippets.procedureSpec).toContain('identifier: "ZLENS_APP.APP_PUBLIC.RUN_CERTIFIED_ANSWER"');
    expect(body.snippets.procedureSpec).toContain('warehouse: "ZLENS_APP_WH"');

    expect((await app.call('/api/snowflake-app/agent-tools', { method: 'POST', body: '{}' })).status).toBe(405);
  });

  it('says when the app\'s record cannot be read, and still gives what to copy', async () => {
    const app = await start('app', new Error("SQL compilation error: Table 'ZLENS_APP.CORE.AGENT_TOOLS' does not exist or not authorized."));
    const body = await (await app.call('/api/snowflake-app/agent-tools')).json() as { server: { status: string; error?: string }; warehouse: { known: boolean }; snippets: { grants: string } };
    expect(body.server).toMatchObject({ status: 'unread', error: "SQL compilation error: Table 'ZLENS_APP.CORE.AGENT_TOOLS' does not exist or not authorized." });
    expect(body.warehouse.known).toBe(false);
    expect(body.snippets.grants).toContain('GRANT APPLICATION ROLE ZLENS_APP.APP_USER TO ROLE <your_role>;');
  });

  it('a warehouse an admin chose joins the grants', async () => {
    const app = await start('app', [{ CHOSEN_WAREHOUSE: 'ANALYTICS_WH', SERVER_STATUS: 'created', SERVER_WAREHOUSE: 'ANALYTICS_WH' }]);
    const body = await (await app.call('/api/snowflake-app/agent-tools')).json() as { warehouse: { name: string; chosen: boolean }; snippets: { grants: string } };
    expect(body.warehouse).toMatchObject({ name: 'ANALYTICS_WH', chosen: true });
    expect(body.snippets.grants).toContain('GRANT CALLER USAGE ON WAREHOUSE ANALYTICS_WH TO APPLICATION ZLENS_APP;');
  });

  it.each(['laptop', 'sign-in-only'] as const)('with the switch off (%s), the path answers 404 and sends no statement', async (mode) => {
    const off = await start(mode, [{ SERVER_STATUS: 'created' }]);
    const response = await off.call('/api/snowflake-app/agent-tools');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ managed: false });
    expect(off.toolStatements()).toEqual([]);
  });
});
