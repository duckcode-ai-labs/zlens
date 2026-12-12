import { withoutSnowflakeAddresses } from '@zlens/connectors';

/**
 * What the browser may be sent about the warehouse ZLens signs in to (end-to-end run on V18 p25, L1: Settings ›
 * Database showed the Snowflake account identifier).
 *
 * A warehouse identity (`WarehouseTargetIdentityV1.redactedContext`, a saved semantic runtime's
 * `executionTargetContext`, the metadata read's `observedTarget`) keeps the account identifier on the server, where
 * the identity check compares it. It is never shown: Settings, a notebook cell's evidence, an Ask trace and an
 * error's details carry the role, warehouse, database and schema, and the identity's fingerprint, never the
 * account. An error or message names no Snowflake host and none of the account names this server signs in with.
 * Every JSON answer of the local runtime goes through `serializeJSON`, which applies this.
 */

/** The account fields of a warehouse identity's context. */
const CONTEXT_ACCOUNT_FIELDS = ['account', 'accountLocator', 'accountName', 'organization'] as const;

/** Keys whose object value is a warehouse identity's context. */
const IDENTITY_CONTEXT_KEYS = new Set(['redactedContext', 'executionTargetContext']);

/** Keys that only ever hold an account or host, wherever they appear. */
const ACCOUNT_KEYS = new Set(['accountOrWorkspace', 'accountOrHost']);

/**
 * Keys whose text a person reads: an error or a message may quote Snowflake, and Snowflake may name its host. A
 * query's rows are not told apart from these, so a result column named exactly `error` or `message` gets the same
 * care; the person's other data is never changed.
 */
const MESSAGE_KEYS = new Set(['error', 'message']);

/**
 * The account names this server signs in with, read from the environment Snowflake gives the app's container
 * (and that a connection may name as `${SNOWFLAKE_ACCOUNT}`). Read once.
 */
let knownAccountNames: string[] | undefined;
function accountNames(): string[] {
  knownAccountNames ??= [process.env.SNOWFLAKE_ACCOUNT, process.env.SNOWFLAKE_HOST]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  return knownAccountNames;
}

/** For tests: forget the account names read from the environment. */
export function resetScreenSafeAccountNames(): void {
  knownAccountNames = undefined;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function without(value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  if (!fields.some((field) => field in value)) return value;
  const copy = { ...value };
  for (const field of fields) delete copy[field];
  return copy;
}

/**
 * A JSON replacer step: the value at `key` as the browser may see it. A warehouse identity's context loses its
 * account fields; an `accountOrWorkspace` or `accountOrHost` is left out; an account mismatch keeps only its field
 * name (so an error still says what differs); an error or message string loses Snowflake hosts and this server's
 * account names. Anything else is returned as it is.
 */
export function withoutAccountIdentity(key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    if (ACCOUNT_KEYS.has(key)) return undefined;
    return MESSAGE_KEYS.has(key) ? withoutSnowflakeAddresses(value, accountNames()) : value;
  }
  if (!plainObject(value)) return value;
  if (IDENTITY_CONTEXT_KEYS.has(key)) return without(value, CONTEXT_ACCOUNT_FIELDS);
  if (value.field === 'account' && ('expected' in value || 'actual' in value)) return { field: 'account' };
  return value;
}
