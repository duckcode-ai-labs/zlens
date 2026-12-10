import { useState } from 'react';
import { requestJson, requestLong } from '../../api/client';
import { verifiedQueriesImportLine, type VerifiedQueriesSummary } from '../../snowflake-app/verified-queries';
import { syncImportLine, type VerifiedQuerySync, type VerifiedQuerySyncSummary } from '../../snowflake-app/sync-status';
import type { themes } from '../../themes/notebook-theme';

/**
 * "Import my Snowflake semantic views", in the setup of the ZLens app for
 * Snowflake, next to "read these tables" (decision D14). Only the app shows it:
 * SetupOnboarding renders it in the app's setup, and its routes answer only there.
 */

type Theme = (typeof themes)[keyof typeof themes];

export interface SemanticViewListed {
  database: string;
  schema: string;
  name: string;
  comment?: string;
  imported: boolean;
}

export interface SemanticViewsListResponse {
  views: SemanticViewListed[];
  grant: string;
  error?: string;
}

export interface SemanticViewReport {
  view: string;
  imported: { tables: number; relationships: number; dimensions: number; metrics: number; nonAdditiveMetrics: number };
  leftOut: Array<{ kind: string; name: string; reason: string }>;
  warnings: string[];
}

export interface SemanticViewsImportResponse {
  counts: Record<string, number>;
  views: SemanticViewReport[];
  skippedViews: Array<{ view: string; filePath: string }>;
  unreadableBaseTables: Array<{ view: string; table: string }>;
  removedViews: string[];
  /** The views' verified queries, drafted, with their check-up (the server drafts them in the app). */
  verifiedQueries?: { summary: VerifiedQueriesSummary; removed?: string[] };
  /** Whether the answers ZLens sent to these views are in them (the server reads the views' ZLENS_ entries). */
  sync?: { rows: VerifiedQuerySync[]; summary: VerifiedQuerySyncSummary };
}

const viewKey = (view: Pick<SemanticViewListed, 'database' | 'schema' | 'name'>) => `${view.database}.${view.schema}.${view.name}`;
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** One plain sentence per view: what it gave the model. */
export function viewSummary(report: SemanticViewReport): string {
  const { metrics, dimensions, relationships, tables, nonAdditiveMetrics } = report.imported;
  if (metrics + dimensions + tables === 0) return 'Nothing imported.';
  const parts = [plural(metrics, 'metric'), plural(dimensions, 'dimension'), plural(tables, 'table')];
  if (relationships) parts.push(plural(relationships, 'join'));
  const sentence = `${parts.join(', ')}.`;
  return nonAdditiveMetrics
    ? `${sentence} ${plural(nonAdditiveMetrics, 'metric does', 'metrics do')} not add up over time or another dimension; ZLens never sums ${nonAdditiveMetrics === 1 ? 'it' : 'them'} across that.`
    : sentence;
}

/** The headline after an import. */
export function importHeadline(result: SemanticViewsImportResponse): string {
  const metrics = result.counts.metric ?? 0;
  const dimensions = (result.counts.dimension ?? 0) + (result.counts.time_dimension ?? 0);
  const views = result.views.filter((view) => view.imported.tables > 0).length;
  if (views === 0) return 'Nothing was imported.';
  return `Imported ${plural(metrics, 'metric')} and ${plural(dimensions, 'dimension')} from ${plural(views, 'view')}.`;
}

