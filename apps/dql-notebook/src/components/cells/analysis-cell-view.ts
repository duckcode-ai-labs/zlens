/**
 * What a breakdown or forecast cell shows, as plain functions (advanced
 * analytics, the ZLens app for Snowflake only): the sources it can read, what
 * it still needs, the request it sends, and the words and figures of its
 * result. The server chooses every label; nothing here raises one.
 */
import { formatNumber } from '@zlens/core/apps/value-format';
import type { AnalysisCellConfig, AnalysisCellFilter, AnalysisCellSource, Cell } from '../../store/types';

export const ANALYSIS_CELL_UNAVAILABLE_TEXT = 'Breakdown and forecast cells are not available here, so this cell does not run. Its settings are kept, and the rest of the notebook works as usual.';
export const ANALYSIS_CELL_TITLES = { breakdown: 'Breakdown', forecast: 'Forecast' } as const;
export const ANALYSIS_CELL_DESCRIPTIONS = {
  breakdown: 'Where a number changed between two periods: each segment’s part of the change, with the checks behind it.',
  forecast: 'What comes next for a measure, with its range and how often a range this wide held in past tests.',
} as const;
export const ANALYSIS_CELL_MAX_DIMENSIONS = 5;
export const ANALYSIS_GRAIN_OPTIONS = ['day', 'week', 'month', 'quarter', 'year'] as const;
export const ANALYSIS_LEVEL_OPTIONS = [0.8, 0.9, 0.95] as const;
export const ANALYSIS_MAX_HORIZON = 12;
/** Most filters one cell keeps (the server keeps the same). */
export const ANALYSIS_MAX_FILTERS = 5;

/** A metric as the Metrics list reads it from the semantic layer. */
export interface MetricChoice {
  name: string;
  label?: string | null;
  cube?: string | null;
  source?: Record<string, unknown> | null;
}

/** The semantic view a metric was imported from: `"DB"."SCHEMA"."VIEW".METRIC` gives VIEW. */
function semanticViewOf(metric: MetricChoice): string | undefined {
  const objectId = metric.source?.provider === 'snowflake' ? metric.source.objectId : undefined;
  if (typeof objectId !== 'string') return undefined;
  const match = /^"(?:[^"]|"")*"\."(?:[^"]|"")*"\."((?:[^"]|"")*)"\./.exec(objectId);
  return match ? match[1]!.replace(/""/g, '"') : undefined;
}

/**
 * The name each metric shows in the Metrics list: its label, and when two metrics share a label, the semantic view
 * it comes from after it, "total net sales (ERP_VIEW)" and "total net sales (COPY_VIEW)" (run 27, gap 5: the list showed
 * "total net sales" twice). Its model stands in when no view is known. Every metric keeps its own line.
 */
export function metricChoiceLabels(metrics: ReadonlyArray<MetricChoice>): Map<string, string> {
  const base = (metric: MetricChoice) => metric.label?.trim() || metric.name;
  const count = (labels: string[]) => labels.reduce((seen, label) => seen.set(label.toLowerCase(), (seen.get(label.toLowerCase()) ?? 0) + 1), new Map<string, number>());
  const first = metrics.map(base);
  const firstCount = count(first);
  const second = metrics.map((metric, index) => {
    if ((firstCount.get(first[index]!.toLowerCase()) ?? 0) < 2) return first[index]!;
    const origin = semanticViewOf(metric) ?? metric.cube?.trim();
    return origin ? `${first[index]} (${origin})` : first[index]!;
  });
  // Two with the same label from the same view: the metric's own name tells them apart.
  const secondCount = count(second);
  return new Map(metrics.map((metric, index) => [
    metric.name,
    (secondCount.get(second[index]!.toLowerCase()) ?? 0) > 1 && second[index] !== metric.name ? `${second[index]} · ${metric.name}` : second[index]!,
  ]));
}

/** The values a person typed, one per comma: "EMEA, APAC" is two values; blanks are dropped. */
export function filterValuesFromText(text: string): string[] {
  return [...new Set(text.split(',').map((value) => value.trim()).filter(Boolean))];
}

/** A filter from its field, "is" or "is not", and the typed values: one value is `eq`, more are `in`. */
export function analysisFilter(field: string, negative: boolean, values: string[]): AnalysisCellFilter {
  return { field, op: values.length > 1 ? (negative ? 'not_in' : 'in') : (negative ? 'neq' : 'eq'), values };
}

