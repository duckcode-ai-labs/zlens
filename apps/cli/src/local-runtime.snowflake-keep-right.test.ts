import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QueryExecutor, QueryResult } from '@zlens/connectors';
import { certifiedSourceSha256 } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';
import type { CertifiedAnswersList } from './snowflake-certified-answers.js';
import type { KeepRightCheck } from './snowflake-keep-right.js';

/**
 * The keep-right check in the server: the ZLens app for Snowflake calls its own procedure after the list of certified
 * answers is written, offers Check now and a read of the outcomes, and never lets a check keep ZLens up. Off the
 * switch (a laptop install, or Snowflake's sign-in without the app's settings) nothing about it exists and no
 * statement names it. Made-up names; no live account.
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

const roots: string[] = [];
const servers: Server[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const release of releases.splice(0)) release();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SENT = { view: 'SALES.RETAIL.STORE_VIEW', entry: 'ZLENS_SALES_BY_YEAR', action: 'add', mode: 'script', answer: { path: 'blocks/sales_by_year.dql', name: 'sales_by_year' }, preparedAt: '2026-12-10T10:00:00.000Z', yamlSha256: 'a'.repeat(64) };
const REMOVAL_PREPARED = { ...SENT, action: 'remove', preparedAt: '2026-12-14T07:00:00.000Z' };

async function start(mode: 'app' | 'laptop' | 'sign-in-only', options: { holdCalls?: boolean; held?: boolean; advancedAnalytics?: boolean; sends?: unknown[]; viewRead?: { readAt: string; entries: string[] } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zlens-keep-right-'));
  roots.push(root);
  const files: Record<string, string> = { 'blocks/sales_by_year.dql': CERTIFIED, 'semantic-layer/blocks/sales_by_year.yaml': COMPANION };
  // Item 1's record: this answer was sent to one semantic view, and its entry is still there.
  files['.dql/local/snowflake-send-back.json'] = JSON.stringify({ version: 1, views: {}, sends: options.sends ?? [SENT] });
  // What the last import found in the view, when a test says.
  if (options.viewRead) {
    files['.dql/local/snowflake-zlens-entries.json'] = JSON.stringify({ version: 1, views: { [SENT.view]: {
      readAt: options.viewRead.readAt,
      entries: options.viewRead.entries.map((name) => ({ name, question: 'What were sales by store in 2024?', sql: 'SELECT 1' })),
      lastSeen: {},
    } } });
  }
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
  let hold: Promise<void> = Promise.resolve();
  if (options.holdCalls) hold = new Promise<void>((done) => { releases.push(done); });
  const timeouts: Array<[string, number]> = [];
  const appQuery: SnowflakeAppQuery = (async (sql: string, queryOptions?: { statementTimeoutSeconds?: number }) => {
    statements.push(sql);
    if (queryOptions?.statementTimeoutSeconds !== undefined) timeouts.push([sql, queryOptions.statementTimeoutSeconds]);
    if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'jsmith' }];
    if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
    if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'RETAIL' }];
    if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'STORE_SALES' }];
    if (sql.startsWith('CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK')) {
      await hold;
      return [{ KEEP_RIGHT_CHECK: JSON.stringify({ status: 'done', looked_at: 1, rerun: 1, held: 0, notes: 0, query_ms: 800 }) }];
    }
    if (sql.includes('FROM ZLENS_APP.CORE.KEEP_RIGHT k JOIN')) {
      return options.held === false
        ? [{ NAME: 'sales_by_year', VERSION: 1, CHECKED_AT: '2026-12-14T06:00:00Z', OUTCOME: 'ok' }]
        : [{ NAME: 'sales_by_year', VERSION: 1, CHECKED_AT: '2026-12-14T06:00:00Z', OUTCOME: 'held', REASON: 'column_changed', DETAIL: 'Column AMOUNT in STORE_SALES is now text.', FOUND_AT: '2026-12-14T06:00:00Z' }];
    }
    if (sql.includes('FROM ZLENS_APP.CORE.KEEP_RIGHT_RUNS')) {
      return [{ STARTED_AT: '2026-12-14T06:00:00Z', ENDED_AT: '2026-12-14T06:00:05Z', RUN_TRIGGER: 'start', LOOKED_AT: 1, RERUN: 1, HELD: 1, NOTED: 0, ELAPSED_MS: 5000, QUERY_MS: 800, STOPPED_EARLY: false, COLUMN_ERROR: 'SALES.RETAIL.STORE_SALES: Insufficient privileges' }];
    }
    return [];
  }) as SnowflakeAppQuery;
  vi.stubEnv('ZLENS_SNOWFLAKE_APP_SETTINGS', '');
  const clock = { now: Date.parse('2026-12-14T06:00:00Z') };
  let idle: { due: () => boolean } | undefined;
  let keepRight: KeepRightCheck | undefined;
  let list: CertifiedAnswersList | undefined;
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor, preferredPort: 0, host: '127.0.0.1',
    ...(mode === 'app'
      ? {
        snowflakeIngress: {},
        snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 },
        snowflakeIdleSuspend: { minutes: 60, service: 'ZLENS_APP.CORE.ZLENS', now: () => clock.now, capture: (created) => { idle = created as unknown as { due: () => boolean }; } },
      }
      : mode === 'sign-in-only' ? { snowflakeIngress: {} } : {}),
    snowflakeAppQuery: appQuery,
    certifiedAnswersList: { refreshDelayMs: 0, capture: (captured) => { list = captured; } },
    keepRight: { capture: (captured) => { keepRight = captured; } },
    ...(options.advancedAnalytics !== undefined ? { advancedAnalytics: options.advancedAnalytics } : {}),
    captureServer: (created) => { servers.push(created); },
  });
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { 'Sf-Context-Current-User': 'JSMITH', 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const keepRightStatements = () => statements.filter((sql) => /KEEP_RIGHT/i.test(sql));
  return { call, root, statements, keepRightStatements, timeouts, clock, idle: () => idle, keepRight: () => keepRight, list: () => list };
}

describe('the keep-right check, in the server', () => {
  it('runs the whole check after the first write of the list, then reads the outcomes and the last run for the page', async () => {
    const app = await start('app');
    await vi.waitFor(() => expect(app.keepRightStatements()).toContain("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'start')"), { timeout: 10_000, interval: 50 });
    const response = await app.call('/api/snowflake-app/keep-right', { headers: { 'x-dql-background': '1' } });
    expect(response.status).toBe(200);
    const body = await response.json() as { managed: boolean; read: string; answers: Array<Record<string, unknown>>; lastRun: Record<string, unknown> };
    expect(body).toMatchObject({ managed: true, read: 'ok' });
    expect(body.answers).toEqual([expect.objectContaining({ name: 'sales_by_year', outcome: 'held', reason: 'column_changed', foundAt: '2026-12-14T06:00:00.000Z' })]);
    // Held, and sent to a semantic view: the view its entry is in, for a removal script its owner may apply.
    expect(body.answers[0]).toMatchObject({ path: 'blocks/sales_by_year.dql', sentTo: [{ view: 'SALES.RETAIL.STORE_VIEW', entry: 'ZLENS_SALES_BY_YEAR' }] });
    expect(body.lastRun).toMatchObject({ trigger: 'start', rerun: 1, queryMs: 800, columnError: 'SALES.RETAIL.STORE_SALES: Insufficient privileges' });
    // Only the app's own tables and procedure; never a customer table.
    for (const sql of app.keepRightStatements()) expect(sql).toMatch(/^(CALL ZLENS_APP\.APP_PUBLIC\.KEEP_RIGHT_CHECK\(|SELECT [^;]* FROM ZLENS_APP\.CORE\.KEEP_RIGHT(_RUNS)? )/);
    // The CALL alone carries a statement timeout of its own (900 seconds): every other statement keeps the usual one.
    expect(app.timeouts).toEqual([["CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'start')", 900]]);
  });

  it('keeps a held answer\'s removal block after Prepare removal, until an import finds the entry gone (run 26: I12)', async () => {
    const sentTo = async (app: Awaited<ReturnType<typeof start>>) => {
      let answers: Array<Record<string, unknown>> = [];
      await vi.waitFor(async () => {
        const body = await (await app.call('/api/snowflake-app/keep-right', { headers: { 'x-dql-background': '1' } })).json() as { read: string; answers: Array<Record<string, unknown>> };
        expect(body.read).toBe('ok');
        answers = body.answers;
      }, { timeout: 10_000, interval: 50 });
      return answers[0]?.sentTo;
    };
    // The removal is prepared, and no import read the view since: the entry may still be there, so the card keeps it.
    const prepared = await start('app', { sends: [SENT, REMOVAL_PREPARED], viewRead: { readAt: '2026-12-11T00:00:00.000Z', entries: ['ZLENS_SALES_BY_YEAR'] } });
    expect(await sentTo(prepared)).toEqual([{ view: 'SALES.RETAIL.STORE_VIEW', entry: 'ZLENS_SALES_BY_YEAR' }]);
    // An import after the removal still finds it: the owner has not run the script yet.
    const notRun = await start('app', { sends: [SENT, REMOVAL_PREPARED], viewRead: { readAt: '2026-12-15T00:00:00.000Z', entries: ['ZLENS_SALES_BY_YEAR'] } });
    expect(await sentTo(notRun)).toEqual([{ view: 'SALES.RETAIL.STORE_VIEW', entry: 'ZLENS_SALES_BY_YEAR' }]);
    // An import after the removal no longer finds it: gone, so the card has nothing to remove.
    const gone = await start('app', { sends: [SENT, REMOVAL_PREPARED], viewRead: { readAt: '2026-12-15T00:00:00.000Z', entries: [] } });
    expect(await sentTo(gone)).toBeUndefined();
  });

  it('starts a check on Check now and answers at once, and asks only with POST', async () => {
    const app = await start('app');
    await vi.waitFor(() => expect(app.keepRightStatements()).toContain("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'start')"), { timeout: 10_000, interval: 50 });
    expect((await app.call('/api/snowflake-app/keep-right/check')).status).toBe(405);
    const response = await app.call('/api/snowflake-app/keep-right/check', { method: 'POST', body: '{}' });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ managed: true, running: true });
    await vi.waitFor(() => expect(app.keepRightStatements()).toContain("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'check_now')"), { timeout: 10_000, interval: 50 });
  });

  it('never keeps ZLens up: a check that is still running does not stop the idle stop', async () => {
    const app = await start('app', { holdCalls: true });
    await vi.waitFor(() => expect(app.keepRightStatements()).toContain("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'start')"), { timeout: 10_000, interval: 50 });
    expect(app.keepRight()?.running()).toBe(true);
    app.clock.now += 61 * 60_000;
    expect(app.idle()!.due()).toBe(true);
  });

  it('serves a held answer as not certified in Saved queries and its page, keeps it in the agents\' list, and releases it', async () => {
    const app = await start('app');
    await vi.waitFor(async () => {
      const library = await (await app.call('/api/blocks/library')).json() as { blocks: Array<Record<string, unknown>> };
      expect(library.blocks.find((block) => block.name === 'sales_by_year')).toMatchObject({
        status: 'pending_recertification',
        keepRightHold: { reason: 'Column AMOUNT in STORE_SALES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 1 },
        // Saved queries' list names the version the check held, and who approved it (run 25, C7).
        certification: { version: 1, approver: 'Jo Smith' },
      });
    }, { timeout: 10_000, interval: 100 });
    const opened = await (await app.call('/api/block-studio/open?path=blocks%2Fsales_by_year.dql')).json() as { metadata: Record<string, unknown> };
    expect(opened.metadata).toMatchObject({ reviewStatus: 'certified', keepRightHold: { reason: 'Column AMOUNT in STORE_SALES is now text.' } });
    expect(opened.metadata.certificationSourceChanged).toBeUndefined();
    // Still in the list the agent tools read, where find marks it held and run refuses it.
    const before = app.statements.length;
    await app.list()!.refresh();
    expect(app.statements.slice(before).some((sql) => sql.startsWith('MERGE INTO ZLENS_APP.CORE.CERTIFIED_ANSWERS') && sql.includes("'sales_by_year'"))).toBe(true);
    // Kept for the next start, so a held answer is never served as certified before ZLens reads again.
    expect(JSON.parse(readFileSync(join(app.root, '.dql', 'local', 'keep-right.json'), 'utf-8')).holds).toEqual({
      sales_by_year: { reason: 'Column AMOUNT in STORE_SALES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 1 },
    });
  });

  it('counts it held on Use in your agents, with the optional daily task of their own, and lists it in What changed', async () => {
    const app = await start('app', { advancedAnalytics: true });
    await vi.waitFor(async () => {
      const library = await (await app.call('/api/blocks/library')).json() as { blocks: Array<Record<string, unknown>> };
      expect(library.blocks.find((block) => block.name === 'sales_by_year')?.keepRightHold).toBeDefined();
    }, { timeout: 10_000, interval: 100 });
    const page = await (await app.call('/api/snowflake-app/agent-tools')).json() as { held?: { count: number; names: string[] }; snippets: { dailyCheck?: string } };
    expect(page.held).toEqual({ count: 1, names: ['sales_by_year'] });
    expect(page.snippets.dailyCheck).toContain("  CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'task');");
    expect(page.snippets.dailyCheck).toContain('  WAREHOUSE = ZLENS_APP_WH');
    const checked = await (await app.call('/api/what-changed/check', { method: 'POST', body: JSON.stringify({ reason: 'open' }) })).json() as { result: { items: Array<Record<string, unknown>>; text: { summary: string } } };
    expect(checked.result.items).toEqual([expect.objectContaining({
      kind: 'held',
      label: 'sales_by_year',
      moved: 'Held: Column AMOUNT in STORE_SALES is now text. Found 14 Dec 2026.',
      trust: 'held',
      source: { kind: 'keep_right', name: 'sales_by_year', path: 'blocks/sales_by_year.dql' },
    })]);
    expect(checked.result.text.summary).toContain('1 certified answer is held: its logic broke.');
  });

  it('serves the answer as certified when the check finds nothing broken', async () => {
    const app = await start('app', { held: false });
    await vi.waitFor(() => expect(app.keepRightStatements().some((sql) => sql.includes('FROM ZLENS_APP.CORE.KEEP_RIGHT k JOIN'))).toBe(true), { timeout: 10_000, interval: 50 });
    const library = await (await app.call('/api/blocks/library')).json() as { blocks: Array<Record<string, unknown>> };
    expect(library.blocks.find((block) => block.name === 'sales_by_year')).toMatchObject({ status: 'certified', certification: { version: 1, approver: 'Jo Smith' } });
    expect(library.blocks.find((block) => block.name === 'sales_by_year')?.keepRightHold).toBeUndefined();
  });

  for (const mode of ['laptop', 'sign-in-only'] as const) {
    it(`does not exist off the switch (${mode}): both paths answer 404 and nothing names the check`, async () => {
      const off = await start(mode);
      await new Promise((done) => setTimeout(done, 300));
      expect((await off.call('/api/snowflake-app/keep-right')).status).toBe(404);
      expect((await off.call('/api/snowflake-app/keep-right/check', { method: 'POST', body: '{}' })).status).toBe(404);
      expect(off.keepRight()).toBeUndefined();
      expect(off.keepRightStatements()).toEqual([]);
      // Saved queries list it as certified, as before.
      const library = await (await off.call('/api/blocks/library')).json() as { blocks: Array<Record<string, unknown>> };
      expect(library.blocks.find((block) => block.name === 'sales_by_year')).toMatchObject({ status: 'certified' });
      expect(library.blocks.find((block) => block.name === 'sales_by_year')?.keepRightHold).toBeUndefined();
      // The certified version and approver are the app's: the standard list is as before.
      expect(library.blocks.find((block) => block.name === 'sales_by_year')?.certification).toBeUndefined();
    });
  }
});
