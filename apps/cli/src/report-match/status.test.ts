import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DimensionDefinition, MetricDefinition } from '@zlens/core';
import { importDraftsToApprove, importDraftsWithMatches, listMetricDrafts, type ImportMetricDrafts } from '../import-metric-drafts.js';
import { matchWords, moveMatchRecords, readMatchRecords, writeMatchRecords, type MatchRecord } from './record.js';
import { runComparison, type CompareDeps } from './run.js';
import { catalogWithDrafts, latestMatch, metricMatchStatus, queryChanged, queryMatchFor, queryReportLines, queryStandingRecord, receiptCorrection, receiptLines, standingRecord, type MatchCatalog } from './status.js';

const metric = (name: string, label: string, extra: Partial<MetricDefinition> = {}): MetricDefinition => ({ name, label, description: '', domain: 'sales', type: 'sum', sql: name, table: 'analytics.orders', ...extra });
const dimension = (name: string, label: string): DimensionDefinition => ({ name, label, description: '', sql: name, type: 'string', table: 'analytics.orders' });

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'report-status-'));
  roots.push(root);
  return root;
}

const catalog: MatchCatalog = {
  metrics: [metric('total_sales', 'Total Sales', { sql: 'sales' }), metric('sum_of_profit', 'Sum of Profit', { sql: 'profit' })],
  dimensions: [dimension('region', 'Region')],
};

function deps(rows: Array<Record<string, unknown>>, sql = 'select 1'): CompareDeps {
  return {
    catalog: { ...catalog, columnsOf: () => [{ name: 'store_id', sql: 'store_id' }] },
    driver: 'postgresql',
    connection: { driver: 'postgresql' },
    worksheet: () => undefined,
    run: async () => ({ rows, truncated: false }),
    savedQuery: async (name) => ({ name, sql }),
    now: new Date('2026-11-02T10:14:03Z'),
  };
}

async function compared(root: string, text: string, rows: Array<Record<string, unknown>>, filters: string[] = []) {
  const outcome = await runComparison({ file: { name: 'Sales by Region.csv', bytes: Buffer.from(text) }, filters }, deps(rows));
  writeMatchRecords(root, outcome, { comparedBy: 'maya@retail.example', via: 'screen' });
}

