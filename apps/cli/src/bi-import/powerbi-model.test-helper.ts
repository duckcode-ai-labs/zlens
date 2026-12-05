import { createRequire } from 'node:module';

/**
 * A small Power BI model of our own, as a .pbix keeps it: the model's
 * definition as SQLite tables (`metadata.sqlitedb`, with the TOM table and
 * column names Power BI Desktop writes), inside an uncompressed model backup
 * (ABF) with its header, file list and backup log. Test-only: no Power BI
 * file is copied.
 */

type Database = {
  prepare(sql: string): { run(...params: unknown[]): unknown };
  serialize(): Buffer;
  close(): void;
};
const Sqlite = createRequire(import.meta.url)('better-sqlite3') as new (path: string) => Database;

const SALES_M = 'let\n    Source = Snowflake.Databases("example.snowflakecomputing.com", "WH"),\n    ANALYTICS = Source{[Name="ANALYTICS",Kind="Database"]}[Data],\n    TPCH = ANALYTICS{[Name="TPCH",Kind="Schema"]}[Data],\n    TPCH_REVENUE = TPCH{[Name="TPCH_REVENUE",Kind="Table"]}[Data]\nin\n    TPCH_REVENUE';
const NATION_M = 'let\n    Source = Snowflake.Databases("example.snowflakecomputing.com", "WH"),\n    ANALYTICS = Source{[Name="ANALYTICS",Kind="Database"]}[Data],\n    TPCH = ANALYTICS{[Name="TPCH",Kind="Schema"]}[Data],\n    NATION = TPCH{[Name="NATION",Kind="Table"]}[Data]\nin\n    NATION';

