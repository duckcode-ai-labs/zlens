import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';
import { addAskResultToAppBuildDraft } from './apps-api.js';

/**
 * An App can take saved and certified queries as its data (run 26, F1 to F3). Add data listed "Saved queries 0"
 * and "Nothing matches" for "Reseller", though three certified saved queries existed: all three were From Metrics
 * answers saved from Ask, which hold metrics and dimensions and no SQL of their own. The same cause made every
 * From Metrics answer added to an App local analysis, which cannot publish. Made-up names; no live account.
 */

/** A From Metrics answer as Ask saves it: metrics, a filter and a period, no SQL. */
const FROM_METRICS = `block "Reseller net sales in 2024" {
  type = "semantic"
  description = "Total net sales for the Reseller channel in 2024."
  owner = "DATA_LEAD"
  parameterPolicy {
    order_date_gte = "dynamic"
    order_date_lt = "dynamic"
  }
  filterBindings {
    order_date_gte = "sales_lines.order_date"
    order_date_lt = "sales_lines.order_date"
  }
  metrics = ["total_net_sales"]
  dimensions = []
  requested_filters = ["sales_lines.channel=Reseller"]
  params {
    order_date_gte: string = "2024-01-01"
    order_date_lt: string = "2025-01-01"
  }
}
`;

/** An AI SQL answer as Ask saves it. */
const AI_SQL = `block "Reseller orders in 2024" {
  type = "custom"
  description = "Reseller orders in 2024."
  owner = "DATA_LEAD"
  query = """
SELECT COUNT(*) AS orders FROM erp.sales_lines WHERE channel = 'Reseller' AND order_date >= '2024-01-01' AND order_date < '2025-01-01'
"""
}
`;

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-app-saved-data-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({
    project: 'erp-sample',
    semanticLayer: { provider: 'dql', path: 'semantic-layer' },
    connections: { default: { driver: 'snowflake', account: 'test-account', username: 'app', database: 'ERP' } },
  }, null, 2));
  mkdirSync(join(root, 'semantic-layer', 'cubes'), { recursive: true });
  mkdirSync(join(root, 'semantic-layer', 'metrics'), { recursive: true });
  writeFileSync(join(root, 'semantic-layer', 'cubes', 'sales_lines.yaml'), [
    'name: sales_lines', 'label: Sales lines', 'table: erp.sales_lines', 'sql: SELECT * FROM erp.sales_lines',
    'measures:',
    '  - { name: total_net_sales, label: Total net sales, sql: SUM(net_sales), type: sum, aggregation: sum, agg_time_dimension: order_date }',
    'dimensions:', '  - { name: channel, label: Channel, sql: channel, type: string }',
    'time_dimensions:', '  - { name: order_date, label: Order date, sql: order_date, granularities: [day, month, quarter, year], primary_time: true }', '',
  ].join('\n'));
  writeFileSync(join(root, 'semantic-layer', 'metrics', 'sales.yaml'), [
    'metrics:',
    '  - { name: total_net_sales, label: Total net sales, cube: sales_lines, table: erp.sales_lines, sql: SUM(net_sales), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: total_net_sales }, agg_time_dimension: order_date }', '',
  ].join('\n'));
  return root;
}

function warehouse(statements: string[]): QueryExecutor {
  const answer = (rows: Array<Record<string, unknown>>) => ({ columns: Object.keys(rows[0] ?? {}).map((name) => ({ name, type: typeof rows[0]![name] === 'number' ? 'DOUBLE' : 'VARCHAR' })), rows, rowCount: rows.length, executionTimeMs: 1 });
  const run = async (sql: string) => {
    statements.push(sql);
    if (/information_schema\.columns/i.test(sql)) {
      return answer(['net_sales', 'order_date', 'channel'].map((column) => ({
        table_catalog: 'erp_sample', table_schema: 'erp', table_name: 'sales_lines', column_name: column, data_type: column === 'order_date' ? 'DATE' : column === 'net_sales' ? 'DOUBLE' : 'VARCHAR',
      })));
    }
    if (/information_schema\.tables/i.test(sql)) return answer([{ table_catalog: 'erp_sample', table_schema: 'erp', table_name: 'sales_lines', table_type: 'BASE TABLE' }]);
    if (/count\(\*\)/i.test(sql)) return answer([{ orders: 812 }]);
    if (/net_sales/i.test(sql)) return answer([{ total_net_sales: 32_890_351.72 }]);
    return answer([]);
  };
  return { executeQuery: run, executePositional: run, disconnect: async () => undefined } as unknown as QueryExecutor;
}

