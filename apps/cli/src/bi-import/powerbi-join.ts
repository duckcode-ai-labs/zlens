import { measureExpressions, type MeasureExpression } from './metric-drafts.js';
import type { BiCalculationModel, BiModelRelationship, BiReport, BiReportCondition, BiReportField, BiReportJoin, BiReportQuestion, ExtractedBiFile } from './types.js';
import { andNames } from './types.js';

/**
 * The whole-report Power BI import (the `powerBiWholeReport` switch): a
 * report's visuals joined to the model it reads. Never guessed:
 *
 * - every measure a visual shows becomes SQL by the same rules as its metric
 *   draft (one aggregate, a filter on its own table, a ratio or arithmetic of
 *   those), and all of what the visual adds up is on one table, the base;
 * - every other table the visual groups or filters by is reached from the base
 *   by active relationships from the many side to the one side, one path only;
 * - a measure's own CALCULATE filter on a column the visual groups or filters
 *   by (Power BI replaces the visual's filter with it) is left out.
 *
 * Anything else is left out with the reason. Columns are named as the
 * database names them (the model's source columns). Nothing is certified.
 */

const quoted = (name: string) => `'${name}'`;
const lower = (text: string) => text.trim().toLowerCase();

/** Joins a report's visuals to its model, in place. `model` is the model as the import reads it (its calculations and tables). */
export function joinReportToModel(report: BiReport, model: ExtractedBiFile): void {
  const calcModel = model.models?.find((item) => item.tool === 'powerbi');
  if (!calcModel) return;
  const calculations = (model.inventory?.calculations ?? []).filter((calculation) => calculation.language === 'dax');
  report.model = { calculations, model: calcModel };
  const sourceColumns = new Map<string, Map<string, string>>();
  for (const field of calcModel.fields) {
    const table = sourceColumns.get(lower(field.table)) ?? new Map<string, string>();
    table.set(lower(field.name), field.column);
    sourceColumns.set(lower(field.table), table);
  }
  const databaseColumn = (entity: string, column: string) => sourceColumns.get(lower(entity))?.get(lower(column)) ?? column;
  // DAX calculated columns: no database column holds them.
  const calculated = new Set(calculations.filter((calculation) => calculation.role === 'column').map((calculation) => `${lower(calculation.owner ?? '')}\u0000${lower(calculation.name)}`));
  const isCalculated = (entity: string, column: string) => calculated.has(`${lower(entity)}\u0000${lower(column)}`);
  const measures = new Map<string, MeasureExpression | { leftOut: string }>();
  for (const [calculation, expression] of measureExpressions(calculations, [calcModel])) measures.set(lower(calculation.name), expression);
  for (const question of report.questions) {
    if (!question.reading) continue;
    const reading = question.reading;
    // A calculated column is a DAX formula per row, read before the visual's own SQL: ZLens does not draft it into one.
    const calculatedColumn = [
      ...reading.fields.filter((field) => field.kind !== 'measure').map((field) => ({ entity: field.entity, column: field.name })),
      ...question.filters.flatMap((filter) => conditionColumns(filter.condition).map((column) => ({ entity: filter.entity, column }))),
    ].find((field) => isCalculated(field.entity, field.column));
    // Columns as the database names them, for matching and SQL.
    question.filters = question.filters.map((filter) => ({ ...filter, column: databaseColumn(filter.entity, filter.column), condition: renamed(filter.condition, (column) => databaseColumn(filter.entity, column)) }));
    reading.fields = reading.fields.map((field) => (field.kind === 'measure' ? field : { ...field, name: databaseColumn(field.entity, field.name) }));
    if (!question.leftOut) {
      if (calculatedColumn) {
        question.leftOut = calculatedColumnReason(calculatedColumn);
        continue;
      }
      question.groupBy = question.groupBy.map((field) => ({ ...field, column: databaseColumn(question.entity, field.column) }));
      question.values = question.values.map((field) => ({ ...field, column: databaseColumn(question.entity, field.column) }));
      continue;
    }
    // Left out for its own reasons (a median, a date hierarchy, a filter ZLens can't read): only those are said.
    if (reading.blockers.length) {
      question.leftOut = reading.blockers.join(' ');
      continue;
    }
    if (calculatedColumn) {
      question.leftOut = calculatedColumnReason(calculatedColumn);
      continue;
    }
    const plan = planJoin(question, calcModel, measures);
    if ('leftOut' in plan) {
      question.leftOut = plan.leftOut;
      continue;
    }
    plan.joins = plan.joins.map((step) => ({ ...step, fromColumn: databaseColumn(step.from, step.fromColumn), toColumn: databaseColumn(step.to, step.toColumn) }));
    question.join = plan;
    question.entity = plan.base;
    question.groupBy = plan.columns.filter((field) => field.kind === 'column').map((field) => ({ column: field.name, label: field.label }));
    question.values = plan.columns.filter((field) => field.kind === 'aggregate').map((field) => ({ column: field.name, aggregate: field.aggregate!, label: field.label }));
    delete question.leftOut;
  }
  report.tables = reportTables(report.questions);
}

