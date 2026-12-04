import { extractPowerBiModel, readPowerBiReportDefinition, readPowerBiReportLayout } from './powerbi.js';
import { readPowerBiDataModel } from './powerbi-datamodel.js';
import { joinReportToModel } from './powerbi-join.js';
import type { BiReadOptions } from './powerbi-whole-report.js';
import type {
  BiLiteral,
  BiReport,
  BiReportAggregate,
  BiReportCondition,
  BiReportField,
  BiReportFilter,
  BiReportPage,
  BiReportQuestion,
  BiReportText,
  BiVisualFormat,
  BiVisualPosition,
  ExtractedBiFile,
} from './types.js';
import { andNames } from './types.js';
import { decodeModelText, listZipEntries, readZipEntry } from './zip.js';

/**
 * The report part of a Power BI file, read as questions: each data visual is
 * the table it reads, what it groups by, what it adds up, and every filter on
 * it (report, page, slicer and visual). A .pbix keeps this as plain JSON: PBIR
 * (`Report/definition/…`) in new files, `Report/Layout` (UTF-16 JSON) in older
 * ones. Its model (`DataModel`) is compressed and not read here, so DAX
 * measures and relationships are not known: a visual that needs one is left
 * out, saying which.
 */

/** Visuals that show no data of their own. A slicer filters; its selection is read as a filter. */
const NO_DATA = new Set(['textbox', 'image', 'shape', 'basicShape', 'actionButton', 'pageNavigator', 'bookmarkNavigator', 'qnaVisual']);
const SLICERS = new Set(['slicer', 'advancedSlicerVisual', 'listSlicer', 'textSlicer', 'buttonSlicer']);
/** Roles that show extra fields on hover, not in the visual or its export of current layout. */
const HOVER_ROLES = new Set(['Tooltips']);

/**
 * Power BI's semantic query aggregate functions (`Aggregation.Function`). "Count"
 * (2) is the visual's Count (Distinct); CountNonNull (5) is its Count.
 */
const AGGREGATES: Record<number, { aggregate?: BiReportAggregate; words: string }> = {
  0: { aggregate: 'sum', words: 'Sum' },
  1: { aggregate: 'avg', words: 'Average' },
  2: { aggregate: 'count_distinct', words: 'Count (Distinct)' },
  3: { aggregate: 'min', words: 'Min' },
  4: { aggregate: 'max', words: 'Max' },
  5: { aggregate: 'count', words: 'Count' },
  6: { words: 'Median' },
  7: { words: 'Standard deviation' },
  8: { words: 'Variance' },
};

type Aliases = Map<string, string>;

/** A field a visual shows or a filter reads. */
type Field =
  | { kind: 'column'; entity: string; column: string }
  | { kind: 'aggregate'; entity: string; column: string; fn: number; aggregate?: BiReportAggregate; words: string }
  | { kind: 'measure'; entity: string; name: string }
  | { kind: 'hierarchy'; entity: string; column: string; level: string }
  | { kind: 'other'; what: string };

// ── Expressions ─────────────────────────────────────────────────────────────

function aliasesOf(from: unknown): Aliases {
  const aliases: Aliases = new Map();
  for (const item of Array.isArray(from) ? from : []) {
    if (item && typeof item.Name === 'string' && typeof item.Entity === 'string') aliases.set(item.Name, item.Entity);
  }
  return aliases;
}

function entityOf(expression: any, aliases: Aliases): string {
  const ref = expression?.SourceRef;
  if (typeof ref?.Entity === 'string') return ref.Entity;
  if (typeof ref?.Source === 'string') return aliases.get(ref.Source) ?? ref.Source;
  return '';
}

function readField(expression: any, aliases: Aliases): Field {
  if (expression?.Column) return { kind: 'column', entity: entityOf(expression.Column.Expression, aliases), column: String(expression.Column.Property ?? '') };
  if (expression?.Aggregation) {
    const inner = readField(expression.Aggregation.Expression, aliases);
    const fn = Number(expression.Aggregation.Function);
    const known = AGGREGATES[fn] ?? { words: `aggregate ${fn}` };
    if (inner.kind === 'column') return { kind: 'aggregate', entity: inner.entity, column: inner.column, fn, words: known.words, ...(known.aggregate ? { aggregate: known.aggregate } : {}) };
    return { kind: 'other', what: `${known.words.toLowerCase()} of ${fieldWords(inner)}` };
  }
  if (expression?.Measure) return { kind: 'measure', entity: entityOf(expression.Measure.Expression, aliases), name: String(expression.Measure.Property ?? '') };
  if (expression?.HierarchyLevel) {
    const hierarchy = expression.HierarchyLevel.Expression?.Hierarchy;
    const variation = hierarchy?.Expression?.PropertyVariationSource;
    const entity = entityOf(variation?.Expression ?? hierarchy?.Expression, aliases);
    return { kind: 'hierarchy', entity, column: String(variation?.Property ?? hierarchy?.Hierarchy ?? ''), level: String(expression.HierarchyLevel.Level ?? '') };
  }
  return { kind: 'other', what: 'a calculation' };
}

function fieldWords(field: Field): string {
  if (field.kind === 'column') return field.column;
  if (field.kind === 'aggregate') return `${field.words} of ${field.column}`;
  if (field.kind === 'measure') return `the measure ${field.name}`;
  if (field.kind === 'hierarchy') return `${field.column} (${field.level})`;
  return field.what;
}

/** The name Power BI gives a field when the person has not renamed it: `Sum of NET_REVENUE`. */
function defaultLabel(field: Field): string {
  if (field.kind === 'aggregate') return field.fn === 2 ? `Count of ${field.column} (Distinct)` : `${field.words} of ${field.column}`;
  if (field.kind === 'measure') return field.name;
  if (field.kind === 'hierarchy') return field.level;
  return field.kind === 'column' ? field.column : field.what;
}

