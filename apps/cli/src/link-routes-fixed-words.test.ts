import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { LocalAppStorage } from '@zlens/project';
import { startLocalServer } from './local-runtime.js';
import { mintViewerToken } from './host/viewer-links.js';
import {
  ALERTS_UNREADABLE,
  APP_CONVERSATIONS_UNREADABLE,
  APP_INVESTIGATIONS_UNREADABLE,
  APP_QUESTION_UNREADABLE,
  DATASET_RUN_FAILED,
  FILTER_VALUES_UNREADABLE,
  IDENTITY_UNREADABLE,
  LINK_APP_ROUTE_FAILED,
  LINK_TILE_FAILED,
  PAGE_RUN_FAILED,
  SNAPSHOT_FAILED,
  TILE_EXPORT_FAILED,
} from './host/link-route-failures.js';

/**
 * The routes a read-only link can reach. A link names one App: it reads and runs that App's pages, and two project
 * reads (who is reading, and the values a page filter offers). On these routes the person who holds a link never gets
 * a failure's own text (a database message, a file path, a line of code): they get fixed words, and the failure's own
 * text goes only to this server's log.
 */
const SERVER_TOKEN = 'server-token-for-tests-0002';
const TEAMS = [{ team: 'Rockets', wins: 79 }, { team: 'Warriors', wins: 70 }];
const SALARIES = [{ player: 'Payroll Only Player', salary: 30_000_000 }];

/** Failures the tests switch on: each one is the text a client must never read. */
const failing = vi.hoisted(() => ({
  owner: '',
  snapshotKey: '',
  monitors: '',
  runKey: '',
  exportFile: '',
  warehouse: '',
}));

vi.mock('@zlens/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zlens/agent')>();
  return {
    ...actual,
    resolveLocalOwner: (...args: Parameters<typeof actual.resolveLocalOwner>) => {
      if (failing.owner) throw new Error(failing.owner);
      return actual.resolveLocalOwner(...args);
    },
  };
});
vi.mock('./snapshot/app-snapshot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./snapshot/app-snapshot.js')>();
  return {
    ...actual,
    loadOrCreateSnapshotKey: (...args: Parameters<typeof actual.loadOrCreateSnapshotKey>) => {
      if (failing.snapshotKey) throw new Error(failing.snapshotKey);
      return actual.loadOrCreateSnapshotKey(...args);
    },
  };
});
vi.mock('./schedule/app-monitor-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./schedule/app-monitor-store.js')>();
  return {
    ...actual,
    listPageMonitors: (...args: Parameters<typeof actual.listPageMonitors>) => {
      if (failing.monitors) throw new Error(failing.monitors);
      return actual.listPageMonitors(...args);
    },
  };
});
vi.mock('./dashboard-run-admission.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dashboard-run-admission.js')>();
  return {
    ...actual,
    dashboardRunRequestKey: (...args: Parameters<typeof actual.dashboardRunRequestKey>) => {
      if (failing.runKey) throw new Error(failing.runKey);
      return actual.dashboardRunRequestKey(...args);
    },
  };
});
vi.mock('./export/result-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./export/result-file.js')>();
  return {
    ...actual,
    exportFile: (...args: Parameters<typeof actual.exportFile>) => {
      if (failing.exportFile) throw new Error(failing.exportFile);
      return actual.exportFile(...args);
    },
  };
});

const servers: Server[] = [];
const roots: string[] = [];
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const key of Object.keys(failing) as Array<keyof typeof failing>) failing[key] = '';
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function block(name: string, outputs: string[], table: string): string {
  return `block "${name}" {
  domain = "uncategorized"
  type = "custom"
  status = "certified"
  owner = "analytics"
  outputs = [${outputs.map((output) => `"${output}"`).join(', ')}]
  query = """
SELECT ${outputs.join(', ')} FROM ${table}
  """
  visualization { chart = "table" }
}
`;
}

