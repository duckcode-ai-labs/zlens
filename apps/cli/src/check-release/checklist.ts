import type { Comparison } from '../report-match/compare.js';
import { keyWords, shownValue } from '../report-match/compare.js';
import { parseNumberCell } from '../report-match/read-export.js';
import type { CompareOutcome } from '../report-match/run.js';
import { precisionPhrase } from './certificate.js';
import { formNotes, TOOL_WORDS, type ExportForm } from './form.js';
import type { CheckRunExport, ExportColumns } from './store.js';

/**
 * The checklist (check release, item 4): one row per tile, in three states.
 * - Matches: every value compared agrees, at the precision the export prints.
 * - Differs: with the largest difference, row, column, both values and the gap.
 * - Not checked: no export, could not be compared, not proven, or the SQL
 *   changed after it was compared; each says why.
 * The checklist reads this check's newest comparison per tile. Certifying reads
 * the comparison in effect for the saved query, as every receipt does.
 */

export type ChecklistState = 'matches' | 'differs' | 'not-checked';

export interface LargestDifference {
  row: string;
  column: string;
  old: string;
  zlens: number | null;
  /** ZLens's value less the export's, when both are numbers. */
  gap?: number;
  words: string;
}

export interface ChecklistRow {
  name: string;
  path: string;
  status: 'certified' | 'draft' | 'missing';
  state: ChecklistState;
  why: string;
  largest?: LargestDifference;
  /** How exactly it was compared, as the certificate says it. */
  precision?: string;
  exportFile?: string;
  comparedAt?: string;
  form?: ExportForm;
  /** Counts the comparison made: values compared and equal, rows found. */
  counts?: { values: number; equal: number; rows: number; rowsInFile: number };
  /** What the comparison suggests the person pair or name as the key, to compare again. */
  suggested?: ExportColumns;
  /** What the person paired or named as the key for the export compared. */
  columns?: ExportColumns;
  notes: string[];
}

/**
 * The comparison speaks to the command line (`map it with --map "A=b"`); the check's screen has its own way:
 * the file's Columns, or comparing again with what is suggested.
 */
export function screenWords(text: string): string {
  return text
    .replace(/:? ?[Mm]ap it with --map "[^"]*"\.?/g, ': pair them and compare again.')
    .replace(/Say which: --map "[^"]*", or --key "[^"]*"\.?/g, 'Pair it with a column of the tile, or name it as the key, under the file\'s Columns.')
    .replace(/Add that field to the view, or compare a saved query at that grain\.?/g, 'Add that field to the view and export again, or name the column that tells the rows apart as the key, under the file\'s Columns.')
    .replace(/,? or (?:compare|name) a saved query (?:at that grain|with --query)\.?/g, '.')
    .replace(/ ?Map one with --map "[^"]*"(?:, or name a saved query with --query)?\.?/g, ' Pair one with a column of the tile under the file\'s Columns.')
    .replace(/--map "([^"]*)"/g, '$1 under the file\'s Columns')
    .replace(/--key "([^"]*)"/g, '$1 as the key')
    .replace(/\.\./g, '.');
}

/** The suggestion in words, as the button that accepts it says it. */
export function suggestionWords(suggested: ExportColumns): string {
  const pairs = Object.entries(suggested.map ?? {}).map(([header, column]) => `${header} as ${column}`);
  const keys = (suggested.keys ?? []).map((key) => `${key} as the key`);
  return [...pairs, ...keys].join(', ');
}

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

function numberOf(cell: string): number | null {
  const printed = parseNumberCell(cell);
  if (printed) return printed.value;
  const plain = Number(cell);
  return cell.trim() !== '' && Number.isFinite(plain) ? plain : null;
}

const gapWords = (gap: number, old: number) => {
  const size = Math.abs(gap).toLocaleString('en-US', { maximumFractionDigits: 6 });
  const share = old !== 0 ? ` (${(Math.abs(gap / old) * 100).toLocaleString('en-US', { maximumFractionDigits: 1 })}%)` : '';
  return `ZLens is ${size} ${gap > 0 ? 'higher' : 'lower'}${share}`;
};

/** The difference to show first: the largest gap between two numbers, else the first difference found. */
export function largestDifference(comparison: Pick<Comparison, 'differences' | 'onlyInFile' | 'onlyInZLens'>): LargestDifference | undefined {
  let best: LargestDifference | undefined;
  for (const item of comparison.differences) {
    const old = numberOf(item.old);
    const gap = old !== null && item.zlens !== null ? item.zlens - old : undefined;
    const candidate: LargestDifference = {
      row: keyWords(item.key),
      column: item.column,
      old: item.old,
      zlens: item.zlens,
      ...(gap !== undefined ? { gap } : {}),
      words: `${keyWords(item.key)}, ${item.column}: the export says ${shownValue(item.old)}, ZLens ${shownValue(item.zlens)}${gap !== undefined ? `; ${gapWords(gap, old!)}` : item.kind === 'empty-vs-zero' ? ' (empty against 0)' : ''}.`,
    };
    if (!best || (candidate.gap !== undefined && (best.gap === undefined || Math.abs(candidate.gap) > Math.abs(best.gap)))) best = candidate;
  }
  if (best) return best;
  const onlyFile = comparison.onlyInFile.length;
  const onlyZLens = comparison.onlyInZLens.length;
  if (onlyFile || onlyZLens) {
    const sample = (onlyFile ? comparison.onlyInFile : comparison.onlyInZLens)[0]!;
    return {
      row: keyWords(sample),
      column: '',
      old: '',
      zlens: null,
      words: [
        onlyFile ? `${plural(onlyFile, 'row')} only in the export (first ${keyWords(comparison.onlyInFile[0]!)})` : '',
        onlyZLens ? `${plural(onlyZLens, 'row')} only in ZLens (first ${keyWords(comparison.onlyInZLens[0]!)})` : '',
      ].filter(Boolean).join('; ') + '.',
    };
  }
  return undefined;
}

