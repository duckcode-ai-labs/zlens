/**
 * The short form that goes with each export (check release, item 2). An export
 * holds the old report's numbers and almost nothing about how they were made:
 * a Tableau crosstab carries no filter line, and neither tool says who was
 * signed in or when the data was last refreshed. The person says it once per
 * file, and it is kept with the comparison, so a certificate can say "as this
 * identity, on this date".
 */

export type CheckTool = 'tableau' | 'powerbi';

export interface ExportForm {
  tool: CheckTool;
  /** The worksheet (Tableau) or visual (Power BI) the file was exported from. */
  sheet: string;
  /** Who was signed in to Tableau or Power BI when exporting: the numbers are what that person saw. */
  signedInAs: string;
  /** The filters as they were on screen, in the person's words; `none` when there were none. */
  filters: string;
  /** The parameters, slicers or custom view on screen, if any. */
  parameters?: string;
  /** When the file was exported, as the person gives it: `2026-12-04` or `2026-12-04T14:05`. */
  exportedAt: string;
  /** When the extract (Tableau) or the dataset (Power BI) was last refreshed, if it was one. */
  refreshedAt?: string;
  /** The person says the tile's SQL applies the filters above (needed when the export itself shows filter lines). */
  tileAppliesFilters?: boolean;
}

export const TOOL_WORDS: Record<CheckTool, { tool: string; sheet: string; refresh: string }> = {
  tableau: { tool: 'Tableau', sheet: 'worksheet', refresh: 'extract' },
  powerbi: { tool: 'Power BI', sheet: 'visual', refresh: 'dataset' },
};

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_TEXT = 2_000;
/** A clock a little ahead of the server's is not a mistake. */
const FUTURE_SLACK_MS = 36 * 3_600_000;

/** A date or date and time as the form takes it, as milliseconds; null when it is not one. */
export function formMoment(text: string | undefined): number | null {
  const match = DATE_TIME.exec((text ?? '').trim());
  if (!match) return null;
  const [, year, month, day, hour = '00', minute = '00', second = '00', zone] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}${zone ? (zone === 'Z' ? 'Z' : zone.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : 'Z'}`;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  // `2026-02-31` parses as 3 March in some engines: the day must be the one written.
  return new Date(Date.parse(`${year}-${month}-${day}T00:00:00Z`)).getUTCDate() === Number(day) ? at : null;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The form, read from a request. Every problem is said, so the person can fix
 * the file's form in one go; a form with problems is not compared.
 */
export function readExportForm(raw: unknown, now: Date = new Date()): { form?: ExportForm; problems: string[] } {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const tool = input.tool === 'tableau' || input.tool === 'powerbi' ? input.tool : undefined;
  if (!tool) problems.push('Say which tool the file came from: Tableau or Power BI.');
  const words = TOOL_WORDS[tool ?? 'tableau'];
  const sheet = text(input.sheet);
  if (!sheet) problems.push(`Name the ${words.sheet} the file was exported from.`);
  const signedInAs = text(input.signedInAs);
  if (!signedInAs) problems.push(`Say who was signed in to ${tool ? words.tool : 'the tool'} when exporting: the numbers are what that person saw.`);
  const filters = text(input.filters);
  if (!filters) problems.push('Write the filters as they were on screen, or none.');
  const parameters = text(input.parameters);
  const exportedAt = text(input.exportedAt);
  const exported = formMoment(exportedAt);
  if (!exportedAt) problems.push('Say when the file was exported.');
  else if (exported === null) problems.push(`"${exportedAt}" is not a date. Write it as 2026-12-04, or 2026-12-04T14:05.`);
  else if (exported > now.getTime() + FUTURE_SLACK_MS) problems.push(`The export time ${exportedAt} is in the future.`);
  const refreshedAt = text(input.refreshedAt);
  if (refreshedAt && formMoment(refreshedAt) === null) problems.push(`"${refreshedAt}" is not a date. Write it as 2026-12-04, or 2026-12-04T14:05, or leave it empty.`);
  for (const [name, value] of [['sheet', sheet], ['signed-in user', signedInAs], ['filters', filters], ['parameters', parameters]] as const) {
    if (value.length > MAX_TEXT) problems.push(`The ${name} text is longer than ${MAX_TEXT} characters.`);
  }
  if (input.tileAppliesFilters !== undefined && typeof input.tileAppliesFilters !== 'boolean') problems.push('tileAppliesFilters must be true or false.');
  if (problems.length) return { problems };
  return {
    form: {
      tool: tool!,
      sheet,
      signedInAs,
      filters,
      ...(parameters ? { parameters } : {}),
      exportedAt,
      ...(refreshedAt ? { refreshedAt } : {}),
      ...(input.tileAppliesFilters === true ? { tileAppliesFilters: true } : {}),
    },
    problems: [],
  };
}

/** Whether the person said there were no filters on screen. */
export function saysNoFilters(form: Pick<ExportForm, 'filters'>): boolean {
  return /^(?:none|no filters?|no|-|n\/a)\.?$/i.test(form.filters.trim());
}

/** What the form says that can change a number, for the checklist and the comparison's notes. */
export function formNotes(form: ExportForm): string[] {
  const words = TOOL_WORDS[form.tool];
  const notes: string[] = [];
  if (form.refreshedAt) {
    const refreshed = formMoment(form.refreshedAt);
    const exported = formMoment(form.exportedAt);
    notes.push(`${words.tool}'s numbers come from a${form.tool === 'tableau' ? 'n' : ''} ${words.refresh} refreshed ${form.refreshedAt}. Rows added in Snowflake since then are not in the export, so a difference may be timing alone.`);
    if (refreshed !== null && exported !== null && refreshed > exported) notes.push(`The ${words.refresh} refresh time is after the export time: the export shows the data as it was before that refresh.`);
  }
  if (form.parameters) notes.push(`Parameters on screen when exporting: ${form.parameters}.`);
  return notes;
}
