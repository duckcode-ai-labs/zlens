import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { writeWarehouseCatalog } from '@zlens/core';
import { afterEach, describe, expect, it } from 'vitest';
import { blockQueryText, candidateToDqlSource, createBlockStudioImportSession, findImportedReportDraft, loadBlockStudioImportSession, parameterizeSqlForDqlImport, readBlockStudioImportCalculations } from '../block-studio-import.js';
import { readBiFile } from './index.js';
import { readPowerBiLayoutQuestions, readPowerBiLiteral, readPowerBiReportQuestions } from './powerbi-report.js';

/**
 * The fixture is the report part of a .pbix the Power BI service downloaded
 * (30 Nov 2026 demo: TPC-H data typed in, one page filtered on SHIP_YEAR is
 * 1997): its PBIR JSON with neutral page, visual and filter names, and no
 * Connections, DataModel or theme. The test packs it as a .pbix again.
 */
const FIXTURE = join(__dirname, '..', '..', 'test', 'fixtures', 'powerbi-pbix', 'net-revenue-by-nation-1997');

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A stored zip, as a .pbix is. */
function zip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc32(entry.data), 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc32(entry.data), 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, entry.data);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

function fixtureFiles(): Array<{ name: string; data: Buffer }> {
  const files: Array<{ name: string; data: Buffer }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push({ name: relative(FIXTURE, path).split('\\').join('/'), data: readFileSync(path) });
    }
  };
  walk(FIXTURE);
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

/** The demo .pbix: its report, a stand-in for the compressed model, and the parts around them. */
function demoPbix(withModel = true): Buffer {
  return zip([
    { name: 'Version', data: Buffer.from('1.32', 'utf16le') },
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="json" ContentType="" /></Types>') },
    ...(withModel ? [{ name: 'DataModel', data: utf16('STREAM_STORAGE_SIGNATURE_)!@#$%^&*(not a real model') }] : []),
    ...fixtureFiles(),
  ]);
}

const column = (entity: string, property: string) => ({ Column: { Expression: { SourceRef: { Entity: entity } }, Property: property } });
const sum = (entity: string, property: string, fn = 0) => ({ Aggregation: { Expression: column(entity, property), Function: fn } });
const sourced = (property: string) => ({ Column: { Expression: { SourceRef: { Source: 't' } }, Property: property } });
const literal = (value: string) => ({ Literal: { Value: value } });

