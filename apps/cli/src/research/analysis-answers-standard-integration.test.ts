import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADVANCED_ANALYTICS_TEST_ENV } from '../advanced-analytics.js';
import { FORECAST_LEDGER_PATH } from '../forecast-ledger-store.js';
import { startLocalServer } from '../local-runtime.js';
import { ANALYSIS_CELL_RUN_PATH } from '../notebook-analysis-cells.js';
import { createSeededSqliteExecutor, type GoldenSeed } from '../testkit/seeded-sqlite-executor.js';

/**
 * THE NEW ANSWERS IN THE STANDARD VERSION (contract section 5, wave 4, layer D; owner, 4 Dec 2026: "Yes, Ask and
 * Research"). A laptop server with no Snowflake app settings and NO override, as a person runs `zlens notebook`: Ask
 * answers "why did it change", forecast, "is this unusual" and pattern questions with their programs, offers the three
 * follow-ups, answers a cause question Not in this data, and keeps the forecast ledger. What stays in the app for
 * Snowflake only (the home page list, notebook analysis cells) is still not there.
 *
 * The jaffle-golden fixture on the seeded engine with three years of orders, the fixture's recorded readings replayed
 * (no live model, no AI call), as in forecast-in-ask-integration.test.ts.
 */
const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = resolve(here, '../../test/fixtures/jaffle-golden');
const golden = JSON.parse(readFileSync(join(fixtureDir, 'seeds', 'seed.json'), 'utf8')) as GoldenSeed;

const shiftYears = (stamp: unknown, years: number) => (typeof stamp === 'string' ? `${Number(stamp.slice(0, 4)) - years}${stamp.slice(4)}` : stamp);

function threeYears(seed: GoldenSeed): GoldenSeed {
  const tables = { ...seed.tables };
  const orders = seed.tables['dev.orders']!;
  const back = (years: number, every: number) => orders.rows
    .filter((_row, index) => index % every !== 0)
    .map((row) => ({ ...row, order_id: `${String(row.order_id)}-y${years}`, ordered_at: shiftYears(row.ordered_at, years) }));
  tables['dev.orders'] = { ...orders, rows: [...back(2, 5), ...back(1, 9), ...orders.rows] };
  const spine = seed.tables['dev.metricflow_time_spine']!;
  tables['dev.metricflow_time_spine'] = { ...spine, rows: [...spine.rows.map((row) => ({ date_day: shiftYears(row.date_day, 2) })), ...spine.rows.map((row) => ({ date_day: shiftYears(row.date_day, 1) })), ...spine.rows] };
  return { tables };
}

const servers: Server[] = [];
let root = '';
let base = '';
let previous: { dir?: string; mode?: string; override?: string } = {};

beforeAll(async () => {
  previous = { dir: process.env.ZLENS_EVAL_CASSETTE_DIR, mode: process.env.ZLENS_EVAL_CASSETTE_MODE, override: process.env[ADVANCED_ANALYTICS_TEST_ENV] };
  process.env.ZLENS_EVAL_CASSETTE_DIR = join(fixtureDir, 'test-cassettes', 'golden');
  process.env.ZLENS_EVAL_CASSETTE_MODE = 'replay';
  // The standard version as a person runs it: no test override anywhere.
  delete process.env[ADVANCED_ANALYTICS_TEST_ENV];
  root = mkdtempSync(join(tmpdir(), 'dql-analysis-answers-standard-'));
  cpSync(fixtureDir, root, { recursive: true });
  rmSync(join(root, '.dql'), { recursive: true, force: true });
  rmSync(join(root, 'test-cassettes'), { recursive: true, force: true });
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: createSeededSqliteExecutor(threeYears(golden)), connection: { driver: 'sqlite', filepath: ':memory:' }, preferredPort: 0,
    captureServer: (created) => { servers.push(created); },
  });
  base = `http://127.0.0.1:${port}`;
}, 60_000);

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  if (root) rmSync(root, { recursive: true, force: true });
  const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  restore('ZLENS_EVAL_CASSETTE_DIR', previous.dir);
  restore('ZLENS_EVAL_CASSETTE_MODE', previous.mode);
  restore(ADVANCED_ANALYTICS_TEST_ENV, previous.override);
});

