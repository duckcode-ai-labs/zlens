/**
 * AN ATHENA WORKGROUP'S ENGINE CHANGE, AS THE BROWSER READS IT (AW2 part F). The server keeps the engine each
 * connection last ran on; when a workgroup moves between engine v3 and the DuckDB engine, Ask, Home and Apps show
 * one line with "Re-check them", and each certified block keeps its badge with a note until it is re-checked.
 */

export interface EngineChangeNoticeView {
  connection: string;
  from: string;
  to: string;
  at: string;
  /** The certified blocks a re-check will run. */
  blocks: string[];
  text: string;
  action: string;
}

export interface BlockEngineNoteView {
  connection: string;
  /** `unchecked`: not yet checked on the new engine; `differs`: its result or tests differ there. */
  state: 'unchecked' | 'differs';
  engine: string;
  text: string;
  detail?: string;
}

export interface EngineChangesView {
  notices: EngineChangeNoticeView[];
  /** By block name. */
  blocks: Record<string, BlockEngineNoteView>;
}

export type EngineRecheckStatus = 'matches' | 'differs' | 'tests_failed' | 'no_earlier_result' | 'could_not_run';

export interface EngineRecheckLine {
  block: string;
  path?: string;
  status: EngineRecheckStatus;
  text: string;
}

export interface EngineRecheckOutcome {
  connection: string;
  engine?: string;
  lines: EngineRecheckLine[];
  summary: string;
}

export const NO_ENGINE_CHANGES: EngineChangesView = { notices: [], blocks: {} };

const STATUSES = new Set<EngineRecheckStatus>(['matches', 'differs', 'tests_failed', 'no_earlier_result', 'could_not_run']);

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** The server's answer, keeping only well-formed notices and notes. */
export function readEngineChanges(raw: unknown): EngineChangesView {
  if (!raw || typeof raw !== 'object') return NO_ENGINE_CHANGES;
  const value = raw as { notices?: unknown; blocks?: unknown };
  const notices: EngineChangeNoticeView[] = [];
  for (const item of Array.isArray(value.notices) ? value.notices : []) {
    const notice = item as Record<string, unknown> | null;
    if (!notice || !text(notice.connection) || !text(notice.from) || !text(notice.to) || !text(notice.text) || !Array.isArray(notice.blocks)) continue;
    notices.push({
      connection: String(notice.connection),
      from: String(notice.from),
      to: String(notice.to),
      at: text(notice.at) ?? '',
      blocks: notice.blocks.filter((block): block is string => typeof block === 'string'),
      text: String(notice.text),
      action: text(notice.action) ?? 'Re-check them',
    });
  }
  const blocks: Record<string, BlockEngineNoteView> = {};
  if (value.blocks && typeof value.blocks === 'object' && !Array.isArray(value.blocks)) {
    for (const [name, item] of Object.entries(value.blocks as Record<string, unknown>)) {
      const note = item as Record<string, unknown> | null;
      if (!note || (note.state !== 'unchecked' && note.state !== 'differs') || !text(note.text)) continue;
      blocks[name] = {
        connection: text(note.connection) ?? '',
        state: note.state,
        engine: text(note.engine) ?? '',
        text: String(note.text),
        ...(text(note.detail) ? { detail: String(note.detail) } : {}),
      };
    }
  }
  return { notices, blocks };
}

/** A re-check's answer: one line per block and the count. */
export function readEngineRecheck(raw: unknown): EngineRecheckOutcome {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const lines: EngineRecheckLine[] = [];
  for (const item of Array.isArray(value.lines) ? value.lines : []) {
    const line = item as Record<string, unknown> | null;
    if (!line || !text(line.block) || !STATUSES.has(line.status as EngineRecheckStatus) || !text(line.text)) continue;
    lines.push({ block: String(line.block), ...(text(line.path) ? { path: String(line.path) } : {}), status: line.status as EngineRecheckStatus, text: String(line.text) });
  }
  return {
    connection: text(value.connection) ?? '',
    ...(text(value.engine) ? { engine: String(value.engine) } : {}),
    lines,
    summary: text(value.summary) ?? '',
  };
}

/** "Re-check 2 blocks": the button, saying how many blocks run (each once, on the warehouse). */
export function recheckButtonLabel(notice: Pick<EngineChangeNoticeView, 'blocks' | 'action'>): string {
  const count = notice.blocks.length;
  return `${notice.action} (${count} block${count === 1 ? '' : 's'})`;
}