export function SemanticViewImportView({
  t,
  open,
  loading,
  list,
  chosen,
  importing,
  result,
  error,
  onOpen,
  onToggle,
  onImport,
  onRefresh,
}: {
  t: Theme;
  open: boolean;
  loading: boolean;
  list: SemanticViewsListResponse | null;
  chosen: ReadonlySet<string>;
  importing: boolean;
  result: SemanticViewsImportResponse | null;
  error: string | null;
  onOpen: () => void;
  onToggle: (key: string) => void;
  onImport: () => void;
  onRefresh: () => void;
}) {
  const muted = { fontSize: 11.5, color: t.textSecondary, lineHeight: 1.55 } as const;
  const button = (primary: boolean, disabled = false) => ({
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 30, padding: '0 12px', borderRadius: 7, fontSize: 12, fontWeight: 650,
    border: primary ? 'none' : `1px solid ${t.headerBorder}`, background: primary ? t.accent : t.cellBg, color: primary ? '#fff' : t.textSecondary,
    cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1, fontFamily: t.font,
  } as const);
  const code = { margin: '6px 0 0', padding: '8px 10px', borderRadius: 7, border: `1px solid ${t.cellBorder}`, background: t.editorBg, color: t.textPrimary, fontFamily: t.fontMono, fontSize: 10.5, whiteSpace: 'pre-wrap' } as const;
  const views = list?.views ?? [];
  return (
    <section aria-labelledby="zlens-semantic-view-import-title" style={{ border: `1px solid ${t.headerBorder}`, background: t.cellBg, borderRadius: 10, padding: '12px 13px', display: 'flex', flexDirection: 'column', gap: 9, fontFamily: t.font }}>
      <div>
        <h3 id="zlens-semantic-view-import-title" style={{ margin: 0, fontSize: 13.5, fontWeight: 750, color: t.textPrimary }}>Import my Snowflake semantic views</h3>
        <div style={{ ...muted, marginTop: 3 }}>
          Already defined metrics and dimensions in Snowflake semantic views? Import them into the ZLens model, so answers and breakdowns start from your definitions. Imported metrics answer as From Metrics until you certify them.
        </div>
      </div>
      {!open ? (
        <div><button type="button" style={button(false)} onClick={onOpen}>Show my semantic views</button></div>
      ) : loading ? (
        <div role="status" style={muted}>Looking for the semantic views ZLens can see…</div>
      ) : views.length === 0 ? (
        <div style={muted}>
          {list?.error ? <div role="alert" style={{ color: 'var(--status-error)' }}>ZLens could not list semantic views: {list.error}</div> : null}
          <div>ZLens sees no semantic view. Your Snowflake admin grants it with this line, with your database and schema in place of MY_DB and MY_SCHEMA:</div>
          <pre style={code}>{list?.grant ?? ''}</pre>
          <div style={{ marginTop: 6 }}><button type="button" style={button(false)} onClick={onRefresh}>Look again</button></div>
        </div>
      ) : (
        <>
          <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
            <legend style={{ ...muted, padding: 0, marginBottom: 4 }}>Tick the views to import. Importing again replaces the last import: a view you untick leaves the model.</legend>
            {views.map((view) => {
              const key = viewKey(view);
              const id = `zlens-semantic-view-${key.replace(/[^A-Za-z0-9_-]/g, '_')}`;
              return (
                <label key={key} htmlFor={id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, color: t.textPrimary, cursor: 'pointer' }}>
                  <input id={id} type="checkbox" checked={chosen.has(key)} onChange={() => onToggle(key)} disabled={importing} style={{ marginTop: 2 }} />
                  <span>
                    <span style={{ fontFamily: t.fontMono, fontSize: 11.5 }}>{key}</span>
                    {view.imported ? <span style={{ marginLeft: 6, fontSize: 10.5, color: t.textMuted }}>imported</span> : null}
                    {view.comment ? <span style={{ display: 'block', fontSize: 11, color: t.textMuted }}>{view.comment}</span> : null}
                  </span>
                </label>
              );
            })}
          </fieldset>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <button type="button" style={button(true, importing || chosen.size === 0)} disabled={importing || chosen.size === 0} onClick={onImport}>
              {importing ? 'Importing…' : `Import ${plural(chosen.size, 'view')}`}
            </button>
            {/* A semantic view added in Snowflake later shows up here without reloading the page (bug B15). */}
            <button type="button" style={button(false, importing)} disabled={importing} onClick={onRefresh}>Look again</button>
            {importing ? <span role="status" style={muted}>Reading each view&apos;s definition. No table is scanned.</span> : null}
          </div>
        </>
      )}
      {error ? <div role="alert" style={{ fontSize: 11.5, color: 'var(--status-error)', lineHeight: 1.5 }}>{error}</div> : null}
      {result ? <ImportResult t={t} result={result} /> : null}
    </section>
  );
}