async function start() {
  const root = project();
  const statements: string[] = [];
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: warehouse(statements), preferredPort: 0, host: '127.0.0.1',
    captureServer: (created) => { servers.push(created); },
  });
  const base = `http://127.0.0.1:${port}`;
  const call = async (path: string, body?: unknown, method?: string) => {
    const response = await fetch(`${base}${path}`, body === undefined ? {} : { method: method ?? 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, text };
  };
  return { root, call, statements };
}

/** Ask's "Save as saved query", then the saved query page's "I reviewed it, certify". */
async function saveAndCertifyFromAsk(app: Awaited<ReturnType<typeof start>>, name: string, content: string, question: string) {
  const saved = await app.call('/api/blocks/save-from-cell', { cellId: `agent-${name}`, name, owner: 'DATA_LEAD', content, sourceQuestion: question });
  expect(saved.status, saved.text).toBe(201);
  const path = saved.body.path as string;
  const source = readFileSync(join(app.root, path), 'utf-8');
  const certified = await app.call('/api/block-studio/certify', { source, path, aiReviewed: true });
  expect(certified.status, certified.text).toBe(200);
  return path;
}

describe('Add data in an App lists saved and certified queries (run 26, F1)', () => {
  it('lists a From Metrics answer saved and certified from Ask, as it lists an AI SQL one', async () => {
    const app = await start();
    const fromMetrics = await saveAndCertifyFromAsk(app, 'Reseller net sales in 2024', FROM_METRICS, 'Reseller net sales in 2024');
    const aiSql = await saveAndCertifyFromAsk(app, 'Reseller orders in 2024', AI_SQL, 'How many Reseller orders were there in 2024?');

    const created = await app.call('/api/app-builds', { name: 'Sales review', goal: 'Reseller sales.', domain: 'sales', authoringMode: 'manual', template: 'blank', entrypoint: 'ask' });
    expect(created.status, created.text).toBe(201);
    const draftId = created.body.draft.id as string;
    const listed = await app.call(`/api/app-builds/${encodeURIComponent(draftId)}/source-candidates?limit=100`);
    expect(listed.status, listed.text).toBe(200);
    const paths = (listed.body.items as Array<{ sourcePath: string; trust: string }>).map((item) => `${item.sourcePath} ${item.trust}`);
    expect(paths).toContain(`${aiSql} certified`);
    expect(paths).toContain(`${fromMetrics} certified`);
    const search = await app.call(`/api/app-builds/${encodeURIComponent(draftId)}/source-candidates?limit=100&q=Reseller`);
    expect((search.body.items as Array<{ sourcePath: string }>).map((item) => item.sourcePath)).toContain(fromMetrics);
  }, 60_000);
});

type Json = any;

/** A new App draft, as App Studio makes one from Ask. */
async function newApp(app: Awaited<ReturnType<typeof start>>): Promise<Json> {
  const created = await app.call('/api/app-builds', { name: 'Sales review', goal: 'Reseller sales.', domain: 'sales', authoringMode: 'manual', template: 'blank', entrypoint: 'ask' });
  expect(created.status, created.text).toBe(201);
  return created.body.draft;
}