/** Two Apps: `claims` shows team wins; `payroll` shows salaries. A link to `claims` must not read `payroll`'s query. */
function writeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'dql-link-routes-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'nba' }));
  mkdirSync(join(root, 'blocks'), { recursive: true });
  writeFileSync(join(root, 'blocks', 'team_wins.dql'), block('team_wins', ['team', 'wins'], 'team_wins_2017'));
  writeFileSync(join(root, 'blocks', 'player_salaries.dql'), block('player_salaries', ['player', 'salary'], 'player_salaries_2017'));
  const app = (id: string, page: string, items: unknown[]) => {
    const appDir = join(root, 'apps', id);
    mkdirSync(join(appDir, 'dashboards'), { recursive: true });
    writeFileSync(join(appDir, 'dql.app.json'), JSON.stringify({
      version: 1, id, name: id, domain: 'business', visibility: 'shared', lifecycle: 'draft', owners: ['analytics'],
      homepage: { type: 'dashboard', id: page },
    }));
    writeFileSync(join(appDir, 'dashboards', `${page}.dqld`), JSON.stringify({
      version: 1, id: page, metadata: { title: page, domain: 'business' }, layout: { kind: 'grid', cols: 12, rowHeight: 80, items },
    }));
  };
  app('claims', 'overview', [
    { i: 'wins', x: 0, y: 0, w: 6, h: 4, block: { ref: 'blocks/team_wins.dql' }, viz: { type: 'bar' }, title: 'Team wins' },
  ]);
  app('payroll', 'salaries', [
    { i: 'salaries', x: 0, y: 0, w: 6, h: 4, block: { blockId: 'player_salaries' }, viz: { type: 'table' }, title: 'Salaries' },
  ]);
  return root;
}

/** Answers each saved query from its table, and its distinct values; with `failing.warehouse`, fails as a warehouse would. */
const executor = {
  executeQuery: async (sql: string) => {
    if (failing.warehouse) throw new Error(failing.warehouse);
    const source = /player_salaries_2017/.test(sql) ? SALARIES : /team_wins_2017/.test(sql) ? TEAMS : [];
    const column = /SELECT DISTINCT "?(\w+)"?/i.exec(sql)?.[1];
    const rows = column ? source.map((row) => ({ value: (row as Record<string, unknown>)[column] })) : source;
    return { columns: Object.keys(rows[0] ?? { value: null }), rows, rowCount: rows.length, sql };
  },
} as unknown as QueryExecutor;

type Caller = Record<string, string>;
async function startShared(root: string): Promise<{
  link: (appId: string) => Caller;
  owner: Caller;
  call: (caller: Caller, method: string, path: string, body?: unknown) => Promise<{ status: number; text: string; json: Record<string, unknown> }>;
}> {
  const port = await startLocalServer({
    rootDir: root,
    projectRoot: root,
    executor,
    connection: { driver: 'file' },
    preferredPort: 0,
    // A server shared on the network: the only place read-only links exist.
    host: '0.0.0.0',
    authToken: SERVER_TOKEN,
    allowedOrigins: ['http://dql.lan:3474'],
    captureServer: (created) => { servers.push(created); },
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    link: (appId) => ({ Authorization: `Bearer ${mintViewerToken(SERVER_TOKEN, appId).token}` }),
    owner: { Authorization: `Bearer ${SERVER_TOKEN}` },
    call: async (caller, method, path, body) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...caller, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
      const text = await response.text();
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
      return { status: response.status, text, json };
    },
  };
}

/** The line this server logged for `what`, and the failure's own text in it. */
function logged(what: string): string {
  const prefix = `[zlens] ${what}: `;
  const line = warn.mock.calls.map((args) => args.map(String).join(' ')).find((entry) => entry.startsWith(prefix));
  expect(line, `no "${prefix}" line in the server log`).toBeDefined();
  return line!.slice(prefix.length);
}

