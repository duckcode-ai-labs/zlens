/**
 * DOES A BLOCK'S RESULT ON THE NEW ENGINE MATCH ITS LAST RESULT ON THE OLD ONE (AW2 part F, D6)? The result
 * fingerprint first; when that differs, the values, row by row and column by column, so the line can name the first
 * difference ("row 1, column failed_share: 1 on engine v3, 1.86 on the DuckDB engine"). Differences that are not in
 * the numbers are not differences: a column name's case (engine v3 lowers it), a whole number written as text, the
 * last bits of a floating-point sum, a date written with or without its time, and the order of rows the block does
 * not sort.
 */
import type { EngineResultRecord } from './engine-results.js';

export interface EngineRunResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  resultFingerprint?: string;
}

export type EngineComparison =
  | { status: 'matches'; how: 'fingerprint' | 'values' | 'values_other_order'; comparedRows: number; ofRows: number }
  | {
    status: 'differs';
    kind: 'columns' | 'row_count' | 'value' | 'fingerprint_only';
    /** 1-based, for a value difference. */
    row?: number;
    column?: string;
    before?: unknown;
    after?: unknown;
    beforeColumns?: string[];
    afterColumns?: string[];
    beforeRowCount?: number;
    afterRowCount?: number;
  };

const NUMBER_TEXT = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const DATE_TEXT = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?\s*(Z|UTC|[+-]\d{2}(?::?\d{2})?)?$/i;

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && NUMBER_TEXT.test(value.trim())) return Number(value.trim());
  return undefined;
}

function zoneOf(raw: string | undefined): string {
  if (!raw || /^(?:z|utc)$/i.test(raw)) return 'Z';
  const sign = raw[0];
  const digits = raw.slice(1).replace(':', '');
  return `${sign}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`;
}

function instantOf(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return undefined;
  const match = DATE_TEXT.exec(value.trim());
  if (!match) return undefined;
  // A date or time with no zone is read as UTC on both sides, so the two engines' spellings compare alike.
  const time = Date.parse(`${match[1]}T${match[2] ?? '00:00'}${zoneOf(match[3])}`);
  return Number.isNaN(time) ? undefined : time;
}

/** Two cells hold the same value, as a reader of the number would see it. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left === null || left === undefined) && (right === null || right === undefined);
  }
  const a = numberOf(left);
  const b = numberOf(right);
  if (a !== undefined && b !== undefined) {
    return a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  }
  const x = instantOf(left);
  const y = instantOf(right);
  if (x !== undefined && y !== undefined) return x === y;
  if (typeof left === 'object' || typeof right === 'object') return JSON.stringify(left) === JSON.stringify(right);
  return String(left) === String(right);
}

/** A cell's value written so that values `sameValue` calls equal sort and match alike. */
function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  const number = numberOf(value);
  if (number !== undefined) return `n:${Number(number.toPrecision(12))}`;
  const instant = instantOf(value);
  if (instant !== undefined) return `t:${instant}`;
  return `s:${typeof value === 'object' ? JSON.stringify(value) : String(value)}`;
}

function pairColumns(before: string[], after: string[]): Array<[string, string]> | undefined {
  if (before.length !== after.length) return undefined;
  const byName = new Map(after.map((column) => [column.toLowerCase(), column]));
  const pairs: Array<[string, string]> = [];
  for (const column of before) {
    const match = byName.get(column.toLowerCase());
    if (!match) return undefined;
    pairs.push([column, match]);
  }
  return pairs;
}

/** Compare a block's new result with its last recorded result on the other engine. */
export function compareEngineResults(before: EngineResultRecord, after: EngineRunResult): EngineComparison {
  const ofRows = after.rowCount;
  if (after.resultFingerprint && before.resultFingerprint === after.resultFingerprint) {
    return { status: 'matches', how: 'fingerprint', comparedRows: Math.min(after.rows.length, ofRows), ofRows };
  }
  const pairs = pairColumns(before.columns, after.columns);
  if (!pairs) return { status: 'differs', kind: 'columns', beforeColumns: before.columns, afterColumns: after.columns };
  if (before.rowCount !== after.rowCount) {
    return { status: 'differs', kind: 'row_count', beforeRowCount: before.rowCount, afterRowCount: after.rowCount };
  }
  if (!before.rows) return { status: 'differs', kind: 'fingerprint_only' };
  const compared = Math.min(before.rows.length, after.rows.length);
  let first: { row: number; column: string; before: unknown; after: unknown } | undefined;
  for (let index = 0; index < compared && !first; index += 1) {
    for (const [left, right] of pairs) {
      if (!sameValue(before.rows[index]?.[left], after.rows[index]?.[right])) {
        first = { row: index + 1, column: right, before: before.rows[index]?.[left], after: after.rows[index]?.[right] };
        break;
      }
    }
  }
  if (!first) return { status: 'matches', how: 'values', comparedRows: compared, ofRows };
  // The same rows in another order: a block that does not sort may come back in any order on either engine.
  const key = (row: Record<string, unknown> | undefined, side: 0 | 1) => pairs.map((pair) => canonical(row?.[pair[side]])).join('\u0001');
  const leftKeys = before.rows.slice(0, compared).map((row) => key(row, 0)).sort();
  const rightKeys = after.rows.slice(0, compared).map((row) => key(row, 1)).sort();
  if (leftKeys.every((value, index) => value === rightKeys[index])) {
    return { status: 'matches', how: 'values_other_order', comparedRows: compared, ofRows };
  }
  return { status: 'differs', kind: 'value', ...first };
}
