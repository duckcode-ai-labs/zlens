/**
 * "Migrate a Power BI report" (Migration v1, M8, approved 30 Nov 2026): the
 * welcome screen and the Apps library open Import on Upload files, ready for
 * a .pbix. They leave this note for Import, which reads it once and removes
 * it; an Import already open hears the event.
 */
export const POWERBI_MIGRATION_HANDOFF_KEY = 'dql-migrate-powerbi';
export const POWERBI_MIGRATION_EVENT = 'dql:migrate-powerbi';

/** The start's words, the same on the welcome screen and in Apps. */
export const POWERBI_MIGRATION_WORDS = {
  title: 'Migrate a Power BI report',
  body: 'Drop the .pbix. Each visual becomes a query draft, then Build this page makes the App page.',
  action: 'Migrate a report',
  /** Shown on Import, above the files, while a migration is under way. */
  uploadHint: 'Drop the Power BI report (.pbix). Each visual becomes a query draft. Then Build this page makes an App page with one tile per visual.',
} as const;

type HandoffStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function sessionStore(): HandoffStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Ask Import to open on Upload files for a Power BI report. */
export function requestPowerBiMigration(storage: HandoffStorage | undefined = sessionStore()): void {
  try { storage?.setItem(POWERBI_MIGRATION_HANDOFF_KEY, '1'); } catch { /* Import simply opens as it was */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(POWERBI_MIGRATION_EVENT));
}

/** Whether a Power BI migration was asked for; `consume` removes the note. */
export function powerBiMigrationRequested(options: { consume?: boolean; storage?: HandoffStorage } = {}): boolean {
  const storage = options.storage ?? sessionStore();
  try {
    const asked = storage?.getItem(POWERBI_MIGRATION_HANDOFF_KEY) === '1';
    if (asked && options.consume) storage?.removeItem(POWERBI_MIGRATION_HANDOFF_KEY);
    return asked;
  } catch {
    return false;
  }
}
