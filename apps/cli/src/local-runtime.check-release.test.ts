import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { load as loadYaml } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { QueryExecutor } from '@zlens/connectors';
import { blockCompanionRelativePath } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';

/**
 * The check release, end to end on a real SQLite file of our own: a moved
 * report's tiles pasted as SQL, its Tableau crosstabs compared in one go, the
 * matches certified, the page built. Three tiles carry the faults a move
 * really makes (a join that drops rows, a filter off by one day, a rounding
 * the old report did not do) and each is caught; a total exported at one
 * decimal matches to the displayed precision. Without the switch none of it
 * exists: the paths answer as any unknown path, and the launch check is as before.
 */

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const REGIONS = ['East', 'West', 'North', 'South'];

interface Order { id: number; customer: number; region: string; day: string; amount: number }

/** 40 orders over 10 days from 28 May; customers 9 and 10 are not in the customer table. */
function orders(): Order[] {
  return Array.from({ length: 40 }, (_, index) => {
    const id = index + 1;
    const day = new Date(Date.UTC(2026, 4, 28 + (id % 10))).toISOString().slice(0, 10);
    return { id, customer: (id % 10) + 1, region: REGIONS[id % 4]!, day, amount: 10 + ((id * 37) % 100) + (id % 7) * 0.25 + (id % 3) * 0.01 };
  });
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-check-release-'));
  roots.push(root);
  const db = new Database(join(root, 'shop.sqlite'));
  db.exec('CREATE TABLE customers (customer_id INTEGER, name TEXT); CREATE TABLE orders (order_id INTEGER, customer_id INTEGER, region TEXT, order_date TEXT, amount REAL)');
  const customer = db.prepare('INSERT INTO customers VALUES (?, ?)');
  for (let id = 1; id <= 8; id += 1) customer.run(id, `Customer ${id}`);
  const order = db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?)');
  for (const row of orders()) order.run(row.id, row.customer, row.region, row.day, row.amount);
  db.close();
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'shop', connections: { default: { driver: 'sqlite', filepath: './shop.sqlite' } } }));
  return root;
}

/** The moved dashboard's tiles, as a team pastes them. Three carry a fault. */
const TILES = `-- name: Revenue by Region
SELECT region, SUM(amount) AS revenue FROM orders GROUP BY region ORDER BY region;

-- name: Orders by Region
-- Fault: an inner join to customers drops the orders of customers 9 and 10.
SELECT o.region, COUNT(*) AS orders FROM orders o JOIN customers c ON c.customer_id = o.customer_id GROUP BY o.region ORDER BY o.region;

-- name: Revenue since June
-- Fault: > where the report has >=, so 1 June is left out.
SELECT region, SUM(amount) AS revenue FROM orders WHERE order_date > '2026-06-01' GROUP BY region ORDER BY region;

-- name: Average Order by Region
-- Fault: rounded to whole numbers; the report shows two decimals of the true average.
SELECT region, ROUND(AVG(amount), 0) AS average_order FROM orders GROUP BY region ORDER BY region;

-- name: Total Revenue
SELECT SUM(amount) AS total_revenue FROM orders;

-- name: Customer Count
SELECT COUNT(*) AS customers FROM customers;
`;

const money = (value: number, decimals: number) => value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

/** The old report's numbers, computed the way the report computed them. */
function oldReport() {
  const rows = orders();
  const byRegion = (pick: (rows: Order[]) => number) => REGIONS.slice().sort().map((region) => [region, pick(rows.filter((row) => row.region === region))] as const);
  const sum = (list: Order[]) => list.reduce((total, row) => total + row.amount, 0);
  return {
    revenue: byRegion(sum),
    orders: byRegion((list) => list.length),
    sinceJune: byRegion((list) => sum(list.filter((row) => row.day >= '2026-06-01'))),
    average: byRegion((list) => sum(list) / list.length),
    total: sum(rows),
  };
}

/** A Tableau crosstab: UTF-16LE with its mark, tab separated, numbers as the worksheet formats them. */
function crosstab(headers: string[], rows: Array<readonly (string | number)[]>, decimals: number[]): string {
  const lines = [headers.join('\t'), ...rows.map((row) => row.map((cell, index) => (typeof cell === 'number' ? money(cell, decimals[index] ?? 0) : cell)).join('\t'))];
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf16le')]).toString('base64');
}

