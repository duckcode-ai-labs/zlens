import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { QueryExecutor, type ConnectionConfig } from '@zlens/connectors';
import { readEnv } from '@zlens/core';
import { startLocalServer } from '../local-runtime.js';

/**
 * An App made from Ask answers (Snowflake test 1, B12), on real DuckDB
 * through the local runtime: two Ask answers added to an App, a chart built
 * from each one's fields, a forecast tile on one of them, then Publish.
 *
 * (a) Publishing failed with a 400 for a review task ZLens opened on each
 *     Ask answer's saved query, while the publish dialog said "Ready".
 * (b) "Certify now" in the publish dialog then left the Ask tiles and the
 *     forecast tile on the old revision of the saved query, so they failed.
 *
 * Needs a DuckDB connector root (ZLENS_APP_DATASETS_DUCKDB_CONNECTOR_ROOT).
 */
const connectorRoot = readEnv('ZLENS_APP_DATASETS_DUCKDB_CONNECTOR_ROOT')?.trim();
const duckDbIt = connectorRoot ? it : it.skip;
const fixtureRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures/app-datasets-pilot');
const seedWarehouse = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/seed-eval-warehouse.mjs');
// The App Studio's own refresh planner: the code "Certify now" and "Refresh
// this data" run in the browser. Loaded by path so the CLI build does not
// compile the notebook app's sources.
const rebindPlannerPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../dql-notebook/src/components/apps/app-dataset-source-rebind.ts');
type RebindPlan = { ok: true; requiresReviewPolicy: boolean; operations: unknown[] } | { ok: false; code: string; error: string };
const loadRebindPlanner = async () => (await import(/* @vite-ignore */ rebindPlannerPath)).planDatasetSourceRebind as (draft: unknown, candidate: unknown) => RebindPlan;

type Json = any;

async function call(base: string, path: string, body?: unknown, method?: string): Promise<{ status: number; body: Json; text: string }> {
  const response = await fetch(`${base}${path}`, body === undefined ? {} : { method: method ?? 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined, text };
}

interface AskApp {
  projectRoot: string;
  base: string;
  draft: Json;
  pageId: string;
  revenue: Json;
  orders: Json;
}

/**
 * The App as the tester built it: two Ask answers, a chart on each, and a
 * forecast on revenue where advanced analytics is on (the ZLens app for
 * Snowflake). With it off (the standard version) there is no forecast tile.
 */
async function withAskApp(run: (app: AskApp) => Promise<void>, options: { advancedAnalytics: boolean } = { advancedAnalytics: true }): Promise<void> {
  const projectRoot = mkdtempSync(join(tmpdir(), 'dql-app-publish-ask-'));
  const databasePath = join(projectRoot, 'app-datasets-pilot.duckdb');
  const connection: ConnectionConfig = { driver: 'duckdb', filepath: databasePath, moduleSearchPaths: [connectorRoot!] };
  const executor = new QueryExecutor();
  let server: Server | undefined;
  try {
    cpSync(fixtureRoot, projectRoot, { recursive: true });
    const projectConnectorRoot = join(projectRoot, '.dql', 'connectors');
    mkdirSync(projectConnectorRoot, { recursive: true });
    symlinkSync(join(connectorRoot!, 'node_modules'), join(projectConnectorRoot, 'node_modules'), 'dir');
    // 900 days of order lines: enough months of history for a monthly forecast.
    const seedPath = join(projectRoot, 'seeds', 'seed.json');
    const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
    seed.tables.order_lines.rows = Array.from({ length: 900 }, (_, index) => {
      const id = `OL-${String(index + 1).padStart(4, '0')}`;
      return { order_line_id: id, order_id: id.replace('OL', 'O'), customer_id: `C-${index % 9}`, region: ['US', 'CA'][index % 2], order_date: new Date(Date.UTC(2022, 0, 1 + index)).toISOString().slice(0, 10), net_amount: 10 + (index % 7) + (index % 30), cost_amount: 5, margin_amount: 5 + (index % 7) };
    });
    writeFileSync(seedPath, `${JSON.stringify(seed, null, 2)}\n`);
    execFileSync(process.execPath, [seedWarehouse, '--seed', seedPath, '--connector-root', connectorRoot!, '--out', databasePath], { stdio: 'pipe' });
    const port = await startLocalServer({ rootDir: projectRoot, projectRoot, executor, connection, preferredPort: 0, advancedAnalytics: options.advancedAnalytics, captureServer: (created) => { server = created; } });
    const base = `http://127.0.0.1:${port}`;

    const created = await call(base, '/api/app-builds', { name: 'Revenue from Ask', goal: 'Daily revenue and orders.', domain: 'commerce', authoringMode: 'manual', template: 'blank', entrypoint: 'ask' });
    expect(created.status, created.text).toBe(201);
    let draft = created.body.draft;
    const pageId = draft.pages[0].id;
    // "Add to app" on an Ask answer: it is saved as a saved query nobody certified.
    const addAnswer = async (title: string, question: string, sql: string) => {
      const added = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/ask-results`, {
        expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash, pageId,
        title, question, answer: title, sql, visualization: 'line',
      });
      expect(added.status, added.text).toBe(201);
      draft = added.body.draft;
      return added.body.savedQuery;
    };
    const revenue = await addAnswer('Revenue by day', 'What is revenue by day?', 'SELECT CAST(order_date AS DATE) AS day, SUM(net_amount) AS revenue\nFROM order_lines\nGROUP BY 1\nORDER BY 1\nLIMIT 501');
    const orders = await addAnswer('Orders by day', 'How many orders are there each day?', 'SELECT CAST(order_date AS DATE) AS day, COUNT(*) AS orders\nFROM order_lines\nGROUP BY 1\nORDER BY 1\nLIMIT 501');
    expect(revenue?.sourceId).toBeTruthy();
    expect(orders?.sourceId).toBeTruthy();

    // A chart built from each answer's fields, as a forecast needs.
    const composed = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/compose`, {
      mode: 'manual', expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash,
      selections: [
        { sourceId: revenue.sourceId, pageId, view: 'chart', title: 'Revenue by month', query: { dimensions: [{ field: 'day', timeGrain: 'month' }], measures: [{ measure: 'revenue' }] } },
        { sourceId: orders.sourceId, pageId, view: 'chart', title: 'Orders by month', query: { dimensions: [{ field: 'day', timeGrain: 'month' }], measures: [{ measure: 'orders' }] } },
      ],
    });
    expect(composed.status, composed.text).toBe(200);
    draft = composed.body.draft;

    if (!options.advancedAnalytics) {
      expect(draft.pages[0].layout.items).toHaveLength(4);
      await run({ projectRoot, base, draft, pageId, revenue, orders });
      return;
    }
    // The forecast tile, shaped as App Studio's "Add a forecast" makes it.
    const line = draft.pages[0].layout.items.find((tile: Json) => tile.title === 'Revenue by month');
    expect(line?.query).toBeDefined();
    const forecastTile = {
      i: `${line.i}-forecast`, x: 6, y: 20, w: 6, h: 6,
      sourceId: line.sourceId, sourceRevision: line.sourceRevision,
      ...(line.sourceClass ? { sourceClass: line.sourceClass } : {}),
      forecast: { version: 1, measure: 'revenue', timeField: 'day', grain: 'month' },
      viz: { type: 'line' },
      title: 'Revenue by month: forecast',
    };
    const patched = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}`, { expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash, operations: [{ type: 'add_tile', pageId, tile: forecastTile }] }, 'PATCH');
    expect(patched.status, patched.text).toBe(200);
    draft = patched.body.draft;
    expect(draft.pages[0].layout.items).toHaveLength(5);
    await run({ projectRoot, base, draft, pageId, revenue, orders });
  } finally {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    await executor.disconnect();
    rmSync(projectRoot, { recursive: true, force: true });
  }
}

async function runPage(base: string, draft: Json, pageId: string): Promise<Json> {
  const run = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/dashboards/${encodeURIComponent(pageId)}/run`, { fullRun: true });
  expect(run.status, run.text).toBe(200);
  return run.body;
}

