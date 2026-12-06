import { describe, expect, it } from 'vitest';
import type { DatasetDescriptor } from '../datasets/descriptor.js';
import { discoverDatasetJoins, withDatasetJoins, type RelatedRelationshipEdge } from '../datasets/related-fields.js';
import { appTileTrustFor, appTrustAnswer, appsPublishSettings, appsPublishSettingsProblems, isTrustReminderTask, isTrustReminderTaskId, notCertifiedTiles, publishReadyLine, publishedTileTrustText, readersWillSeeText, requireCertifiedToPublishMessage, type AppTrustPageLike, type AppTrustSourceLike } from './app-trust.js';
import { certifiedByLabel, certifierDisplayName, readerTileTrust } from './reader-trust.js';
import { validateTileQuery } from './tile-query.js';
import { savedQueryKeepsFirstRows, savedQueryResultDescriptor } from '../datasets/result-fields.js';

const base: DatasetDescriptor = {
  version: 1,
  id: 'app:block:shop:orders',
  kind: 'block',
  sourceRevision: 'sha256:orders',
  snapshotId: 'target-required',
  contractRef: { kind: 'block_source', id: 'shop::block::Orders', fingerprint: 'sha256:contract' },
  binding: { sourceQualifiedId: 'shop::block::Orders', sourceRevision: 'sha256:orders', contractFingerprint: 'sha256:contract', state: 'target_required' },
  label: 'Orders',
  lifecycle: 'certified',
  trust: 'certified',
  grain: { entityIds: ['order'], keyFields: ['order_id'], keyEvidence: 'proof.orders' },
  fields: [
    { kind: 'physical', name: 'order_id', qualifiedId: 'orders::order_id', type: 'string', role: 'key', status: 'approved' },
    { kind: 'physical', name: 'customer_id', qualifiedId: 'orders::customer_id', type: 'string', role: 'dimension', status: 'approved' },
    { kind: 'physical', name: 'ordered_at', qualifiedId: 'orders::ordered_at', type: 'timestamp', role: 'time', status: 'approved' },
    { kind: 'physical', name: 'order_total', qualifiedId: 'orders::order_total', type: 'number', role: 'attribute', status: 'approved' },
    {
      kind: 'measure', name: 'order_total', qualifiedId: 'orders::m::order_total', aggregation: 'sum', from: 'order_total', dependsOn: ['order_total'],
      additivity: { entities: 'additive', time: 'additive' }, allowedAggs: ['sum'], status: 'approved',
    },
  ],
  operations: ['filter', 'group', 'trend', 'rank', 'detail'],
  execution: { route: 'certified' },
};

// The Customer join was drafted (not certified yet), as in the dbt sample.
const edges: RelatedRelationshipEdge[] = [
  { id: 'proposal_1:op_1', origin: 'drafted', fromRelation: 'main.orders', toRelation: 'main.customers', fromTable: 'orders', toTable: 'customers', keys: [{ from: 'customer_id', to: 'customer_id' }], cardinality: 'many_to_one', certified: false, evidence: { current: true, toUnique: true } },
];
const columns: Record<string, Array<{ name: string; type?: string }>> = {
  'main.customers': [{ name: 'customer_id', type: 'VARCHAR' }, { name: 'customer_name', type: 'VARCHAR' }],
};
const ordersDescriptor = withDatasetJoins(base, discoverDatasetJoins({ descriptor: base, baseRelation: 'main.orders', edges, columnsOf: (relation) => columns[relation] }));
const certifiedJoins = { ...ordersDescriptor, joins: ordersDescriptor.joins!.map((join) => ({ ...join, trust: 'certified' as const })) };

const certifiedOrders: AppTrustSourceLike = { id: 'orders', kind: 'block', lifecycle: 'certified', trustState: 'certified', reviewStatus: 'not_required', capabilities: { dataset: ordersDescriptor } };
const beverage: AppTrustSourceLike = { id: 'beverage', kind: 'certified_block', trustState: 'certified', reviewStatus: 'not_required', certification: { by: 'analytics@jaffle.shop', at: '2026-10-16T12:00:00Z' } };