export interface ChecklistInput {
  name: string;
  path: string;
  status: 'certified' | 'draft' | 'missing';
  /** The tile's source now, fingerprinted as the check stores it; undefined when the file is gone. */
  sourceNow?: string;
  latest?: CheckRunExport;
  /** That export's comparison, from the person's detail; null when it is no longer kept. */
  detail?: CompareOutcome | null;
}

export function checklistRow(input: ChecklistInput): ChecklistRow {
  const base = { name: input.name, path: input.path, status: input.status, notes: [] as string[] };
  if (input.status === 'missing') return { ...base, state: 'not-checked', why: 'Its saved query is no longer in the project.' };
  const latest = input.latest;
  if (!latest) return { ...base, state: 'not-checked', why: 'No export was compared with it.' };
  const shared = {
    ...base,
    exportFile: latest.fileName,
    comparedAt: latest.at,
    ...(latest.form ? { form: latest.form } : {}),
    ...(latest.suggested ? { suggested: latest.suggested } : {}),
    ...(latest.columns ? { columns: latest.columns } : {}),
    notes: latest.form ? formNotes(latest.form) : [],
  };
  const suggestion = latest.suggested ? ` Compare again with ${suggestionWords(latest.suggested)}.` : '';
  if (latest.stopped || !latest.verdict) return { ...shared, state: 'not-checked', why: `${latest.fileName} could not be compared: ${screenWords(latest.stopped ?? 'no result was kept.')}${suggestion}` };
  // A certified tile was checked again when it was certified; its own edit check is the receipt's.
  if (input.status !== 'certified' && input.sourceNow !== undefined && latest.tileSourceSha256 && input.sourceNow !== latest.tileSourceSha256) {
    return { ...shared, state: 'not-checked', why: `Its SQL changed after it was compared with ${latest.fileName}. Compare it again.` };
  }
  const comparison = input.detail?.comparison;
  const counts = comparison ? { values: comparison.values.compared, equal: comparison.values.equal, rows: comparison.rows.inBoth, rowsInFile: comparison.rows.inFile } : undefined;
  const precision = comparison ? Array.from(new Set(comparison.numbers.map((number) => number.precision))).join('; ') : undefined;
  const howExact = precision ? precisionPhrase(precision) : undefined;
  const tool = latest.form ? TOOL_WORDS[latest.form.tool].tool : 'the old report';
  const extra = { ...(counts ? { counts } : {}), ...(precision ? { precision } : {}) };
  const notes = [...shared.notes, ...(comparison?.notes ?? [])];
  if (latest.form?.tool === 'tableau' && howExact?.startsWith('to the displayed precision')) {
    notes.unshift(`Tableau rounds an export to the display format, so the values were compared ${howExact}.`);
  }
  if (latest.verdict === 'matches') {
    const said = counts ? `${plural(counts.values, 'value')} in ${plural(counts.rows, 'row')} match${counts.values === 1 ? 'es' : ''} the ${tool} export` : `It matches the ${tool} export`;
    return { ...shared, ...extra, notes, state: 'matches', why: `${said}${howExact ? `, ${howExact}` : ''}.` };
  }
  if (latest.verdict === 'differs') {
    const largest = comparison ? largestDifference(comparison) : undefined;
    const differing = counts ? counts.values - counts.equal : 0;
    const said = counts && differing > 0 ? `${plural(differing, 'value')} of ${counts.values} differ${differing === 1 ? 's' : ''}` : 'The rows differ';
    const reasons = comparison?.reasons ?? [];
    return {
      ...shared,
      ...extra,
      notes: [...reasons.map((reason) => `Possible reason: ${reason}`), ...notes],
      state: 'differs',
      why: `${said} from the ${tool} export.${largest ? ` Largest: ${largest.words}` : ''}`,
      ...(largest ? { largest } : {}),
    };
  }
  const missing = comparison?.missing ?? [];
  return { ...shared, ...extra, notes, state: 'not-checked', why: `Not proven against the ${tool} export: ${screenWords(missing[0] ?? 'nothing could be compared.')}` };
}

export function checklistCounts(rows: ChecklistRow[]): { matches: number; differs: number; notChecked: number; certified: number } {
  return {
    matches: rows.filter((row) => row.state === 'matches').length,
    differs: rows.filter((row) => row.state === 'differs').length,
    notChecked: rows.filter((row) => row.state === 'not-checked').length,
    certified: rows.filter((row) => row.status === 'certified').length,
  };
}
