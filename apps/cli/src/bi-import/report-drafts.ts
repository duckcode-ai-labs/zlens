import { getDialect } from '@zlens/core';
import { sqlNamer } from '../import-metric-drafts.js';
import { sqlLogicFingerprint } from '../sql-import-script.js';
import { conditionColumns, questionWords, reportQuestionPath } from './powerbi-report.js';
import type { BiLiteral, BiReport, BiReportCondition, BiReportQuestion, BiReportText, BiVisualFormat, BiVisualPosition, ExtractedSqlSource, ReportDomainSource, ReportDraftMetadata } from './types.js';
import type { ReportDomainEvidence } from './report-domain.js';
import { andNames } from './types.js';

/**
 * A Power BI report's visuals as query drafts (P2, P4). Each Power BI table the
 * visuals read is matched to a table ZLens has read: by name with every column
 * the visuals use, else the one table that has them all; the person confirms it
 * or picks another table or view, or says the data is not from the database
 * (typed into Power BI, a file). Each visual on a matched table becomes SQL: its
 * group-by columns and aggregates, named as the visual (and its export) names
 * them, and every report, page, slicer and visual filter in the WHERE clause.
 * Those filters are the draft's stated filters when it is compared with the
 * visual's export.
 */

/** A table or view ZLens has read, as the import sees it. */
export interface ReportDatabaseTable {
  id: string;
  name: string;
  schema?: string;
  /** The relation as SQL names it, quoted for the dialect. */
  relation: string;
  kind?: string;
  columns: Array<{ name: string }>;
}

/** What the person typed to leave a Power BI table out: its data is not in the database. */
export const LEAVE_OUT = 'leave out';

export interface ReportTableMatch {
  /** The Power BI table. */
  entity: string;
  /** The columns its visuals use. */
  columns: string[];
  /** How many visuals read it. */
  visuals: number;
  status: 'matched' | 'picked' | 'not-matched' | 'left-out';
  /** matched or picked: the database table. */
  table?: { id: string; label: string };
  /** matched: by its name and columns, or by its columns alone. */
  how?: 'name' | 'columns';
  /** not-matched or left-out: why, in a sentence. */
  reason?: string;
  /** Tables to pick from, closest first, each with the columns it lacks. */
  options: Array<{ id: string; label: string; missing: string[] }>;
}

/** A visual's draft as the comparison finds it again: by its SQL, with the filters that SQL keeps. */
export interface ReportDraftRecord {
  /** `sqlLogicFingerprint` of the draft's SQL, as drafted and as the import may save it: an edited query is no longer this visual's. */
  fingerprints: string[];
  name: string;
  sourcePath: string;
  report: string;
  /** The visual whose columns the draft is named after. */
  visual: string;
  /** Every visual that shares this draft (M7), when more than one does. */
  visuals?: string[];
  filters: Array<{ column: string; words: string; level: string }>;
}

/**
 * A page of an imported report as Build this page reads it: each visual where
 * it sat, its kind, how it showed its numbers and the draft it became, and
 * each text box. Nothing here is a value from the report's data.
 */
export interface ReportPageRecord {
  /** The report's file name. */
  report: string;
  page: string;
  width?: number;
  height?: number;
  visuals: ReportPageVisual[];
  texts: BiReportText[];
}

export interface ReportPageVisual {
  id: string;
  title: string;
  visualType: string;
  position?: BiVisualPosition;
  format?: BiVisualFormat;
  /** The source path of the draft it became (`report.pbix#Page 1/Title`), the key to its import candidate. */
  draft?: string;
  /** The draft's columns: what the visual groups by, then what it adds up, as the draft names them. */
  groupBy: string[];
  values: string[];
  /** Why it has no draft. */
  leftOut?: string;
}

const MAX_OPTIONS = 8;

/** The database as people say it: `Snowflake`, else `the database`. */
export function databaseWords(driver: string | undefined): string {
  const names: Record<string, string> = { snowflake: 'Snowflake', duckdb: 'DuckDB', postgres: 'Postgres', postgresql: 'Postgres', redshift: 'Redshift', bigquery: 'BigQuery', databricks: 'Databricks', mysql: 'MySQL', sqlserver: 'SQL Server', fabric: 'Fabric' };
  return names[(driver ?? '').trim().toLowerCase()] ?? 'the database';
}

