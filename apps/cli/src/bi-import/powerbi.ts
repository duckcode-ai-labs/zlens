import { humanizeObjectName } from '../sql-import-script.js';
import { readPowerQuery, readPowerQueryParameter, readPowerQueryTable, type PowerQueryParameter } from './power-query.js';
import type { BiCalculation } from './calculations.js';
import type { BiReadOptions } from './powerbi-whole-report.js';
import {
  listNames,
  sqlSourceContent,
  type BiCalculationModel,
  type BiDataType,
  type BiInventory,
  type BiModelCalculationGroup,
  type BiModelHierarchy,
  type BiModelRelationship,
  type BiModelRole,
  type BiModelTable,
  type BiReportPage,
  type ExtractedBiFile,
} from './types.js';
import { decodeModelText, readZipFile } from './zip.js';

/**
 * Native SQL from a Power BI model: a template (.pbit, whose DataModelSchema
 * is the model as JSON), a project's model.bim, or a project's TMDL folder
 * (`<name>.SemanticModel/definition`). Each table's Power Query is read for
 * native SQL; tables that load without SQL, calculated tables and DAX
 * measures are listed as left out.
 */

export interface PowerBiModel {
  tables: Array<{
    name: string;
    partitions: Array<{ name: string; mode?: string; type: string; expression: string }>;
    measures: Array<{ name: string; expression: string }>;
    /** Calculated columns (a data column has no expression). */
    columns: Array<{ name: string; expression: string }>;
    /** Data columns: the name the report uses, its type, and the column Power Query gives it. */
    dataColumns: Array<{ name: string; dataType?: string; sourceColumn?: string }>;
  }>;
  expressions: Array<{ name: string; expression: string }>;
  /** The model's storage mode, for a partition that does not name its own. */
  defaultMode?: string;
  /** Read from every model format; used only by the whole-report import. */
  relationships?: BiModelRelationship[];
  roles?: BiModelRole[];
  hierarchies?: BiModelHierarchy[];
  calculationGroups?: BiModelCalculationGroup[];
}

export function extractPowerBiTemplate(zip: Buffer, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  const schema = readZipFile(zip, (name) => name === 'DataModelSchema');
  if (!schema) throw new Error(`${displayPath} has no DataModelSchema; save it again as a Power BI template (.pbit).`);
  const extracted = extractPowerBiModelJson(decodeModelText(schema.data), displayPath, options);
  if (extracted.inventory) {
    try {
      const layout = readZipFile(zip, (name) => name === 'Report/Layout');
      if (layout) extracted.inventory.pages = readPowerBiReportLayout(decodeModelText(layout.data));
    } catch {
      // The report is only counted; its queries are what the import needs.
    }
  }
  return extracted;
}

/**
 * A report's pages and their visuals from its layout JSON: a template's
 * `Report/Layout`, or a PBIP report's `report.json` (the older format).
 */
export function readPowerBiReportLayout(text: string): BiReportPage[] {
  const layout = JSON.parse(text) as { sections?: Array<{ displayName?: string; name?: string; visualContainers?: Array<{ config?: string }> }> };
  return (layout.sections ?? []).map((section) => ({
    name: section.displayName || section.name || 'Page',
    kind: 'page' as const,
    visuals: (section.visualContainers ?? []).map((container) => {
      try {
        return String((JSON.parse(container.config ?? '{}') as { singleVisual?: { visualType?: string } }).singleVisual?.visualType ?? '');
      } catch {
        return '';
      }
    }).filter(Boolean),
  }));
}

/**
 * A PBIP report in the PBIR format: `definition/pages/<page>/page.json` and
 * `definition/pages/<page>/visuals/<visual>/visual.json`, paths relative to the
 * report folder.
 */