describe('whether a record still speaks for what was compared', () => {
  const good = [{ region: 'East', total_sales: 10.5, sum_of_profit: 2 }];

  it('holds while the question compiles the same, wherever the metric now lives', async () => {
    const root = project();
    await compared(root, 'Region,Total Sales\nEast,$10.50\n', good);
    const moved = { ...catalog, metrics: catalog.metrics.map((item) => ({ ...item, status: 'certified' as const, label: 'Approved' })) };
    expect(metricMatchStatus(root, 'total_sales', moved)).toMatchObject({ verdict: 'matches', changed: false });
    expect(metricMatchStatus(root, 'total_sales', catalog)!.words).toContain('Matches Sales by Region');
  });

  it('says Changed since compared when the definition changes, or goes away', async () => {
    const root = project();
    await compared(root, 'Region,Total Sales\nEast,$10.50\n', good);
    const edited = { ...catalog, metrics: [metric('total_sales', 'Total Sales', { sql: 'sales - discount' })] };
    expect(metricMatchStatus(root, 'total_sales', edited)!.changed).toBe(true);
    expect(metricMatchStatus(root, 'total_sales', { ...catalog, metrics: [] })!.changed).toBe(true);
  });

  it('compiles a ratio again, so a changed part changes it', async () => {
    const root = project();
    const ratio = metric('profit_ratio', 'Profit Ratio', { type: 'custom', sql: 'profit_ratio', table: '', metricType: 'ratio', typeParams: { numerator: 'sum_of_profit', denominator: 'total_sales' } });
    const withRatio = { ...catalog, metrics: [...catalog.metrics, ratio] };
    const outcome = await runComparison({ file: { name: 'r.csv', bytes: Buffer.from('Region,Profit Ratio\nEast,10.0%\n') } }, { ...deps([{ region: 'East', profit_ratio: 0.1 }]), catalog: withRatio });
    writeMatchRecords(root, outcome, { comparedBy: 'm', via: 'cli' });
    expect(metricMatchStatus(root, 'profit_ratio', withRatio)!.changed).toBe(false);
    const changedPart = { ...withRatio, metrics: withRatio.metrics.map((item) => (item.name === 'sum_of_profit' ? { ...item, sql: 'profit - tax' } : item)) };
    expect(metricMatchStatus(root, 'profit_ratio', changedPart)!.changed).toBe(true);
  });

  it('recompiles with the filters and throwaway keys that were compared', async () => {
    const root = project();
    await compared(root, 'store_id,Total Sales\n1,$10.50\n', [{ store_id: 1, total_sales: 10.5 }], ['region = East']);
    const [record] = readMatchRecords(root, 'metric', 'total_sales');
    expect(record!.asked!.throwaway).toHaveLength(1);
    expect(record!.asked!.filters[0]).toMatchObject({ dimension: 'region', values: ['value1'] });
    expect(metricMatchStatus(root, 'total_sales', catalog)!.changed).toBe(false);
  });

  it('holds no values from the old report in the record', async () => {
    const root = project();
    await compared(root, 'Region,Total Sales\nEast,$10.50\n', good);
    expect(JSON.stringify(readMatchRecords(root, 'metric', 'total_sales'))).not.toContain('10.5');
  });

  it('keeps no filter value in the record, and can still tell when the question changes', async () => {
    const root = project();
    await compared(root, 'Region,Total Sales\nEast,$10.50\n', good, ['region = ACME renewal']);
    const text = readFileSync(join(root, 'semantic-layer/report-matches/metric/total_sales.yaml'), 'utf8');
    expect(text).not.toContain('ACME');
    expect(readMatchRecords(root, 'metric', 'total_sales')[0]!.filters.stated).toEqual(['region equals']);
    expect(metricMatchStatus(root, 'total_sales', catalog)!.changed).toBe(false);
    expect(metricMatchStatus(root, 'total_sales', { ...catalog, metrics: [metric('total_sales', 'Total Sales', { sql: 'other' })] })!.changed).toBe(true);
  });

  it('has nothing to say with no record', () => {
    expect(metricMatchStatus(project(), 'total_sales', catalog)).toBeUndefined();
  });

  it('says so when a record file can\'t be read, rather than saying nothing', () => {
    const root = project();
    mkdirSync(join(root, 'semantic-layer/report-matches/metric'), { recursive: true });
    for (const damaged of ['matches: [', '<<<<<<< HEAD\nmatches:\n=======\n', 'matches:\n  - report: x\n']) {
      writeFileSync(join(root, 'semantic-layer/report-matches/metric/total_sales.yaml'), damaged);
      expect(latestMatch(root, 'metric', 'total_sales')).toBe('unreadable');
      expect(metricMatchStatus(root, 'total_sales', catalog)).toMatchObject({ unreadable: true, verdict: 'not-proven' });
    }
  });

  it('checks a saved query against its compiled SQL and parameters', async () => {
    const root = project();
    const sql = "select region, sum(sales) as revenue from t where region = 'North  East' group by 1";
    const context = deps([{ region: 'East', revenue: 1.5 }]);
    const outcome = await runComparison({ file: { name: 'q.csv', bytes: Buffer.from('region,revenue\nEast,1.50\n') }, query: 'Revenue', parameters: { year: 'secret 2026' } }, { ...context, savedQuery: async (name) => ({ name, sql, variables: { year: 'secret 2026' } }) });
    writeMatchRecords(root, outcome, { comparedBy: 'm', via: 'cli' });
    const record = latestMatch(root, 'query', 'Revenue') as MatchRecord;
    expect(record.parameterNames).toEqual(['year']);
    expect(JSON.stringify(record)).not.toContain('secret');
    expect(queryChanged(record, sql, { year: 'secret 2026' })).toBe(false);
    // A changed default binds other rows, with the same SQL.
    expect(queryChanged(record, sql, { year: '2025' })).toBe(true);
    // Inside a quoted value, whitespace is the value.
    expect(queryChanged(record, sql.replace('North  East', 'North East'), { year: 'secret 2026' })).toBe(true);
  });
});

