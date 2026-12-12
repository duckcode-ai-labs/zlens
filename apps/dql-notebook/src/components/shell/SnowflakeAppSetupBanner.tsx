import { useCallback, useEffect, useState } from 'react';
import { api, CONTEXT_PROPOSALS_CHANGED_EVENT, type SnowflakeAppBackups, type SnowflakeAppSetupStatus } from '../../api/client';
import { useDispatch, useNotebookStore } from '../../store/NotebookStore';
import type { NotebookState } from '../../store/types';
import { askNotReadyHeadline } from '../agent/AskReadinessStrip';
import { reviewDraftsInModeling } from '../modeling/review-drafts-handoff';

const POLL_MS = 3000;
/** The restore offer the person hid ("restore:<file>"), or a drafts strip hidden before the flag below. */
const DISMISSED_KEY = 'zlens.snowflakeAppSetup.dismissed';
/**
 * The "drafts waiting for review" strip, hidden with ×. One flag for this install (the browser keeps it per
 * origin, and each install or project server has its own), so it stays hidden across reloads and when later
 * drafts get a new id (Power BI run 3: it sat on every screen). The drafts stay in Modeling and Setup.
 */
export const REVIEW_STRIP_HIDDEN_KEY = 'zlens.snowflakeAppSetup.reviewHidden';

type FlagStorage = Pick<Storage, 'getItem' | 'setItem'>;

function browserStorage(): FlagStorage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

function readFlag(key: string, storage: FlagStorage | null = browserStorage()): string | null {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}

function writeFlag(key: string, value: string, storage: FlagStorage | null = browserStorage()): void {
  try { storage?.setItem(key, value); } catch { /* the strip just shows again */ }
}

function readDismissed(): string | null {
  return readFlag(DISMISSED_KEY);
}

function writeDismissed(value: string): void {
  writeFlag(DISMISSED_KEY, value);
}

/** Whether the person hid the drafts strip in this install. Exported for tests. */
export function readReviewStripHidden(storage: FlagStorage | null = browserStorage()): boolean {
  return readFlag(REVIEW_STRIP_HIDDEN_KEY, storage) === '1';
}

/** Hide the drafts strip in this install, across reloads. Exported for tests. */
export function hideReviewStrip(storage: FlagStorage | null = browserStorage()): void {
  writeFlag(REVIEW_STRIP_HIDDEN_KEY, '1', storage);
}

/**
 * An App page in View mode is for reading: the setup strip stays off it, so the page starts at its
 * title (Power BI run 3). Building an App, and every other screen, still shows it. Exported for tests.
 */
export function setupStripOffScreen(view: Pick<NotebookState, 'mainView' | 'activeAppId' | 'activeAppDraftId' | 'activeAppExperience'>): boolean {
  return view.mainView === 'apps' && Boolean(view.activeAppId) && !view.activeAppDraftId && view.activeAppExperience !== 'build';
}