/** The client reads none of the failure's own text, and no code. */
function expectNoFailureText(text: string, failure: string): void {
  expect(text).not.toContain(failure);
  expect(text).not.toMatch(/\/srv\/|SQLITE_|Catalog Error|EACCES|TypeError|Cannot read|\bat [\w.<>]+ \(/);
}

describe('filter values for a read-only link', () => {
  it('answers only for saved queries on the link\'s own App', async () => {
    const { link, owner, call } = await startShared(writeProject());
    const values = (caller: Caller, query: string) => call(caller, 'GET', `/api/dashboard/filter-options?${query}`);

    // Another App's saved query, by name and by path: refused, and none of its values are sent.
    for (const query of ['block=player_salaries&column=player', 'path=blocks/player_salaries.dql&column=player']) {
      const refused = await values(link('claims'), query);
      expect(refused.status, `${query}: ${refused.text}`).toBe(403);
      expect(refused.json).toEqual({ error: 'This link opens one App to read. Ask its owner for access to anything else.', code: 'PERMISSION_DENIED' });
      expect(refused.text).not.toContain('Payroll Only Player');
    }

    // The link's own App's saved query, by name and by path: its filter values, as before.
    for (const query of ['block=team_wins&column=team', 'path=blocks/team_wins.dql&column=team']) {
      const own = await values(link('claims'), query);
      expect(own.status, `${query}: ${own.text}`).toBe(200);
      expect(own.json).toMatchObject({ column: 'team', options: ['Rockets', 'Warriors'], truncated: false });
    }

    // A link to the other App reads that App's query; the server's own token reads any, as before.
    expect((await values(link('payroll'), 'block=player_salaries&column=player')).json).toMatchObject({ options: ['Payroll Only Player'] });
    expect((await values(owner, 'block=player_salaries&column=player')).json).toMatchObject({ options: ['Payroll Only Player'] });
  });

  it('answers a failed read with fixed words; the database\'s message goes only to the server log', async () => {
    const { link, call } = await startShared(writeProject());
    failing.warehouse = 'Catalog Error: Table with name team_wins_2017 does not exist! Did you mean "/srv/warehouse/main.team_wins"?';
    const failed = await call(link('claims'), 'GET', '/api/dashboard/filter-options?block=team_wins&column=team');
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ error: FILTER_VALUES_UNREADABLE });
    expect(logged('Reading filter values failed')).toBe(failing.warehouse);
    expectNoFailureText(failed.text, failing.warehouse);
  });
});

describe('who is asking (/api/identity)', () => {
  it('answers a failed read with fixed words; the failure\'s own text goes only to the server log', async () => {
    const { link, owner, call } = await startShared(writeProject());
    // A link's answer is built from the link alone, so it has no way to fail; it is unchanged.
    expect((await call(link('claims'), 'GET', '/api/identity')).json).toMatchObject({ owner: 'Viewer', viewer: { appId: 'claims' } });

    failing.owner = 'EACCES: permission denied, open \'/srv/zlens/project/.dql/local/owner\'';
    const failed = await call(owner, 'GET', '/api/identity');
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ error: IDENTITY_UNREADABLE });
    expect(logged('Reading who is asking failed')).toBe(failing.owner);
    expectNoFailureText(failed.text, failing.owner);
  });
});