describe('which record speaks for a metric', () => {
  const record = (verdict: MatchRecord['verdict'], comparedAt: string, extra: Partial<MatchRecord> = {}) => ({ report: 'Sales', verdict, comparedAt, querySha256: 'same', scope: 'all rows', rows: { inFile: 4 }, ...extra }) as MatchRecord;

  it('takes the newest of a report, by when it was compared and not when it was written', async () => {
    const root = project();
    const differs = await runComparison({ file: { name: 'Sales.csv', bytes: Buffer.from('Region,Total Sales\nEast,$99.00\n') } }, deps([{ region: 'East', total_sales: 10.5 }]));
    const matches = await runComparison({ file: { name: 'Sales.csv', bytes: Buffer.from('Region,Total Sales\nEast,$10.50\n') } }, { ...deps([{ region: 'East', total_sales: 10.5 }]), now: new Date('2026-11-01T10:00:00Z') });
    writeMatchRecords(root, differs, { comparedBy: 'm', via: 'cli' });
    writeMatchRecords(root, matches, { comparedBy: 'm', via: 'cli' });
    expect(readMatchRecords(root, 'metric', 'total_sales').map((item) => item.verdict)).toEqual(['differs', 'matches']);
    expect((latestMatch(root, 'metric', 'total_sales') as MatchRecord).verdict).toBe('differs');
  });

  it('does not let a narrower look at the same question clear a Differs', () => {
    const wide = record('differs', '2026-11-01');
    expect(standingRecord([record('matches', '2026-11-02', { rows: { inFile: 1 } as MatchRecord['rows'] }), wide])).toBe(wide);
    expect(standingRecord([record('matches', '2026-11-02', { scope: "the file's rows" }), wide])).toBe(wide);
  });

  it('lets a full comparison, or a changed definition, clear it', () => {
    const fixed = record('matches', '2026-11-02');
    expect(standingRecord([fixed, record('differs', '2026-11-01')])).toBe(fixed);
    const changed = record('matches', '2026-11-02', { querySha256: 'other', rows: { inFile: 1 } as MatchRecord['rows'] });
    expect(standingRecord([changed, record('differs', '2026-11-01')])).toBe(changed);
  });

  it('takes the worst across reports', () => {
    const other = record('differs', '2026-11-01', { report: 'Other' });
    expect(standingRecord([record('matches', '2026-11-02'), other])).toBe(other);
  });
});

describe('what a certification receipt says', () => {
  const base = { report: 'Sales by Region', tool: 'tableau', comparedAt: '2026-11-02T10:14:03Z', values: { compared: 4, equal: 4 }, precision: '2 decimals', scope: 'all rows' };
  const record = (verdict: 'matches' | 'differs' | 'not-proven') => ({ ...base, verdict }) as Parameters<typeof matchWords>[0];

  it('says what a comparison left out, and counts one of only the file\'s rows as a warning', () => {
    const narrow = { ...record('matches'), scope: "the file's rows" };
    expect(receiptLines(narrow, false).checks).toEqual([]);
    expect(receiptLines(narrow, false).warnings[0]).toContain("only the file's rows");
    const limited = { ...record('matches'), mapping: { Profit: 'left out, as asked' }, filters: { stated: [], waived: ['Region: all of them'] } };
    expect(matchWords(limited)).toContain('left out: Profit, 1 filter waived');
  });

  it('warns of a comparison on another connection', () => {
    expect(receiptLines(record('matches'), false, false).warnings[0]).toContain('Compared on another connection');
  });

  it('counts a current match as a check, in plain words', () => {
    expect(receiptLines(record('matches'), false)).toEqual({ checks: ['Matches Sales by Region (Tableau) · every value compared (4 of 4 at 2 decimals, 2026-11-02)'], warnings: [] });
  });

  it('says every value was compared only when nothing was left out or waived', () => {
    const leftOut = { ...record('matches'), mapping: { Profit: 'left out, as asked' } };
    expect(receiptLines(leftOut, false).checks[0]).toBe('Matches Sales by Region (Tableau), 2026-11-02: 4 of 4 values at 2 decimals, left out: Profit');
    const notCompared = { ...record('matches'), mapping: { Margin: 'not compared: the saved query has no such column' } };
    expect(receiptLines(notCompared, false).checks[0]).not.toContain('every value compared');
    const waived = { ...record('matches'), filters: { stated: [], waived: ['Region: all of them'] } };
    expect(receiptLines(waived, false).checks[0]).toContain('1 filter waived');
  });

  it('warns of anything else, and never counts it as passed', () => {
    expect(receiptLines(record('differs'), false).checks).toEqual([]);
    expect(receiptLines(record('differs'), false).warnings[0]).toContain('Differs from Sales by Region');
    expect(receiptLines(record('not-proven'), false).warnings[0]).toContain('Not proven against');
    expect(receiptLines(record('matches'), true).warnings[0]).toContain('Changed since compared');
    expect(receiptLines(record('matches'), true).checks).toEqual([]);
    expect(receiptLines(record('matches'), undefined).warnings[0]).toContain('Not checked against this version');
  });
});