function calculatedColumnReason(field: { entity: string; column: string }): string {
  return `It reads ${quoted(field.entity)}[${field.column}], a DAX calculated column: no database column holds it, so ZLens does not draft it into SQL.`;
}

/** A condition with its columns renamed. */
function renamed(condition: BiReportCondition, rename: (column: string) => string): BiReportCondition {
  switch (condition.kind) {
    case 'not': return { kind: 'not', part: renamed(condition.part, rename) };
    case 'and':
    case 'or': return { kind: condition.kind, parts: condition.parts.map((part) => renamed(part, rename)) };
    default: return { ...condition, column: rename(condition.column) };
  }
}

function conditionColumns(condition: BiReportCondition): string[] {
  if (condition.kind === 'not') return conditionColumns(condition.part);
  if ('parts' in condition) return condition.parts.flatMap(conditionColumns);
  return [condition.column];
}

/** Each Power BI table the drafted visuals read, with every column they use, join keys included. */
export function reportTables(questions: BiReportQuestion[]): BiReport['tables'] {
  const columns = new Map<string, Set<string>>();
  const use = (entity: string, column: string) => {
    if (!entity) return;
    const used = columns.get(entity) ?? new Set<string>();
    used.add(column);
    columns.set(entity, used);
  };
  for (const item of questions) {
    if (item.leftOut) continue;
    if (item.join) {
      if (!columns.has(item.join.base)) columns.set(item.join.base, new Set());
      for (const field of item.join.columns) if (field.kind !== 'measure') use(field.entity, field.name);
      for (const column of item.join.measureColumns) use(item.join.base, column);
      for (const step of item.join.joins) {
        use(step.from, step.fromColumn);
        use(step.to, step.toColumn);
      }
      for (const filter of item.filters) if (!item.join.unrelatedFilters?.includes(filter.words)) for (const column of conditionColumns(filter.condition)) use(filter.entity, column);
      continue;
    }
    for (const column of [...item.groupBy.map((field) => field.column), ...item.values.map((field) => field.column), ...item.filters.flatMap((filter) => conditionColumns(filter.condition))]) use(item.entity, column);
  }
  return [...columns.entries()].map(([entity, used]) => ({ entity, columns: [...used] }));
}

// ── Planning one visual ─────────────────────────────────────────────────────

