import { readEnv } from '@zlens/core';

/**
 * THE `powerBiWholeReport` SWITCH (Power BI migration, decision D2).
 *
 * The whole-report Power BI import reads a .pbix's own model (Microsoft's
 * XPress9 decoder in WebAssembly, then the model's metadata), reads PBIP
 * projects packed as a .zip, names reports that connect live to a published
 * model, and joins report visuals to the model's measures and relationships.
 * Until the owner says otherwise it is part of the ZLens app for Snowflake
 * only: the standard open-source version reads a .pbix exactly as before.
 *
 * It is on only when the ZLens app for Snowflake settings are on (the
 * `snowflakeApp` settings object). A test override sets it either way:
 * - `powerBiWholeReport` in the runtime options (tests), or
 * - ZLENS_POWERBI_WHOLE_REPORT_TEST=1 (or 0) in the environment, to try it on
 *   a laptop with the built CLI. Nothing sets it by default.
 */
export const POWERBI_WHOLE_REPORT_TEST_ENV = 'ZLENS_POWERBI_WHOLE_REPORT_TEST';

export function powerBiWholeReportTestOverride(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = readEnv(POWERBI_WHOLE_REPORT_TEST_ENV, env)?.trim();
  if (!raw) return undefined;
  if (/^(1|true|on|yes)$/i.test(raw)) return true;
  if (/^(0|false|off|no)$/i.test(raw)) return false;
  return undefined;
}

export function powerBiWholeReportEnabled(input: {
  /** Whether the ZLens app for Snowflake settings are on (`snowflakeApp` exists). */
  snowflakeAppSettingsOn: boolean;
  /** The runtime option: a test sets the switch either way. */
  override?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (typeof input.override === 'boolean') return input.override;
  const fromEnv = powerBiWholeReportTestOverride(input.env);
  if (fromEnv !== undefined) return fromEnv;
  return input.snowflakeAppSettingsOn;
}

/** What a BI file is read with. Absent options read it as the standard version does. */
export interface BiReadOptions {
  /** The whole-report Power BI import (see above): only when the switch is on. */
  powerBiWholeReport?: boolean;
}