describe('drafts beside their comparison', () => {
  const draftFile = (root: string, name: string, extra = '') => {
    const dir = join(root, 'semantic-layer/metrics/_drafts/sales');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.yaml`), `name: ${name}\nlabel: ${name}\ndescription: x\ndomain: sales\nsql: ${name}\ntype: sum\ntable: analytics.orders\ntags: []\nowner: x\n${extra}`);
  };
  const imported = (names: string[]): ImportMetricDrafts => ({
    importId: 'imp_1', domain: 'sales', ranAt: 'x', written: true, checked: true, dimensions: [],
    items: names.map((name) => ({ calculation: name, formula: 'x', language: 'tableau', sourcePath: 'a', kind: 'simple', outcome: 'drafted', metric: name, path: `p/${name}`, value: 1, notes: [] })),
  } as ImportMetricDrafts);
  const write = (root: string, kind: 'metric', name: string, verdict: string) => {
    const dir = join(root, 'semantic-layer/report-matches', kind);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.yaml`), `matches:\n  - report: Sales\n    comparedAt: '2026-11-02T10:14:03Z'\n    connection: { driver: duckdb }\n    querySha256: x\n    values: { compared: 1, equal: 0 }\n    precision: 2 decimals\n    scope: all rows\n    verdict: ${verdict}\n`);
  };

  it('leaves what differs out of Approve all, and says which', () => {
    const root = project();
    for (const name of ['good', 'bad', 'unknown']) draftFile(root, name);
    write(root, 'metric', 'good', 'matches');
    write(root, 'metric', 'bad', 'differs');
    expect(importDraftsToApprove(root, imported(['good', 'bad', 'unknown']))).toEqual({ names: ['good', 'unknown'], leftOut: ['bad'] });
    expect(listMetricDrafts(root).find((draft) => draft.name === 'bad')!.match!.verdict).toBe('differs');
    expect(importDraftsWithMatches(root, imported(['bad'])).items[0]!.match!.verdict).toBe('differs');
  });

  it('leaves out a ratio that would bring a part that differs', () => {
    const root = project();
    draftFile(root, 'bad');
    draftFile(root, 'other');
    draftFile(root, 'ratio', 'metricType: ratio\ntypeParams:\n  numerator: bad\n  denominator: other\n');
    write(root, 'metric', 'bad', 'differs');
    expect(importDraftsToApprove(root, imported(['bad', 'other', 'ratio']))).toEqual({ names: ['other'], leftOut: ['bad', 'ratio'] });
    expect(importDraftsWithMatches(root, imported(['bad', 'other', 'ratio'])).items.map((item) => item.heldBack ?? false)).toEqual([true, false, true]);
  });

  it('finds a part whatever its case, as approving does, and through more than one level', () => {
    const root = project();
    draftFile(root, 'bad');
    draftFile(root, 'other');
    draftFile(root, 'ratio', 'metricType: ratio\ntypeParams:\n  numerator: other\n  denominator: BAD\n');
    draftFile(root, 'outer', 'metricType: ratio\ntypeParams:\n  numerator: other\n  denominator: ratio\n');
    write(root, 'metric', 'bad', 'differs');
    expect(importDraftsToApprove(root, imported(['bad', 'other', 'ratio', 'outer']))).toEqual({ names: ['other'], leftOut: ['bad', 'ratio', 'outer'] });
  });

  it('leaves out a draft whose record can\'t be read, since it could say Differs', () => {
    const root = project();
    draftFile(root, 'good');
    draftFile(root, 'damaged');
    mkdirSync(join(root, 'semantic-layer/report-matches/metric'), { recursive: true });
    writeFileSync(join(root, 'semantic-layer/report-matches/metric/damaged.yaml'), '<<<<<<< HEAD\nmatches: [\n');
    expect(importDraftsToApprove(root, imported(['good', 'damaged']))).toEqual({ names: ['good'], leftOut: ['damaged'] });
  });

  it('takes drafts into the catalog only where nothing approved has their name', () => {
    const root = project();
    draftFile(root, 'total_sales');
    draftFile(root, 'new_one');
    const names = catalogWithDrafts(root, catalog).metrics.map((item) => item.name);
    expect(names.filter((name) => name === 'total_sales')).toHaveLength(1);
    expect(names).toContain('new_one');
  });
});

