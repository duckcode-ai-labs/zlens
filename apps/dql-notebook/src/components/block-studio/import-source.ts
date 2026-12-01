import type { BlockStudioImportCandidate, BlockStudioImportSession } from '../../store/types';

export type ImportSourceMode = 'path' | 'paste' | 'upload';

const MODE_WORDS: Record<ImportSourceMode, string> = {
  paste: 'Pasted SQL',
  upload: 'Uploaded files',
  path: 'Local path',
};

/** Older imports kept a count ("1 uploaded file(s)") where they now keep the files' names. */
const COUNTED_UPLOAD = /^\d+ uploaded file\(s\)$/i;

/** The files an import read, by name: `net-revenue-by-nation-1997.pbix#Page 1/Total` is `net-revenue-by-nation-1997.pbix`. */
function fileNames(paths: readonly string[]): string {
  const names = Array.from(new Set(paths.map((path) => path.split('#')[0]!.split('/').filter(Boolean).pop() ?? '').filter(Boolean)));
  if (names.length === 0) return '';
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
}

/**
 * What an import read, in one line: "Uploaded files · net-revenue-by-nation-1997.pbix". A session reopened from
 * Import history says how it was made (its own `inputMode`), not whichever source the form was left on: an
 * uploaded .pbix read "Pasted SQL" (run 2, bug 14).
 */
export function importSourceSummary(input: {
  session: Pick<BlockStudioImportSession, 'inputMode' | 'inputPath' | 'sourceFiles'> | null;
  /** The form's source, for an import not yet made. */
  mode: ImportSourceMode;
  uploadCount?: number;
  path?: string;
}): { kind: string; detail: string; text: string } {
  const { session } = input;
  const mode: ImportSourceMode = session ? session.inputMode ?? (/^pasted sql$/i.test(session.inputPath) ? 'paste' : 'path') : input.mode;
  const kind = MODE_WORDS[mode];
  let detail: string;
  if (!session) {
    detail = mode === 'paste' ? 'pasted.sql' : mode === 'upload' ? `${input.uploadCount ?? 0} file(s)` : input.path?.trim() || './queries';
  } else if (mode === 'paste') {
    detail = '';
  } else if (mode === 'upload' && COUNTED_UPLOAD.test(session.inputPath.trim())) {
    detail = fileNames(session.sourceFiles ?? []) || session.inputPath;
  } else {
    detail = session.inputPath;
  }
  return { kind, detail, text: detail ? `${kind} · ${detail}` : kind };
}

/** A draft's warnings: what the import noticed in its SQL and what it changed or could not do. */
export function importCandidateWarnings(candidate: Pick<BlockStudioImportCandidate, 'warnings' | 'lineage'>): string[] {
  return candidate.warnings ?? candidate.lineage.warnings ?? [];
}

/**
 * The words on a draft's warnings badge and its tooltip: how many, then each one, so "2 warnings" never stands
 * alone (run 2, bug 3).
 */
export function importWarningsBadge(warnings: readonly string[]): { label: string; title: string } | null {
  if (warnings.length === 0) return null;
  const label = `${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}`;
  return { label, title: `${label}, listed under Review details:\n${warnings.map((warning) => `- ${warning}`).join('\n')}` };
}
