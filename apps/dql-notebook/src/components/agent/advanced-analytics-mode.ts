import { useSyncExternalStore } from 'react';

/**
 * The server's `advancedAnalytics` switch, as the page knows it (advanced analytics contract, section 1). The
 * launch check (`/api/onboarding/launch` → `advancedAnalytics`) sets it; it is on only in the ZLens app for
 * Snowflake (or under the server's explicit test override). Everywhere else it stays false and nothing changes.
 *
 * Answers carry what they prove themselves (`payload.analysis`); this tells screens whether to offer the new
 * actions at all.
 */
let advancedAnalytics = false;
const listeners = new Set<() => void>();

export function isAdvancedAnalytics(): boolean {
  return advancedAnalytics;
}

/** Set from the launch check (and by tests). */
export function setAdvancedAnalytics(value: boolean): void {
  if (advancedAnalytics === value) return;
  advancedAnalytics = value;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAdvancedAnalytics(): boolean {
  return useSyncExternalStore(subscribe, isAdvancedAnalytics, isAdvancedAnalytics);
}