describe('a saved query renamed after it was compared', () => {
  const sql = 'select season, wins from games';
  const exportFile = { name: 'warriors_regular_wins_2014_2018.csv', bytes: Buffer.from('SEASON,WINS\n2014,67\n2015,73\n2016,67\n2017,58\n2018,57\n') };
  const rows = [[2014, 67], [2015, 73], [2016, 67], [2017, 58], [2018, 57]].map(([season, wins]) => ({ SEASON: season, WINS: wins }));
  async function comparedAs(root: string, name: string, now = '2026-11-11T12:40:00Z', querySql = sql) {
    const outcome = await runComparison({ file: exportFile, query: name }, { ...deps(rows, querySql), savedQuery: async (asked) => ({ name: asked, sql: querySql, variables: {} }), now: new Date(now) });
    writeMatchRecords(root, outcome, { comparedBy: 'TEST_ADMIN', via: 'screen' });
    return outcome;
  }
  const fingerprint = (outcome: Awaited<ReturnType<typeof comparedAs>>) => outcome.querySha256.query!;

  it('keeps its comparisons: they move to the new name, joining any there', async () => {
    const root = project();
    await comparedAs(root, 'WINS By SEASON');
    await comparedAs(root, 'warriors_regular_season_wins_2014_2018', '2026-11-10T10:00:00Z');
    expect(moveMatchRecords(root, 'query', 'WINS By SEASON', 'warriors_regular_season_wins_2014_2018')).toBe(true);
    expect(readMatchRecords(root, 'query', 'WINS By SEASON')).toEqual([]);
    expect(readMatchRecords(root, 'query', 'warriors_regular_season_wins_2014_2018').map((record) => record.comparedAt)).toEqual(['2026-11-11T12:40:00.000Z', '2026-11-10T10:00:00.000Z']);
    // Nothing to move, or the same name: nothing happens.
    expect(moveMatchRecords(root, 'query', 'WINS By SEASON', 'other')).toBe(false);
    expect(moveMatchRecords(root, 'query', 'warriors_regular_season_wins_2014_2018', 'warriors_regular_season_wins_2014_2018')).toBe(false);
  });

  it('a name that differs only in case keeps its records', async () => {
    const root = project();
    await comparedAs(root, 'Revenue');
    moveMatchRecords(root, 'query', 'Revenue', 'revenue');
    expect(readMatchRecords(root, 'query', 'revenue')).toHaveLength(1);
  });

  it('finds the match under the name the query had when it was compared', async () => {
    const root = project();
    const outcome = await comparedAs(root, 'WINS By SEASON');
    const found = queryMatchFor(root, ['warriors_regular_season_wins_2014_2018', 'WINS By SEASON'], fingerprint(outcome)) as MatchRecord;
    expect(found.verdict).toBe('matches');
    expect(receiptLines(found, false).checks).toEqual(['Matches warriors_regular_wins_2014_2018 · every value compared (5 of 5 at whole numbers, 2026-11-11)']);
  });

  it('finds a comparison of exactly the same SQL under any name, and only of the same SQL', async () => {
    const root = project();
    const outcome = await comparedAs(root, 'WINS By SEASON');
    expect((queryMatchFor(root, ['warriors_regular_season_wins_2014_2018'], fingerprint(outcome)) as MatchRecord).report).toBe('warriors_regular_wins_2014_2018');
    expect(queryMatchFor(root, ['warriors_regular_season_wins_2014_2018'], 'another query')).toBeUndefined();
    expect(queryMatchFor(root, ['warriors_regular_season_wins_2014_2018'])).toBeUndefined();
  });

  it('prefers its comparison of the SQL it has now over one of an older version', async () => {
    const root = project();
    await comparedAs(root, 'wins', '2026-11-12T10:00:00Z', 'select season, wins from games where 1 = 0');
    const current = await comparedAs(root, 'wins', '2026-11-11T10:00:00Z');
    expect((queryMatchFor(root, ['wins'], fingerprint(current)) as MatchRecord).comparedAt).toBe('2026-11-11T10:00:00.000Z');
    // Without the SQL it has now, its newest stands, and the receipt checks it against the query.
    expect((queryMatchFor(root, ['wins']) as MatchRecord).comparedAt).toBe('2026-11-12T10:00:00.000Z');
  });

  it('says so when its record file can\'t be read', () => {
    const root = project();
    mkdirSync(join(root, 'semantic-layer/report-matches/query'), { recursive: true });
    writeFileSync(join(root, 'semantic-layer/report-matches/query/wins.yaml'), 'matches: [');
    expect(queryMatchFor(root, ['wins'], 'x')).toBe('unreadable');
  });
});