const customerFilter = { id: 'customer__customer_name', label: 'Customer Name', datasetBindings: { orders_ds: { field: 'customer__customer_name' } } };

/** The reviewer's App: a KPI and a trend the Customer filter reaches, a Top 10 customers, and a certified saved query. */
function salesPage(filters: AppTrustPageLike['filters'] = [customerFilter]): AppTrustPageLike {
  return {
    id: 'overview',
    metadata: { title: 'Overview' },
    datasets: [{ id: 'orders_ds', sourceId: 'orders', sourceRevision: 'sha256:orders' }],
    filters,
    layout: {
      items: [
        { i: 'kpi', title: 'Order total', sourceId: 'orders', sourceRevision: 'sha256:orders', query: { dimensions: [] } },
        { i: 'trend', title: 'By month', sourceId: 'orders', sourceRevision: 'sha256:orders', query: { dimensions: [{ field: 'ordered_at' }] } },
        { i: 'top', title: 'Top 10 customers', sourceId: 'orders', sourceRevision: 'sha256:orders', query: { dimensions: [{ field: 'customer__customer_name' }] } },
        { i: 'bev', title: 'Beverage revenue', sourceId: 'beverage', block: { blockId: 'beverage_revenue_by_product' } },
        { i: 'note', text: { markdown: 'Notes' } },
      ],
    },
  };
}

const sources = (overrides: Record<string, AppTrustSourceLike> = {}) => {
  const all: Record<string, AppTrustSourceLike> = { orders: certifiedOrders, beverage, ...overrides };
  return (id: string) => all[id];
};

