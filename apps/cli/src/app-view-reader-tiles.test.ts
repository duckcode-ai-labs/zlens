import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentProvider } from '@zlens/agent';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';
import type { DqlHostHooks, DqlPrincipal } from './host/request-context.js';

/**
 * Fix 3, part A2 (owner's "Yes fix all", 4 Dec 2026): a question about the whole App page reads only the tiles the
 * reader sees. The reader view folds a tile that repeats another and hides an AI pin nobody certified yet; the page
 * run still runs both, so the page answer read them, and an answer read from a hidden pin was labelled for review on
 * a page whose tiles all read Certified.
 */
const TEAMS = [{ team: 'Rockets', wins: 79 }, { team: 'Warriors', wins: 70 }];
const PIN_ROWS = [{ team: 'Rockets', wins_per_game: 0.96 }, { team: 'Warriors', wins_per_game: 0.85 }];
const APP = 'reader-view';

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'dql-app-view-reader-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'nba' }));
  mkdirSync(join(root, 'blocks'), { recursive: true });
  writeFileSync(join(root, 'blocks', 'team_wins.dql'), `block "team_wins" {
  domain = "uncategorized"
  type = "custom"
  status = "certified"
  owner = "analytics"
  description = "Team wins in the 2017 season."
  query = """
SELECT team, wins FROM team_wins_2017 ORDER BY wins DESC
  """
  visualization { chart = "table" }
}
`);
  const appDir = join(root, 'apps', APP);
  mkdirSync(join(appDir, 'dashboards'), { recursive: true });
  writeFileSync(join(appDir, 'dql.app.json'), JSON.stringify({
    version: 1, id: APP, name: 'Reader View', domain: 'business', visibility: 'shared',
    audience: 'stakeholders', lifecycle: 'draft', owners: ['analytics'], homepage: { type: 'dashboard', id: 'repeat' },
  }));
  const page = (id: string, title: string, items: unknown[]) => writeFileSync(join(appDir, 'dashboards', `${id}.dqld`), JSON.stringify({
    version: 1, id, metadata: { title, domain: 'business' }, layout: { kind: 'grid', cols: 12, rowHeight: 80, items },
  }));
  // The same certified numbers twice: the reader sees the first chart once and the line chart is folded into it.
  page('repeat', 'Wins twice', [
    { i: 'wins-bar', x: 0, y: 0, w: 6, h: 4, block: { ref: 'blocks/team_wins.dql' }, viz: { type: 'bar' }, title: 'Team wins' },
    { i: 'wins-line', x: 6, y: 0, w: 6, h: 4, block: { ref: 'blocks/team_wins.dql' }, viz: { type: 'line' }, title: 'Team wins, as a line' },
  ]);
  // A certified tile, and an AI pin nobody certified yet, which the reader view hides (it is added by the test).
  page('pinned', 'Wins and a pin', [
    { i: 'wins-bar', x: 0, y: 0, w: 6, h: 4, block: { ref: 'blocks/team_wins.dql' }, viz: { type: 'bar' }, title: 'Team wins' },
  ]);
  return root;
}

const executor = {
  executeQuery: async (sql: string) => {
    const rows = /team_wins_2017/.test(sql) ? TEAMS : [{ value: 1 }];
    return { columns: Object.keys(rows[0]!), rows, rowCount: rows.length, sql };
  },
} as unknown as QueryExecutor;

type Seen = { contexts: Array<{ tiles: Array<{ tileId: string }> }> };

/** A deterministic model: it answers a page question from every tile in APP_VIEW_CONTEXT and declines anything else. */
function pageModel(seen: Seen): AgentProvider {
  return {
    name: 'openai',
    available: async () => true,
    generate: async (messages) => {
      const text = messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n');
      const marker = text.indexOf('APP_VIEW_CONTEXT:\n');
      if (marker < 0) return '{"declined": true}';
      const context = JSON.parse(text.slice(marker + 'APP_VIEW_CONTEXT:\n'.length)) as Seen['contexts'][number];
      seen.contexts.push(context);
      return `\`\`\`json\n${JSON.stringify({ answerable: true, answer: 'This page shows team wins.', tileIds: context.tiles.map((tile) => tile.tileId) })}\n\`\`\``;
    },
  };
}

