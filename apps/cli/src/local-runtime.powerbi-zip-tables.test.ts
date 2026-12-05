import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueryExecutor, QueryResult } from '@zlens/connectors';
import { afterEach, describe, expect, it } from 'vitest';
import { zip } from './bi-import/demo-pbix.test-helper.js';
import { startLocalServer } from './local-runtime.js';

/**
 * The whole-report import (the `powerBiWholeReport` switch): a Power BI project (PBIP) packed as a
 * .zip is matched against the connected database's tables listed live, as a .pbix is, when ZLens
 * has not read the database's tables yet. Found in the live Snowflake run of 4 Dec 2026: the .zip
 * said "ZLens has not read the database's tables yet" while a .pbix in the same project listed them.
 * Our own model and report, written here.
 */

const json = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');

function salesProject(): Buffer {
  const model = {
    name: 'Shop',
    compatibilityLevel: 1567,
    model: {
      tables: [{
        name: 'Sales',
        columns: [{ name: 'AMOUNT', dataType: 'double', sourceColumn: 'AMOUNT' }, { name: 'CHANNEL', dataType: 'string', sourceColumn: 'CHANNEL' }],
        measures: [{ name: 'Total sales', expression: 'SUM(Sales[AMOUNT])' }],
        partitions: [{ name: 'Sales', mode: 'import', source: { type: 'm', expression: ['let', '    Source = Sql.Database("db.example.com", "SHOP"),', '    T = Source{[Schema="main",Item="sales"]}[Data]', 'in', '    T'] } }],
      }],
    },
  };
  const visual = {
    name: 'v',
    visual: {
      visualType: 'tableEx',
      query: { queryState: { Values: { projections: [
        { field: { Column: { Expression: { SourceRef: { Entity: 'Sales' } }, Property: 'CHANNEL' } }, queryRef: 'v.0' },
        { field: { Measure: { Expression: { SourceRef: { Entity: 'Sales' } }, Property: 'Total sales' } }, queryRef: 'v.1' },
      ] } } },
      visualContainerObjects: { title: [{ properties: { text: { expr: { Literal: { Value: "'Sales by channel'" } } } } }] },
    },
  };
  return zip([
    { name: 'Shop.SemanticModel/model.bim', data: json(model) },
    { name: 'Shop.Report/definition.pbir', data: json({ version: '4.0', datasetReference: { byPath: { path: '../Shop.SemanticModel' } } }) },
    { name: 'Shop.Report/definition/report.json', data: json({}) },
    { name: 'Shop.Report/definition/pages/p/page.json', data: json({ name: 'p', displayName: 'Sales' }) },
    { name: 'Shop.Report/definition/pages/p/visuals/v/visual.json', data: json(visual) },
  ]);
}

describe('a Power BI project .zip is matched against the tables listed live (whole-report import)', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function importZip(powerBiWholeReport: boolean) {
    const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-pbip-zip-tables-'));
    tempDirs.push(projectRoot);
    writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'pbip-zip-tables', connections: { default: { driver: 'duckdb', database: ':memory:' } } }));
    const statements: string[] = [];
    const run = async (sql: string): Promise<QueryResult> => {
      statements.push(sql);
      const rows = sql.includes('information_schema.columns')
        ? [
            { table_schema: 'main', table_name: 'sales', column_name: 'AMOUNT', data_type: 'DOUBLE' },
            { table_schema: 'main', table_name: 'sales', column_name: 'CHANNEL', data_type: 'VARCHAR' },
          ]
        : [];
      return { columns: rows.length ? Object.keys(rows[0]!) : [], rows, rowCount: rows.length, executionTimeMs: 1 } as unknown as QueryResult;
    };
    const executor = { executeQuery: run, executePositional: run };
    let server: Server | undefined;
    try {
      const port = await startLocalServer({
        rootDir: projectRoot,
        projectRoot,
        executor: executor as unknown as QueryExecutor,
        connection: { driver: 'duckdb', database: ':memory:' } as never,
        preferredPort: 0,
        powerBiWholeReport,
        captureServer: (created) => { server = created; },
      });
      const response = await fetch(`http://127.0.0.1:${port}/api/block-studio/ai-imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inputMode: 'upload',
          sourceKind: 'raw-sql',
          sources: [{ path: 'shop-project.zip', content: salesProject().toString('base64'), encoding: 'base64' }],
          provider: 'deterministic',
          persistence: 'session-only',
        }),
      });
      return { status: response.status, session: await response.json() as any, statements };
    } finally {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    }
  }

  it('lists the database live for a .zip with the switch on, matches its table and drafts its visual', async () => {
    const { status, session, statements } = await importZip(true);
    expect(status).toBe(200);
    expect(statements.some((sql) => sql.includes('information_schema.columns'))).toBe(true);
    expect(session.reportTables).toEqual([expect.objectContaining({ entity: 'Sales', status: 'matched' })]);
    expect(session.candidates.map((candidate: { name: string }) => candidate.name)).toEqual(['Sales by channel']);
  });

  it('lists nothing for a .zip with the switch off, as before', async () => {
    const { statements } = await importZip(false);
    expect(statements.some((sql) => sql.includes('information_schema.columns'))).toBe(false);
  });
});