const form = (sheet: string, extra: Record<string, unknown> = {}) => ({ tool: 'tableau', sheet, signedInAs: 'analyst.one', filters: 'none', exportedAt: '2026-12-03T10:00', ...extra });

async function serve(root: string, options: { checkRelease?: boolean; snowflake?: boolean } = {}) {
  const port = await startLocalServer({
    rootDir: root,
    projectRoot: root,
    executor: new QueryExecutor(),
    preferredPort: 0,
    host: '127.0.0.1',
    ...(options.checkRelease !== undefined ? { checkRelease: options.checkRelease } : {}),
    ...(options.snowflake ? { snowflakeIngress: {}, snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 }, snowflakeAppQuery: fakeSnowflake } : {}),
    captureServer: (created) => { servers.push(created); },
  });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* a page, not JSON */ }
    return { status: response.status, body: parsed };
  };
  return { call };
}

const fakeSnowflake: SnowflakeAppQuery = async (sql) => {
  if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'JSMITH' }];
  if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
  if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'INFORMATION_SCHEMA' }, { name: 'PUBLIC' }];
  if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'ORDERS' }];
  return [];
};

/** Paste the tiles and save them as drafts, as the screen does through the import routes. */
async function bringInTiles(call: Awaited<ReturnType<typeof serve>>['call']) {
  const session = await call('POST', '/api/block-studio/imports', { inputMode: 'paste', sourceKind: 'raw-sql', sources: [{ path: 'sales-review.sql', content: TILES }], domain: 'sales', owner: 'analyst' });
  expect(session.status, JSON.stringify(session.body)).toBe(200);
  const saved = await call('POST', `/api/block-studio/imports/${encodeURIComponent(session.body.id)}/save-all`);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.saved).toHaveLength(6);
  const created = await call('POST', '/api/check-release/runs', { report: 'Sales review', tool: 'tableau', importId: session.body.id, tiles: saved.body.saved });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.run as { id: string; rows: Array<Record<string, any>> };
}

function filesUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path)) {
      const full = join(path, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full));
    }
  };
  walk(join(root, dir));
  return out;
}

describe('without the switch (every standard ZLens)', () => {
  it('has no check release: its paths answer as any unknown path, and the launch check is as before', async () => {
    const root = project();
    const { call } = await serve(root);
    const unknown = await call('POST', '/api/no-such-route', {});
    const check = await call('POST', '/api/check-release/runs', { report: 'Sales review', tool: 'tableau', tiles: [] });
    expect(check.status).toBe(unknown.status);
    expect(check.body).toEqual(unknown.body);
    expect((await call('GET', '/api/check-release/runs')).status).toBe((await call('GET', '/api/no-such-route')).status);
    const launch = (await call('GET', '/api/onboarding/launch')).body;
    expect(launch).not.toHaveProperty('checkRelease');
  });

  it('is on in the ZLens app for Snowflake, and says so in the launch check', async () => {
    const root = project();
    const { call } = await serve(root, { snowflake: true });
    const launch = (await call('GET', '/api/onboarding/launch', undefined, { 'Sf-Context-Current-User': 'JSMITH' })).body;
    expect(launch).toMatchObject({ snowflakeAppManaged: true, checkRelease: true });
  });
});