describe('one trust answer for an App (B6)', () => {
  it('counts every tile the Customer join reaches — its own field, or a filter mapped to it — as Needs review', () => {
    const answer = appTrustAnswer({ pages: [salesPage()], sourceFor: sources() });
    expect(answer.total).toBe(4);
    expect(answer.certified).toBe(1);
    expect(answer.needsReview).toBe(3);
    expect(answer.allCertified).toBe(false);
    expect(answer.label).toBe('1 of 4 tiles certified');
    expect(answer.tiles.map((tile) => [tile.tileId, tile.trust.state])).toEqual([
      ['kpi', 'review'], ['trend', 'review'], ['top', 'review'], ['bev', 'certified'],
    ]);
    expect(appTileTrustFor(answer, 'overview', 'kpi')?.joinReview?.filterIds).toEqual(['customer__customer_name']);
    expect(appTileTrustFor(answer, 'overview', 'top')?.joinReview?.relatedFields).toEqual(['customer__customer_name']);
    // The saved query keeps who certified it.
    expect(appTileTrustFor(answer, 'overview', 'bev')?.trust.byline).toBe('Certified by Analytics (jaffle.shop) · 16 Oct');
    expect(appTileTrustFor(answer, 'overview', 'note')).toBeUndefined();
  });

  it('does not depend on the reader’s filter value: the page decides it, not the value picked', () => {
    const unpicked = appTrustAnswer({ pages: [salesPage()], sourceFor: sources() });
    const picked = appTrustAnswer({ pages: [salesPage([{ ...customerFilter, defaultValue: 'Seth Atkinson' } as typeof customerFilter])], sourceFor: sources() });
    expect(picked.label).toBe(unpicked.label);
    expect(picked.tiles.map((tile) => tile.trust.state)).toEqual(unpicked.tiles.map((tile) => tile.trust.state));
    // The run of a tile carries the same joins, so the reader's label agrees with the page's.
    const kpiRun = { status: 'ok', tileType: 'dataset', dataset: { trust: 'certified', joins: [{ trust: 'review_required' }] } };
    expect(readerTileTrust({ query: { dimensions: [] } }, kpiRun)?.state).toBe(appTileTrustFor(unpicked, 'overview', 'kpi')?.trust.state);
    // Without the filter, the KPI and the trend read only their own certified fields.
    const unfiltered = appTrustAnswer({ pages: [salesPage([])], sourceFor: sources() });
    expect(unfiltered.label).toBe('3 of 4 tiles certified');
  });

  it('an old App\'s data rule is read and ignored: the same tiles, the same count (T3)', () => {
    const plain = appTrustAnswer({ pages: [salesPage()], sourceFor: sources() });
    for (const sourcePolicy of ['governed_only', 'include_review_required']) {
      const old = appTrustAnswer({ pages: [salesPage()], sourceFor: sources(), sourcePolicy });
      expect(old).toEqual(plain);
    }
    expect(plain.notCertified).toBe(3);
    expect(plain.label).toBe('1 of 4 tiles certified');
    expect(publishReadyLine(plain)).toEqual({ detail: '1 of 4 tiles certified', allPassed: false });
    expect(readersWillSeeText(plain.notCertified)).toBe('Readers will see \u2018Not certified yet\u2019 on 3 tiles.');
    expect(readersWillSeeText(1)).toBe('Readers will see \u2018Not certified yet\u2019 on 1 tile.');
    expect(notCertifiedTiles(plain).map((tile) => tile.tileId)).toEqual(plain.tiles.filter((tile) => tile.trust.state !== 'certified').map((tile) => tile.tileId));
  });

  it('reads apps.requireCertifiedToPublish from the project config: off unless exactly true (T3)', () => {
    expect(appsPublishSettings(undefined)).toEqual({ requireCertifiedToPublish: false });
    expect(appsPublishSettings({ apps: { datasets: true } })).toEqual({ requireCertifiedToPublish: false });
    expect(appsPublishSettings({ apps: { requireCertifiedToPublish: 'yes' } })).toEqual({ requireCertifiedToPublish: false });
    expect(appsPublishSettings({ apps: { requireCertifiedToPublish: true } })).toEqual({ requireCertifiedToPublish: true });
    expect(appsPublishSettingsProblems({ apps: { requireCertifiedToPublish: 'yes' } })).toEqual(['apps.requireCertifiedToPublish must be true or false.']);
    expect(appsPublishSettingsProblems({ apps: { requireCertifiedToPublish: false } })).toEqual([]);
    expect(appsPublishSettingsProblems({})).toEqual([]);
    const message = requireCertifiedToPublishMessage([{ tileId: 'kpi', tileTitle: 'Revenue' }, { tileId: 'trend' }]);
    expect(message).toBe('APP_BUILD_REQUIRES_CERTIFIED: This project requires every tile to be certified before an App is published. Not certified yet: Revenue, trend.');
    expect(isTrustReminderTaskId('review-source-abc')).toBe(true);
    expect(isTrustReminderTaskId('task-1')).toBe(false);
  });

  it('an Ask answer saved as a saved query is a reminder, never a publish blocker; App-local analysis still is (T3, Snowflake test 1 B12)', () => {
    const sources = [
      { id: 'ask-saved-query', kind: 'block' },
      { id: 'certified-query', kind: 'certified_block' },
      { id: 'local-analysis', kind: 'review_dql' },
    ];
    const task = (sourceId?: string) => ({ id: 'review-ask-abc', sourceId });
    expect(isTrustReminderTask(task('ask-saved-query'), sources)).toBe(true);
    expect(isTrustReminderTask(task('certified-query'), sources)).toBe(true);
    expect(isTrustReminderTask(task('local-analysis'), sources)).toBe(false);
    expect(isTrustReminderTask(task('missing'), sources)).toBe(false);
    expect(isTrustReminderTask(task(), sources)).toBe(false);
    expect(isTrustReminderTask({ id: 'review-source-abc' }, [])).toBe(true);
    expect(isTrustReminderTask({ id: 'task-1', sourceId: 'ask-saved-query' }, sources)).toBe(false);
  });

  it('says all data certified only when every tile, joins included, is certified', () => {
    const answer = appTrustAnswer({ pages: [salesPage()], sourceFor: sources({ orders: { ...certifiedOrders, capabilities: { dataset: certifiedJoins } } }) });
    expect(answer.allCertified).toBe(true);
    expect(answer.label).toBe('All tiles certified');
    expect(publishReadyLine(answer)).toEqual({ detail: 'Every check passed.', allPassed: true });
    // A settled run that found the join certified since counts as current evidence.
    const ran = appTrustAnswer({ pages: [salesPage()], sourceFor: sources(), joinTrust: () => 'certified' });
    expect(ran.allCertified).toBe(true);
  });

  it('a calculation is certified when its inputs are; a source nobody certified reads Not certified yet (T2)', () => {
    const page = salesPage([]);
    const calc: AppTrustPageLike = { ...page, layout: { items: [{ i: 'aov', title: 'AOV', sourceId: 'orders', query: { dimensions: [], calculations: [{ expr: { op: 'div' } }] } }] } };
    const calculated = appTrustAnswer({ pages: [calc], sourceFor: sources({ orders: { ...certifiedOrders, capabilities: { dataset: certifiedJoins } } }) });
    expect(calculated.tiles[0]!.trust.state).toBe('certified');
    expect(calculated.allCertified).toBe(true);
    expect(calculated.label).toBe('All tiles certified');
    const uncertifiedInput = appTrustAnswer({ pages: [calc], sourceFor: sources({ orders: { ...certifiedOrders, lifecycle: 'review', trustState: 'review_required' } }) });
    expect(uncertifiedInput.tiles[0]!.trust.label).toBe('Not certified yet');
    const checked = appTrustAnswer({ pages: [page], sourceFor: sources({ orders: { ...certifiedOrders, lifecycle: 'review', trustState: 'review_required', checked: true } }) });
    expect(checked.tiles.find((tile) => tile.tileId === 'kpi')!.trust.label).toBe('Not certified yet');
    expect(checked.certified).toBe(1);
  });

  it('every page counts, and the stored counts read back the same words', () => {
    const answer = appTrustAnswer({ pages: [salesPage(), { ...salesPage([]), id: 'detail' }], sourceFor: sources() });
    expect(answer.total).toBe(8);
    expect(answer.certified).toBe(4);
    expect(publishedTileTrustText({ certified: answer.certified, total: answer.total })).toBe(answer.text);
    expect(publishedTileTrustText({ certified: 4, total: 4 })).toBe('All tiles certified');
  });
});

