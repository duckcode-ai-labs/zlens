import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireActiveKnowledgeSnapshot,
  appStudioDraftPath,
  createAppBuildHandoffDraft,
  ensureAgentProjectReady,
  matchAppSourceCatalogRecords,
  matchAppBlockSourceRefs,
  MetadataCatalog,
  queryAppSourceCatalog,
  rankAppSourcesByTrust,
  registerAppSourceRecordDecorator,
  resolveAppSourceCatalogRecords,
  retrieveMetadataSnapshotCandidates,
  shortlistAppSources,
} from './index.js';
import type { AppSourceCatalogRecord } from './index.js';
import { isAppOnlySemanticDatasetSource } from './metadata/catalog.js';
import { blockCompanionRelativePath, certifiedSourceSha256, renderTableDatasetBlock } from '@zlens/core';

describe('AppSourceCatalogService', () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'dql-app-source-catalog-'));
    writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ name: 'app-source-test' }));
    mkdirSync(join(projectRoot, 'domains', 'sales', 'blocks'), { recursive: true });
    mkdirSync(join(projectRoot, 'domains', 'customer', 'blocks'), { recursive: true });
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'performance.dql'), `block "Performance" {
  domain = "sales"
  status = "certified"
  description = "Revenue trend by order date and region"
  dimensions = ["order_date", "region"]
  allowedFilters = ["order_date", "region"]
  query = """SELECT order_date, region, SUM(revenue) AS revenue FROM orders GROUP BY 1, 2"""
}`);
    writeFileSync(join(projectRoot, 'domains', 'customer', 'blocks', 'performance.dql'), `block "Performance" {
  domain = "customer"
  status = "draft"
  description = "New customer growth by week and segment"
  dimensions = ["week", "customer_segment"]
  allowedFilters = ["week", "customer_segment"]
  query = """SELECT week, customer_segment, COUNT(*) AS customers FROM customers GROUP BY 1, 2"""
}`);
  });

  afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

  it('PRD-007 API-014 keeps duplicate names and discovers drafts without making them governed', async () => {
    await ensureAgentProjectReady(projectRoot);
    const governed = queryAppSourceCatalog(projectRoot, { limit: 1, sourcePolicy: 'governed_only' });

    expect(governed.total).toBe(2);
    expect(governed.items).toHaveLength(1);
    expect(governed.nextCursor).toBeTruthy();
    expect(governed.facets.lifecycles).toMatchObject({ certified: 1, draft: 1 });

    const second = queryAppSourceCatalog(projectRoot, {
      limit: 1,
      cursor: governed.nextCursor,
      sourcePolicy: 'governed_only',
    });
    const all = [...governed.items, ...second.items];
    expect(new Set(all.map((source) => source.sourceId)).size).toBe(2);
    expect(new Set(all.map((source) => source.sourcePath)).size).toBe(2);
    const draft = all.find((source) => source.lifecycle === 'draft');
    expect(draft).toMatchObject({
      trust: 'review_required',
      eligibility: { discoverable: true, localPreview: false, projectPublish: false },
    });

    const reviewLane = queryAppSourceCatalog(projectRoot, {
      query: 'new customer growth',
      sourcePolicy: 'include_review_required',
    });
    expect(reviewLane.items[0]).toMatchObject({ lifecycle: 'draft', eligibility: { localPreview: true, projectPublish: false } });

    const resolved = resolveAppSourceCatalogRecords(projectRoot, all.map((source) => source.sourceId), 'include_review_required');
    expect(resolved.missingSourceIds).toEqual([]);
    expect(resolved.items).toHaveLength(2);

    expect(() => queryAppSourceCatalog(projectRoot, {
      limit: 1,
      cursor: governed.nextCursor,
      sourcePolicy: 'include_review_required',
    })).toThrow(/catalog changed/i);
  });

  it('applies the runtime\'s record decorator to every catalog read, and a failing one changes nothing (D2)', async () => {
    await ensureAgentProjectReady(projectRoot);
    const unregister = registerAppSourceRecordDecorator(projectRoot, (record) => ({ ...record, reasons: [...record.reasons, 'decorated'] }));
    try {
      const page = queryAppSourceCatalog(projectRoot, { sourcePolicy: 'include_review_required' });
      expect(page.items.every((item) => item.reasons.includes('decorated'))).toBe(true);
      const resolved = resolveAppSourceCatalogRecords(projectRoot, page.items.map((item) => item.sourceId), 'include_review_required');
      expect(resolved.items.every((item) => item.reasons.includes('decorated'))).toBe(true);
      expect(matchAppSourceCatalogRecords(projectRoot, { blockNames: ['Performance'] }, 'include_review_required').items[0]!.reasons).toContain('decorated');
    } finally {
      unregister();
    }
    expect(queryAppSourceCatalog(projectRoot, { sourcePolicy: 'include_review_required' }).items.some((item) => item.reasons.includes('decorated'))).toBe(false);
    const removeFailing = registerAppSourceRecordDecorator(projectRoot, () => { throw new Error('boom'); });
    try {
      expect(queryAppSourceCatalog(projectRoot, { sourcePolicy: 'include_review_required' }).items).toHaveLength(2);
    } finally {
      removeFailing();
    }
  });

  it('PRD-007 excludes generated legacy drafts until an explicit reusable tag is present', async () => {
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'legacy-analysis.dql'), `block "Legacy generated analysis" {
  domain = "sales"
  status = "draft"
  source_question = "Why did revenue change?"
  query = """SELECT 1 AS value"""
}`);
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'tagged-legacy-analysis.dql'), `block "Tagged legacy generated analysis" {
  domain = "sales"
  status = "draft"
  tags = ["ai-generated"]
  query = """SELECT 4 AS value"""
}`);
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'manual-semantic-draft.dql'), `block "Manual semantic request draft" {
  domain = "sales"
  status = "draft"
  requested_filters = ["region=West"]
  requested_dimensions = ["month"]
  time_dimension = "order_date"
  granularity = "month"
  limit = 12
  draft_path = "blocks/_drafts/manual-semantic-draft.dql"
  query = """SELECT 5 AS value"""
}`);
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'saved-analysis.dql'), `block "Saved generated analysis" {
  domain = "sales"
  status = "draft"
  tags = ["app-source"]
  source_question = "Why did revenue change?"
  query = """SELECT 2 AS value"""
}`);
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'certified-history.dql'), `block "Certified generated history" {
  domain = "sales"
  status = "certified"
  source_question = "Historical generated provenance"
  query = """SELECT 3 AS value"""
}`);

    await ensureAgentProjectReady(projectRoot);
    const page = queryAppSourceCatalog(projectRoot, {
      sourcePolicy: 'include_review_required',
      limit: 20,
    });
    const names = page.items.map((item) => item.name);

    expect(names).not.toContain('Legacy generated analysis');
    expect(names).not.toContain('Tagged legacy generated analysis');
    expect(names).toContain('Manual semantic request draft');
    expect(names).toContain('Saved generated analysis');
    expect(names).toContain('Certified generated history');
    expect(page.items.find((item) => item.name === 'Saved generated analysis')).toMatchObject({
      lifecycle: 'draft',
      trust: 'review_required',
    });
  });

  it('puts certified sources first in the AI shortlist and never drops data nobody certified (T3)', async () => {
    await ensureAgentProjectReady(projectRoot);
    const shortlist = shortlistAppSources(projectRoot, 'performance customer growth revenue');
    expect(shortlist.items.map((source) => source.lifecycle)).toEqual(['certified', 'draft']);
  });

  // V13 retest: the certified "Warriors Ppg Regular Vs Playoffs 2016" was listed below a plan that called it a gap.
  it('gives the planner a certified source whose name the request names first, however many others match its words', async () => {
    mkdirSync(join(projectRoot, 'domains', 'nba', 'blocks'), { recursive: true });
    for (let index = 1; index <= 14; index += 1) {
      writeFileSync(join(projectRoot, 'domains', 'nba', 'blocks', `scoring-${index}.dql`), `block "Warriors scoring per game draft ${index}" {
  domain = "nba"
  status = "draft"
  description = "Golden State Warriors points scored per game in the regular season and the playoffs, 2016, draft ${index}"
  query = \"\"\"SELECT 1 AS POINTS\"\"\"
}`);
    }
    writeFileSync(join(projectRoot, 'domains', 'nba', 'blocks', 'ppg.dql'), `block "warriors_ppg_regular_vs_playoffs_2016" {
  domain = "nba"
  status = "certified"
  description = "Warriors PPG 2016"
  query = \"\"\"SELECT 'Playoffs' AS GAME_TYPE, 119.3 AS POINTS_PER_GAME\"\"\"
}`);
    await ensureAgentProjectReady(projectRoot);
    const request = 'Compare how the Golden State Warriors scored per game in the 2016 regular season and in the 2016 playoffs';
    const shortlist = shortlistAppSources(projectRoot, request, { sourcePolicy: 'include_review_required', domains: ['nba'] });
    expect(shortlist.items).toHaveLength(12);
    expect(shortlist.items[0]).toMatchObject({ name: 'warriors_ppg_regular_vs_playoffs_2016', trust: 'certified' });
  });

  it('a legacy certified-only caller still sees only certified data', async () => {
    await ensureAgentProjectReady(projectRoot);

    const certifiedOnly = shortlistAppSources(projectRoot, 'performance customer growth revenue', { sourcePolicy: 'governed_only' });
    expect(certifiedOnly.items.length).toBeGreaterThan(0);
    expect(certifiedOnly.items.every((source) => source.trust === 'certified')).toBe(true);
    expect(certifiedOnly.items.map((source) => source.domain)).toEqual(['sales']);

    const reviewAllowed = shortlistAppSources(projectRoot, 'performance customer growth revenue', { sourcePolicy: 'include_review_required' });
    expect(reviewAllowed.items.map((source) => source.lifecycle).sort()).toEqual(['certified', 'draft']);

    // An explicitly required source still resolves; its own policy check is the caller's.
    const draftId = reviewAllowed.items.find((source) => source.lifecycle === 'draft')!.sourceId;
    const required = resolveAppSourceCatalogRecords(projectRoot, [draftId], 'governed_only');
    expect(required.items).toHaveLength(1);
    expect(required.items[0]).toMatchObject({ trust: 'review_required', eligibility: { localPreview: false } });
  });

  it('lets checked data preview under "Only certified data" and never publish until it is certified (design Q1)', async () => {
    const source = renderTableDatasetBlock({
      proposal: {
        name: 'Orders', relation: 'orders', keyCandidates: ['order_id'], key: { column: 'order_id', entity: 'order' },
        fields: [{ name: 'order_id', label: 'Order id', role: 'key', type: 'string' }, { name: 'region', label: 'Region', role: 'dimension', type: 'string' }],
        measures: [{ name: 'order_count', label: 'Order count', aggregation: 'count_distinct', from: 'order_id', format: 'number', include: true, reason: '' }],
      },
      blockName: 'Checked orders', domain: 'sales', owner: 'kranthi@example.test', columnSql: (name) => name,
    }).replace('status = "draft"', 'status = "review"');
    const blockPath = 'domains/sales/blocks/checked-orders.dql';
    writeFileSync(join(projectRoot, blockPath), source);
    const companionPath = blockCompanionRelativePath(projectRoot, blockPath)!;
    mkdirSync(join(projectRoot, companionPath, '..'), { recursive: true });
    const companion = (sha: string) => `name: Checked orders\nreviewStatus: review\ncheck:\n  checkedBy: kranthi@example.test\n  checkedAt: '2026-10-22T09:00:00.000Z'\n  sourceSha256: ${sha}\n  checks:\n    - 'Row key: each row is one order'\n`;
    writeFileSync(join(projectRoot, companionPath), companion(certifiedSourceSha256(source)));
    await ensureAgentProjectReady(projectRoot);

    const page = queryAppSourceCatalog(projectRoot, { query: 'checked orders', sourcePolicy: 'governed_only' });
    const checked = page.items.find((item) => item.name === 'Checked orders');
    expect(checked).toMatchObject({
      lifecycle: 'review',
      trust: 'review_required',
      check: { by: 'kranthi@example.test', at: '2026-10-22T09:00:00.000Z', checks: ['Row key: each row is one order'] },
      eligibility: { localPreview: true, projectPublish: false, reasonCodes: expect.arrayContaining(['CHECKED_NEEDS_CERTIFYING']) },
    });
    // The planner may build with it while the App is edited.
    expect(shortlistAppSources(projectRoot, 'checked orders', { sourcePolicy: 'governed_only' }).items.map((item) => item.name)).toContain('Checked orders');
  });

  it('orders catalog pages and the AI shortlist by trust after relevance', async () => {
    await ensureAgentProjectReady(projectRoot);
    // The draft matches the prompt best, yet a certified source leads the page.
    const page = queryAppSourceCatalog(projectRoot, { query: 'performance', sourcePolicy: 'include_review_required' });
    expect(page.items.map((source) => source.trust)).toEqual(['certified', 'review_required']);
    const shortlist = shortlistAppSources(projectRoot, 'performance', { sourcePolicy: 'include_review_required' });
    expect(shortlist.items.map((source) => source.trust)).toEqual(['certified', 'review_required']);
  });

  it('ranks certified Datasets, then Metrics, then saved queries, then sources that need review', () => {
    const source = (id: string, patch: Partial<AppSourceCatalogRecord>): AppSourceCatalogRecord => ({
      sourceId: id,
      qualifiedIdentity: id,
      sourceRevision: 'r1',
      snapshotId: 's1',
      kind: 'block',
      lifecycle: 'certified',
      trust: 'certified',
      executable: true,
      name: id,
      title: id,
      sourcePath: `${id}.dql`,
      executionRef: `${id}.dql`,
      tags: [],
      capabilities: { measures: [], dimensions: [], outputs: [], filters: [], allowedVisualizations: [], parameters: [] },
      eligibility: { discoverable: true, localPreview: true, projectPublish: true, reasonCodes: [] },
      reasons: [],
      ...patch,
    });
    const dataset = { kind: 'block' } as unknown as NonNullable<AppSourceCatalogRecord['capabilities']['dataset']>;
    const fields = { ...source('x', {}).capabilities, dataset };
    const ranked = rankAppSourcesByTrust([
      source('review-dataset', { trust: 'review_required', lifecycle: 'draft', capabilities: fields }),
      source('saved-query-a', {}),
      source('metrics', { kind: 'semantic' }),
      source('dataset-a', { capabilities: fields }),
      source('review-query', { trust: 'review_required', lifecycle: 'review' }),
      source('saved-query-b', {}),
      source('dataset-b', { capabilities: fields }),
      source('metrics-model', { capabilities: { ...source('x', {}).capabilities, semanticModelId: 'orders' } }),
    ]);
    expect(ranked.map((item) => item.sourceId)).toEqual([
      'dataset-a',
      'dataset-b',
      'metrics',
      'metrics-model',
      'saved-query-a',
      'saved-query-b',
      'review-dataset',
      'review-query',
    ]);
  });

  it('PERF-003 pages and exact-searches a 4,000-source warm index within response budgets', () => {
    const catalog = new MetadataCatalog(join(projectRoot, '.dql', 'cache', 'app-scale.sqlite'));
    try {
      const objects = Array.from({ length: 4_000 }, (_, index) => ({
        objectKey: `app:block:sales:${String(index).padStart(4, '0')}`,
        objectType: 'dql_block_source',
        name: `Sales source ${index}`,
        fullName: `sales::block::Sales source ${index}`,
        domain: index % 2 ? 'sales' : 'customer',
        owner: 'analytics',
        status: index % 3 ? 'draft' : 'certified',
        description: index === 3_999 ? 'late-position executive renewal signal' : `bounded App source ${index}`,
        sourcePath: `blocks/scale/source-${index}.dql`,
        payload: { tags: ['scale'], allowedFilters: ['order_date'], dimensions: ['region'] },
      }));
      catalog.rebuild({
        projectRoot,
        manifest: { generatedAt: '2026-08-10T00:00:00.000Z' } as never,
        objects,
        edges: [], diagnostics: [], compileConflicts: [],
        fingerprint: 'scale-4000', generatedAt: '2026-08-10T00:00:00.000Z',
      });

      const started = performance.now();
      const page = catalog.queryObjectsPage({
        query: 'late-position executive renewal signal',
        objectTypes: ['dql_block_source'],
        limit: 50,
      });
      const elapsed = performance.now() - started;
      expect(page.total).toBe(1);
      expect(page.items[0]?.objectKey).toBe('app:block:sales:3999');
      expect(page.items).toHaveLength(1);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(500_000);
      expect(elapsed).toBeLessThan(500);
      const exactStarted = performance.now();
      const exact = catalog.getObjectsByKeys(['app:block:sales:3999']);
      const exactElapsed = performance.now() - exactStarted;
      expect(exact[0]?.sourcePath).toBe('blocks/scale/source-3999.dql');
      expect(exactElapsed).toBeLessThan(100);
    } finally {
      catalog.close();
    }
  });

  it('D9 matches the blocks an Ask or MCP build named, certified first, and reports names it cannot find', async () => {
    await ensureAgentProjectReady(projectRoot);
    const matched = matchAppSourceCatalogRecords(projectRoot, { blockNames: ['performance', 'No Such Block'] }, 'include_review_required');
    expect(matched.items).toHaveLength(1);
    expect(matched.items[0]).toMatchObject({ name: 'Performance', domain: 'sales', trust: 'certified' });
    expect(matched.unmatched).toEqual(['No Such Block']);
  });

  it('F07 finds the current record behind a published saved-query reference: by source id, block name or file path', async () => {
    await ensureAgentProjectReady(projectRoot);
    const byName = matchAppBlockSourceRefs(projectRoot, ['performance'], 'include_review_required').get('performance');
    expect(byName).toMatchObject({ name: 'Performance', kind: 'block', trust: 'certified' });
    const matched = matchAppBlockSourceRefs(projectRoot, [byName!.sourceId, `./${byName!.sourcePath}`, 'No Such Block'], 'include_review_required');
    expect(matched.get(byName!.sourceId)?.sourceId).toBe(byName!.sourceId);
    expect(matched.get(`./${byName!.sourcePath}`)?.sourceId).toBe(byName!.sourceId);
    expect(matched.has('No Such Block')).toBe(false);
    expect(matchAppBlockSourceRefs(projectRoot, [], 'include_review_required').size).toBe(0);
  });

  it('D9 makes an AI App draft with the picked data, certified first, and its gaps — no per-App data rule (T3)', async () => {
    await ensureAgentProjectReady(projectRoot);
    const all = queryAppSourceCatalog(projectRoot, { sourcePolicy: 'include_review_required' }).items;
    const certified = all.filter((source) => source.trust === 'certified');
    const draft = createAppBuildHandoffDraft({
      goal: 'Sales performance for leadership',
      domain: 'sales',
      sources: all,
      gaps: [{ question: 'Why is churn rising?' }, { question: 'why is churn rising?' }],
    });
    expect(draft).toMatchObject({
      appId: 'sales-performance-for-leadership',
      authoringMode: 'ai',
      frame: expect.objectContaining({ goal: 'Sales performance for leadership' }),
    });
    expect(draft).not.toHaveProperty('sourcePolicy');
    // Every picked source is kept, certified ones first.
    expect(draft.sources).toHaveLength(all.length);
    expect(draft.sources.slice(0, certified.length).map((source) => source.id)).toEqual(certified.map((source) => source.sourceId));
    expect(draft.pages).toHaveLength(1);
    expect(draft.pages[0]).toMatchObject({ metadata: expect.objectContaining({ domain: 'sales' }), layout: expect.objectContaining({ items: [] }) });
    expect(draft.requirements.map((requirement) => requirement.question)).toEqual(['Why is churn rising?']);
    expect(draft.coverage).toEqual([expect.objectContaining({ status: 'gap', sourceIds: [] })]);
    expect(appStudioDraftPath(draft.id)).toBe(`/?appDraft=${draft.id}`);

    const withReview = createAppBuildHandoffDraft({ goal: 'Sales and customers', sources: all, sourcePolicy: 'include_review_required' });
    expect(withReview.sources).toHaveLength(all.length);
    expect(withReview.sources.find((source) => source.trustState === 'review_required')).toMatchObject({ reviewStatus: 'required' });
  });

  it('run 26 F1 lists a saved query built from Metrics (no SQL of its own) as a saved query, and keeps it out of Ask\'s evidence', async () => {
    mkdirSync(join(projectRoot, 'semantic-layer', 'cubes'), { recursive: true });
    mkdirSync(join(projectRoot, 'semantic-layer', 'metrics'), { recursive: true });
    writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ name: 'app-source-test', semanticLayer: { provider: 'dql', path: 'semantic-layer' } }));
    writeFileSync(join(projectRoot, 'semantic-layer', 'cubes', 'sales_lines.yaml'), [
      'name: sales_lines', 'table: erp.sales_lines', 'sql: SELECT * FROM erp.sales_lines',
      'measures:', '  - { name: total_net_sales, sql: SUM(net_sales), type: sum, aggregation: sum, agg_time_dimension: order_date }',
      'dimensions:', '  - { name: channel, sql: channel, type: string }',
      'time_dimensions:', '  - { name: order_date, sql: order_date, granularities: [day, month, year], primary_time: true }', '',
    ].join('\n'));
    writeFileSync(join(projectRoot, 'semantic-layer', 'metrics', 'sales.yaml'), [
      'metrics:',
      '  - { name: total_net_sales, cube: sales_lines, table: erp.sales_lines, sql: SUM(net_sales), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: total_net_sales }, agg_time_dimension: order_date }', '',
    ].join('\n'));
    // What Ask saves from a From Metrics answer, certified: metrics, a filter and a period, no SQL.
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'reseller-net-sales.dql'), `block "Reseller net sales in 2024" {
  domain = "sales"
  type = "semantic"
  status = "certified"
  owner = "DATA_LEAD"
  description = "Total net sales for the Reseller channel in 2024."
  metrics = ["total_net_sales"]
  dimensions = []
  requested_filters = ["sales_lines.channel=Reseller"]
  params {
    order_date_gte: string = "2024-01-01"
    order_date_lt: string = "2025-01-01"
  }
}`);
    // A semantic block that names no metric is still not data for an App.
    writeFileSync(join(projectRoot, 'domains', 'sales', 'blocks', 'no-metric.dql'), `block "Channels only" {
  domain = "sales"
  type = "semantic"
  status = "certified"
  owner = "DATA_LEAD"
  dimensions = ["sales_lines.channel"]
}`);
    await ensureAgentProjectReady(projectRoot);

    const listed = queryAppSourceCatalog(projectRoot, { sourcePolicy: 'include_review_required', limit: 100 }).items;
    const saved = listed.find((item) => item.name === 'Reseller net sales in 2024');
    expect(saved).toMatchObject({
      kind: 'block',
      trust: 'certified',
      lifecycle: 'certified',
      sourcePath: 'domains/sales/blocks/reseller-net-sales.dql',
      executable: true,
      capabilities: expect.objectContaining({ measures: ['total_net_sales'] }),
      eligibility: { discoverable: true, localPreview: true, projectPublish: true, reasonCodes: [] },
    });
    expect(saved!.capabilities.dataset).toBeUndefined();
    expect(saved!.capabilities.semanticModelId).toBeUndefined();
    expect(listed.some((item) => item.name === 'Channels only')).toBe(false);
    // Found by its own words, and by id, name and path like any saved query.
    expect(queryAppSourceCatalog(projectRoot, { query: 'Reseller', sourcePolicy: 'include_review_required' }).items.map((item) => item.name)).toContain('Reseller net sales in 2024');
    expect(resolveAppSourceCatalogRecords(projectRoot, [saved!.sourceId], 'governed_only').items[0]?.sourcePath).toBe(saved!.sourcePath);
    expect(matchAppBlockSourceRefs(projectRoot, ['Reseller net sales in 2024'], 'governed_only').get('Reseller net sales in 2024')?.sourceId).toBe(saved!.sourceId);

    // Ask reads it as its `dql_block`: the App source of the same saved query is App-only.
    const lease = acquireActiveKnowledgeSnapshot(projectRoot);
    try {
      const object = lease.catalog.getObjectsByKeys([saved!.sourceId])[0]!;
      expect(isAppOnlySemanticDatasetSource(object)).toBe(true);
      const retrieved = await retrieveMetadataSnapshotCandidates(lease.catalog, { question: 'Reseller net sales in 2024', projectRoot });
      expect(retrieved.selected.some((candidate) => candidate.objectKey === saved!.sourceId)).toBe(false);
      expect(retrieved.selected.some((candidate) => candidate.objectType === 'dql_block' && candidate.name === 'Reseller net sales in 2024')).toBe(true);
    } finally {
      lease.release();
    }
    // A saved query with SQL of its own is still Ask evidence, as before.
    const performance = listed.find((item) => item.name === 'Performance' && item.domain === 'sales')!;
    const again = acquireActiveKnowledgeSnapshot(projectRoot);
    try {
      expect(isAppOnlySemanticDatasetSource(again.catalog.getObjectsByKeys([performance.sourceId])[0]!)).toBe(false);
    } finally {
      again.release();
    }
  });

  it('V18 p8 shortlists the certified queries drafted from the Power BI report a request names, first, with where they came from', async () => {
    const write = (file: string, name: string, sql: string, imported: boolean) => {
      mkdirSync(join(projectRoot, 'blocks', 'revenue'), { recursive: true });
      const blockPath = `blocks/revenue/${file}.dql`;
      writeFileSync(join(projectRoot, blockPath), `block "${name}" {
  domain = "revenue"
  status = "certified"
  owner = "DATA_LEAD"
  description = "${name}"
  query = """${sql}"""
}`);
      if (!imported) return;
      const companion = blockCompanionRelativePath(projectRoot, blockPath)!;
      mkdirSync(join(projectRoot, companion, '..'), { recursive: true });
      writeFileSync(join(projectRoot, companion), `name: ${file}\nblock: ${file}\ndomain: revenue\nimport:\n  importId: imp_1\n  sourceKind: powerbi-project\n  sourcePath: "reports/net-revenue-by-nation-1997.pbix#Page 1"\n`);
    };
    write('net-revenue-by-nation-1997', 'Net revenue by nation, 1997', 'SELECT NATION AS "Nation", SUM(NET_REVENUE) AS "Net revenue" FROM tpch_revenue GROUP BY NATION', true);
    write('total-net-revenue-1997', 'Total net revenue, 1997', 'SELECT SUM(NET_REVENUE) AS "Total net revenue" FROM tpch_revenue', true);
    write('line-items-shipped-1997', 'Line items shipped, 1997', 'SELECT COUNT(*) AS "Line items shipped" FROM tpch_revenue', true);
    // Words that match the request better, but nothing was drafted from the report.
    write('same-numbers', 'Same numbers report', 'SELECT 1 AS same_numbers', false);
    await ensureAgentProjectReady(projectRoot);

    const shortlist = shortlistAppSources(projectRoot, 'the same numbers as the Power BI report', { sourcePolicy: 'governed_only' }).items;
    expect(shortlist.slice(0, 3).map((item) => item.title).sort()).toEqual(['Line items shipped, 1997', 'Net revenue by nation, 1997', 'Total net revenue, 1997']);
    expect(shortlist[0]!.importedFrom).toEqual({ kind: 'powerbi-project', path: 'reports/net-revenue-by-nation-1997.pbix#Page 1', importId: 'imp_1' });
    expect(shortlist.find((item) => item.title === 'Same numbers report')?.importedFrom).toBeUndefined();
  });
});