describe('checking a moved report, with the switch on', () => {
  it('compares every export at once, catches each seeded fault, certifies only what matches, and builds the page', async () => {
    const root = project();
    const { call } = await serve(root, { checkRelease: true });
    const run = await bringInTiles(call);
    expect(run.rows.map((row) => [row.name, row.state])).toEqual([
      ['Revenue By Region', 'not-checked'], ['Orders By Region', 'not-checked'], ['Revenue Since June', 'not-checked'],
      ['Average Order By Region', 'not-checked'], ['Total Revenue', 'not-checked'], ['Customer Count', 'not-checked'],
    ]);

    const old = oldReport();
    const compared = await call('POST', `/api/check-release/runs/${run.id}/compare`, {
      files: [
        { name: 'Revenue by Region_crosstab.csv', base64: crosstab(['Region', 'Revenue'], old.revenue, [0, 2]), form: form('Revenue by Region') },
        // Paired by the file's name: the form names the sheet by its tab, which no tile is called.
        { name: 'orders_by_region_crosstab.csv', base64: crosstab(['Region', 'Orders'], old.orders, [0, 0]), form: form('Sheet 3') },
        { name: 'since-june.csv', base64: crosstab(['Region', 'Revenue'], old.sinceJune, [0, 2]), form: form('Revenue since June') },
        { name: 'average.csv', base64: crosstab(['Region', 'Average Order'], old.average, [0, 2]), form: form('Average Order by Region', { refreshedAt: '2026-12-03T06:00' }) },
        // One column, shown at one decimal without grouping. (A one-column file whose number is grouped, 2,412.3,
        // is read as comma separated by the standard export reader today; its fix is a separate change.)
        { name: 'total.csv', base64: crosstab(['Total Revenue'], [[old.total.toFixed(1)]], [1]), form: form('Total Revenue') },
        { name: 'profit.csv', base64: crosstab(['Region', 'Profit'], [['East', 1]], [0, 0]), form: form('Profit') },
        { name: 'margin.csv', base64: crosstab(['Region', 'Margin'], [['East', 1]], [0, 0]), form: { tool: 'tableau', sheet: 'Margin' } },
      ],
    });
    expect(compared.status, JSON.stringify(compared.body)).toBe(200);
    const results = Object.fromEntries((compared.body.results as Array<Record<string, any>>).map((result) => [result.fileName, result]));
    expect(results['orders_by_region_crosstab.csv']).toMatchObject({ tileName: 'Orders By Region', matchedBy: 'file name', verdict: 'differs' });
    expect(results['profit.csv'].stopped).toContain('No tile is named like "Profit"');
    expect(results['margin.csv'].stopped).toContain('Its form is not complete: Say who was signed in to Tableau when exporting');

    const rows = Object.fromEntries((compared.body.run.rows as Array<Record<string, any>>).map((row) => [row.name, row]));
    // Correct: matches, to the precision the crosstab prints.
    expect(rows['Revenue By Region']).toMatchObject({ state: 'matches', why: '4 values in 4 rows match the Tableau export, to the displayed precision (2 decimals).' });
    // A total the worksheet shows at one decimal matches to that precision, and the result says so.
    expect(rows['Total Revenue'], JSON.stringify(rows['Total Revenue'])).toMatchObject({ state: 'matches' });
    expect(rows['Total Revenue'].why).toContain('to the displayed precision (1 decimal)');
    expect(rows['Total Revenue'].notes[0]).toBe('Tableau rounds an export to the display format, so the values were compared to the displayed precision (1 decimal).');
    // Dropped join: fewer orders in every region that has a missing customer.
    expect(rows['Orders By Region'].state).toBe('differs');
    expect(rows['Orders By Region'].largest).toMatchObject({ column: 'Orders' });
    expect(rows['Orders By Region'].largest.gap).toBeLessThan(0);
    // Wrong filter: the regions with orders on 1 June are lower.
    expect(rows['Revenue Since June'].state).toBe('differs');
    expect(['East', 'North']).toContain(rows['Revenue Since June'].largest.row);
    // Rounding: whole numbers against a report that shows two decimals.
    expect(rows['Average Order By Region'].state).toBe('differs');
    expect(Math.abs(rows['Average Order By Region'].largest.gap)).toBeLessThanOrEqual(0.5);
    expect(rows['Average Order By Region'].notes).toEqual(expect.arrayContaining([expect.stringContaining('extract refreshed 2026-12-03T06:00')]));
    // No export: not checked.
    expect(rows['Customer Count']).toMatchObject({ state: 'not-checked', why: 'No export was compared with it.' });
    expect(compared.body.run.counts).toEqual({ matches: 2, differs: 3, notChecked: 1, certified: 0 });
    expect(compared.body.run.unmatched.map((item: { fileName: string }) => item.fileName)).toEqual(['profit.csv', 'margin.csv']);

    // The form went with the comparison, in the person's private folder; the record in the project keeps no form.
    const records = filesUnder(root, 'semantic-layer/report-matches');
    expect(records).toHaveLength(5);
    const recorded = records.map((file) => readFileSync(join(root, file), 'utf-8')).join('\n');
    expect(recorded).not.toContain('analyst.one');
    const details = filesUnder(root, '.dql/local/private/comparisons');
    expect(details.map((file) => JSON.parse(readFileSync(join(root, file), 'utf-8')).exportForm?.signedInAs)).toEqual(Array(5).fill('analyst.one'));

    // Certify all that match: the two matches, and nothing else.
    const certified = await call('POST', `/api/check-release/runs/${run.id}/certify`, {});
    expect(certified.status, JSON.stringify(certified.body)).toBe(200);
    expect(certified.body.counts).toEqual({ certified: 2, alreadyCertified: 0, skipped: 4, refused: 0 });
    const outcomes = Object.fromEntries((certified.body.results as Array<Record<string, any>>).map((result) => [result.name, result]));
    expect(outcomes['Orders By Region']).toMatchObject({ outcome: 'skipped', why: 'It differs from the export.' });
    expect(outcomes['Customer Count']).toMatchObject({ outcome: 'skipped', why: 'No export was compared with it.' });
    expect(certified.body.run.counts).toMatchObject({ certified: 2 });

    // The receipt carries the certificate line, with the identity and the precision, and the standard match line.
    const revenuePath: string = outcomes['Revenue By Region'].path;
    expect(revenuePath).not.toContain('_drafts');
    const receipt = (loadYaml(readFileSync(join(root, blockCompanionRelativePath(root, revenuePath)!), 'utf-8')) as { certification: { via: string; checks: string[] } }).certification;
    expect(receipt.via).toBe('sql-import');
    // Both lines date the comparison by when it ran, so the expected day comes from the comparison itself, never from
    // the test's own clock: the certificate line writes the day of its UTC timestamp, the standard match line the day
    // on this computer's calendar (report-match/record.ts).
    const comparedAt = String(rows['Revenue By Region'].comparedAt);
    expect(Number.isNaN(Date.parse(comparedAt))).toBe(false);
    const comparedLocal = new Date(comparedAt);
    const localDay = `${comparedLocal.getFullYear()}-${String(comparedLocal.getMonth() + 1).padStart(2, '0')}-${String(comparedLocal.getDate()).padStart(2, '0')}`;
    expect(receipt.checks[0]).toBe(`Matches the Tableau export of the worksheet Revenue by Region on these cells: 4 values in 4 rows (Revenue), exported 2026-12-03T10:00, as analyst.one, to the displayed precision (2 decimals). No filters were on screen. Compared ${comparedAt.slice(0, 10)}.`);
    expect(receipt.checks).toContain(`Matches Sales review · Revenue by Region (Tableau) · every value compared (4 of 4 at 2 decimals, ${localDay})`);
    expect(receipt.checks.join('\n')).not.toMatch(/equivalent|converts|migrates/i);

    // Certifying again changes nothing.
    const again = await call('POST', `/api/check-release/runs/${run.id}/certify`, {});
    expect(again.body.counts).toMatchObject({ certified: 0, alreadyCertified: 2 });

    // The page: every tile, each labelled by its own query's state.
    const page = await call('POST', `/api/check-release/runs/${run.id}/page`, {});
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    expect(page.body.page).toMatchObject({ ok: true, name: 'Sales review', tiles: 6, drafts: 4 });
    const dashboardFile = filesUnder(root, '.').find((file) => file.endsWith('.dqld') && readFileSync(join(root, file), 'utf-8').includes('report_check'));
    expect(dashboardFile).toBeTruthy();
    const tiles: Array<Record<string, any>> = [];
    const collect = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === 'object') {
        const record = value as Record<string, any>;
        if (Array.isArray(record.sourceEvidence)) tiles.push(record);
        else Object.values(record).forEach(collect);
      }
    };
    collect(JSON.parse(readFileSync(join(root, dashboardFile!), 'utf-8')));
    const byTitle = Object.fromEntries(tiles.map((tile) => [tile.title, tile]));
    expect(Object.keys(byTitle).sort()).toEqual(['Average Order By Region', 'Customer Count', 'Orders By Region', 'Revenue By Region', 'Revenue Since June', 'Total Revenue']);
    expect(byTitle['Total Revenue']).toMatchObject({ trustState: 'certified', viz: { type: 'kpi' }, block: { blockId: 'Total Revenue' } });
    expect(byTitle['Revenue By Region']).toMatchObject({ trustState: 'certified', viz: { type: 'bar' } });
    expect(byTitle['Orders By Region']).toMatchObject({ trustState: 'review_required' });
    expect(byTitle['Orders By Region'].sourceEvidence[0]).toMatchObject({ kind: 'report_check', reason: expect.stringContaining('Not certified: 4 values of 4 differ from the Tableau export. Largest:') });
    expect(byTitle['Customer Count'].sourceEvidence[0].reason).toBe('Not certified: No export was compared with it.');
  });

  it('never certifies a tile whose SQL changed after it matched', async () => {
    const root = project();
    const { call } = await serve(root, { checkRelease: true });
    const run = await bringInTiles(call);
    const old = oldReport();
    await call('POST', `/api/check-release/runs/${run.id}/compare`, {
      files: [{ name: 'revenue.csv', base64: crosstab(['Region', 'Revenue'], old.revenue, [0, 2]), form: form('Revenue by Region') }],
    });
    const tile = run.rows.find((row) => row.name === 'Revenue By Region')!;
    const file = join(root, tile.path);
    writeFileSync(file, readFileSync(file, 'utf-8').replace('GROUP BY region', "WHERE region <> 'West' GROUP BY region"));
    const checklist = await call('GET', `/api/check-release/runs/${run.id}`);
    expect(checklist.body.run.rows.find((row: Record<string, any>) => row.name === 'Revenue By Region')).toMatchObject({ state: 'not-checked', why: expect.stringContaining('Its SQL changed after it was compared') });
    const certified = await call('POST', `/api/check-release/runs/${run.id}/certify`, {});
    expect(certified.body.counts.certified).toBe(0);
    expect(certified.body.results.find((result: Record<string, any>) => result.name === 'Revenue By Region')).toMatchObject({ outcome: 'skipped', why: expect.stringContaining('Its SQL changed') });
  });

  it('lists the person\'s checks, and refuses what is not a check', async () => {
    const root = project();
    const { call } = await serve(root, { checkRelease: true });
    const run = await bringInTiles(call);
    expect((await call('GET', '/api/check-release/runs')).body.runs).toEqual([expect.objectContaining({ id: run.id, report: 'Sales review', tool: 'tableau', tiles: 6, exports: 0 })]);
    // A page on the Snowflake ingress asks for a long request: a quick answer comes back as it is.
    const asked = await call('GET', `/api/check-release/runs/${run.id}`, undefined, { Prefer: 'respond-async, wait=20' });
    expect(asked.status).toBe(200);
    expect(asked.body.run.id).toBe(run.id);
    expect((await call('GET', '/api/check-release/runs/chk_0000000000000000')).status).toBe(404);
    expect((await call('GET', '/api/check-release/runs/../../etc')).status).toBeGreaterThanOrEqual(400);
    expect((await call('POST', '/api/check-release/runs', { report: 'x', tool: 'looker', tiles: [] })).body.error).toContain('tableau or powerbi');
    expect((await call('POST', '/api/check-release/runs', { report: 'x', tool: 'tableau', tiles: [{ path: 'blocks/none.dql' }] })).body.error).toBe('There is no saved query at blocks/none.dql.');
  });
});

