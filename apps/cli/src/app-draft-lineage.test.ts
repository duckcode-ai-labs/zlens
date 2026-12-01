import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:http';
import { LineageGraph, queryLineage } from '@zlens/core';
import { appDraftLineageNodeId, withAppDraftLineage } from './app-draft-lineage.js';
import { appDraftsForLineage, createStoredAppBuildDraft, handleAppsApi, writeStoredAppBuildDraft } from './apps-api.js';
import { applyCompanionCertification, buildCertificationReceipt } from './certification-receipt.js';
import { writeMatchRecords } from './report-match/record.js';
import { runComparison } from './report-match/run.js';
import { startLocalServer } from './local-runtime.js';

/**
 * New-user test V18 p8, item 9: the hand-built App "Revenue matching Power BI" (not published) was missed by the
 * Apps card (no drift warning while its page said "2 tiles differ") and by Lineage (not in the query's graph).
 */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const NATION = 'Net revenue by nation, 1997';
const SOURCE = `block "${NATION}" {\n  domain = "revenue"\n  status = "certified"\n  query = """SELECT 'FRANCE' AS "Nation", 1 AS "Net revenue" """\n}\n`;
const BLOCK_PATH = 'blocks/revenue/net-revenue-by-nation-1997.dql';

function project(): { root: string; draftId: string } {
  const root = mkdtempSync(join(tmpdir(), 'zlens-draft-lineage-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), '{}\n');
  mkdirSync(join(root, 'blocks/revenue'), { recursive: true });
  mkdirSync(join(root, 'semantic-layer/blocks/revenue'), { recursive: true });
  writeFileSync(join(root, BLOCK_PATH), SOURCE);
  const receipt = buildCertificationReceipt({ source: SOURCE, certifiedBy: 'maria@acme.com', via: 'block-studio', now: new Date('2026-11-30T20:32:00.000Z') });
  writeFileSync(join(root, 'semantic-layer/blocks/revenue/net-revenue-by-nation-1997.yaml'), applyCompanionCertification(`name: ${NATION}\n`, 'certified', receipt));
  const draft = createStoredAppBuildDraft(root, { name: 'Revenue matching Power BI', goal: 'the same numbers as the Power BI report', authoringMode: 'manual', template: 'blank', domain: 'revenue' });
  const sourceId = 'app:block:revenue:nation';
  const page = draft.pages[0]!;
  writeStoredAppBuildDraft(root, {
    ...draft,
    sources: [{ id: sourceId, kind: 'certified_block', sourceRef: BLOCK_PATH, sourcePath: BLOCK_PATH, trustState: 'certified', reviewStatus: 'not_required' } as never],
    pages: [{
      ...page,
      layout: {
        ...page.layout,
        items: [
          { i: 'nation-table', x: 0, y: 0, w: 6, h: 4, sourceId, block: { ref: BLOCK_PATH }, viz: { type: 'table' }, title: NATION },
          { i: 'nation-bar', x: 6, y: 0, w: 6, h: 4, sourceId, block: { ref: BLOCK_PATH }, viz: { type: 'bar' }, title: NATION },
          { i: 'note', x: 0, y: 4, w: 6, h: 2, text: { markdown: '**Net revenue** is before tax.' }, viz: { type: 'text' } },
        ],
      },
    }],
  }, { expectedRevision: draft.revision });
  return { root, draftId: draft.id };
}

async function compare(root: string, text: string, at: string): Promise<void> {
  const outcome = await runComparison({ file: { name: 'powerbi-export.csv', bytes: Buffer.from(text) }, query: NATION }, {
    catalog: { metrics: [], dimensions: [] },
    driver: 'duckdb',
    connection: { driver: 'duckdb' },
    worksheet: () => undefined,
    run: async () => ({ rows: [{ Nation: 'FRANCE', 'Net revenue': 1 }], truncated: false }),
    savedQuery: async (name) => ({ name, sql: `SELECT 'FRANCE' AS "Nation", 1 AS "Net revenue"` }),
    now: new Date(at),
  });
  writeMatchRecords(root, outcome, { comparedBy: 'maria@acme.com', via: 'screen' });
}

async function listDrafts(root: string): Promise<Array<{ id: string; differingSinceCertified?: number }>> {
  const req = Readable.from([Buffer.from('{}', 'utf-8')]) as IncomingMessage;
  req.method = 'GET';
  let body = '';
  const res = { writeHead() { return this; }, end(chunk?: string) { body += chunk ?? ''; return this; } } as unknown as ServerResponse;
  const url = new URL('http://local.test/api/app-builds');
  await handleAppsApi({ req, res, url, path: url.pathname, projectRoot: root });
  return (JSON.parse(body) as { drafts: Array<{ id: string; differingSinceCertified?: number }> }).drafts;
}

describe('an App not published yet, on its Apps card', () => {
  it('counts its tiles that differ from their old report, from the receipts the published cards read', async () => {
    const { root, draftId } = project();
    expect((await listDrafts(root)).find((draft) => draft.id === draftId)?.differingSinceCertified).toBeUndefined();
    await compare(root, 'Nation,Net revenue\nFRANCE,2\n', '2026-11-30T20:38:00.000Z');
    // Both tiles read the query that differs; the text tile reads nothing.
    expect((await listDrafts(root)).find((draft) => draft.id === draftId)?.differingSinceCertified).toBe(2);
  });
});

describe('an App not published yet, in Lineage', () => {
  it('is an App node fed by the saved queries its tiles read', () => {
    const { root, draftId } = project();
    expect(appDraftsForLineage(root)).toEqual([expect.objectContaining({ id: draftId, name: 'Revenue matching Power BI', blockPaths: [BLOCK_PATH] })]);
    const graph = LineageGraph.fromJSON({
      nodes: [{ id: `block:${NATION}`, type: 'block', name: NATION, metadata: { filePath: BLOCK_PATH } }],
      edges: [],
    });
    const withDraft = withAppDraftLineage(graph, appDraftsForLineage(root));
    expect(withDraft.getNode(appDraftLineageNodeId(draftId))).toMatchObject({ type: 'app', name: 'Revenue matching Power BI', status: 'draft', metadata: { published: false } });
    expect(withDraft.toJSON().edges).toEqual([{ source: `block:${NATION}`, target: appDraftLineageNodeId(draftId), type: 'contains' }]);
    // The compiled graph is shared and cached: it never changes.
    expect(graph.getNode(appDraftLineageNodeId(draftId))).toBeUndefined();
  });

  // V18 p9: traced from the query, an edge ran from the App not published yet into the published App. It was the
  // revenue domain's edge to the published App, drawn behind the other App's node.
  it('is only ever a target of the queries its tiles read, never joined to another App', () => {
    const { root, draftId } = project();
    const published = 'app:net-revenue-by-nation-1997';
    const graph = LineageGraph.fromJSON({
      nodes: [
        { id: 'domain:revenue', type: 'domain', name: 'revenue', domain: 'revenue' },
        { id: 'table:LINEITEM', type: 'source_table', name: 'LINEITEM' },
        { id: `block:${NATION}`, type: 'block', name: NATION, domain: 'revenue', metadata: { filePath: BLOCK_PATH } },
        { id: 'dashboard:net-revenue-by-nation-1997', type: 'dashboard', name: 'net-revenue-by-nation-1997' },
        { id: published, type: 'app', name: 'Net revenue by nation 1997', domain: 'revenue' },
      ],
      edges: [
        { source: 'table:LINEITEM', target: `block:${NATION}`, type: 'reads_from' },
        { source: 'domain:revenue', target: `block:${NATION}`, type: 'contains' },
        { source: `block:${NATION}`, target: 'dashboard:net-revenue-by-nation-1997', type: 'contains' },
        { source: 'dashboard:net-revenue-by-nation-1997', target: published, type: 'contains' },
        { source: 'domain:revenue', target: published, type: 'contains' },
      ],
    });
    const draftNode = appDraftLineageNodeId(draftId);
    const traced = queryLineage(withAppDraftLineage(graph, appDraftsForLineage(root)), { focus: `block:${NATION}`, upstreamDepth: 12, downstreamDepth: 12 }).graph;
    expect(traced.nodes.map((node) => node.id)).toEqual(expect.arrayContaining([draftNode, published, 'domain:revenue']));
    const apps = new Set(traced.nodes.filter((node) => node.type === 'app').map((node) => node.id));
    // No edge leaves an App, so none runs from one App to the other.
    expect(traced.edges.filter((edge) => apps.has(edge.source))).toEqual([]);
    expect(traced.edges.filter((edge) => edge.target === draftNode).map((edge) => edge.source)).toEqual([`block:${NATION}`]);
    expect(traced.edges.filter((edge) => edge.target === published).map((edge) => edge.source)).toEqual(['dashboard:net-revenue-by-nation-1997']);
  });

  it('is in the query\'s graph from the Lineage API', async () => {
    const { root, draftId } = project();
    let server: Server | undefined;
    try {
      const port = await startLocalServer({
        rootDir: root,
        projectRoot: root,
        executor: { executeQuery: async () => ({ columns: [], rows: [], rowCount: 0 }) } as never,
        connection: { driver: 'file' },
        preferredPort: 0,
        captureServer: (created) => { server = created; },
      });
      const full = await (await fetch(`http://127.0.0.1:${port}/api/lineage`)).json() as { nodes: Array<{ id: string; type: string }> };
      expect(full.nodes.filter((node) => node.type === 'app').map((node) => node.id)).toContain(appDraftLineageNodeId(draftId));
      const scoped = await (await fetch(`http://127.0.0.1:${port}/api/lineage/query?focus=${encodeURIComponent(`block:${NATION}`)}&upstreamDepth=12&downstreamDepth=12`)).json() as { graph: { nodes: Array<{ id: string }> } };
      expect(scoped.graph.nodes.map((node) => node.id)).toContain(appDraftLineageNodeId(draftId));
    } finally {
      await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
    }
  });
});