/** A literal as Power BI writes it: `'France'`, `1997L`, `2.5D`, `2.5M`, `true`, `null`, `datetime'2024-01-01T00:00:00'`. */
export function readPowerBiLiteral(value: unknown): BiLiteral | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === 'null') return { kind: 'null' };
  if (text === 'true' || text === 'false') return { kind: 'boolean', value: text === 'true' };
  const quoted = /^'((?:[^']|'')*)'$/.exec(text);
  if (quoted) return { kind: 'string', value: quoted[1]!.replace(/''/g, "'") };
  const date = /^datetime'(\d{4}-\d{2}-\d{2})(?:T([\d:.]+))?'$/i.exec(text);
  if (date) return { kind: 'date', value: date[2] && !/^00:00:00(?:\.0+)?$/.test(date[2]) ? `${date[1]} ${date[2]}` : date[1]! };
  const number = /^(-?\d+(?:\.\d+)?(?:E[+-]?\d+)?)[LDM]?$/i.exec(text);
  if (number) return { kind: 'number', value: Number(number[1]) };
  return null;
}

function literalWords(literal: BiLiteral): string {
  if (literal.kind === 'null') return 'blank';
  if (literal.kind === 'boolean') return literal.value ? 'True' : 'False';
  return String(literal.value);
}

// ── Filters ─────────────────────────────────────────────────────────────────

type Read<T> = { ok: T; entities: Set<string> } | { problem: string };

const COMPARISONS: Record<number, '=' | '>' | '>=' | '<' | '<='> = { 0: '=', 1: '>', 2: '>=', 3: '<', 4: '<=' };

/** One condition of a filter's `Where`, on columns only. A filter on a total or a measure is a problem. */
function readCondition(condition: any, aliases: Aliases): Read<BiReportCondition> {
  const column = (expression: any): Read<string> => {
    const field = readField(expression, aliases);
    if (field.kind === 'column') return { ok: field.column, entities: new Set([field.entity]) };
    return { problem: `a filter on ${fieldWords(field)}` };
  };
  const both = <T>(left: Read<T>, right: Read<T>, make: (a: T, b: T) => BiReportCondition): Read<BiReportCondition> => {
    if ('problem' in left) return left;
    if ('problem' in right) return right;
    return { ok: make(left.ok, right.ok), entities: new Set([...left.entities, ...right.entities]) };
  };
  if (condition?.Comparison) {
    const operator = COMPARISONS[Number(condition.Comparison.ComparisonKind)];
    const read = column(condition.Comparison.Left);
    const literal = readPowerBiLiteral(condition.Comparison.Right?.Literal?.Value);
    if ('problem' in read) return read;
    if (!operator || !literal) return { problem: `a filter on ${read.ok} ZLens can't read` };
    return { ok: { kind: 'compare', column: read.ok, operator, value: literal }, entities: read.entities };
  }
  if (condition?.In) {
    const expressions = condition.In.Expressions;
    if (!Array.isArray(expressions) || expressions.length !== 1) return { problem: 'a filter on several columns at once' };
    const read = column(expressions[0]);
    if ('problem' in read) return read;
    const values = (Array.isArray(condition.In.Values) ? condition.In.Values : []).map((tuple: any) => readPowerBiLiteral(tuple?.[0]?.Literal?.Value));
    if (!values.length || values.some((value: BiLiteral | null) => !value)) return { problem: `a filter on ${read.ok} ZLens can't read` };
    return { ok: { kind: 'in', column: read.ok, values }, entities: read.entities };
  }
  for (const [key, kind] of [['Contains', 'contains'], ['StartsWith', 'starts-with'], ['EndsWith', 'ends-with']] as const) {
    if (!condition?.[key]) continue;
    const read = column(condition[key].Left);
    const literal = readPowerBiLiteral(condition[key].Right?.Literal?.Value);
    if ('problem' in read) return read;
    if (literal?.kind !== 'string') return { problem: `a filter on ${read.ok} ZLens can't read` };
    return { ok: { kind, column: read.ok, value: literal.value }, entities: read.entities };
  }
  if (condition?.Not) {
    const inner = readCondition(condition.Not.Expression, aliases);
    return 'problem' in inner ? inner : { ok: { kind: 'not', part: inner.ok }, entities: inner.entities };
  }
  if (condition?.And) return both(readCondition(condition.And.Left, aliases), readCondition(condition.And.Right, aliases), (a, b) => ({ kind: 'and', parts: [a, b] }));
  if (condition?.Or) return both(readCondition(condition.Or.Left, aliases), readCondition(condition.Or.Right, aliases), (a, b) => ({ kind: 'or', parts: [a, b] }));
  return { problem: 'a filter ZLens can\'t read' };
}

/** A condition in Power BI's words, after the field: `is 1997`, `is FRANCE or GERMANY`, `is greater than 10`. */
function conditionWords(condition: BiReportCondition): string {
  switch (condition.kind) {
    case 'compare': {
      const value = literalWords(condition.value);
      const words = { '=': 'is', '<>': 'is not', '>': 'is greater than', '>=': 'is greater than or equal to', '<': 'is less than', '<=': 'is less than or equal to' }[condition.operator];
      return `${words} ${value}`;
    }
    case 'in':
      return `is ${condition.values.map(literalWords).join(' or ')}`;
    case 'contains':
      return `contains ${condition.value}`;
    case 'starts-with':
      return `starts with ${condition.value}`;
    case 'ends-with':
      return `ends with ${condition.value}`;
    case 'not': {
      const inner = conditionWords(condition.part);
      if (/^is /.test(inner) && !/^is not /.test(inner)) return inner.replace(/^is /, 'is not ');
      if (/^contains /.test(inner)) return inner.replace(/^contains /, 'does not contain ');
      if (/^starts with /.test(inner)) return inner.replace(/^starts with /, 'does not start with ');
      if (/^ends with /.test(inner)) return inner.replace(/^ends with /, 'does not end with ');
      return `is not (${inner})`;
    }
    case 'and':
    case 'or':
      return condition.parts.map(conditionWords).join(` ${condition.kind} `);
  }
}

/** Every column a condition reads. */
export function conditionColumns(condition: BiReportCondition): string[] {
  switch (condition.kind) {
    case 'not':
      return conditionColumns(condition.part);
    case 'and':
    case 'or':
      return Array.from(new Set(condition.parts.flatMap(conditionColumns)));
    default:
      return [condition.column];
  }
}

