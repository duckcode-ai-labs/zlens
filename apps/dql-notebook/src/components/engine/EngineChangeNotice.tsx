import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { AlertTriangle } from 'lucide-react';
import { api } from '../../api/client';
import { useSnowflakeApp } from '../../snowflake-app/snowflake-app-mode';
import {
  NO_ENGINE_CHANGES,
  recheckButtonLabel,
  type BlockEngineNoteView,
  type EngineChangeNoticeView,
  type EngineChangesView,
  type EngineRecheckOutcome,
} from '../../utils/engine-changes';

/**
 * AN ATHENA WORKGROUP NOW RUNS ON ANOTHER ENGINE (AW2 part F). One line on Ask (and so on Home, which opens on Ask)
 * and on Apps: "This Athena workgroup now runs on the DuckDB engine. 12 certified blocks were last checked on engine
 * v3." with "Re-check them (12 blocks)", which runs each certified block once on the new engine and shows one line
 * per block. It stays until they are re-checked or it is dismissed. Saved queries show each certified block's note
 * beside its Certified badge. Nothing shows, and nothing is asked of the server, in the app for Snowflake, and
 * nothing shows for a project whose connections never changed engine.
 */

// One reading for every notice and note on the page.
let shared: EngineChangesView = NO_ENGINE_CHANGES;
let readAt = 0;
let reading: Promise<void> | null = null;
const listeners = new Set<(value: EngineChangesView) => void>();

function publish(value: EngineChangesView): void {
  shared = value;
  readAt = Date.now();
  for (const listener of listeners) listener(value);
}

/** Reads the server's engine changes, at most once a minute unless `force`. */
export function readEngineChangesShared(force = false): Promise<void> {
  if (reading) return reading;
  if (!force && readAt && Date.now() - readAt < 60_000) return Promise.resolve();
  // Started inside a promise, so a page (or a test) without this API just shows nothing.
  reading = Promise.resolve()
    .then(() => api.getEngineChanges())
    .then(publish)
    .catch(() => { /* a missing notice must not break the page */ })
    .finally(() => { reading = null; });
  return reading;
}

/** Tests: forget the shared reading. */
export function resetEngineChangesForTests(value: EngineChangesView = NO_ENGINE_CHANGES): void {
  shared = value;
  readAt = value === NO_ENGINE_CHANGES ? 0 : Date.now();
  reading = null;
}

/** The engine changes as last read, read when first used. */
export function useEngineChanges(): EngineChangesView {
  const snowflakeApp = useSnowflakeApp();
  const [value, setValue] = useState<EngineChangesView>(shared);
  useEffect(() => {
    if (snowflakeApp) return undefined;
    listeners.add(setValue);
    setValue(shared);
    void readEngineChangesShared();
    return () => { listeners.delete(setValue); };
  }, [snowflakeApp]);
  return snowflakeApp ? NO_ENGINE_CHANGES : value;
}

const button: CSSProperties = {
  border: '1px solid var(--border-default)',
  background: 'var(--bg-2)',
  color: 'var(--text-primary)',
  borderRadius: 7,
  padding: '3px 10px',
  fontSize: 12,
  cursor: 'pointer',
};

const MARKS: Record<string, string> = { matches: '✓', differs: '✗', tests_failed: '✗', no_earlier_result: '·', could_not_run: '!' };

function NoticeLine({ notice, style }: { notice: EngineChangeNoticeView; style?: CSSProperties }): JSX.Element {
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<EngineRecheckOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recheck = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      setOutcome(await api.recheckEngine(notice.connection));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRunning(false);
    }
  }, [notice.connection]);
  const dismiss = useCallback(async () => {
    try {
      await api.dismissEngineChange(notice.connection);
    } catch {
      /* the notice stays */
    }
    await readEngineChangesShared(true);
  }, [notice.connection]);
  return (
    <div
      role="status"
      data-testid="engine-change-notice"
      style={{
        display: 'grid',
        gap: 6,
        padding: '10px 12px',
        marginBottom: 8,
        borderRadius: 10,
        border: '1px solid var(--status-warning-border)',
        background: 'var(--status-warning-bg)',
        fontSize: 12.5,
        lineHeight: 1.5,
        color: 'var(--text-secondary)',
        ...style,
      }}
    >
      <div style={{ color: 'var(--text-primary)' }}>{notice.text}</div>
      {outcome ? (
        <div data-testid="engine-recheck-lines" style={{ display: 'grid', gap: 2, fontSize: 12 }}>
          {outcome.lines.map((line) => (
            <div key={line.block} style={{ color: line.status === 'differs' || line.status === 'tests_failed' ? 'var(--status-warning)' : 'var(--text-secondary)' }}>
              {MARKS[line.status] ?? '·'} {line.text}
            </div>
          ))}
          <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{outcome.summary}</div>
        </div>
      ) : null}
      {error ? <div style={{ color: 'var(--status-warning)' }}>{error}</div> : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {outcome ? (
          <button type="button" style={button} onClick={() => { void readEngineChangesShared(true); }}>Done</button>
        ) : (
          <>
            <button type="button" data-testid="engine-recheck-button" disabled={running} style={{ ...button, cursor: running ? 'default' : 'pointer' }} onClick={() => { void recheck(); }}>
              {running ? `Re-checking ${notice.blocks.length} block${notice.blocks.length === 1 ? '' : 's'}…` : recheckButtonLabel(notice)}
            </button>
            <button type="button" disabled={running} style={{ ...button, background: 'transparent' }} onClick={() => { void dismiss(); }}>Dismiss</button>
            <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>Each block runs once on the warehouse.</span>
          </>
        )}
      </div>
    </div>
  );
}

/** The notice for each connection whose workgroup changed engine, while certified blocks wait to be re-checked. */
export function EngineChangeNotice({ style }: { style?: CSSProperties }): JSX.Element | null {
  const { notices } = useEngineChanges();
  if (notices.length === 0) return null;
  return (
    <>
      {notices.map((notice) => <NoticeLine key={notice.connection} notice={notice} {...(style ? { style } : {})} />)}
    </>
  );
}

/** Beside a certified block's badge: not yet checked on the new engine, or it differs there (decision D5). */
export function EngineBlockNote({ name, note: given }: { name: string | undefined; /** Tests: the note to show. */ note?: BlockEngineNoteView }): JSX.Element | null {
  const { blocks } = useEngineChanges();
  const note = given ?? (name ? blocks[name] : undefined);
  if (!note) return null;
  const differs = note.state === 'differs';
  return (
    <span
      data-testid="engine-block-note"
      role="status"
      title={note.detail ?? (differs ? note.text : `${note.text} Its workgroup changed engine; a re-check runs it there and compares the result.`)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        fontWeight: differs ? 650 : 500,
        color: differs ? 'var(--status-warning)' : 'var(--text-secondary)',
        border: `1px solid ${differs ? 'var(--status-warning-border)' : 'var(--border-default)'}`,
        background: differs ? 'var(--status-warning-bg)' : 'var(--bg-2)',
        borderRadius: 999,
        padding: '1px 8px',
      }}
    >
      {differs ? <AlertTriangle size={11} aria-hidden="true" /> : null} {note.text}
    </span>
  );
}
