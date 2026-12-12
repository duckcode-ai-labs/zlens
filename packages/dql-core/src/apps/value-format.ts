/**
 * The one number formatter (R3, 30 Nov 2026 dashboard review). Tables, charts,
 * KPIs, exports, story values, Ask answers and the CLI all format numbers
 * here, so a change to how a number reads lands everywhere at once.
 *
 * - `formatNumber` is the primitive: every other function, and every caller
 *   that needs its own style (plain digits for answer prose, a fixed unit for
 *   chart labels), goes through it.
 * - `formatDisplayValue` is how a value reads in the product: it picks the
 *   kind (currency, percent, year, date, identifier) from the column's units
 *   contract, or else from its name and values.
 *
 * Browser-safe: no Node imports. Always en-US, so the server and every
 * reader's browser show the same text.
 */
import { formatYearValue, isYearLikeColumn } from './year-values.js';
import type { DashboardNumberUnits } from './viz-style.js';

export { formatYearValue, isYearLikeColumn };

/** How a number is written. Every field is optional; the default is up to two decimals, grouped. */
export interface NumberFormatSpec {
  /** Exactly this many decimals. */
  decimals?: number;
  /** At most this many decimals (default 2 when `decimals` is unset). */
  maxDecimals?: number;
  /** At least this many decimals. */
  minDecimals?: number;
  /** At most this many significant digits, trailing zeros dropped (33.12B, 911.4K, 1.5M); wins over decimals. */
  significantDigits?: number;
  /** Thousands separators (default true). */
  grouping?: boolean;
  /** `compact` picks a unit per value: 1.4B, 911.4K. */
  notation?: 'standard' | 'compact';
  style?: 'decimal' | 'currency' | 'percent';
  /** ISO currency for `style: 'currency'` (default USD). */
  currency?: string;
  /**
   * How a value halfway between two results rounds. `halfExpand` (the
   * default, and `toFixed`'s) goes away from zero; `halfCeil` goes up, as
   * `Math.round` does.
   */
  rounding?: 'halfExpand' | 'halfCeil';
}

type IntlOptions = Intl.NumberFormatOptions & { roundingMode?: 'halfExpand' | 'halfCeil' };

const NUMBER_FORMATS = new Map<string, Intl.NumberFormat>();

/** A cached en-US formatter: building one per value was most of a large table's render time. */
function numberFormat(options: IntlOptions): Intl.NumberFormat {
  const key = JSON.stringify(options);
  let format = NUMBER_FORMATS.get(key);
  if (!format) {
    format = new Intl.NumberFormat('en-US', options);
    if (NUMBER_FORMATS.size < 500) NUMBER_FORMATS.set(key, format);
  }
  return format;
}

/** A number as text: the primitive every formatter here uses. */
export function formatNumber(value: number, spec: NumberFormatSpec = {}): string {
  const options: IntlOptions = {};
  if (spec.style === 'currency') {
    options.style = 'currency';
    options.currency = spec.currency && /^[A-Z]{3}$/.test(spec.currency) ? spec.currency : 'USD';
  } else if (spec.style === 'percent') {
    options.style = 'percent';
  }
  if (spec.notation === 'compact') options.notation = 'compact';
  if (spec.grouping === false) options.useGrouping = false;
  if (spec.significantDigits !== undefined) {
    options.minimumSignificantDigits = 1;
    options.maximumSignificantDigits = spec.significantDigits;
  } else if (spec.decimals !== undefined) {
    options.minimumFractionDigits = spec.decimals;
    options.maximumFractionDigits = spec.decimals;
  } else {
    if (spec.minDecimals !== undefined) options.minimumFractionDigits = spec.minDecimals;
    options.maximumFractionDigits = Math.max(spec.maxDecimals ?? 2, spec.minDecimals ?? 0);
  }
  if (spec.rounding === 'halfCeil') options.roundingMode = 'halfCeil';
  return numberFormat(options).format(value);
}

/**
 * Digits only, no separators, as `String` and `toFixed` write them: for answer prose an AI checks number by
 * number, and for text a machine reads. A whole number stays whole; any other value gets `decimals` (default 2).
 */
export function formatPlainNumber(value: number, decimals?: number): string {
  if (!Number.isFinite(value)) return String(value);
  // `|| 0`: a whole -0 reads "0", as String(-0) does.
  if (decimals === undefined && Number.isInteger(value)) return formatNumber(value || 0, { grouping: false, maxDecimals: 0 });
  return formatNumber(value, { decimals: decimals ?? 2, grouping: false });
}

