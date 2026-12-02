import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { breakdownWordingProblems } from '@zlens/core';
import { startLocalServer } from '../local-runtime.js';
import { createSeededSqliteExecutor, type GoldenSeed } from '../testkit/seeded-sqlite-executor.js';

/**
 * "WHY" INSIDE ASK, over real data (advanced analytics Phase 1, PR B). The
 * jaffle-golden fixture on the seeded engine with the fixture's recorded
 * readings replayed (no live model), served twice: with the
 * `advancedAnalytics` switch off (every laptop) and on (the app for
 * Snowflake). The same requests go to both.
 */
const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = resolve(here, '../../test/fixtures/jaffle-golden');
const seed = JSON.parse(readFileSync(join(fixtureDir, 'seeds', 'seed.json'), 'utf8')) as GoldenSeed;

const servers: Server[] = [];
const roots: string[] = [];
const base: { on: string; off: string } = { on: '', off: '' };
let previousCassetteDir: string | undefined;
let previousCassetteMode: string | undefined;

async function serve(advancedAnalytics: boolean): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), `dql-why-in-ask-${advancedAnalytics ? 'on' : 'off'}-`));
  roots.push(root);
  cpSync(fixtureDir, root, { recursive: true });
  rmSync(join(root, '.dql'), { recursive: true, force: true });
  rmSync(join(root, 'test-cassettes'), { recursive: true, force: true });
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: createSeededSqliteExecutor(seed), connection: { driver: 'sqlite', filepath: ':memory:' }, preferredPort: 0,
    advancedAnalytics,
    captureServer: (created) => { servers.push(created); },
  });
  return `http://127.0.0.1:${port}`;
}

beforeAll(async () => {
  previousCassetteDir = process.env.ZLENS_EVAL_CASSETTE_DIR;
  previousCassetteMode = process.env.ZLENS_EVAL_CASSETTE_MODE;
  process.env.ZLENS_EVAL_CASSETTE_DIR = join(fixtureDir, 'test-cassettes', 'golden');
  process.env.ZLENS_EVAL_CASSETTE_MODE = 'replay';
  base.off = await serve(false);
  base.on = await serve(true);
}, 60_000);

afterAll(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (previousCassetteDir === undefined) delete process.env.ZLENS_EVAL_CASSETTE_DIR; else process.env.ZLENS_EVAL_CASSETTE_DIR = previousCassetteDir;
  if (previousCassetteMode === undefined) delete process.env.ZLENS_EVAL_CASSETTE_MODE; else process.env.ZLENS_EVAL_CASSETTE_MODE = previousCassetteMode;
});

/** The Ask page sends the stakeholder audience with every question. */
async function run(at: string, body: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${at}/api/agent-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return ((await response.json()) as { run: unknown }).run;
}

const ids = (run: any) => (run.nextActions ?? []).map((action: any) => action.id);

describe('"why" inside Ask', () => {
  it('off: an answered number offers no "Why did it change?", exactly as before (Standard OSS impact: none)', async () => {
    const off = await run(base.off, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    expect(off.status).toBe('completed');
    expect(ids(off)).not.toContain('why-did-it-change');
    const on = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    expect(on.status).toBe('completed');
    // The same answer, the same label; only the follow-up is added.
    expect(on.trustState).toBe(off.trustState);
    expect(on.answer).toBe(off.answer);
    // Phase 2 adds "Is this unusual?" and "What's next?" beside it (forecast-in-ask), with the switch on only.
    expect(ids(on).slice(0, 3)).toEqual(['why-did-it-change', 'is-this-unusual', 'whats-next']);
    expect(ids(on).slice(3)).toEqual(ids(off));
  }, 60_000);

  it('on: "Why did it change?" answers inline with both label lines, from the answer, with no AI call', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const action = asked.nextActions.find((candidate: any) => candidate.id === 'why-did-it-change');
    expect(action).toMatchObject({ label: 'Why did it change?', route: 'research' });
    // What the page sends for the chip: the question, Research, and the answer it is about.
    const why = await run(base.on, { question: 'Why did it change?', requestedMode: 'research', workspaceContext: { researchSource: { runId: asked.id } } });
    const artifact = why.artifacts.find((candidate: any) => candidate.kind === 'research_run');
    expect(artifact.payload.investigation.frame.metric.ref).toBe('metric:orders.order_total');
    const analysis = artifact.payload.analysis;
    expect(analysis).toBeDefined();
    expect(['governed', 'ai_generated']).toContain(analysis.trust);
    // The first line follows the figures: governed definitions are From Metrics, never Certified here.
    expect(why.trustState).toBe(analysis.trust === 'governed' ? 'governed' : 'review_required');
    if (analysis.line) {
      expect(analysis.line).toEqual({ id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' });
      expect(why.answer.endsWith('This shows where the change is, not what caused it.')).toBe(true);
    } else {
      expect(analysis.withheld).toEqual(expect.any(String));
    }
    expect(breakdownWordingProblems(why.answer)).toEqual([]);
    expect(why.diagnosticReceiptV9.investigation.budget.aiCalls).toBe(0);
  }, 120_000);

  it('on: a typed "why did it change" question runs as the breakdown; off it stays an Ask question', async () => {
    // No reading of this question is recorded, so the run stops after its route: the route is what is checked.
    const question = 'Why did drink orders fall in August 2025?';
    const decided = (run: any) => (run.events ?? []).filter((event: any) => event.type === 'route.decided').map((event: any) => event.route);
    const off = await run(base.off, { question, requestedMode: 'ask', audience: 'stakeholder' });
    expect(off.requestedMode).toBe('ask');
    expect(decided(off)).not.toContain('research');
    const on = await run(base.on, { question, requestedMode: 'ask', audience: 'stakeholder' });
    expect(on.requestedMode).toBe('research');
    expect(decided(on)).toEqual(['research']);
  }, 120_000);

  it('on: a question about a cause or a price-change "what if" is Not in this data, with what the data would need', async () => {
    const cause = await run(base.on, { question: 'Did the price increase cause drink orders to fall?', requestedMode: 'ask', audience: 'stakeholder' });
    expect(cause).toMatchObject({ status: 'blocked', trustState: 'blocked' });
    expect(cause.answer).toMatch(/controlled test/);
    const gap = cause.artifacts.find((artifact: any) => artifact.payload?.gap);
    expect(gap.payload.gap.kind).toBe('not_modeled');
    expect(cause.summary).toMatch(/controlled test/);

    const whatIf = await run(base.on, { question: 'What happens to orders if we raise prices 10%?', requestedMode: 'ask', audience: 'stakeholder' });
    expect(whatIf.status).toBe('blocked');
    expect(whatIf.answer).toMatch(/price test/);

    // Off, the same question takes the path it always took: never this answer.
    const off = await run(base.off, { question: 'Did the price increase cause drink orders to fall?', requestedMode: 'ask', audience: 'stakeholder' });
    expect(off.answer ?? '').not.toMatch(/controlled test/);
  }, 120_000);

  it('on: a forecast or a recommendation is not rerouted', async () => {
    const question = 'Why is our revenue down by region, and which region should we invest in?';
    const on = await run(base.on, { question, requestedMode: 'ask', audience: 'stakeholder' });
    expect(on.requestedMode).toBe('ask');
  }, 120_000);
});
