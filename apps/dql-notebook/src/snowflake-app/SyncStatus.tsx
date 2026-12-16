import type { Theme } from '../themes/notebook-theme';
import {
  syncDetail,
  syncDifferenceLines,
  syncSummaryLine,
  syncViewName,
  VERIFIED_QUERY_SYNC_WORDS,
  type VerifiedQuerySync,
} from './sync-status';

/**
 * Whether the answers ZLens sent are in the semantic views (the ZLens app for Snowflake only), as the last import
 * read each view. Two places: a certified answer's page, beside "Send to a semantic view", and the check-up list
 * (Saved queries » Drafts » From Snowflake). Shows nothing when nothing was sent.
 */

function Details({ row, rows, prefix, t }: { row: VerifiedQuerySync; rows: ReadonlyArray<VerifiedQuerySync>; prefix: boolean; t: Theme }) {
  // The page's lines (prefix) sit above the views and their Prepare buttons; the check-up list's do not.
  const detail = syncDetail(row, prefix ? 'page' : 'list');
  const differences = syncDifferenceLines(row);
  if (!detail && !differences.length) return null;
  return (
    <div style={{ color: t.textMuted, marginTop: 2 }}>
      {prefix ? `${syncViewName(row.view, rows)}: ` : ''}{detail}
      {differences.length ? (
        <ul data-testid="sync-differences" style={{ margin: '2px 0 0', paddingLeft: 18, fontFamily: t.fontMono, fontSize: 11, overflowWrap: 'anywhere' }}>
          {differences.map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

/** On a certified answer's page: "In the views: FINANCE_SV: Certified v1, in sync. SALES_SV: not applied yet." */
export function SyncStatusLines({ rows, t }: { rows: ReadonlyArray<VerifiedQuerySync>; t: Theme }) {
  if (!rows.length) return null;
  const off = rows.some((row) => row.status !== 'in_sync');
  return (
    <div data-testid="send-back-sync" role="status" style={{ fontSize: 12, lineHeight: 1.5, marginBottom: 8 }}>
      <div style={{ color: off ? t.warning : t.textSecondary }}>In the views, as the last import read them: {syncSummaryLine(rows)}</div>
      {rows.map((row) => <Details key={`${row.view}:${row.entry}`} row={row} rows={rows} prefix t={t} />)}
    </div>
  );
}

/** What the list adds after the status word: the versions, when they say something. */
function versionNote(row: VerifiedQuerySync): string {
  if (row.status === 'in_sync' && row.viewVersion) return ` Certified v${row.viewVersion}.`;
  if (row.status === 'older_version') return ` It holds Certified v${row.viewVersion ?? '?'}, and v${row.certifiedVersion ?? '?'} is certified.`;
  return '';
}

/** The check-up list: every entry ZLens sent to these views (and any ZLENS_ entry it did not), with its status. */
export function SentFromZlensList({ rows, onOpen, t }: { rows: ReadonlyArray<VerifiedQuerySync>; onOpen: (path: string) => void; t: Theme }) {
  if (!rows.length) return null;
  return (
    <div data-testid="sent-from-zlens" style={{ border: `1px solid ${t.headerBorder}`, borderRadius: 8, background: t.cellBg, padding: '10px 14px', fontSize: 12, lineHeight: 1.5 }}>
      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: t.textMuted, fontFamily: t.font }}>Sent from ZLens</div>
      <div style={{ color: t.textMuted, marginBottom: 6 }}>Certified answers ZLens sent to these views, as the last import read each view. They are ZLens&apos;s own, not drafts.</div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
        {rows.map((row) => (
          <li key={`${row.view}:${row.entry}`} data-testid="sent-from-zlens-row">
            <span style={{ fontFamily: t.fontMono, color: t.textPrimary }}>{syncViewName(row.view, rows)}</span>
            <span style={{ color: t.textMuted }}> · </span>
            <span style={{ fontFamily: t.fontMono, color: t.textSecondary }}>{row.entry}</span>
            {row.answer ? (
              <>
                <span style={{ color: t.textMuted }}> · </span>
                <button type="button" onClick={() => onOpen(row.answer!.path)} style={{ border: 'none', background: 'none', padding: 0, color: t.accent, cursor: 'pointer', fontSize: 12, fontFamily: t.font }}>{row.answer.name}</button>
              </>
            ) : null}
            <span style={{ color: t.textMuted }}>: </span>
            <strong style={{ color: row.status === 'in_sync' ? t.textSecondary : t.warning }}>{VERIFIED_QUERY_SYNC_WORDS[row.status]}.</strong>
            <span style={{ color: t.textSecondary }}>{versionNote(row)}</span>
            <Details row={row} rows={rows} prefix={false} t={t} />
          </li>
        ))}
      </ul>
    </div>
  );
}