function planJoin(question: BiReportQuestion, model: BiCalculationModel, measures: Map<string, MeasureExpression | { leftOut: string }>): BiReportJoin | { leftOut: string } {
  const columns: BiReportField[] = [];
  const bases = new Set<string>();
  const overrides: Array<{ measure: string; columns: string[] }> = [];
  const measureColumns = new Set<string>();
  for (const field of question.reading!.fields) {
    if (field.kind === 'measure') {
      const found = measures.get(lower(field.name));
      if (!found) return { leftOut: `It shows the measure ${field.name}, which is not in the model ZLens read.` };
      if ('leftOut' in found) return { leftOut: `It shows the measure ${field.name}, which ZLens does not draft: ${found.leftOut}` };
      bases.add(found.table);
      columns.push({ ...field, entity: found.table });
      if (found.overrides.length) overrides.push({ measure: field.name, columns: found.overrides });
      for (const column of found.columns) measureColumns.add(column);
    } else {
      if (field.kind === 'aggregate') bases.add(field.entity);
      columns.push(field);
    }
  }
  if (!bases.size) return { leftOut: `It shows columns of ${andNames([...new Set(columns.map((field) => quoted(field.entity)))], 4)} and adds nothing up, which ZLens does not draft.` };
  if (bases.size > 1) return { leftOut: `What it adds up is on ${andNames([...bases].map(quoted), 4)}: more than one table, which ZLens does not join in one draft.` };
  const base = [...bases][0]!;
  const groups = new Set((model.calculationGroups ?? []).map((group) => lower(group.table)));
  const grouped = new Set(columns.filter((field) => field.kind === 'column').map((field) => field.entity));
  for (const entity of [...grouped, ...question.filters.map((filter) => filter.entity)]) {
    if (groups.has(lower(entity))) return { leftOut: `It uses the calculation group ${quoted(entity)}, which rewrites the measures it shows; ZLens does not draft that.` };
  }
  const graph = relationshipGraph(model.relationships ?? []);
  const reach = shortestPaths(base, graph.manyToOne);
  const joins: BiReportJoin['joins'] = [];
  const joined = new Set<string>([lower(base)]);
  const join = (entity: string): string | undefined => {
    if (joined.has(lower(entity))) return undefined;
    const path = reach.get(lower(entity));
    if (path === 'ambiguous') return `${quoted(entity)} is reached from ${quoted(base)} by more than one path of relationships, so ZLens does not pick one.`;
    if (!path) return undefined;
    for (const step of path) {
      if (joined.has(lower(step.to))) continue;
      joins.push(step);
      joined.add(lower(step.to));
    }
    return undefined;
  };
  for (const entity of grouped) {
    const problem = join(entity);
    if (problem) return { leftOut: `It groups by ${quoted(entity)}: ${problem}` };
    if (!joined.has(lower(entity))) return { leftOut: `It groups by ${quoted(entity)}, which ${unreachable(base, entity, graph)}` };
  }
  const unrelatedFilters: string[] = [];
  for (const filter of question.filters) {
    if (!filter.entity) return { leftOut: `ZLens can't tell which table its ${filter.level} filter ${filter.words} is on.` };
    const problem = join(filter.entity);
    if (problem) return { leftOut: `Its ${filter.level} filter ${filter.words} is on ${quoted(filter.entity)}: ${problem}` };
    if (joined.has(lower(filter.entity))) continue;
    // A filter on a table that no active relationship joins to the base does not narrow the visual in Power BI.
    if (!graph.connected(base, filter.entity)) {
      unrelatedFilters.push(filter.words);
      continue;
    }
    return { leftOut: `Its ${filter.level} filter ${filter.words} is on ${quoted(filter.entity)}, which ${unreachable(base, filter.entity, graph)}` };
  }
  // CALCULATE(…, T[c] = x) replaces the visual's own grouping or filter on T[c]: a WHERE or GROUP BY would combine them.
  const onBase = new Set([
    ...columns.filter((field) => field.kind === 'column' && lower(field.entity) === lower(base)).map((field) => lower(field.name)),
    ...question.filters.filter((filter) => lower(filter.entity) === lower(base)).flatMap((filter) => conditionColumns(filter.condition)).map(lower),
  ]);
  for (const { measure, columns: overridden } of overrides) {
    const touched = overridden.filter((column) => onBase.has(lower(column)));
    if (touched.length) return { leftOut: `Its measure ${measure} sets its own filter on ${andNames(touched)}, which in Power BI replaces the visual's grouping or filter on it; ZLens does not draft that.` };
  }
  return { base, joins, columns, measureColumns: [...measureColumns], ...(unrelatedFilters.length ? { unrelatedFilters } : {}) };
}

// ── Relationships ───────────────────────────────────────────────────────────

interface Step { from: string; fromColumn: string; to: string; toColumn: string }

interface RelationshipGraph {
  /** Active relationships, from the many side to the one side (both ways for one to one). */
  manyToOne: Map<string, Step[]>;
  /** The same over inactive relationships too, to say why a table is not reached. */
  withInactive: Map<string, Step[]>;
  /** Active one-to-many steps (the one side to the many side) and many-to-many relationships. */
  otherWay: Map<string, Step[]>;
  /** Whether any active relationship, either way, joins the two tables. */
  connected(a: string, b: string): boolean;
}

