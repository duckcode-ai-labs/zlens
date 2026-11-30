/**
 * How a tile's chart looks, stored in the `.dqld` page beside `viz.type`
 * (RFC 0008 step 4). A person in the Studio style panel and the App AI write
 * the same fields, so a chart built either way renders the same and diffs the
 * same in git. Every field is optional; an empty style is the DQL default.
 *
 * There is deliberately no second y-axis: two measures on different scales
 * are indexed to one axis or split into two tiles.
 */
import { readConditionalFormats, type DashboardConditionalFormat } from './conditional-format.js';
import type { PivotTotals } from './pivot.js';
import { readKpiStyle, type DashboardKpiStyle } from './kpi.js';

export type { DashboardConditionalFormat } from './conditional-format.js';

export interface DashboardVizStyle {
  /** Value labels on marks: none, only the last point or bar, or every mark. */
  labels?: 'none' | 'last' | 'all';
  /** Stack series of a bar or area chart instead of placing them side by side. */
  stack?: boolean;
  /** Number format for axes, labels and tooltips. */
  format?: 'number' | 'compact' | 'currency' | 'percent';
  /** Series colours. `dql` is the validated default. */
  palette?: 'dql' | 'warm' | 'cool' | 'mono' | 'pastel';
  legend?: 'top' | 'right' | 'bottom' | 'none';
  /** Order categories by value; `none` keeps query order. */
  sort?: 'none' | 'asc' | 'desc';
  /** Horizontal lines at a value on the measure axis (a target, an average). */
  referenceLines?: DashboardVizReferenceLine[];
  /** Shaded value ranges on the measure axis (a target range). */
  bands?: DashboardVizBand[];
  /** Notes pinned to a category or date on the x axis, kept in git. */
  annotations?: DashboardVizAnnotation[];
  /** Tables and pivots: colour scales, data bars and threshold rules per measure. */
  conditional?: DashboardConditionalFormat[];
  /** Pivots: which totals to show. Each is on unless set to false. */
  totals?: PivotTotals;
  /** KPIs: a target and which direction is better. */
  kpi?: DashboardKpiStyle;
  /**
   * The unit numbers are shown in. `auto` (or unset) picks one per value, so 1,362,123,458 and
   * 1,278,334,154 both read "1.3B"; a fixed unit reads like the report did: 1,362.1M and 1,278.3M.
   */
  units?: DashboardNumberUnits;
  /** Decimals shown, 0 to 6, with the units or the number format. */
  decimals?: number;
  /** Tables and pivots: rows per page. Unset shows every row up to 50, then 25 a page. */
  rowsPerPage?: DashboardRowsPerPage;
}

export type DashboardNumberUnits = 'auto' | 'none' | 'thousands' | 'millions' | 'billions';
export type DashboardRowsPerPage = 10 | 25 | 50 | 100 | 500 | 'all';

export interface DashboardVizReferenceLine { value: number; label?: string }
export interface DashboardVizBand { from: number; to: number; label?: string }
export interface DashboardVizAnnotation { at: string; text: string }

const LABELS = ['none', 'last', 'all'] as const;
const FORMATS = ['number', 'compact', 'currency', 'percent'] as const;
const PALETTES = ['dql', 'warm', 'cool', 'mono', 'pastel'] as const;
const LEGENDS = ['top', 'right', 'bottom', 'none'] as const;
const SORTS = ['none', 'asc', 'desc'] as const;
const UNITS = ['auto', 'none', 'thousands', 'millions', 'billions'] as const;
const ROWS_PER_PAGE = [10, 25, 50, 100, 500, 'all'] as const;
const MAX_DECIMALS = 6;
const MAX_MARKS = 20;
const MAX_TEXT = 120;

/**
 * Validate a raw `viz.style` object. Problems are reported through `err`
 * (with `path` as the prefix) and the offending field is dropped; the result
 * only ever holds well-formed fields. Returns undefined for an absent or
 * empty style.
 */