export function readPowerBiReportDefinition(files: Array<{ path: string; text: string }>): BiReportPage[] {
  const pages = new Map<string, BiReportPage>();
  const pageOf = (id: string) => {
    const page = pages.get(id) ?? { name: id, kind: 'page' as const, visuals: [] };
    pages.set(id, page);
    return page;
  };
  const normalized = files.map((file) => ({ path: file.path.replace(/\\/g, '/'), text: file.text })).sort((a, b) => a.path.localeCompare(b.path));
  for (const file of normalized) {
    const pageMatch = /(?:^|\/)pages\/([^/]+)\/page\.json$/i.exec(file.path);
    const visualMatch = /(?:^|\/)pages\/([^/]+)\/visuals\/[^/]+\/visual\.json$/i.exec(file.path);
    try {
      if (pageMatch) {
        const json = JSON.parse(file.text) as { displayName?: string };
        const page = pageOf(pageMatch[1]!);
        if (json.displayName) page.name = json.displayName;
      } else if (visualMatch) {
        const json = JSON.parse(file.text) as { visual?: { visualType?: string } };
        if (json.visual?.visualType) pageOf(visualMatch[1]!).visuals.push(json.visual.visualType);
      }
    } catch {
      // A file that does not parse is not counted.
    }
  }
  // `pages/pages.json` lists the pages in the order the report shows them.
  let order: string[] = [];
  try {
    order = (JSON.parse(normalized.find((file) => /(?:^|\/)pages\/pages\.json$/i.test(file.path))?.text ?? '{}') as { pageOrder?: string[] }).pageOrder ?? [];
  } catch {
    // Without it, pages come in folder order.
  }
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [...pages.entries()].sort((a, b) => rank(a[0]) - rank(b[0])).map(([, page]) => page);
}

export function extractPowerBiModelJson(text: string, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  return extractFromModel(readPowerBiModelJson(text), displayPath, options);
}

/** A model as JSON (a template's DataModelSchema, a project's model.bim). */
export function readPowerBiModelJson(text: string): PowerBiModel {
  const json = JSON.parse(text) as { model?: { tables?: any[]; expressions?: any[]; defaultMode?: string; relationships?: any[]; roles?: any[] } };
  const joined = (value: unknown) => (Array.isArray(value) ? value.join('\n') : typeof value === 'string' ? value : '');
  const model: PowerBiModel = {
    tables: (json.model?.tables ?? []).map((table: any) => ({
      name: String(table.name ?? ''),
      partitions: (table.partitions ?? []).map((partition: any) => ({
        name: String(partition.name ?? table.name ?? ''),
        mode: partition.mode,
        type: String(partition.source?.type ?? 'm'),
        expression: joined(partition.source?.expression),
      })),
      measures: (table.measures ?? []).map((measure: any) => ({ name: String(measure.name ?? ''), expression: joined(measure.expression) })),
      columns: (table.columns ?? [])
        .filter((column: any) => column.type === 'calculated' && joined(column.expression).trim())
        .map((column: any) => ({ name: String(column.name ?? ''), expression: joined(column.expression) })),
      dataColumns: (table.columns ?? [])
        .filter((column: any) => (column.type ?? 'data') === 'data' && column.name)
        .map((column: any) => ({
          name: String(column.name),
          ...(column.dataType ? { dataType: String(column.dataType) } : {}),
          ...(column.sourceColumn ? { sourceColumn: String(column.sourceColumn) } : {}),
        })),
    })),
    expressions: (json.model?.expressions ?? []).map((expression: any) => ({ name: String(expression.name ?? ''), expression: joined(expression.expression) })),
    ...(json.model?.defaultMode ? { defaultMode: json.model.defaultMode } : {}),
  };
  // Read for the whole-report import only; a model whose parts are not lists is read as before, without them.
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  const relationships = list(json.model?.relationships).flatMap((relationship: any): BiModelRelationship[] => {
    if (!relationship?.fromTable || !relationship?.fromColumn || !relationship?.toTable || !relationship?.toColumn) return [];
    return [{
      fromTable: String(relationship.fromTable),
      fromColumn: String(relationship.fromColumn),
      toTable: String(relationship.toTable),
      toColumn: String(relationship.toColumn),
      active: relationship.isActive !== false,
      fromCardinality: relationship.fromCardinality === 'one' ? 'one' : 'many',
      toCardinality: relationship.toCardinality === 'many' ? 'many' : 'one',
      crossFilter: crossFilterOf(relationship.crossFilteringBehavior),
    }];
  });
  const roles = list(json.model?.roles).map((role: any): BiModelRole => ({
    name: String(role?.name ?? ''),
    filters: list(role?.tablePermissions)
      .filter((permission: any) => joined(permission?.filterExpression).trim())
      .map((permission: any) => ({ table: String(permission.name ?? ''), expression: joined(permission.filterExpression).trim() })),
  }));
  const hierarchies = list(json.model?.tables).flatMap((table: any) => list(table?.hierarchies).map((hierarchy: any): BiModelHierarchy => ({
    table: String(table.name ?? ''),
    name: String(hierarchy?.name ?? ''),
    levels: [...list(hierarchy?.levels)]
      .sort((a: any, b: any) => Number(a?.ordinal ?? 0) - Number(b?.ordinal ?? 0))
      .map((level: any) => ({ name: String(level?.name ?? ''), column: String(level?.column ?? '') })),
  })));
  const calculationGroups = list(json.model?.tables).filter((table: any) => table?.calculationGroup).map((table: any): BiModelCalculationGroup => ({
    table: String(table.name ?? ''),
    items: list(table.calculationGroup.calculationItems).map((item: any) => ({ name: String(item?.name ?? ''), expression: joined(item?.expression) })),
  }));
  return {
    ...model,
    ...(relationships.length ? { relationships } : {}),
    ...(roles.length ? { roles } : {}),
    ...(hierarchies.length ? { hierarchies } : {}),
    ...(calculationGroups.length ? { calculationGroups } : {}),
  };
}