function relationshipGraph(relationships: BiModelRelationship[]): RelationshipGraph {
  const add = (graph: Map<string, Step[]>, step: Step) => graph.set(lower(step.from), [...(graph.get(lower(step.from)) ?? []), step]);
  const manyToOne = new Map<string, Step[]>();
  const withInactive = new Map<string, Step[]>();
  const otherWay = new Map<string, Step[]>();
  const undirected = new Map<string, Set<string>>();
  for (const relationship of relationships) {
    const forward = { from: relationship.fromTable, fromColumn: relationship.fromColumn, to: relationship.toTable, toColumn: relationship.toColumn };
    const backward = { from: relationship.toTable, fromColumn: relationship.toColumn, to: relationship.fromTable, toColumn: relationship.fromColumn };
    const steps: Step[] = [];
    const others: Step[] = [];
    if (relationship.fromCardinality === 'many' && relationship.toCardinality === 'one') {
      steps.push(forward);
      others.push(backward);
    } else if (relationship.fromCardinality === 'one' && relationship.toCardinality === 'many') {
      steps.push(backward);
      others.push(forward);
    } else if (relationship.fromCardinality === 'one' && relationship.toCardinality === 'one') {
      steps.push(forward, backward);
    } else {
      others.push(forward, backward);
    }
    for (const step of steps) add(withInactive, step);
    if (!relationship.active) continue;
    for (const step of steps) add(manyToOne, step);
    for (const step of others) add(otherWay, step);
    for (const [a, b] of [[relationship.fromTable, relationship.toTable], [relationship.toTable, relationship.fromTable]] as const) {
      undirected.set(lower(a), (undirected.get(lower(a)) ?? new Set()).add(lower(b)));
    }
  }
  return {
    manyToOne,
    withInactive,
    otherWay,
    connected(a, b) {
      const seen = new Set([lower(a)]);
      const queue = [lower(a)];
      while (queue.length) {
        const at = queue.shift()!;
        if (at === lower(b)) return true;
        for (const next of undirected.get(at) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
      return false;
    },
  };
}

/** Each table reached from `start`: its one shortest path, or `ambiguous` when two shortest paths reach it. */
function shortestPaths(start: string, graph: Map<string, Step[]>): Map<string, Step[] | 'ambiguous'> {
  const paths = new Map<string, Step[] | 'ambiguous'>();
  const depth = new Map<string, number>([[lower(start), 0]]);
  let frontier = [lower(start)];
  for (let level = 1; frontier.length; level += 1) {
    const next: string[] = [];
    for (const at of frontier) {
      const before = at === lower(start) ? [] : paths.get(at);
      for (const step of graph.get(at) ?? []) {
        const to = lower(step.to);
        if (to === lower(start)) continue;
        const known = depth.get(to);
        if (known !== undefined && known < level) continue;
        if (known === level) {
          paths.set(to, 'ambiguous');
          continue;
        }
        depth.set(to, level);
        paths.set(to, before === 'ambiguous' || before === undefined ? 'ambiguous' : [...before, step]);
        next.push(to);
      }
    }
    frontier = next;
  }
  return paths;
}

/** Why a table is not reached from the base, in a sentence's end. */
function unreachable(base: string, entity: string, graph: RelationshipGraph): string {
  if (shortestPaths(base, graph.withInactive).has(lower(entity))) {
    return `is joined to ${quoted(base)} only through an inactive relationship (Power BI uses it only where a measure turns it on with USERELATIONSHIP); ZLens does not draft that.`;
  }
  const either = new Map<string, Step[]>(graph.manyToOne);
  for (const [from, steps] of graph.otherWay) either.set(from, [...(either.get(from) ?? []), ...steps]);
  if (shortestPaths(base, either).has(lower(entity))) {
    return `is joined to ${quoted(base)} only from its one side or through a many-to-many relationship, where a value of ${quoted(base)} can repeat; ZLens does not draft that.`;
  }
  return `no relationship in the model joins to ${quoted(base)}, where what it adds up is.`;
}
