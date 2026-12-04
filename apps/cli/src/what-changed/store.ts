/**
 * ONE PERSON'S LAST VISIT ("What changed since your last visit"; the ZLens
 * app for Snowflake only).
 *
 * Kept in the project's private folder, never in git and never in History:
 * `.dql/local/private/what-changed/<person>.json`, the same person key as the
 * Home summary (a hash of the host's id for the person; `local` without one).
 * It holds when the person last opened the app, what the list compared with
 * on this visit, the items listed at the previous visit, and the last result
 * (shown at once on the next open while a fresh check runs).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WHAT_CHANGED_SAME_VISIT_MS, type WhatChangedResultV1 } from './what-changed.js';

export interface WhatChangedPersonState {
  version: 1;
  /** The last time the person opened the app (the start of the latest check). */
  lastSeenAt?: string;
  /** This visit: what it compares with (the previous visit), and what was listed then. */
  visit?: { startedAt: string; since?: string; seenBefore: string[] };
  /** The latest result, kept until the next check replaces it. */
  result?: WhatChangedResultV1;
}

export function whatChangedStatePath(projectRoot: string, personKey: string): string {
  const safe = /^[a-z0-9-]{1,64}$/.test(personKey) ? personKey : createHash('sha256').update(personKey).digest('hex').slice(0, 32);
  return join(projectRoot, '.dql', 'local', 'private', 'what-changed', `${safe}.json`);
}

export function readWhatChangedState(projectRoot: string, personKey: string): WhatChangedPersonState {
  const path = whatChangedStatePath(projectRoot, personKey);
  if (!existsSync(path)) return { version: 1 };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<WhatChangedPersonState>;
    const visit = raw.visit && typeof raw.visit === 'object' && typeof raw.visit.startedAt === 'string'
      ? { startedAt: raw.visit.startedAt, ...(typeof raw.visit.since === 'string' ? { since: raw.visit.since } : {}), seenBefore: Array.isArray(raw.visit.seenBefore) ? raw.visit.seenBefore.filter((id): id is string => typeof id === 'string') : [] }
      : undefined;
    return {
      version: 1,
      ...(typeof raw.lastSeenAt === 'string' ? { lastSeenAt: raw.lastSeenAt } : {}),
      ...(visit ? { visit } : {}),
      ...(raw.result && typeof raw.result === 'object' && raw.result.version === 1 ? { result: raw.result } : {}),
    };
  } catch {
    return { version: 1 };
  }
}

export function writeWhatChangedState(projectRoot: string, personKey: string, state: WhatChangedPersonState): void {
  const path = whatChangedStatePath(projectRoot, personKey);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  renameSync(temp, path);
}

/**
 * The visit a check belongs to. Opening the app more than WHAT_CHANGED_SAME_VISIT_MS
 * after the last time starts a new visit, which compares with that last time;
 * a refresh, a reload or a second tab within it keeps the visit's comparison,
 * so nothing listed disappears because the list was asked twice.
 */
export function beginVisit(state: WhatChangedPersonState, now: Date, reason: 'open' | 'refresh'): { since?: string; seenBefore: Set<string>; next: WhatChangedPersonState } {
  const lastSeen = state.lastSeenAt ? Date.parse(state.lastSeenAt) : Number.NaN;
  const sameVisit = Boolean(state.visit) && (reason === 'refresh' || (Number.isFinite(lastSeen) && now.getTime() - lastSeen < WHAT_CHANGED_SAME_VISIT_MS));
  const visit = sameVisit && state.visit
    ? state.visit
    : {
      startedAt: now.toISOString(),
      ...(state.lastSeenAt ? { since: state.lastSeenAt } : {}),
      seenBefore: state.result ? [...state.result.items, ...state.result.stillStanding].map((item) => item.id) : [],
    };
  return {
    ...(visit.since ? { since: visit.since } : {}),
    seenBefore: new Set(visit.seenBefore),
    next: { ...state, lastSeenAt: now.toISOString(), visit },
  };
}