/** Record the page's run as the current preview, then ask the server's publish check. */
async function preflight(base: string, draft: Json, pageId: string, run: Json): Promise<{ draft: Json; preflight: { status: number; body: Json; text: string } }> {
  const receipt = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}`, {
    expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash,
    operations: [{ type: 'set_preview_receipt', receipt: { id: run.runId, pageId, revision: draft.revision, snapshotId: run.snapshotId, filterFingerprint: run.filterFingerprint, resultFingerprint: run.resultFingerprint, createdAt: new Date().toISOString() } }],
  }, 'PATCH');
  expect(receipt.status, receipt.text).toBe(200);
  const next = receipt.body.draft;
  return { draft: next, preflight: await call(base, `/api/app-builds/${encodeURIComponent(next.id)}/preflight`, { expectedRevision: next.revision, proposalHash: next.proposalHash }) };
}

const tileStates = (run: Json) => run.tiles.map((tile: Json) => [tile.title, tile.status, tile.error]);

describe('an App made from Ask answers publishes (Snowflake test 1, B12)', () => {
  duckDbIt('(a) publishes with nobody certifying: each tile says Not certified yet, no review task blocks it', async () => {
    await withAskApp(async ({ projectRoot, base, draft: built, pageId }) => {
      let draft = built;
      const run = await runPage(base, draft, pageId);
      expect(tileStates(run)).toEqual(expect.arrayContaining([
        ['Revenue by day', 'ok', undefined],
        ['Orders by day', 'ok', undefined],
        ['Revenue by month', 'ok', undefined],
        ['Orders by month', 'ok', undefined],
        ['Revenue by month: forecast', 'ok', undefined],
      ]));
      expect(run.tiles.find((tile: Json) => tile.title === 'Revenue by day').trustState).toBe('review_required');
      expect(run.tiles.find((tile: Json) => tile.title === 'Revenue by month: forecast').forecast?.status).toBe('answered');

      // Before the fix: 400 APP_BUILD_NOT_READY, "Review task is still open: …" once per Ask answer.
      const checked = await preflight(base, draft, pageId, run);
      expect(checked.preflight.status, checked.preflight.text).toBe(200);
      draft = checked.preflight.body.draft;
      // No review task is opened for an Ask answer's saved query (T3: it is a tile Not certified yet).
      expect(draft.reviewTasks.filter((task: Json) => task.status === 'open')).toEqual([]);
      const published = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/publish-to-project`, { expectedRevision: draft.revision, proposalHash: draft.proposalHash });
      expect(published.status, published.text).toBe(201);
      const app = JSON.parse(readFileSync(join(projectRoot, 'apps', draft.appId, 'dql.app.json'), 'utf-8'));
      expect(app.tileTrust).toMatchObject({ certified: 0 });
    });
  }, 240_000);

  duckDbIt('(a) in the standard version (advanced analytics off), the same App with no forecast publishes too', async () => {
    await withAskApp(async ({ base, draft: built, pageId }) => {
      let draft = built;
      const run = await runPage(base, draft, pageId);
      expect(tileStates(run)).toEqual(expect.arrayContaining([
        ['Revenue by day', 'ok', undefined],
        ['Orders by day', 'ok', undefined],
        ['Revenue by month', 'ok', undefined],
        ['Orders by month', 'ok', undefined],
      ]));
      const checked = await preflight(base, draft, pageId, run);
      expect(checked.preflight.status, checked.preflight.text).toBe(200);
      draft = checked.preflight.body.draft;
      const published = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/publish-to-project`, { expectedRevision: draft.revision, proposalHash: draft.proposalHash });
      expect(published.status, published.text).toBe(201);
    }, { advancedAnalytics: false });
  }, 240_000);

  duckDbIt('(b) after "Certify now" on both saved queries, every tile on them runs on the certified revision, and the App publishes', async () => {
    const planDatasetSourceRebind = await loadRebindPlanner();
    await withAskApp(async ({ base, draft: built, pageId, revenue, orders }) => {
      let draft = built;
      for (const saved of [revenue, orders]) {
        // "Certify now (recommended)": the short review, then "I vouch for this — certify".
        const review = await call(base, `/api/app-datasets/certify-review?sourceId=${encodeURIComponent(saved.sourceId)}`);
        expect(review.status, review.text).toBe(200);
        const certified = await call(base, '/api/app-datasets/certify', { sourceId: saved.sourceId, sourceRevision: review.body.sourceRevision, owner: 'Data Lead' });
        expect(certified.status, certified.text).toBe(200);
        expect(certified.body.status).toBe('certified');

        // What App Studio does next (afterDataCertified): resolve the current card, plan, PATCH, close the data's open tasks.
        const resolved = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/source-candidates`, { sourceIds: [saved.sourceId], includeReviewRequired: true });
        expect(resolved.status, resolved.text).toBe(200);
        const candidate = resolved.body.items.find((item: Json) => item.sourceId === saved.sourceId);
        expect(candidate).toMatchObject({ trust: 'certified', lifecycle: 'certified' });
        const plan = planDatasetSourceRebind(draft, { ...candidate, id: candidate.sourceId });
        expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true });
        if (!plan.ok) throw new Error(plan.error);
        const doneTasks = draft.reviewTasks.filter((task: Json) => task.status === 'open' && task.sourceId === saved.sourceId)
          .map((task: Json) => ({ type: 'remove_review_task', taskId: task.id }));
        const patched = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}`, {
          expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash, operations: [...plan.operations, ...doneTasks],
        }, 'PATCH');
        expect(patched.status, patched.text).toBe(200);
        draft = patched.body.draft;
        for (const tile of draft.pages[0].layout.items.filter((item: Json) => item.sourceId === saved.sourceId)) {
          expect(tile.sourceRevision, `${tile.title} stayed on the old revision`).toBe(candidate.sourceRevision);
        }
      }

      const run = await runPage(base, draft, pageId);
      expect(tileStates(run)).toEqual(expect.arrayContaining([
        ['Revenue by day', 'ok', undefined],
        ['Orders by day', 'ok', undefined],
        ['Revenue by month', 'ok', undefined],
        ['Orders by month', 'ok', undefined],
        ['Revenue by month: forecast', 'ok', undefined],
      ]));
      const byTitle = new Map<string, Json>(run.tiles.map((tile: Json) => [tile.title, tile]));
      expect(byTitle.get('Revenue by day')?.trustState).toBe('certified');
      expect(byTitle.get('Orders by month')?.trustState).toBe('certified');
      // A forecast is never certified (D4), whatever its data.
      expect(byTitle.get('Revenue by month: forecast')?.trustState).not.toBe('certified');
      expect(byTitle.get('Revenue by month: forecast')?.forecast?.status).toBe('answered');

      const checked = await preflight(base, draft, pageId, run);
      expect(checked.preflight.status, checked.preflight.text).toBe(200);
      draft = checked.preflight.body.draft;
      const published = await call(base, `/api/app-builds/${encodeURIComponent(draft.id)}/publish-to-project`, { expectedRevision: draft.revision, proposalHash: draft.proposalHash });
      expect(published.status, published.text).toBe(201);
    });
  }, 240_000);
});
