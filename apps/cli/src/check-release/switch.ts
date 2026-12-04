import { readEnv } from '@zlens/core';

/**
 * THE `checkRelease` SWITCH (check release, build plan 4 Dec 2026).
 *
 * The check release lets a team that moved a Tableau or Power BI report to
 * Snowflake bring the new tiles' SQL into ZLens, check each tile against the
 * old report's exports, certify all that match, and open the tiles as a ZLens
 * page. It is a feature of the ZLens app for Snowflake and must not change the
 * standard open-source version: every `/api/check-release/*` route, the launch
 * check's `checkRelease` and the screen check this one switch.
 *
 * It is on only when the ZLens app for Snowflake settings are on (the
 * `snowflakeApp` settings object, which exists only inside a Snowflake
 * container with ZLENS_SNOWFLAKE_APP_SETTINGS on). A test override sets it
 * either way:
 * - `checkRelease` in the runtime options (tests), or
 * - ZLENS_CHECK_RELEASE_TEST=1 (or 0) in the environment, to check the screens
 *   on a laptop with the built CLI. Nothing sets it by default.
 */
export const CHECK_RELEASE_TEST_ENV = 'ZLENS_CHECK_RELEASE_TEST';

export function checkReleaseTestOverride(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = readEnv(CHECK_RELEASE_TEST_ENV, env)?.trim();
  if (!raw) return undefined;
  if (/^(1|true|on|yes)$/i.test(raw)) return true;
  if (/^(0|false|off|no)$/i.test(raw)) return false;
  return undefined;
}

export function checkReleaseEnabled(input: {
  /** Whether the ZLens app for Snowflake settings are on (`snowflakeApp` exists). */
  snowflakeAppSettingsOn: boolean;
  /** The runtime option: a test sets the switch either way. */
  override?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (typeof input.override === 'boolean') return input.override;
  const fromEnv = checkReleaseTestOverride(input.env);
  if (fromEnv !== undefined) return fromEnv;
  return input.snowflakeAppSettingsOn;
}