describe('a page run and its export, for a read-only link', () => {
  it('answers a failed run with fixed words, and keeps the sentences written for the person', async () => {
    const { link, call } = await startShared(writeProject());
    const run = (body: unknown) => call(link('claims'), 'POST', '/api/apps/claims/dashboards/overview/run', body);

    // A request ZLens refuses in words written for the person keeps them.
    const refused = await run({ variables: {}, driverProbe: 'wins' });
    expect(refused.status, refused.text).toBe(400);
    expect(refused.json).toEqual({ error: 'driverProbe must name a tile and a driver definition.' });

    // A failure ZLens did not expect: fixed words.
    failing.runKey = 'SQLITE_IOERR: disk I/O error reading /srv/zlens/project/.dql/runs.db';
    const failed = await run({ variables: {}, runScope: 'viewer-1' });
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ error: PAGE_RUN_FAILED });
    expect(logged('A page run failed')).toBe(failing.runKey);
    expectNoFailureText(failed.text, failing.runKey);
  });

  it('answers a failed tile export with fixed words', async () => {
    const { link, call } = await startShared(writeProject());
    const exportTile = (body: unknown) => call(link('claims'), 'POST', '/api/apps/claims/dashboards/overview/export', body);
    expect((await exportTile({ format: 'pdf', tileId: 'wins' })).json).toEqual({ error: 'Choose a file format: csv, json or xlsx.' });

    failing.exportFile = 'TypeError: Cannot read properties of undefined (reading \'rows\') at toCsv (/srv/zlens/dist/export.js:12:4)';
    const failed = await exportTile({ format: 'csv', tileId: 'wins' });
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ error: TILE_EXPORT_FAILED });
    expect(logged('A tile export failed')).toBe(failing.exportFile);
    expectNoFailureText(failed.text, failing.exportFile);
  });

  it('answers a Dataset run it cannot read with fixed words', async () => {
    const { link, call } = await startShared(writeProject());
    const failed = await call(link('claims'), 'POST', '/api/app-datasets/field-values', '{"sourceId": "orders", "field": ');
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ error: DATASET_RUN_FAILED });
    const parseError = logged('A Dataset run failed');
    expect(parseError).toMatch(/JSON/);
    expectNoFailureText(failed.text, parseError);
    expect(failed.text).not.toMatch(/JSON|position|token/i);
  });

  it('shows a link a failed tile in fixed words, and the person at the server the database\'s message', async () => {
    const { link, owner, call } = await startShared(writeProject());
    failing.warehouse = 'Catalog Error: Table with name team_wins_2017 does not exist! Did you mean "/srv/warehouse/main.team_wins"?';
    const run = (caller: Caller) => call(caller, 'POST', '/api/apps/claims/dashboards/overview/run', { variables: {}, refresh: true });

    const shared = await run(link('claims'));
    expect(shared.status, shared.text).toBe(200);
    const sharedTile = (shared.json.tiles as Array<Record<string, unknown>>).find((tile) => tile.tileId === 'wins')!;
    expect(sharedTile.status).not.toBe('ok');
    expect(sharedTile.error).toBe(LINK_TILE_FAILED);
    expectNoFailureText(shared.text, failing.warehouse);
    expect(shared.text).not.toContain('team_wins_2017 does not exist');
    expect(logged('A tile failed in a page run for a read-only link (wins)')).toContain('team_wins_2017 does not exist');

    // The person who may edit the App reads the database's message, as before, to fix the tile.
    const own = await run(owner);
    const ownTile = (own.json.tiles as Array<Record<string, unknown>>).find((tile) => tile.tileId === 'wins')!;
    expect(String(ownTile.error)).toContain('team_wins_2017 does not exist');
  });
});

describe('the signed export, for a read-only link', () => {
  it('answers a failed export with fixed words', async () => {
    const { link, call } = await startShared(writeProject());
    const ran = await call(link('claims'), 'POST', '/api/apps/claims/dashboards/overview/run', { variables: {} });
    expect(ran.status, ran.text).toBe(200);
    const snapshot = (body: unknown) => call(link('claims'), 'POST', '/api/apps/claims/dashboards/overview/snapshot', body);

    // Words written for the person are kept.
    expect((await snapshot({ runId: 'not-a-run', body: '<main>Overview</main>' })).json).toEqual({ ok: false, error: 'This run is no longer current. Refresh the page, then export again.' });

    failing.snapshotKey = 'EACCES: permission denied, open \'/srv/zlens/project/.dql/keys/snapshot-signing.pem\'';
    const failed = await snapshot({ runId: ran.json.runId, body: '<main><h1>Overview</h1></main>', tileIds: ['wins'] });
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ ok: false, error: SNAPSHOT_FAILED });
    expect(logged('A signed export failed')).toBe(failing.snapshotKey);
    expectNoFailureText(failed.text, failing.snapshotKey);
  });
});

