import { authorizedFetch } from '../../api/server-auth';
import { requestLong } from '../../api/client';

/**
 * "WHAT CHANGED SINCE YOUR LAST VISIT" (advanced analytics, decision D8; the
 * ZLens app for Snowflake only). The server offers the two calls only with its
 * `advancedAnalytics` switch on; the page asks only when the launch check said
 * the switch is on (`useAdvancedAnalytics()`), so a laptop never calls them.
 *
 * The shapes mirror apps/cli/src/what-changed/what-changed.ts.
 */
export type WhatChangedSource =
  | { kind: 'certified_query'; name: string; path: string }
  | { kind: 'forecast_ledger'; metric: string }
  | { kind: 'app_monitor'; appId: string; appName: string; pageId: string; pageTitle: string; scheduleId: string; monitorId: string }
  // The keep-right check (item 3): a certified answer held because its logic broke, or a note about a past period.
  | { kind: 'keep_right'; name: string; path?: string };

export interface WhatChangedItem {
  id: string;
  kind: 'unusual' | 'forecast_missed' | 'alert' | 'held' | 'past_changed';
  numberId: string;
  label: string;
  period?: { period: string; label: string };
  moved: string;
  trust: 'governed' | 'alert' | 'held' | 'note';
  line?: { id: string; words: string; sentence: string };
  notes: string[];
  source: WhatChangedSource;
  qValue?: number;
  followUps: Array<{ id: 'why-did-it-change' | 'is-this-unusual'; label: string; question: string }>;
}

export interface WhatChangedResult {
  version: 1;
  computedAt: string;
  since?: string;
  watched: { total: number; checked: number; standOut: number; cap?: { limit: number; left: number } };
  correction: { checks: number; rate: number };
  queries: number;
  items: WhatChangedItem[];
  stillStanding: WhatChangedItem[];
  belowCorrection: Array<{ label: string; period: string; kind: 'unusual' | 'forecast_missed' }>;
  notChecked: Array<{ label: string; reason: string }>;
  text: { summary: string; nothing?: string; correction?: string; when: string; cap?: string };
}

export interface WhatChangedKept {
  kept?: WhatChangedResult;
  lastSeenAt?: string;
  estimate?: { numbers: number; queries: number };
}

/** The kept list and an estimate of the next check (no warehouse query). Null when the server cannot answer. */
export async function fetchWhatChanged(): Promise<WhatChangedKept | null> {
  try {
    const response = await authorizedFetch('/api/what-changed', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) return null;
    const body = await response.json() as WhatChangedKept & { ok?: boolean };
    return body.ok === false ? null : { ...(body.kept ? { kept: body.kept } : {}), ...(body.lastSeenAt ? { lastSeenAt: body.lastSeenAt } : {}), ...(body.estimate ? { estimate: body.estimate } : {}) };
  } catch {
    return null;
  }
}

/** Run a check: on open, or on the person's refresh. Answers through start and poll, so a slow warehouse never meets the 90 s ingress limit. */
export async function checkWhatChanged(reason: 'open' | 'refresh', signal?: AbortSignal): Promise<WhatChangedResult> {
  const body = await requestLong<{ ok?: boolean; result?: WhatChangedResult; error?: string }>('/api/what-changed/check', {
    method: 'POST',
    body: JSON.stringify({ reason }),
    ...(signal ? { signal } : {}),
  });
  if (!body?.result) throw new Error(body?.error ?? 'ZLens could not finish checking what changed.');
  return body.result;
}

export type WhatChangedPhase =
  | { phase: 'off' }
  | { phase: 'checking'; kept?: WhatChangedResult; estimate?: { numbers: number; queries: number } }
  | { phase: 'done'; result: WhatChangedResult }
  | { phase: 'failed'; kept?: WhatChangedResult; error: string };

/**
 * One check per page load: going back to an empty chat shows the same list
 * without asking the warehouse again. A refresh starts a new one.
 */
let sessionCheck: Promise<WhatChangedResult> | undefined;

/** Test seam: forget this page load's check. */
export function resetWhatChangedSession(): void {
  sessionCheck = undefined;
}

/**
 * What the home page does on open, step by step: with the switch off, nothing
 * at all (no request). With it on: the kept list and the estimate first, then
 * the check, reported through `report`.
 */
export async function loadWhatChanged(input: {
  enabled: boolean;
  reason: 'open' | 'refresh';
  report: (state: WhatChangedPhase) => void;
  fetchKept?: typeof fetchWhatChanged;
  check?: typeof checkWhatChanged;
}): Promise<void> {
  if (!input.enabled) {
    input.report({ phase: 'off' });
    return;
  }
  const fetchKept = input.fetchKept ?? fetchWhatChanged;
  const check = input.check ?? checkWhatChanged;
  if (input.reason === 'refresh') sessionCheck = undefined;
  const reused = sessionCheck;
  let kept: WhatChangedKept | null = null;
  if (!reused) {
    kept = await fetchKept();
    input.report({ phase: 'checking', ...(kept?.kept ? { kept: kept.kept } : {}), ...(kept?.estimate ? { estimate: kept.estimate } : {}) });
    sessionCheck = check(input.reason);
  }
  const running = sessionCheck!;
  try {
    input.report({ phase: 'done', result: await running });
  } catch (error) {
    if (sessionCheck === running) sessionCheck = undefined;
    input.report({ phase: 'failed', ...(kept?.kept ? { kept: kept.kept } : {}), error: error instanceof Error ? error.message : String(error) });
  }
}