function crossFilterOf(value: unknown): BiModelRelationship['crossFilter'] {
  const text = String(value ?? '').toLowerCase();
  if (text === 'bothdirections') return 'both';
  if (text === 'automatic') return 'automatic';
  return 'single';
}

/** A PBIP TMDL folder: `files` are its .tmdl files (tables/*.tmdl, expressions.tmdl), paths relative to `definition/`. */
export function extractPowerBiTmdl(files: Array<{ path: string; text: string }>, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  return extractFromModel(readPowerBiTmdl(files), displayPath, options);
}

/** A model's TMDL files read together. */
export function readPowerBiTmdl(files: Array<{ path: string; text: string }>): PowerBiModel {
  const model: PowerBiModel = { tables: [], expressions: [] };
  for (const file of files) {
    const parsed = parseTmdl(file.text);
    model.tables.push(...parsed.tables);
    model.expressions.push(...parsed.expressions);
    if (parsed.defaultMode) model.defaultMode = parsed.defaultMode;
    for (const key of ['relationships', 'roles', 'hierarchies', 'calculationGroups'] as const) {
      const found = parsed[key] as unknown[] | undefined;
      if (found?.length) (model[key] as unknown[] | undefined) = [...((model[key] as unknown[] | undefined) ?? []), ...found];
    }
  }
  return model;
}

/** A model read any way (template, model.bim, TMDL, a .pbix's own model) as the import's queries, calculations and tables. */
export function extractPowerBiModel(model: PowerBiModel, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  return extractFromModel(model, displayPath, options);
}

