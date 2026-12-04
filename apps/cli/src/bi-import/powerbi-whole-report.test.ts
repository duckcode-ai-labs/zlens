import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { createBlockStudioImportSession, readBlockStudioImportCalculations } from '../block-studio-import.js';
import { startLocalServer } from '../local-runtime.js';
import { demoPbix, demoPbixWith, demoReportFiles, zip } from './demo-pbix.test-helper.js';
import { isBiImportFile, readBiFile, readBiFileParts } from './index.js';
import { extractPowerBiModelJson, extractPowerBiTmdl, readPowerBiTmdl } from './powerbi.js';
import { MODEL_BIM, modelBackup, salesModelSqlite, tmdlFiles } from './powerbi-model.test-helper.js';
import { liveConnection, thinReportReason } from './powerbi-report.js';
import { POWERBI_WHOLE_REPORT_TEST_ENV, powerBiWholeReportEnabled } from './powerbi-whole-report.js';

const ON = { powerBiWholeReport: true } as const;
const text = (value: string) => Buffer.from(value, 'utf8');
const json = (value: unknown) => text(JSON.stringify(value));

const RELATIONSHIPS = [
  { fromTable: 'TPCH revenue', fromColumn: 'NATION', toTable: 'Nation', toColumn: 'N_NAME', active: true, fromCardinality: 'many', toCardinality: 'one', crossFilter: 'single' },
  { fromTable: 'TPCH revenue', fromColumn: 'SHIP_YEAR', toTable: 'Nation', toColumn: 'N_REGION', active: false, fromCardinality: 'many', toCardinality: 'one', crossFilter: 'both' },
];
const ROLES = [{ name: 'Europe only', filters: [{ table: 'Nation', expression: '[N_REGION] = "EUROPE"' }] }];
const HIERARCHIES = [{ table: 'Nation', name: 'Geography', levels: [{ name: 'Region', column: 'N_REGION' }, { name: 'Nation', column: 'N_NAME' }] }];

const PBIR_BY_PATH = (model: string) => json({ version: '4.0', datasetReference: { byPath: { path: `../${model}` } } });
const PBIR_BY_CONNECTION = json({ version: '4.0', datasetReference: { byConnection: { connectionString: 'Data Source="powerbi://api.powerbi.com/v1.0/myorg/Sales";initial catalog="Sales model";semanticmodelid=00000000-0000-0000-0000-000000000000' } } });
const LEGACY_LAYOUT = json({ sections: [{ name: 's1', displayName: 'Overview', visualContainers: [] }] });

/** A repository download: two models, three reports, one of them thin, one whose model is not in the zip. */
function projectZip(): Buffer {
  const report = (folder: string) => demoReportFiles().map((file) => ({ name: `src/${folder}/${file.name.replace(/^Report\//, '')}`, data: file.data }));
  return zip([
    { name: 'README.md', data: text('# Sales\n') },
    ...tmdlFiles().map((file) => ({ name: `src/Sales.SemanticModel/${file.path}`, data: text(file.text) })),
    { name: 'src/Sales.SemanticModel/definition.pbism', data: json({ version: '4.0' }) },
    // A local cache is not the definition.
    { name: 'src/Sales.SemanticModel/.pbi/cache.abf', data: text('cache') },
    { name: 'src/Bim.Dataset/model.bim', data: json(MODEL_BIM) },
    { name: 'src/Sales.Report/definition.pbir', data: PBIR_BY_PATH('Sales.SemanticModel') },
    ...report('Sales.Report'),
    { name: 'src/Thin.Report/definition.pbir', data: PBIR_BY_CONNECTION },
    { name: 'src/Thin.Report/report.json', data: LEGACY_LAYOUT },
    { name: 'src/Lost.Report/definition.pbir', data: PBIR_BY_PATH('Gone.SemanticModel') },
    { name: 'src/Lost.Report/report.json', data: LEGACY_LAYOUT },
  ]);
}