export const isNegativeFilter = (filter: AnalysisCellFilter) => filter.op === 'neq' || filter.op === 'not_in';

export function isAnalysisCellType(type: string): type is 'breakdown' | 'forecast' {
  return type === 'breakdown' || type === 'forecast';
}

/** A source as one select value: `cell:<name>`, `saved:<name>`, `metric:<name>`. */
export function sourceKey(source: AnalysisCellSource | undefined): string {
  if (!source) return '';
  if (source.kind === 'cell') return `cell:${source.cellName}`;
  if (source.kind === 'saved_query') return `saved:${source.name}`;
  return `metric:${source.name}`;
}

export function sourceFromKey(key: string): AnalysisCellSource | undefined {
  const at = key.indexOf(':');
  if (at < 0) return undefined;
  const kind = key.slice(0, at);
  const name = key.slice(at + 1);
  if (!name) return undefined;
  if (kind === 'cell') return { kind: 'cell', cellName: name };
  if (kind === 'saved') return { kind: 'saved_query', name };
  if (kind === 'metric') return { kind: 'metric', name };
  return undefined;
}

/** The SQL and DQL cells above this one that have a name and a query: the "cell above" sources. */
export function sourceCellsAbove(cells: Cell[], index: number): Cell[] {
  return cells.slice(0, index).filter((cell) => (cell.type === 'sql' || cell.type === 'dql') && Boolean(cell.name?.trim()) && Boolean(cell.content.trim()));
}

/** The cell above as the server reads it, and whether the AI wrote it (that sets AI-generated). */
export function sourceCellPayload(cell: Cell): { name: string; type: 'sql' | 'dql'; content: string; aiWritten?: boolean } {
  const aiWritten = Boolean(cell.correctionProvenance) || cell.dqlArtifact?.trustState === 'review_required';
  return { name: cell.name!, type: cell.type as 'sql' | 'dql', content: cell.content, ...(aiWritten ? { aiWritten: true } : {}) };
}

/** What the cell still needs before it can run, in plain words (the server checks the same). */
export function analysisCellProblems(kind: 'breakdown' | 'forecast', config: AnalysisCellConfig | undefined): string[] {
  const problems: string[] = [];
  if (!config?.source) problems.push('Choose where the numbers come from.');
  if (config?.source && config.source.kind !== 'metric' && !config.measure) problems.push('Choose what to measure.');
  if (!config?.timeField) problems.push('Choose the date field.');
  if (!config?.grain) problems.push(kind === 'breakdown' ? 'Choose the period length.' : 'Choose the period to forecast by.');
  if (kind === 'breakdown' && !config?.dimensions?.length) problems.push('Choose at least one field to split the change by.');
  return problems;
}

const numberOf = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
};

/** A breakdown figure as text: grouped, at most two decimals; a rate as a percent. */
export function analysisFigure(value: unknown, rate = false): string {
  const number = numberOf(value);
  if (number === undefined) return '—';
  if (rate) return `${formatNumber(number * 100, { maxDecimals: 2 })}%`;
  return formatNumber(number, { maxDecimals: Number.isInteger(number) ? 0 : Math.abs(number) >= 1 ? 2 : 4 });
}

/** A signed change: "+1,234.5", "−0.4 points" for a rate. */
export function analysisChange(value: unknown, rate = false): string {
  const number = numberOf(value);
  if (number === undefined) return '—';
  const sign = number > 0 ? '+' : number < 0 ? '−' : '';
  if (rate) return `${sign}${formatNumber(Math.abs(number) * 100, { maxDecimals: 2 })} pts`;
  return `${sign}${analysisFigure(Math.abs(number))}`;
}

/** A part of the change, 0..1, as a signed percent. */
export function analysisShare(value: unknown): string {
  const number = numberOf(value);
  if (number === undefined) return '—';
  return `${number < 0 ? '−' : ''}${formatNumber(Math.abs(number) * 100, { maxDecimals: 1 })}%`;
}

/** A cell of an intermediate table, as text. */
export function statementCellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Rows of an intermediate table shown before "Show all". */
export const STATEMENT_ROWS_SHOWN = 20;
