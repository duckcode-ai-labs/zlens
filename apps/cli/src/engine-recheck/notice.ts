/**
 * WHAT A PERSON IS TOLD ABOUT AN ENGINE CHANGE (AW2 part F). One line on Ask, Apps and Home while a change waits:
 * "This Athena workgroup now runs on the DuckDB engine. 12 certified blocks were last checked on engine v3.
 * [Re-check them]", saying how many blocks a re-check will run (each runs once on the warehouse). It stays until they
 * are re-checked or it is dismissed. Certified blocks keep their badge (decision D5) with a note: "Not yet checked on
 * the DuckDB engine" until re-checked; a block whose result or tests differ there is flagged for its owner. Nothing
 * is demoted. (The Home "What changed" list is the app for Snowflake only and is not used.)
 */
import type { SqlEngineState } from './engine-state.js';

/** "the DuckDB engine" or "engine v3". */
export function engineName(engine: string): string {
  return engine === 'duckdb' ? 'the DuckDB engine' : 'engine v3';
}

export interface CertifiedBlockRef {
  name: string;
  path?: string;
  owner?: string;
  /** When it was certified (its receipt), to tell a block certified on the new engine. */
  certifiedAt?: string;
}

export interface BlockEngineNote {
  connection: string;
  /** `unchecked`: not yet checked on the new engine; `differs`: its result or tests differ there. */
  state: 'unchecked' | 'differs';
  engine: string;
  text: string;
  /** The re-check's own line, for a block that differs. */
  detail?: string;
}

export interface EngineChangeNotice {
  connection: string;
  from: string;
  to: string;
  at: string;
  /** The certified blocks a re-check will run. */
  blocks: string[];
  text: string;
  action: string;
}

function after(left: string | undefined, right: string): boolean {
  return Boolean(left) && Date.parse(left!) > Date.parse(right);
}

/** The note each certified block on `connection` carries, by block name; none for a block that needs none. */
export function blockEngineNotes(state: SqlEngineState, connection: string, blocks: CertifiedBlockRef[]): Record<string, BlockEngineNote> {
  const entry = state.connections[connection];
  const notes: Record<string, BlockEngineNote> = {};
  if (!entry) return notes;
  const outcomes = entry.recheck?.engine === entry.engine ? entry.recheck.blocks : {};
  for (const block of blocks) {
    const outcome = Object.prototype.hasOwnProperty.call(outcomes, block.name) ? outcomes[block.name] : undefined;
    if (outcome && (outcome.status === 'differs' || outcome.status === 'tests_failed')) {
      // Certified again after the re-check: its owner dealt with it.
      if (after(block.certifiedAt, outcome.at)) continue;
      notes[block.name] = {
        connection,
        state: 'differs',
        engine: entry.engine,
        text: `${outcome.status === 'differs' ? 'Differs' : 'Its tests fail'} on ${engineName(entry.engine)}: needs its owner${block.owner ? ` (${block.owner})` : ''}.`,
        detail: outcome.message,
      };
      continue;
    }
    if (!entry.change) continue;
    if (outcome && outcome.status !== 'could_not_run') continue;
    // Certified on the new engine, after the change.
    if (after(block.certifiedAt, entry.change.at)) continue;
    notes[block.name] = {
      connection,
      state: 'unchecked',
      engine: entry.engine,
      text: `Not yet checked on ${engineName(entry.engine)}.`,
    };
  }
  return notes;
}

/** The notice for each connection whose change still has certified blocks to re-check and was not dismissed. */
export function engineChangeNotices(state: SqlEngineState, blocksFor: (connection: string) => CertifiedBlockRef[]): EngineChangeNotice[] {
  const notices: EngineChangeNotice[] = [];
  for (const [connection, entry] of Object.entries(state.connections)) {
    if (!entry.change || entry.change.dismissedAt) continue;
    const notes = blockEngineNotes(state, connection, blocksFor(connection));
    const pending = Object.entries(notes).filter(([, note]) => note.state === 'unchecked').map(([name]) => name);
    if (pending.length === 0) continue;
    const count = pending.length;
    notices.push({
      connection,
      from: entry.change.from,
      to: entry.change.to,
      at: entry.change.at,
      blocks: pending,
      text: `This Athena workgroup now runs on ${engineName(entry.change.to)}. ${count} certified block${count === 1 ? ' was' : 's were'} last checked on ${engineName(entry.change.from)}.`,
      action: 'Re-check them',
    });
  }
  return notices;
}
