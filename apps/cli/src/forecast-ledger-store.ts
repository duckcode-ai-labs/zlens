import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseForecastLedgerEntry, type ForecastLedgerEntryV1 } from '@zlens/agent';

/**
 * THE FORECAST LEDGER'S STORE (advanced analytics Phase 2). Both versions: nothing writes or reads it unless the
 * server's gate for the new answers is on (`analysisAnswersEnabled`); with the test override off a project never gets
 * the file.
 *
 * One line per forecast period given, in the project's own local folder (`.dql/local`, which no commit and no History
 * version carries). In the app for Snowflake that folder is on the app's own volume: it never leaves the app. The
 * answer scores the earlier lines against
 * the periods that have happened since (`forecastTrackRecord`).
 */
export const FORECAST_LEDGER_PATH = '.dql/local/analysis/forecast-ledger.jsonl';
/** The ledger keeps at most this many lines, the latest. */
export const FORECAST_LEDGER_MAX_ENTRIES = 5_000;

export function readForecastLedger(projectRoot: string): ForecastLedgerEntryV1[] {
  const path = join(projectRoot, FORECAST_LEDGER_PATH);
  if (!existsSync(path)) return [];
  let text: string;
  try { text = readFileSync(path, 'utf-8'); } catch { return []; }
  const entries: ForecastLedgerEntryV1[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = parseForecastLedgerEntry(JSON.parse(line));
      if (entry) entries.push(entry);
    } catch { /* a broken line is skipped, never fatal */ }
  }
  return entries;
}

/** Keep the forecasts one answer gave. Best effort: an answer is never lost because its ledger line was not written. */
export function appendForecastLedger(projectRoot: string, entries: ForecastLedgerEntryV1[]): void {
  if (!entries.length) return;
  const path = join(projectRoot, FORECAST_LEDGER_PATH);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), 'utf-8');
  const all = readForecastLedger(projectRoot);
  if (all.length > FORECAST_LEDGER_MAX_ENTRIES) {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, all.slice(-FORECAST_LEDGER_MAX_ENTRIES).map((entry) => `${JSON.stringify(entry)}\n`).join(''), 'utf-8');
    renameSync(temp, path);
  }
}
