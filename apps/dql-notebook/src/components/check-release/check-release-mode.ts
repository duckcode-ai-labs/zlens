import { useSyncExternalStore } from 'react';

/**
 * The server's `checkRelease` switch, as the page knows it. The launch check (`/api/onboarding/launch` →
 * `checkRelease`) sets it; it is on only in the ZLens app for Snowflake (or under the server's explicit test
 * override). Everywhere else it stays false: no entry on the Apps page, and no check screen.
 */
let checkRelease = false;
const listeners = new Set<() => void>();

export function isCheckRelease(): boolean {
  return checkRelease;
}

/** Set from the launch check (and by tests). */
export function setCheckRelease(value: boolean): void {
  if (checkRelease === value) return;
  checkRelease = value;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useCheckRelease(): boolean {
  return useSyncExternalStore(subscribe, isCheckRelease, isCheckRelease);
}
