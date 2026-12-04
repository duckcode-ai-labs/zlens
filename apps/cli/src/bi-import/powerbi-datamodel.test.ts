import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readModelMetadata, readModelMetadataFile, readPowerBiDataModel } from './powerbi-datamodel.js';
import { modelBackup, salesModelSqlite } from './powerbi-model.test-helper.js';
import { openDataModel } from './xpress9.js';

const COMPRESSED = join(__dirname, '..', '..', 'test', 'fixtures', 'xpress9', 'sales-model.xpress9');

/** What the test model holds, as every Power BI format is read into. */
function expectSalesModel(model: ReturnType<typeof readModelMetadata>): void {
  // Power BI's own tables (SystemFlags) and row-number columns are not the person's.
  expect(model.tables.map((table) => table.name)).toEqual(['TPCH revenue', 'Nation', 'Time intelligence']);
  const [revenue, nation, time] = model.tables;
  expect(revenue!.dataColumns).toEqual([
    { name: 'NATION', dataType: 'string', sourceColumn: 'NATION' },
    { name: 'SHIP_YEAR', dataType: 'int64', sourceColumn: 'SHIP_YEAR' },
    { name: 'NET_REVENUE', dataType: 'double', sourceColumn: 'NET_REVENUE' },
    { name: 'LINE_ITEMS', dataType: 'int64', sourceColumn: 'LINE_ITEMS' },
    { name: 'SHIP_DATE', dataType: 'dateTime', sourceColumn: 'SHIP_DATE' },
  ]);
  expect(revenue!.columns).toEqual([{ name: 'Big order', expression: '[NET_REVENUE] > 1000000' }]);
  expect(revenue!.measures).toEqual([
    { name: 'Net revenue', expression: "SUM('TPCH revenue'[NET_REVENUE])" },
    { name: 'Line items', expression: "SUM('TPCH revenue'[LINE_ITEMS])" },
    { name: 'Revenue per item', expression: 'DIVIDE([Net revenue], [Line items])' },
  ]);
  expect(revenue!.partitions).toEqual([{ name: 'TPCH revenue', type: 'm', mode: 'import', expression: expect.stringContaining('Snowflake.Databases(') }]);
  expect(nation!.partitions[0]).toMatchObject({ type: 'm', mode: 'directQuery' });
  expect(time!.partitions).toEqual([{ name: 'Time intelligence', type: 'calculationGroup', mode: 'import', expression: '' }]);
  // Only Power Query expressions (kind 0).
  expect(model.expressions).toEqual([{ name: 'Region', expression: expect.stringContaining('IsParameterQuery=true') }]);
  expect(model.defaultMode).toBe('import');
  expect(model.relationships).toEqual([
    { fromTable: 'TPCH revenue', fromColumn: 'NATION', toTable: 'Nation', toColumn: 'N_NAME', active: true, fromCardinality: 'many', toCardinality: 'one', crossFilter: 'single' },
    { fromTable: 'TPCH revenue', fromColumn: 'SHIP_YEAR', toTable: 'Nation', toColumn: 'N_REGION', active: false, fromCardinality: 'many', toCardinality: 'many', crossFilter: 'both' },
  ]);
  // A role's empty filter is no filter.
  expect(model.roles).toEqual([{ name: 'Europe only', filters: [{ table: 'Nation', expression: '[N_REGION] = "EUROPE"' }] }]);
  // Levels top first, by their ordinal.
  expect(model.hierarchies).toEqual([{ table: 'Nation', name: 'Geography', levels: [{ name: 'Region', column: 'N_REGION' }, { name: 'Nation', column: 'N_NAME' }] }]);
  expect(model.calculationGroups).toEqual([{ table: 'Time intelligence', items: [{ name: 'Current', expression: 'SELECTEDMEASURE()' }, { name: 'YTD', expression: expect.stringContaining('DATESYTD') }] }]);
}

describe("a .pbix's own model (DataModel)", () => {
  it('reads the model definition (metadata.sqlitedb) out of an uncompressed backup', () => {
    expectSalesModel(readPowerBiDataModel(modelBackup(salesModelSqlite())));
  });

  it('reads it out of an XPress9-compressed backup, as Power BI Desktop writes one', () => {
    const stream = readFileSync(COMPRESSED);
    expect(openDataModel(stream).framing).toBe('xpress9');
    expectSalesModel(readPowerBiDataModel(stream));
  });

  it('reads older models: BindingType for a column, FromEnd/ToEnd for a relationship', () => {
    const model = readModelMetadata(salesModelSqlite({ legacy: true }));
    expect(model.tables[0]!.dataColumns.map((column) => column.name)).toEqual(['NATION', 'SHIP_YEAR', 'NET_REVENUE', 'LINE_ITEMS', 'SHIP_DATE']);
    expect(model.tables[0]!.columns).toEqual([{ name: 'Big order', expression: '[NET_REVENUE] > 1000000' }]);
    expect(model.relationships?.map((relationship) => [relationship.fromColumn, relationship.toColumn, relationship.active])).toEqual([['NATION', 'N_NAME', true], ['SHIP_YEAR', 'N_REGION', false]]);
  });

  it('a backup written with an error code ends its log with four more bytes', () => {
    expectSalesModel(readPowerBiDataModel(modelBackup(salesModelSqlite(), { errorCode: true })));
  });

  it('says why it cannot read a model, and reads none of it', () => {
    expect(() => readPowerBiDataModel(modelBackup(salesModelSqlite(), { encrypted: true }))).toThrow(/encrypted/);
    expect(() => readPowerBiDataModel(modelBackup(salesModelSqlite(), { withoutMetadata: true }))).toThrow(/no model definition \(metadata\.sqlitedb\)/);
    expect(() => readPowerBiDataModel(modelBackup(Buffer.alloc(200, 1)))).toThrow(/not a SQLite database/);
    const short = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('STREAM_STORAGE_SIGNATURE_)!@#$%^&*(', 'utf16le'), Buffer.alloc(100)]);
    expect(() => readPowerBiDataModel(short)).toThrow(/too short/);
    expect(() => readPowerBiDataModel(Buffer.from('not a model at all, and long enough to look like one'.repeat(10)))).toThrow(/format ZLens does not know/);
  });

  it('opens the definition read-only: its own SQL cannot write', () => {
    const backup = openDataModel(modelBackup(salesModelSqlite()));
    const data = readModelMetadataFile(backup);
    expect(data.subarray(0, 16).toString('latin1')).toBe('SQLite format 3\0');
    // Reading twice gives the same model: nothing was changed by the first read.
    expect(readModelMetadata(data)).toEqual(readModelMetadata(data));
  });
});
