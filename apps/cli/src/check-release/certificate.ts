import type { MatchRecord } from '../report-match/record.js';
import { saysNoFilters, TOOL_WORDS, type ExportForm } from './form.js';

/**
 * The certificate line a check-release certification adds to the receipt
 * (decision D6, check release item 9): what was compared, when the old
 * report's numbers were taken, as whom, and how exactly. It says "matches the
 * export on these cells" and nothing wider: never "equivalent", "converts" or
 * "migrates".
 *
 * A receipt is tracked in git, so the line names the identity (the brief's
 * certificate asks for it) but not the filter values on screen: those can be
 * a customer's name, and they stay with the private comparison, as a match
 * record keeps a filter's shape and never its value.
 */

export interface CertifiedMatch extends Pick<MatchRecord, 'report' | 'comparedAt' | 'precision' | 'rows' | 'values' | 'filters'> {
  exportForm: ExportForm;
  /** The export's number columns that were compared. */
  numberColumns?: string[];
}

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** How exactly the values were compared, as the certificate says it. */
export function precisionPhrase(precision: string): string {
  const parts = precision.split(/;\s*/).filter(Boolean);
  if (!parts.length || parts.every((part) => part === 'nothing compared')) return 'with nothing compared';
  if (parts.every((part) => part.startsWith('the full value'))) return 'at the full value the file holds';
  return `to the displayed precision (${parts.join('; ')})`;
}

export function certificateLine(match: CertifiedMatch): string {
  const form = match.exportForm;
  const words = TOOL_WORDS[form.tool];
  const values = match.values?.compared ?? 0;
  const rows = match.rows?.inBoth ?? 0;
  const columns = match.numberColumns?.length ? ` (${match.numberColumns.join(', ')})` : '';
  const waived = match.filters?.waived?.length ?? 0;
  return `Matches the ${words.tool} export of the ${words.sheet} ${form.sheet} on these cells: ${plural(values, 'value')} in ${plural(rows, 'row')}${columns}, `
    + `exported ${form.exportedAt}, as ${form.signedInAs}, ${precisionPhrase(match.precision)}.`
    + (saysNoFilters(form) ? ' No filters were on screen.' : ' The filters on screen are noted with the comparison.')
    + (form.refreshedAt ? ` Its ${words.refresh} was refreshed ${form.refreshedAt}.` : '')
    + (waived ? ` ${plural(waived, 'filter')} waived.` : '')
    + ` Compared ${String(match.comparedAt).slice(0, 10)}.`;
}