interface FilterReading {
  filters: BiReportFilter[];
  /** Filters with a condition ZLens cannot turn into SQL, in words. */
  unreadable: string[];
}

/**
 * The filters in a `filterConfig.filters` (PBIR) or a Layout `filters` string.
 * A filter card with no condition (only the field, as Power BI adds for each
 * field of a visual) keeps every row and is not a filter.
 */
function readFilterList(items: unknown, level: BiReportFilter['level']): FilterReading {
  const reading: FilterReading = { filters: [], unreadable: [] };
  for (const item of Array.isArray(items) ? items as any[] : []) {
    const definition = item?.filter;
    const fieldExpression = item?.field ?? item?.expression;
    const field = fieldExpression ? readField(fieldExpression, new Map()) : undefined;
    const named = item?.displayName || (field ? fieldWords(field) : 'a field');
    const type = String(item?.type ?? '');
    if (!definition) continue;
    if (type === 'TopN') {
      reading.unreadable.push(`a Top N filter on ${named}`);
      continue;
    }
    if (type === 'RelativeDate' || type === 'RelativeTime') {
      reading.unreadable.push(`a relative date filter on ${named} (it moves with today's date)`);
      continue;
    }
    const filter = readFilterDefinition(definition, level, item?.displayName);
    if ('problem' in filter) reading.unreadable.push(filter.problem === 'a filter ZLens can\'t read' ? `a ${level} filter on ${named} ZLens can't read` : filter.problem);
    else if (filter.ok) reading.filters.push(filter.ok);
  }
  return reading;
}

/** A filter's `{ Version, From, Where }`: its conditions, all of which must hold. Null when it keeps every row. */
function readFilterDefinition(definition: any, level: BiReportFilter['level'], displayName?: string): { ok: BiReportFilter | null } | { problem: string } {
  const aliases = aliasesOf(definition?.From);
  const conditions: BiReportCondition[] = [];
  const entities = new Set<string>();
  for (const where of Array.isArray(definition?.Where) ? definition.Where : []) {
    const read = readCondition(where?.Condition, aliases);
    if ('problem' in read) return read;
    conditions.push(read.ok);
    for (const entity of read.entities) entities.add(entity);
  }
  if (!conditions.length) return { ok: null };
  if (entities.size > 1) return { problem: `a filter across ${andNames([...entities])}` };
  const condition: BiReportCondition = conditions.length === 1 ? conditions[0]! : { kind: 'and', parts: conditions };
  const columns = conditionColumns(condition);
  const column = columns[0]!;
  const label = displayName?.trim() || column;
  return {
    ok: {
      level,
      entity: [...entities][0] ?? '',
      column,
      words: `${label} ${conditionWords(condition)}`,
      condition,
    },
  };
}

// ── Layout and text ─────────────────────────────────────────────────────────

const finite = (value: unknown): number | undefined => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
};

/** A visual's box on its page: PBIR `position`, or a Layout container's `x`, `y`, `width` and `height`. */
export function readVisualPosition(value: any, tabOrder?: unknown): BiVisualPosition | undefined {
  const x = finite(value?.x);
  const y = finite(value?.y);
  const width = finite(value?.width);
  const height = finite(value?.height);
  if (x === undefined || y === undefined || !width || !height || width < 0 || height < 0) return undefined;
  const order = finite(tabOrder ?? value?.tabOrder);
  return { x, y, width, height, ...(order !== undefined ? { tabOrder: order } : {}) };
}

/** Power BI's display units other than Auto (0) and None (1). */
const DISPLAY_UNITS = new Set([1_000, 1_000_000, 1_000_000_000, 1_000_000_000_000]);
/** Where a visual keeps the format of the numbers it shows: data labels, or a card's callout value. */
const FORMAT_OBJECTS = ['labels', 'dataLabels', 'value', 'calloutValue', 'values'];

/** How a visual shows its numbers, where the report says so: `labelDisplayUnits` 1000000 and `labelPrecision` 1. */
export function readVisualFormat(objects: any): BiVisualFormat | undefined {
  const value = (property: any) => readPowerBiLiteral(property?.expr?.Literal?.Value);
  for (const key of FORMAT_OBJECTS) {
    for (const entry of Array.isArray(objects?.[key]) ? objects[key] : []) {
      // A setting for one series only (it has a selector) is not the visual's.
      if (entry?.selector) continue;
      const properties = entry?.properties ?? {};
      const units = value(properties.labelDisplayUnits ?? properties.displayUnits);
      const precision = value(properties.labelPrecision ?? properties.precision);
      const format: BiVisualFormat = {
        ...(units?.kind === 'number' && DISPLAY_UNITS.has(units.value) ? { displayUnits: units.value } : {}),
        ...(precision?.kind === 'number' && Number.isInteger(precision.value) && precision.value >= 0 && precision.value <= 10 ? { precision: precision.value } : {}),
      };
      if (format.displayUnits !== undefined || format.precision !== undefined) return format;
    }
  }
  return undefined;
}

/** Text as Markdown shows it, with the characters Markdown reads escaped. */
function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]<>])/g, '\\$1');
}

/**
 * A text box's paragraphs as Markdown, one paragraph each: bold and italic
 * runs kept, a run with a web link as a link, a bulleted or numbered
 * paragraph as a list item. Its fonts, sizes and colours are not kept.
 */