// ── A report with a visual on a measure, to see what is said about it ──

const measureVisual = () => [
  { name: 'Report/definition/pages/p/page.json', data: json({ name: 'p', displayName: 'Sales' }) },
  {
    name: 'Report/definition/pages/p/visuals/v/visual.json',
    data: json({
      name: 'v',
      visual: {
        visualType: 'tableEx',
        query: { queryState: { Values: { projections: [
          { field: { Column: { Expression: { SourceRef: { Entity: 'TPCH revenue' } }, Property: 'NATION' } }, queryRef: 'TPCH revenue.NATION' },
          { field: { Measure: { Expression: { SourceRef: { Entity: 'TPCH revenue' } }, Property: 'Net revenue' } }, queryRef: 'TPCH revenue.Net revenue' },
        ] } } },
      },
    }),
  },
];

describe('the powerBiWholeReport switch', () => {
  it('is on only with the ZLens app for Snowflake settings, unless a test sets it', () => {
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: false, env: {} })).toBe(false);
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: true, env: {} })).toBe(true);
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: true, override: false, env: {} })).toBe(false);
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: false, override: true, env: {} })).toBe(true);
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: false, env: { [POWERBI_WHOLE_REPORT_TEST_ENV]: '1' } })).toBe(true);
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: true, env: { [POWERBI_WHOLE_REPORT_TEST_ENV]: 'off' } })).toBe(false);
    expect(powerBiWholeReportEnabled({ snowflakeAppSettingsOn: false, env: { [POWERBI_WHOLE_REPORT_TEST_ENV]: 'maybe' } })).toBe(false);
  });

  it('off, a .zip is not a BI file: the standard version imports what it did before', () => {
    expect(isBiImportFile('project.zip')).toBe(false);
    expect(isBiImportFile('project.zip', ON)).toBe(true);
    expect(isBiImportFile('report.pbix')).toBe(true);
  });

  it('the page learns it from the launch check: absent on a laptop, present when on', async () => {
    const servers: Server[] = [];
    const roots: string[] = [];
    const launch = async (powerBiWholeReport?: boolean) => {
      const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-pbi-launch-'));
      roots.push(projectRoot);
      writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'pbi', connections: { default: { driver: 'sqlite', filepath: 'main.sqlite' } } }));
      const port = await startLocalServer({
        rootDir: projectRoot, projectRoot, executor: {} as QueryExecutor, preferredPort: 0, host: '127.0.0.1',
        ...(powerBiWholeReport === undefined ? {} : { powerBiWholeReport }),
        captureServer: (created) => { servers.push(created); },
      });
      return await (await fetch(`http://127.0.0.1:${port}/api/onboarding/launch`)).json() as Record<string, unknown>;
    };
    try {
      expect(await launch()).not.toHaveProperty('powerBiWholeReport');
      expect(await launch(false)).not.toHaveProperty('powerBiWholeReport');
      expect(await launch(true)).toMatchObject({ powerBiWholeReport: true });
    } finally {
      await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))));
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a .pbix, switch off (the standard version)', () => {
  it('reads exactly as before: its model is listed as not read, even when it is readable', () => {
    const pbix = demoPbixWith({ dataModel: modelBackup(salesModelSqlite()) });
    const off = readBiFile(pbix, 'sales.pbix');
    expect(readBiFile(pbix, 'sales.pbix', {})).toEqual(off);
    expect(readBiFile(pbix, 'sales.pbix', { powerBiWholeReport: false })).toEqual(off);
    expect(off.skipped).toEqual([expect.objectContaining({ kind: 'unreadable', sql: 'sales.pbix (DataModel)', reason: expect.stringContaining('A .pbix keeps its model compressed') })]);
    expect(off.models).toBeUndefined();
    expect(off.inventory?.calculations ?? []).toEqual([]);
    // The demo report reads the same whatever its model holds.
    const demo = readBiFile(demoPbix(), 'sales.pbix');
    expect(off.report).toEqual(demo.report);
    expect(off.skipped).toEqual(demo.skipped);
  });

  it('a thin report is not named as one', () => {
    const thin = readBiFile(demoPbixWith({ connections: { Version: 3, Connections: [{ Name: 'EntityDataSource', ConnectionType: 'pbiServiceLive', PbiServiceModelId: 1, PbiModelDatabaseName: '00000000-0000-0000-0000-000000000000' }] } }), 'thin.pbix');
    expect(thin.skipped).toEqual([]);
  });
});