/** The model's definition. `legacy`: the older column names (BindingType, FromEndTableID). */
export function salesModelSqlite(options: { legacy?: boolean } = {}): Buffer {
  const db = new Sqlite(':memory:');
  const end = options.legacy ? 'End' : '';
  const kind = options.legacy ? 'BindingType' : 'Type';
  const tables = `
    CREATE TABLE Model (ID INTEGER, Name TEXT, DefaultMode INTEGER);
    CREATE TABLE [Table] (ID INTEGER, ModelID INTEGER, Name TEXT, SystemFlags INTEGER);
    CREATE TABLE [Column] (ID INTEGER, TableID INTEGER, ExplicitName TEXT, ${options.legacy ? '' : 'InferredName TEXT, '}ExplicitDataType INTEGER, ${options.legacy ? '' : 'InferredDataType INTEGER, '}${kind} INTEGER, SourceColumn TEXT, Expression TEXT);
    CREATE TABLE Measure (ID INTEGER, TableID INTEGER, Name TEXT, Expression TEXT);
    CREATE TABLE Partition (ID INTEGER, TableID INTEGER, Name TEXT, Type INTEGER, Mode INTEGER, QueryDefinition TEXT);
    CREATE TABLE Expression (ID INTEGER, ModelID INTEGER, Name TEXT, Kind INTEGER, Expression TEXT);
    CREATE TABLE Relationship (ID INTEGER, ModelID INTEGER, IsActive INTEGER, CrossFilteringBehavior INTEGER, From${end}TableID INTEGER, From${end}ColumnID INTEGER, From${end}Cardinality INTEGER, To${end}TableID INTEGER, To${end}ColumnID INTEGER, To${end}Cardinality INTEGER);
    CREATE TABLE Role (ID INTEGER, ModelID INTEGER, Name TEXT);
    CREATE TABLE TablePermission (ID INTEGER, RoleID INTEGER, TableID INTEGER, FilterExpression TEXT);
    CREATE TABLE Hierarchy (ID INTEGER, TableID INTEGER, Name TEXT);
    CREATE TABLE Level (ID INTEGER, HierarchyID INTEGER, Ordinal INTEGER, Name TEXT, ColumnID INTEGER);
    CREATE TABLE CalculationGroup (ID INTEGER, TableID INTEGER);
    CREATE TABLE CalculationItem (ID INTEGER, CalculationGroupID INTEGER, Name TEXT, Expression TEXT, Ordinal INTEGER);
  `;
  for (const statement of tables.split(';').map((part) => part.trim()).filter(Boolean)) db.prepare(statement).run();
  const insert = (table: string, values: unknown[]) => db.prepare(`INSERT INTO [${table}] VALUES (${values.map(() => '?').join(', ')})`).run(...values);
  insert('Model', [1, 'Model', 0]);
  insert('Table', [1, 1, 'TPCH revenue', 0]);
  insert('Table', [2, 1, 'Nation', 0]);
  insert('Table', [3, 1, 'Time intelligence', 0]);
  // Power BI's own attribute-hierarchy store: not a table the person made.
  insert('Table', [4, 1, 'H$TPCH revenue (12)$NATION', 4]);
  const column = (id: number, table: number, name: string, dataType: number, type: number, source: string | null, expression: string | null) =>
    insert('Column', options.legacy ? [id, table, name, dataType, type, source, expression] : [id, table, null, name, null, dataType, type, source, expression]);
  column(10, 1, 'RowNumber-2662979B', 6, 3, null, null);
  column(11, 1, 'NATION', 2, 1, 'NATION', null);
  column(12, 1, 'SHIP_YEAR', 6, 1, 'SHIP_YEAR', null);
  column(13, 1, 'NET_REVENUE', 8, 1, 'NET_REVENUE', null);
  column(14, 1, 'LINE_ITEMS', 6, 1, 'LINE_ITEMS', null);
  column(15, 1, 'SHIP_DATE', 9, 1, 'SHIP_DATE', null);
  column(16, 1, 'Big order', 11, 2, null, '[NET_REVENUE] > 1000000');
  column(20, 2, 'N_NAME', 2, 1, 'N_NAME', null);
  column(21, 2, 'N_REGION', 2, 1, 'N_REGION', null);
  column(30, 3, 'Period', 2, 1, 'Name', null);
  insert('Measure', [100, 1, 'Net revenue', 'SUM(\'TPCH revenue\'[NET_REVENUE])']);
  insert('Measure', [101, 1, 'Line items', 'SUM(\'TPCH revenue\'[LINE_ITEMS])']);
  insert('Measure', [102, 1, 'Revenue per item', 'DIVIDE([Net revenue], [Line items])']);
  insert('Partition', [200, 1, 'TPCH revenue', 4, 0, SALES_M]);
  insert('Partition', [201, 2, 'Nation', 4, 1, NATION_M]);
  insert('Partition', [202, 3, 'Time intelligence', 7, 0, null]);
  insert('Expression', [300, 1, 'Region', 0, '"EUROPE" meta [IsParameterQuery=true, Type="Text", IsParameterQueryRequired=true]']);
  insert('Expression', [301, 1, 'Not a query', 1, 'a DAX table expression']);
  // NATION -> Nation[N_NAME], active, many to one, one way; SHIP_YEAR -> Nation is a made-up inactive one.
  insert('Relationship', [400, 1, 1, 1, 1, 11, 2, 2, 20, 1]);
  insert('Relationship', [401, 1, 0, 2, 1, 12, 2, 2, 21, 2]);
  insert('Role', [500, 1, 'Europe only']);
  insert('TablePermission', [510, 500, 2, '[N_REGION] = "EUROPE"']);
  insert('TablePermission', [511, 500, 1, '']);
  insert('Hierarchy', [600, 2, 'Geography']);
  insert('Level', [610, 600, 1, 'Nation', 20]);
  insert('Level', [611, 600, 0, 'Region', 21]);
  insert('CalculationGroup', [700, 3]);
  insert('CalculationItem', [710, 700, 'YTD', 'CALCULATE(SELECTEDMEASURE(), DATESYTD(\'TPCH revenue\'[SHIP_DATE]))', 1]);
  insert('CalculationItem', [711, 700, 'Current', 'SELECTEDMEASURE()', 0]);
  const data = db.serialize();
  db.close();
  return data;
}

const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

/**
 * An uncompressed model backup holding `files` (stored names `1.db`, `2.db`, …)
 * with `metadata.sqlitedb` among them, the way Power BI Desktop lays one out.
 */