export function textBoxMarkdown(objects: any): string {
  const paragraphs = objects?.general?.[0]?.properties?.paragraphs;
  if (!Array.isArray(paragraphs)) return '';
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    const runs = Array.isArray(paragraph?.textRuns) ? paragraph.textRuns : [];
    const text = runs.map((run: any) => {
      const value = typeof run?.value === 'string' ? run.value.replace(/\s+/g, ' ') : '';
      const core = value.trim();
      if (!core) return value;
      const lead = value.startsWith(' ') ? ' ' : '';
      const trail = value.endsWith(' ') ? ' ' : '';
      const style = run?.textStyle ?? {};
      let markdown = escapeMarkdown(core);
      if (/^(bold|bolder|[6-9]00)$/i.test(String(style.fontWeight ?? '').trim())) markdown = `**${markdown}**`;
      if (/^italic$/i.test(String(style.fontStyle ?? '').trim())) markdown = `_${markdown}_`;
      if (typeof run?.url === 'string' && /^https?:\/\/[^\s)]+$/i.test(run.url.trim())) markdown = `[${markdown}](${run.url.trim()})`;
      return `${lead}${markdown}${trail}`;
    }).join('').trim();
    if (!text) continue;
    const list = String(paragraph?.listType ?? '').toLowerCase();
    lines.push(list === 'bullet' ? `- ${text}` : list === 'number' ? `1. ${text}` : text);
  }
  return lines.join('\n\n');
}

// ── Visuals ─────────────────────────────────────────────────────────────────

interface Projection {
  field: Field;
  label: string;
  key: string;
}

interface VisualReading {
  id: string;
  page: string;
  visualType: string;
  title?: string;
  projections: Projection[];
  filters: FilterReading;
  sort: Array<{ key: string; descending: boolean }>;
  position?: BiVisualPosition;
  format?: BiVisualFormat;
}

const fieldKey = (field: Field) => JSON.stringify(field);

function literalText(container: any): string | undefined {
  const value = container?.[0]?.properties?.text?.expr?.Literal?.Value;
  const literal = readPowerBiLiteral(value);
  return literal?.kind === 'string' && literal.value.trim() ? literal.value.trim() : undefined;
}

/** A slicer's selection, saved on it: a filter on every visual of its page. */
function slicerFilter(objects: any): FilterReading {
  const definition = objects?.general?.[0]?.properties?.filter?.filter;
  if (!definition) return { filters: [], unreadable: [] };
  const filter = readFilterDefinition(definition, 'slicer');
  if ('problem' in filter) return { filters: [], unreadable: [`a slicer's selection: ${filter.problem}`] };
  return { filters: filter.ok ? [filter.ok] : [], unreadable: [] };
}

/** Builds the questions once every visual, page filter and report filter is read. */
function assemble(
  visuals: VisualReading[],
  pageFilters: Map<string, FilterReading>,
  reportFilters: FilterReading,
  otherVisuals: number,
  pages: { names: Map<string, string>; sizes: Map<string, { width?: number; height?: number }>; texts: BiReportText[] },
  options: ReportReadOptions = {},
): BiReport {
  const questions = visuals.map((visual) => question(visual, [reportFilters, pageFilters.get(visual.page) ?? { filters: [], unreadable: [] }, visual.filters], options));
  const columns = new Map<string, Set<string>>();
  for (const item of questions) {
    if (item.leftOut) continue;
    const used = columns.get(item.entity) ?? new Set<string>();
    for (const column of [...item.groupBy.map((field) => field.column), ...item.values.map((field) => field.column), ...item.filters.flatMap((filter) => conditionColumns(filter.condition))]) used.add(column);
    columns.set(item.entity, used);
  }
  // Pages are named by their display names once every filter is in place.
  for (const item of questions) item.page = pages.names.get(item.page) ?? item.page;
  const texts = pages.texts.map((text) => ({ ...text, page: pages.names.get(text.page) ?? text.page }));
  return {
    questions,
    tables: [...columns.entries()].map(([entity, used]) => ({ entity, columns: [...used] })),
    otherVisuals,
    ...(texts.length ? { texts } : {}),
    pages: [...pages.names.entries()].map(([id, name]) => ({ name, ...pages.sizes.get(id) })),
  };
}

function question(visual: VisualReading, filterSets: FilterReading[], options: ReportReadOptions = {}): BiReportQuestion {
  const groupBy: BiReportQuestion['groupBy'] = [];
  const values: BiReportQuestion['values'] = [];
  const problems: string[] = [];
  const entities = new Set<string>();
  // Whole-report import: each field on its table, and what leaves the visual out whatever its model says.
  const fields: BiReportField[] = [];
  const blockers: string[] = [];
  const block = (problem: string) => {
    problems.push(problem);
    blockers.push(problem);
  };
  for (const projection of visual.projections) {
    const field = projection.field;
    if (field.kind === 'column') {
      groupBy.push({ column: field.column, label: projection.label });
      entities.add(field.entity);
      fields.push({ kind: 'column', entity: field.entity, name: field.column, label: projection.label });
    } else if (field.kind === 'aggregate' && field.aggregate) {
      values.push({ column: field.column, aggregate: field.aggregate, label: projection.label });
      entities.add(field.entity);
      fields.push({ kind: 'aggregate', entity: field.entity, name: field.column, aggregate: field.aggregate, label: projection.label });
    } else if (field.kind === 'aggregate') {
      block(`It shows ${projection.label}, a ${field.words.toLowerCase()}, which ZLens does not draft yet.`);
      entities.add(field.entity);
    } else if (field.kind === 'measure') {
      problems.push(`It shows the DAX measure ${field.name}. A .pbix keeps its measures in its compressed model, which ZLens does not read yet.`);
      entities.add(field.entity);
      fields.push({ kind: 'measure', entity: field.entity, name: field.name, label: projection.label });
    } else if (field.kind === 'hierarchy') {
      block(`It groups by the date hierarchy of ${field.column} (${field.level}), which ZLens does not draft yet.`);
      entities.add(field.entity);
    } else {
      block(`It shows ${projection.label}, ${field.what}, which ZLens does not draft yet.`);
    }
  }
  const filters = filterSets.flatMap((set) => set.filters);
  const unreadable = filterSets.flatMap((set) => set.unreadable);
  if (unreadable.length) block(`It has ${andNames(unreadable, 3)}, which ZLens can't turn into SQL.`);
  const named = [...entities].filter(Boolean);
  if (named.length > 1) {
    problems.push(`It reads ${andNames(named.map((entity) => `'${entity}'`), 4)}. Joining them needs the report's relationships, which are in its compressed model.`);
  }
  // A filter on another table narrows this one only through a relationship.
  const elsewhere = named.length ? filters.filter((filter) => filter.entity && !entities.has(filter.entity)) : [];
  if (elsewhere.length) {
    problems.push(`Its ${andNames(elsewhere.map((filter) => `${filter.level} filter ${filter.words} on '${filter.entity}'`), 3)} reaches it through a relationship in the report's compressed model, which ZLens does not read yet.`);
  }
  const byKey = new Map(visual.projections.map((projection) => [projection.key, projection.label]));
  const shown = [...values.map((value) => value.label)];
  const title = visual.title ?? (shown.length ? `${shown.join(' and ')}${groupBy.length ? ` by ${groupBy.map((field) => field.label).join(' and ')}` : ''}` : visual.visualType);
  return {
    id: visual.id,
    page: visual.page,
    visualType: visual.visualType,
    title,
    entity: named[0] ?? '',
    groupBy,
    values,
    filters,
    orderBy: visual.sort.filter((sort) => byKey.has(sort.key)).map((sort) => ({ label: byKey.get(sort.key)!, descending: sort.descending })),
    ...(problems.length ? { leftOut: problems.join(' ') } : {}),
    ...(visual.title ? { titled: true } : {}),
    ...(visual.position ? { position: visual.position } : {}),
    ...(visual.format ? { format: visual.format } : {}),
    ...(options.fields ? { reading: { fields, blockers } } : {}),
  };
}

