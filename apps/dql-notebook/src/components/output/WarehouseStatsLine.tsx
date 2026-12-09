import { useEffect, useState, type CSSProperties } from 'react';
import { api } from '../../api/client';
import { needsLateDpuCount, warehouseStatsLine, type WarehouseStats } from '../../utils/warehouse-stats';

/**
 * When the DPU count is read again, in ms after the result. Athena reports it about 10 s after the statement ends (in
 * the live check on Athena it came 10 to 12 s after the result), so it is read until it arrives, for up to half a minute.
 */
export const LATE_DPU_READS_MS = [3_000, 8_000, 15_000, 30_000] as const;

// One late read per statement on this page, shared by every place that shows it (an answer card and its run details).
const lateReads = new Map<string, Promise<WarehouseStats | null>>();

/**
 * The statement's figures once Athena has the DPU count: read at each of `LATE_DPU_READS_MS` until it is there. A read
 * that fails is tried again at the next time; when the server no longer knows the statement, it stops. Resolves with
 * the last figures read (perhaps still with no DPU count), or null.
 */
export function readLateWarehouseStats(queryId: string): Promise<WarehouseStats | null> {
  let pending = lateReads.get(queryId);
  if (!pending) {
    pending = (async () => {
      let last: WarehouseStats | null = null;
      let waited = 0;
      for (const at of LATE_DPU_READS_MS) {
        await new Promise<void>((done) => { setTimeout(done, at - waited); });
        waited = at;
        const read = await Promise.resolve().then(() => api.readWarehouseStats(queryId)).catch(() => undefined);
        if (read === null) return last;
        if (read) {
          last = read;
          if (read.dpuCount !== undefined) return read;
        }
      }
      return last;
    })();
    lateReads.set(queryId, pending);
    if (lateReads.size > 200) lateReads.delete(lateReads.keys().next().value as string);
  }
  return pending;
}

/** Tests: forget the late reads. */
export function resetLateWarehouseStatsForTests(): void {
  lateReads.clear();
}

/**
 * The run details' line for a statement whose warehouse said what it used (Athena): "Athena (DuckDB engine) · 60 DPU
 * · 13.1 s" or "Athena (engine v3) · 19.0 GB scanned". The answer is never held back for it: when the DPU count is not
 * in yet, the line shows without it, and it is read again until it arrives (`LATE_DPU_READS_MS`). Nothing for any other
 * warehouse.
 */
export function WarehouseStatsLine({ stats, style }: { stats?: WarehouseStats | null; style?: CSSProperties }): JSX.Element | null {
  const [late, setLate] = useState<WarehouseStats | null>(null);
  const queryId = stats?.queryId;
  const waiting = needsLateDpuCount(stats);
  useEffect(() => {
    setLate(null);
    if (!waiting || !queryId) return undefined;
    let live = true;
    void readLateWarehouseStats(queryId).then((read) => {
      if (live && read && read.dpuCount !== undefined) setLate(read);
    });
    return () => { live = false; };
  }, [queryId, waiting]);
  const line = warehouseStatsLine(late ? { ...stats, ...late } : stats);
  if (!line) return null;
  return <span data-testid="warehouse-stats-line" style={style}>{line}</span>;
}