describe('a .pbix, switch on (whole-report import)', () => {
  it("reads its own model: tables and their database tables, measures, relationships, roles, hierarchies and calculation groups", () => {
    const read = readBiFile(demoPbixWith({ dataModel: modelBackup(salesModelSqlite()) }), 'sales.pbix', ON);
    // The model is read, so it is not listed as unread; what has no SQL is listed with why.
    expect(read.skipped.map((entry) => entry.kind)).toEqual(['no-sql', 'calculations']);
    expect(read.skipped[0]!.sql).toBe('TPCH revenue (TPCH.TPCH_REVENUE), Nation (TPCH.NATION)');
    expect(read.inventory?.calculations.map((calculation) => [calculation.name, calculation.role])).toEqual([
      ['Net revenue', 'measure'],
      ['Line items', 'measure'],
      ['Revenue per item', 'measure'],
      ['Big order', 'column'],
    ]);
    expect(read.inventory?.dataSources).toEqual([{ name: 'Snowflake', database: 'Snowflake' }]);
    const [model] = read.models!;
    expect(model!.tables.map((table) => [table.name, table.source?.table ?? table.noTable, table.mode])).toEqual([
      ['TPCH revenue', 'TPCH_REVENUE', 'import'],
      ['Nation', 'NATION', 'directQuery'],
      ['Time intelligence', 'It loads with a calculationGroup partition.', 'import'],
    ]);
    expect(model!.relationships).toEqual([RELATIONSHIPS[0], { ...RELATIONSHIPS[1], toCardinality: 'many' }]);
    expect(model!.roles).toEqual(ROLES);
    expect(model!.hierarchies).toEqual(HIERARCHIES);
    expect(model!.calculationGroups?.[0]?.items.map((item) => item.name)).toEqual(['Current', 'YTD']);
    // The report is read as before, with its pages.
    expect(read.report?.questions.map((question) => question.title)).toEqual(readBiFile(demoPbix(), 'sales.pbix').report?.questions.map((question) => question.title));
    expect(read.inventory?.pages).toEqual([{ name: 'Page 1', kind: 'page', visuals: expect.arrayContaining(['tableEx']) }]);
  });

  it('says why when it cannot read the model, and still reads the report', () => {
    for (const [dataModel, why] of [
      [modelBackup(salesModelSqlite(), { encrypted: true }), /encrypted/],
      [modelBackup(salesModelSqlite(), { withoutMetadata: true }), /no model definition/],
      [Buffer.from('garbage, not a model'.repeat(20)), /format ZLens does not know/],
    ] as const) {
      const read = readBiFile(demoPbixWith({ dataModel }), 'sales.pbix', ON);
      expect(read.skipped).toEqual([expect.objectContaining({ kind: 'unreadable', sql: 'sales.pbix (DataModel)', reason: expect.stringMatching(why) })]);
      expect(read.skipped[0]!.reason).toMatch(/^ZLens could not read this \.pbix's model: /);
      expect(read.report?.questions).toHaveLength(4);
    }
  });

  it('names a thin report (a live connection, no model of its own), without a model id', () => {
    const service = { Version: 3, Connections: [{ Name: 'EntityDataSource', ConnectionString: 'Data Source=pbiazure://api.powerbi.com;Initial Catalog=00000000-0000-0000-0000-000000000000', ConnectionType: 'pbiServiceLive', PbiServiceModelId: 1, PbiModelDatabaseName: '00000000-0000-0000-0000-000000000000' }] };
    const read = readBiFile(demoPbixWith({ connections: service }), 'thin.pbix', ON);
    expect(read.skipped).toEqual([expect.objectContaining({ kind: 'unreadable', sql: 'thin.pbix (live connection)' })]);
    expect(read.skipped[0]!.reason).toContain('connects live to a semantic model published in the Power BI service.');
    expect(read.skipped[0]!.reason).not.toContain('00000000');
    expect(thinReportReason(liveConnection(JSON.stringify({ Connections: [{ ConnectionType: 'analysisServicesDatabaseLive', PbiModelDatabaseName: 'Sales model' }] }))!)).toContain('an Analysis Services model (Sales model)');
    expect(liveConnection(JSON.stringify({ Connections: [{ ConnectionType: 'pbiServiceXmlaStyleLive', PbiModelDatabaseName: 'x' }] }))).toEqual({ kind: 'other', model: 'x' });
    // A .pbix with its own model and a Connections entry for its data sources is not thin.
    expect(liveConnection(JSON.stringify({ Version: 1, Connections: [], RemoteArtifacts: [] }))).toBeUndefined();
    expect(liveConnection('not json')).toBeUndefined();
  });

  it("says what is known about a visual on a measure: read from the model, or in the model a thin report connects to", () => {
    const withModel = readBiFile(zip([{ name: 'DataModel', data: modelBackup(salesModelSqlite()) }, ...measureVisual()]), 'sales.pbix', ON);
    const thin = readBiFile(zip([{ name: 'Connections', data: json({ Connections: [{ ConnectionType: 'pbiServiceLive', PbiModelDatabaseName: 'Sales model' }] }) }, ...measureVisual()]), 'thin.pbix', ON);
    const off = readBiFile(zip([{ name: 'DataModel', data: modelBackup(salesModelSqlite()) }, ...measureVisual()]), 'sales.pbix');
    expect(off.report!.questions[0]!.leftOut).toContain('A .pbix keeps its measures in its compressed model, which ZLens does not read yet.');
    expect(withModel.report!.questions[0]!.leftOut).toContain('Its measures are read from the model (they become metric drafts), but ZLens does not draft a visual on a measure yet.');
    expect(withModel.report!.questions[0]!.leftOut).not.toContain('compressed');
    expect(thin.report!.questions[0]!.leftOut).toContain('Its measures are in the published model this report connects to, not in this file.');
    expect(thin.skipped.map((entry) => entry.kind)).toEqual(['unreadable', 'visual']);
  });
});

describe('a model as TMDL or model.bim: relationships, roles, hierarchies, calculation groups', () => {
  it('reads them from TMDL', () => {
    const model = readPowerBiTmdl(tmdlFiles());
    expect(model.relationships).toEqual(RELATIONSHIPS);
    expect(model.roles).toEqual(ROLES);
    expect(model.hierarchies).toEqual(HIERARCHIES);
    expect(model.calculationGroups).toEqual([{ table: 'Time intelligence', items: [{ name: 'Current', expression: 'SELECTEDMEASURE()' }, { name: 'YTD', expression: "CALCULATE(SELECTEDMEASURE(), DATESYTD('TPCH revenue'[SHIP_DATE]))" }] }]);
    // The tables read as before: the hierarchy and calculation group are not columns or measures.
    expect(model.tables.map((table) => [table.name, table.dataColumns.map((column) => column.name), table.measures.map((measure) => measure.name)])).toEqual([
      ['TPCH revenue', ['NATION', 'NET_REVENUE', 'LINE_ITEMS', 'SHIP_YEAR'], ['Net revenue', 'Revenue per item']],
      ['Nation', ['N_NAME', 'N_REGION'], []],
      ['Time intelligence', ['Period'], []],
    ]);
  });

  it('switch off, the import gives none of them; on, the model carries them', () => {
    const off = extractPowerBiTmdl(tmdlFiles(), 'Sales.SemanticModel/definition');
    expect(Object.keys(off.models![0]!)).not.toEqual(expect.arrayContaining(['relationships']));
    for (const key of ['relationships', 'roles', 'hierarchies', 'calculationGroups']) expect(off.models![0]).not.toHaveProperty(key);
    const on = extractPowerBiTmdl(tmdlFiles(), 'Sales.SemanticModel/definition', ON);
    expect(on.models![0]).toMatchObject({ relationships: RELATIONSHIPS, roles: ROLES, hierarchies: HIERARCHIES });
    // Everything else is the same either way.
    const { relationships, roles, hierarchies, calculationGroups, ...rest } = on.models![0]!;
    expect(rest).toEqual(off.models![0]);
    expect({ ...on, models: undefined }).toEqual({ ...off, models: undefined });
  });

  it('reads them from model.bim (and a template), switch on only', () => {
    const off = extractPowerBiModelJson(JSON.stringify(MODEL_BIM), 'model.bim');
    for (const key of ['relationships', 'roles', 'hierarchies', 'calculationGroups']) expect(off.models![0]).not.toHaveProperty(key);
    const on = extractPowerBiModelJson(JSON.stringify(MODEL_BIM), 'model.bim', ON);
    expect(on.models![0]).toMatchObject({ relationships: RELATIONSHIPS, roles: ROLES, hierarchies: HIERARCHIES, calculationGroups: [{ table: 'Time intelligence', items: [{ name: 'Current', expression: 'SELECTEDMEASURE()' }] }] });
    const template = zip([{ name: 'DataModelSchema', data: Buffer.from(JSON.stringify(MODEL_BIM), 'utf16le') }]);
    expect(readBiFile(template, 'sales.pbit').models![0]).not.toHaveProperty('relationships');
    expect(readBiFile(template, 'sales.pbit', ON).models![0]!.relationships).toEqual(RELATIONSHIPS);
  });

  it('a model whose parts are not lists reads as before, without them', () => {
    const odd = { model: { ...MODEL_BIM.model, relationships: { not: 'a list' }, roles: 'none', tables: MODEL_BIM.model.tables.map((table) => ({ ...table, hierarchies: 7 })) } };
    expect(() => extractPowerBiModelJson(JSON.stringify(odd), 'model.bim')).not.toThrow();
    expect(extractPowerBiModelJson(JSON.stringify(odd), 'model.bim', ON).models![0]).not.toHaveProperty('relationships');
  });
});

describe('Power BI projects (PBIP) in a .zip, switch on', () => {
  it('reads each model once and each report as its own part, paired by definition.pbir', () => {
    const parts = readBiFileParts(projectZip(), 'uploads/project.zip', ON);
    expect(parts.map((part) => part.displayPath)).toEqual([
      'uploads/project.zip/Bim.Dataset',
      'uploads/project.zip/Sales.SemanticModel',
      'uploads/project.zip/Lost.Report',
      'uploads/project.zip/Sales.Report',
      'uploads/project.zip/Thin.Report',
    ]);
    const [bim, sales, lost, report, thin] = parts;
    // Models: their queries, measures and model.
    expect(sales!.extracted.models![0]).toMatchObject({ relationships: RELATIONSHIPS, roles: ROLES, hierarchies: HIERARCHIES });
    expect(sales!.extracted.inventory?.calculations.map((calculation) => calculation.name)).toEqual(['Net revenue', 'Revenue per item']);
    expect(bim!.extracted.models![0]!.relationships).toEqual(RELATIONSHIPS);
    // The report with its model beside it: its visuals and pages, and the model it reads.
    expect(report!.model?.tables.map((table) => table.name)).toEqual(['TPCH revenue', 'Nation', 'Time intelligence']);
    expect(report!.extracted.report?.questions).toHaveLength(4);
    expect(report!.extracted.sources).toEqual([]);
    expect(report!.extracted.inventory?.pages).toHaveLength(1);
    // A thin report: named, with the model it connects to.
    expect(thin!.model).toBeUndefined();
    expect(thin!.extracted.skipped[0]).toMatchObject({ kind: 'unreadable', sql: 'Thin.Report (live connection)', reason: expect.stringContaining('(Sales model)') });
    expect(thin!.extracted.inventory?.pages).toEqual([{ name: 'Overview', kind: 'page', visuals: [] }]);
    // A report whose model is not in the zip.
    expect(lost!.extracted.skipped[0]).toMatchObject({ kind: 'unreadable', reason: 'Its model (../Gone.SemanticModel) is not in this zip, so its measures and relationships are not known.' });
  });

  it('a zip with no project in it, or not a zip, is one left-out entry', () => {
    expect(readBiFileParts(zip([{ name: 'notes.txt', data: text('hello') }]), 'notes.zip', ON)).toEqual([
      { displayPath: 'notes.zip', extracted: { sources: [], skipped: [expect.objectContaining({ kind: 'unreadable', reason: expect.stringContaining('no Power BI project') })] } },
    ]);
    expect(readBiFileParts(text('not a zip'), 'broken.zip', ON)[0]!.extracted.skipped[0]!.reason).toMatch(/^ZLens could not read this zip/);
    // A model folder with no definition.
    expect(readBiFileParts(zip([{ name: 'Empty.SemanticModel/definition.pbism', data: json({}) }]), 'empty.zip', ON)[0]!.extracted.skipped[0]!.reason).toBe('This model folder has no TMDL definition and no model.bim.');
  });
});

describe('the import screen (block-studio-import)', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-pbi-whole-'));
    roots.push(root);
    return root;
  };
  const upload = (path: string, content: Buffer) => ({ inputMode: 'upload' as const, sources: [{ path, content: content.toString('base64'), encoding: 'base64' as const }] });

  it("switch on: a .pbix's measures become metric drafts and its model is not listed as unread", () => {
    const root = project();
    const session = createBlockStudioImportSession(root, { ...upload('sales.pbix', demoPbixWith({ dataModel: modelBackup(salesModelSqlite()) })), powerBiWholeReport: true });
    expect(session.sourceKind).toBe('powerbi-project');
    expect((session.skippedStatements ?? []).some((entry) => /\(DataModel\)$/.test(entry.sql))).toBe(false);
    const calculations = readBlockStudioImportCalculations(root, session.id);
    expect(JSON.stringify(calculations)).toContain('Net revenue');
  });

  it('switch off: the same .pbix imports as the standard version does', () => {
    const root = project();
    const session = createBlockStudioImportSession(root, upload('sales.pbix', demoPbixWith({ dataModel: modelBackup(salesModelSqlite()) })));
    // With no database tables read, the visuals wait for a match, as before; the model is listed as not read.
    expect((session.skippedStatements ?? []).filter((entry) => entry.kind !== 'visual')).toEqual([expect.objectContaining({ kind: 'unreadable', sql: 'sales.pbix (DataModel)' })]);
    expect(readBlockStudioImportCalculations(root, session.id).calculations ?? []).toEqual([]);
  });

  it('switch on: a project zip is read part by part; off, a .zip is not a Power BI file', () => {
    const on = createBlockStudioImportSession(project(), { ...upload('project.zip', projectZip()), powerBiWholeReport: true });
    expect(on.sourceKind).toBe('powerbi-project');
    expect((on.skippedStatements ?? []).map((entry) => entry.sql)).toEqual(expect.arrayContaining(['Thin.Report (live connection)']));
    const offRoot = project();
    let off: ReturnType<typeof createBlockStudioImportSession> | undefined;
    try {
      off = createBlockStudioImportSession(offRoot, upload('project.zip', projectZip()));
    } catch {
      off = undefined;
    }
    expect(off?.sourceKind).not.toBe('powerbi-project');
    expect(JSON.stringify(off ?? {})).not.toContain('live connection');
  });
});
