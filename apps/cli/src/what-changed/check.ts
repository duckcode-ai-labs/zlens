/**
 * RUNNING "WHAT CHANGED SINCE YOUR LAST VISIT" (the ZLens app for Snowflake
 * only), and its two routes. The server mounts them only with its
 * `advancedAnalytics` switch on; with it off they do not exist.
 *
 *   GET  /api/what-changed        the kept result and an estimate of the next
 *                                 check (numbers, queries). Files only: no query.
 *   POST /api/what-changed/check  { reason: 'open' | 'refresh' } runs the check
 *                                 and answers through the start-and-poll pattern
 *                                 (`Prefer: respond-async`), so a slow warehouse
 *                                 never meets the ingress's 90 s limit.
 *
 * The page asks only after it is usable, so the app opens as fast as before.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDocument, DQLManifest } from '@zlens/core';
import type { ForecastLedgerEntryV1 } from '@zlens/agent';
import { answerLongRequest } from '../long-request.js';
import { logUnderReference, plainFailureMessage } from '../host/plain-errors.js';
import { beginVisit, readWhatChangedState, writeWhatChangedState } from './store.js';
import { ledgerSeriesSource, planWatched, seriesFromResult, type ResultLike, type WatchedReading } from './watched.js';
import { buildWhatChanged, WHAT_CHANGED_MAX_WATCHED, type WatchedSeriesV1, type WhatChangedKeepRightV1, type WhatChangedResultV1 } from './what-changed.js';

/** Readings run at most this many at a time on the customer's warehouse. */
export const WHAT_CHANGED_PARALLEL_READINGS = 2;

export interface WhatChangedDeps {
  projectRoot: string;
  /** Whose visit: the same key as the Home summary. */
  personKey(): string;
  /** With a host, the person whose scheduled runs decided their monitors. */
  baselineOwner?(): string | undefined;
  mayOpenApp?(app: AppDocument): Promise<boolean> | boolean;
  manifest(): DQLManifest | undefined;
  semanticLayer(): Parameters<typeof ledgerSeriesSource>[0];
  ledger(): ForecastLedgerEntryV1[];
  /** Runs one certified saved query exactly as certified. */
  runCertifiedQuery(name: string): Promise<ResultLike>;
  /** Runs one governed semantic query written as a DQL semantic block. */
  runSemanticSource(source: string, name: string): Promise<ResultLike>;
  /**
   * The ZLens app for Snowflake: the keep-right check's held answers and approver notes, from the app's own table.
   * Absent everywhere else. A failed read leaves them out of this check.
   */
  keepRight?(): Promise<WhatChangedKeepRightV1[]>;
  now?(): Date;
}

interface ReadOutcome {
  series: WatchedSeriesV1[];
  unreadable?: { label: string; reason: string };
  queried: boolean;
}

async function readOne(deps: WhatChangedDeps, reading: WatchedReading): Promise<ReadOutcome> {
  if (reading.kind === 'certified_query') {
    let result: ResultLike;
    try {
      result = await deps.runCertifiedQuery(reading.name);
    } catch (error) {
      const reference = logUnderReference(`What changed: the saved query ${reading.name} did not run`, error);
      return { series: [], queried: true, unreadable: { label: reading.label, reason: `The saved query did not run this time (reference ${reference}).` } };
    }
    const parsed = seriesFromResult(result, { ...(reading.timeField ? { timeField: reading.timeField } : {}), ...(reading.grain ? { grain: reading.grain } : {}) });
    if ('problem' in parsed) return { series: [], queried: true, unreadable: { label: reading.label, reason: parsed.problem } };
    return {
      queried: true,
      series: parsed.series.map((series) => ({
        id: `${reading.key}:${series.column}`,
        label: series.label,
        source: { kind: 'certified_query', name: reading.name, path: reading.path },
        grain: series.grain,
        ...(series.unit ? { unit: series.unit } : {}),
        rows: series.rows,
        ...(series.cut ? { cut: true } : {}),
      })),
    };
  }
  const planned = ledgerSeriesSource(deps.semanticLayer(), reading);
  if ('problem' in planned) return { series: [], queried: false, unreadable: { label: reading.label, reason: planned.problem } };
  let result: ResultLike;
  try {
    result = await deps.runSemanticSource(planned.source, reading.label);
  } catch (error) {
    const reference = logUnderReference(`What changed: the forecast series ${reading.metricRef} did not run`, error);
    return { series: [], queried: true, unreadable: { label: reading.label, reason: `The forecast's metric could not be read this time (reference ${reference}).` } };
  }
  const parsed = seriesFromResult(result, { timeField: planned.timeField, grain: reading.grain });
  if ('problem' in parsed) return { series: [], queried: true, unreadable: { label: reading.label, reason: parsed.problem } };
  const [series] = parsed.series;
  if (!series || parsed.series.length !== 1) return { series: [], queried: true, unreadable: { label: reading.label, reason: 'The forecast metric did not read back as one number over time.' } };
  return {
    queried: true,
    series: [{
      id: reading.key,
      label: reading.label,
      source: { kind: 'forecast_ledger', metric: reading.label },
      grain: series.grain,
      ...(series.unit ? { unit: series.unit } : {}),
      rows: series.rows,
      ...(series.cut ? { cut: true } : {}),
      ledger: reading.entries,
    }],
  };
}