describe('the alerts list, for a read-only link', () => {
  it('answers a failed read with fixed words, and keeps the alert store\'s own words', async () => {
    const { link, owner, call } = await startShared(writeProject());
    expect((await call(link('claims'), 'GET', '/api/apps/claims/dashboards/overview/monitors')).json).toEqual({ ok: true, schedules: [] });
    // The alert store's own refusal is written for the person.
    const missing = await call(owner, 'GET', '/api/apps/nowhere/dashboards/overview/monitors');
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ ok: false, error: 'App "nowhere" not found.' });

    failing.monitors = 'EISDIR: illegal operation on a directory, read /srv/zlens/project/apps/claims/dql.app.json';
    const failed = await call(link('claims'), 'GET', '/api/apps/claims/dashboards/overview/monitors');
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ ok: false, error: ALERTS_UNREADABLE });
    expect(logged('Reading the alerts of a page failed')).toBe(failing.monitors);
    expectNoFailureText(failed.text, failing.monitors);
  });
});

describe('App routes, for a read-only link', () => {
  const storageFailure = 'SQLITE_CORRUPT: database disk image is malformed (/srv/zlens/project/.dql/local/apps.db)';

  it('answers the App\'s investigations and conversations with fixed words when they cannot be read', async () => {
    const { link, call } = await startShared(writeProject());
    vi.spyOn(LocalAppStorage.prototype, 'listAppInvestigations').mockImplementation(() => { throw new Error(storageFailure); });
    vi.spyOn(LocalAppStorage.prototype, 'listAppConversations').mockImplementation(() => { throw new Error(storageFailure); });

    const investigations = await call(link('claims'), 'GET', '/api/apps/claims/investigations');
    expect(investigations.status, investigations.text).toBe(500);
    expect(investigations.json).toEqual({ error: APP_INVESTIGATIONS_UNREADABLE });
    expect(logged('Reading the investigations of an App failed')).toBe(storageFailure);
    expectNoFailureText(investigations.text, storageFailure);

    const conversations = await call(link('claims'), 'GET', '/api/apps/claims/conversations');
    expect(conversations.status, conversations.text).toBe(500);
    expect(conversations.json).toEqual({ error: APP_CONVERSATIONS_UNREADABLE });
    expect(logged('Reading the conversations of an App failed')).toBe(storageFailure);
    expectNoFailureText(conversations.text, storageFailure);
  });

  it('answers a tile question it cannot read with fixed words', async () => {
    const { link, call } = await startShared(writeProject());
    const failed = await call(link('claims'), 'POST', '/api/apps/claims/tile-question-kind', '{"question": ');
    expect(failed.status, failed.text).toBe(400);
    expect(failed.json).toEqual({ error: APP_QUESTION_UNREADABLE });
    expect(logged('Reading a tile question failed')).toMatch(/JSON/);
    expect(failed.text).not.toMatch(/JSON|position|token/i);
  });

  it('answers an App route that failed without an answer of its own with fixed words for a link only', async () => {
    const { link, owner, call } = await startShared(writeProject());
    vi.spyOn(LocalAppStorage.prototype, 'listAiPins').mockImplementation(() => { throw new Error(storageFailure); });

    const failed = await call(link('claims'), 'GET', '/api/apps/claims/ai-pins');
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toEqual({ error: LINK_APP_ROUTE_FAILED });
    expect(logged('An App route failed for a read-only link')).toBe(storageFailure);
    expectNoFailureText(failed.text, storageFailure);

    // The person at the server reads the failure as before (an App route's other failures are for a later change).
    expect((await call(owner, 'GET', '/api/apps/claims/ai-pins')).json).toEqual({ error: storageFailure });
  });
});
