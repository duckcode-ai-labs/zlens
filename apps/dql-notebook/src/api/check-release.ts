import { api, requestJson, requestLong } from './client';

/**
 * The check release in the ZLens app for Snowflake: a moved report's tiles compared with the old report's exports,
 * the matches certified, the tiles opened as a page. The server's API is apps/cli/src/check-release/routes.ts; it
 * answers only where the launch check says `checkRelease`.
 */
export type CheckTool = 'tableau' | 'powerbi';
export type ChecklistState = 'matches' | 'differs' | 'not-checked';

export interface ExportForm {
  tool: CheckTool;
  sheet: string;
  signedInAs: string;
  filters: string;
  parameters?: string;
  exportedAt: string;
  refreshedAt?: string;
  tileAppliesFilters?: boolean;
}

/** Export columns paired with the tile's (`map`) or named as the key (`keys`), for one file. */
export interface ExportColumns {
  map?: Record<string, string>;
  keys?: string[];
}

export interface ChecklistRow {
  name: string;
  path: string;
  status: 'certified' | 'draft' | 'missing';
  state: ChecklistState;
  why: string;
  largest?: { row: string; column: string; old: string; zlens: number | null; gap?: number; words: string };
  precision?: string;
  exportFile?: string;
  comparedAt?: string;
  form?: ExportForm;
  counts?: { values: number; equal: number; rows: number; rowsInFile: number };
  /** A pairing or key the comparison suggests: comparing again with it is the person's call. */
  suggested?: ExportColumns;
  /** What was paired or named as the key for the export compared. */
  columns?: ExportColumns;
  notes: string[];
}

export interface CheckSummary {
  id: string;
  report: string;
  tool: CheckTool;
  createdAt: string;
  tiles: number;
  exports: number;
  page?: { appId: string; dashboardId: string; builtAt: string };
}

export interface CheckChecklist extends Omit<CheckSummary, 'tiles' | 'exports'> {
  tiles: number;
  exports: number;
  rows: ChecklistRow[];
  counts: { matches: number; differs: number; notChecked: number; certified: number };
  unmatched: Array<{ fileName: string; at: string; why: string }>;
}

export interface CompareResult {
  fileName: string;
  tileName?: string;
  matchedBy?: 'sheet' | 'file name';
  verdict?: 'matches' | 'differs' | 'not-proven';
  stopped?: string;
  suggested?: ExportColumns;
}

/** One export as the compare route takes it: the file, its form, and any columns paired or named as the key. */
export type ExportToCompare = UploadedFile & { form: ExportForm } & ExportColumns;

export type CertifyOutcome =
  | { name: string; path: string; outcome: 'certified' | 'already certified' }
  | { name: string; path: string; outcome: 'skipped'; why: string }
  | { name: string; path: string; outcome: 'refused'; why: string; blockers?: string[] };

export interface ReadinessReport {
  readAt: string;
  files: Array<{ file: string; tool: CheckTool; queries: number; calculations: number; worksheets: Array<{ name: string; kind: 'worksheet' | 'dashboard' | 'page'; marks: string[] }>; dataSources: Array<{ name: string; database?: string }> }>;
  counts: { files: number; worksheets: number; dashboards: number; queries: number; calculations: number; becomeMetricDrafts: number; leftOut: number; advanced: number; rowRules: number; tablesWithoutSql: number };
  leftOut: Array<{ file: string; name: string; kind: string; reason: string }>;
  rowRules: Array<{ name: string; formula: string }>;
  databases: Array<{ database: string; files: number; connects: 'yes' | 'no' | 'check'; note: string }>;
  notRead: Array<{ file: string; reason: string }>;
}

export interface UploadedFile {
  name: string;
  base64: string;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

/** A file as the server takes it. */
export async function fileAsUpload(file: File): Promise<UploadedFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return { name: file.name, base64: btoa(binary) };
}

export const checkReleaseApi = {
  list: () => requestJson<{ runs: CheckSummary[] }>('/api/check-release/runs'),
  get: (id: string) => requestJson<{ run: CheckChecklist }>(`/api/check-release/runs/${encodeURIComponent(id)}`),

  /** Paste the tiles (one `-- name:` line each), save them as drafts, and start a check of them. */
  async start(input: { report: string; tool: CheckTool; sql: string; domain?: string; owner?: string }): Promise<{ run: CheckChecklist; errors: Array<{ candidateId: string; error: string }> }> {
    const session = await api.createBlockStudioImport({
      inputMode: 'paste',
      sourceKind: 'raw-sql',
      sources: [{ path: `${input.report.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'report'}.sql`, content: input.sql }],
      ...(input.domain?.trim() ? { domain: input.domain.trim() } : {}),
      ...(input.owner?.trim() ? { owner: input.owner.trim() } : {}),
    });
    const saved = await api.saveAllBlockStudioImportCandidates(session.id);
    // A tile whose saved query already exists (a second check of the same report) is not an error here: the server
    // reuses it when its SQL is the pasted SQL, and says why when it is not.
    const errors = saved.errors.filter((item) => item.error !== 'BLOCK_EXISTS');
    if (!saved.saved.length && errors.length === saved.errors.length) {
      throw new Error(errors[0]?.error ?? 'No tile was saved. Put a -- name: line above each statement.');
    }
    const created = await requestJson<{ run: CheckChecklist; reused?: string[]; leftOut?: Array<{ name: string; why: string }> }>(
      '/api/check-release/runs', post({ report: input.report, tool: input.tool, importId: session.id, tiles: saved.saved }));
    const notes = [
      ...(created.reused?.length ? [`Already saved with the same SQL, so reused: ${created.reused.join(', ')}.`] : []),
      ...(created.leftOut ?? []).map((item) => item.why),
      ...errors.map((item) => item.error),
    ];
    return { run: created.run, notes };
  },

  compare: (id: string, files: ExportToCompare[]) =>
    requestLong<{ results: CompareResult[]; run: CheckChecklist }>(`/api/check-release/runs/${encodeURIComponent(id)}/compare`, post({ files })),

  certifyMatches: (id: string, paths?: string[]) =>
    requestLong<{ results: CertifyOutcome[]; counts: { certified: number; alreadyCertified: number; skipped: number; refused: number }; run: CheckChecklist }>(
      `/api/check-release/runs/${encodeURIComponent(id)}/certify`, post(paths ? { paths } : {})),

  buildPage: (id: string) =>
    requestLong<{ page: { ok: true; appId: string; dashboardId: string; name: string; tiles: number; drafts: number }; run: CheckChecklist }>(
      `/api/check-release/runs/${encodeURIComponent(id)}/page`, post({})),

  readiness: (files: UploadedFile[]) => requestLong<{ readiness: ReadinessReport }>('/api/check-release/readiness', post({ files })),
};