const squash = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '');
const tableLabel = (table: ReportDatabaseTable) => [table.schema, table.name].filter(Boolean).join('.');

function missingColumns(table: ReportDatabaseTable, columns: string[]): string[] {
  const have = new Set(table.columns.map((column) => column.name.toLowerCase()));
  return columns.filter((column) => !have.has(column.toLowerCase()));
}

/** A table the person named: by id, schema.name, its SQL name or its name alone (when only one has it). */
function findTable(tables: ReportDatabaseTable[], wanted: string): ReportDatabaseTable | undefined {
  const bare = (text: string) => text.replace(/["`[\]]/g, '').trim().toLowerCase();
  const target = bare(wanted);
  const exact = tables.find((table) => table.id.toLowerCase() === target || bare(tableLabel(table)) === target || bare(table.relation) === target);
  if (exact) return exact;
  const named = tables.filter((table) => table.name.toLowerCase() === target);
  return named.length === 1 ? named[0] : undefined;
}

/** The person's pick for a Power BI table, its name matched ignoring case. */
function pickFor(picks: Record<string, string>, entity: string): string | undefined {
  const found = Object.entries(picks).find(([key]) => key.trim().toLowerCase() === entity.trim().toLowerCase());
  return found?.[1]?.trim() || undefined;
}

/**
 * Each Power BI table the report's visuals read, matched to a table ZLens has
 * read. `tables` is null when ZLens has read none. `picks` are the person's
 * choices: a table, or `leave out`.
 */
export function matchReportTables(report: BiReport, tables: ReportDatabaseTable[] | null, picks: Record<string, string> = {}, driver?: string): ReportTableMatch[] {
  const database = databaseWords(driver);
  return report.tables.map(({ entity, columns }) => {
    const visuals = report.questions.filter((item) => !item.leftOut && item.entity === entity).length;
    const base = { entity, columns, visuals };
    const options = (tables ?? [])
      .map((table) => ({ table, missing: missingColumns(table, columns), sameName: squash(table.name) === squash(entity) }))
      .filter((option) => option.missing.length < columns.length || option.sameName)
      .sort((a, b) => a.missing.length - b.missing.length || Number(b.sameName) - Number(a.sameName) || tableLabel(a.table).localeCompare(tableLabel(b.table)))
      .slice(0, MAX_OPTIONS)
      .map((option) => ({ id: option.table.id, label: tableLabel(option.table), missing: option.missing }));
    const pick = pickFor(picks, entity);
    if (pick?.toLowerCase() === LEAVE_OUT) {
      return { ...base, status: 'left-out' as const, options, reason: `Left out: not from ${database}. You said its data was typed into Power BI or comes from a file, so there is no ${database} table to check its visuals against.` };
    }
    if (!tables) {
      return { ...base, status: 'not-matched' as const, options, reason: `ZLens has not read ${database === 'the database' ? "the database's" : `${database}'s`} tables yet, so '${entity}' can't be matched. Read them, then import the file again.` };
    }
    if (pick) {
      const table = findTable(tables, pick);
      if (!table) return { ...base, status: 'not-matched' as const, options, reason: `${pick} is not among the tables ZLens has read.` };
      const missing = missingColumns(table, columns);
      if (missing.length) return { ...base, status: 'not-matched' as const, options, reason: `${tableLabel(table)} has no column ${andNames(missing)}. Pick a table or view with ${andNames(columns, 8)}.` };
      return { ...base, status: 'picked' as const, table: { id: table.id, label: tableLabel(table) }, options };
    }
    const complete = tables.filter((table) => missingColumns(table, columns).length === 0);
    const byName = complete.filter((table) => squash(table.name) === squash(entity));
    const chosen = byName.length === 1 ? { table: byName[0]!, how: 'name' as const } : complete.length === 1 ? { table: complete[0]!, how: 'columns' as const } : null;
    if (chosen) return { ...base, status: 'matched' as const, table: { id: chosen.table.id, label: tableLabel(chosen.table) }, how: chosen.how, options };
    if (complete.length > 1) {
      return { ...base, status: 'not-matched' as const, options, reason: `${complete.length} tables have every column its visuals use (${andNames(complete.map(tableLabel), 4)}), so ZLens did not pick one. Pick its table or view.` };
    }
    return {
      ...base,
      status: 'not-matched' as const,
      options,
      reason: `No table ZLens has read has ${andNames(columns, 8)}. If its data was typed into Power BI ("Enter data") or comes from a file, it is not from ${database}: leave it out. Otherwise pick its table or view.`,
    };
  });
}

// ── SQL ─────────────────────────────────────────────────────────────────────

interface SqlParts {
  column: (name: string) => string;
  string: (value: string) => string;
  notes: Set<string>;
}

function literalSql(literal: BiLiteral, parts: SqlParts): string {
  if (literal.kind === 'number') return String(literal.value);
  if (literal.kind === 'boolean') return literal.value ? 'TRUE' : 'FALSE';
  if (literal.kind === 'date') return literal.value.includes(' ') ? `TIMESTAMP ${parts.string(literal.value)}` : `DATE ${parts.string(literal.value)}`;
  if (literal.kind === 'string') return parts.string(literal.value.toLowerCase());
  return 'NULL';
}

/** Whether a condition tests for blank: then NOT of it means "has a value". */
const testsBlank = (condition: BiReportCondition): boolean => (condition.kind === 'compare' && condition.value.kind === 'null')
  || (condition.kind === 'in' && condition.values.some((value) => value.kind === 'null'))
  || ((condition.kind === 'and' || condition.kind === 'or') && condition.parts.some(testsBlank))
  || (condition.kind === 'not' && testsBlank(condition.part));

/**
 * A condition as SQL. Power BI compares imported text ignoring case, so text
 * equality and matching do here too; excluding values keeps blank rows, as
 * Power BI's filter does.
 */
function conditionSql(condition: BiReportCondition, parts: SqlParts): string {
  const text = (column: string) => {
    parts.notes.add('Power BI compares text ignoring case in an imported table, so the text filters here do too.');
    return `lower(${parts.column(column)})`;
  };
  switch (condition.kind) {
    case 'compare': {
      const column = parts.column(condition.column);
      if (condition.value.kind === 'null') return `${column} ${condition.operator === '<>' ? 'IS NOT NULL' : 'IS NULL'}`;
      const left = condition.value.kind === 'string' && (condition.operator === '=' || condition.operator === '<>') ? text(condition.column) : column;
      const right = condition.value.kind === 'string' && left === column ? parts.string(condition.value.value) : literalSql(condition.value, parts);
      return `${left} ${condition.operator} ${right}`;
    }
    case 'in': {
      const values = condition.values.filter((value) => value.kind !== 'null');
      const blank = values.length < condition.values.length;
      const isText = values.some((value) => value.kind === 'string');
      const column = isText ? text(condition.column) : parts.column(condition.column);
      const listed = values.length ? `${column} IN (${values.map((value) => literalSql(value, parts)).join(', ')})` : '';
      const nullTest = blank ? `${parts.column(condition.column)} IS NULL` : '';
      return [listed, nullTest].filter(Boolean).length > 1 ? `(${listed} OR ${nullTest})` : listed || nullTest;
    }
    case 'contains':
    case 'starts-with':
    case 'ends-with': {
      const escaped = condition.value.toLowerCase().replace(/[!%_]/g, (char) => `!${char}`);
      const pattern = condition.kind === 'contains' ? `%${escaped}%` : condition.kind === 'starts-with' ? `${escaped}%` : `%${escaped}`;
      return `${text(condition.column)} LIKE ${parts.string(pattern)} ESCAPE '!'`;
    }
    case 'not': {
      const inner = conditionSql(condition.part, parts);
      if (testsBlank(condition.part)) return `NOT (${inner})`;
      const columns = conditionColumns(condition.part);
      return `(NOT (${inner}) OR ${columns.map((column) => `${parts.column(column)} IS NULL`).join(' OR ')})`;
    }
    case 'and':
    case 'or':
      return `(${condition.parts.map((part) => conditionSql(part, parts)).join(` ${condition.kind.toUpperCase()} `)})`;
  }
}

const AGGREGATE_SQL: Record<BiReportQuestion['values'][number]['aggregate'], (column: string) => string> = {
  sum: (column) => `SUM(${column})`,
  avg: (column) => `AVG(${column})`,
  count: (column) => `COUNT(${column})`,
  count_distinct: (column) => `COUNT(DISTINCT ${column})`,
  min: (column) => `MIN(${column})`,
  max: (column) => `MAX(${column})`,
};

/**
 * One visual's question as SQL on its matched table: each column named as the
 * visual names it, so its export's columns line up by name.
 */
export function reportQuestionSql(question: BiReportQuestion, table: ReportDatabaseTable, driver: string): { sql: string; notes: string[] } {
  const dialect = getDialect(driver.trim().toLowerCase());
  const name = sqlNamer(driver);
  const actual = new Map(table.columns.map((column) => [column.name.toLowerCase(), column.name]));
  const parts: SqlParts = {
    column: (column) => name(actual.get(column.toLowerCase()) ?? column),
    string: (value) => dialect.quoteString(value),
    notes: new Set(),
  };
  const select = [
    ...question.groupBy.map((field) => `  ${parts.column(field.column)} AS ${dialect.quoteIdentifier(field.label)}`),
    ...question.values.map((field) => `  ${AGGREGATE_SQL[field.aggregate](parts.column(field.column))} AS ${dialect.quoteIdentifier(field.label)}`),
  ];
  if (question.values.some((field) => field.aggregate === 'count_distinct')) parts.notes.add("Power BI's Count (Distinct) counts a blank as one more value; COUNT(DISTINCT …) does not.");
  const where = question.filters.map((filter) => conditionSql(filter.condition, parts));
  const lines = ['SELECT', select.join(',\n'), `FROM ${table.relation}`];
  if (where.length) lines.push(`WHERE ${where.join('\n  AND ')}`);
  if (question.groupBy.length) lines.push(`GROUP BY ${question.groupBy.map((field) => parts.column(field.column)).join(', ')}`);
  if (question.orderBy.length) lines.push(`ORDER BY ${question.orderBy.map((order) => `${dialect.quoteIdentifier(order.label)}${order.descending ? ' DESC' : ''}`).join(', ')}`);
  return { sql: lines.join('\n'), notes: [...parts.notes] };
}

// ── Drafts ──────────────────────────────────────────────────────────────────

export interface ReportDrafts {
  sources: ExtractedSqlSource[];
  /** Visuals on a table that is not matched, or left out, each with why. */
  skipped: Array<{ sourcePath: string; kind: 'visual'; reason: string; sql: string }>;
  tables: ReportTableMatch[];
  drafts: ReportDraftRecord[];
  /** The report's pages, for Build this page. */
  pages: ReportPageRecord[];
}

/**
 * The query drafts a report's visuals make once their tables are matched, as
 * SQL sources for the import: a name, a description of the visual's question,
 * notes, then the SQL. The visuals already left out (a measure, two tables)
 * are listed by the file reader.
 */
export function reportDraftSources(input: {
  report: BiReport;
  displayPath: string;
  tables: ReportDatabaseTable[] | null;
  picks?: Record<string, string>;
  driver: string;
  /**
   * The report's one domain and where it came from (the Import screen, or an
   * existing project domain). Without one, the report's file name stands in
   * until the AI's domain for its first draft replaces it.
   */
  domain?: { name: string; from: Exclude<ReportDomainSource, 'report-name'> };
}): ReportDrafts {
  const { report, displayPath } = input;
  const fileName = displayPath.split('/').pop() ?? displayPath;
  const domain = input.domain?.name.trim() ? { name: input.domain.name.trim(), from: input.domain.from } : { name: reportDomain(fileName), from: 'report-name' as const };
  const matches = matchReportTables(report, input.tables, input.picks ?? {}, input.driver);
  const result: ReportDrafts = { sources: [], skipped: [], tables: matches, drafts: [], pages: reportPages(report, fileName) };
  const byEntity = new Map(matches.map((match) => [match.entity, match]));
  const pageVisual = (question: BiReportQuestion) => result.pages.find((page) => page.page === question.page)?.visuals.find((visual) => visual.id === question.id);
  const usedPaths = new Set<string>();
  // Visuals left out are listed in report order.
  const skipped: Array<{ order: number; item: ReportDrafts['skipped'][number] }> = [];
  for (const group of sharedQuestions(report.questions.filter((question) => !question.leftOut))) {
    const primary = group.primary;
    const match = byEntity.get(primary.entity);
    const table = match?.table ? input.tables?.find((candidate) => candidate.id === match.table!.id) : undefined;
    if (!match || !table) {
      const reason = match?.status === 'left-out' ? match.reason! : `'${primary.entity}' is not matched to a table yet.${match?.reason ? ` ${match.reason}` : ''}`;
      for (const question of group.visuals) {
        skipped.push({ order: report.questions.indexOf(question), item: { sourcePath: reportQuestionPath(displayPath, question), kind: 'visual', reason, sql: questionWords(question) } });
        const visual = pageVisual(question);
        if (visual) visual.leftOut = reason;
      }
      continue;
    }
    // The draft is named as the visuals name it; two drafts never share a path, which is how a visual finds its draft.
    const named = { ...primary, title: group.name };
    let path = reportQuestionPath(displayPath, named);
    for (let index = 2; usedPaths.has(path); index += 1) path = reportQuestionPath(displayPath, { ...named, title: `${group.name} (${index})` });
    usedPaths.add(path);
    // Each visual's tile reads the draft's columns, named as the draft names them.
    const label = (column: string, aggregate?: string) => (aggregate
      ? primary.values.find((field) => field.column.toLowerCase() === column.toLowerCase() && field.aggregate === aggregate)?.label
      : primary.groupBy.find((field) => field.column.toLowerCase() === column.toLowerCase())?.label);
    for (const question of group.visuals) {
      const visual = pageVisual(question);
      if (!visual) continue;
      visual.draft = path;
      visual.groupBy = question.groupBy.map((field) => label(field.column) ?? field.label);
      visual.values = question.values.map((field) => label(field.column, field.aggregate) ?? field.label);
    }
    const { sql, notes } = reportQuestionSql(primary, table, input.driver);
    const stated = primary.filters.map((filter) => filter.words);
    const visualsWords = andNames(group.visuals.map((question, index) => `${index ? 'the ' : ''}${question.visualType} "${question.title}"`), 6);
    const titles = andNames(group.visuals.map((question) => `"${question.title}"`), 6);
    const others = group.visuals.filter((question) => question !== primary);
    const header = [
      `-- name: ${group.name.replace(/[\r\n]+/g, ' ')}`,
      `-- description: ${capitalize(questionWords(primary))}. The ${visualsWords} on page ${primary.page} of the Power BI report ${fileName}, with '${primary.entity}' read from ${match.table!.label}.`.replace(/[\r\n]+/g, ' '),
      `-- zlens-note: From Power BI ${fileName}, page ${primary.page}, ${group.visuals.length > 1 ? 'visuals' : 'visual'} ${titles}. '${primary.entity}' is ${match.status === 'picked' ? 'the table you picked' : match.how === 'name' ? 'matched by its name and columns' : 'matched by its columns'}, ${match.table!.label}.`.replace(/[\r\n]+/g, ' '),
      ...(others.length ? [`-- zlens-note: ${andNames(others.map((question) => `"${question.title}"`), 6)} ${others.length === 1 ? 'asks' : 'ask'} the same as "${primary.title}", so they share this draft: one query to check and certify, ${group.visuals.length} tiles. Its columns are named as "${primary.title}" names them.`.replace(/[\r\n]+/g, ' ')] : []),
      ...(stated.length ? [`-- zlens-note: The visual's filters, kept in the SQL: ${stated.join('; ')}. Compared with the visual's export, they count as stated filters.`.replace(/[\r\n]+/g, ' ')] : []),
      ...notes.map((note) => `-- zlens-note: ${note}`),
    ];
    // Named, placed and described by the report (M9): the same on every import of the file.
    const fromReport: ReportDraftMetadata = { report: fileName, name: group.name, domain: domain.name, domainFrom: domain.from, entities: reportEntities(primary) };
    result.sources.push({ path, content: `${header.join('\n')}\n${sql}\n`, sourceKind: 'powerbi-project', parameters: [], fromReport });
    result.drafts.push({
      fingerprints: [sqlLogicFingerprint(sql)],
      name: group.name,
      sourcePath: path,
      report: fileName,
      visual: primary.title,
      ...(others.length ? { visuals: group.visuals.map((question) => question.title) } : {}),
      filters: primary.filters.map((filter) => ({ column: filter.column, words: filter.words, level: filter.level })),
    });
  }
  result.skipped.push(...skipped.sort((a, b) => a.order - b.order).map((entry) => entry.item));
  return result;
}

/**
 * What a visual asks, whatever it names its columns or how it sorts: its
 * table, the columns it groups by, what it adds up and its filters. Visuals
 * of one import that ask the same share one draft (Migration v1, M7).
 */
export function reportQuestionKey(question: Pick<BiReportQuestion, 'entity' | 'groupBy' | 'values' | 'filters'>): string {
  const lower = (text: string) => text.trim().toLowerCase();
  const condition = (value: BiReportCondition) => JSON.stringify(value, (key, field) => (key === 'column' && typeof field === 'string' ? lower(field) : field));
  return JSON.stringify({
    entity: lower(question.entity),
    groupBy: question.groupBy.map((field) => lower(field.column)).sort(),
    values: question.values.map((field) => `${field.aggregate}:${lower(field.column)}`).sort(),
    filters: question.filters.map((filter) => condition(filter.condition)).sort(),
  });
}

const TABLE_VISUAL = /^(tableEx|table|pivotTable|matrix)$/i;

/**
 * The visuals grouped by what they ask, in report order. The draft takes its
 * columns' names from a table among them (what a table's export calls its
 * columns), else from the first; and its name from the first visual, in
 * report order, with a title of its own (else the first visual's).
 */
function sharedQuestions(questions: BiReportQuestion[]): Array<{ primary: BiReportQuestion; name: string; visuals: BiReportQuestion[] }> {
  const groups = new Map<string, BiReportQuestion[]>();
  for (const question of questions) {
    const key = reportQuestionKey(question);
    groups.set(key, [...(groups.get(key) ?? []), question]);
  }
  return [...groups.values()].map((visuals) => {
    const primary = visuals.find((question) => TABLE_VISUAL.test(question.visualType)) ?? visuals[0]!;
    const name = (visuals.find((question) => question.titled) ?? visuals[0]!).title.replace(/\s+/g, ' ').trim();
    return { primary, name, visuals };
  });
}

/**
 * What a report's drafts read and say, to find the project domain they fit:
 * the tables its visuals were matched to, and the visuals' titles and column
 * names.
 */
export function reportDomainEvidence(drafted: Pick<ReportDrafts, 'tables' | 'pages'>): ReportDomainEvidence {
  const tables = drafted.tables.filter((match) => match.table && (match.status === 'matched' || match.status === 'picked')).map((match) => match.table!.label);
  const visuals = drafted.pages.flatMap((page) => page.visuals).filter((visual) => visual.draft);
  const words = visuals.flatMap((visual) => [visual.title, ...visual.groupBy, ...visual.values]);
  return { tables, words: Array.from(new Set(words.filter(Boolean))) };
}

/**
 * A report's domain when nothing else names one (no Import screen domain, no
 * project domain it fits, no AI model): the report's file name, as a domain
 * is written (`net-revenue-by-nation-1997`).
 */
export function reportDomain(fileName: string): string {
  const stem = fileName.split('/').pop()!.replace(/\.[^.]+$/, '');
  return stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '') || 'imported';
}

/** A draft's entities: the columns its visual groups by, as the draft names them. A card groups by none. */
function reportEntities(question: BiReportQuestion): string[] {
  return Array.from(new Set(question.groupBy.map((field) => field.label.replace(/\s+/g, ' ').trim()).filter(Boolean)));
}

/** Each page of the report with its visuals and text boxes; Build this page puts them in order. */
function reportPages(report: BiReport, fileName: string): ReportPageRecord[] {
  const names = [...(report.pages ?? []).map((page) => page.name), ...report.questions.map((question) => question.page), ...(report.texts ?? []).map((text) => text.page)];
  return Array.from(new Set(names)).map((name) => {
    const size = report.pages?.find((page) => page.name === name);
    return {
      report: fileName,
      page: name,
      ...(size?.width ? { width: size.width } : {}),
      ...(size?.height ? { height: size.height } : {}),
      visuals: report.questions.filter((question) => question.page === name).map((question) => ({
        id: question.id,
        title: question.title,
        visualType: question.visualType,
        ...(question.position ? { position: question.position } : {}),
        ...(question.format ? { format: question.format } : {}),
        groupBy: question.groupBy.map((field) => field.label),
        values: question.values.map((field) => field.label),
        ...(question.leftOut ? { leftOut: question.leftOut } : {}),
      })),
      texts: (report.texts ?? []).filter((text) => text.page === name),
    };
  });
}

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}
