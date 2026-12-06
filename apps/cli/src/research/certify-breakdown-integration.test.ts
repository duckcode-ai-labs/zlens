import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalServer } from '../local-runtime.js';
import { createSeededSqliteExecutor, type GoldenSeed } from '../testkit/seeded-sqlite-executor.js';

/**
 * CERTIFY THE RECIPE, SIGN THE FINDING (advanced analytics Phase 1, PR C), over real data: the jaffle-golden
 * fixture on the seeded engine with its recorded readings replayed (no live model), served with the
 * `advancedAnalytics` switch off and on.
 */
const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = resolve(here, '../../test/fixtures/jaffle-golden');
const seed = JSON.parse(readFileSync(join(fixtureDir, 'seeds', 'seed.json'), 'utf8')) as GoldenSeed;

const servers: Server[] = [];
const roots: Record<'on' | 'off', string> = { on: '', off: '' };
const base: Record<'on' | 'off', string> = { on: '', off: '' };
let previous: { dir?: string; mode?: string } = {};

async function serve(which: 'on' | 'off'): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `dql-certify-breakdown-${which}-`));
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
  for (const root of Object.values(roots)) if (root) rmSync(root, { recursive: true, force: true });
  if (previous.dir === undefined) delete process.env.ZLENS_EVAL_CASSETTE_DIR; else process.env.ZLENS_EVAL_CASSETTE_DIR = previous.dir;
  if (previous.mode === undefined) delete process.env.ZLENS_EVAL_CASSETTE_MODE; else process.env.ZLENS_EVAL_CASSETTE_MODE = previous.mode;
});