export function modelBackup(metadata: Buffer, options: { encrypted?: boolean; errorCode?: boolean; withoutMetadata?: boolean } = {}): Buffer {
  const files: Array<{ path: string; storage: string; data: Buffer }> = [
    { path: '\\\\?\\C:\\Model\\Model.0.db\\TPCH revenue.0.tbl\\1.TPCH revenue.0.idf', storage: '1.db', data: Buffer.from('column data, not read') },
    ...(options.withoutMetadata ? [] : [{ path: '\\\\?\\C:\\Model\\Model.0.db\\metadata.sqlitedb', storage: '2.db', data: metadata }]),
  ];
  const logXml = `<BackupLog><BackupRestoreSyncVersion>1</BackupRestoreSyncVersion><FileGroups><FileGroup><Class>100002</Class><ID>Model</ID><FileList>${files
    .map((file) => `<BackupFile><Path>${file.path}</Path><StoragePath>${file.storage}</StoragePath><LastWriteTime>0</LastWriteTime><Size>${file.data.length}</Size></BackupFile>`)
    .join('')}</FileList></FileGroup></FileGroups></BackupLog>`;
  const log = Buffer.concat([utf16(logXml), ...(options.errorCode ? [Buffer.alloc(4)] : [])]);
  const stored = [...files.map((file) => ({ path: file.storage, data: file.data })), { path: 'BackupLog', data: log }];
  const parts: Buffer[] = [];
  let offset = 4096;
  const entries: string[] = [];
  for (const file of stored) {
    entries.push(`<BackupFile><Path>${file.path}</Path><Size>${file.data.length}</Size><m_cbOffsetHeader>${offset}</m_cbOffsetHeader><Delete>true</Delete></BackupFile>`);
    parts.push(file.data);
    offset += file.data.length;
  }
  const directory = Buffer.from(`<?xml version="1.0" encoding="utf-8"?><VirtualDirectory>${entries.join('')}</VirtualDirectory>`, 'utf8');
  const header = Buffer.alloc(4096);
  utf16('STREAM_STORAGE_SIGNATURE_)!@#$%^&*(').copy(header, 0);
  header.write(
    `<BackupLog><BackupRestoreSyncVersion>1</BackupRestoreSyncVersion><Fault>false</Fault><faultcode>0</faultcode><ErrorCode>${options.errorCode ? 'true' : 'false'}</ErrorCode><EncryptionFlag>${options.encrypted ? 'true' : 'false'}</EncryptionFlag><ApplyCompression>false</ApplyCompression><m_cbOffsetHeader>${offset}</m_cbOffsetHeader><DataSize>${directory.length}</DataSize><Files>${stored.length}</Files></BackupLog>`,
    72,
    'utf16le',
  );
  return Buffer.concat([header, ...parts, directory]);
}

/** The test model as a PBIP project writes it (TMDL), with the demo report it serves. */

const SNOWFLAKE = (table: string) => [
  '\t\tsource =',
  '\t\t\t\tlet',
  '\t\t\t\t    Source = Snowflake.Databases("example.snowflakecomputing.com", "WH"),',
  '\t\t\t\t    ANALYTICS = Source{[Name="ANALYTICS",Kind="Database"]}[Data],',
  '\t\t\t\t    TPCH = ANALYTICS{[Name="TPCH",Kind="Schema"]}[Data],',
  `\t\t\t\t    T = TPCH{[Name="${table}",Kind="Table"]}[Data]`,
  '\t\t\t\tin',
  '\t\t\t\t    T',
];
const TMDL: Record<string, string> = {
  'model.tmdl': ['model Model', '\tculture: en-US', '\tdefaultMode: import', ''].join('\n'),
  'tables/TPCH revenue.tmdl': [
    "table 'TPCH revenue'",
    '\tlineageTag: 1',
    '',
    "\tmeasure 'Net revenue' = SUM('TPCH revenue'[NET_REVENUE])",
    '\t\tformatString: #,0',
    '',
    "\tmeasure 'Revenue per item' = DIVIDE([Net revenue], SUM('TPCH revenue'[LINE_ITEMS]))",
    '',
    '\tcolumn NATION',
    '\t\tdataType: string',
    '\t\tsourceColumn: NATION',
    '',
    '\tcolumn NET_REVENUE',
    '\t\tdataType: double',
    '\t\tsourceColumn: NET_REVENUE',
    '',
    '\tcolumn LINE_ITEMS',
    '\t\tdataType: int64',
    '\t\tsourceColumn: LINE_ITEMS',
    '',
    '\tcolumn SHIP_YEAR',
    '\t\tdataType: int64',
    '\t\tsourceColumn: SHIP_YEAR',
    '',
    "\tpartition 'TPCH revenue' = m",
    '\t\tmode: import',
    ...SNOWFLAKE('TPCH_REVENUE'),
    '',
  ].join('\n'),
  'tables/Nation.tmdl': [
    'table Nation',
    '',
    '\tcolumn N_NAME',
    '\t\tdataType: string',
    '\t\tsourceColumn: N_NAME',
    '',
    '\tcolumn N_REGION',
    '\t\tdataType: string',
    '\t\tsourceColumn: N_REGION',
    '',
    '\thierarchy Geography',
    '\t\tlineageTag: 2',
    '',
    '\t\tlevel Region',
    '\t\t\tcolumn: N_REGION',
    '',
    '\t\tlevel Nation',
    '\t\t\tcolumn: N_NAME',
    '',
    '\tpartition Nation = m',
    '\t\tmode: import',
    ...SNOWFLAKE('NATION'),
    '',
  ].join('\n'),
  'tables/Time intelligence.tmdl': [
    "table 'Time intelligence'",
    '',
    '\tcalculationGroup',
    '\t\tprecedence: 1',
    '',
    '\t\tcalculationItem Current = SELECTEDMEASURE()',
    '',
    '\t\tcalculationItem YTD =',
    "\t\t\t\tCALCULATE(SELECTEDMEASURE(), DATESYTD('TPCH revenue'[SHIP_DATE]))",
    '\t\t\tordinal: 1',
    '',
    '\tcolumn Period',
    '\t\tdataType: string',
    '\t\tsourceColumn: Name',
    '',
    "\tpartition 'Time intelligence' = calculationGroup",
    '',
  ].join('\n'),
  'relationships.tmdl': [
    'relationship 0f3a',
    "\tfromColumn: 'TPCH revenue'.NATION",
    '\ttoColumn: Nation.N_NAME',
    '',
    'relationship 7c1d',
    '\tisActive: false',
    '\tcrossFilteringBehavior: bothDirections',
    "\tfromColumn: 'TPCH revenue'.SHIP_YEAR",
    '\ttoColumn: Nation.N_REGION',
    '',
  ].join('\n'),
  'roles/Europe only.tmdl': ["role 'Europe only'", '\tmodelPermission: read', '', '\ttablePermission Nation = [N_REGION] = "EUROPE"', ''].join('\n'),
};
export const tmdlFiles = () => Object.entries(TMDL).map(([path, value]) => ({ path: `definition/${path}`, text: value }));


