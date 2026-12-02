import { readEnv } from '@zlens/core';

/**
 * THE `advancedAnalytics` SWITCH (advanced analytics contract, section 1).
 *
 * Snowflake-specific analytics (the second label line, "why" inside Ask,
 * certified breakdown recipes, signed findings, and later forecasts and
 * unusual values) must not change the standard open-source version. Every new
 * route, Ask routing change, label line, tile, monitor condition and screen
 * checks this one switch.
 *
 * It is on only when the ZLens app for Snowflake settings are on (the
 * `snowflakeApp` settings object, which exists only inside a Snowflake
 * container with ZLENS_SNOWFLAKE_APP_SETTINGS on). A test override sets it
 * either way:
 * - `advancedAnalytics` in the runtime options (tests), or
 * - ZLENS_ADVANCED_ANALYTICS_TEST=1 (or 0) in the environment, to check the
 *   screens on a laptop with the built CLI. Nothing sets it by default.
 */
export const ADVANCED_ANALYTICS_TEST_ENV = 'ZLENS_ADVANCED_ANALYTICS_TEST';

export function advancedAnalyticsTestOverride(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = readEnv(ADVANCED_ANALYTICS_TEST_ENV, env)?.trim();
  if (!raw) return undefined;
  if (/^(1|true|on|yes)$/i.test(raw)) return true;
  if (/^(0|false|off|no)$/i.test(raw)) return false;
  return undefined;
}

export function advancedAnalyticsEnabled(input: {
  /** Whether the ZLens app for Snowflake settings are on (`snowflakeApp` exists). */
  snowflakeAppSettingsOn: boolean;
  /** The runtime option: a test sets the switch either way. */
  override?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (typeof input.override === 'boolean') return input.override;
  const fromEnv = advancedAnalyticsTestOverride(input.env);
  if (fromEnv !== undefined) return fromEnv;
  return input.snowflakeAppSettingsOn;
}
