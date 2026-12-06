import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { cliEntry, repoRoot } from '../support/server';

/**
 * An approval and a signed reason survive a reload (Snowflake test 1, B3), in a real browser against the built CLI.
 *
 * The page draws a restored chat from the browser's saved copy first, then refreshes its answers from the server.
 * Before this fix the breakdown's actions kept what the saved copy said at first paint, so after a reload the page
 * offered "Approve this breakdown recipe" and "Sign this finding" again although the server had kept both.
 *
 * The server runs in this process, the standard version as it ships (the new answers are on in both versions), on
 * the jaffle-golden project with its recorded readings replayed: no live model. Each test asks "revenue by month"
 * and "Why did it change?" in one conversation, so the second answer is a real breakdown the server stored.
 */

test.use({ viewport: { width: 1280, height: 900 } });

const fixtureDir = join(repoRoot, 'apps/cli/test/fixtures/jaffle-golden');
const THREAD_TITLE = 'Why revenue changed';
const REASON = 'Storms in the Midwest.';
const CASSETTE_ENV = ['ZLENS_EVAL_CASSETTE_DIR', 'ZLENS_EVAL_CASSETTE_MODE'] as const;

let server: Server | undefined;
let projectDir = '';
let baseUrl = '';
let previousEnv: Partial<Record<(typeof CASSETTE_ENV)[number], string>> = {};

test.beforeEach(async () => {
  previousEnv = Object.fromEntries(CASSETTE_ENV.map((name) => [name, process.env[name]]));
  process.env.ZLENS_EVAL_CASSETTE_DIR = join(fixtureDir, 'test-cassettes', 'golden');
  process.env.ZLENS_EVAL_CASSETTE_MODE = 'replay';
  // A fresh project for each test: an approved recipe is kept in the project, and would change the next answer.
  projectDir = mkdtempSync(join(tmpdir(), 'zlens-reload-approval-journey-'));
  cpSync(fixtureDir, projectDir, { recursive: true });
  rmSync(join(projectDir, '.dql'), { recursive: true, force: true });
  rmSync(join(projectDir, 'test-cassettes'), { recursive: true, force: true });
  const dist = dirname(cliEntry);
  const runtime = await import(pathToFileURL(join(dist, 'local-runtime.js')).href) as { startLocalServer: (options: Record<string, unknown>) => Promise<number> };
  const { createSeededSqliteExecutor } = await import(pathToFileURL(join(dist, 'testkit', 'seeded-sqlite-executor.js')).href) as { createSeededSqliteExecutor: (seed: unknown) => unknown };
  const seed = JSON.parse(readFileSync(join(fixtureDir, 'seeds', 'seed.json'), 'utf8')) as unknown;
  const port = await runtime.startLocalServer({
    rootDir: join(dist, 'assets', 'dql-notebook'),
    projectRoot: projectDir,
    executor: createSeededSqliteExecutor(seed),
    connection: { driver: 'sqlite', filepath: ':memory:' },
    preferredPort: 0,
    host: '127.0.0.1',
    captureServer: (created: Server) => { server = created; },
  });
  baseUrl = `http://127.0.0.1:${port}`;
  // Land in the product, not behind the first-run Guided Setup review.
  expect((await post('/api/onboarding/acknowledge', {})).ok).toBe(true);
});