async function start(options: { hostHooks?: DqlHostHooks } = {}) {
  const root = writeProject();
  const seen: Seen = { contexts: [] };
  const port = await startLocalServer({
    rootDir: root,
    projectRoot: root,
    executor,
    connection: { driver: 'file' },
    preferredPort: 0,
    askAnalyticalPlannerProviderFactory: () => pageModel(seen),
    ...(options.hostHooks ? { hostHooks: options.hostHooks } : {}),
    captureServer: (created) => { servers.push(created); },
  });
  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : undefined };
  };
  return { post, seen };
}

type Post = Awaited<ReturnType<typeof start>>['post'];

async function pinUncertifiedAnswer(post: Post): Promise<void> {
  const pinned = await post(`/api/apps/${APP}/ai-pins`, {
    dashboardId: 'pinned',
    tileId: 'wins-per-game-pin',
    title: 'Wins per game (AI)',
    question: 'What were wins per game?',
    answer: 'Rockets won 0.96 of their games.',
    certification: 'ai_generated',
    chartConfig: { chart: 'table' },
    result: { columns: ['team', 'wins_per_game'], rows: PIN_ROWS, rowCount: PIN_ROWS.length },
  });
  expect(pinned.status, pinned.text.slice(0, 400)).toBeLessThan(300);
}

async function runPage(post: Post, dashboardId: string): Promise<string> {
  const page = await post(`/api/apps/${APP}/dashboards/${dashboardId}/run`, { variables: {} });
  expect(page.status, page.text.slice(0, 400)).toBe(200);
  expect(page.body.partial ?? false).toBe(false);
  return page.body.runId as string;
}

/** What the App's "Ask AI" panel sends for a question about the whole page. */
function pageQuestion(dashboardId: string, dashboardRunId: string, appView?: 'reader' | 'editing') {
  return {
    question: 'What does this page show?',
    requestedMode: 'ask',
    audience: 'stakeholder',
    selectedObject: { kind: 'dashboard', id: dashboardId, title: dashboardId },
    workspaceContext: {
      surface: 'apps', appId: APP, appName: 'Reader View', dashboardId, dashboardTitle: dashboardId, dashboardFilters: {}, dashboardRunId,
      ...(appView ? { appView } : {}),
    },
  };
}

function answerTiles(run: { artifacts?: Array<{ kind: string; payload?: { appView?: { tiles?: Array<{ tileId: string }> } } }> }): string[] {
  const answer = (run.artifacts ?? []).find((artifact) => artifact.kind === 'answer');
  return (answer?.payload?.appView?.tiles ?? []).map((tile) => tile.tileId);
}