async function run(body: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${base}/api/agent-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return ((await response.json()) as { run: unknown }).run;
}
async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const ask = (question: string) => run({ question, requestedMode: 'ask', audience: 'stakeholder' });
const ids = (answer: any) => (answer.nextActions ?? []).map((action: any) => action.id);
const payloadOf = (answer: any, kind: string) => answer.artifacts.find((artifact: any) => artifact.payload?.kind === kind)?.payload;

describe('the new answers in the standard version, with no override (layer D)', () => {
  it('the launch check tells the page the new answers are on, and the Snowflake-only switch is not', async () => {
    const launch = await (await fetch(`${base}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).toMatchObject({ analysisAnswers: true });
    expect(launch).not.toHaveProperty('advancedAnalytics');
  });

  it('an answered number offers "Why did it change?", "Is this unusual?" and "What\'s next?"', async () => {
    const asked = await ask('revenue by month');
    expect(asked.status).toBe('completed');
    expect(ids(asked).slice(0, 3)).toEqual(['why-did-it-change', 'is-this-unusual', 'whats-next']);
  }, 120_000);

  it('typed "why", forecast and pattern questions run as their programs; a cause or a "what if" is Not in this data', async () => {
    for (const question of ['Why did drink orders fall in August 2025?', 'What will revenue be next month?', 'Which orders are drink orders more often?']) {
      expect((await ask(question)).requestedMode, question).toBe('research');
    }
    const cause = await ask('Did the price increase cause drink orders to fall?');
    expect(cause).toMatchObject({ status: 'blocked', trustState: 'blocked' });
    expect(cause.answer).toMatch(/controlled test/);
    const whatIf = await ask('What happens to orders if we raise prices 10%?');
    expect(whatIf.status).toBe('blocked');
    expect(whatIf.answer).toMatch(/price test/);
  }, 120_000);

  it('"What\'s next?" forecasts with both label lines, never Certified, and keeps the forecast in the project\'s local ledger', async () => {
    const asked = await ask('revenue by month');
    const next = await run({ question: "What's next?", requestedMode: 'research', audience: 'stakeholder', workspaceContext: { researchSource: { runId: asked.id } } });
    const { analysis } = payloadOf(next, 'series_analysis');
    expect(analysis).toMatchObject({ version: 1, program: 'forecast', grain: 'month' });
    expect(['forecast_backtested', 'baseline_forecast']).toContain(analysis.line.id);
    expect(next.trustState).not.toBe('certified');
    expect(next.answer).toMatch(/an 80% range\)/);
    expect(existsSync(join(root, FORECAST_LEDGER_PATH))).toBe(true);
    // Approving its recipe is open here too; the person is the laptop's own.
    const approved = await post('/api/analysis/forecast-recipes/approve', { runId: next.id });
    expect(approved.status).toBe(200);
    expect(approved.body.recipe).toMatchObject({ state: 'approved' });
  }, 120_000);

  it('after a reload the stored forecast still shows its approved recipe (test 1, B3)', async () => {
    const asked = await ask('revenue by month');
    const next = await run({ question: "What's next?", requestedMode: 'research', audience: 'stakeholder', workspaceContext: { researchSource: { runId: asked.id } } });
    const approved = await post('/api/analysis/forecast-recipes/approve', { runId: next.id });
    expect(approved.status).toBe(200);
    const stored = ((await (await fetch(`${base}/api/agent-runs/${encodeURIComponent(next.id)}`)).json()) as { run: any }).run;
    expect(payloadOf(stored, 'series_analysis').analysis.recipe).toEqual(approved.body.recipe);
    expect(stored.answer).toBe(next.answer);
  }, 120_000);

  it('what stays in the app for Snowflake only is still not there: notebook analysis cells and the home page list', async () => {
    const unknown = await post('/api/analysis/no-such-path', {});
    expect((await post(ANALYSIS_CELL_RUN_PATH, {})).status).toBe(unknown.status);
    const whatChanged = await fetch(`${base}/api/what-changed`);
    const unknownGet = await fetch(`${base}/api/what-changed-no-such-path`);
    expect(whatChanged.status).toBe(unknownGet.status);
  }, 60_000);
});
