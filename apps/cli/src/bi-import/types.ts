import type { ImportedSqlParameter, SkippedSqlStatement } from '../sql-import-script.js';
import type { BiCalculation } from './calculations.js';

/** One query read out of a BI file, as SQL the import's script folding takes. */
export interface ExtractedSqlSource {
  /** Where it came from, for the draft list: `reports/sales.twb#Orders/Usage Stats`. */
  path: string;
  /** `-- name:` and `-- zlens-note:` header lines, then the SQL, with parameters written `${name}`. */
  content: string;
  sourceKind: 'tableau-workbook' | 'powerbi-project';
  /** The parameters the file declares, with their current values as defaults. */
  parameters: ImportedSqlParameter[];
  /** A report visual's draft (.pbix): its name, domain and entities, fixed by the report. */
  fromReport?: ReportDraftMetadata;
}

/**
 * What a Power BI visual's draft is called and where it belongs (Migration,
 * M9). Its name and entities are read from the report, never guessed, so
 * importing the same file again gives the same names and entities. Every
 * draft of a report has one domain, chosen once per import. AI writes the
 * description, and the domain only when nothing else names one.
 */
export interface ReportDraftMetadata {
  /** The report's file name: the drafts that share one domain. */
  report: string;
  /** The visual's own title, as the report writes it. */
  name: string;
  /** One domain for every draft of the report. */
  domain: string;
  /** Where the domain came from, in the order it is chosen. */
  domainFrom: ReportDomainSource;
  /** What the visual groups by, as the draft names those columns; none for a card. */
  entities: string[];
}

/**
 * How a report's one domain was chosen: the Import screen's Domain field; an
 * existing project domain its tables or terms fit; the AI's domain for its
 * first draft; or, with no AI model, the report's file name.
 */
export type ReportDomainSource = 'import' | 'project' | 'ai' | 'report-name';

export interface ExtractedBiFile {
  sources: ExtractedSqlSource[];
  /** What has no SQL to import (table loads, calculated fields, DAX measures), with the reason. */
  skipped: SkippedSqlStatement[];
  /** What the file holds besides SQL, for `zlens migrate assess`. */
  inventory?: BiInventory;
  /** Where each field of each data source (Tableau) or model (Power BI) reads from, for turning calculations into metrics. */
  models?: BiCalculationModel[];
  /** Tableau worksheets and the filters saved on them, which an export of the worksheet does not show. */
  worksheets?: BiWorksheet[];
  /** Power BI: the report's visuals, each as the question it asks, from a .pbix's report part. */
  report?: BiReport;
}

/** The aggregates a Power BI visual applies to a column, as SQL has them. */
export type BiReportAggregate = 'sum' | 'avg' | 'count' | 'count_distinct' | 'min' | 'max';

/** A condition a Power BI filter keeps rows by, on columns of one Power BI table. */
export type BiReportCondition =
  | { kind: 'compare'; column: string; operator: '=' | '<>' | '>' | '>=' | '<' | '<='; value: BiLiteral }
  | { kind: 'in'; column: string; values: BiLiteral[] }
  | { kind: 'contains' | 'starts-with' | 'ends-with'; column: string; value: string }
  | { kind: 'not'; part: BiReportCondition }
  | { kind: 'and' | 'or'; parts: BiReportCondition[] };

/** One filter that applies to a visual: on the whole report, its page, or the visual itself. */
export interface BiReportFilter {
  level: 'report' | 'page' | 'visual' | 'slicer';
  entity: string;
  /** The column it filters, as the Power BI table names it. */
  column: string;
  /** In Power BI's words, as an export's "Applied filters" line puts it: `SHIP_YEAR is 1997`. */
  words: string;
  condition: BiReportCondition;
}

/**
 * One data visual of a Power BI report as the question it asks: the table it
 * reads, what it groups by, what it adds up, and every filter on it.
 */