/** Short numbers with a unit picked per value: 1.4B, 911.4K; `decimals` fixes the digits (33.12B). */
export function formatCompactNumber(value: number, decimals?: number): string {
  return formatNumber(value, decimals !== undefined ? { notation: 'compact', decimals } : { notation: 'compact', maxDecimals: 1 });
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
export function formatInUnits(value: number, units: DashboardNumberUnits | undefined, decimals?: number, spec: Pick<NumberFormatSpec, 'grouping'> = {}): string | undefined {
  if (!units || units === 'auto' || !Number.isFinite(value)) return undefined;
  const digits = decimals ?? (units === 'none' ? undefined : 1);
  const options: NumberFormatSpec = { ...spec, ...(digits === undefined ? { maxDecimals: 2 } : { decimals: digits }) };
  if (units === 'none') return formatNumber(value, options);
  const { divisor, suffix } = UNIT_SCALE[units];
  return `${formatNumber(value / divisor, options)}${suffix}`;
}

/** A story or summary figure: short from a million up, whole amounts of money without cents. */
export function formatStoryValue(value: number | string | null, unit?: { kind: 'currency' | 'percent' | 'number'; currency?: string }): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (!Number.isFinite(value)) return '—';
  if (unit?.kind === 'percent') {
    // Ratios are stored 0..1; percent deltas arrive as percent points.
    const points = Math.abs(value) <= 1.5 ? value * 100 : value;
    return `${formatNumber(points)}%`;
  }
  const compact = Math.abs(value) >= 1_000_000;
  if (unit?.kind === 'currency') {
    return formatNumber(value, {
      style: 'currency',
      currency: unit.currency || 'USD',
      notation: compact ? 'compact' : 'standard',
      // Whole amounts read as "$70", not "$70.00".
      minDecimals: compact || Number.isInteger(value) || Math.abs(value) >= 100 ? 0 : 2,
      maxDecimals: compact ? 1 : Math.abs(value) >= 100 ? 0 : 2,
    });
  }
  return formatNumber(value, { notation: compact ? 'compact' : 'standard', maxDecimals: compact ? 1 : 2 });
}

/** A length of time in seconds, in its largest unit: 42.0s, 3.5m, 2.1h. */
export function formatDuration(seconds: number): string {
  const one = (value: number) => formatNumber(value, { decimals: 1, grouping: false });
  if (seconds < 60) return `${one(seconds)}s`;
  if (seconds < 3600) return `${one(seconds / 60)}m`;
  return `${one(seconds / 3600)}h`;
}

export type DisplayValueKind =
  | 'currency'
  | 'percent'
  | 'integer'
  | 'number'
  | 'year'
  | 'month'
  | 'quarter'
  | 'date'
  | 'boolean'
  | 'json'
  | 'text';

const CURRENCY_NAME_RE = /(?:^|_)(?:revenue|sales|spend|amount|price|cost|profit|margin|income|expense|balance|budget|bookings|arr|mrr|gmv|fee|fees|charge|charges|tax|value)(?:_|$)/i;
const PERCENT_NAME_RE = /(?:^|_)(?:percent|percentage|pct|ratio|share|conversion|churn|retention|utilization)(?:_|$)/i;
const INTEGER_NAME_RE = /(?:^|_)(?:count|orders?|customers?|accounts?|users?|products?|items?|units?|quantity|rank|position|days?|months?|years?|distinct)(?:_|$)/i;
const AVERAGE_NAME_RE = /(?:^|_)(?:average|avg|mean)(?:_|$)/i;
const MONTH_NAME_RE = /(?:^|_)(?:month|monthly|month_num|month_number|month_of_year)$/i;
const DATE_NAME_RE = /(?:^|_)(?:date|day|month|quarter|year|time|timestamp|daily|weekly|monthly|quarterly|yearly|hourly)(?:_|$)|_(?:at|on)$/i;
const YEAR_MONTH_RE = /^(\d{4})-(\d{2})$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const TIME_ONLY_RE = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?Z?$/;

/**
 * A column of identifiers by its name (GAME_ID, TEAM_ID, PLAYER_KEY, ZIP_CODE, playerId): its whole numbers are
 * codes, never quantities, so they show as stored ("22100330", not "22,100,330": new-user test V12).
 */
const IDENTIFIER_NAME_RE = /(?:^|_)(?:id|key|code|uuid)$/i;

export function isIdentifierColumn(column: string): boolean {
  const name = column.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_');
  // A count of ids ("COUNT(DISTINCT PLAYER_ID)", "player_id_count") is a quantity.
  if (/[()]/.test(name) || /(?:^|_)(?:count|total|sum|avg|average|num_of)(?:_|$)/i.test(name)) return false;
  return IDENTIFIER_NAME_RE.test(name);
}

