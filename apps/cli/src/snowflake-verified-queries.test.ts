import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { load as loadYaml } from 'js-yaml';
import type { SnowflakeVerifiedQuery } from '@zlens/core';
import { validateBlockStudioSource } from './local-runtime.js';
import {
  compareWithCertified,
  draftVerifiedQueries,
  readVerifiedQueriesRecord,
  renderVerifiedQueryDraft,
  verifiedQueryDraftName,
  verifiedQueryDraftState,
  verifiedQueryForBlock,
  type VerifiedQueryResult,
} from './snowflake-verified-queries.js';

/**
 * Verified queries in the ZLens app for Snowflake: each one drafted as a saved
 * query, never certified, and given its check-up. Made-up names in the shapes
 * the importer reads; the warehouse is a function.
 */
const NOW = new Date('2026-12-10T12:00:00Z');
const RECENT = Math.floor(new Date('2026-11-01T00:00:00Z').getTime() / 1000);
const OLD = Math.floor(new Date('2025-12-06T05:46:40Z').getTime() / 1000);
const WRAPPER = 'WITH __sales AS (\n  SELECT\n    CHANNEL,\n    NET_SALES AS line_net_sales\n  FROM DEMO_DB.ERP.SALES_LINES\n)\n';

function query(name: string, overrides: Partial<SnowflakeVerifiedQuery> = {}): SnowflakeVerifiedQuery {
  const sql = overrides.sql ?? `SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE channel = '${name}'`;
  return {
    name,
    objectId: `"DEMO_DB"."ERP"."SALES_SV".${name}`,
    view: 'DEMO_DB.ERP.SALES_SV',
    question: `What were net sales for ${name}?`,
    sql,
    verifiedBy: 'Finance lead',
    verifiedAt: RECENT,
    onboardingQuestion: false,
    runnableSql: `${WRAPPER}${sql}`,
    logicalTables: ['SALES'],
    ...overrides,
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-vq-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), '{}\n');
  return root;
}
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf-8');