/** The projections of a visual's roles, without hover-only fields. In a drill-down, only the level shown. */
function roleProjections(roles: Array<{ role: string; items: Array<{ field: Field; label?: string; active?: boolean; ref?: string }> }>): Projection[] {
  const projections: Projection[] = [];
  const seen = new Set<string>();
  for (const { role, items } of roles) {
    if (HOVER_ROLES.has(role)) continue;
    const drill = items.some((item) => item.active !== undefined);
    for (const item of items) {
      if (drill && item.active === false) continue;
      const key = fieldKey(item.field);
      const dedupe = item.ref ?? key;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      projections.push({ field: item.field, label: item.label?.trim() || defaultLabel(item.field), key });
    }
  }
  return projections;
}

// ── PBIR ────────────────────────────────────────────────────────────────────

/** Whole-report import only (`powerBiWholeReport`): `fields` records each visual's fields for joining it to its model. */
export interface ReportReadOptions {
  fields?: boolean;
}

/**
 * A PBIR report: `files` are its JSON files with paths from the report folder
 * (`definition/report.json`, `definition/pages/<page>/page.json`,
 * `definition/pages/<page>/visuals/<visual>/visual.json`).
 */
export function readPowerBiReportQuestions(files: Array<{ path: string; text: string }>, options: ReportReadOptions = {}): BiReport {
  const parse = (text: string): any => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const normalized = files.map((file) => ({ path: file.path.replace(/\\/g, '/'), text: file.text })).sort((a, b) => a.path.localeCompare(b.path));
  const report = parse(normalized.find((file) => /(?:^|\/)definition\/report\.json$/i.test(file.path))?.text ?? '{}');
  const reportFilters = readFilterList(report?.filterConfig?.filters, 'report');
  const pageNames = new Map<string, string>();
  const pageSizes = new Map<string, { width?: number; height?: number }>();
  const pageFilters = new Map<string, FilterReading>();
  const visuals: VisualReading[] = [];
  const texts: BiReportText[] = [];
  let otherVisuals = 0;
  for (const file of normalized) {
    const pageMatch = /(?:^|\/)pages\/([^/]+)\/page\.json$/i.exec(file.path);
    if (!pageMatch) continue;
    const json = parse(file.text);
    pageNames.set(pageMatch[1]!, json?.displayName || pageMatch[1]!);
    pageSizes.set(pageMatch[1]!, pageSize(json));
    pageFilters.set(pageMatch[1]!, readFilterList(json?.filterConfig?.filters, 'page'));
  }
  for (const file of normalized) {
    const visualMatch = /(?:^|\/)pages\/([^/]+)\/visuals\/([^/]+)\/visual\.json$/i.exec(file.path);
    if (!visualMatch) continue;
    const json = parse(file.text);
    const visual = json?.visual;
    const visualType = String(visual?.visualType ?? '');
    const pageId = visualMatch[1]!;
    const position = readVisualPosition(json?.position);
    if (!visualType || NO_DATA.has(visualType) || !visual?.query?.queryState) {
      otherVisuals += 1;
      const markdown = visualType === 'textbox' ? textBoxMarkdown(visual?.objects) : '';
      if (markdown) texts.push({ id: `${pageId}/${visualMatch[2]}`, page: pageId, markdown, ...(position ? { position } : {}) });
      continue;
    }
    if (SLICERS.has(visualType)) {
      otherVisuals += 1;
      const slicer = slicerFilter(visual.objects);
      const page = pageFilters.get(pageId) ?? { filters: [], unreadable: [] };
      pageFilters.set(pageId, { filters: [...page.filters, ...slicer.filters], unreadable: [...page.unreadable, ...slicer.unreadable] });
      continue;
    }
    const state = visual.query.queryState as Record<string, { projections?: any[] }>;
    const projections = roleProjections(Object.entries(state).map(([role, value]) => ({
      role,
      items: (value?.projections ?? []).map((projection) => ({
        field: readField(projection?.field, new Map()),
        label: projection?.displayName ?? projection?.nativeQueryRef,
        ...(typeof projection?.active === 'boolean' ? { active: projection.active } : {}),
        ...(typeof projection?.queryRef === 'string' ? { ref: projection.queryRef } : {}),
      })),
    })));
    if (!projections.length) {
      otherVisuals += 1;
      continue;
    }
    const title = literalText(visual.visualContainerObjects?.title);
    const format = readVisualFormat(visual.objects);
    visuals.push({
      id: `${pageId}/${visualMatch[2]}`,
      page: pageId,
      visualType,
      ...(title ? { title } : {}),
      projections,
      filters: readFilterList(json?.filterConfig?.filters, 'visual'),
      sort: (visual.query.sortDefinition?.sort ?? []).map((sort: any) => ({ key: fieldKey(readField(sort?.field, new Map())), descending: /^desc/i.test(String(sort?.direction ?? '')) })),
      ...(position ? { position } : {}),
      ...(format ? { format } : {}),
    });
  }
  return assemble(visuals, pageFilters, reportFilters, otherVisuals, { names: pageNames, sizes: pageSizes, texts }, options);
}