describe('a certifier is named as themselves', () => {
  it('a team mailbox keeps its domain; a person reads by name', () => {
    expect(certifierDisplayName('analytics@jaffle.shop')).toBe('Analytics (jaffle.shop)');
    expect(certifierDisplayName('kranthi@acme.com')).toBe('Kranthi');
    expect(certifierDisplayName('232610070+duckcode-ai@users.noreply.github.com')).toBe('Duckcode Ai');
    expect(certifiedByLabel({ by: 'analytics@jaffle.shop', at: '2026-10-16T12:00:00Z' }, new Date('2026-10-22T00:00:00Z'))).toBe('Certified by Analytics (jaffle.shop) · 16 Oct');
    // Only the server's comparison with the viewer's own identity makes it "you".
    expect(certifiedByLabel({ by: 'analytics@jaffle.shop', at: '2026-10-16T12:00:00Z', byYou: true }, new Date('2026-10-22T00:00:00Z'))).toBe('Certified by you · 16 Oct');
  });
});

describe('a join that changed since it was certified (T4)', () => {
  it('keeps the date on the join and says so on every tile that uses it', () => {
    const changed: RelatedRelationshipEdge[] = [{ ...edges[0]!, origin: 'model', id: 'shop::relationship::orders_to_customers', certified: false, previousCertification: { at: '2026-10-22T09:00:00.000Z', by: 'maria@example.test' } }];
    const descriptor = withDatasetJoins(base, discoverDatasetJoins({ descriptor: base, baseRelation: 'main.orders', edges: changed, columnsOf: (relation) => columns[relation] }));
    expect(descriptor.joins?.[0]).toMatchObject({ trust: 'review_required', changedSinceCertified: { at: '2026-10-22T09:00:00.000Z', by: 'maria@example.test' } });
    const answer = appTrustAnswer({ pages: [salesPage()], sourceFor: sources({ orders: { ...certifiedOrders, capabilities: { dataset: descriptor } } }) });
    expect(appTileTrustFor(answer, 'overview', 'top')?.trust).toMatchObject({ state: 'review', detail: expect.stringMatching(/^Uses a join that changed since it was certified on 22 Oct/) });
    // Certified now: the date is not carried, and nothing reads "changed".
    const current = withDatasetJoins(base, discoverDatasetJoins({ descriptor: base, baseRelation: 'main.orders', edges: [{ ...changed[0]!, certified: true }], columnsOf: (relation) => columns[relation] }));
    expect(current.joins?.[0]?.changedSinceCertified).toBeUndefined();
    // A join nobody ever certified keeps the plain sentence.
    expect(appTileTrustFor(appTrustAnswer({ pages: [salesPage()], sourceFor: sources() }), 'overview', 'top')?.trust.detail).toBe('Uses a join nobody has certified.');
  });

  it('a source that changed since it was certified says when, not "nobody"', () => {
    const changedSource: AppTrustSourceLike = { id: 'beverage', kind: 'block', lifecycle: 'review', trustState: 'review_required', reviewStatus: 'required', certification: { by: 'maria@example.test', at: '2026-10-22T09:00:00.000Z' } };
    const answer = appTrustAnswer({ pages: [salesPage([])], sourceFor: sources({ beverage: changedSource }) });
    expect(appTileTrustFor(answer, 'overview', 'bev')?.trust).toMatchObject({ state: 'review', detail: expect.stringMatching(/^Changed since it was certified on 22 Oct/) });
  });
});