function ImportResult({ t, result }: { t: Theme; result: SemanticViewsImportResponse }) {
  const muted = { fontSize: 11.5, color: t.textSecondary, lineHeight: 1.55 } as const;
  return (
    <div aria-live="polite" style={{ borderTop: `1px solid ${t.headerBorder}`, paddingTop: 9, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <strong style={{ fontSize: 12.5, color: t.textPrimary }}>{importHeadline(result)}</strong>
      {result.verifiedQueries && verifiedQueriesImportLine(result.verifiedQueries.summary) ? (
        <div data-testid="verified-queries-line" style={{ fontSize: 12, color: t.textPrimary, lineHeight: 1.5 }}>
          {verifiedQueriesImportLine(result.verifiedQueries.summary)}
          {result.verifiedQueries.summary.drafted ? <span style={{ color: t.textSecondary }}> Review them in Saved queries » Drafts » From Snowflake. They are drafts until you certify them.</span> : null}
        </div>
      ) : null}
      {result.sync && syncImportLine(result.sync.summary) ? (
        <div data-testid="verified-queries-sync-line" style={{ fontSize: 12, color: t.textPrimary, lineHeight: 1.5 }}>
          {syncImportLine(result.sync.summary)}
          <span style={{ color: t.textSecondary }}> Each certified answer&apos;s page says which view holds which version.</span>
        </div>
      ) : null}
      {result.verifiedQueries?.removed?.length ? (
        <div style={muted}>
          Removed {result.verifiedQueries.removed.length === 1 ? '1 draft' : `${result.verifiedQueries.removed.length} drafts`} nobody had changed, because {result.verifiedQueries.removed.length === 1 ? 'its verified query is' : 'their verified queries are'} no longer in Snowflake: {result.verifiedQueries.removed.join(', ')}.
        </div>
      ) : null}
      {result.views.map((report) => (
        <div key={report.view} style={muted}>
          <div><span style={{ fontFamily: t.fontMono, color: t.textPrimary }}>{report.view}</span>: {viewSummary(report)}</div>
          {report.leftOut.length ? (
            <div style={{ marginTop: 3 }}>
              Left out:
              <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                {report.leftOut.map((item) => <li key={`${item.kind}:${item.name}`}><span style={{ fontFamily: t.fontMono }}>{item.name}</span> ({item.kind.replace(/_/g, ' ')}): {item.reason}.</li>)}
              </ul>
            </div>
          ) : null}
          {report.warnings.map((warning) => <div key={warning} style={{ marginTop: 3 }}>Note: {warning}.</div>)}
        </div>
      ))}
      {result.skippedViews.map((skipped) => (
        <div key={skipped.view} style={muted}><span style={{ fontFamily: t.fontMono }}>{skipped.view}</span> was not imported: {skipped.filePath} already exists in this project. Rename or remove it, then import again.</div>
      ))}
      {result.unreadableBaseTables.length ? (
        <div style={muted}>
          ZLens cannot read these base tables yet, so their metrics will not answer until your Snowflake admin grants their database and schema (as for tables in Settings » Database): {result.unreadableBaseTables.map((item) => item.table).join(', ')}.
        </div>
      ) : null}
      {result.removedViews.length ? <div style={muted}>Removed from the model, because they were not ticked: {result.removedViews.join(', ')}.</div> : null}
    </div>
  );
}

/** The card with its data: lists the views on demand, imports the ticked ones. */
export function SemanticViewImportCard({ t }: { t: Theme }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [list, setList] = useState<SemanticViewsListResponse | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<SemanticViewsImportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const listed = await requestJson<SemanticViewsListResponse>('/api/snowflake-app/semantic-views');
      setList(listed);
      // The imported views come ticked; Look again keeps what the person ticked, for views still listed.
      setChosen((current) => new Set(listed.views.filter((view) => view.imported || current.has(viewKey(view))).map(viewKey)));
    } catch (failure) {
      setList(null);
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  };
  const toggle = (key: string) => setChosen((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const runImport = async () => {
    const views = (list?.views ?? []).filter((view) => chosen.has(viewKey(view))).map(({ database, schema, name }) => ({ database, schema, name }));
    if (!views.length) return;
    setImporting(true);
    setError(null);
    setResult(null);
    try {
      const imported = await requestLong<SemanticViewsImportResponse>('/api/snowflake-app/semantic-views/import', { method: 'POST', body: JSON.stringify({ views }) });
      setResult(imported);
      setList((current) => current ? { ...current, views: current.views.map((view) => ({ ...view, imported: chosen.has(viewKey(view)) })) } : current);
    } catch (failure) {
      setError(`The import did not finish: ${failure instanceof Error ? failure.message : String(failure)}`);
    } finally {
      setImporting(false);
    }
  };

  return (
    <SemanticViewImportView
      t={t}
      open={open}
      loading={loading}
      list={list}
      chosen={chosen}
      importing={importing}
      result={result}
      error={error}
      onOpen={() => void load()}
      onToggle={toggle}
      onImport={() => void runImport()}
      onRefresh={() => void load()}
    />
  );
}