/** A whole-number value of an identifier column, as stored; undefined for anything else. */
export function formatIdentifierValue(column: string, value: unknown): string | undefined {
  if (!isIdentifierColumn(column)) return undefined;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)) return value.trim();
  return undefined;
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function explicitKind(format?: string): DisplayValueKind | undefined {
  if (format === 'currency' || format === 'percent' || format === 'number') return format;
  if (format === 'duration') return 'number';
  return undefined;
}

/** Infer display semantics from the governed field name and sampled values. */
export function inferDisplayValueKind(column: string, values: unknown[] = [], format?: string): DisplayValueKind {
  const explicit = explicitKind(format);
  if (explicit) return explicit;
  if (MONTH_NAME_RE.test(column)) return 'month';
  if (isYearLikeColumn(column)) return 'year';
  if (DATE_NAME_RE.test(column)) return 'date';
  if (AVERAGE_NAME_RE.test(column) && CURRENCY_NAME_RE.test(column)) return 'currency';
  if (PERCENT_NAME_RE.test(column)) return 'percent';
  if (AVERAGE_NAME_RE.test(column)) return 'number';
  if (INTEGER_NAME_RE.test(column)) return 'integer';
  if (CURRENCY_NAME_RE.test(column)) return 'currency';

  const populated = values.filter((value) => value !== null && value !== undefined && value !== '');
  if (populated.length === 0) return 'text';
  if (populated.every((value) => typeof value === 'boolean')) return 'boolean';
  if (populated.every((value) => numericValue(value) !== undefined)) return 'number';
  if (populated.every((value) => typeof value === 'string' && YEAR_MONTH_RE.test(value))) return 'month';
  if (populated.every((value) => typeof value === 'string' && (ISO_DATE_RE.test(value) || ISO_TIMESTAMP_RE.test(value) || TIME_ONLY_RE.test(value)))) return 'date';
  if (populated.every((value) => typeof value === 'object')) return 'json';
  return 'text';
}

/**
 * A column that would read as money only because of its name (NET_REVENUE_M, TOTAL_PRICE): no units contract,
 * no format asking for one, every value a number. Nothing says it is money, or in which currency: a column of
 * revenue in millions read "$1,333.63" in the notebook while the App tile beside it read 1,333.63 (new-user
 * test V18 p10). A reader that shows only declared currencies describes such a column as a plain number; the
 * name rule itself is unchanged for results that keep it.
 */
export function isCurrencyOnlyByName(column: string, values: unknown[], meta?: DisplayColumnMeta, format?: string): boolean {
  if (meta || explicitKind(format) || isIdentifierColumn(column)) return false;
  return allNumeric(values) && inferDisplayValueKind(column, values) === 'currency';
}

function numberSpec(compact: boolean, integer = false, significantDigits?: number): NumberFormatSpec {
  if (compact && significantDigits !== undefined) return { notation: 'compact', significantDigits };
  return compact ? { notation: 'compact', maxDecimals: 1 } : { maxDecimals: integer ? 0 : 2 };
}

/** The units contract a result may carry per column; it wins over every name heuristic. */
export interface DisplayColumnMeta {
  kind: 'currency' | 'percent' | 'number' | 'count' | 'duration' | 'date' | 'text' | 'boolean';
  unit?: string;
  decimals?: number;
  grain?: string;
  /** Author's choice for this field: short numbers (1.2K). */
  notation?: 'compact';
  /** Author's choice for this field: exactly this many decimals. */
  fixedDecimals?: number;
  /** A fixed unit chosen on the tile (1,362.1M), which wins over compact notation. */
  units?: 'none' | 'thousands' | 'millions' | 'billions';
}

function kindFromMeta(meta: DisplayColumnMeta): DisplayValueKind {
  switch (meta.kind) {
    case 'count': return 'integer';
    case 'date': return meta.grain === 'month' ? 'month' : meta.grain === 'quarter' ? 'quarter' : meta.grain === 'year' ? 'year' : 'date';
    case 'duration': return 'number';
    default: return meta.kind;
  }
}