export interface BiReportQuestion {
  /** `<page>/<visual>`, the report's own ids: stable within the file. */
  id: string;
  page: string;
  /** Power BI's name for the kind of visual: `tableEx`, `clusteredBarChart`, `cardVisual`. */
  visualType: string;
  /** The visual's title, else what it shows: `Net revenue by Nation`. */
  title: string;
  /** The Power BI table its fields read. */
  entity: string;
  /** Columns it groups by, with the name the visual (and its export) gives each. */
  groupBy: Array<{ column: string; label: string }>;
  values: Array<{ column: string; aggregate: BiReportAggregate; label: string }>;
  filters: BiReportFilter[];
  orderBy: Array<{ label: string; descending: boolean }>;
  /** Why no query can be drafted from it: a DAX measure, two tables, a filter ZLens can't read. */
  leftOut?: string;
  /** The report gives it a title of its own (else the title says what it shows). */
  titled?: boolean;
  /** Where it sits on its page. */
  position?: BiVisualPosition;
  /** How it shows its numbers, where the report says so. */
  format?: BiVisualFormat;
  /** Whole-report import only (`powerBiWholeReport`): each field with the Power BI table it reads, and what stops it besides the model. */
  reading?: BiReportReading;
  /** Whole-report import only: drafted through its model's measures and relationships. */
  join?: BiReportJoin;
}

/** A visual's field as the whole-report import reads it: a column, a column added up, or a measure, on its Power BI table. */
export interface BiReportField {
  kind: 'column' | 'aggregate' | 'measure';
  entity: string;
  /** The column (as the database names it, once the model is read) or the measure. */
  name: string;
  aggregate?: BiReportAggregate;
  label: string;
}

export interface BiReportReading {
  fields: BiReportField[];
  /** Why it is left out whatever the model says: a median, a date hierarchy, a filter ZLens can't read. */
  blockers: string[];
}

/**
 * A visual drafted through its model: what it adds up is on one table (the
 * base), and every other table it groups or filters by is reached from the
 * base by active many-to-one relationships, one after another.
 */
export interface BiReportJoin {
  base: string;
  /** In order: each step from a table already joined to the next, by the relationship's columns (database names). */
  joins: Array<{ from: string; fromColumn: string; to: string; toColumn: string }>;
  /** Its columns in the visual's order. A measure's `entity` is the base. */
  columns: BiReportField[];
  /** The base's database columns (lower case) its measures read. */
  measureColumns: string[];
  /** Report and page filters on a table no relationship joins to the base: in Power BI they do not narrow it. */
  unrelatedFilters?: string[];
}

/** Where a visual sits on its page, in the report's own units (PBIR `position`, a Layout container's box). */
export interface BiVisualPosition {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The order a keyboard moves through the page's visuals. */
  tabOrder?: number;
}

/** How a visual shows its numbers: its data labels in millions (`displayUnits` 1000000) with 1 decimal (`precision` 1). */
export interface BiVisualFormat {
  /** 1000, 1000000, 1000000000 or 1000000000000; none when the report leaves it to Power BI (Auto). */
  displayUnits?: number;
  precision?: number;
}

/** A text box of the report, its paragraphs as Markdown. */
export interface BiReportText {
  /** `<page>/<visual>`, as a question's id. */
  id: string;
  page: string;
  markdown: string;
  position?: BiVisualPosition;
}

export interface BiReport {
  questions: BiReportQuestion[];
  /** Each Power BI table the questions read, with the columns they use. */
  tables: Array<{ entity: string; columns: string[] }>;
  /** Visuals that show no data (text boxes, images, buttons) or only filter (slicers), counted. */
  otherVisuals: number;
  /** The report's text boxes, for its pages. */
  texts?: BiReportText[];
  /** Each page by its name, with its size in the units of its visuals' positions. */
  pages?: Array<{ name: string; width?: number; height?: number }>;
  /** Whole-report import only: the model the report reads, for its visuals' measures. */
  model?: { calculations: BiCalculation[]; model: BiCalculationModel };
}

export interface BiWorksheet {
  name: string;
  /** The filters saved on it that narrow its rows, as the workbook has them: the person may have changed them before exporting. */
  filters: Array<{ field: string; words: string }>;
}

export type BiDataType = 'integer' | 'number' | 'string' | 'date' | 'boolean' | 'unknown';

/** A database table as the BI file names it. */
export interface BiTableSource {
  schema?: string;
  table: string;
  /** The server and database the file connects to, as written, to compare with ZLens's connection. */
  server?: string;
  database?: string;
  /** The database, as people say it (`Snowflake`). */
  connector?: string;
}

export interface BiModelTable {
  /** Tableau relation name, or Power BI table name. */
  name: string;
  source?: BiTableSource;
  /** Why it is not one database table (Custom SQL, a file, Power Query steps that change rows). */
  noTable?: string;
  /** Power BI: how the report reads it. Text compares ignoring case in import mode. */
  mode?: 'import' | 'directQuery' | 'dual';
  /** Power BI: database columns (lower case) Power Query changes to a whole number or a date, with the type. */
  changedTypes?: Record<string, string>;
}