describe('a page question reads only the tiles the reader sees (A2)', () => {
  it('leaves out a tile the reader view folds into the one it repeats', async () => {
    const { post, seen } = await start();
    const runId = await runPage(post, 'repeat');
    const asked = await post('/api/agent-runs', pageQuestion('repeat', runId, 'reader'));
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(seen.contexts.at(-1)?.tiles.map((tile) => tile.tileId)).toEqual(['wins-bar']);
    expect(answerTiles(asked.body.run)).toEqual(['wins-bar']);
  });

  it('leaves out an AI pin nobody certified yet, so the answer is labelled by the certified tile the reader sees', async () => {
    const { post, seen } = await start();
    await pinUncertifiedAnswer(post);
    const runId = await runPage(post, 'pinned');
    const asked = await post('/api/agent-runs', pageQuestion('pinned', runId, 'reader'));
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(seen.contexts.at(-1)?.tiles.map((tile) => tile.tileId)).toEqual(['wins-bar']);
    expect(asked.body.run.answer).not.toContain('Wins per game');
    expect(asked.body.run.trustState).toBe('certified');
  });

  it('reads the tiles the reader sees when the page sends no view (an older page)', async () => {
    const { post, seen } = await start();
    await pinUncertifiedAnswer(post);
    const runId = await runPage(post, 'pinned');
    const asked = await post('/api/agent-runs', pageQuestion('pinned', runId));
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(seen.contexts.at(-1)?.tiles.map((tile) => tile.tileId)).toEqual(['wins-bar']);
  });

  it('reads every tile while editing, as before, for someone who may edit the App', async () => {
    const { post, seen } = await start();
    await pinUncertifiedAnswer(post);
    const repeatRun = await runPage(post, 'repeat');
    const repeat = await post('/api/agent-runs', pageQuestion('repeat', repeatRun, 'editing'));
    expect(repeat.status, repeat.text.slice(0, 600)).toBe(201);
    expect(seen.contexts.at(-1)?.tiles.map((tile) => tile.tileId)).toEqual(['wins-bar', 'wins-line']);
    const pinnedRun = await runPage(post, 'pinned');
    const pinned = await post('/api/agent-runs', pageQuestion('pinned', pinnedRun, 'editing'));
    expect(pinned.status, pinned.text.slice(0, 600)).toBe(201);
    expect(seen.contexts.at(-1)?.tiles.map((tile) => tile.tileId)).toEqual(['wins-bar', 'wins-per-game-pin']);
    expect(pinned.body.run.trustState).toBe('review_required');
  });

  it('answers a person who may not edit the App for the reader view, whatever view the page says', async () => {
    const reader: DqlPrincipal = { id: 'u-reader', kind: 'person', source: 'host' };
    const { post } = await start({ hostHooks: { resolvePrincipal: () => reader, authorize: (_person, action) => ({ allow: action !== 'app.author' }) } });
    const runId = await runPage(post, 'repeat');
    const asked = await post('/api/agent-runs', pageQuestion('repeat', runId, 'editing'));
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(answerTiles(asked.body.run)).toEqual(['wins-bar']);
    expect(asked.body.run.answer).not.toContain('as a line');
  });

  it('reads every tile for a person the host lets edit the App, asking from Build', async () => {
    const author: DqlPrincipal = { id: 'u-author', kind: 'person', source: 'host' };
    const { post } = await start({ hostHooks: { resolvePrincipal: () => author, authorize: () => ({ allow: true }) } });
    const runId = await runPage(post, 'repeat');
    const asked = await post('/api/agent-runs', pageQuestion('repeat', runId, 'editing'));
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(answerTiles(asked.body.run)).toEqual(['wins-bar', 'wins-line']);
    const asReader = await post('/api/agent-runs', pageQuestion('repeat', runId, 'reader'));
    expect(answerTiles(asReader.body.run)).toEqual(['wins-bar']);
  });

  it('reads without a model only the tiles the reader sees, and labels the answer by them', async () => {
    const reader: DqlPrincipal = { id: 'u-reader', kind: 'person', source: 'host' };
    // The host lets this person pin (to set up the page) but the model is outside its privacy boundary.
    const { post, seen } = await start({ hostHooks: { resolvePrincipal: () => reader, answerFigures: () => 'show' } });
    await pinUncertifiedAnswer(post);
    const runId = await runPage(post, 'pinned');
    const asked = await post('/api/agent-runs', pageQuestion('pinned', runId, 'reader'));
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(seen.contexts).toEqual([]);
    expect(asked.body.run.answer).toMatch(/no model wrote this/);
    expect(asked.body.run.answer).toContain('Team wins');
    expect(asked.body.run.answer).not.toContain('Wins per game');
    expect(asked.body.run.answer).not.toMatch(/needs review/i);
    expect(asked.body.run.trustState).toBe('certified');
  });

  it('leaves a question about one tile as it was: a folded tile in focus is still read', async () => {
    const { post, seen } = await start();
    const runId = await runPage(post, 'repeat');
    const question = pageQuestion('repeat', runId, 'reader');
    const asked = await post('/api/agent-runs', { ...question, question: 'What does this tile show?', workspaceContext: { ...question.workspaceContext, tileId: 'wins-line' } });
    expect(asked.status, asked.text.slice(0, 600)).toBe(201);
    expect(seen.contexts.at(-1)?.tiles.map((tile) => tile.tileId)).toEqual(['wins-line']);
  });
});