export function formatDisplayValue(
  column: string,
  value: unknown,
  values: unknown[] = [],
  options: {
    compact?: boolean;
    format?: string;
    meta?: DisplayColumnMeta;
    /**
     * Short numbers whose field sets no decimals or units of its own keep at most this many significant
     * digits: a KPI reads 33.12B, as the report's card does, not 33.1B. Unset keeps one decimal.
     */
    significantDigits?: number;
  } = {},
): string {
  if (value === null || value === undefined) return '';
  // A year is a year whatever the column's number format says, unless it is money or a share.
  if (options.meta?.kind !== 'currency' && options.meta?.kind !== 'percent' && options.format !== 'currency' && options.format !== 'percent') {
    const year = formatYearValue(column, value);
    if (year !== undefined) return year;
    // An identifier is a code: no thousands separator, no compact "22.1M".
    const identifier = formatIdentifierValue(column, value);
    if (identifier !== undefined) return identifier;
  }
  const numeric = numericValue(value);
  // Percentage points are a difference of two percentages, never re-scaled; a share is a percent (below).
  if (options.meta?.kind === 'percent' && options.meta.unit === 'percentage_points' && numeric !== undefined) {
    return `${formatNumber(numeric, { maxDecimals: options.meta.decimals ?? 1 })} pp`;
  }
  const kind = options.meta ? kindFromMeta(options.meta) : inferDisplayValueKind(column, values, options.format);
  // A field's own format, set on the tile's shelves, wins over the view's.
  const compact = options.meta?.notation === 'compact' ? true : options.meta?.fixedDecimals !== undefined ? false : Boolean(options.compact);
  const fixed = options.meta?.fixedDecimals;
  const significant = compact && fixed === undefined ? options.significantDigits : undefined;

  if (kind === 'year') {
    const year = typeof value === 'string' && (ISO_DATE_RE.test(value) || ISO_TIMESTAMP_RE.test(value))
      ? Number(value.slice(0, 4))
      : numeric;
    if (year !== undefined && Number.isInteger(year)) {
      return formatNumber(year, { grouping: false, maxDecimals: 0 });
    }
  }
  if (kind === 'month') {
    const formattedMonth = formatMonth(value);
    if (formattedMonth) return formattedMonth;
  }
  if (kind === 'quarter') {
    const formattedQuarter = formatQuarter(value);
    if (formattedQuarter) return formattedQuarter;
  }
  if (kind === 'date' && typeof value === 'string') {
    const formattedDate = formatDate(value);
    if (formattedDate) return formattedDate;
  }
  if (numeric !== undefined) {
    // A unit the tile chose reads the same on every value: 1,362.1M and 1,278.3M, not 1.4B and 1.3B.
    const units = options.meta?.units;
    if (units && (kind === 'number' || kind === 'integer' || kind === 'currency')) {
      const shown = formatInUnits(Math.abs(numeric), units, fixed);
      if (shown !== undefined) return `${numeric < 0 ? '-' : ''}${kind === 'currency' ? currencySymbol(options.meta?.unit) : ''}${shown}`;
    }
    if (kind === 'currency') {
      // A Dataset measure owns its currency. Legacy results without a
      // governed unit retain the established USD fallback.
      const currency = options.meta?.unit && /^[A-Z]{3}$/.test(options.meta.unit) ? options.meta.unit : 'USD';
      const compactDigits = fixed ?? 1;
      return formatNumber(numeric, {
        style: 'currency',
        currency,
        // Compact currency sets its minimum explicitly: Node 24's ICU changed
        // the implied minimum ($60 instead of $60.0). Keep the currency's own
        // digits, capped at the compact maximum, on every Node version.
        ...(significant !== undefined
          ? { notation: 'compact', significantDigits: significant }
          : compact
            ? { notation: 'compact', minDecimals: Math.min(currencyFractionDigits(currency), compactDigits), maxDecimals: compactDigits }
            : { decimals: fixed ?? 2 }),
      });
    }
    if (kind === 'percent') {
      // A declared fraction is a fraction whatever its magnitude, a declared percent is already on the 0-100 scale
      // (58.8 is 58.8%, never "58.8 pp": V13, Q14); only an undeclared value is guessed.
      const normalized = options.meta?.unit === 'fraction' ? numeric : options.meta?.unit === 'percent' ? numeric / 100 : Math.abs(numeric) <= 1 ? numeric : numeric / 100;
      return formatNumber(normalized, { style: 'percent', ...(fixed !== undefined ? { minDecimals: fixed } : {}), maxDecimals: fixed ?? options.meta?.decimals ?? 2 });
    }
    if (fixed !== undefined && !compact) return formatNumber(numeric, { decimals: fixed });
    // Short numbers keep the decimals the author chose: 33.12B with two, not 33.1B.
    if (fixed !== undefined && compact) return formatCompactNumber(numeric, fixed);
    return formatNumber(numeric, numberSpec(compact, kind === 'integer', significant));
  }
  if (kind === 'boolean') return value ? 'Yes' : 'No';
  if (kind === 'json' || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function currencySymbol(unit?: string): string {
  const currency = unit && /^[A-Z]{3}$/.test(unit) ? unit : 'USD';
  return numberFormat({ style: 'currency', currency }).formatToParts(0).find((part) => part.type === 'currency')?.value ?? '';
}

function currencyFractionDigits(currency: string): number {
  return numberFormat({ style: 'currency', currency }).resolvedOptions().minimumFractionDigits ?? 2;
}

export function formatChartValue(column: string, value: number, format?: string, meta?: DisplayColumnMeta): string {
  return formatDisplayValue(column, value, [value], { compact: true, format, ...(meta ? { meta } : {}) });
}

/** A quarter's first day (or any day in it) as the quarter: "2024-01-01" reads "Q1 2024", never "Jan 1, 2024". */
export function formatQuarter(value: unknown): string | undefined {
  const text = value instanceof Date ? (Number.isFinite(value.getTime()) ? value.toISOString() : '') : typeof value === 'string' ? value : '';
  const match = ISO_DATE_RE.exec(text) ?? (ISO_TIMESTAMP_RE.test(text) ? ISO_DATE_RE.exec(text.slice(0, 10)) : null);
  if (!match) return undefined;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return undefined;
  return `Q${Math.floor((month - 1) / 3) + 1} ${match[1]}`;
}

function formatMonth(value: unknown): string | undefined {
  const numeric = numericValue(value);
  if (numeric !== undefined && Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) {
    return new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' })
      .format(new Date(Date.UTC(2000, numeric - 1, 1)));
  }
  if (typeof value !== 'string') return undefined;
  const yearMonth = YEAR_MONTH_RE.exec(value);
  const isoDate = ISO_DATE_RE.exec(value)
    ?? (ISO_TIMESTAMP_RE.test(value) ? ISO_DATE_RE.exec(value.slice(0, 10)) : null);
  const match = yearMonth ?? isoDate;
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return undefined;
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, month - 1, 1)));
}