describe('the report part of a .pbix (PBIR)', () => {
  it('reads each data visual of the demo report as one question, with the page filter', () => {
    const read = readBiFile(demoPbix(), 'reports/net-revenue-by-nation-1997.pbix');
    const report = read.report!;
    expect(report.questions.map((question) => [question.visualType, question.title])).toEqual([
      ['clusteredBarChart', 'Net revenue by nation, 1997'],
      ['cardVisual', 'Line items shipped, 1997'],
      ['cardVisual', 'Total net revenue, 1997'],
      ['tableEx', 'Net revenue by Nation'],
    ]);
    const table = report.questions.find((question) => question.visualType === 'tableEx')!;
    expect(table).toMatchObject({
      page: 'Page 1',
      entity: 'TPCH revenue',
      groupBy: [{ column: 'NATION', label: 'Nation' }],
      values: [{ column: 'NET_REVENUE', aggregate: 'sum', label: 'Net revenue' }],
      orderBy: [{ label: 'Net revenue', descending: true }],
    });
    // The visual's own filter cards have no condition: only the page's filter narrows it.
    expect(table.filters).toEqual([{
      level: 'page',
      entity: 'TPCH revenue',
      column: 'SHIP_YEAR',
      words: 'SHIP_YEAR is 1997',
      condition: { kind: 'compare', column: 'SHIP_YEAR', operator: '=', value: { kind: 'number', value: 1997 } },
    }]);
    expect(table.leftOut).toBeUndefined();
    // A bar chart's names are Power BI's own: what its export's columns are called.
    expect(report.questions[0]!.values[0]!.label).toBe('Sum of NET_REVENUE');
    expect(report.tables).toEqual([{ entity: 'TPCH revenue', columns: ['NATION', 'NET_REVENUE', 'SHIP_YEAR', 'LINE_ITEMS'] }]);
    // The text box shows no data.
    expect(report.otherVisuals).toBe(1);
    expect(read.inventory?.pages).toEqual([{ name: 'Page 1', kind: 'page', visuals: expect.arrayContaining(['tableEx', 'textbox']) }]);
    expect(read.sources).toEqual([]);
  });

  it('lists the compressed model as not read, and only that', () => {
    const read = readBiFile(demoPbix(), 'net-revenue-by-nation-1997.pbix');
    expect(read.skipped).toHaveLength(1);
    expect(read.skipped[0]).toMatchObject({ kind: 'unreadable', sql: 'net-revenue-by-nation-1997.pbix (DataModel)' });
    expect(read.skipped[0]!.reason).toContain('DAX measures');
    expect(read.skipped[0]!.reason).toContain('Power BI template');
    expect(readBiFile(demoPbix(false), 'x.pbix').skipped).toEqual([]);
  });

  it('keeps the old refusal for a .pbix with no report in it', () => {
    const read = readBiFile(zip([{ name: 'DataModel', data: Buffer.from('x') }]), 'model-only.pbix');
    expect(read.report).toBeUndefined();
    expect(read.skipped).toEqual([expect.objectContaining({ kind: 'unreadable', reason: expect.stringContaining('ZLens found no report in this .pbix') })]);
  });

  it('leaves out a visual it cannot draft, saying why', () => {
    const visual = (name: string, body: Record<string, unknown>) => ({
      path: `definition/pages/p/visuals/${name}/visual.json`,
      text: JSON.stringify({ name, visual: { visualType: 'tableEx', query: { queryState: body } } }),
    });
    const report = readPowerBiReportQuestions([
      { path: 'definition/pages/p/page.json', text: JSON.stringify({ name: 'p', displayName: 'Sales' }) },
      visual('measure', { Values: { projections: [{ field: column('Sales', 'Region'), queryRef: 'Sales.Region' }, { field: { Measure: { Expression: { SourceRef: { Entity: 'Sales' } }, Property: 'Total Sales' } }, queryRef: 'Sales.Total Sales' }] } }),
      visual('two-tables', { Values: { projections: [{ field: column('Region', 'Name'), queryRef: 'Region.Name' }, { field: sum('Sales', 'Amount'), queryRef: 'Sum(Sales.Amount)' }] } }),
      visual('median', { Values: { projections: [{ field: sum('Sales', 'Amount', 6), queryRef: 'Median(Sales.Amount)' }] } }),
      visual('hierarchy', { Category: { projections: [{ field: { HierarchyLevel: { Expression: { Hierarchy: { Expression: { PropertyVariationSource: { Expression: { SourceRef: { Entity: 'Sales' } }, Name: 'Variation', Property: 'Order Date' } }, Hierarchy: 'Date Hierarchy' } }, Level: 'Year' } }, queryRef: 'Sales.Order Date.Variation.Date Hierarchy.Year' }] }, Y: { projections: [{ field: sum('Sales', 'Amount'), queryRef: 'Sum(Sales.Amount)' }] } }),
    ]);
    const reasons = Object.fromEntries(report.questions.map((question) => [question.id.split('/')[1], question.leftOut]));
    expect(reasons.measure).toContain('DAX measure Total Sales');
    expect(reasons['two-tables']).toContain("'Region' and 'Sales'");
    expect(reasons.median).toContain('median');
    expect(reasons.hierarchy).toContain('date hierarchy of Order Date (Year)');
    // A table read only by visuals left out has nothing to match.
    expect(report.tables).toEqual([]);
  });

  it('reads report, page, slicer and visual filters, and leaves a visual out for one it cannot turn into SQL', () => {
    const filter = (name: string, where: unknown, extra: Record<string, unknown> = {}) => ({
      name,
      field: column('Sales', 'Region'),
      type: 'Categorical',
      filter: { Version: 2, From: [{ Name: 't', Entity: 'Sales', Type: 0 }], Where: [{ Condition: where }] },
      ...extra,
    });
    const page = (filters: unknown[], visuals: Array<{ name: string; body: Record<string, unknown> }>, report: unknown[] = []) => readPowerBiReportQuestions([
      { path: 'definition/report.json', text: JSON.stringify({ filterConfig: { filters: report } }) },
      { path: 'definition/pages/p/page.json', text: JSON.stringify({ name: 'p', displayName: 'Sales', filterConfig: { filters } }) },
      ...visuals.map((visual) => ({ path: `definition/pages/p/visuals/${visual.name}/visual.json`, text: JSON.stringify({ name: visual.name, ...visual.body }) })),
    ]);
    const chart = {
      name: 'chart',
      body: {
        visual: { visualType: 'barChart', query: { queryState: { Category: { projections: [{ field: column('Sales', 'Region'), queryRef: 'Sales.Region' }] }, Y: { projections: [{ field: sum('Sales', 'Amount'), queryRef: 'Sum(Sales.Amount)' }] } } } },
        filterConfig: { filters: [filter('v', { Not: { Expression: { In: { Expressions: [sourced('Region')], Values: [[literal("'North'")]] } } } })] },
      },
    };
    const slicer = {
      name: 'slicer',
      body: {
        visual: {
          visualType: 'slicer',
          query: { queryState: { Values: { projections: [{ field: column('Sales', 'Channel'), queryRef: 'Sales.Channel' }] } } },
          objects: { general: [{ properties: { filter: { filter: { Version: 2, From: [{ Name: 't', Entity: 'Sales', Type: 0 }], Where: [{ Condition: { In: { Expressions: [sourced('Channel')], Values: [[literal("'Web'")], [literal("'Store'")]] } } }] } } } }] },
        },
      },
    };
    const range = { And: { Left: { Comparison: { ComparisonKind: 2, Left: sourced('Year'), Right: literal('2024L') } }, Right: { Comparison: { ComparisonKind: 3, Left: sourced('Year'), Right: literal('2026L') } } } };
    const report = page([filter('p', range, { field: column('Sales', 'Year'), type: 'Advanced' })], [chart, slicer], [filter('r', { Contains: { Left: sourced('Customer'), Right: literal("'Ltd'") } }, { field: column('Sales', 'Customer'), type: 'Advanced' })]);
    expect(report.otherVisuals).toBe(1);
    expect(report.questions).toHaveLength(1);
    expect(report.questions[0]!.filters.map((item) => [item.level, item.words])).toEqual([
      ['report', 'Customer contains Ltd'],
      ['page', 'Year is greater than or equal to 2024 and is less than 2026'],
      ['slicer', 'Channel is Web or Store'],
      ['visual', 'Region is not North'],
    ]);
    expect(report.questions[0]!.leftOut).toBeUndefined();
    expect(report.tables[0]!.columns).toEqual(['Region', 'Amount', 'Customer', 'Year', 'Channel']);

    const topN = page([], [{ ...chart, body: { ...chart.body, filterConfig: { filters: [{ name: 'top', field: column('Sales', 'Region'), type: 'TopN', filter: { Version: 2, From: [], Where: [] } }] } } }]);
    expect(topN.questions[0]!.leftOut).toContain('a Top N filter on Region');
    const relative = page([{ name: 'rd', field: column('Sales', 'Order Date'), type: 'RelativeDate', filter: { Version: 2, From: [], Where: [] } }], [chart]);
    expect(relative.questions[0]!.leftOut).toContain("relative date filter on Order Date (it moves with today's date)");
    const onTotal = page([], [{ ...chart, body: { ...chart.body, filterConfig: { filters: [{ name: 'having', field: sum('Sales', 'Amount'), type: 'Advanced', filter: { Version: 2, From: [{ Name: 't', Entity: 'Sales' }], Where: [{ Condition: { Comparison: { ComparisonKind: 1, Left: { Aggregation: { Expression: sourced('Amount'), Function: 0 } }, Right: literal('100L') } } }] } }] } } }]);
    expect(onTotal.questions[0]!.leftOut).toContain('a filter on Sum of Amount');
    const elsewhere = page([filter('other', { In: { Expressions: [{ Column: { Expression: { SourceRef: { Source: 'r' } }, Property: 'Name' } }], Values: [[literal("'East'")]] } }, { field: column('Region', 'Name') })].map((item) => ({ ...item, filter: { ...item.filter, From: [{ Name: 'r', Entity: 'Region', Type: 0 }] } })), [chart]);
    expect(elsewhere.questions[0]!.leftOut).toContain("page filter Name is East on 'Region' reaches it through a relationship");
  });

  it('reads literals as Power BI writes them', () => {
    expect(readPowerBiLiteral("'O''Brien'")).toEqual({ kind: 'string', value: "O'Brien" });
    expect(readPowerBiLiteral('1997L')).toEqual({ kind: 'number', value: 1997 });
    expect(readPowerBiLiteral('2.5D')).toEqual({ kind: 'number', value: 2.5 });
    expect(readPowerBiLiteral('19.99M')).toEqual({ kind: 'number', value: 19.99 });
    expect(readPowerBiLiteral('true')).toEqual({ kind: 'boolean', value: true });
    expect(readPowerBiLiteral('null')).toEqual({ kind: 'null' });
    expect(readPowerBiLiteral("datetime'2024-01-01T00:00:00'")).toEqual({ kind: 'date', value: '2024-01-01' });
    expect(readPowerBiLiteral("datetime'2024-01-01T08:30:00'")).toEqual({ kind: 'date', value: '2024-01-01 08:30:00' });
    expect(readPowerBiLiteral('Something')).toBeNull();
  });
});