test.afterEach(async () => {
  // The page keeps its connections open; close them, or the server waits for them.
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  for (const name of CASSETTE_ENV) {
    if (previousEnv[name] === undefined) delete process.env[name];
    else process.env[name] = previousEnv[name];
  }
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/** One conversation: a number, then why it changed. Returns the conversation and the stored breakdown answer. */
async function askWhyRevenueChanged(): Promise<{ threadId: string; breakdownRunId: string }> {
  const created = await (await post('/api/agent/threads', { surface: 'ask', title: THREAD_TITLE })).json() as { thread: { id: string } };
  const threadId = created.thread.id;
  const asked = await (await post('/api/agent-runs', { question: 'revenue by month', requestedMode: 'ask', audience: 'stakeholder', threadId })).json() as { run: { id: string } };
  const why = await (await post('/api/agent-runs', {
    question: 'Why did it change?', requestedMode: 'research', threadId, workspaceContext: { researchSource: { runId: asked.run.id } },
  })).json() as { run: { id: string; artifacts: Array<{ kind: string; payload?: { analysis?: { recipe?: { state?: string } } } }> } };
  // The breakdown as the server stored it: nobody has approved its recipe yet.
  const analysis = why.run.artifacts.find((artifact) => artifact.kind === 'research_run')?.payload?.analysis;
  expect(analysis?.recipe?.state).toBe('none');
  return { threadId, breakdownRunId: why.run.id };
}

/** Load the app as a reload does, open Ask and the conversation. */
async function openConversation(page: Page): Promise<void> {
  await page.goto(baseUrl);
  await expect(page.getByRole('button', { name: 'Ask', exact: true })).toBeVisible();
  // Start once every Inter file has loaded (see smoke.journey.ts): a click during a font load could hang on CI.
  await expect
    .poll(() => page.evaluate(() => {
      const inter = [...document.fonts].filter((face) => face.family.replace(/["']/g, '') === 'Inter');
      return inter.length > 0 && inter.every((face) => face.status === 'loaded');
    }), { message: 'every Inter font file has loaded' })
    .toBe(true);
  await page.getByRole('button', { name: 'Ask', exact: true }).first().click();
  // The list names a chat by its title or its first question, depending on when it loaded (see answer-note.journey.ts).
  await page.getByRole('complementary').getByRole('button', { name: new RegExp(`^(${THREAD_TITLE}|revenue by month)`) }).first().click();
  await expect(page.getByTestId('breakdown-trust-actions')).toBeVisible({ timeout: 30_000 });
}

/** The breakdown answer as the browser's saved copy of the chat holds it (what the next reload draws first). */
function savedBreakdown(page: Page, runId: string): Promise<{ recipe?: { state?: string }; signedFinding?: { reason?: string } } | null> {
  return page.evaluate((id) => {
    const saved = JSON.parse(window.localStorage.getItem('dql-ask-conversations') ?? '[]') as Array<{ items?: Array<{ kind: string; run?: { id: string; artifacts?: Array<{ payload?: { analysis?: unknown } }> } }> }>;
    for (const conversation of saved) {
      for (const item of conversation.items ?? []) {
        if (item.kind !== 'run' || item.run?.id !== id) continue;
        const analysis = item.run.artifacts?.find((artifact) => artifact.payload?.analysis)?.payload?.analysis;
        return (analysis ?? null) as { recipe?: { state?: string }; signedFinding?: { reason?: string } } | null;
      }
    }
    return null;
  }, runId);
}

/** The server keeps no copy for the page to refresh from: only the saved chat is drawn. */
async function withoutTheServersCopy(page: Page, threadId: string): Promise<void> {
  await page.route(`**/api/agent/threads/${threadId}`, (route) => (route.request().method() === 'GET' ? route.abort() : route.fallback()));
}

async function expectApprovedAndSigned(page: Page): Promise<void> {
  const actions = page.getByTestId('breakdown-trust-actions');
  await expect(actions.getByTestId('breakdown-recipe-approved')).toContainText('Recipe approved by ');
  await expect(actions.getByTestId('breakdown-signed-finding')).toContainText(REASON);
  await expect(actions.getByRole('button', { name: 'Approve this breakdown recipe', exact: true })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Sign this finding', exact: true })).toHaveCount(0);
  await expect(actions).not.toContainText('No one has approved a breakdown recipe');
}

test('after a reload, the approval and the signed reason the server kept are shown, and neither action is offered again', async ({ page }) => {
  const { threadId, breakdownRunId } = await askWhyRevenueChanged();
  await openConversation(page);
  await expect(page.getByRole('button', { name: 'Approve this breakdown recipe', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign this finding', exact: true })).toBeVisible();
  // The browser saved the chat as it is now: before the approval.
  await expect.poll(async () => (await savedBreakdown(page, breakdownRunId))?.recipe?.state).toBe('none');

  // Approved and signed elsewhere (another tab, another person): the server keeps both on the stored answer (#474).
  expect((await post('/api/analysis/recipes/certify', { runId: breakdownRunId })).status).toBe(200);
  expect((await post('/api/analysis/findings/sign', { runId: breakdownRunId, reason: REASON })).status).toBe(200);

  // Reload: the saved chat is drawn first, then its answers are refreshed from the server.
  await openConversation(page);
  await expectApprovedAndSigned(page);

  // The saved chat now holds the server's copy, so the next reload draws it even without the server's copy.
  await expect.poll(async () => (await savedBreakdown(page, breakdownRunId))?.signedFinding?.reason).toBe(REASON);
  await withoutTheServersCopy(page, threadId);
  await openConversation(page);
  await expectApprovedAndSigned(page);
});

test('approving and signing on the page go into the saved chat at once, so a reload shows them', async ({ page }) => {
  const { threadId, breakdownRunId } = await askWhyRevenueChanged();
  await openConversation(page);
  const actions = page.getByTestId('breakdown-trust-actions');

  await actions.getByRole('button', { name: 'Approve this breakdown recipe', exact: true }).click();
  await actions.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(actions.getByTestId('breakdown-recipe-approved')).toContainText('The next answer about');
  await actions.getByRole('button', { name: 'Sign this finding', exact: true }).click();
  await actions.getByRole('textbox', { name: 'The reason, in your own words (optional)' }).fill(REASON);
  await actions.getByRole('button', { name: 'Sign', exact: true }).click();
  await expect(actions.getByTestId('breakdown-signed-finding')).toContainText(REASON);

  // The page took the server's copy of the answer into the saved chat.
  await expect.poll(async () => {
    const saved = await savedBreakdown(page, breakdownRunId);
    return [saved?.recipe?.state, saved?.signedFinding?.reason];
  }).toEqual(['certified', REASON]);

  // A reload draws the saved chat: the approval and the reason are there before, and without, the server's copy.
  await withoutTheServersCopy(page, threadId);
  await openConversation(page);
  await expectApprovedAndSigned(page);
});
