/**
 * The browser's own guard for what a warehouse identity may show (end-to-end run on V18 p25, L1). The server leaves
 * the account identifier out of everything it sends; an answer saved by an older server may still carry it, so
 * evidence the page prints as JSON goes through `withoutAccountFields` too.
 */

/** The account fields of a warehouse identity's context (`redactedContext`, `executionTargetContext`). */
const CONTEXT_ACCOUNT_FIELDS = new Set(['account', 'accountLocator', 'accountName', 'organization']);
const IDENTITY_CONTEXT_KEYS = new Set(['redactedContext', 'executionTargetContext']);
/** Keys that only ever hold an account or host. */
const ACCOUNT_KEYS = new Set(['accountOrWorkspace', 'accountOrHost']);

/** A JSON replacer: leaves out every account field of a warehouse identity, and an account mismatch's two values. */
export function withoutAccountFields(key: string, value: unknown): unknown {
  if (ACCOUNT_KEYS.has(key)) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (IDENTITY_CONTEXT_KEYS.has(key)) {
    return Object.fromEntries(Object.entries(record).filter(([field]) => !CONTEXT_ACCOUNT_FIELDS.has(field)));
  }
  if (record.field === 'account' && ('expected' in record || 'actual' in record)) return { field: 'account' };
  return value;
}
