import type { CheckTool, ChecklistState, ExportColumns, ExportForm } from '../../api/check-release';

/**
 * The check release's words. They say "check", "match the export on these cells" and "works with Tableau and Power
 * BI exports"; never that a report was converted, migrated or is equivalent, and no tool's name is the feature's.
 */
export const CHECK_WORDS = {
  title: 'Check a moved report',
  /** On the Apps page's button. */
  entry: 'Check a moved report',
  entryDetail: 'Compare the tiles of a report you moved to Snowflake with the old report\'s exports, certify the ones that match, and open them as a page.',
  intro: 'Bring in the new dashboard\'s SQL, compare each tile with the old report\'s export, and certify the tiles that match. Works with Tableau and Power BI exports. A match says the tile shows the export\'s numbers on those cells, for the person who exported, at the precision the export prints.',
  certifyRule: 'Certify all that match certifies only the tiles whose newest export matches and whose SQL has not changed since. Tiles that differ or were not checked stay drafts and say why.',
  pageRule: 'Each tile reads its own saved query. A certified tile says Certified; every other tile says Draft, not checked until its query matches the export and is certified. The page starts private, like any new App.',
  readinessIntro: 'Read the old Tableau workbooks (.twb, .twbx) and Power BI files (.pbix, .pbit) before you start: how many worksheets, queries and calculations they hold, which calculations do not become metric drafts and why, and which filter by who is viewing. Nothing is imported and no query runs.',
} as const;

export function toolWords(tool: CheckTool) {
  return tool === 'tableau'
    ? { tool: 'Tableau', sheet: 'worksheet', refreshTitle: 'Extract', exportHint: 'In Tableau, export each worksheet with Download → Crosstab (CSV or Excel).' }
    : { tool: 'Power BI', sheet: 'visual', refreshTitle: 'Dataset', exportHint: 'In Power BI, export each visual with More options → Export data (Summarized data, or Underlying data for a table of rows).' };
}

export function stateLabel(state: ChecklistState): string {
  return state === 'matches' ? 'Matches' : state === 'differs' ? 'Differs' : 'Not checked';
}

/** `Revenue by Region_crosstab (1).csv` names the worksheet Revenue by Region. */
export function sheetFromFileName(fileName: string): string {
  return fileName
    .replace(/\.(?:csv|tsv|txt|xlsx)$/i, '')
    .replace(/\s*\(\d+\)$/, '')
    .replace(/[\s_-]*(?:crosstab|cross tab|summary data|full data|data|export)$/i, '')
    .replace(/[_]+/g, ' ')
    .trim();
}

/** `Count of order_id = orders; Average of amount = average_order`: export column = tile column. */
export function parsePairs(text: string): Record<string, string> {
  return Object.fromEntries(text.split(/[;\n]/).map((part) => part.split('=')).filter((pair) => pair.length === 2 && pair[0]!.trim() && pair[1]!.trim()).map(([header, column]) => [header!.trim(), column!.trim()]));
}

/** `order_id, region`: the export columns that tell its rows apart. */
export function parseKeys(text: string): string[] {
  return [...new Set(text.replace(/^\s*keys?\s*:\s*/i, '').split(/[,;\n]/).map((part) => part.trim()).filter(Boolean))];
}

/** The pairing or key in words, as the button that compares again with it says it. */
export function columnsWords(columns: ExportColumns): string {
  const pairs = Object.entries(columns.map ?? {}).map(([header, column]) => `${header} as ${column}`);
  const keys = (columns.keys ?? []).map((key) => `${key} as the key`);
  return [...pairs, ...keys].join(', ');
}

/** A file the comparison cannot read, said before it is sent. */
export function exportFileProblem(fileName: string): string | null {
  return /\.(?:csv|tsv|txt|xlsx)$/i.test(fileName) ? null : `${fileName} is not an export ZLens reads: use CSV, TSV, TXT or XLSX.`;
}

/** What the form still needs, in the server's words, so the button says why it waits. */
export function formProblems(form: ExportForm): string[] {
  const words = toolWords(form.tool);
  return [
    ...(form.sheet ? [] : [`Name the ${words.sheet} each file was exported from.`]),
    ...(form.signedInAs ? [] : [`Say who was signed in to ${words.tool} when exporting: the numbers are what that person saw.`]),
    ...(form.filters ? [] : ['Write the filters as they were on screen, or none.']),
    ...(form.exportedAt ? [] : ['Say when the files were exported.']),
  ];
}