export interface BiModelField {
  /** Tableau: the field's internal name without brackets. Power BI: the column's name. */
  name: string;
  caption?: string;
  /** The `BiModelTable` it belongs to. */
  table: string;
  /** The database column it reads. */
  column: string;
  dataType: BiDataType;
}

export type BiLiteral =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'date'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' };

/** A Tableau data source or extract filter: it narrows every calculation on the data source. */
export interface BiSourceFilter {
  /** The field's internal name. */
  field: string;
  kind: 'include' | 'exclude' | 'range';
  values?: BiLiteral[];
  min?: BiLiteral;
  max?: BiLiteral;
  /** A range that also keeps empty values. */
  includeNull?: boolean;
  from: 'data source' | 'extract';
}

/** One Tableau data source, or one Power BI model: the tables and fields its calculations read. */
export interface BiCalculationModel {
  tool: 'tableau' | 'powerbi';
  /** The Tableau data source's caption (a calculation's `owner`), or the Power BI file's name. */
  name: string;
  sourcePath: string;
  tables: BiModelTable[];
  fields: BiModelField[];
  /** Tableau: data source and extract filters ZLens reads. */
  filters: BiSourceFilter[];
  /** Tableau: filters ZLens cannot read, in words. Any one leaves the data source's calculations out. */
  unreadableFilters: string[];
  /** Tableau: the data source joins tables (older joins): how many tables, and the inner joins by their tables. */
  joins?: { tables: number; inner: string[] };
  /** Tableau: the workbook reads an extract, not the live tables. */
  readsExtract?: boolean;
  /** Why no calculation on it can become a metric: a published data source, a text file. */
  noTables?: string;
  /**
   * Power BI, whole-report import only (the `powerBiWholeReport` switch): the
   * model's relationships, roles, hierarchies and calculation groups, as the
   * model has them. Absent in the standard version.
   */
  relationships?: BiModelRelationship[];
  roles?: BiModelRole[];
  hierarchies?: BiModelHierarchy[];
  calculationGroups?: BiModelCalculationGroup[];
}

/** A Power BI relationship. Power BI's defaults: active, many to one, filtering one way. */
export interface BiModelRelationship {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  /** An inactive relationship filters only where a measure turns it on (USERELATIONSHIP). */
  active: boolean;
  fromCardinality: 'one' | 'many';
  toCardinality: 'one' | 'many';
  crossFilter: 'single' | 'both' | 'automatic';
}

/** A Power BI role: who sees which rows, as DAX filters per table. ZLens reads them; it does not apply them. */
export interface BiModelRole {
  name: string;
  filters: Array<{ table: string; expression: string }>;
}

export interface BiModelHierarchy {
  table: string;
  name: string;
  /** Top level first: each level's name and the column it shows. */
  levels: Array<{ name: string; column: string }>;
}

/** A calculation group: a table whose items rewrite whatever measure a visual shows. */
export interface BiModelCalculationGroup {
  table: string;
  items: Array<{ name: string; expression: string }>;
}

/** A BI file's contents, counted: where its data comes from, its calculations and its report. */
export interface BiInventory {
  tool: 'tableau' | 'powerbi';
  /** Each data source (Tableau) or connector (Power BI), with the database it reads, as people say it. */
  dataSources: Array<{ name: string; database?: string }>;
  calculations: BiCalculation[];
  /** Tables loaded without SQL (read by name, or through Power Query steps): ZLens reads them from the database. */
  tablesWithoutSql: number;
  /** Worksheets and dashboards (Tableau) or report pages (Power BI), with each one's chart types. */
  pages: BiReportPage[];
}

export interface BiReportPage {
  name: string;
  kind: 'worksheet' | 'dashboard' | 'page';
  /** The visuals on it by type (`Bar`, `lineChart`); a Tableau worksheet has one. */
  visuals: string[];
}

export function sqlSourceContent(name: string, notes: string[], sql: string): string {
  const lines = [`-- name: ${name.replace(/[\r\n]+/g, ' ')}`, ...notes.filter(Boolean).map((note) => `-- zlens-note: ${note.replace(/[\r\n]+/g, ' ')}`), sql.trim()];
  return `${lines.join('\n')}\n`;
}

/** Names in a sentence: `A`, `A and B`, `A, B and C`, `A, B and 3 more`. */
export function andNames(names: string[], limit = 5): string {
  if (names.length > limit) return `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? '';
}

export function listNames(names: string[], limit = 5): string {
  const shown = names.slice(0, limit).join(', ');
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}