describe('V2 retest: the comparison in effect when it was certified is the last one before it', () => {
  // The tester's 11 Nov sequence: the old report (Matches), an edited copy with 2016 changed (Differs), the old
  // report again (Matches), then Certify.
  const name = 'warriors_regular_season_wins_2014_2018';
  const sql = 'select season, wins from games';
  const rows = [[2014, 67], [2015, 73], [2016, 67], [2017, 58], [2018, 57]].map(([season, wins]) => ({ SEASON: season, WINS: wins }));
  const original = { name: 'warriors_regular_wins_2014_2018.csv', bytes: Buffer.from('SEASON,WINS\n2014,67\n2015,73\n2016,67\n2017,58\n2018,57\n') };
  const edited = { name: 'warriors_regular_wins_2014_2018_edited.csv', bytes: Buffer.from('SEASON,WINS\n2014,67\n2015,73\n2016,66\n2017,58\n2018,57\n') };
  const certifiedAt = '2026-11-11T12:44:27.000Z';
  async function compare(root: string, file: typeof original, now: string) {
    const outcome = await runComparison({ file, query: name }, { ...deps(rows, sql), savedQuery: async (asked) => ({ name: asked, sql, variables: {} }), now: new Date(now) });
    writeMatchRecords(root, outcome, { comparedBy: 'TEST_ADMIN', via: 'screen' });
    return outcome;
  }
  async function sequence(root: string) {
    await compare(root, original, '2026-11-11T12:30:00Z');
    await compare(root, edited, '2026-11-11T12:35:00Z');
    return compare(root, original, '2026-11-11T12:40:00Z');
  }
  const MATCHES = 'Matches warriors_regular_wins_2014_2018 · every value compared (5 of 5 at whole numbers, 2026-11-11)';
  const OLD_DIFFERS = 'Differs from warriors_regular_wins_2014_2018_edited, 2026-11-11: 4 of 5 values at whole numbers';

  it('certifying after match, differ, match names the match, with the old report\'s file', async () => {
    const root = project();
    const last = await sequence(root);
    const found = queryMatchFor(root, [name], last.querySha256.query!) as MatchRecord;
    expect(found).toMatchObject({ verdict: 'matches', report: 'warriors_regular_wins_2014_2018', comparedAt: '2026-11-11T12:40:00.000Z' });
    expect(receiptLines(found, false)).toEqual({ checks: [MATCHES], warnings: [] });
    // The page's "Last compared" and a CLI certification read the same rule.
    expect((queryMatchFor(root, [name]) as MatchRecord).report).toBe('warriors_regular_wins_2014_2018');
    expect((latestMatch(root, 'query', name) as MatchRecord).report).toBe('warriors_regular_wins_2014_2018');
  });

  it('gives each comparison\'s words with the moment it was made, so the screen says its day on the viewer\'s clock (V18 p8)', async () => {
    const root = project();
    await sequence(root);
    const lines = queryReportLines(root, name);
    // The receipt's line and the page's line of the same comparison both carry its moment.
    expect(lines).toContainEqual({ words: MATCHES, comparedAt: '2026-11-11T12:40:00.000Z' });
    expect(lines.filter((line) => line.comparedAt === '2026-11-11T12:35:00.000Z').map((line) => line.words)).toEqual([expect.stringMatching(/^Differs from warriors_regular_wins_2014_2018_edited, 2026-11-11: 1 of 5 values differs/)]);
    expect(queryReportLines(root, 'no_such_query')).toEqual([]);
    writeFileSync(join(root, 'semantic-layer', 'report-matches', 'query', `${name}.yaml`), 'matches: [{verdict: maybe}]', 'utf-8');
    expect(queryReportLines(root, name)).toEqual([]);
  });

  it('a Differs made last is the one in effect, whichever file it was with', async () => {
    const root = project();
    await sequence(root);
    await compare(root, edited, '2026-11-11T12:42:00Z');
    expect((queryMatchFor(root, [name]) as MatchRecord).report).toBe('warriors_regular_wins_2014_2018_edited');
  });

  it('a later look at fewer rows of the same SQL does not replace a Differs', () => {
    const at = (verdict: MatchRecord['verdict'], comparedAt: string, extra: Partial<MatchRecord> = {}) => ({ report: 'x', verdict, comparedAt, querySha256: 'same', scope: 'all rows', rows: { inFile: 5 }, ...extra }) as MatchRecord;
    const wide = at('differs', '2026-11-11T12:35:00Z', { report: 'edited' });
    const fewer = at('matches', '2026-11-11T12:40:00Z', { rows: { inFile: 4 } as MatchRecord['rows'] });
    expect(queryStandingRecord([fewer, wide])).toBe(wide);
    // A full comparison after it does.
    const full = at('matches', '2026-11-11T12:41:00Z');
    expect(queryStandingRecord([full, fewer, wide])).toBe(full);
  });

  it('counts a Differs as its result does: the values that differ, and where the first one is', async () => {
    const root = project();
    const outcome = await compare(root, edited, '2026-11-11T12:35:00Z');
    // The fresh result: "Differs: 1 of 5 values (row 2016, WINS). 5 of 5 rows found."
    expect(outcome.comparison.values).toEqual({ compared: 5, equal: 4 });
    expect(outcome.comparison.differences.map((item) => [item.key.join(' · '), item.column])).toEqual([['2016', 'WINS']]);
    const [record] = readMatchRecords(root, 'query', name);
    expect(record!.firstDifferingColumn).toBe('WINS');
    // Only the column: a row's key is a value, and the record is tracked in git.
    expect(JSON.stringify(record)).not.toContain('"2016"');
    expect(matchWords(record!)).toBe('Differs from warriors_regular_wins_2014_2018_edited, 2026-11-11: 1 of 5 values differs (in WINS) at whole numbers');
    expect(receiptLines(record!, false).warnings).toEqual([matchWords(record!)]);
  });

  it('says how many differ, and which rows were found, for other differences', () => {
    const base = { report: 'r', comparedAt: '2026-11-11T12:00:00Z', precision: 'whole numbers', scope: 'all rows', rows: { inFile: 5, inBoth: 5, onlyInFile: 0, onlyInZLens: 0, emptySetAside: 0, totalsSetAside: 0 } } as unknown as MatchRecord;
    expect(matchWords({ ...base, verdict: 'differs', values: { compared: 10, equal: 7 }, firstDifferingColumn: 'WINS' })).toBe('Differs from r, 2026-11-11: 3 of 10 values differ (first in WINS) at whole numbers');
    // A record made before V2 has no column: the count alone.
    expect(matchWords({ ...base, verdict: 'differs', values: { compared: 5, equal: 4 } })).toBe('Differs from r, 2026-11-11: 1 of 5 values differs at whole numbers');
    const missing = { ...base.rows, inBoth: 4, onlyInFile: 1 };
    expect(matchWords({ ...base, verdict: 'differs', values: { compared: 4, equal: 4 }, rows: missing })).toBe('Differs from r, 2026-11-11: 4 of 5 rows found; all 4 values in them match at whole numbers');
    expect(matchWords({ ...base, verdict: 'differs', values: { compared: 5, equal: 5 }, rows: { ...base.rows, onlyInZLens: 2 } })).toBe('Differs from r, 2026-11-11: 5 of 5 rows found, 2 more in ZLens; all 5 values in them match at whole numbers');
    expect(matchWords({ ...base, verdict: 'differs', values: { compared: 4, equal: 3 }, rows: missing, firstDifferingColumn: 'WINS' })).toBe('Differs from r, 2026-11-11: 1 of 4 values differs (in WINS) at whole numbers, 4 of 5 rows found');
    expect(matchWords({ ...base, verdict: 'not-proven', values: { compared: 5, equal: 3 } })).toBe('Not proven against r, 2026-11-11: 3 of 5 values equal at whole numbers');
    // A match's count was never in doubt.
    expect(matchWords({ ...base, verdict: 'matches', values: { compared: 5, equal: 5 }, scope: "the file's rows" })).toBe("Matches r, 2026-11-11: 5 of 5 values at whole numbers, only the file's rows");
  });

  describe('a receipt written under the earlier rule', () => {
    const legacy = (lines: { checks?: string[]; warnings?: string[] }, at = certifiedAt) => ({ certifiedAt: at, checks: ['metadata', 'run', ...(lines.checks ?? [])], warnings: lines.warnings ?? [] });

    it('is rebuilt from the records as certifying writes it now: the match, with the old report\'s file', async () => {
      const root = project();
      await sequence(root);
      // A comparison after certifying is "since certified", never part of the receipt.
      await compare(root, edited, '2026-11-14T12:20:00Z');
      expect(receiptCorrection(readMatchRecords(root, 'query', name), legacy({ warnings: [OLD_DIFFERS] }))).toEqual({ replaces: [OLD_DIFFERS], checks: [MATCHES], warnings: [] });
    });

    it('stands when the comparison it names was the one in effect', async () => {
      const root = project();
      await sequence(root);
      await compare(root, edited, '2026-11-11T12:42:00Z');
      expect(receiptCorrection(readMatchRecords(root, 'query', name), legacy({ warnings: [OLD_DIFFERS] }))).toBeUndefined();
    });

    it('stands when it says why it did not count, was written since, or names nothing on record', async () => {
      const root = project();
      await sequence(root);
      const records = readMatchRecords(root, 'query', name);
      expect(receiptCorrection(records, legacy({ warnings: [`${OLD_DIFFERS}. Changed since compared.`] }))).toBeUndefined();
      expect(receiptCorrection(records, legacy({ warnings: ['Differs from warriors_regular_wins_2014_2018_edited, 2026-11-11: 1 of 5 values differs (in WINS) at whole numbers'] }))).toBeUndefined();
      expect(receiptCorrection(records, legacy({ checks: [MATCHES] }))).toBeUndefined();
      expect(receiptCorrection(records, legacy({ warnings: ['Differs from another_report, 2026-11-11: 4 of 5 values at whole numbers'] }))).toBeUndefined();
      expect(receiptCorrection(records, legacy({ warnings: [OLD_DIFFERS] }, 'not a date'))).toBeUndefined();
    });
  });
});
