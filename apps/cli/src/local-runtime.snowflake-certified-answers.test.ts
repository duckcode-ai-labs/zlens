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
 * Certified answers for agents in the server: the ZLens app for Snowflake brings the app's own
 * core.certified_answers up to date after it starts, and removes an answer as soon as it is withdrawn. A draft is
 * never written. Off the switch (a laptop install, or Snowflake's sign-in without the app's settings) nothing about
 * the list exists and no statement names its table. Made-up names; no live account.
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
// A row count in two places: the run tool binds a row count in one place only, so it is listed as not offered.
const TOP = 'block "top_stores" {\n    domain = "retail"\n    type = "custom"\n    status = "certified"\n    owner = "jsmith"\n    description = "Top stores by sales"\n    examples = [{ question = "Which stores sold the most?" }]\n    params { top_n: number = 5 }\n    query = """\nSELECT * FROM (SELECT STORE_NAME, SUM(AMOUNT) AS total FROM SALES.RETAIL.STORE_SALES GROUP BY STORE_NAME ORDER BY total DESC LIMIT ${top_n}) x ORDER BY total LIMIT ${top_n}\n"""\n}\n';
const TOP_COMPANION = COMPANION.replace(/sales_by_year/g, 'top_stores').replace(/sourceSha256: .*/, `sourceSha256: ${certifiedSourceSha256(TOP)}`);
const DRAFT = 'block "draft_returns" {\n    domain = "retail"\n    type = "custom"\n    status = "draft"\n    owner = "jsmith"\n    description = "Returns by store"\n    examples = [{ question = "What were returns by store?" }]\n    query = """\nSELECT STORE_NAME, COUNT(*) AS returns FROM SALES.RETAIL.RETURNS GROUP BY STORE_NAME\n"""\n}\n';

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start(mode: 'app' | 'laptop' | 'sign-in-only', extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zlens-certified-answers-'));
  roots.push(root);
  const files: Record<string, string> = {
    'blocks/sales_by_year.dql': CERTIFIED,
    'semantic-layer/blocks/sales_by_year.yaml': COMPANION,
    'blocks/draft_returns.dql': DRAFT,
    ...extra,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify(mode === 'laptop'
    ? { project: 'laptop', connections: { default: { driver: 'duckdb', filepath: ':memory:' } } }
    : { project: 'sf', connections: { default: { driver: 'snowflake', account: 'test-account', username: 'app', database: 'SALES' } } }));
  // Every statement sent anywhere: through the project's connection, and through the app's own query.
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
    return [];
  }) as SnowflakeAppQuery;
  // The switch is off unless the app's settings are on: make sure the environment does not turn it on.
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
  const listStatements = () => statements.filter((sql) => /CERTIFIED_ANSWERS|AGENT_TOOLS|ZLENS_TOOLS|MCP SERVER/i.test(sql));
  return { call, statements, listStatements, list: () => list };
}

describe('the list of certified answers for agents, in the server', () => {
  it('brings the app\'s table up to date after the start, never writes a draft, and removes an answer once withdrawn', async () => {
    const app = await start('app');
    await vi.waitFor(() => expect(app.list()?.status().state).toBe('written'), { timeout: 10_000, interval: 50 });
    const [refresh, merge, ...rest] = app.listStatements();
    expect(rest).toEqual([]);
    expect(refresh).toBe("DELETE FROM ZLENS_APP.CORE.CERTIFIED_ANSWERS WHERE name NOT IN ('sales_by_year')");
    expect(merge).toContain('MERGE INTO ZLENS_APP.CORE.CERTIFIED_ANSWERS t');
    expect(merge).toContain("'sales_by_year', 'What were sales by store in 2024?', 'Sales by store in a year'");
    expect(merge).toContain("WHERE YEAR(SOLD_AT) = TO_NUMBER(?) GROUP BY STORE_NAME', '[\"year\"]'");
    expect(merge).toContain("'Jo Smith', '2026-12-09T08:00:00.000Z', '[\"SALES.RETAIL.STORE_SALES\"]', TRUE, NULL, '{\"parsed\":true,");
    // What the keep-right check watches, read with the default year written in: up to the end of 2024.
    expect(merge).toContain('\"latestDate\":\"2024-12-31\"');
    // The current certified version, from History.
    expect(merge).toMatch(/, 1, 'Jo Smith'/);
    expect(merge).not.toContain('draft_returns');
    // The default is offered among the inputs, never written into the SQL.
    expect(merge).not.toContain('= 2024');
    expect(merge).toContain('"default":2024');
    expect(app.list()?.status()).toMatchObject({ table: 'ZLENS_APP.CORE.CERTIFIED_ANSWERS', answers: 1, offered: 1 });

    // Withdrawn: History makes the version, and the row is removed at once.
    const withdrawn = await app.call('/api/blocks/status', { method: 'POST', body: JSON.stringify({ path: 'blocks/sales_by_year.dql', newStatus: 'deprecated' }) });
    expect(withdrawn.status).toBe(200);
    await vi.waitFor(() => expect(app.listStatements()).toContain("DELETE FROM ZLENS_APP.CORE.CERTIFIED_ANSWERS WHERE name IN ('sales_by_year')"), { timeout: 10_000, interval: 50 });
    expect(app.listStatements().slice(2)).toEqual(["DELETE FROM ZLENS_APP.CORE.CERTIFIED_ANSWERS WHERE name IN ('sales_by_year')"]);
    expect(app.list()?.status()).toMatchObject({ state: 'written', answers: 0 });
  });

  it('lists an answer with a row count in two places as not offered, with the reason and no SQL', async () => {
    const app = await start('app', { 'blocks/top_stores.dql': TOP, 'semantic-layer/blocks/top_stores.yaml': TOP_COMPANION });
    await vi.waitFor(() => expect(app.list()?.status().state).toBe('written'), { timeout: 10_000, interval: 50 });
    const merge = app.listStatements().find((sql) => sql.startsWith('MERGE INTO'))!;
    expect(merge).toContain("WHERE YEAR(SOLD_AT) = TO_NUMBER(?) GROUP BY STORE_NAME'");
    expect(merge).toContain("FALSE, 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.', NULL)");
    expect(merge).not.toContain('LIMIT ?');
    expect(app.list()?.status()).toMatchObject({ answers: 2, offered: 1 });
  });

  it.each(['laptop', 'sign-in-only'] as const)('with the switch off (%s), has no list and sends no statement about it or the agent tools', async (mode) => {
    const off = await start(mode, { 'blocks/top_stores.dql': TOP, 'semantic-layer/blocks/top_stores.yaml': TOP_COMPANION });
    await new Promise((done) => setTimeout(done, 300));
    const withdrawn = await off.call('/api/blocks/status', { method: 'POST', body: JSON.stringify({ path: 'blocks/sales_by_year.dql', newStatus: 'deprecated' }) });
    expect(withdrawn.status).toBe(200);
    await new Promise((done) => setTimeout(done, 300));
    expect(off.list()).toBeUndefined();
    expect(off.listStatements()).toEqual([]);
  });
});