/** A page's size, in the units its visuals' positions use. */
function pageSize(json: any): { width?: number; height?: number } {
  const width = finite(json?.width);
  const height = finite(json?.height);
  return { ...(width ? { width } : {}), ...(height ? { height } : {}) };
}

// ── Layout (older files) ────────────────────────────────────────────────────

/** The older report format: one JSON document whose filters and visual configs are JSON strings. */
export function readPowerBiLayoutQuestions(text: string, options: ReportReadOptions = {}): BiReport {
  const parse = (value: unknown): any => {
    if (typeof value !== 'string') return value ?? null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };
  const layout = parse(text) ?? {};
  const reportFilters = readFilterList(parse(layout.filters), 'report');
  const pageFilters = new Map<string, FilterReading>();
  const pageNames = new Map<string, string>();
  const pageSizes = new Map<string, { width?: number; height?: number }>();
  const visuals: VisualReading[] = [];
  const texts: BiReportText[] = [];
  let otherVisuals = 0;
  for (const section of Array.isArray(layout.sections) ? layout.sections : []) {
    const pageId = String(section?.name ?? section?.displayName ?? 'Page');
    pageNames.set(pageId, section?.displayName || pageId);
    pageSizes.set(pageId, pageSize(section));
    const page = readFilterList(parse(section?.filters), 'page');
    for (const container of Array.isArray(section?.visualContainers) ? section.visualContainers : []) {
      const config = parse(container?.config);
      const single = config?.singleVisual;
      const visualType = String(single?.visualType ?? '');
      const query = single?.prototypeQuery;
      const id = `${pageId}/${String(config?.name ?? container?.id ?? visuals.length + texts.length + 1)}`;
      const position = readVisualPosition(container, config?.layouts?.[0]?.position?.tabOrder);
      if (!visualType || NO_DATA.has(visualType) || !query) {
        otherVisuals += 1;
        const markdown = visualType === 'textbox' ? textBoxMarkdown(single?.objects) : '';
        if (markdown) texts.push({ id, page: pageId, markdown, ...(position ? { position } : {}) });
        continue;
      }
      if (SLICERS.has(visualType)) {
        otherVisuals += 1;
        const slicer = slicerFilter(single.objects);
        page.filters.push(...slicer.filters);
        page.unreadable.push(...slicer.unreadable);
        continue;
      }
      const aliases = aliasesOf(query.From);
      const selected = new Map<string, { field: Field; native?: string }>();
      for (const select of Array.isArray(query.Select) ? query.Select : []) {
        if (typeof select?.Name === 'string') selected.set(select.Name, { field: readField(select, aliases), ...(typeof select.NativeReferenceName === 'string' ? { native: select.NativeReferenceName } : {}) });
      }
      const roles = Object.entries((single.projections ?? {}) as Record<string, Array<{ queryRef?: string; active?: boolean }>>).map(([role, items]) => ({
        role,
        items: (Array.isArray(items) ? items : []).flatMap((item) => {
          const found = item?.queryRef ? selected.get(item.queryRef) : undefined;
          if (!found) return [];
          const label = single.columnProperties?.[item.queryRef!]?.displayName ?? found.native;
          return [{ field: found.field, ref: item.queryRef!, ...(label ? { label } : {}), ...(typeof item.active === 'boolean' ? { active: item.active } : {}) }];
        }),
      }));
      const projections = roleProjections(roles);
      if (!projections.length) {
        otherVisuals += 1;
        continue;
      }
      const title = literalText(single.vcObjects?.title);
      const format = readVisualFormat(single.objects);
      visuals.push({
        id,
        page: pageId,
        visualType,
        ...(title ? { title } : {}),
        projections,
        filters: readFilterList(parse(container?.filters), 'visual'),
        sort: (Array.isArray(query.OrderBy) ? query.OrderBy : []).map((order: any) => ({ key: fieldKey(readField(order?.Expression, aliases)), descending: Number(order?.Direction) === 2 })),
        ...(position ? { position } : {}),
        ...(format ? { format } : {}),
      });
    }
    pageFilters.set(pageId, page);
  }
  return assemble(visuals, pageFilters, reportFilters, otherVisuals, { names: pageNames, sizes: pageSizes, texts }, options);
}

// ── A .pbix ─────────────────────────────────────────────────────────────────

const MODEL_NOT_READ = 'A .pbix keeps its model compressed, so ZLens does not read its Power Query steps (the SQL or table each Power BI table loads), DAX measures or relationships yet. It reads the report\'s visuals instead, and each Power BI table is matched to a table ZLens has read. For the queries and measures, in Power BI Desktop choose File → Export → Power BI template and import the .pbit.';

/**
 * A .pbix: its report's visuals as questions (drafted once each Power BI table
 * is matched to a database table), and its compressed model listed as not read.
 * With the whole-report import (`powerBiWholeReport`, Snowflake app only) the
 * model is read as a template's is, and a report with no model of its own is
 * named as connecting live to one.
 */
