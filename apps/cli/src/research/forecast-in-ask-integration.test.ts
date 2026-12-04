import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startLocalServer } from '../local-runtime.js';
import { FORECAST_LEDGER_PATH } from '../forecast-ledger-store.js';
import { createSeededSqliteExecutor, type GoldenSeed } from '../testkit/seeded-sqlite-executor.js';

/**
 * FORECAST, "IS THIS UNUSUAL" AND THE LEDGER INSIDE ASK, over real data
 * (advanced analytics Phase 2). The jaffle-golden fixture on the seeded engine,
 * its orders copied back one and two years (a few dropped, so the years
 * differ) to give three years of months, with the fixture's recorded readings
 * replayed (no live model, no AI call). Served with the `advancedAnalytics`
 * switch off (every laptop) and on (the app for Snowflake).
 */
const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = resolve(here, '../../test/fixtures/jaffle-golden');
const golden = JSON.parse(readFileSync(join(fixtureDir, 'seeds', 'seed.json'), 'utf8')) as GoldenSeed;

const shiftYears = (stamp: unknown, years: number) => (typeof stamp === 'string' ? `${Number(stamp.slice(0, 4)) - years}${stamp.slice(4)}` : stamp);

/** Three years of orders: the fixture's year, and copies one and two years back with every 9th and every 5th order left out. */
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
const seed = threeYears(golden);

const servers: Server[] = [];
const roots = { on: '', off: '' };
const base = { on: '', off: '' };
let previous: { dir?: string; mode?: string } = {};

async function serve(which: 'on' | 'off'): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `dql-forecast-in-ask-${which}-`));
  cpSync(fixtureDir, root, { recursive: true });
  rmSync(join(root, '.dql'), { recursive: true, force: true });
  rmSync(join(root, 'test-cassettes'), { recursive: true, force: true });
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: createSeededSqliteExecutor(seed), connection: { driver: 'sqlite', filepath: ':memory:' }, preferredPort: 0,
    advancedAnalytics: which === 'on',
    captureServer: (created) => { servers.push(created); },
  });
  roots[which] = root;
  base[which] = `http://127.0.0.1:${port}`;
}

beforeAll(async () => {
  previous = { dir: process.env.ZLENS_EVAL_CASSETTE_DIR, mode: process.env.ZLENS_EVAL_CASSETTE_MODE };
  process.env.ZLENS_EVAL_CASSETTE_DIR = join(fixtureDir, 'test-cassettes', 'golden');
  process.env.ZLENS_EVAL_CASSETTE_MODE = 'replay';
  await serve('off');
  await serve('on');
}, 60_000);

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of [roots.on, roots.off]) if (root) rmSync(root, { recursive: true, force: true });
  if (previous.dir === undefined) delete process.env.ZLENS_EVAL_CASSETTE_DIR; else process.env.ZLENS_EVAL_CASSETTE_DIR = previous.dir;
  if (previous.mode === undefined) delete process.env.ZLENS_EVAL_CASSETTE_MODE; else process.env.ZLENS_EVAL_CASSETTE_MODE = previous.mode;
});

