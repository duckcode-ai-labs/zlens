import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tilesDifferingSinceCertified } from './apps-api.js';
import { applyCompanionCertification, buildCertificationReceipt } from './certification-receipt.js';
import { writeMatchRecords } from './report-match/record.js';
import { runComparison } from './report-match/run.js';

/**
 * Bug 16 (30 Nov 2026, Power BI run 2): the Apps card said "All tiles
 * certified" with no warning while the App's page said "1 tile differs from
 * its old report since it was certified". The Apps list now counts those
 * tiles from each saved query's receipt, as the page's run reads it.
 */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const SOURCE = 'block "Orders" {\n  domain = "commerce"\n  status = "certified"\n  query = """SELECT 1 AS n"""\n}\n';

async function compare(root: string, text: string, at: string): Promise<void> {
  const outcome = await runComparison({ file: { name: 'orders-report.csv', bytes: Buffer.from(text) }, query: 'Orders' }, {
    catalog: { metrics: [], dimensions: [] },
    driver: 'duckdb',
    connection: { driver: 'duckdb' },
    worksheet: () => undefined,
    run: async () => ({ rows: [{ n: 1 }], truncated: false }),
    savedQuery: async (name) => ({ name, sql: 'SELECT 1 AS n' }),
    now: new Date(at),
  });
  writeMatchRecords(root, outcome, { comparedBy: 'maria@acme.com', via: 'screen' });
}

describe('the Apps list counts tiles that differ from their old report (bug 16)', () => {
  it('counts every tile on a certified query compared since with a changed export, and none once it matches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dql-apps-drift-'));
    roots.push(root);
    mkdirSync(join(root, 'blocks/commerce'), { recursive: true });
    mkdirSync(join(root, 'semantic-layer/blocks/commerce'), { recursive: true });
    writeFileSync(join(root, 'blocks/commerce/orders.dql'), SOURCE);
    const receipt = buildCertificationReceipt({ source: SOURCE, certifiedBy: 'maria@acme.com', via: 'block-studio', now: new Date('2026-10-21T00:00:00.000Z') });
    writeFileSync(join(root, 'semantic-layer/blocks/commerce/orders.yaml'), applyCompanionCertification('name: Orders\n', 'certified', receipt));
    // A bar chart and a table on the same query, bound by name, and a text tile.
    const pages = [{ layout: { items: [
      { i: 'bar', x: 0, y: 0, w: 6, h: 9, block: { blockId: 'Orders' }, viz: { type: 'bar' } },
      { i: 'table', x: 6, y: 0, w: 3, h: 9, block: { blockId: 'Orders' }, viz: { type: 'table' } },
      { i: 'note', x: 9, y: 0, w: 3, h: 9, text: { markdown: 'How it counts' }, viz: { type: 'text' } },
    ] } }] as never;
    const blocks = [{ name: 'Orders', path: 'blocks/commerce/orders.dql' }] as never;

    expect(tilesDifferingSinceCertified(root, pages, new Map(), blocks)).toBe(0);
    await compare(root, 'n\n2\n', '2026-10-22T00:00:00.000Z');
    expect(tilesDifferingSinceCertified(root, pages, new Map(), blocks)).toBe(2);
    await compare(root, 'n\n1\n', '2026-10-23T00:00:00.000Z');
    expect(tilesDifferingSinceCertified(root, pages, new Map(), blocks)).toBe(0);
  });
});