export function extractPowerBiReportFile(zip: Buffer, displayPath: string, options: BiReadOptions = {}): ExtractedBiFile {
  if (options.powerBiWholeReport) return extractWholePowerBiReport(zip, displayPath, options);
  const fileName = displayPath.split('/').pop() ?? displayPath;
  let entries: ReturnType<typeof listZipEntries>;
  try {
    entries = listZipEntries(zip);
  } catch (error) {
    const reason = `ZLens could not read this .pbix: ${error instanceof Error ? error.message : String(error)} Save it again from Power BI, or in Power BI Desktop choose File → Export → Power BI template and import the .pbit.`;
    return { sources: [], skipped: [{ sourcePath: displayPath, kind: 'unreadable', reason, sql: fileName }] };
  }
  const definition = entries.filter((entry) => /^Report\/definition\/.+\.json$/i.test(entry.name));
  let report: BiReport | undefined;
  let pages: BiReportPage[] = [];
  if (definition.length) {
    const files = definition.map((entry) => ({ path: entry.name.slice('Report/'.length), text: decodeModelText(readZipEntry(zip, entry)) }));
    report = readPowerBiReportQuestions(files);
    pages = readPowerBiReportDefinition(files);
  } else {
    const layout = entries.find((entry) => entry.name === 'Report/Layout');
    if (layout) {
      const text = decodeModelText(readZipEntry(zip, layout));
      report = readPowerBiLayoutQuestions(text);
      pages = readPowerBiReportLayout(text);
    }
  }
  if (!report) {
    return {
      sources: [],
      skipped: [{ sourcePath: displayPath, kind: 'unreadable', reason: `ZLens found no report in this .pbix. ${MODEL_NOT_READ}`, sql: fileName }],
    };
  }
  const skipped: ExtractedBiFile['skipped'] = [];
  for (const item of report.questions) {
    if (!item.leftOut) continue;
    skipped.push({ sourcePath: reportQuestionPath(displayPath, item), kind: 'visual', reason: item.leftOut, sql: questionWords(item) });
  }
  if (entries.some((entry) => entry.name === 'DataModel')) {
    skipped.push({ sourcePath: displayPath, kind: 'unreadable', reason: MODEL_NOT_READ, sql: `${fileName} (DataModel)` });
  }
  return {
    sources: [],
    skipped,
    inventory: { tool: 'powerbi', dataSources: [], calculations: [], tablesWithoutSql: 0, pages },
    report,
  };
}

// ── A .pbix, whole (Snowflake app) ──────────────────────────────────────────

/** A report part's questions and pages, PBIR or Layout. Paths are relative to `Report/`. */
function readReportPart(files: Array<{ path: string; text: string }>): { report: BiReport; pages: BiReportPage[] } | undefined {
  const definition = files.filter((file) => /^definition\/.+\.json$/i.test(file.path));
  if (definition.length) return { report: readPowerBiReportQuestions(definition, { fields: true }), pages: readPowerBiReportDefinition(definition) };
  const layout = files.find((file) => file.path === 'Layout');
  if (layout) return { report: readPowerBiLayoutQuestions(layout.text, { fields: true }), pages: readPowerBiReportLayout(layout.text) };
  return undefined;
}

/**
 * Where a report with no model of its own gets its data: the published
 * semantic model or Analysis Services database its `Connections` entry (a
 * .pbix) or `definition.pbir` (a PBIP report) names. Undefined when it names
 * none.
 */
export function liveConnection(text: string): { kind: 'service' | 'analysis-services' | 'other'; model?: string } | undefined {
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  // definition.pbir: `datasetReference.byConnection` (a published model); `byPath` is a model in the project.
  const byConnection = json?.datasetReference?.byConnection;
  if (byConnection) {
    const model = String(byConnection.pbiModelDatabaseName ?? byConnection.pbiModelVirtualServerName ?? '').trim();
    const connection = String(byConnection.connectionString ?? '');
    // `initial catalog=Sales` or, with spaces in the name, `initial catalog="Sales model"`.
    const catalog = /initial catalog=(?:"([^"]+)"|([^;"]+))/i.exec(connection);
    const named = (catalog?.[1] ?? catalog?.[2])?.trim();
    // The service's addresses: `powerbi://api.powerbi.com/…`, `pbiazure://api.powerbi.com`, or a `semanticmodelid=`.
    const service = /(?:powerbi|pbiazure):\/\//i.test(connection) || /semanticmodelid=/i.test(connection) || !connection;
    return { kind: service ? 'service' : 'analysis-services', ...(named || model ? { model: named || model } : {}) };
  }
  const connections = Array.isArray(json?.Connections) ? json.Connections : [];
  const live = connections.find((item: any) => /live/i.test(String(item?.ConnectionType ?? '')) || item?.PbiModelDatabaseName || item?.PbiServiceModelId);
  if (!live) return undefined;
  const type = String(live.ConnectionType ?? '');
  const model = String(live.PbiModelDatabaseName ?? live.Name ?? '').trim();
  return {
    kind: /pbiServiceLive/i.test(type) || live.PbiServiceModelId ? 'service' : /analysisServices/i.test(type) ? 'analysis-services' : 'other',
    ...(model ? { model } : {}),
  };
}

/** Why a thin report's visuals on measures or relationships can't be drafted from its own file. */
export function thinReportReason(connection: NonNullable<ReturnType<typeof liveConnection>>): string {
  const where = connection.kind === 'service' ? 'a semantic model published in the Power BI service' : connection.kind === 'analysis-services' ? 'an Analysis Services model' : 'a model on a server';
  const named = connection.model && !/^[0-9a-f-]{36}$/i.test(connection.model) ? ` (${connection.model})` : '';
  return `This report has no model of its own: it connects live to ${where}${named}. Its measures, relationships and Power Query steps are in that model, not in this file. Import the model's own file (its .pbix, .pbit or PBIP project) for its queries and measures; this report's visuals that need them are left out.`;
}