async function run(at: string, body: Record<string, unknown>): Promise<any> {
  const response = await fetch(`${at}/api/agent-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return ((await response.json()) as { run: unknown }).run;
}

async function post(at: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await fetch(`${at}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}

const research = (at: string, sourceRunId: string) => run(at, { question: 'Why did it change?', requestedMode: 'research', workspaceContext: { researchSource: { runId: sourceRunId } } });
const payloadOf = (result: any) => result.artifacts.find((artifact: any) => artifact.kind === 'research_run').payload;

describe('certify the recipe, sign the finding', () => {
  it('off: neither action exists and an investigation says nothing about recipes or signatures (Standard OSS impact: none)', async () => {
    const asked = await run(base.off, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const why = await research(base.off, asked.id);
    expect(payloadOf(why)).not.toHaveProperty('analysis');
    // Answered as any path the server does not have, and nothing is written.
    const unknown = await post(base.off, '/api/analysis/no-such-action', { runId: why.id });
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    for (const path of ['/api/analysis/recipes/certify', '/api/analysis/findings/sign']) {
      const response = await post(base.off, path, { runId: why.id, reason: 'x' });
      expect(response.status, path).toBe(unknown.status);
    }
    expect(existsSync(join(roots.off, 'semantic-layer', 'analysis'))).toBe(false);
  }, 120_000);

  it('on: a person approves the recipe; the next answer uses it and says whether it is Certified, with every reason', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const first = await research(base.on, asked.id);
    const analysis = payloadOf(first).analysis;
    expect(analysis.recipe).toMatchObject({ state: 'none' });
    expect(analysis.certifiedChecks.map((check: any) => check.id)).toEqual(['certified_number', 'adds_up_to_certified', 'recipe_approved']);
    // "revenue by month" was answered Certified by the certified saved query monthly_revenue; the breakdown explains
    // exactly its figures and adds up to them, but no one has approved a recipe yet.
    expect(analysis.certifiedChecks.map((check: any) => check.passed)).toEqual([true, true, false]);
    expect(analysis.certifiedChecks[0].text).toMatch(/is exactly the certified saved query monthly_revenue \(gross_revenue\)/);
    expect(analysis.trust).not.toBe('certified');
    expect(first.trustState).not.toBe('certified');

    // Only dimensions this answer broke the change down by can be approved; the server reads them from the stored run.
    expect((await post(base.on, '/api/analysis/recipes/certify', { runId: first.id, dimensions: ['dimension:made.up'] })).status).toBe(422);
    expect((await post(base.on, '/api/analysis/recipes/certify', { runId: 'no-such-run' })).status).toBe(404);
    const approved = await post(base.on, '/api/analysis/recipes/certify', { runId: first.id });
    expect(approved.status).toBe(200);
    expect(approved.body.recipe).toMatchObject({ state: 'certified', dimensions: analysis.dimensions });
    expect(existsSync(join(roots.on, 'semantic-layer', 'analysis', 'breakdowns', 'orders-order-total.yaml'))).toBe(true);

    const second = await research(base.on, asked.id);
    const again = payloadOf(second).analysis;
    expect(again.recipe).toMatchObject({ state: 'certified', dimensions: analysis.dimensions });
    expect(again.certifiedChecks.find((check: any) => check.id === 'recipe_approved')).toMatchObject({ passed: true });
    // All three pass: Certified, with the second line, and every reason.
    expect(again.certifiedChecks.map((check: any) => check.passed)).toEqual([true, true, true]);
    expect(again.trust).toBe('certified');
    expect(again.line).toMatchObject({ id: 'exact_breakdown' });
    expect(second).toMatchObject({ status: 'completed', trustState: 'certified', stopReason: 'certified_answer_found' });
    expect(second.evaluations.find((evaluation: any) => evaluation.id === 'breakdown-certified')).toMatchObject({ passed: true });
  }, 120_000);

  it('on: a person signs a finding in their own words; a later question about the same periods returns it, and no model saw it', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const first = await research(base.on, asked.id);
    const signed = await post(base.on, '/api/analysis/findings/sign', { runId: first.id, reason: 'We lost the Acme renewal.' });
    expect(signed.status).toBe(200);
    expect(signed.body.signedFinding).toMatchObject({ reason: 'We lost the Acme renewal.' });

    const later = await research(base.on, asked.id);
    const payload = payloadOf(later);
    expect(payload.analysis.signedFinding).toMatchObject({ reason: 'We lost the Acme renewal.', figuresMatch: true });
    expect(later.answer).toMatch(/\n\nReason added by .+, \d{1,2} [A-Z][a-z]{2} \d{4}: “We lost the Acme renewal\.”$/);
    // The facts a model may word a summary from never hold the reason.
    expect(JSON.stringify(payload.investigation.facts)).not.toContain('Acme');
    expect(JSON.stringify(payload.investigation.text)).not.toContain('Acme');
  }, 120_000);

  it('on: after a reload the stored answer still shows the approval and the signed reason made from it (test 1, B3)', async () => {
    const asked = await run(base.on, { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder' });
    const first = await research(base.on, asked.id);
    const { analysis } = payloadOf(first);
    // Approve a recipe of fewer dimensions than the answer used, then sign.
    const kept = analysis.dimensions.slice(0, 1).map((dimension: any) => dimension.ref);
    const approved = await post(base.on, '/api/analysis/recipes/certify', { runId: first.id, dimensions: kept });
    expect(approved.status).toBe(200);
    const signed = await post(base.on, '/api/analysis/findings/sign', { runId: first.id, reason: 'Storms in the Midwest.' });
    expect(signed.status).toBe(200);

    // What the page reads on a reload: the stored run.
    const response = await fetch(`${base.on}/api/agent-runs/${encodeURIComponent(first.id)}`);
    const stored = ((await response.json()) as { run: any }).run;
    const again = payloadOf(stored).analysis;
    expect(again.recipe).toEqual({ ...approved.body.recipe, approvedHere: true });
    expect(again.recipe.dimensions.map((dimension: any) => dimension.ref)).toEqual(kept);
    expect(again.signedFinding).toEqual(signed.body.signedFinding);
    expect(again.signedFinding.reason).toBe('Storms in the Midwest.');
    // Nothing else about the answer changed: its label, its checks and its words are as they were given.
    expect(stored.trustState).toBe(first.trustState);
    expect(stored.answer).toBe(first.answer);
    expect(again.certifiedChecks).toEqual(analysis.certifiedChecks);
  }, 120_000);
});
