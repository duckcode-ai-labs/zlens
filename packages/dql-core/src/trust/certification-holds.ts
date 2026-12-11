import { resolve } from 'node:path';

/**
 * Certified answers the keep-right check holds (the ZLens app for Snowflake only).
 *
 * A certified answer is approved logic, not a frozen number. The app's keep-right check re-runs each certified saved
 * query inside Snowflake and holds one only when its logic breaks. While it is held, ZLens treats it the way it treats
 * a certified saved query edited after its certification: not certified, waiting to be certified again
 * (`pending_recertification` in the manifest, see `markChangedSinceCertified`), with the reason.
 *
 * Only the app's server sets holds, from the app's own table. Nothing else does, so everywhere else this list is empty
 * and nothing changes.
 */
export interface CertifiedAnswerHold {
  /** What broke, in plain words, for example "Column NET_SALES in SALES_LINES is now text." */
  reason: string;
  /** When the hold was first found (ISO-8601). */
  foundAt?: string;
  /** The certified version it holds. */
  version?: number;
}

const holdsByProject = new Map<string, ReadonlyMap<string, CertifiedAnswerHold>>();
let holdsGeneration = 0;

const sameHold = (a: CertifiedAnswerHold | undefined, b: CertifiedAnswerHold | undefined) =>
  a?.reason === b?.reason && a?.foundAt === b?.foundAt && a?.version === b?.version;

/**
 * Sets the held answers of one project, by saved query name (the list replaces the one before). Returns whether it
 * changed anything; a change moves {@link certifiedAnswerHoldsGeneration}, so cached manifests are built again.
 */
export function setCertifiedAnswerHolds(projectRoot: string, holds: Record<string, CertifiedAnswerHold>): boolean {
  const key = resolve(projectRoot);
  const before = holdsByProject.get(key) ?? new Map<string, CertifiedAnswerHold>();
  const next = new Map(Object.entries(holds).filter(([name, hold]) => name && hold && typeof hold.reason === 'string'));
  const changed = before.size !== next.size || [...next].some(([name, hold]) => !sameHold(before.get(name), hold));
  if (!changed) return false;
  if (next.size) holdsByProject.set(key, next);
  else holdsByProject.delete(key);
  holdsGeneration += 1;
  return true;
}

/** The hold on one certified saved query, by name, or null. */
export function certifiedAnswerHold(projectRoot: string, name: string | undefined | null): CertifiedAnswerHold | null {
  if (!name || holdsByProject.size === 0) return null;
  return holdsByProject.get(resolve(projectRoot))?.get(name) ?? null;
}

/** Every held answer of one project, by name (empty everywhere but the app for Snowflake). */
export function certifiedAnswerHolds(projectRoot: string): Record<string, CertifiedAnswerHold> {
  if (holdsByProject.size === 0) return {};
  return Object.fromEntries([...(holdsByProject.get(resolve(projectRoot)) ?? new Map()).entries()].map(([name, hold]) => [name, { ...hold }]));
}

/** Moves each time a project's holds change; 0 while nothing was ever held. */
export function certifiedAnswerHoldsGeneration(): number {
  return holdsGeneration;
}

/**
 * Text without the dots and whitespace at its end. A loop, not a regular expression: a reason is text read from the
 * app's table, and a backtracking pattern on a long run of dots and spaces would take time growing with its square.
 */
export function withoutTrailingDots(text: string): string {
  let end = text.length;
  while (end > 0) {
    const char = text[end - 1]!;
    if (char !== '.' && char.trim() !== '') break;
    end -= 1;
  }
  return text.slice(0, end);
}

/** The sentence a held certified saved query's diagnostics use. */
export function heldCertifiedMessage(blockName: string, hold: CertifiedAnswerHold): string {
  return `certified saved query "${blockName}" is held by the keep-right check: ${withoutTrailingDots(hold.reason)}. `
    + 'It is not served as certified until it is certified again or a check finds it fixed.';
}
