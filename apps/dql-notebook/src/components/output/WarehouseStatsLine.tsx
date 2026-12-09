import { useEffect, useState, type CSSProperties } from 'react';
import { api } from '../../api/client';
import { needsLateDpuCount, warehouseStatsLine, type WarehouseStats } from '../../utils/warehouse-stats';

/** How long after a result the DPU count is read again: Athena reports it a few seconds after the statement ends. */
export const LATE_DPU_READ_MS = 3_000;

// One late read per statement on this page, shared by every place that shows it (an answer card and its run details).
const lateReads = new Map<string, Promise<WarehouseStats | null>>();

function readLate(queryId: string): Promise<WarehouseStats | null> {
  let pending = lateReads.get(queryId);
  if (!pending) {
    pending = new Promise<WarehouseStats | null>((resolve) => {
      setTimeout(() => {
        Promise.resolve()
          .then(() => api.readWarehouseStats(queryId))
          .then(resolve, () => resolve(null));
      }, LATE_DPU_READ_MS);
    });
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
 * in yet, the line shows without it, and it is read once more about 3 s later. Nothing for any other warehouse.
 */
export function WarehouseStatsLine({ stats, style }: { stats?: WarehouseStats | null; style?: CSSProperties }): JSX.Element | null {
  const [late, setLate] = useState<WarehouseStats | null>(null);
  const queryId = stats?.queryId;
  const waiting = needsLateDpuCount(stats);
  useEffect(() => {
    setLate(null);
    if (!waiting || !queryId) return undefined;
    let live = true;
    void readLate(queryId).then((read) => {
      if (live && read && read.dpuCount !== undefined) setLate(read);
    });
    return () => { live = false; };
  }, [queryId, waiting]);
  const line = warehouseStatsLine(late ? { ...stats, ...late } : stats);
  if (!line) return null;
  return <span data-testid="warehouse-stats-line" style={style}>{line}</span>;
}