describe('checking the same report again', () => {
  it('reuses the saved queries whose SQL is the pasted SQL, and leaves out one whose SQL is not, saying why', async () => {
    const root = project();
    const { call } = await serve(root, { checkRelease: true });
    const first = await bringInTiles(call);
    expect(first.rows).toHaveLength(6);

    // The same report pasted again, one tile's SQL changed since.
    const pasted = TILES.replace('ROUND(AVG(amount), 0)', 'AVG(amount)');
    const session = await call('POST', '/api/block-studio/imports', { inputMode: 'paste', sourceKind: 'raw-sql', sources: [{ path: 'sales-review.sql', content: pasted }], domain: 'sales', owner: 'analyst' });
    const saved = await call('POST', `/api/block-studio/imports/${encodeURIComponent(session.body.id)}/save-all`);
    // The import itself is unchanged: an existing name is still its BLOCK_EXISTS.
    expect(saved.body.saved).toHaveLength(0);
    expect(saved.body.errors.map((item: { error: string }) => item.error)).toEqual(Array(6).fill('BLOCK_EXISTS'));

    const second = await call('POST', '/api/check-release/runs', { report: 'Sales review', tool: 'tableau', importId: session.body.id, tiles: saved.body.saved });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.reused).toEqual(['Revenue By Region', 'Orders By Region', 'Revenue Since June', 'Total Revenue', 'Customer Count']);
    expect(second.body.leftOut).toEqual([{
      name: 'Average Order By Region',
      why: 'A saved query named Average Order By Region already exists with other SQL, so this tile was left out. Change its SQL in Saved queries and compare again in the check that has it, or give the tile another name.',
    }]);
    expect(second.body.run.rows.map((row: { path: string }) => row.path)).toEqual(first.rows.filter((row) => row.name !== 'Average Order By Region').map((row) => row.path));

    // Every tile's SQL changed: nothing to check, and the answer says why.
    const changed = await call('POST', '/api/block-studio/imports', { inputMode: 'paste', sourceKind: 'raw-sql', sources: [{ path: 'one.sql', content: '-- name: Total Revenue\nSELECT SUM(amount) * 2 AS total_revenue FROM orders;\n' }], domain: 'sales', owner: 'analyst' });
    await call('POST', `/api/block-studio/imports/${encodeURIComponent(changed.body.id)}/save-all`);
    const refused = await call('POST', '/api/check-release/runs', { report: 'Sales review', tool: 'tableau', importId: changed.body.id, tiles: [] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain('A saved query named Total Revenue already exists with other SQL');
  });
});

describe('checking a report moved from Power BI, with its "Export data" files', () => {
  /** Power BI's CSV: UTF-8 with its mark, comma separated, numbers unformatted, headers as the visual names its fields. */
  const powerBiCsv = (lines: Array<string | Array<string | number>>) => Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(`${lines.map((line) => (Array.isArray(line) ? line.join(',') : line)).join('\r\n')}\r\n`, 'utf8'),
  ]).toString('base64');
  const pbiForm = (sheet: string, extra: Record<string, unknown> = {}) => ({ tool: 'powerbi', sheet, signedInAs: 'analyst.one', filters: 'none', exportedAt: '2026-12-03T10:00', refreshedAt: '2026-12-03T06:00', ...extra });

  it('compares summarized, filtered, card and underlying data exports, and offers the pairing or key it cannot assume', async () => {
    const root = project();
    const { call } = await serve(root, { checkRelease: true });
    const tiles = `${TILES}\n-- name: Order Details\nSELECT order_id, customer_id, region, amount FROM orders ORDER BY order_id;\n`;
    const session = await call('POST', '/api/block-studio/imports', { inputMode: 'paste', sourceKind: 'raw-sql', sources: [{ path: 'sales-review.sql', content: tiles }], domain: 'sales', owner: 'analyst' });
    const saved = await call('POST', `/api/block-studio/imports/${encodeURIComponent(session.body.id)}/save-all`);
    const created = await call('POST', '/api/check-release/runs', { report: 'Sales review', tool: 'powerbi', importId: session.body.id, tiles: saved.body.saved });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const runId: string = created.body.run.id;

    const rows = orders();
    const sum = (list: Order[]) => list.reduce((total, row) => total + row.amount, 0);
    // Sums as Power BI prints a Fixed decimal column. A double written in full (508.10999999999996) differs from the
    // same sum added in another order in its last digits; comparing it at its own precision is #454.
    const fixed = (value: number) => String(Math.round(value * 100) / 100);
    const byRegion = (pick: (list: Order[]) => number, print: (value: number) => string = fixed) => REGIONS.slice().sort().map((region) => [region, print(pick(rows.filter((row) => row.region === region)))]);
    const files = {
      // Summarized data, a renamed measure: its header is the measure's name.
      revenue: { name: 'Revenue by Region.csv', base64: powerBiCsv([['Region', 'Revenue'], ...byRegion(sum)]), form: pbiForm('Revenue by Region') },
      // Summarized data, implicit measures: the headers read "Count of order_id" and "Average of amount".
      orders: { name: 'Orders by Region.csv', base64: powerBiCsv([['region', 'Count of order_id'], ...byRegion((list) => list.length, String)]), form: pbiForm('Orders by Region') },
      average: { name: 'Average Order by Region.csv', base64: powerBiCsv([['region', 'Average of amount'], ...byRegion((list) => sum(list) / list.length, String)]), form: pbiForm('Average Order by Region') },
      // A visual with a date filter: the Applied filters block comes first, and the tile's SQL applies it.
      sinceJune: {
        name: 'Revenue since June.csv',
        base64: powerBiCsv(['Applied filters:', 'order_date is on or after 6/1/2026', '', ['Region', 'Revenue'], ...byRegion((list) => sum(list.filter((row) => row.day >= '2026-06-01')))]),
        form: pbiForm('Revenue since June', { filters: 'order_date is on or after 6/1/2026', tileAppliesFilters: true }),
      },
      // A card: one column.
      total: { name: 'Total Revenue.csv', base64: powerBiCsv([['Total Revenue'], [fixed(sum(rows))]]), form: pbiForm('Total Revenue') },
      // Underlying data: the rows behind a table visual, unsummarized.
      details: { name: 'Order Details.csv', base64: powerBiCsv([['order_id', 'customer_id', 'region', 'amount'], ...rows.map((row) => [row.id, row.customer, row.region, String(row.amount)])]), form: pbiForm('Order Details') },
    };
    const first = await call('POST', `/api/check-release/runs/${runId}/compare`, { files: Object.values(files) });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const results = Object.fromEntries((first.body.results as Array<Record<string, any>>).map((result) => [result.fileName, result]));
    const row = (run: { rows: Array<Record<string, any>> }, name: string) => run.rows.find((item) => item.name === name)!;

    expect(row(first.body.run, 'Revenue By Region')).toMatchObject({ state: 'matches' });
    expect(row(first.body.run, 'Total Revenue')).toMatchObject({ state: 'matches' });
    // The filter line is answered by the form, and the seeded fault (> for >=) is still caught.
    expect(row(first.body.run, 'Revenue Since June')).toMatchObject({ state: 'differs' });
    // An implicit measure is not paired unasked: the suggestion comes back, in the screen's words.
    expect(results['Orders by Region.csv']).toMatchObject({ verdict: 'not-proven' });
    expect(row(first.body.run, 'Orders By Region')).toMatchObject({ state: 'not-checked', suggested: { map: { 'Count of order_id': 'orders' } } });
    expect(row(first.body.run, 'Orders By Region').why).toContain('pair them and compare again');
    expect(row(first.body.run, 'Average Order By Region')).toMatchObject({ suggested: { map: { 'Average of amount': 'average_order' } } });
    // Underlying data repeats the region on every row: the id that tells the rows apart is offered as the key.
    expect(results['Order Details.csv'].suggested).toEqual({ keys: ['order_id'] });
    const details = row(first.body.run, 'Order Details');
    expect(details).toMatchObject({ state: 'not-checked', suggested: { keys: ['order_id'] } });
    expect(details.why).toContain('name the column that tells the rows apart as the key');
    expect(details.why).toContain('Compare again with order_id as the key.');
    for (const item of first.body.run.rows as Array<{ why: string }>) expect(item.why).not.toMatch(/--map|--key|--query/);

    // The person accepts each suggestion: the same files, compared again with it.
    const again = await call('POST', `/api/check-release/runs/${runId}/compare`, {
      files: [
        { ...files.orders, map: { 'Count of order_id': 'orders' } },
        { ...files.average, map: { 'Average of amount': 'average_order' } },
        { ...files.details, keys: ['order_id'] },
      ],
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    // The dropped join and the rounding are caught once the columns are paired; the rows behind the table match.
    expect(row(again.body.run, 'Orders By Region')).toMatchObject({ state: 'differs', columns: { map: { 'Count of order_id': 'orders' } } });
    expect(row(again.body.run, 'Average Order By Region')).toMatchObject({ state: 'differs' });
    expect(row(again.body.run, 'Order Details'), JSON.stringify(row(again.body.run, 'Order Details'))).toMatchObject({ state: 'matches', columns: { keys: ['order_id'] } });
    expect(again.body.run.counts).toEqual({ matches: 3, differs: 3, notChecked: 1, certified: 0 });

    // Certify all that match: the three matches, Power BI's words in the certificate.
    const certified = await call('POST', `/api/check-release/runs/${runId}/certify`, {});
    expect(certified.body.counts).toMatchObject({ certified: 3, refused: 0 });
    const detailsPath: string = (certified.body.results as Array<Record<string, any>>).find((result) => result.name === 'Order Details')!.path;
    const receipt = (loadYaml(readFileSync(join(root, blockCompanionRelativePath(root, detailsPath)!), 'utf-8')) as { certification: { checks: string[] } }).certification;
    expect(receipt.checks[0]).toMatch(/^Matches the Power BI export of the visual Order Details on these cells: /);
  });
});
