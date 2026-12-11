import { useCallback, useEffect, useState } from 'react';
import type { Theme } from '../themes/notebook-theme';
import {
  deploymentLine,
  downloadText,
  fetchSendBack,
  lastSendLine,
  prepareSendBack,
  preparedLine,
  SEND_BACK_DEPLOYMENT_WORDS,
  SEND_BACK_INTRO,
  SEND_BACK_REMOVE_INTRO,
  shownCell,
  type SendBackDeployment,
  type SendBackOverview,
  type SendBackPrepared,
  type SendBackResultSample,
} from './send-back';
import { SyncStatusLines } from './SyncStatus';

/**
 * "Send to a semantic view" on a certified saved query's page: the ZLens app for Snowflake only. For each semantic
 * view the app imported: how the view is kept (asked once), the last send, and Prepare. The result is a script to
 * run, or the entry for Git, or why ZLens will not send it (with both answers when the test found a difference).
 * ZLens never changes the view. Shows nothing when there is nothing to send to.
 */
export interface SendToSemanticViewState {
  /** The view a choice of Git or Snowflake is asked for. */
  choosing?: string;
  /** The view being prepared. */
  working?: string;
  result?: SendBackPrepared;
  error?: string;
}

const button = (t: Theme, primary = false): React.CSSProperties => ({
  height: 28,
  padding: '0 11px',
  borderRadius: 7,
  border: `1px solid ${primary ? t.accent : t.headerBorder}`,
  background: primary ? t.accent : t.cellBg,
  color: primary ? '#fff' : t.textSecondary,
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: t.font,
});