describe('the report part of an older .pbix (Report/Layout)', () => {
  const where = (property: string, value: string) => [{ Condition: { Comparison: { ComparisonKind: 0, Left: { Column: { Expression: { SourceRef: { Source: 't' } }, Property: property } }, Right: literal(value) } } }];
  const layout = {
    filters: JSON.stringify([]),
    sections: [{
      name: 'ReportSection',
      displayName: 'Revenue',
      filters: JSON.stringify([{ name: 'Filter1', expression: column('TPCH revenue', 'SHIP_YEAR'), filter: { Version: 2, From: [{ Name: 't', Entity: 'TPCH revenue', Type: 0 }], Where: where('SHIP_YEAR', '1997L') }, type: 'Advanced', howCreated: 1 }]),
      visualContainers: [
        {
          config: JSON.stringify({
            name: 'v1',
            singleVisual: {
              visualType: 'tableEx',
              projections: { Values: [{ queryRef: 'TPCH revenue.NATION' }, { queryRef: 'Sum(TPCH revenue.NET_REVENUE)' }] },
              prototypeQuery: {
                Version: 2,
                From: [{ Name: 't', Entity: 'TPCH revenue', Type: 0 }],
                Select: [
                  { Column: { Expression: { SourceRef: { Source: 't' } }, Property: 'NATION' }, Name: 'TPCH revenue.NATION' },
                  { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 't' } }, Property: 'NET_REVENUE' } }, Function: 0 }, Name: 'Sum(TPCH revenue.NET_REVENUE)' },
                ],
                OrderBy: [{ Direction: 2, Expression: { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 't' } }, Property: 'NET_REVENUE' } }, Function: 0 } } }],
              },
              columnProperties: { 'TPCH revenue.NATION': { displayName: 'Nation' }, 'Sum(TPCH revenue.NET_REVENUE)': { displayName: 'Net revenue' } },
              vcObjects: { title: [{ properties: { text: { expr: { Literal: { Value: "'Net revenue by nation'" } } } } }] },
            },
          }),
          filters: JSON.stringify([{ name: 'Filter2', expression: column('TPCH revenue', 'REGION'), filter: { Version: 2, From: [{ Name: 't', Entity: 'TPCH revenue', Type: 0 }], Where: where('REGION', "'EUROPE'") }, type: 'Categorical' }]),
        },
        { config: JSON.stringify({ name: 'v2', singleVisual: { visualType: 'textbox' } }) },
      ],
    }],
  };

  it('reads the same question from the older format, its filters and names in JSON strings', () => {
    const report = readPowerBiLayoutQuestions(JSON.stringify(layout));
    expect(report.questions).toHaveLength(1);
    expect(report.questions[0]).toMatchObject({
      page: 'Revenue',
      title: 'Net revenue by nation',
      entity: 'TPCH revenue',
      groupBy: [{ column: 'NATION', label: 'Nation' }],
      values: [{ column: 'NET_REVENUE', aggregate: 'sum', label: 'Net revenue' }],
      orderBy: [{ label: 'Net revenue', descending: true }],
    });
    expect(report.questions[0]!.filters.map((item) => [item.level, item.words])).toEqual([['page', 'SHIP_YEAR is 1997'], ['visual', 'REGION is EUROPE']]);
    expect(report.otherVisuals).toBe(1);
  });

  it('reads a .pbix whose report is a UTF-16 Layout', () => {
    const read = readBiFile(zip([{ name: 'Report/Layout', data: utf16(JSON.stringify(layout)) }, { name: 'DataModel', data: Buffer.from('x') }]), 'old.pbix');
    expect(read.report?.questions[0]?.title).toBe('Net revenue by nation');
    expect(read.inventory?.pages).toEqual([{ name: 'Revenue', kind: 'page', visuals: ['tableEx', 'textbox'] }]);
  });
});