export function readDashboardVizStyle(
  raw: unknown,
  path: string,
  err: (message: string) => void,
): DashboardVizStyle | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    err(`${path} must be an object`);
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const style: DashboardVizStyle = {};
  const pick = <T extends string>(key: keyof DashboardVizStyle, allowed: readonly T[]): T | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
    err(`${path}.${key} must be one of ${allowed.join('|')}`);
    return undefined;
  };
  const labels = pick('labels', LABELS);
  if (labels) style.labels = labels;
  const format = pick('format', FORMATS);
  if (format) style.format = format;
  const palette = pick('palette', PALETTES);
  if (palette) style.palette = palette;
  const legend = pick('legend', LEGENDS);
  if (legend) style.legend = legend;
  const sort = pick('sort', SORTS);
  if (sort) style.sort = sort;
  const units = pick('units', UNITS);
  if (units) style.units = units;
  if (record.decimals !== undefined) {
    const decimals = record.decimals;
    if (typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= MAX_DECIMALS) style.decimals = decimals;
    else err(`${path}.decimals must be a whole number from 0 to ${MAX_DECIMALS}`);
  }
  if (record.rowsPerPage !== undefined) {
    const rows = record.rowsPerPage;
    if ((ROWS_PER_PAGE as readonly unknown[]).includes(rows)) style.rowsPerPage = rows as DashboardRowsPerPage;
    else err(`${path}.rowsPerPage must be one of ${ROWS_PER_PAGE.join('|')}`);
  }
  if (record.stack !== undefined) {
    if (typeof record.stack === 'boolean') style.stack = record.stack;
    else err(`${path}.stack must be true or false`);
  }

  const list = (key: 'referenceLines' | 'bands' | 'annotations'): Record<string, unknown>[] => {
    const value = record[key];
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      err(`${path}.${key} must be a list`);
      return [];
    }
    if (value.length > MAX_MARKS) err(`${path}.${key} has ${value.length} entries; at most ${MAX_MARKS} are kept`);
    return value.slice(0, MAX_MARKS).filter((entry, index): entry is Record<string, unknown> => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) return true;
      err(`${path}.${key}[${index}] must be an object`);
      return false;
    });
  };
  const label = (value: unknown, where: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, MAX_TEXT);
    err(`${where}.label must be non-empty text`);
    return undefined;
  };

  const referenceLines = list('referenceLines').flatMap((entry, index) => {
    const where = `${path}.referenceLines[${index}]`;
    if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
      err(`${where}.value must be a number`);
      return [];
    }
    const text = label(entry.label, where);
    return [{ value: entry.value, ...(text ? { label: text } : {}) }];
  });
  if (referenceLines.length) style.referenceLines = referenceLines;

  const bands = list('bands').flatMap((entry, index) => {
    const where = `${path}.bands[${index}]`;
    if (typeof entry.from !== 'number' || typeof entry.to !== 'number' || !Number.isFinite(entry.from) || !Number.isFinite(entry.to)) {
      err(`${where} needs numeric from and to`);
      return [];
    }
    if (entry.from > entry.to) {
      err(`${where}.from must not be greater than to`);
      return [];
    }
    const text = label(entry.label, where);
    return [{ from: entry.from, to: entry.to, ...(text ? { label: text } : {}) }];
  });
  if (bands.length) style.bands = bands;

  const annotations = list('annotations').flatMap((entry, index) => {
    const where = `${path}.annotations[${index}]`;
    const at = typeof entry.at === 'string' ? entry.at.trim() : typeof entry.at === 'number' ? String(entry.at) : '';
    const text = typeof entry.text === 'string' ? entry.text.trim().slice(0, MAX_TEXT) : '';
    if (!at || !text) {
      err(`${where} needs an x value (at) and text`);
      return [];
    }
    return [{ at, text }];
  });
  if (annotations.length) style.annotations = annotations;

  const conditional = readConditionalFormats(record.conditional, `${path}.conditional`, err);
  if (conditional) style.conditional = conditional;

  const kpi = readKpiStyle(record.kpi, `${path}.kpi`, err);
  if (kpi) style.kpi = kpi;

  if (record.totals !== undefined) {
    const totals = record.totals as Record<string, unknown> | null;
    if (!totals || typeof totals !== 'object' || Array.isArray(totals)) {
      err(`${path}.totals must be an object`);
    } else {
      const picked: PivotTotals = {};
      for (const key of ['rows', 'columns', 'subtotals'] as const) {
        if (totals[key] === undefined) continue;
        if (typeof totals[key] === 'boolean') picked[key] = totals[key] as boolean;
        else err(`${path}.totals.${key} must be true or false`);
      }
      if (Object.keys(picked).length) style.totals = picked;
    }
  }

  return Object.keys(style).length > 0 ? style : undefined;
}

const UNIT_SCALE: Record<'thousands' | 'millions' | 'billions', { divisor: number; suffix: string }> = {
  thousands: { divisor: 1e3, suffix: 'K' },
  millions: { divisor: 1e6, suffix: 'M' },
  billions: { divisor: 1e9, suffix: 'B' },
};

/**
 * A number in a fixed unit: `1,362.1M` for millions with one decimal, `1,362,123,458.19` for none.
 * Undefined for `auto` or no unit, so the caller keeps its own format. Units default to one decimal.
 */
export function formatInUnits(value: number, units: DashboardNumberUnits | undefined, decimals?: number): string | undefined {
  if (!units || units === 'auto' || !Number.isFinite(value)) return undefined;
  const digits = decimals ?? (units === 'none' ? undefined : 1);
  const options: Intl.NumberFormatOptions = digits === undefined
    ? { maximumFractionDigits: 2 }
    : { minimumFractionDigits: digits, maximumFractionDigits: digits };
  if (units === 'none') return new Intl.NumberFormat('en-US', options).format(value);
  const { divisor, suffix } = UNIT_SCALE[units];
  return `${new Intl.NumberFormat('en-US', options).format(value / divisor)}${suffix}`;
}

/** Up to this many rows, a table shows them all on one page unless its style says otherwise. */
export const ALL_ROWS_UP_TO = 50;

/** Rows per page for a table or pivot tile: its style's choice, else every row up to 50, else 25. */
export function tableRowsPerPage(style: Pick<DashboardVizStyle, 'rowsPerPage'> | undefined, rowCount: number): number {
  const chosen = style?.rowsPerPage;
  if (chosen === 'all') return Math.max(1, rowCount);
  if (typeof chosen === 'number') return chosen;
  return rowCount <= ALL_ROWS_UP_TO ? Math.max(1, rowCount) : 25;
}
