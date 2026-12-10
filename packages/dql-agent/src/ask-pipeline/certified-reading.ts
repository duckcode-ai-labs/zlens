import { readSelectList, sameTable, sqlClause } from '@zlens/core';
import type { AnalyticalIntentV1 } from './intent.js';
import type { VocabularyEntry, VocabularyIndex } from './vocabulary.js';

/**
 * A READING THAT IS A CERTIFIED SAVED QUERY'S, WHATEVER FIELDS IT NAMES.
 *
 * A reading that names any table column goes to AI-written SQL before any
 * tier is tried. Live (10 Dec 2026), on a warehouse-first project, that sent
 * two readings of "Which 5 customers placed the most orders in 1995?" past a
 * certified saved query whose year range and row count are its inputs:
 *  - the model named the saved query and wrote the period as a window on the
 *    order date COLUMN, so the reading named a column;
 *  - the model read the question over the columns: a count of order keys by
 *    customer key with the customer's name, ranked, with a limit and a window
 *    on the order date column.
 * Both are what the saved query computes. This module re-expresses such a
 * reading as the saved query's, so the certified tier decides it under its
 * own rules (the exact-fit period and row count, the stated-values guard):
 *  - `named`: the reading names one certified saved query with period inputs
 *    as its measure. Its ordering becomes the query's own; a grouping or
 *    label that IS one of the query's outputs is dropped (the query fixes
 *    them); anything else stays, and the query's contract refuses it.
 *  - `columns`: the reading is, column for column, what a certified saved
 *    query with period inputs computes: the same aggregate of the same
 *    column, grouped by exactly its outputs (its join equalities make the
 *    order's customer key the customer's key), ranked by that measure in the
 *    same direction, with a period on the column its inputs bound and a row
 *    count. No filter, no scope, nothing else. Any doubt is no match.
 */

export interface CertifiedReading {
  entry: VocabularyEntry;
  intent: AnalyticalIntentV1;
  how: 'named' | 'columns';
}

export interface CertifiedReadingOutcome {
  reading?: CertifiedReading;
  /** A saved query that computes what the reading asks for, but not for the period or rows it asks for. */
  miss?: { entry: VocabularyEntry; reason: string };
}

/** The columns a block's SQL reads, by table, with its join equalities: which output is which table column. */
interface BlockColumns {
  /** The class of a table column, the columns its join equalities make equal sharing one; undefined when the block does not read that table. */
  classOf: (table: string, column: string) => string | undefined;
  /** The class of a column as the block's SQL writes it (`o.ORDER_DATE`, `ORDER_DATE` with one table). */
  classOfText: (text: string) => string | undefined;
  /** Each plain select item (the grouping and its labels): output name and column class. */
  plain: Array<{ output: string; cls: string }>;
  /** The aggregated select items. */
  aggregates: Array<{ output: string; aggregate: string; cls?: string }>;
}

const KEY = (table: string, column: string) => `${table.toLowerCase()}|${column.replace(/"/g, '').toLowerCase()}`;