describe('a tile over a saved query result: the editor says what the page says (V8 B5)', () => {
  const resultSource = (sql: string, groupBy: string[], columns: Array<{ name: string; type: string }>): AppTrustSourceLike => ({
    id: 'saved',
    kind: 'block',
    lifecycle: 'certified',
    trustState: 'certified',
    reviewStatus: 'not_required',
    certification: { by: 'maria@example.test', at: '2026-11-10T09:00:00.000Z' },
    capabilities: {
      dataset: savedQueryResultDescriptor({
        sourceId: 'saved',
        sourceRevision: 'sha256:saved',
        savedQuery: 'saved_query',
        qualifiedId: 'nba::block::saved_query',
        domain: 'nba',
        certified: true,
        lifecycle: 'certified',
        columns,
        groupBy,
        typesFrom: 'contract',
        keepsFirstRows: savedQueryKeepsFirstRows(sql),
      })!,
    },
  });
  const page = (query: Record<string, unknown>): AppTrustPageLike => ({
    id: 'overview',
    metadata: { title: 'Overview' },
    datasets: [{ id: 'saved_ds', sourceId: 'saved', sourceRevision: 'sha256:saved' }],
    filters: [],
    layout: { items: [{ i: 'tile', title: 'Tile', sourceId: 'saved', sourceRevision: 'sha256:saved', query }] },
  });
  const answerFor = (source: AppTrustSourceLike, query: Record<string, unknown>) => appTrustAnswer({ pages: [page(query)], sourceFor: (id) => (id === 'saved' ? source : undefined) });

  it('a KPI over an Ask-born COUNT(*) that kept the row guard is certified everywhere', () => {
    const wins = resultSource("SELECT COUNT(*) AS wins FROM nba.team_games WHERE team = 'GSW'\nLIMIT 501", [], [{ name: 'wins', type: 'BIGINT' }]);
    const answer = answerFor(wins, { dimensions: [], measures: [{ measure: 'wins' }] });
    expect(answer.label).toBe('All tiles certified');
    expect(publishReadyLine(answer)).toEqual({ detail: 'Every check passed.', allPassed: true });
  });

  it('a certified Top 3 (LIMIT 3) shown as its rows is certified; a total of it is not, before publishing too (V9)', () => {
    // The tester's Lakers App: "top 3 rebounders", grouped by player id and
    // name; its bar groups by name alone. LIMIT 501 passed because that
    // statement returns one row, so it is no Top N. This one keeps 3 of many
    // rows, and a bar by one of its two grouping columns read as a roll-up of
    // them: "not a certified total", so the page said "0 of 1 tile certified".
    // Each name still holds one of the 3 rows, so the bar shows the certified numbers.
    const lakersSql = 'SELECT player_id, player_name, SUM(reb) AS total_rebounds FROM t GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 3';
    expect(savedQueryKeepsFirstRows(lakersSql)).toBe(3);
    const top3 = resultSource(lakersSql, ['player_id', 'player_name'], [{ name: 'player_id', type: 'BIGINT' }, { name: 'player_name', type: 'VARCHAR' }, { name: 'total_rebounds', type: 'BIGINT' }]);
    const dataset = top3.capabilities!.dataset as DatasetDescriptor;
    const byName = { dimensions: [{ field: 'player_name' }], measures: [{ measure: 'total_rebounds' }] };
    expect(validateTileQuery(dataset, byName).adaptations).toEqual([{
      kind: 'saved_query_rollup',
      message: 'Covers only the 3 rows saved_query keeps (it is a Top 3), not all of the data.',
      showsTopRows: 3,
    }]);
    const bar = answerFor(top3, byName);
    expect(bar.label).toBe('All tiles certified');
    expect(bar.tiles[0]?.trust.detail).toBe('Certified data. Covers only the 3 rows saved_query keeps (it is a Top 3), not all of the data.');
    // By its key alone, or by both columns, each bar is one row too.
    expect(answerFor(top3, { dimensions: [{ field: 'player_id' }], measures: [{ measure: 'total_rebounds' }] }).label).toBe('All tiles certified');
    expect(answerFor(top3, { dimensions: [{ field: 'player_id' }, { field: 'player_name' }], measures: [{ measure: 'total_rebounds' }] }).label).toBe('All tiles certified');
    // A total of the top 3 is not the team's total (#178): not certified, here as on the page.
    const total = answerFor(top3, { dimensions: [], measures: [{ measure: 'total_rebounds' }] });
    expect(total.label).toBe('0 of 1 tile certified');
    expect(total.tiles[0]?.trust.detail).toBe('Totals only the 3 rows saved_query keeps (it is a Top 3), not all of the data, so it is not a certified total.');
    expect(readersWillSeeText(total.notCertified)).toBe('Readers will see \u2018Not certified yet\u2019 on 1 tile.');
    // A column that names nothing the rows are grouped by adds rows up: a total too.
    const byTeam = resultSource('SELECT team, player_id, SUM(reb) AS total_rebounds FROM t GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 3', ['team', 'player_id'], [{ name: 'team', type: 'VARCHAR' }, { name: 'player_id', type: 'BIGINT' }, { name: 'total_rebounds', type: 'BIGINT' }]);
    expect(answerFor(byTeam, { dimensions: [{ field: 'team' }], measures: [{ measure: 'total_rebounds' }] }).label).toBe('0 of 1 tile certified');
    // A Top 3 nobody certified is not certified, however it is shown.
    const draft: AppTrustSourceLike = { ...top3, lifecycle: 'review', trustState: 'review_required', capabilities: { dataset: { ...dataset, trust: 'review_required' } } };
    expect(answerFor(draft, byName).label).toBe('0 of 1 tile certified');
  });
});