/** The numbers watched and what a check will cost, from files only. */
export async function estimateWhatChanged(deps: WhatChangedDeps): Promise<{ numbers: number; queries: number }> {
  const now = deps.now?.() ?? new Date();
  // The same visit rule the check uses (nothing is written here).
  const { since } = beginVisit(readWhatChangedState(deps.projectRoot, deps.personKey()), now, 'open');
  const owner = deps.baselineOwner?.();
  const plan = await planWatched({
    projectRoot: deps.projectRoot, manifest: deps.manifest(), ledger: deps.ledger(), now,
    ...(since ? { since } : {}),
    ...(owner ? { baselineOwner: owner } : {}),
    ...(deps.mayOpenApp ? { mayOpenApp: deps.mayOpenApp } : {}),
  });
  return plan.estimate;
}

/** One check: records the visit, reads each watched number once, and keeps the result for the next open. */
export async function runWhatChangedCheck(deps: WhatChangedDeps, reason: 'open' | 'refresh', signal?: AbortSignal): Promise<WhatChangedResultV1> {
  const now = deps.now?.() ?? new Date();
  const personKey = deps.personKey();
  const visit = beginVisit(readWhatChangedState(deps.projectRoot, personKey), now, reason);
  writeWhatChangedState(deps.projectRoot, personKey, visit.next);
  const owner = deps.baselineOwner?.();
  const plan = await planWatched({
    projectRoot: deps.projectRoot, manifest: deps.manifest(), ledger: deps.ledger(), now,
    ...(visit.since ? { since: visit.since } : {}),
    ...(owner ? { baselineOwner: owner } : {}),
    ...(deps.mayOpenApp ? { mayOpenApp: deps.mayOpenApp } : {}),
  });

  const outcomes: ReadOutcome[] = new Array(plan.readings.length);
  let next = 0;
  const worker = async () => {
    while (next < plan.readings.length) {
      const index = next;
      next += 1;
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('The check was stopped.');
      outcomes[index] = await readOne(deps, plan.readings[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(WHAT_CHANGED_PARALLEL_READINGS, plan.readings.length) }, worker));

  // The cap counts numbers: a saved query may return more measures than it declared.
  let room = WHAT_CHANGED_MAX_WATCHED - plan.alerts.length;
  let capLeft = plan.capLeft;
  const series: WatchedSeriesV1[] = [];
  const unreadable: Array<{ label: string; reason: string }> = [];
  for (const outcome of outcomes) {
    if (outcome.unreadable) {
      if (room > 0) { unreadable.push(outcome.unreadable); room -= 1; } else capLeft += 1;
    }
    for (const entry of outcome.series) {
      if (room > 0) { series.push(entry); room -= 1; } else capLeft += 1;
    }
  }
  let keepRight: WhatChangedKeepRightV1[] | undefined;
  if (deps.keepRight) {
    try {
      keepRight = await deps.keepRight();
    } catch (error) {
      logUnderReference('What changed: the keep-right outcomes could not be read', error);
      keepRight = undefined;
    }
  }
  const result = buildWhatChanged({
    series,
    alerts: plan.alerts,
    ...(keepRight ? { keepRight } : {}),
    unreadable,
    capLeft,
    ...(visit.since ? { since: visit.since } : {}),
    seenBefore: visit.seenBefore,
    queries: outcomes.filter((outcome) => outcome.queried).length,
    now,
  });
  writeWhatChangedState(deps.projectRoot, personKey, { ...readWhatChangedState(deps.projectRoot, personKey), result });
  return result;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

/** The two routes. Returns false for any other path. Mount only with the switch on. */
export async function handleWhatChangedRoute(req: IncomingMessage, res: ServerResponse, path: string, deps: WhatChangedDeps): Promise<boolean> {
  if (path === '/api/what-changed' && req.method === 'GET') {
    try {
      const state = readWhatChangedState(deps.projectRoot, deps.personKey());
      const estimate = await estimateWhatChanged(deps);
      json(res, 200, { ok: true, ...(state.result ? { kept: state.result } : {}), ...(state.lastSeenAt ? { lastSeenAt: state.lastSeenAt } : {}), estimate });
    } catch (error) {
      json(res, 500, { ok: false, error: plainFailureMessage(logUnderReference('What changed: the kept list could not be read', error), 'ZLens could not read what changed.') });
    }
    return true;
  }
  if (path === '/api/what-changed/check' && req.method === 'POST') {
    const body = await new Promise<string>((resolve) => {
      let text = '';
      req.on('data', (chunk) => { if (text.length < 4096) text += String(chunk); });
      req.on('end', () => resolve(text));
      req.on('error', () => resolve(''));
    });
    let reason: 'open' | 'refresh' = 'open';
    try { if ((JSON.parse(body || '{}') as { reason?: unknown }).reason === 'refresh') reason = 'refresh'; } catch { /* an unreadable body is an ordinary open */ }
    await answerLongRequest(req, res, async (signal) => {
      try {
        return { status: 200, body: { ok: true, result: await runWhatChangedCheck(deps, reason, signal) } };
      } catch (error) {
        return { status: 500, body: { ok: false, error: plainFailureMessage(logUnderReference('What changed: the check did not finish', error), 'ZLens could not finish checking what changed.') } };
      }
    });
    return true;
  }
  return false;
}