/** What a block's SQL reads, when it is one plain SELECT over tables joined by column equalities; undefined otherwise. */
export function blockColumns(entry: VocabularyEntry): BlockColumns | undefined {
  const sql = entry.sql?.trim();
  if (!sql) return undefined;
  const { body, isSimple, items } = readSelectList(sql);
  if (!isSimple || items.length === 0) return undefined;
  const from = sqlClause(body, 'FROM', ['WHERE', 'GROUP BY', 'ORDER BY', 'LIMIT', 'HAVING', 'QUALIFY']);
  // Only inner joins on column equalities: an outer join, a subquery or a list changes which rows count.
  if (!from || /[(),]/.test(from) || /\b(?:left|right|full|cross|outer|natural|using|lateral)\b/i.test(from)) return undefined;
  const tables = new Map<string, string>();
  const equalities: Array<[string, string]> = [];
  for (const [index, part] of from.split(/\s+(?:inner\s+)?join\s+/i).entries()) {
    const match = /^([A-Za-z_"][\w."$]*)(?:\s+(?:as\s+)?([A-Za-z_]\w*))?(?:\s+on\s+(.+))?$/is.exec(part.trim());
    if (!match || (index === 0) !== (match[3] === undefined)) return undefined;
    const table = match[1]!.replace(/"/g, '');
    tables.set((match[2] ?? table.split('.').pop()!).toLowerCase(), table);
    for (const condition of match[3] ? match[3].split(/\s+and\s+/i) : []) {
      const equal = /^([A-Za-z_"][\w."$]*)\s*=\s*([A-Za-z_"][\w."$]*)$/.exec(condition.trim());
      if (!equal) return undefined;
      equalities.push([equal[1]!, equal[2]!]);
    }
  }
  const located = (text: string): string | undefined => {
    const parts = text.replace(/"/g, '').split('.');
    const column = parts.pop()!;
    if (parts.length === 0) return tables.size === 1 ? KEY([...tables.values()][0]!, column) : undefined;
    const qualifier = parts.join('.').toLowerCase();
    const table = tables.get(qualifier) ?? [...tables.values()].find((name) => sameTable(name, qualifier, 'shared'));
    return table ? KEY(table, column) : undefined;
  };
  // Union-find over the join equalities.
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const up = parent.get(key);
    if (!up || up === key) return key;
    const root = find(up);
    parent.set(key, root);
    return root;
  };
  for (const [left, right] of equalities) {
    const a = located(left);
    const b = located(right);
    if (!a || !b) return undefined;
    parent.set(find(a), find(b));
  }
  const classOfText = (text: string) => { const key = located(text); return key ? find(key) : undefined; };
  const classOf = (relation: string, column: string) => {
    const table = [...tables.values()].find((name) => sameTable(name, relation, 'shared'));
    return table ? find(KEY(table, column)) : undefined;
  };
  const plain: BlockColumns['plain'] = [];
  const aggregates: BlockColumns['aggregates'] = [];
  for (const item of items) {
    if (item.aggregate) {
      const inner = item.expr.replace(/^[a-z_]+\s*\(\s*(?:distinct\s+)?/i, '').replace(/\)\s*$/, '').trim();
      const cls = /^[a-z_"][\w."$]*$/i.test(inner) ? classOfText(inner) : undefined;
      aggregates.push({ output: item.output, aggregate: item.aggregate, ...(cls ? { cls } : {}) });
      continue;
    }
    if (!/^[a-z_"][\w."$]*$/i.test(item.expr)) return undefined;
    const cls = classOfText(item.expr);
    if (!cls) return undefined;
    plain.push({ output: item.output, cls });
  }
  return { classOf, classOfText, plain, aggregates };
}

const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** A reading's field as a table column: its relation and column, when it names one. */
function columnOf(ref: string, vocabulary: VocabularyIndex): { relation: string; column: string } | undefined {
  const entry = vocabulary.get(ref) ?? vocabulary.resolve(ref);
  return entry?.physical?.relation && entry.physical.column ? { relation: entry.physical.relation, column: entry.physical.column } : undefined;
}

/** The period column a block's inputs bound, as its SQL writes it (`o.ORDER_DATE`). */
function periodColumnText(where: string): string | undefined {
  return (/(?:year\s+from\s+|year\s*\(\s*|'year'\s*,\s*)([A-Za-z_"][\w."$]*)/i.exec(where) ?? /^([A-Za-z_"][\w."$]*)\s*(?:>=|<)/.exec(where.trim()))?.[1];
}

/** The reading as the named block's: the block's ordering, and only the groupings and labels it does not already return. */
function asNamedBlock(intent: AnalyticalIntentV1, entry: VocabularyEntry, vocabulary: VocabularyIndex): AnalyticalIntentV1 {
  const columns = blockColumns(entry);
  const own = (ref: string) => {
    const field = columnOf(ref, vocabulary);
    const cls = field && columns?.classOf(field.relation, field.column);
    return Boolean(cls && columns!.plain.some((item) => item.cls === cls));
  };
  return {
    ...intent,
    measures: [{ ref: entry.ref }],
    groupBy: intent.groupBy.filter((group) => group.role === 'time' || !own(group.ref)),
    display: intent.display.filter((ref) => !own(ref)),
    ...(intent.ordering ? { ordering: { ref: 'measure:0', direction: intent.ordering.direction } } : {}),
  };
}

/**
 * The certified saved query a reading is, re-expressed as that query's
 * reading; or the query that computes what it asks for, with why it cannot
 * answer it. `rows` is the row count the reading or the question states.
 */
export function certifiedReadingOf(intent: AnalyticalIntentV1, vocabulary: VocabularyIndex, options: { rows?: number } = {}): CertifiedReadingOutcome {
  if (intent.kind !== 'analytics' || intent.population === 'all' || intent.unresolved.some((clause) => clause.material)) return {};
  const blocks = vocabulary.entries.filter((entry) => entry.kind === 'block' && entry.certified);
  if (blocks.length === 0 || intent.measures.length !== 1) return {};
  const measure = intent.measures[0]!;
  if (measure.derived || measure.change) return {};
  // Only a saved query whose period its inputs set: any other named query keeps the route it has today.
  const named = blocks.find((block) => block.ref === measure.ref);
  if (named) return named.contract?.periodInputs?.length ? { reading: { entry: named, intent: asNamedBlock(intent, named, vocabulary), how: 'named' } } : {};

  // Read over the columns: exactly what one certified saved query with period inputs computes.
  if (measure.scope?.length || intent.filters.length || intent.groupBy.length === 0 || intent.groupBy.some((group) => group.role === 'time' || group.grain)) return {};
  const field = columnOf(measure.ref, vocabulary);
  const entry = vocabulary.get(measure.ref) ?? vocabulary.resolve(measure.ref);
  const aggregate = (measure.aggregation ?? entry?.physical?.aggregate ?? entry?.aggregation)?.toLowerCase();
  if (!field || !aggregate || !intent.ordering) return {};
  const orderedByMeasure = intent.ordering.ref === measure.ref || /^measure:0$/.test(intent.ordering.ref) || (measure.alias !== undefined && intent.ordering.ref === measure.alias);
  if (!orderedByMeasure) return {};
  const matches: Array<{ entry: VocabularyEntry; reason?: string }> = [];
  for (const block of blocks) {
    const contract = block.contract;
    const period = contract?.periodInputs?.length === 1 ? contract.periodInputs[0]! : undefined;
    if (!contract || !period || !contract.structural || contract.measures.length !== 1 || contract.staticScope.length || contract.grainUnparsed?.length) continue;
    // Its WHERE holds the period its inputs set and nothing else.
    if ((contract.scopeUnparsed ?? []).some((part) => !period.where.includes(part))) continue;
    if (contract.limit === undefined && !contract.limitParameter) continue;
    const columns = blockColumns(block);
    const counted = columns?.aggregates.length === 1 ? columns.aggregates[0]! : undefined;
    if (!columns || !counted?.cls || counted.aggregate !== aggregate || counted.cls !== columns.classOf(field.relation, field.column)) continue;
    // Ranked by that measure, in the same direction.
    const first = contract.orderBy?.[0];
    if (!first || norm(first.column) !== norm(counted.output) || first.direction !== intent.ordering.direction) continue;
    // Grouped by exactly its outputs: every grouping and label is one of them, and every one of them is asked for.
    const asked = [...intent.groupBy.map((group) => group.ref), ...intent.display].map((ref) => {
      const column = columnOf(ref, vocabulary);
      return column ? columns.classOf(column.relation, column.column) : undefined;
    });
    if (asked.some((cls) => cls === undefined)) continue;
    const outputs = new Set(columns.plain.map((item) => item.cls));
    if (!asked.every((cls) => outputs.has(cls!)) || ![...outputs].every((cls) => asked.includes(cls))) continue;
    // The period is on the column its inputs bound.
    const periodText = periodColumnText(period.where[0]!);
    const periodClass = periodText ? columns.classOfText(periodText) : undefined;
    const axis = intent.time?.ref ? columnOf(intent.time.ref, vocabulary) : undefined;
    if (!intent.time?.window) {
      matches.push({ entry: block, reason: `it counts only the period its inputs ${period.start === period.end ? period.start : `${period.start} and ${period.end}`} set, and the question asks for no period` });
      continue;
    }
    if (!periodClass || !axis || columns.classOf(axis.relation, axis.column) !== periodClass) {
      matches.push({ entry: block, reason: `its inputs set the period on ${period.column}, and the question's period is on ${axis?.column ?? 'no column it reads'}` });
      continue;
    }
    if (options.rows === undefined && intent.limit === undefined) {
      matches.push({ entry: block, reason: `it returns only the first ${contract.limit ?? `${contract.limitParameter} (an input)`} rows, and the question states no number of rows` });
      continue;
    }
    matches.push({ entry: block });
  }
  if (matches.length !== 1) return {};
  const match = matches[0]!;
  if (match.reason) return { miss: { entry: match.entry, reason: match.reason } };
  return {
    reading: {
      entry: match.entry,
      how: 'columns',
      intent: {
        ...intent,
        measures: [{ ref: match.entry.ref }],
        groupBy: [],
        display: [],
        ordering: { ref: 'measure:0', direction: intent.ordering.direction },
        provenance: { ...intent.provenance, [match.entry.ref]: `host:the reading is what the certified saved query ${match.entry.name} computes (${aggregate} of ${field.column}, by its outputs, ranked)` },
      },
    },
  };
}