/** The test model as model.bim (and a template's DataModelSchema). */
export const MODEL_BIM = {
  name: 'Sales',
  compatibilityLevel: 1567,
  model: {
    tables: [
      {
        name: 'TPCH revenue',
        columns: [{ name: 'NATION', dataType: 'string', sourceColumn: 'NATION' }, { name: 'NET_REVENUE', dataType: 'double', sourceColumn: 'NET_REVENUE' }],
        measures: [{ name: 'Net revenue', expression: "SUM('TPCH revenue'[NET_REVENUE])" }],
        partitions: [{ name: 'TPCH revenue', mode: 'import', source: { type: 'm', expression: SNOWFLAKE('TPCH_REVENUE').slice(1).map((line) => line.trim()) } }],
      },
      {
        name: 'Nation',
        columns: [{ name: 'N_NAME', dataType: 'string', sourceColumn: 'N_NAME' }, { name: 'N_REGION', dataType: 'string', sourceColumn: 'N_REGION' }],
        hierarchies: [{ name: 'Geography', levels: [{ name: 'Nation', ordinal: 1, column: 'N_NAME' }, { name: 'Region', ordinal: 0, column: 'N_REGION' }] }],
        partitions: [{ name: 'Nation', mode: 'import', source: { type: 'm', expression: SNOWFLAKE('NATION').slice(1).map((line) => line.trim()) } }],
      },
      { name: 'Time intelligence', calculationGroup: { calculationItems: [{ name: 'Current', expression: 'SELECTEDMEASURE()' }] }, columns: [{ name: 'Period', dataType: 'string', sourceColumn: 'Name' }], partitions: [{ name: 'Time intelligence', source: { type: 'calculationGroup' } }] },
    ],
    relationships: [
      { name: '0f3a', fromTable: 'TPCH revenue', fromColumn: 'NATION', toTable: 'Nation', toColumn: 'N_NAME' },
      { name: '7c1d', fromTable: 'TPCH revenue', fromColumn: 'SHIP_YEAR', toTable: 'Nation', toColumn: 'N_REGION', isActive: false, crossFilteringBehavior: 'bothDirections' },
    ],
    roles: [{ name: 'Europe only', modelPermission: 'read', tablePermissions: [{ name: 'Nation', filterExpression: '[N_REGION] = "EUROPE"' }] }],
  },
};

