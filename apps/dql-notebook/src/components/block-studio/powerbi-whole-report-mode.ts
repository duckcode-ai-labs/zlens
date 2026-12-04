import { useSyncExternalStore } from 'react';

/**
 * The server's `powerBiWholeReport` switch, as the page knows it: the launch check
 * (`/api/onboarding/launch` → `powerBiWholeReport`) sets it, and it is on only in the ZLens app for Snowflake
 * (or under the server's explicit test override). With it, Import also takes a .zip of Power BI projects
 * (PBIP). Off, Import takes exactly the files it always did.
 */
let wholeReport = false;
const listeners = new Set<() => void>();

export function isPowerBiWholeReport(): boolean {
  return wholeReport;
}

/** Set from the launch check (and by tests). */
export function setPowerBiWholeReport(value: boolean): void {
  if (wholeReport === value) return;
  wholeReport = value;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePowerBiWholeReport(): boolean {
  return useSyncExternalStore(subscribe, isPowerBiWholeReport, isPowerBiWholeReport);
}

/** The files Import's upload takes: SQL, Tableau and Power BI files, and with the switch a .zip of Power BI projects. */
export function importableUpload(name: string, on: boolean): boolean {
  return /\.(?:sql|twb|twbx|pbit|pbix|tmdl|bim)$/i.test(name) || (on && /\.zip$/i.test(name));
}

/** The zipped ones go up base64-encoded. */
export function uploadAsBase64(name: string, on: boolean): boolean {
  return /\.(?:twbx|pbit|pbix)$/i.test(name) || (on && /\.zip$/i.test(name));
}

/** The upload's `accept` list. */
export function importUploadAccept(on: boolean): string {
  return `.sql,.twb,.twbx,.pbit,.pbix,.tmdl,.bim,${on ? '.zip,' : ''}text/sql,text/plain`;
}
