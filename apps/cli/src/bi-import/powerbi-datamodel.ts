import { createRequire } from 'node:module';
import type { PowerBiModel } from './powerbi.js';
import type { BiModelCalculationGroup, BiModelHierarchy, BiModelRelationship, BiModelRole } from './types.js';
import { child, descendants, parseXml, type XmlElement } from './xml.js';
import { DataModelError, openDataModel, type BackupReader } from './xpress9.js';

/**
 * A .pbix's own model, read from its `DataModel` entry: an Analysis Services
 * backup (ABF), compressed with XPress9 or not. The backup holds the model's
 * data files and, last, `metadata.sqlitedb`: the model's definition (tables,
 * columns, measures with their DAX, Power Query, relationships, roles,
 * hierarchies, calculation groups) as SQLite tables. ZLens reads only that
 * file, never the data, and opens it in memory, read-only.
 *
 * The backup's layout:
 * - a UTF-16 signature (72 bytes), then the backup header as UTF-16 XML up to
 *   byte 4096: where the file list is (`m_cbOffsetHeader`, `DataSize`);
 * - the file list (`VirtualDirectory`, XML): each stored file's name, offset
 *   and size;
 * - the backup log, the list's last file (UTF-16 XML): each file's name in
 *   the model folder and the stored name it has in the list.
 */

/** The model definition is a few MB even for large models; anything larger is not one. */
const MAX_METADATA_BYTES = 512 * 1024 * 1024;
const MAX_LIST_BYTES = 64 * 1024 * 1024;

interface StoredFile {
  offset: number;
  size: number;
}

function xmlText(element: XmlElement | undefined): string {
  return element?.text.trim() ?? '';
}

function decodeXml(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le');
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return data.subarray(3).toString('utf8');
  if (data.length >= 4 && data[1] === 0 && data[3] === 0) return data.toString('utf16le');
  return data.toString('utf8');
}

/** The bytes of `metadata.sqlitedb` in a model backup. */
export function readModelMetadataFile(backup: BackupReader): Buffer {
  if (backup.size < 4096) throw new DataModelError('Its model backup is too short to hold a model.');
  const header = parseXml(backup.read(72, 4096).toString('utf16le').replace(/\0+$/, ''));
  const log = descendants(header, 'BackupLog')[0];
  if (!log) throw new DataModelError('Its model backup has no header.');
  const number = (name: string) => Number(xmlText(child(log, name)));
  const flag = (name: string) => xmlText(child(log, name)).toLowerCase() === 'true';
  if (flag('EncryptionFlag')) throw new DataModelError('Its model backup is encrypted, which ZLens does not read.');
  if (flag('ApplyCompression')) throw new DataModelError('Its model backup compresses each file a second time, which ZLens does not read.');
  const listOffset = number('m_cbOffsetHeader');
  const listSize = number('DataSize');
  if (!Number.isSafeInteger(listOffset) || !Number.isSafeInteger(listSize) || listSize <= 0 || listSize > MAX_LIST_BYTES) {
    throw new DataModelError('Its model backup header does not say where its file list is.');
  }
  const directory = parseXml(decodeXml(backup.read(listOffset, listOffset + listSize)));
  const stored = new Map<string, StoredFile>();
  const order: string[] = [];
  for (const file of descendants(directory, 'BackupFile')) {
    const path = xmlText(child(file, 'Path'));
    const offset = Number(xmlText(child(file, 'm_cbOffsetHeader')));
    const size = Number(xmlText(child(file, 'Size')));
    if (!path || !Number.isSafeInteger(offset) || !Number.isSafeInteger(size)) continue;
    stored.set(path.toLowerCase(), { offset, size });
    order.push(path.toLowerCase());
  }
  // The backup log is the last file in the list.
  const logFile = stored.get(order[order.length - 1] ?? '');
  if (!logFile || logFile.size > MAX_LIST_BYTES) throw new DataModelError('Its model backup has no backup log.');
  let logBytes = backup.read(logFile.offset, logFile.offset + logFile.size);
  // A backup written with an error code ends its log with four more bytes.
  if (flag('ErrorCode') && logBytes.length >= 4) logBytes = logBytes.subarray(0, logBytes.length - 4);
  const backupLog = parseXml(decodeXml(logBytes));
  const candidates = descendants(backupLog, 'BackupFile')
    .filter((file) => /(?:^|\\)metadata\.sqlitedb$/i.test(xmlText(child(file, 'Path'))))
    .map((file) => xmlText(child(file, 'StoragePath')).toLowerCase())
    .filter((storagePath) => stored.has(storagePath));
  // The model folder is the last file group; its definition is the one to read.
  const metadata = stored.get(candidates[candidates.length - 1] ?? '');
  if (!metadata) throw new DataModelError('Its model backup holds no model definition (metadata.sqlitedb).');
  if (metadata.size > MAX_METADATA_BYTES) throw new DataModelError('Its model definition is larger than ZLens reads.');
  return backup.read(metadata.offset, metadata.offset + metadata.size);
}