describe('An Ask answer becomes App data a published App can show (run 26, F2)', () => {
  it('"Add to app" on a From Metrics answer saves it as a saved query draft, not local analysis', async () => {
    const app = await start();
    const draft = await newApp(app);
    const added = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/ask-results`, {
      expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash, pageId: draft.pages[0].id,
      title: 'Reseller net sales in 2024', question: 'What were Reseller net sales in 2024?', answer: 'Reseller net sales in 2024',
      dqlSource: FROM_METRICS, visualization: 'kpi',
    });
    expect(added.status, added.text).toBe(201);
    expect(added.body.savedQuery?.path).toMatch(/_drafts\//);
    const tile = added.body.draft.pages[0].layout.items[0];
    expect(tile.draftAnalysis).toBeUndefined();
    expect(tile).toMatchObject({ sourceId: added.body.savedQuery.sourceId, block: { ref: added.body.savedQuery.path } });
    expect(added.body.draft.sources.map((source: Json) => source.kind)).toEqual(['block']);
    // Never certified by being added: a draft, as Ask's "Save as saved query" makes it.
    expect(readFileSync(join(app.root, added.body.savedQuery.path), 'utf-8')).toMatch(/status = "draft"/);
  }, 60_000);

  it('"Save as a saved query" turns a tile of local analysis into a saved query draft in one step, and the App publishes', async () => {
    const app = await start();
    let draft = await newApp(app);
    const pageId = draft.pages[0].id as string;
    // Three answers added before this fix, as the tester's were: two local analyses and a text answer.
    const local = (title: string, body: Record<string, unknown>) => {
      const result = addAskResultToAppBuildDraft(app.root, draft.id, { expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash, pageId, title, question: title, answer: title, ...body });
      draft = result.draft;
      return result.tileId;
    };
    const metricsTile = local('Reseller net sales in 2024', { dqlSource: FROM_METRICS, visualization: 'kpi' });
    const sqlTile = local('Reseller orders in 2024', { sql: "SELECT COUNT(*) AS orders FROM erp.sales_lines WHERE channel = 'Reseller'", visualization: 'kpi' });
    const textTile = local('Why Reseller sales rose', {});
    expect(draft.sources.map((source: Json) => source.kind).sort()).toEqual(['review_dql', 'review_dql', 'text']);
    const before = draft.pages[0].layout.items.find((item: Json) => item.i === metricsTile);

    const save = (tileId: string) => app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/local-analysis/save-as-saved-query`, {
      pageId, tileId, expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash,
    });
    const savedMetrics = await save(metricsTile);
    expect(savedMetrics.status, savedMetrics.text).toBe(200);
    draft = savedMetrics.body.draft;
    const savedSql = await save(sqlTile);
    expect(savedSql.status, savedSql.text).toBe(200);
    draft = savedSql.body.draft;

    // The tile as it was, reading the saved query: same title, chart and place.
    const after = draft.pages[0].layout.items.find((item: Json) => item.i === metricsTile);
    expect(after.draftAnalysis).toBeUndefined();
    expect(after).toMatchObject({
      title: before.title, viz: before.viz, x: before.x, y: before.y, w: before.w, h: before.h,
      sourceId: savedMetrics.body.savedQuery.sourceId, block: { ref: savedMetrics.body.savedQuery.path },
      trustState: 'review_required',
    });
    // The local analysis and its review tasks are gone; the text answer stays as it was.
    expect(draft.sources.map((source: Json) => source.kind).sort()).toEqual(['block', 'block', 'text']);
    expect(draft.reviewTasks.filter((task: Json) => task.status === 'open').map((task: Json) => task.tileId)).toEqual([textTile]);
    // A draft, never certified by this step.
    for (const saved of [savedMetrics, savedSql]) {
      expect(saved.body.savedQuery.path).toMatch(/^blocks\/_drafts\/|_drafts\//);
      expect(readFileSync(join(app.root, saved.body.savedQuery.path), 'utf-8')).toMatch(/status = "draft"/);
      expect(draft.sources.find((source: Json) => source.id === saved.body.savedQuery.sourceId)).toMatchObject({ trustState: 'review_required' });
    }

    // A text answer has no query: it says so in plain words, and nothing changes.
    const text = await save(textTile);
    expect(text.status).toBe(409);
    expect(text.body.error).toBe('Why Reseller sales rose is text from Ask, with no query of its own, so it can\'t be a saved query. Remove it, or add saved data in its place.');
    expect((await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}`)).body.draft.revision).toBe(draft.revision);

    // Both tiles run from their saved queries; the From Metrics one composes its SQL from the metric.
    app.statements.length = 0;
    const run = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/dashboards/${encodeURIComponent(pageId)}/run`, { fullRun: true });
    expect(run.status, run.text).toBe(200);
    const ran = (tileId: string) => run.body.tiles.find((tile: Json) => tile.tileId === tileId);
    expect(ran(metricsTile), JSON.stringify(ran(metricsTile))).toMatchObject({ status: 'ok' });
    expect(ran(metricsTile).result.rows[0]).toMatchObject({ total_net_sales: 32_890_351.72 });
    expect(ran(sqlTile)).toMatchObject({ status: 'ok' });
    expect(ran(sqlTile).result.rows[0]).toMatchObject({ orders: 812 });
    expect(app.statements.some((sql) => /SUM\(net_sales\)/i.test(sql) && /channel = 'Reseller'/.test(sql))).toBe(true);

    // Nothing local is left to stop it publishing. The text answer is taken off (it has its own review), the page
    // runs once, and the App publishes with both tiles as "Not certified yet".
    const textSource = draft.sources.find((source: Json) => source.kind === 'text');
    const trimmed = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}`, {
      expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash,
      operations: [
        { type: 'remove_tile', pageId, tileId: textTile },
        { type: 'remove_source', sourceId: textSource.id },
        ...draft.reviewTasks.filter((task: Json) => task.tileId === textTile).map((task: Json) => ({ type: 'remove_review_task', taskId: task.id })),
      ],
    }, 'PATCH');
    expect(trimmed.status, trimmed.text).toBe(200);
    draft = trimmed.body.draft;
    const preview = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/dashboards/${encodeURIComponent(pageId)}/run`, { fullRun: true });
    expect(preview.status, preview.text).toBe(200);
    const receipt = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}`, {
      expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash,
      operations: [{ type: 'set_preview_receipt', receipt: { id: preview.body.runId, pageId, revision: draft.revision, snapshotId: preview.body.snapshotId, filterFingerprint: preview.body.filterFingerprint, resultFingerprint: preview.body.resultFingerprint, createdAt: new Date().toISOString() } }],
    }, 'PATCH');
    expect(receipt.status, receipt.text).toBe(200);
    draft = receipt.body.draft;
    const preflight = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/preflight`, { expectedRevision: draft.revision, proposalHash: draft.proposalHash });
    expect(preflight.status, preflight.text).toBe(200);
    draft = preflight.body.draft;
    const published = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/publish-to-project`, { expectedRevision: draft.revision, proposalHash: draft.proposalHash });
    expect(published.status, published.text).toBe(201);
    const appFile = JSON.parse(readFileSync(join(app.root, 'apps', draft.appId, 'dql.app.json'), 'utf-8'));
    expect(appFile.tileTrust).toEqual({ certified: 0, total: 2 });
  }, 90_000);

  it('says why, in plain words, when the local analysis changed on this machine', async () => {
    const app = await start();
    let draft = await newApp(app);
    const pageId = draft.pages[0].id as string;
    const result = addAskResultToAppBuildDraft(app.root, draft.id, { expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash, pageId, title: 'Reseller net sales in 2024', question: 'q', answer: 'a', dqlSource: FROM_METRICS });
    draft = result.draft;
    const ref = draft.pages[0].layout.items[0].draftAnalysis.ref as string;
    writeFileSync(join(app.root, '.dql', 'local', 'app-builds', draft.id, ref), FROM_METRICS.replace('2024-01-01', '2023-01-01'));
    const refused = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/local-analysis/save-as-saved-query`, {
      pageId, tileId: result.tileId, expectedRevision: draft.revision, expectedProposalHash: draft.proposalHash,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('Reseller net sales in 2024\'s query changed on this machine since it was added, so ZLens won\'t save it as it is now. Add the answer from Ask again.');
    const listed = await app.call(`/api/app-builds/${encodeURIComponent(draft.id)}/source-candidates?limit=100`);
    expect((listed.body.items as Json[]).some((item) => /_drafts\//.test(item.sourcePath))).toBe(false);
  }, 60_000);
});
