import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';
import { mintViewerToken } from './host/viewer-links.js';

/**
 * The routes a read-only link can reach. A link names one App: it reads and runs that App's pages, and two project
 * reads (who is reading, and the values a page filter offers). On these routes the person who holds a link never gets
 * a failure's own text (a database message, a file path, a line of code): they get fixed words, and the failure's own
 * text goes only to this server's log.
 */
const SERVER_TOKEN = 'server-token-for-tests-0002';
const TEAMS = [{ team: 'Rockets', wins: 79 }, { team: 'Warriors', wins: 70 }];
const SALARIES = [{ player: 'Payroll Only Player', salary: 30_000_000 }];

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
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

/** Answers the distinct-values query of each saved query, from its table. */
const executor = {
  executeQuery: async (sql: string) => {
    const source = /player_salaries_2017/.test(sql) ? SALARIES : /team_wins_2017/.test(sql) ? TEAMS : [];
    const column = /SELECT DISTINCT "?(\w+)"?/i.exec(sql)?.[1];
    const rows = column ? source.map((row) => ({ value: (row as Record<string, unknown>)[column] })) : source;
    return { columns: Object.keys(rows[0] ?? { value: null }), rows, rowCount: rows.length, sql };
  },
} as unknown as QueryExecutor;

async function startShared(root: string): Promise<{ base: string; link: (appId: string) => Record<string, string>; owner: Record<string, string> }> {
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
  return {
    base: `http://127.0.0.1:${port}`,
    link: (appId) => ({ Authorization: `Bearer ${mintViewerToken(SERVER_TOKEN, appId).token}` }),
    owner: { Authorization: `Bearer ${SERVER_TOKEN}` },
  };
}

describe('filter values for a read-only link', () => {
  it('answers only for saved queries on the link\'s own App', async () => {
    const { base, link, owner } = await startShared(writeProject());
    const values = async (headers: Record<string, string>, query: string) => {
      const response = await fetch(`${base}/api/dashboard/filter-options?${query}`, { headers });
      return { status: response.status, text: await response.text() };
    };

    // Another App's saved query, by name and by path: refused, and none of its values are sent.
    for (const query of ['block=player_salaries&column=player', 'path=blocks/player_salaries.dql&column=player']) {
      const refused = await values(link('claims'), query);
      expect(refused.status, `${query}: ${refused.text}`).toBe(403);
      expect(JSON.parse(refused.text)).toEqual({ error: 'This link opens one App to read. Ask its owner for access to anything else.', code: 'PERMISSION_DENIED' });
      expect(refused.text).not.toContain('Payroll Only Player');
    }

    // The link's own App's saved query, by name and by path: its filter values, as before.
    for (const query of ['block=team_wins&column=team', 'path=blocks/team_wins.dql&column=team']) {
      const own = await values(link('claims'), query);
      expect(own.status, `${query}: ${own.text}`).toBe(200);
      expect(JSON.parse(own.text)).toMatchObject({ column: 'team', options: ['Rockets', 'Warriors'], truncated: false });
    }

    // A link to the other App reads that App's query; the server's own token reads any, as before.
    expect(JSON.parse((await values(link('payroll'), 'block=player_salaries&column=player')).text)).toMatchObject({ options: ['Payroll Only Player'] });
    expect(JSON.parse((await values(owner, 'block=player_salaries&column=player')).text)).toMatchObject({ options: ['Payroll Only Player'] });
  });
});