describe('importing a .pbix', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-pbix-'));
    roots.push(root);
    return root;
  };
  const upload = { inputMode: 'upload' as const, sources: [{ path: 'net-revenue-by-nation-1997.pbix', content: demoPbix().toString('base64'), encoding: 'base64' as const }] };
  const revenue = { id: 'warehouse.analytics.tpch.tpch_revenue', name: 'TPCH_REVENUE', schema: 'TPCH', relation: 'ANALYTICS.TPCH.TPCH_REVENUE', kind: 'table' as const, columns: ['NATION', 'REGION', 'SHIP_YEAR', 'LINE_ITEMS', 'NET_REVENUE'].map((name) => ({ name })) };
  const nation = { id: 'warehouse.analytics.tpch.nation', name: 'NATION', schema: 'TPCH', relation: 'ANALYTICS.TPCH.NATION', kind: 'table' as const, columns: [{ name: 'N_NAME' }] };

  it("drafts each visual on the tables ZLens has read, and finds the visual's filters again from the saved SQL", () => {
    const root = project();
    writeWarehouseCatalog(root, { version: 1, driver: 'snowflake', connectionId: 'test', scopes: [], capturedAt: '2026-11-30T00:00:00Z', relations: [nation, revenue] });
    const session = createBlockStudioImportSession(root, upload);
    expect(session.sourceKind).toBe('powerbi-project');
    // Named after each visual's title, titled as the import titles a name someone wrote.
    expect(session.candidates.map((candidate) => candidate.name)).toEqual(['Net Revenue By Nation, 1997', 'Line Items Shipped, 1997', 'Total Net Revenue, 1997', 'Net Revenue By Nation']);
    expect(session.candidates[3]!.sql).toContain('WHERE SHIP_YEAR = 1997');
    expect(session.candidates[3]!.description).toMatch(/^Sum of NET_REVENUE by NATION from 'TPCH revenue', where SHIP_YEAR is 1997\./);
    expect(session.reportTables).toEqual([expect.objectContaining({ file: 'net-revenue-by-nation-1997.pbix', entity: 'TPCH revenue', status: 'matched', table: { id: revenue.id, label: 'TPCH.TPCH_REVENUE' } })]);
    // The model is still listed as not read.
    expect(session.skippedStatements).toEqual([expect.objectContaining({ kind: 'unreadable', sql: 'net-revenue-by-nation-1997.pbix (DataModel)' })]);
    expect(readBlockStudioImportCalculations(root, session.id).reportDrafts).toHaveLength(4);

    // The saved query: as drafted, or with its literal made a parameter as the import does.
    const candidate = session.candidates[3]!;
    const asDrafted = blockQueryText(candidateToDqlSource(candidate))!;
    const parameterized = blockQueryText(candidateToDqlSource({ ...candidate, sql: parameterizeSqlForDqlImport(candidate.sql).sql }))!;
    expect(parameterized).toContain('SHIP_YEAR = ${ship_year}');
    for (const sql of [asDrafted, parameterized]) {
      expect(findImportedReportDraft(root, sql)).toMatchObject({ visual: 'Net revenue by Nation', report: 'net-revenue-by-nation-1997.pbix', filters: [{ column: 'SHIP_YEAR', words: 'SHIP_YEAR is 1997', level: 'page' }] });
    }
    // Edited, it is no longer the visual's query.
    expect(findImportedReportDraft(root, asDrafted.replace('SHIP_YEAR = 1997', 'SHIP_YEAR = 1996'))).toBeUndefined();
  });

  it("keeps the import when no table matches, so the person can pick one, then drafts with the pick", () => {
    const root = project();
    const tables = { tables: [nation, { ...revenue, name: 'REVENUE_EXTRACT', id: 'warehouse.x.revenue_extract' }, { ...revenue, name: 'REVENUE_COPY', id: 'warehouse.x.revenue_copy' }], driver: 'snowflake' };
    const first = createBlockStudioImportSession(root, { ...upload, reportTables: tables });
    expect(first.candidates).toEqual([]);
    expect(first.reportTables![0]).toMatchObject({ status: 'not-matched', reason: expect.stringContaining('2 tables have every column') });
    expect(first.skippedStatements!.filter((item) => item.kind === 'visual')).toHaveLength(4);
    // Read back as the Import screen reads it, to show the tables to pick from.
    expect(loadBlockStudioImportSession(root, first.id).reportTables).toEqual(first.reportTables);
    const picked = createBlockStudioImportSession(root, { ...upload, reportTables: tables, reportPicks: { 'TPCH revenue': 'TPCH.REVENUE_COPY' } });
    expect(picked.candidates).toHaveLength(4);
    expect(picked.candidates[0]!.sql).toContain('FROM ANALYTICS.TPCH.TPCH_REVENUE');
    expect(picked.reportTables![0]).toMatchObject({ status: 'picked', table: { id: 'warehouse.x.revenue_copy' } });
  });

  it('says ZLens has read no tables yet when it has none, and lists data left out as not from the database', () => {
    const root = project();
    const unread = createBlockStudioImportSession(root, upload);
    expect(unread.candidates).toEqual([]);
    expect(unread.reportTables![0]!.reason).toContain("ZLens has not read the database's tables yet");
    expect(() => createBlockStudioImportSession(root, { ...upload, reportTables: { tables: [nation], driver: 'snowflake' }, reportPicks: { 'TPCH revenue': 'leave out' } })).not.toThrow();
    const left = createBlockStudioImportSession(root, { ...upload, reportTables: { tables: [nation], driver: 'snowflake' }, reportPicks: { 'TPCH revenue': 'leave out' } });
    expect(left.skippedStatements!.find((item) => item.kind === 'visual')!.reason).toMatch(/^Left out: not from Snowflake\./);
  });
});
