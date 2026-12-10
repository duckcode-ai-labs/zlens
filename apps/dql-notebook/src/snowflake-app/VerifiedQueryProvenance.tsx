import { useEffect, useState } from 'react';
import type { Theme } from '../themes/notebook-theme';
import { fetchVerifiedQueryFor, verifiedInSnowflakeLine, verifiedQueryCheckUpLines, verifiedOnDay, type VerifiedQueryCheck } from './verified-queries';

/**
 * A saved query drafted from a Snowflake verified query (the ZLens app for Snowflake only): where it came from, as a
 * plain line ("Verified in Snowflake by X on DATE"), and what its check-up found when it was imported. Who verified
 * it in Snowflake is provenance, never a trust label: the badge beside the name stays Draft until a person
 * certifies it in ZLens. Shows nothing for any other saved query.
 */
export function VerifiedQueryProvenanceView({ entry, t }: { entry: VerifiedQueryCheck; t: Theme }) {
  const lines = verifiedQueryCheckUpLines(entry);
  const checked = verifiedOnDay(entry.checkedAt);
  const needsLook = entry.statuses.some((status) => status === 'broken' || status === 'cant_read' || status === 'empty' || status === 'differs_from_certified');
  return (
    <div data-testid="verified-query-provenance" style={{ fontSize: 11.5, color: t.textMuted, marginTop: 4, lineHeight: 1.5 }}>
      <div>{verifiedInSnowflakeLine(entry)}</div>
      {entry.question ? <div>Their question: {entry.question}</div> : null}
      {lines.length ? (
        <div data-testid="verified-query-checkup" style={{ marginTop: 2, color: needsLook ? t.warning : t.textMuted }}>
          Check-up{checked ? ` (${checked})` : ''}: {lines.join(' ')}
        </div>
      ) : null}
    </div>
  );
}

export function VerifiedQueryProvenance({ blockPath, t }: { blockPath: string; t: Theme }) {
  const [entry, setEntry] = useState<VerifiedQueryCheck | null>(null);
  useEffect(() => {
    let cancelled = false;
    setEntry(null);
    void fetchVerifiedQueryFor(blockPath).then((found) => {
      if (!cancelled) setEntry(found);
    });
    return () => { cancelled = true; };
  }, [blockPath]);
  return entry ? <VerifiedQueryProvenanceView entry={entry} t={t} /> : null;
}
