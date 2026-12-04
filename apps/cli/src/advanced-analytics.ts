import { readEnv } from '@zlens/core';

/**
 * THE `advancedAnalytics` SWITCH (advanced analytics contract, section 1) AND
 * THE GATE FOR THE NEW ANSWERS (contract section 5, wave 4).
 *
 * `analysisAnswersEnabled` (below) gates the new answers in Ask and Research:
 * "why did it change" with its second label line, the three follow-ups,
 * forecast, unusual, "since when" and pattern answers, cause and "what if"
 * questions as Not in this data, recipe approval and signing, and the forecast
 * ledger. They are on in both versions (owner, 4 Dec 2026).
 *
 * `advancedAnalyticsEnabled` keeps gating what stays in the app for Snowflake
 * only: forecast tiles and the "unusual" marker on Apps, the expected-range
 * monitor condition, notebook breakdown and forecast cells, and the home
 * page list "What changed since your last visit".
 *
 * `advancedAnalytics` is on only when the ZLens app for Snowflake settings are on (the
 * `snowflakeApp` settings object, which exists only inside a Snowflake
 * container with ZLENS_SNOWFLAKE_APP_SETTINGS on). A test override sets both
 * either way (off: everything is as it was before this build, in both versions):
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

/**
 * The new answers (why it changed, unusual, forecast, since when, patterns) in Ask, in
 * Research and in the App's AI panel. On in both versions (owner, 4 Dec 2026). The same
 * override that sets `advancedAnalytics` turns them off, or on, for a test.
 */
export function analysisAnswersEnabled(input: { override?: boolean; env?: NodeJS.ProcessEnv } = {}): boolean {
  if (typeof input.override === 'boolean') return input.override;
  const fromEnv = advancedAnalyticsTestOverride(input.env);
  if (fromEnv !== undefined) return fromEnv;
  return true;
}