async function run(at: string, body: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${at}/api/agent-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return ((await response.json()) as { run: unknown }).run;
}
async function post(at: string, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${at}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
/** What the page sends for a follow-up chip: the question, Research, and the answer it is about. */
const followUp = (at: string, question: string, runId: string) => run(at, { question, requestedMode: 'research', audience: 'stakeholder', workspaceContext: { researchSource: { runId } } });
const ids = (run: any) => (run.nextActions ?? []).map((action: any) => action.id);
const seriesPayload = (run: any) => run.artifacts.find((artifact: any) => artifact.payload?.kind === 'series_analysis')?.payload;
/** Every word of a run a reader can see: its answer, summary, titles and checks. */
const words = (run: any) => [run.answer, run.summary, ...run.artifacts.map((artifact: any) => artifact.title), ...(run.evaluations ?? []).map((evaluation: any) => `${evaluation.label} ${evaluation.message}`)].join('\n');

describe('forecast, "is this unusual" and the ledger inside Ask', () => {
  it('off: no new follow-up, no reroute, no ledger, no recipe route; Ask declines a forecast exactly as before (Standard OSS impact: none)', async () => {
    const asked = await run(base.off, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    expect(asked.status).toBe('completed');
    expect(ids(asked)).not.toContain('is-this-unusual');
    expect(ids(asked)).not.toContain('whats-next');
    const forecast = await run(base.off, { question: 'What will revenue be next month?', requestedMode: 'ask', audience: 'stakeholder' });
    expect(forecast.requestedMode).toBe('ask');
    expect(seriesPayload(forecast)).toBeUndefined();
    // "What's next?" sent to Research by hand is an ordinary investigation, as before.
    const next = await followUp(base.off, "What's next?", asked.id);
    expect(seriesPayload(next)).toBeUndefined();
    const unknown = await post(base.off, '/api/analysis/no-such-action', { runId: next.id });
    expect((await post(base.off, '/api/analysis/forecast-recipes/approve', { runId: next.id })).status).toBe(unknown.status);
    expect(existsSync(join(roots.off, FORECAST_LEDGER_PATH))).toBe(false);
    expect(existsSync(join(roots.off, 'semantic-layer', 'analysis'))).toBe(false);
  }, 120_000);

  it('a pattern question: off it stays an Ask question exactly as before; on it runs as the pattern scan (wave 3)', async () => {
    const question = 'Which orders are drink orders more often?';
    const off = await run(base.off, { question, requestedMode: 'ask', audience: 'stakeholder' });
    expect(off.requestedMode).toBe('ask');
    const on = await run(base.on, { question, requestedMode: 'ask', audience: 'stakeholder' });
    expect(on.requestedMode).toBe('research');
  }, 120_000);

  it('on: an answered number offers "Is this unusual?" and "What\'s next?"; a typed forecast question runs as the forecast', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    expect(ids(asked).slice(0, 3)).toEqual(['why-did-it-change', 'is-this-unusual', 'whats-next']);
    const typed = await run(base.on, { question: 'What will revenue be next month?', requestedMode: 'ask', audience: 'stakeholder' });
    expect(typed.requestedMode).toBe('research');
  }, 120_000);

  it('on: "What\'s next?" forecasts from the certified answer\'s own history, with both label lines, never Certified, and keeps it in the ledger', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    // The number asked about is Certified (the certified saved query monthly_revenue).
    expect(asked.trustState).toBe('certified');
    const next = await followUp(base.on, "What's next?", asked.id);
    const payload = seriesPayload(next);
    expect(payload).toBeDefined();
    const { analysis } = payload;
    expect(analysis).toMatchObject({ version: 1, program: 'forecast', grain: 'month', metric: { ref: 'metric:orders.order_total' } });
    expect(['forecast_backtested', 'baseline_forecast']).toContain(analysis.line.id);
    expect(analysis.forecast.points[0].label).toBe('September 2025');
    // Whatever vouched for its history, a forecast is never Certified (D4).
    expect(next.trustState).not.toBe('certified');
    expect(analysis.trust).not.toBe('certified');
    expect(words(next)).not.toMatch(/certified/i);
    // The number and its range in one sentence; the line's fixed sentence; how often the range held.
    expect(next.answer).toMatch(/September 2025: about [\d,.]+ \(most likely between [\d,.]+ and [\d,.]+, an 80% range\)/);
    expect(next.answer).toContain(analysis.line.sentence);
    expect(next.answer).toMatch(/In \d+ of the last \d+ months tested, the actual value fell inside a range this wide\./);
    // The plan was the earlier answer's reading: no AI call at all.
    expect(next.diagnosticReceiptV9.investigation.budget.aiCalls).toBe(0);
    // Kept in the ledger, on this project's own local folder.
    const ledger = readFileSync(join(roots.on, FORECAST_LEDGER_PATH), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(ledger.at(-1)).toMatchObject({ runId: next.id, period: '2025-09-01', metric: { ref: 'metric:orders.order_total' }, grain: 'month', labelLine: analysis.line.id, level: 0.8 });
  }, 120_000);

  it('on: a later forecast scores the earlier ones against what happened: its track record', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    // Three forecasts "given here" earlier, for months that have happened: two ranges hold, one does not.
    const earlier = [['2025-06-01', 0, 1e9], ['2025-07-01', 0, 1e9], ['2025-08-01', 0, 1]].map(([period, low, high]) => ({
      version: 1, runId: `earlier-${period}`, step: 1, issuedAt: '2025-05-15T00:00:00.000Z', metric: { ref: 'metric:orders.order_total', label: 'order total' },
      grain: 'month', filters: '[]', horizon: 1, period, label: period, lastPeriod: '2025-05-01', value: 1, low, high, rounding: 1, level: 0.8,
      method: 'seasonal_naive', labelLine: 'baseline_forecast',
    }));
    mkdirSync(dirname(join(roots.on, FORECAST_LEDGER_PATH)), { recursive: true });
    writeFileSync(join(roots.on, FORECAST_LEDGER_PATH), `${earlier.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    const next = await followUp(base.on, "What's next?", asked.id);
    const { analysis } = seriesPayload(next);
    expect(analysis.trackRecord).toMatchObject({ scored: 3, held: 2 });
    expect(next.answer).toContain('Track record: the actual value fell inside the forecast range in 2 of the last 3 months forecast here.');
  }, 120_000);

  it('on: a person approves the forecast recipe; the next forecast names it and keeps its forecast label', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const first = await followUp(base.on, "What's next?", asked.id);
    expect((await post(base.on, '/api/analysis/forecast-recipes/approve', { runId: 'no-such-run' })).status).toBe(404);
    expect((await post(base.on, '/api/analysis/forecast-recipes/approve', { runId: asked.id })).status).toBe(404);
    const approved = await post(base.on, '/api/analysis/forecast-recipes/approve', { runId: first.id });
    expect(approved.status).toBe(200);
    const { analysis } = seriesPayload(first);
    expect(approved.body.recipe).toMatchObject({ state: 'approved', grain: 'month', horizon: 1, method: analysis.forecast.method.id });
    const file = join(roots.on, 'semantic-layer', 'analysis', 'forecasts', 'orders-order-total.yaml');
    expect(readFileSync(file, 'utf8')).toMatch(/kind: forecast_recipe/);

    const second = await followUp(base.on, "What's next?", asked.id);
    const again = seriesPayload(second).analysis;
    expect(again.recipe).toMatchObject({ state: 'approved', method: analysis.forecast.method.id });
    expect(second.answer).toMatch(/Forecast recipe approved by .+ \(monthly, 1 ahead, /);
    expect(second.trustState).not.toBe('certified');
    expect(again.line.id).toBe(analysis.line.id);
    expect(words(second)).not.toMatch(/certified/i);
  }, 120_000);

  it('on: "Is this unusual?" checks the answer\'s latest month against the range its history expects', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const unusual = await followUp(base.on, 'Is this unusual?', asked.id);
    const { analysis } = seriesPayload(unusual);
    expect(analysis.program).toBe('unusual');
    expect(analysis.line).toMatchObject({ id: 'unusual_vs_history', words: 'Unusual versus history' });
    expect(analysis.line.sentence).toMatch(/^The expected range is [\d,.]+ to [\d,.]+ \(a 99% range\)/);
    expect(analysis.unusual.label).toBe('August 2025');
    expect(unusual.answer).toMatch(/Order total in August 2025 was [\d,.]+, (?:inside|above|below) the range expected from the last \d+ months/i);
    expect(unusual.trustState).not.toBe('certified');
  }, 120_000);

  // Read-only folders cannot stop root, so the failure cannot be made that way when the suite runs as root.
  it.skipIf(process.getuid?.() === 0)('on: a failure while approving or signing is a plain sentence with a reference; its own words go only to the log (code scanning #732, #733)', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const forecast = await followUp(base.on, "What's next?", asked.id);
    const why = await followUp(base.on, 'Why did it change?', asked.id);
    // Each record's folder made read-only: writing the record fails with the file system's own words, which name the
    // project's path. Nothing is moved or replaced, so nothing watching the project sees a folder disappear.
    const folders = ['forecasts', 'breakdowns', 'findings'].map((name) => join(roots.on, 'semantic-layer', 'analysis', name));
    for (const folder of folders) mkdirSync(folder, { recursive: true });
    for (const folder of folders) chmodSync(folder, 0o555);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const [path, runId, sentence] of [
        ['/api/analysis/forecast-recipes/approve', forecast.id, 'ZLens could not approve this forecast recipe.'],
        ['/api/analysis/recipes/certify', why.id, 'ZLens could not approve this breakdown recipe.'],
        ['/api/analysis/findings/sign', why.id, 'ZLens could not sign this finding.'],
      ] as const) {
        const response = await post(base.on, path, { runId, reason: 'We lost a large renewal.' });
        expect(response.status, path).toBe(500);
        const message = String(response.body.error);
        expect(message.startsWith(`${sentence} Try again; if it keeps happening, ask your administrator about reference `), message).toBe(true);
        expect(message, path).toMatch(/ reference [a-z]{8}\.$/);
        expect(message, path).not.toContain(roots.on);
        expect(message, path).not.toMatch(/EACCES|EPERM|permission|semantic-layer/i);
        const reference = /reference ([a-z]{8})/.exec(message)![1]!;
        const logged = warn.mock.calls.map((call) => call.map(String).join(' ')).find((line) => line.includes(reference));
        expect(logged, path).toMatch(/EACCES|EPERM|permission denied|operation not permitted/i);
      }
    } finally {
      warn.mockRestore();
      for (const folder of folders) chmodSync(folder, 0o755);
    }
  }, 120_000);
});