function extractWholePowerBiReport(zip: Buffer, displayPath: string, options: BiReadOptions): ExtractedBiFile {
  const fileName = displayPath.split('/').pop() ?? displayPath;
  let entries: ReturnType<typeof listZipEntries>;
  try {
    entries = listZipEntries(zip);
  } catch (error) {
    const reason = `ZLens could not read this .pbix: ${error instanceof Error ? error.message : String(error)} Save it again from Power BI.`;
    return { sources: [], skipped: [{ sourcePath: displayPath, kind: 'unreadable', reason, sql: fileName }] };
  }
  const reportFiles = entries
    .filter((entry) => /^Report\/(?:definition\/.+\.json|Layout)$/i.test(entry.name))
    .map((entry) => ({ path: entry.name.slice('Report/'.length), text: decodeModelText(readZipEntry(zip, entry)) }));
  const part = readReportPart(reportFiles);
  const dataModel = entries.find((entry) => entry.name === 'DataModel');
  const skipped: ExtractedBiFile['skipped'] = [];
  let model: ExtractedBiFile | undefined;
  let thin: string | undefined;
  if (dataModel) {
    try {
      model = extractPowerBiModel(readPowerBiDataModel(storedEntry(zip, dataModel)), displayPath, options);
    } catch (error) {
      skipped.push({
        sourcePath: displayPath,
        kind: 'unreadable',
        reason: `ZLens could not read this .pbix's model: ${error instanceof Error ? error.message : String(error)} Its report's visuals are read; for its queries and measures, in Power BI Desktop choose File → Export → Power BI template and import the .pbit.`,
        sql: `${fileName} (DataModel)`,
      });
    }
  } else {
    const connections = entries.find((entry) => entry.name === 'Connections');
    const connection = connections ? liveConnection(decodeModelText(readZipEntry(zip, connections))) : undefined;
    if (connection) {
      thin = thinReportReason(connection);
      skipped.push({ sourcePath: displayPath, kind: 'unreadable', reason: thin, sql: `${fileName} (live connection)` });
    }
  }
  if (!part && !model) {
    return { sources: [], skipped: [...skipped, { sourcePath: displayPath, kind: 'unreadable', reason: 'ZLens found no report and no model in this .pbix.', sql: fileName }] };
  }
  const report = part?.report;
  // Its visuals on measures and relationships, joined through the model just read.
  if (report && model) joinReportToModel(report, model);
  if (report) {
    for (const item of report.questions) {
      if (!item.leftOut) continue;
      item.leftOut = wholeReportLeftOut(item.leftOut, { modelRead: Boolean(model), thin: Boolean(thin) });
      skipped.push({ sourcePath: reportQuestionPath(displayPath, item), kind: 'visual', reason: item.leftOut, sql: questionWords(item) });
    }
  }
  const inventory = model?.inventory ?? { tool: 'powerbi' as const, dataSources: [], calculations: [], tablesWithoutSql: 0, pages: [] };
  inventory.pages = part?.pages ?? [];
  return {
    sources: model?.sources ?? [],
    skipped: [...skipped, ...(model?.skipped ?? [])],
    inventory,
    ...(model?.models ? { models: model.models } : {}),
    ...(report ? { report } : {}),
  };
}

/**
 * A visual's reason, said for what the whole-report import knows: today's
 * reasons blame the unread model, which is read now (or which the report does
 * not hold at all).
 */
function wholeReportLeftOut(reason: string, known: { modelRead: boolean; thin: boolean }): string {
  if (!known.modelRead && !known.thin) return reason;
  const instead = known.thin ? "in the published model this report connects to, not in this file" : 'read from its model; ZLens does not draft a visual on them yet';
  return reason
    .replace(/A \.pbix keeps its measures in its compressed model, which ZLens does not read yet\./g, known.thin ? `Its measures are ${instead}.` : 'Its measures are read from the model (they become metric drafts), but ZLens does not draft a visual on a measure yet.')
    .replace(/Joining them needs the report's relationships, which are in its compressed model\./g, known.thin ? `Joining them needs the relationships, which are ${instead}.` : 'ZLens read the relationships that join them from the model, but does not draft a visual on two tables yet.')
    .replace(/reaches it through a relationship in the report's compressed model, which ZLens does not read yet\./g, known.thin ? `reaches it through a relationship ${instead}.` : 'reaches it through a relationship ZLens read from the model, but does not draft a visual through one yet.');
}

/** A stored zip entry's bytes, in place: a model is already compressed, and may be larger than other entries ZLens reads. */
function storedEntry(zip: Buffer, entry: ReturnType<typeof listZipEntries>[number]): Buffer {
  if (entry.method !== 0) return readZipEntry(zip, entry, 1024 * 1024 * 1024);
  const local = entry.localHeaderOffset;
  if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error('Its model entry is damaged.');
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  if (start + entry.compressedSize > zip.length) throw new Error('Its model entry is cut short.');
  return zip.subarray(start, start + entry.compressedSize);
}

/** Where a visual's draft came from, for the draft list: `report.pbix#Page 1/Net revenue by nation, 1997`. */
export function reportQuestionPath(displayPath: string, item: Pick<BiReportQuestion, 'page' | 'title'>): string {
  return `${displayPath}#${item.page}/${item.title}`;
}

/** A visual's question in a line: `sum of NET_REVENUE by NATION from 'TPCH revenue', where SHIP_YEAR is 1997`. */
export function questionWords(item: BiReportQuestion): string {
  const aggregateWords: Record<BiReportAggregate, string> = { sum: 'sum', avg: 'average', count: 'count', count_distinct: 'distinct count', min: 'min', max: 'max' };
  // Drafted through its model: its measures too, and each column on its table.
  const joined = item.join;
  const shown = joined
    ? joined.columns.filter((field) => field.kind !== 'column').map((field) => (field.kind === 'measure' ? `the measure ${field.name}` : `${aggregateWords[field.aggregate!]} of ${field.name}`))
    : item.values.map((value) => `${aggregateWords[value.aggregate]} of ${value.column}`);
  const groups = joined
    ? joined.columns.filter((field) => field.kind === 'column').map((field) => (field.entity === joined.base ? field.name : `'${field.entity}'[${field.name}]`))
    : item.groupBy.map((field) => field.column);
  const what = [shown.join(' and '), groups.length ? `${shown.length ? 'by ' : ''}${groups.join(' and ')}` : ''].filter(Boolean).join(' ');
  const from = item.entity ? ` from '${item.entity}'` : '';
  // A filter Power BI does not apply to the visual (on a table no relationship joins to it) is not part of its question.
  const filters = item.filters.filter((filter) => !item.join?.unrelatedFilters?.includes(filter.words));
  const where = filters.length ? `, where ${filters.map((filter) => filter.words).join(' and ')}` : '';
  return `${what || item.visualType}${from}${where}`;
}