/** Whether the setup strip shows its message. Exported for tests. */
export function setupStripShows(
  message: ReturnType<typeof snowflakeAppSetupMessage>,
  context: { reviewHidden: boolean; dismissed: string | null; offScreen: boolean },
): boolean {
  if (!message || context.offScreen) return false;
  if (message.action === 'review' && context.reviewHidden) return false;
  // A drafts strip hidden before the install-wide flag existed stays hidden.
  return !(message.key && message.key === context.dismissed);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** What the strip says, or nothing. Exported for tests. */
export function snowflakeAppSetupMessage(status: SnowflakeAppSetupStatus | null): { tone: 'info' | 'caution'; text: string; action?: 'review' | 'retry' | 'stop' | 'start' | 'choose' | 'check'; key?: string } | null {
  if (!status?.managed) return null;
  const database = status.database ?? 'your database';
  // Nothing read yet: the person chooses what ZLens reads (onboarding design P3).
  if (status.state === 'idle' && status.stage === 'choose') {
    return { tone: 'info', text: 'Choose the data ZLens reads to start asking.', action: 'choose' };
  }
  // Names are read, so Ask works; the data checks run, or ran, in the background (onboarding design P3).
  if (status.state === 'ready') {
    // Ask's Snowflake Cortex not set up (fix plan risk 3): its headline in place of "Ready to ask.", as a caution.
    const askNotReady = askNotReadyHeadline(status.askReadiness);
    const ready = askNotReady ?? 'Ready to ask.';
    const checking = status.operation && (status.operation.status === 'running' || status.operation.status === 'queued') ? status.operation : null;
    if (checking) {
      const live = checking.message && checking.phase !== 'queued' && checking.phase !== 'starting' ? ` ${checking.message}.` : ' Checking keys and joins on the data.';
      return { tone: askNotReady ? 'caution' : 'info', text: `${ready}${live} Answers get better as the checks land.`, ...(checking.cancellable ? { action: 'stop' as const } : {}) };
    }
    if (status.error) return { tone: 'caution', text: `${ready} The data checks did not finish: ${status.error}`, action: 'check' };
    const why = status.checks === 'stopped' ? 'The data checks were stopped' : status.checks === 'off' ? 'The data checks are off' : 'The data checks are not running';
    return { tone: askNotReady ? 'caution' : 'info', text: `${ready} ${why}: answers stay labeled AI-generated until they run and you review the drafts.`, action: 'check' };
  }
  if (status.state === 'idle' || status.state === 'running') {
    // The setup's own operation says where it is, with numbers and the time so far (onboarding design P2).
    const live = status.operation && (status.operation.status === 'running' || status.operation.status === 'queued') ? status.operation : null;
    if (live?.message && live.phase !== 'queued' && live.phase !== 'starting') {
      return { tone: 'info', text: `Setting up ZLens. ${live.message}`, ...(live.cancellable ? { action: 'stop' as const } : {}) };
    }
    return { tone: 'info', text: `ZLens is reading the tables in ${database} and drafting your models. This takes a minute or two.`, ...(live?.cancellable ? { action: 'stop' as const } : {}) };
  }
  if (status.state === 'stopped') {
    return { tone: 'caution', text: `Setup from ${database} was stopped. Nothing was drafted.`, action: 'start' };
  }
  if (status.state === 'failed') {
    return { tone: 'caution', text: `ZLens could not read the tables in ${database}: ${status.error ?? 'unknown error'}`, action: 'retry' };
  }
  const waiting = status.waitingDraft;
  if (!waiting) return null;
  const read = typeof status.relations === 'number' ? `ZLens read ${plural(status.relations, 'table or view', 'tables and views')} in ${database} and drafted ` : 'ZLens drafted ';
  return {
    tone: 'info',
    text: `${read}${plural(waiting.models, 'model', 'models')}${waiting.joins ? ` and ${plural(waiting.joins, 'join', 'joins')}` : ''}. Nothing is saved until you review them.`,
    action: 'review',
    key: waiting.proposalId,
  };
}

/**
 * The words on the strip's button that runs the setup again. Checks that did not finish offer Check again (bug 15,
 * V18 p25: after the data changed while ZLens was checking it, the strip said so and offered only "Check the data").
 * Exported for tests.
 */
export function setupStripActionLabel(action: 'retry' | 'start' | 'check', status: Pick<SnowflakeAppSetupStatus, 'error'> | null): string {
  if (action === 'start') return 'Start again';
  if (action === 'check') return status?.error ? 'Check again' : 'Check the data';
  return 'Try again';
}

/**
 * After a reinstall the project is empty, but the customer's stage may hold a copy of the old one (backup design
 * B5): offer the newest. Nothing to offer once anything is saved, or with no copies. Exported for tests.
 */
export function snowflakeAppRestoreOffer(backups: SnowflakeAppBackups | null): { text: string; file: string } | null {
  if (!backups?.managed || !backups.projectIsEmpty || !backups.stage) return null;
  const newest = backups.exports[0];
  if (!newest) return null;
  const when = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/.exec(newest.file);
  const date = when ? `${when[1]}-${when[2]}-${when[3]}` : newest.lastModified;
  return { text: `A copy of your ZLens projects from ${date} is in ${backups.stage}.`, file: newest.file };
}

/**
 * The ZLens app for Snowflake sets itself up: it reads the tables in the database it was granted and drafts
 * the models. This strip says so while it runs, then points to the drafts waiting for review.
 * Renders nothing outside the Snowflake app.
 */
export function SnowflakeAppSetupBanner({ enabled }: { enabled: boolean }) {
  const dispatch = useDispatch();
  const [status, setStatus] = useState<SnowflakeAppSetupStatus | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => readDismissed());
  const [reviewHidden, setReviewHidden] = useState<boolean>(() => readReviewStripHidden());
  const offScreen = useNotebookStore((state) => setupStripOffScreen(state));

  const [backups, setBackups] = useState<SnowflakeAppBackups | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setStatus(await api.getSnowflakeAppSetup()); } catch { /* a missing strip must not break the page */ }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void load();
    void api.getSnowflakeAppBackups().then(setBackups);
  }, [enabled, load]);

  // Polling stops once setup is done, so saving or discarding the drafts (anywhere) asks again: the strip then
  // stops saying "Nothing is saved until you review them" (Snowflake's review, 20 Nov 2026).
  useEffect(() => {
    if (!enabled) return;
    const reload = () => { void load(); };
    window.addEventListener(CONTEXT_PROPOSALS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(CONTEXT_PROPOSALS_CHANGED_EVENT, reload);
  }, [enabled, load]);

  const checking = status?.state === 'ready' && Boolean(status.operation && (status.operation.status === 'running' || status.operation.status === 'queued'));
  const settled = status?.state === 'done' || status?.state === 'failed' || status?.state === 'stopped' || (status?.state === 'ready' && !checking) || status?.managed === false;
  useEffect(() => {
    if (!enabled || settled) return;
    const timer = window.setInterval(() => { void load(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, settled, load]);

  const offer = enabled ? snowflakeAppRestoreOffer(backups) : null;
  if (offer && dismissed !== `restore:${offer.file}`) {
    const link = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'var(--accent)', fontWeight: 600, textDecoration: 'underline' } as const;
    return (
      <div role="status" data-testid="snowflake-app-restore-offer" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 14px', padding: '6px 16px', fontSize: 12.5, lineHeight: 1.4, background: 'var(--accent-dim)', color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
        <span style={{ fontWeight: 600 }}>{restoring ?? offer.text}</span>
        {!restoring && (
          <button
            type="button"
            style={link}
            onClick={() => {
              setRestoring('Restoring. ZLens restarts to load your projects: this page reloads in about a minute.');
              void api.restoreSnowflakeAppExport(offer.file)
                .then(() => { window.setTimeout(() => window.location.reload(), 60_000); })
                .catch((cause) => setRestoring(`Could not restore: ${cause instanceof Error ? cause.message : String(cause)}`));
            }}
          >
            Restore it
          </button>
        )}
        {!restoring && (
          <button type="button" aria-label="Hide" style={{ ...link, marginLeft: 'auto', textDecoration: 'none', color: 'var(--text-secondary)' }} onClick={() => { writeDismissed(`restore:${offer.file}`); setDismissed(`restore:${offer.file}`); }}>
            ×
          </button>
        )}
      </div>
    );
  }
  const message = enabled ? snowflakeAppSetupMessage(status) : null;
  if (!message || !setupStripShows(message, { reviewHidden, dismissed, offScreen })) return null;
  const caution = message.tone === 'caution';
  const linkStyle = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: caution ? 'var(--status-warning, var(--accent))' : 'var(--accent)', fontWeight: 600, textDecoration: 'underline' } as const;
  return (
    <div
      role="status"
      data-testid="snowflake-app-setup-banner"
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '6px 14px',
        padding: '6px 16px',
        fontSize: 12.5,
        lineHeight: 1.4,
        background: caution ? 'var(--status-warning-bg, var(--accent-dim))' : 'var(--accent-dim)',
        color: 'var(--text-primary)',
        borderBottom: `1px solid ${caution ? 'var(--status-warning-border, var(--border-default))' : 'var(--border-subtle)'}`,
      }}
    >
      <span style={{ fontWeight: 600 }}>{message.text}</span>
      {message.action === 'review' && (
        <button type="button" style={linkStyle} onClick={() => reviewDraftsInModeling(dispatch, message.key)}>Review the drafts</button>
      )}
      {(message.action === 'retry' || message.action === 'start' || message.action === 'check') && (
        <button type="button" style={linkStyle} onClick={() => { void api.retrySnowflakeAppSetup().then(setStatus).catch(() => undefined); }}>{setupStripActionLabel(message.action, status)}</button>
      )}
      {message.action === 'choose' && (
        <button type="button" style={linkStyle} onClick={() => dispatch({ type: 'OPEN_SETUP' })}>Choose your data</button>
      )}
      {/* The Setup page: every stage with its counts, and what could not be checked (onboarding design P5). */}
      {status && status.stage && status.stage !== 'choose' && (status.state === 'running' || status.state === 'ready' || status.state === 'failed' || status.state === 'stopped' || status.state === 'done') && (
        <button
          type="button"
          style={linkStyle}
          onClick={() => {
            dispatch({ type: 'SET_MAIN_VIEW', view: 'settings' });
            dispatch({ type: 'SET_SETTINGS_TAB', tab: 'database' });
          }}
        >
          Setup
        </button>
      )}
      {message.action === 'stop' && status?.operation && (
        <button
          type="button"
          style={linkStyle}
          onClick={() => { void api.cancelOperation(status.operation!.id).then(() => load()).catch(() => undefined); }}
        >
          Stop
        </button>
      )}
      {message.key && (
        <button
          type="button"
          aria-label="Hide"
          style={{ ...linkStyle, marginLeft: 'auto', textDecoration: 'none', color: 'var(--text-secondary)' }}
          onClick={() => { hideReviewStrip(); setReviewHidden(true); }}
        >
          ×
        </button>
      )}
    </div>
  );
}