// ── The model definition (SQLite) ───────────────────────────────────────────

interface SqliteDatabase {
  prepare(sql: string): { all(...params: unknown[]): Array<Record<string, unknown>> };
  pragma(sql: string, options?: { simple?: boolean }): unknown;
  close(): void;
}
type SqliteConstructor = new (data: Buffer, options?: { readonly?: boolean }) => SqliteDatabase;

const cliRequire = createRequire(import.meta.url);
let sqlite: SqliteConstructor | undefined;

function openMetadata(data: Buffer): SqliteDatabase {
  if (!sqlite) {
    try {
      const loaded = cliRequire('better-sqlite3') as SqliteConstructor | { default: SqliteConstructor };
      sqlite = typeof loaded === 'function' ? loaded : loaded.default;
    } catch (error) {
      throw new DataModelError(`ZLens could not load its SQLite library to read the model: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (data.length < 100 || data.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') {
    throw new DataModelError('Its model definition is not a SQLite database.');
  }
  const db = new sqlite(data, { readonly: true });
  // Only the queries below run; the file's own views and triggers may not call functions.
  db.pragma('query_only = ON');
  db.pragma('trusted_schema = OFF');
  return db;
}

/** Power BI's numbers for a column's data type (TOM `DataType`), as the model's JSON names them. */
const DATA_TYPES: Record<number, string> = { 2: 'string', 6: 'int64', 8: 'double', 9: 'dateTime', 10: 'decimal', 11: 'boolean', 17: 'binary', 20: 'variant' };
/** Partition source types (TOM `PartitionSourceType`), as the model's JSON names them. */
const PARTITION_TYPES: Record<number, string> = { 1: 'query', 2: 'calculated', 3: 'none', 4: 'm', 5: 'entity', 6: 'policyRange', 7: 'calculationGroup', 8: 'inferred' };
/** Storage modes (TOM `ModeType`); `default` means the model's own. */
const MODES: Record<number, string | undefined> = { 0: 'import', 1: 'directQuery', 2: undefined, 3: 'push', 4: 'dual', 5: 'directLake' };

/** A model definition (`metadata.sqlitedb`) as the model shape every Power BI format is read into. */
export function readModelMetadata(data: Buffer): PowerBiModel {
  const db = openMetadata(data);
  try {
    return modelOf(db);
  } finally {
    db.close();
  }
}

function modelOf(db: SqliteDatabase): PowerBiModel {
  const tableNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
  const columnsOf = new Map<string, Set<string>>();
  const has = (table: string, column: string) => {
    if (!tableNames.has(table)) return false;
    if (!columnsOf.has(table)) columnsOf.set(table, new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => String(row.name))));
    return columnsOf.get(table)!.has(column);
  };
  const rows = (table: string, sql: string) => (tableNames.has(table) ? db.prepare(sql).all() : []);
  const text = (value: unknown) => (value === null || value === undefined ? '' : String(value));
  const numberOf = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));
  if (!tableNames.has('Table') || !tableNames.has('Column')) throw new DataModelError('Its model definition has no tables.');

  // Tables the person made: Power BI's own (attribute, relationship and user hierarchy stores) have SystemFlags set.
  const tables = rows('Table', `SELECT ID, Name FROM [Table]${has('Table', 'SystemFlags') ? ' WHERE SystemFlags = 0' : ''} ORDER BY ID`);
  const tableById = new Map<number, PowerBiModel['tables'][number]>();
  const model: PowerBiModel = { tables: [], expressions: [] };
  for (const row of tables) {
    const table: PowerBiModel['tables'][number] = { name: text(row.Name), partitions: [], measures: [], columns: [], dataColumns: [] };
    tableById.set(Number(row.ID), table);
    model.tables.push(table);
  }
  const tableName = (id: unknown) => tableById.get(Number(id))?.name;

  const columnType = has('Column', 'Type') ? 'Type' : 'BindingType';
  const name = has('Column', 'InferredName') ? 'COALESCE(ExplicitName, InferredName)' : 'ExplicitName';
  const dataType = has('Column', 'InferredDataType') ? 'COALESCE(ExplicitDataType, InferredDataType)' : 'ExplicitDataType';
  const columnNames = new Map<number, { table: string; name: string }>();
  for (const row of rows('Column', `SELECT ID, TableID, ${name} AS Name, ${columnType} AS Kind, ${dataType} AS DataType, SourceColumn, Expression FROM [Column] ORDER BY ID`)) {
    const table = tableById.get(Number(row.TableID));
    if (!table) continue;
    const columnName = text(row.Name);
    columnNames.set(Number(row.ID), { table: table.name, name: columnName });
    const kind = Number(row.Kind);
    // 1: a data column; 2: a calculated column. Row numbers (3) and calculated tables' columns (4) are not read.
    if (kind === 1 && columnName) {
      const type = DATA_TYPES[Number(row.DataType)];
      table.dataColumns.push({ name: columnName, ...(type ? { dataType: type } : {}), ...(text(row.SourceColumn) ? { sourceColumn: text(row.SourceColumn) } : {}) });
    } else if (kind === 2 && text(row.Expression).trim()) {
      table.columns.push({ name: columnName, expression: text(row.Expression) });
    }
  }

  for (const row of rows('Measure', 'SELECT TableID, Name, Expression FROM Measure ORDER BY ID')) {
    tableById.get(Number(row.TableID))?.measures.push({ name: text(row.Name), expression: text(row.Expression) });
  }
  for (const row of rows('Partition', `SELECT TableID, Name, Type, ${has('Partition', 'Mode') ? 'Mode' : 'NULL AS Mode'}, QueryDefinition FROM Partition ORDER BY ID`)) {
    const table = tableById.get(Number(row.TableID));
    if (!table) continue;
    const mode = MODES[Number(row.Mode)];
    table.partitions.push({
      name: text(row.Name) || table.name,
      type: PARTITION_TYPES[Number(row.Type)] ?? `type ${text(row.Type)}`,
      expression: text(row.QueryDefinition),
      ...(mode ? { mode } : {}),
    });
  }
  // Kind 0 is a Power Query expression: a parameter or a shared query.
  for (const row of rows('Expression', `SELECT Name, Expression${has('Expression', 'Kind') ? ', Kind' : ''} FROM Expression ORDER BY ID`)) {
    if (row.Kind !== undefined && Number(row.Kind) !== 0) continue;
    model.expressions.push({ name: text(row.Name), expression: text(row.Expression) });
  }
  const defaultMode = MODES[Number(rows('Model', `SELECT ${has('Model', 'DefaultMode') ? 'DefaultMode' : 'NULL AS DefaultMode'} FROM Model`)[0]?.DefaultMode)];
  if (defaultMode) model.defaultMode = defaultMode;

  // Older models name a relationship's ends with "End": FromEndTableID.
  const end = has('Relationship', 'FromColumnID') ? '' : 'End';
  const relationships: BiModelRelationship[] = [];
  for (const row of rows('Relationship', `SELECT IsActive, CrossFilteringBehavior, From${end}TableID AS FromTable, From${end}ColumnID AS FromColumn, From${end}Cardinality AS FromCardinality, To${end}TableID AS ToTable, To${end}ColumnID AS ToColumn, To${end}Cardinality AS ToCardinality FROM Relationship ORDER BY ID`)) {
    const from = columnNames.get(Number(row.FromColumn));
    const to = columnNames.get(Number(row.ToColumn));
    const fromTable = tableName(row.FromTable) ?? from?.table;
    const toTable = tableName(row.ToTable) ?? to?.table;
    if (!from || !to || !fromTable || !toTable) continue;
    const behaviour = numberOf(row.CrossFilteringBehavior);
    relationships.push({
      fromTable,
      fromColumn: from.name,
      toTable,
      toColumn: to.name,
      active: Number(row.IsActive ?? 1) !== 0,
      fromCardinality: Number(row.FromCardinality) === 1 ? 'one' : 'many',
      toCardinality: Number(row.ToCardinality) === 2 ? 'many' : 'one',
      crossFilter: behaviour === 2 ? 'both' : behaviour === 3 ? 'automatic' : 'single',
    });
  }
  if (relationships.length) model.relationships = relationships;

  const roles = new Map<number, BiModelRole>();
  for (const row of rows('Role', 'SELECT ID, Name FROM Role ORDER BY ID')) roles.set(Number(row.ID), { name: text(row.Name), filters: [] });
  for (const row of rows('TablePermission', 'SELECT RoleID, TableID, FilterExpression FROM TablePermission ORDER BY ID')) {
    const table = tableName(row.TableID);
    const expression = text(row.FilterExpression).trim();
    if (table && expression) roles.get(Number(row.RoleID))?.filters.push({ table, expression });
  }
  if (roles.size) model.roles = [...roles.values()];

  const hierarchies = new Map<number, BiModelHierarchy>();
  for (const row of rows('Hierarchy', 'SELECT ID, TableID, Name FROM Hierarchy ORDER BY ID')) {
    const table = tableName(row.TableID);
    if (table) hierarchies.set(Number(row.ID), { table, name: text(row.Name), levels: [] });
  }
  for (const row of rows('Level', 'SELECT HierarchyID, Name, ColumnID FROM Level ORDER BY HierarchyID, Ordinal')) {
    hierarchies.get(Number(row.HierarchyID))?.levels.push({ name: text(row.Name), column: columnNames.get(Number(row.ColumnID))?.name ?? '' });
  }
  if (hierarchies.size) model.hierarchies = [...hierarchies.values()];

  const groups = new Map<number, BiModelCalculationGroup>();
  for (const row of rows('CalculationGroup', 'SELECT ID, TableID FROM CalculationGroup ORDER BY ID')) {
    const table = tableName(row.TableID);
    if (table) groups.set(Number(row.ID), { table, items: [] });
  }
  for (const row of rows('CalculationItem', `SELECT CalculationGroupID, Name, Expression FROM CalculationItem ORDER BY CalculationGroupID${has('CalculationItem', 'Ordinal') ? ', Ordinal' : ''}, ID`)) {
    groups.get(Number(row.CalculationGroupID))?.items.push({ name: text(row.Name), expression: text(row.Expression) });
  }
  if (groups.size) model.calculationGroups = [...groups.values()];
  return model;
}

/** A .pbix `DataModel` entry as the model shape every Power BI format is read into. */
export function readPowerBiDataModel(stream: Buffer): PowerBiModel {
  return readModelMetadata(readModelMetadataFile(openDataModel(stream)));
}