/** A warehouse that answers by the SQL's last words: rows, no rows, or an error. */
function warehouse(answers: Record<string, VerifiedQueryResult | Error>, ran: string[] = []) {
  return async (sql: string): Promise<VerifiedQueryResult> => {
    ran.push(sql);
    const key = Object.keys(answers).find((ending) => sql.endsWith(ending));
    const answer = key ? answers[key]! : { columns: ['X'], rows: [{ X: 1 }] };
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

describe('the mapping to drafts', () => {
  it('writes a draft saved query: the question, their SQL unchanged behind the wrapper, status draft, and where it came from', async () => {
    const root = project();
    const result = await draftVerifiedQueries({ projectRoot: root, queries: [query('NET_SALES_Q1_2025')], views: ['DEMO_DB.ERP.SALES_SV'], owner: 'JSMITH', now: NOW });
    expect(result.queries[0]).toMatchObject({ path: 'blocks/_drafts/net_sales_q1_2025.dql', draft: 'written', statuses: ['not_checked'] });
    const source = read(root, 'blocks/_drafts/net_sales_q1_2025.dql');
    expect(source).toMatch(/^block "net_sales_q1_2025" \{\n {4}domain = "ERP"\n {4}type = "custom"\n {4}status = "draft"\n {4}owner = "JSMITH"\n/);
    expect(source).toContain('description = "What were net sales for NET_SALES_Q1_2025?"');
    expect(source).toContain('examples = [{ question = "What were net sales for NET_SALES_Q1_2025?" }]');
    expect(source).toContain('This draft is NOT certified.');
    expect(source).not.toMatch(/answer_fingerprint|asked_times|last_asked|Saved by Ask/);
    // Block Studio reads it as valid DQL whose SQL is exactly the wrapper plus their SQL.
    const validation = validateBlockStudioSource(source);
    expect(validation.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(validation.executableSql).toBe(`${WRAPPER}SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE channel = 'NET_SALES_Q1_2025'`);
    expect(verifiedQueryDraftState(source)).toBe('untouched');
    // The companion keeps the provenance and the import record.
    const companion = loadYaml(read(root, 'semantic-layer/blocks/_drafts/net_sales_q1_2025.yaml')) as Record<string, unknown>;
    expect(companion).toEqual({
      name: 'net_sales_q1_2025', block: 'net_sales_q1_2025', domain: 'ERP',
      description: 'What were net sales for NET_SALES_Q1_2025?', owner: 'JSMITH',
      source: {
        provider: 'snowflake', objectType: 'verified_query', objectId: '"DEMO_DB"."ERP"."SALES_SV".NET_SALES_Q1_2025', objectName: 'NET_SALES_Q1_2025',
        extra: { verifiedBy: 'Finance lead', verifiedAt: '2026-11-01T00:00:00.000Z', onboardingQuestion: false },
      },
      import: { sourceKind: 'snowflake-verified-query', sourcePath: '"DEMO_DB"."ERP"."SALES_SV".NET_SALES_Q1_2025' },
      reviewStatus: 'draft',
    });
  });

  it('goes into the domain\'s drafts folder when the project has that domain, and never reuses a taken name', async () => {
    const root = project();
    mkdirSync(join(root, 'domains', 'erp', 'blocks'), { recursive: true });
    writeFileSync(join(root, 'domains', 'erp', 'domain.dql'), 'domain "erp" {\n    owner = "x"\n}\n');
    mkdirSync(join(root, 'blocks'), { recursive: true });
    writeFileSync(join(root, 'blocks', 'online_orders.dql'), 'block "online_orders" {\n    domain = "erp"\n    type = "custom"\n    status = "certified"\n    query = """\nSELECT 1\n"""\n}\n');
    const result = await draftVerifiedQueries({ projectRoot: root, queries: [query('ONLINE_ORDERS'), query('7_DAY_SALES')], views: ['DEMO_DB.ERP.SALES_SV'], now: NOW });
    expect(result.queries.map((entry) => entry.path)).toEqual(['domains/erp/blocks/_drafts/online_orders_2.dql', 'domains/erp/blocks/_drafts/q_7_day_sales.dql']);
    expect(verifiedQueryDraftName('Net Sales (Q1)')).toBe('net_sales_q1');
  });

  it('their SQL with a quoted name at its end stays whole; SQL with three double quotes in a row cannot be held and is not drafted', async () => {
    const root = project();
    const quoted = query('BY_CHANNEL', { sql: 'SELECT channel AS "Channel"', runnableSql: `${WRAPPER}SELECT channel AS "Channel"` });
    const source = renderVerifiedQueryDraft({ name: 'by_channel', domain: 'ERP', query: quoted });
    expect(validateBlockStudioSource(source).executableSql).toBe(`${WRAPPER}SELECT channel AS "Channel"`);
    const tripled = query('TRIPLE', { sql: 'SELECT 1 AS "a"""', runnableSql: 'SELECT 1 AS "a"""' });
    const result = await draftVerifiedQueries({ projectRoot: root, queries: [tripled], views: [], now: NOW });
    expect(result.queries[0]).toMatchObject({ draft: 'none', statuses: ['cant_read'], reason: 'its SQL holds three double quotes in a row, which a saved query cannot hold' });
    expect(existsSync(join(root, 'blocks', '_drafts', 'triple.dql'))).toBe(false);
  });

  it('importing again: an untouched draft is refreshed, one a person changed is kept, a saved one gets no new draft, and an untouched draft whose query is gone is removed', async () => {
    const root = project();
    const views = ['DEMO_DB.ERP.SALES_SV'];
    await draftVerifiedQueries({ projectRoot: root, queries: [query('A_Q'), query('B_Q'), query('C_Q'), query('GONE_Q')], views, now: NOW });
    // A person edits B; C is certified.
    const bPath = join(root, 'blocks', '_drafts', 'b_q.dql');
    writeFileSync(bPath, read(root, 'blocks/_drafts/b_q.dql').replace('SUM(line_net_sales)', 'SUM(line_net_sales) * 1'));
    const cPath = join(root, 'blocks', '_drafts', 'c_q.dql');
    writeFileSync(cPath, read(root, 'blocks/_drafts/c_q.dql').replace('status = "draft"', 'status = "certified"'));
    // Another view's draft is not touched by an import of this view.
    await draftVerifiedQueries({ projectRoot: root, queries: [{ ...query('OTHER_Q'), objectId: '"DEMO_DB"."HR"."PEOPLE_SV".OTHER_Q', view: 'DEMO_DB.HR.PEOPLE_SV' }], views: ['DEMO_DB.HR.PEOPLE_SV'], now: NOW });

    const again = await draftVerifiedQueries({
      projectRoot: root, views, now: NOW,
      queries: [query('A_Q', { question: 'What were net sales online?' }), query('B_Q'), query('C_Q'), query('D_Q')],
    });
    expect(again.queries.map((entry) => [entry.name, entry.draft, entry.path])).toEqual([
      ['A_Q', 'replaced', 'blocks/_drafts/a_q.dql'],
      ['B_Q', 'kept_edited', 'blocks/_drafts/b_q.dql'],
      ['C_Q', 'saved', 'blocks/_drafts/c_q.dql'],
      ['D_Q', 'written', 'blocks/_drafts/d_q.dql'],
    ]);
    expect(read(root, 'blocks/_drafts/a_q.dql')).toContain('description = "What were net sales online?"');
    expect(read(root, 'blocks/_drafts/b_q.dql')).toContain('SUM(line_net_sales) * 1');
    expect(again.removed).toEqual(['blocks/_drafts/gone_q.dql']);
    expect(existsSync(join(root, 'blocks', '_drafts', 'gone_q.dql'))).toBe(false);
    expect(existsSync(join(root, 'semantic-layer', 'blocks', '_drafts', 'gone_q.yaml'))).toBe(false);
    expect(existsSync(join(root, 'blocks', '_drafts', 'other_q.dql'))).toBe(true);
    // The same import once more changes nothing.
    const same = await draftVerifiedQueries({ projectRoot: root, views, now: NOW, queries: [query('A_Q', { question: 'What were net sales online?' })] });
    expect(same.queries[0]).toMatchObject({ draft: 'unchanged' });
    expect(same.summary.drafted).toBe(1);
  });
});

describe('the check-up: each status', () => {
  it('Runs, Empty and Broken (with the error), each run once, read-only, with the caps', async () => {
    const root = project();
    const ran: string[] = [];
    const result = await draftVerifiedQueries({
      projectRoot: root, views: [], now: NOW,
      queries: [query('RUNS_Q'), query('EMPTY_Q'), query('BROKEN_Q', { sql: 'SELECT SUM(made_up) FROM __sales', runnableSql: `${WRAPPER}SELECT SUM(made_up) FROM __sales` })],
      run: warehouse({
        "'RUNS_Q'": { columns: ['NET_SALES'], rows: [{ NET_SALES: 1200.5 }] },
        "'EMPTY_Q'": { columns: ['NET_SALES'], rows: [] },
        'SUM(made_up) FROM __sales': new Error("SQL compilation error: error line 6 at position 11\ninvalid identifier 'MADE_UP'"),
      }, ran),
    });
    expect(result.queries.map((entry) => entry.statuses)).toEqual([['runs'], ['empty'], ['broken']]);
    expect(result.queries[0]).toMatchObject({ rows: 1, checkedAt: expect.any(String) });
    expect(result.queries[2]!.error).toBe('SQL compilation error: error line 6 at position 11');
    expect(ran).toHaveLength(3);
    expect(ran.every((sql) => sql.startsWith('WITH __sales AS ('))).toBe(true);
    expect(result.summary).toMatchObject({ total: 3, drafted: 3, runs: 1, empty: 1, broken: 1 });
  });

  it('Can\'t read, with the reason: what the wrapper cannot define, and what the read-only guard refuses; neither is drafted or run', async () => {
    const root = project();
    const ran: string[] = [];
    const result = await draftVerifiedQueries({
      projectRoot: root, views: [], now: NOW, run: warehouse({}, ran),
      refuse: (sql) => (/\bLATERAL FLATTEN\b/.test(sql) ? 'A verified query rejected unsupported statement keyword: FLATTEN.' : null),
      queries: [
        query('BY_VIEW', { runnableSql: undefined, logicalTables: undefined, leftOut: 'it uses a SEMANTIC_VIEW(...) clause, which the wrapper Cortex Analyst runs verified SQL in cannot define' }),
        query('FLAT', { runnableSql: `${WRAPPER}SELECT * FROM __sales, LATERAL FLATTEN(input => tags)` }),
      ],
    });
    expect(result.queries.map((entry) => [entry.statuses, entry.reason, entry.draft])).toEqual([
      [['cant_read'], 'it uses a SEMANTIC_VIEW(...) clause, which the wrapper Cortex Analyst runs verified SQL in cannot define', 'none'],
      [['cant_read'], 'A verified query rejected unsupported statement keyword: FLATTEN', 'none'],
    ]);
    expect(ran).toEqual([]);
    expect(existsSync(join(root, 'blocks'))).toBe(false);
    expect(result.summary).toMatchObject({ total: 2, drafted: 0, cantRead: 2 });
  });

  it('No owner when nobody is named as who verified it; Old when it was verified over 180 days ago', async () => {
    const root = project();
    const result = await draftVerifiedQueries({
      projectRoot: root, views: [], now: NOW, run: warehouse({}),
      queries: [query('NOBODY', { verifiedBy: undefined }), query('OLD_Q', { verifiedAt: OLD }), query('NO_DATE', { verifiedAt: undefined }), query('FINE')],
    });
    expect(result.queries.map((entry) => entry.statuses)).toEqual([['runs', 'no_owner'], ['runs', 'old'], ['runs'], ['runs']]);
    expect(result.summary).toMatchObject({ noOwner: 1, old: 1 });
  });

  it('Same as certified and Differs from certified: the same question, normalised, as one certified saved query; their values compared', async () => {
    const root = project();
    const certifiedSql: string[] = [];
    const result = await draftVerifiedQueries({
      projectRoot: root, views: [], now: NOW,
      queries: [query('SAME_Q', { question: 'Net sales online?' }), query('DIFF_Q', { question: 'Net sales in store' }), query('TWO_Q', { question: 'Orders?' }), query('ALONE_Q', { question: 'Returns?' })],
      certified: [
        { name: 'online_net_sales', path: 'blocks/online_net_sales.dql', questions: ['  net SALES online  '] },
        { name: 'store_net_sales', path: 'blocks/store_net_sales.dql', questions: ['What is this?', 'Net sales in store.'] },
        { name: 'orders_a', path: 'blocks/orders_a.dql', questions: ['orders'] },
        { name: 'orders_b', path: 'blocks/orders_b.dql', questions: ['Orders!'] },
      ],
      certifiedSql: (path) => {
        certifiedSql.push(path);
        return { sql: `SELECT certified FROM ${path}` };
      },
      run: warehouse({
        "'SAME_Q'": { columns: ['NET_SALES'], rows: [{ NET_SALES: '1200.50' }] },
        'blocks/online_net_sales.dql': { columns: ['TOTAL'], rows: [{ TOTAL: 1200.5 }] },
        "'DIFF_Q'": { columns: ['NET_SALES'], rows: [{ NET_SALES: 980.25 }] },
        'blocks/store_net_sales.dql': { columns: ['TOTAL'], rows: [{ TOTAL: 1011 }] },
      }),
    });
    expect(result.queries.map((entry) => entry.statuses)).toEqual([['runs', 'same_as_certified'], ['runs', 'differs_from_certified'], ['runs'], ['runs']]);
    expect(result.queries[0]!.certified).toEqual({ name: 'online_net_sales', path: 'blocks/online_net_sales.dql', detail: 'Both return the same value.' });
    expect(result.queries[1]!.certified).toEqual({ name: 'store_net_sales', path: 'blocks/store_net_sales.dql', detail: 'Their answer is 980.25; the certified saved query gives 1,011.' });
    expect(result.queries[2]!.certifiedNote).toBe('2 certified saved queries record this question, so the answers were not compared.');
    expect(result.queries[3]!.certified).toBeUndefined();
    expect(certifiedSql.sort()).toEqual(['blocks/online_net_sales.dql', 'blocks/store_net_sales.dql']);
    expect(result.summary).toMatchObject({ sameAsCertified: 1, differsFromCertified: 1 });
  });

  it('Not checked: past 50 runs per import, with no warehouse, or when the import is stopped', async () => {
    const root = project();
    const ran: string[] = [];
    const queries = Array.from({ length: 52 }, (_, index) => query(`Q_${index + 1}`));
    const capped = await draftVerifiedQueries({ projectRoot: root, views: [], now: NOW, queries, run: warehouse({}, ran) });
    expect(ran).toHaveLength(50);
    expect(capped.queries.slice(48).map((entry) => entry.statuses)).toEqual([['runs'], ['runs'], ['not_checked'], ['not_checked']]);
    expect(capped.summary).toMatchObject({ total: 52, drafted: 52, runs: 50, notChecked: 2 });

    const stopped = new AbortController();
    stopped.abort();
    const aborted = await draftVerifiedQueries({ projectRoot: project(), views: [], now: NOW, queries: [query('ONE')], run: warehouse({}), signal: stopped.signal });
    expect(aborted.queries[0]!.statuses).toEqual(['not_checked']);
  });

  it('compares rows in any order, numbers to 12 digits, days with or without midnight; rounding alone still differs, and says so', () => {
    const theirs = { columns: ['C', 'V'], rows: [{ C: 'Online', V: 10.004 }, { C: 'Store', V: '5' }] };
    expect(compareWithCertified(theirs, { columns: ['CHANNEL', 'VALUE'], rows: [{ CHANNEL: 'Store', VALUE: 5 }, { CHANNEL: 'Online', VALUE: 10.0040000000001 }] })).toEqual({ same: true, detail: 'Both return the same 2 rows.' });
    expect(compareWithCertified(
      { columns: ['D'], rows: [{ D: new Date('2025-03-01T00:00:00Z') }] },
      { columns: ['D'], rows: [{ D: '2025-03-01' }] },
    ).same).toBe(true);
    expect(compareWithCertified(theirs, { columns: ['C', 'V'], rows: [{ C: 'Online', V: 10 }, { C: 'Store', V: 5 }] })).toEqual({
      same: false, detail: 'Their answer has 2 rows and the certified saved query 2; 1 row differs. They match when rounded to 2 decimal places.',
    });
    expect(compareWithCertified(theirs, { columns: ['V'], rows: [] })).toEqual({ same: false, detail: 'Their answer has 2 columns; the certified saved query returns 1.' });
  });
});

describe('a saved query\'s page: where it came from and its check-up', () => {
  it('reads the record by the companion\'s import, wherever the saved query is now; nothing for other saved queries or paths outside the project', async () => {
    const root = project();
    await draftVerifiedQueries({ projectRoot: root, views: [], now: NOW, queries: [query('NOBODY', { verifiedBy: undefined })], run: warehouse({}) });
    expect(verifiedQueryForBlock(root, 'blocks/_drafts/nobody.dql')).toMatchObject({
      objectId: '"DEMO_DB"."ERP"."SALES_SV".NOBODY', view: 'DEMO_DB.ERP.SALES_SV', verifiedAt: '2026-11-01T00:00:00.000Z',
      statuses: ['runs', 'no_owner'], path: 'blocks/_drafts/nobody.dql',
    });
    expect(readVerifiedQueriesRecord(root)?.queries).toHaveLength(1);
    // Without the record (another machine), the companion still says who verified it and when.
    rmSync(join(root, '.dql'), { recursive: true, force: true });
    await draftVerifiedQueries({ projectRoot: root, views: [], now: NOW, queries: [query('NAMED')] });
    rmSync(join(root, '.dql'), { recursive: true, force: true });
    expect(verifiedQueryForBlock(root, 'blocks/_drafts/named.dql')).toMatchObject({ name: 'NAMED', view: 'DEMO_DB.ERP.SALES_SV', verifiedBy: 'Finance lead', verifiedAt: '2026-11-01T00:00:00.000Z', statuses: [] });
    mkdirSync(join(root, 'blocks'), { recursive: true });
    writeFileSync(join(root, 'blocks', 'mine.dql'), 'block "mine" {\n    domain = "x"\n    type = "custom"\n    status = "draft"\n    query = """\nSELECT 1\n"""\n}\n');
    expect(verifiedQueryForBlock(root, 'blocks/mine.dql')).toBeUndefined();
    expect(verifiedQueryForBlock(root, '../outside/blocks/_drafts/named.dql')).toBeUndefined();
    expect(verifiedQueryForBlock(root, '/etc/passwd.dql')).toBeUndefined();
  });
});