function ResultTable({ title, sample, t }: { title: string; sample: SendBackResultSample; t: Theme }) {
  const rows = sample.rows.slice(0, 5);
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 11.5, fontWeight: 600, color: t.textSecondary, marginBottom: 4 }}>{title} ({sample.rowCount.toLocaleString('en-US')} {sample.rowCount === 1 ? 'row' : 'rows'})</div>
      <table style={{ borderCollapse: 'collapse', fontSize: 11.5, fontFamily: t.fontMono, color: t.textSecondary }}>
        <thead>
          <tr>{sample.columns.map((column) => <th key={column} style={{ textAlign: 'left', padding: '2px 8px 2px 0', color: t.textMuted, fontWeight: 600 }}>{column}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>{sample.columns.map((column) => <td key={column} style={{ padding: '2px 8px 2px 0' }}>{shownCell(row[column])}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CodeBox({ label, text, fileName, type, t }: { label: string; text: string; fileName?: string; type?: string; t: Theme }) {
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <span style={{ fontSize: 11.5, fontWeight: 600, color: t.textSecondary }}>{label}</span>
        <button type="button" style={button(t)} onClick={() => void navigator.clipboard?.writeText(text)}>Copy</button>
        {fileName ? <button type="button" style={button(t)} onClick={() => downloadText(fileName, text, type)}>Download</button> : null}
      </div>
      <pre style={{ margin: 0, maxHeight: 280, overflow: 'auto', padding: 10, borderRadius: 8, border: `1px solid ${t.headerBorder}`, background: t.cellBg, fontSize: 11, fontFamily: t.fontMono, color: t.textPrimary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
    </div>
  );
}

function PreparedResult({ result, t }: { result: SendBackPrepared; t: Theme }) {
  if (result.status === 'needs_deployment') return null;
  const test = result.test;
  const testLine = test ? (
    <div data-testid="send-back-test" style={{ fontSize: 12, color: test.same ? t.textSecondary : t.warning, marginTop: 6 }}>
      Test before sending: {test.detail}{test.columnNames ? ` ${test.columnNames}` : ''}
    </div>
  ) : null;
  if (result.status === 'refused') {
    return (
      <div data-testid="send-back-refused" role="status" style={{ marginTop: 8 }}>
        <div style={{ fontSize: 12, color: t.warning }}>Not sent to {result.view}. {result.reason}</div>
        {testLine}
        {test && !test.same ? (
          <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginTop: 8 }}>
            <ResultTable title="In the view's names" sample={test.view} t={t} />
            <ResultTable title="The certified answer" sample={test.certified} t={t} />
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div data-testid="send-back-ready" style={{ marginTop: 8 }}>
      <div style={{ fontSize: 12, color: t.textSecondary }}>{preparedLine(result)}</div>
      {result.lineNote ? <div data-testid="send-back-line-note" style={{ fontSize: 12, color: t.warning, marginTop: 4 }}>{result.lineNote}</div> : null}
      {testLine}
      {result.script ? <CodeBox label="Script" text={result.script} {...(result.scriptFileName ? { fileName: result.scriptFileName } : {})} type="application/sql" t={t} /> : null}
      {result.git ? (
        <>
          <CodeBox label="Entry for verified_queries in the view's YAML" text={result.git.entryYaml} fileName={result.git.fileName} type="application/yaml" t={t} />
          <CodeBox label="The same entry as DDL" text={result.git.ddl} t={t} />
          <div data-testid="send-back-ddl-note" style={{ fontSize: 11.5, color: t.textMuted, marginTop: 4 }}>{result.git.ddlNote}</div>
        </>
      ) : null}
      {result.removeNote ? <div style={{ fontSize: 12, color: t.textSecondary, marginTop: 6 }}>{result.removeNote}</div> : null}
    </div>
  );
}

export function SendToSemanticViewView({
  overview,
  state,
  onPrepare,
  onChoose,
  onChangeChoice,
  t,
}: {
  overview: SendBackOverview;
  state: SendToSemanticViewState;
  onPrepare: (view: string, action: 'send' | 'remove') => void;
  onChoose: (view: string, deployment: SendBackDeployment) => void;
  onChangeChoice: (view: string) => void;
  t: Theme;
}) {
  const removable = overview.views.filter((view) => view.canRemove);
  const sync = overview.sync ?? [];
  if (!overview.views.length || (!overview.answer.certified && !removable.length && !sync.length)) return null;
  const views = overview.answer.certified ? overview.views : removable;
  const action: 'send' | 'remove' = overview.answer.certified ? 'send' : 'remove';
  return (
    <div data-testid="send-to-semantic-view">
      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: t.textMuted, marginBottom: 8, fontFamily: t.font }}>Send to a semantic view</div>
      {/* Whether each view holds what was sent, as the last import read it. */}
      <SyncStatusLines rows={sync} t={t} />
      {views.length ? (
        <div style={{ fontSize: 12, color: t.textMuted, marginBottom: 8, lineHeight: 1.5 }}>
          {action === 'send' ? SEND_BACK_INTRO : SEND_BACK_REMOVE_INTRO}
          {action === 'send' && overview.answer.entryName ? ` It is sent as ${overview.answer.entryName}${overview.answer.question ? `, with the question "${overview.answer.question}"` : ''}.` : ''}
        </div>
      ) : null}
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {views.map((view) => (
          <li key={view.view} data-testid="send-back-view" style={{ fontSize: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: t.fontMono, color: t.textPrimary, fontWeight: 600 }}>{view.view}</span>
              <span style={{ color: t.textMuted }}>
                {deploymentLine(view.deployment)}
                {view.deployment ? <> · <button type="button" onClick={() => onChangeChoice(view.view)} style={{ border: 'none', background: 'none', padding: 0, color: t.accent, cursor: 'pointer', fontSize: 12, fontFamily: t.font }}>change</button></> : null}
              </span>
              <button type="button" disabled={state.working === view.view} style={{ ...button(t, true), opacity: state.working === view.view ? 0.7 : 1 }} onClick={() => onPrepare(view.view, action)}>
                {state.working === view.view ? 'Testing...' : action === 'send' ? 'Prepare' : 'Prepare removal'}
              </button>
            </div>
            {view.last ? <div style={{ color: t.textMuted, marginTop: 2 }}>{lastSendLine(view.last)}</div> : null}
            {state.choosing === view.view ? (
              <div data-testid="send-back-choose" style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ color: t.textSecondary }}>How is this view kept? ZLens asks once and remembers it for this view.</div>
                {(['snowflake', 'git'] as const).map((deployment) => (
                  <div key={deployment} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <button type="button" style={button(t)} onClick={() => onChoose(view.view, deployment)}>{SEND_BACK_DEPLOYMENT_WORDS[deployment].label}</button>
                    <span style={{ color: t.textMuted, lineHeight: 1.5 }}>{SEND_BACK_DEPLOYMENT_WORDS[deployment].detail}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {state.result && state.result.view === view.view ? <PreparedResult result={state.result} t={t} /> : null}
          </li>
        ))}
      </ul>
      {state.error ? <div role="alert" style={{ fontSize: 12, color: t.error, marginTop: 8 }}>{state.error}</div> : null}
    </div>
  );
}

export function SendToSemanticView({ blockPath, t }: { blockPath: string; t: Theme }) {
  const [overview, setOverview] = useState<SendBackOverview | null>(null);
  const [state, setState] = useState<SendToSemanticViewState>({});
  const load = useCallback(() => {
    let cancelled = false;
    void fetchSendBack(blockPath).then((found) => {
      if (!cancelled) setOverview(found);
    });
    return () => { cancelled = true; };
  }, [blockPath]);
  useEffect(() => {
    setOverview(null);
    setState({});
    return load();
  }, [load]);

  const run = (view: string, action: 'send' | 'remove', deployment?: SendBackDeployment) => {
    setState({ working: view });
    void prepareSendBack({ path: blockPath, view, action, ...(deployment ? { deployment } : {}) })
      .then((result) => {
        setState(result.status === 'needs_deployment' ? { choosing: view } : { result });
        if (result.status !== 'needs_deployment') load();
      })
      .catch((failure: unknown) => setState({ error: `ZLens could not prepare it: ${failure instanceof Error ? failure.message : String(failure)}` }));
  };
  if (!overview) return null;
  return (
    <SendToSemanticViewView
      overview={overview}
      state={state}
      onPrepare={(view, chosen) => run(view, chosen)}
      onChoose={(view, deployment) => run(view, overview.answer.certified ? 'send' : 'remove', deployment)}
      onChangeChoice={(view) => setState({ choosing: view })}
      t={t}
    />
  );
}