function formatDate(value: string): string | undefined {
  const timeOnly = TIME_ONLY_RE.exec(value);
  if (timeOnly) {
    const hour = Number(timeOnly[1]);
    const minute = Number(timeOnly[2]);
    const second = Number(timeOnly[3] ?? 0);
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(2000, 0, 1, hour, minute, second)));
  }
  const dateOnly = ISO_DATE_RE.exec(value);
  if (dateOnly) {
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))));
  }
  if (!ISO_TIMESTAMP_RE.test(value)) return undefined;
  const hasTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const date = new Date(hasTimeZone ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  const midnightUtc = date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0;
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...(midnightUtc ? {} : { hour: 'numeric', minute: '2-digit' }),
    timeZone: 'UTC',
  }).format(date);
}

/**
 * The units contract a table column's numbers share, so they line up: when a
 * plain number column has decimals, every row shows as many (up to two), and
 * 1,329,226,030.40 sits under 1,362,123,458.19 instead of 1,329,226,030.4.
 * Money already keeps its cents; a column with units, decimals or short
 * numbers chosen by its author is left as it is. Undefined when nothing changes.
 *
 * A column whose contract says text but whose every value is a number (a
 * warehouse NUMBER read back as strings) lines up too: an Ask answer showed
 * ROMANIA as 1,355,017,930.9 under 1,362,123,458.19 (new-user test V18 p8).
 */
export function alignedColumnMeta<Meta extends DisplayColumnMeta>(column: string, values: unknown[], meta?: Meta): Meta | DisplayColumnMeta | undefined {
  if (meta && (meta.fixedDecimals !== undefined || meta.units || meta.notation)) return undefined;
  const declared = meta ? kindFromMeta(meta) : inferDisplayValueKind(column, values);
  const kind = declared === 'text' && meta && allNumeric(values) ? 'number' : declared;
  if (kind !== 'number' || isIdentifierColumn(column) || isYearLikeColumn(column)) return undefined;
  let decimals = 0;
  for (const value of values) {
    const numeric = numericValue(value);
    if (numeric === undefined || Number.isInteger(numeric)) continue;
    const fraction = formatNumber(Math.abs(numeric) % 1, { maxDecimals: 2, grouping: false }).split('.')[1] ?? '';
    decimals = Math.max(decimals, fraction.length);
    if (decimals >= 2) break;
  }
  if (decimals === 0) return undefined;
  return { ...(meta ?? { kind: 'number' as const }), ...(declared === 'text' ? { kind: 'number' as const } : {}), fixedDecimals: decimals };
}

/** Every value present is a number or a numeric string, and at least one is present. */
function allNumeric(values: unknown[]): boolean {
  const present = values.filter((value) => value !== null && value !== undefined && value !== '');
  return present.length > 0 && present.every((value) => numericValue(value) !== undefined);
}
