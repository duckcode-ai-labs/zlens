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

/**
 * The server's gate for the new answers (why it changed, unusual, forecast, since when, patterns) in Ask, Research and
 * the App's AI panel, as the page knows it (contract section 5, wave 4). The launch check (`/api/onboarding/launch` →
 * `analysisAnswers`) sets it; it is on in both versions unless the server's test override turns it off. What stays in
 * the app for Snowflake only (forecast tiles, the "unusual" marker, alerts, notebook analysis cells, the home page
 * list) keeps reading `useAdvancedAnalytics()`.
 */
let analysisAnswers = false;
const analysisAnswersListeners = new Set<() => void>();

export function isAnalysisAnswers(): boolean {
  return analysisAnswers;
}

/** Set from the launch check (and by tests). */
export function setAnalysisAnswers(value: boolean): void {
  if (analysisAnswers === value) return;
  analysisAnswers = value;
  for (const listener of analysisAnswersListeners) listener();
}

function subscribeAnalysisAnswers(listener: () => void): () => void {
  analysisAnswersListeners.add(listener);
  return () => { analysisAnswersListeners.delete(listener); };
}

export function useAnalysisAnswers(): boolean {
  return useSyncExternalStore(subscribeAnalysisAnswers, isAnalysisAnswers, isAnalysisAnswers);
}