function extractFromModel(model: PowerBiModel, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  const fileName = displayPath.replace(/\/definition$/, '').split('/').pop() ?? displayPath;
  const parameters = new Map<string, PowerQueryParameter>();
  const shared = new Map<string, string>();
  for (const expression of model.expressions) {
    const parameter = readPowerQueryParameter(expression.name, expression.expression);
    if (parameter) {
      parameters.set(expression.name, parameter);
      parameters.set(expression.name.toLowerCase(), parameter);
    } else {
      shared.set(expression.name, expression.expression);
    }
  }
  const inventory: BiInventory = { tool: 'powerbi', dataSources: [], calculations: [], tablesWithoutSql: 0, pages: [] };
  const calculationModel: BiCalculationModel = { tool: 'powerbi', name: fileName, sourcePath: displayPath, tables: [], fields: [], filters: [], unreadableFilters: [] };
  // Only the whole-report import (Snowflake app) carries the model's joins, roles, hierarchies and calculation groups.
  if (options.powerBiWholeReport) {
    if (model.relationships?.length) calculationModel.relationships = model.relationships;
    if (model.roles?.length) calculationModel.roles = model.roles;
    if (model.hierarchies?.length) calculationModel.hierarchies = model.hierarchies;
    if (model.calculationGroups?.length) calculationModel.calculationGroups = model.calculationGroups;
  }
  const result: ExtractedBiFile = { sources: [], skipped: [], inventory, models: [calculationModel] };
  const connectors = new Map<string, BiInventory['dataSources'][number]>();
  const tableLoads: string[] = [];
  const tablesLoaded = new Set<string>();
  const otherLoads: string[] = [];
  const calculatedTables: string[] = [];
  const measures: string[] = [];
  const calculation = (name: string, formula: string, role: BiCalculation['role'], owner: string): BiCalculation => ({ name, formula, language: 'dax', role, owner, sourcePath: displayPath });
  for (const table of model.tables) {
    calculationModel.tables.push(modelTable(table, shared, model.defaultMode));
    const renames = table.partitions.length === 1 && table.partitions[0]!.type === 'm' ? readPowerQueryTable(table.partitions[0]!.expression, { shared }).renames : new Map<string, string>();
    for (const column of table.dataColumns) {
      const loaded = column.sourceColumn ?? column.name;
      calculationModel.fields.push({ name: column.name, table: table.name, column: renames.get(loaded.toLowerCase()) ?? loaded, dataType: powerBiDataType(column.dataType) });
    }
    measures.push(...table.measures.map((measure) => `${measure.name} = ${measure.expression.replace(/\s+/g, ' ').slice(0, 60)}`));
    inventory.calculations.push(...table.measures.map((measure) => calculation(measure.name, measure.expression, 'measure', table.name)));
    inventory.calculations.push(...table.columns.map((column) => calculation(column.name, column.expression, 'column', table.name)));
    for (const partition of table.partitions) {
      if (partition.type !== 'm') {
        // A table that only holds measures ({BLANK()}) is not a calculation of its own.
        if (partition.type === 'calculated' && !/^\{?\s*BLANK\(\)\s*\}?$/i.test(partition.expression.trim())) {
          calculatedTables.push(table.name);
          inventory.calculations.push(calculation(table.name, partition.expression, 'table', table.name));
        }
        continue;
      }
      const reading = readPowerQuery(partition.expression, { parameters, shared });
      // A database connector, else what it loads from (Csv.Document, Excel.Workbook, Web.Contents).
      const source = reading.connector ?? reading.otherSources[0];
      if (source && !connectors.has(source)) connectors.set(source, { name: source, database: source });
      reading.queries.forEach((query, index) => {
        const name = humanizeObjectName(table.name) || table.name;
        const fullName = reading.queries.length > 1 ? `${name} ${index + 1}` : name;
        const notes = [
          `From Power BI ${fileName}, table ${table.name}${query.connector ? ` on ${query.connector}` : ''}${partition.mode === 'directQuery' ? ' (DirectQuery)' : ''}.`,
          ...query.notes,
        ];
        result.sources.push({
          path: `${displayPath}#${table.name}${reading.queries.length > 1 ? `/${index + 1}` : ''}`,
          content: sqlSourceContent(fullName, notes, query.sql),
          sourceKind: 'powerbi-project',
          parameters: query.parameters,
        });
      });
      if (!reading.queries.length && reading.tables.length) {
        tableLoads.push(`${table.name} (${reading.tables.join(', ')})`);
        tablesLoaded.add(table.name);
      }
      else if (!reading.queries.length && reading.otherSources.length) otherLoads.push(`${table.name} (${reading.otherSources.join(', ')})`);
    }
  }
  inventory.dataSources.push(...connectors.values());
  // Each table once, however many partitions it has; file and web loads are data sources, not database tables.
  inventory.tablesWithoutSql = tablesLoaded.size;
  if (tableLoads.length) {
    result.skipped.push({
      sourcePath: displayPath,
      kind: 'no-sql',
      reason: `${tableLoads.length} Power BI table${tableLoads.length === 1 ? ' loads a database table' : 's load database tables'} with Power Query steps, not SQL, so there is no query to import. ZLens reads those tables from the database itself.`,
      sql: listNames(tableLoads, 6),
    });
  }
  if (otherLoads.length) {
    result.skipped.push({
      sourcePath: displayPath,
      kind: 'no-sql',
      reason: `${otherLoads.length} Power BI table${otherLoads.length === 1 ? ' loads' : 's load'} from files or web sources, not a database, so there is no SQL to import.`,
      sql: listNames(otherLoads, 6),
    });
  }
  if (measures.length || calculatedTables.length) {
    const parts = [
      measures.length ? `${measures.length} DAX measure${measures.length === 1 ? '' : 's'}` : '',
      calculatedTables.length ? `${calculatedTables.length} calculated table${calculatedTables.length === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(' and ');
    result.skipped.push({
      sourcePath: displayPath,
      kind: 'calculations',
      reason: `${parts} ${measures.length + calculatedTables.length === 1 ? 'has' : 'have'} no SQL to import. Simple, filtered and ratio measures become metric drafts; the rest are listed with why.`,
      sql: listNames([...measures, ...calculatedTables.map((name) => `${name} (calculated table)`)], 4),
    });
  }
  return result;
}

/**
 * The database table a Power BI table loads, read from its one Power Query
 * partition. A table with several partitions, a native query, a file, a
 * calculated table, or Power Query steps that change rows has none.
 */
function modelTable(table: PowerBiModel['tables'][number], shared: Map<string, string>, defaultMode: string | undefined): BiModelTable {
  const partitions = table.partitions;
  const modes = partitions.map((partition) => (partition.mode ?? defaultMode ?? 'import').toLowerCase());
  const mode = modes.includes('directquery') ? 'directQuery' as const : modes.includes('dual') ? 'dual' as const : 'import' as const;
  if (partitions.length !== 1) return { name: table.name, mode, noTable: partitions.length ? 'It loads several partitions.' : 'It loads no data.' };
  const partition = partitions[0]!;
  if (partition.type !== 'm') return { name: table.name, mode, noTable: partition.type === 'calculated' ? 'It is a calculated table.' : `It loads with a ${partition.type} partition.` };
  const reading = readPowerQuery(partition.expression, { parameters: new Map(), shared });
  if (reading.queries.length) return { name: table.name, mode, noTable: 'It loads a native query, not a table.' };
  if (reading.otherSources.length) return { name: table.name, mode, noTable: `It loads from ${reading.otherSources.join(', ')}, not a database.` };
  const loaded = readPowerQueryTable(partition.expression, { shared });
  if (!loaded.source) return { name: table.name, mode, noTable: 'ZLens cannot tell which database table it loads.' };
  if (loaded.changingSteps.length) {
    return { name: table.name, mode, noTable: `Its Power Query changes the rows or values after loading (${Array.from(new Set(loaded.changingSteps)).join(', ')}).` };
  }
  return { name: table.name, mode, source: loaded.source, ...(Object.keys(loaded.changedTypes).length ? { changedTypes: loaded.changedTypes } : {}) };
}

function powerBiDataType(dataType: string | undefined): BiDataType {
  const type = (dataType ?? '').toLowerCase();
  if (type === 'int64') return 'integer';
  if (type === 'double' || type === 'decimal') return 'number';
  if (type === 'string') return 'string';
  if (type === 'datetime') return 'date';
  if (type === 'boolean') return 'boolean';
  return 'unknown';
}

// ── TMDL ────────────────────────────────────────────────────────────────────

/**
 * The parts of TMDL the import reads: `table`, its `partition … = m` with
 * `source =` (inline or the indented lines under it, or a ``` block), its
 * `measure`s, and `expression`s (parameters and shared queries).
 */
export function parseTmdl(text: string): Pick<PowerBiModel, 'tables' | 'expressions' | 'defaultMode' | 'relationships' | 'roles' | 'hierarchies' | 'calculationGroups'> {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const tables: PowerBiModel['tables'] = [];
  const expressions: PowerBiModel['expressions'] = [];
  const relationships: BiModelRelationship[] = [];
  const roles: BiModelRole[] = [];
  const hierarchies: BiModelHierarchy[] = [];
  const calculationGroups: BiModelCalculationGroup[] = [];
  let defaultMode: string | undefined;
  let table: PowerBiModel['tables'][number] | null = null;
  const indentOf = (line: string) => /^[\t ]*/.exec(line)![0].replace(/ {4}/g, '\t').length;
  const objectName = (raw: string) => raw.trim().replace(/^'(.*)'$/, '$1').replace(/''/g, "'");

  /** The value after `=` at line `index`: the rest of the line, or the deeper-indented block under it. */
  const valueAt = (index: number, rest: string): { value: string; next: number } => {
    const own = indentOf(lines[index]);
    if (rest.trim() && !rest.trim().startsWith('```')) {
      // A value can continue on deeper lines (expression X = let … in …).
      const block = deeperBlock(index + 1, own);
      return { value: [rest, ...block.lines].join('\n').trim(), next: block.next };
    }
    if (rest.trim().startsWith('```')) {
      const body: string[] = [];
      let at = index + 1;
      while (at < lines.length && !lines[at].trim().startsWith('```')) body.push(lines[at++]);
      return { value: dedent(body).trim(), next: at + 1 };
    }
    const block = deeperBlock(index + 1, own);
    return { value: dedent(block.lines).trim(), next: block.next };
  };
  const deeperBlock = (start: number, indent: number) => {
    const block: string[] = [];
    let at = start;
    while (at < lines.length && (!lines[at].trim() || indentOf(lines[at]) > indent)) block.push(lines[at++]);
    while (block.length && !block[block.length - 1].trim()) { block.pop(); at -= 1; }
    // Only the lines deeper than a property of the object itself: stop at the first
    // line at most one level deeper that looks like a property (`mode: import`).
    return { lines: block, next: at };
  };

  /** `'Sales Order'.'Order Date'` or `Sales.Amount`: the table and column a relationship names. */
  const columnRef = (raw: string | undefined) => {
    const match = /^('(?:[^']|'')+'|[^.']+)\.('(?:[^']|'')+'|[^']+)$/.exec((raw ?? '').trim());
    return match ? { table: objectName(match[1]!), column: objectName(match[2]!) } : null;
  };
  /** The lines under a top-level object (`relationship`, `role`): every deeper or blank line. */
  const blockEnd = (start: number, indent: number) => {
    let at = start;
    while (at < lines.length && (!lines[at].trim() || indentOf(lines[at]) > indent)) at += 1;
    return at;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    const modeMatch = !table ? /^\s+defaultMode:\s*(\w+)/.exec(line) : null;
    if (modeMatch) defaultMode = modeMatch[1];
    const relationshipMatch = /^relationship\s+\S/.exec(line);
    if (relationshipMatch) {
      // Its lines are read here and skipped below; the table being read stays as it was, as before.
      const end = blockEnd(index + 1, 0);
      const found: Record<string, string> = {};
      for (let at = index + 1; at < end; at += 1) {
        const property = /^\s+(fromColumn|toColumn|isActive|crossFilteringBehavior|fromCardinality|toCardinality)\s*:\s*(.+)$/.exec(lines[at]);
        if (property && indentOf(lines[at]) === 1) found[property[1]!] = property[2]!.trim();
      }
      const from = columnRef(found.fromColumn);
      const to = columnRef(found.toColumn);
      if (from && to) {
        relationships.push({
          fromTable: from.table,
          fromColumn: from.column,
          toTable: to.table,
          toColumn: to.column,
          active: found.isActive?.toLowerCase() !== 'false',
          fromCardinality: found.fromCardinality?.toLowerCase() === 'one' ? 'one' : 'many',
          toCardinality: found.toCardinality?.toLowerCase() === 'many' ? 'many' : 'one',
          crossFilter: crossFilterOf(found.crossFilteringBehavior),
        });
      }
      index = end - 1;
      continue;
    }
    const roleMatch = /^role\s+(.+)$/.exec(line);
    if (roleMatch) {
      const role: BiModelRole = { name: objectName(roleMatch[1]!), filters: [] };
      const end = blockEnd(index + 1, 0);
      let at = index + 1;
      while (at < end) {
        const permission = /^\s+tablePermission\s+('(?:[^']|'')+'|[^\s=]+)\s*=(.*)$/.exec(lines[at]);
        if (permission && indentOf(lines[at]) === 1) {
          const { value, next } = valueAt(at, permission[2]!);
          role.filters.push({ table: objectName(permission[1]!), expression: stripProperties(value) });
          at = Math.max(next, at + 1);
          continue;
        }
        at += 1;
      }
      roles.push(role);
      index = end - 1;
      continue;
    }
    const hierarchyMatch = table ? /^\s+hierarchy\s+(.+)$/.exec(line) : null;
    if (hierarchyMatch && table) {
      const own = indentOf(line);
      const hierarchy: BiModelHierarchy = { table: table.name, name: objectName(hierarchyMatch[1]!), levels: [] };
      const end = blockEnd(index + 1, own);
      let level: BiModelHierarchy['levels'][number] | null = null;
      for (let at = index + 1; at < end; at += 1) {
        const levelMatch = /^\s+level\s+(.+)$/.exec(lines[at]);
        const columnProperty = /^\s+column\s*:\s*(.+)$/.exec(lines[at]);
        if (levelMatch && indentOf(lines[at]) === own + 1) {
          level = { name: objectName(levelMatch[1]!), column: '' };
          hierarchy.levels.push(level);
        } else if (columnProperty && level && indentOf(lines[at]) === own + 2) {
          level.column = objectName(columnProperty[1]!);
        }
      }
      hierarchies.push(hierarchy);
      index = end - 1;
      continue;
    }
    if (table && /^\s+calculationGroup\s*$/.test(line)) {
      const own = indentOf(line);
      const group: BiModelCalculationGroup = { table: table.name, items: [] };
      const end = blockEnd(index + 1, own);
      let at = index + 1;
      while (at < end) {
        const item = /^\s+calculationItem\s+('(?:[^']|'')+'|[^\s=]+)\s*=(.*)$/.exec(lines[at]);
        if (item && indentOf(lines[at]) === own + 1) {
          const { value, next } = valueAt(at, item[2]!);
          const kept = value.split('\n');
          const cut = kept.findIndex((part, position) => position > 0 && /^\s*(?:formatStringDefinition|ordinal|description)\b/.test(part));
          group.items.push({ name: objectName(item[1]!), expression: stripProperties((cut > 0 ? kept.slice(0, cut) : kept).join('\n')) });
          at = Math.min(end, Math.max(next, at + 1));
          continue;
        }
        at += 1;
      }
      calculationGroups.push(group);
      index = end - 1;
      continue;
    }
    const tableMatch = /^table\s+(.+)$/.exec(line);
    if (tableMatch) {
      table = { name: objectName(tableMatch[1]), partitions: [], measures: [], columns: [], dataColumns: [] };
      tables.push(table);
      continue;
    }
    const expressionMatch = /^expression\s+('(?:[^']|'')+'|[^\s=]+)\s*=(.*)$/.exec(line);
    if (expressionMatch) {
      const { value, next } = valueAt(index, expressionMatch[2]);
      expressions.push({ name: objectName(expressionMatch[1]), expression: stripProperties(value) });
      index = next - 1;
      continue;
    }
    if (!table) continue;
    const measureMatch = /^\s+measure\s+('(?:[^']|'')+'|[^\s=]+)\s*=(.*)$/.exec(line);
    if (measureMatch) {
      const { value, next } = valueAt(index, measureMatch[2]);
      table.measures.push({ name: objectName(measureMatch[1]), expression: stripProperties(value) });
      index = next - 1;
      continue;
    }
    // A calculated column has `= expression`; a data column has none.
    const columnMatch = /^\s+column\s+('(?:[^']|'')+'|[^\s=]+)\s*=(.*)$/.exec(line);
    if (columnMatch) {
      const { value, next } = valueAt(index, columnMatch[2]);
      table.columns.push({ name: objectName(columnMatch[1]), expression: stripProperties(value) });
      index = next - 1;
      continue;
    }
    // A data column has no `=`; its type and source column are properties under it.
    const dataColumnMatch = /^\s+column\s+('(?:[^']|'')+'|[^\s=]+)\s*$/.exec(line);
    if (dataColumnMatch) {
      const column: PowerBiModel['tables'][number]['dataColumns'][number] = { name: objectName(dataColumnMatch[1]) };
      const own = indentOf(line);
      let at = index + 1;
      while (at < lines.length && (!lines[at].trim() || indentOf(lines[at]) > own)) {
        const property = /^\s+(dataType|sourceColumn)\s*:\s*(.+)$/.exec(lines[at]);
        if (property && indentOf(lines[at]) === own + 1) column[property[1] as 'dataType' | 'sourceColumn'] = objectName(property[2]);
        at += 1;
      }
      table.dataColumns.push(column);
      index = at - 1;
      continue;
    }
    const partitionMatch = /^\s+partition\s+('(?:[^']|'')+'|[^\s=]+)\s*=\s*(\w+)\s*$/.exec(line);
    if (partitionMatch) {
      const partition = { name: objectName(partitionMatch[1]), type: partitionMatch[2], expression: '', mode: undefined as string | undefined };
      const own = indentOf(line);
      let at = index + 1;
      while (at < lines.length && (!lines[at].trim() || indentOf(lines[at]) > own)) {
        const property = /^\s+(mode|source)\s*[:=](.*)$/.exec(lines[at]);
        if (property && indentOf(lines[at]) === own + 1) {
          if (property[1] === 'mode') partition.mode = property[2].trim();
          else {
            const { value, next } = valueAt(at, property[2]);
            partition.expression = value;
            at = next;
            continue;
          }
        }
        at += 1;
      }
      table.partitions.push(partition);
      index = at - 1;
      continue;
    }
    if (trimmed.startsWith('calculationGroup')) continue;
  }
  return {
    tables,
    expressions,
    ...(defaultMode ? { defaultMode } : {}),
    ...(relationships.length ? { relationships } : {}),
    ...(roles.length ? { roles } : {}),
    ...(hierarchies.length ? { hierarchies } : {}),
    ...(calculationGroups.length ? { calculationGroups } : {}),
  };
}

/** A TMDL value's own lines end where the object's properties (`lineageTag: …`, `annotation …`) start. */
function stripProperties(value: string): string {
  const lines = value.split('\n');
  const cut = lines.findIndex((line, index) => index > 0 && /^\s*(?:lineageTag|annotation|formatString|displayFolder|description|queryGroup|isHidden|resultType|kind|changedProperty|dataType|summarizeBy|sortByColumn|dataCategory|isNameInferred|isDataTypeInferred|isAvailableInMdx|sourceColumn)\b/.test(line));
  return (cut > 0 ? lines.slice(0, cut) : lines).join('\n').trim();
}

function dedent(lines: string[]): string {
  const indents = lines.filter((line) => line.trim()).map((line) => /^[\t ]*/.exec(line)![0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(cut)).join('\n');
}
