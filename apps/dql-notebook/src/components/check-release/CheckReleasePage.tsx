import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, CheckCircle2, CircleDashed, FileSpreadsheet, LayoutDashboard, Plus, ShieldCheck, XCircle } from 'lucide-react';
import {
  checkReleaseApi,
  fileAsUpload,
  type CertifyOutcome,
  type CheckChecklist,
  type CheckSummary,
  type CheckTool,
  type ChecklistRow,
  type CompareResult,
  type ExportForm,
  type ExportToCompare,
  type ReadinessReport,
} from '../../api/check-release';
import { api } from '../../api/client';
import { useDispatch, useNotebookStore } from '../../store/NotebookStore';
import { themes, type Theme } from '../../themes/notebook-theme';
import { CHECK_WORDS, columnsWords, exportFileProblem, formProblems, parseKeys, parsePairs, sheetFromFileName, stateLabel, toolWords } from './check-release-words';

/**
 * Check a moved report (the ZLens app for Snowflake only): bring in the new dashboard's SQL, compare each tile with
 * the old report's export, certify the tiles that match, and open them as a page where each tile says Certified or
 * Draft, not checked. A readiness report reads the old workbooks first. The page never says a report was converted
 * or is equivalent: only that tiles match the export on these cells.
 */
type Tab = 'check' | 'readiness';

export function CheckReleasePage(): JSX.Element {
  const themeMode = useNotebookStore((state) => state.themeMode);
  const t = themes[themeMode];
  const [tab, setTab] = useState<Tab>('check');
  return (
    <main style={{ flex: 1, minWidth: 0, overflow: 'auto', background: t.appBg, color: t.textPrimary, fontFamily: t.font }} data-testid="check-release-page">
      <div style={{ maxWidth: 1_120, margin: '0 auto', padding: '26px 28px 48px', display: 'grid', gap: 18 }}>
        <header style={{ display: 'grid', gap: 6 }}>
          <span style={{ fontSize: 11.5, fontWeight: 650, letterSpacing: 0.4, color: t.textMuted, textTransform: 'uppercase' }}>Apps</span>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 650 }}>{CHECK_WORDS.title}</h1>
          <p style={muted(t, { margin: 0, maxWidth: 760 })}>{CHECK_WORDS.intro}</p>
        </header>
        <div role="tablist" style={{ display: 'flex', gap: 6, borderBottom: `1px solid ${t.cellBorder}` }}>
          {(['check', 'readiness'] as const).map((value) => (
            <button key={value} type="button" role="tab" aria-selected={tab === value} onClick={() => setTab(value)} style={tabButton(t, tab === value)}>
              {value === 'check' ? 'Check a report' : 'Readiness report'}
            </button>
          ))}
        </div>
        {tab === 'check' ? <Checks t={t} /> : <Readiness t={t} />}
      </div>
    </main>
  );
}

// ── Checks ─────────────────────────────────────────────────────────────────

function Checks({ t }: { t: Theme }): JSX.Element {
  const [runs, setRuns] = useState<CheckSummary[] | null>(null);
  const [active, setActive] = useState<CheckChecklist | null>(null);
  /** What bringing in the tiles said (tiles reused or left out), shown above the check it started. */
  const [startNotes, setStartNotes] = useState<string[]>([]);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshList = useCallback(() => {
    checkReleaseApi.list().then((list) => setRuns(list.runs)).catch((failure: unknown) => setError(message(failure)));
  }, []);
  useEffect(refreshList, [refreshList]);
  const open = (id: string) => {
    setError(null);
    checkReleaseApi.get(id).then((answer) => { setActive(answer.run); setStartNotes([]); setStarting(false); }).catch((failure: unknown) => setError(message(failure)));
  };
  if (active) {
    return (
      <CheckView
        t={t}
        run={active}
        notes={startNotes}
        onChange={(run) => { setActive(run); refreshList(); }}
        onBack={() => { setActive(null); setStartNotes([]); refreshList(); }}
      />
    );
  }
  if (starting || (runs !== null && runs.length === 0)) {
    return (
      <StartCheck
        t={t}
        {...(runs?.length ? { onCancel: () => setStarting(false) } : {})}
        onStarted={(run, notes) => { setActive(run); setStartNotes(notes); setStarting(false); refreshList(); }}
      />
    );
  }
  return (
    <section style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h2 style={sectionTitle()}>Your checks</h2>
        <div style={{ flex: 1 }} />
        <button type="button" style={button(t, true, true)} onClick={() => setStarting(true)} data-testid="check-release-new">
          <Plus size={13} aria-hidden="true" /> New check
        </button>
      </div>
      {error ? <Notice t={t} tone="error">{error}</Notice> : null}
      {runs === null ? <p style={muted(t)}>Loading your checks…</p> : (
        <div style={{ border: `1px solid ${t.cellBorder}`, borderRadius: 12, background: t.cellBg }}>
          {runs.map((run, index) => (
            <button
              key={run.id}
              type="button"
              onClick={() => open(run.id)}
              style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 12, padding: '12px 14px', border: 'none', borderTop: index ? `1px solid ${t.cellBorder}` : 'none', background: 'transparent', color: t.textPrimary, cursor: 'pointer', textAlign: 'left', font: `500 13px ${t.font}` }}
            >
              <FileSpreadsheet size={15} aria-hidden="true" color={t.textSecondary} />
              <span style={{ fontWeight: 650 }}>{run.report}</span>
              <span style={muted(t)}>{toolWords(run.tool).tool} · {plural(run.tiles, 'tile')} · {plural(run.exports, 'export')} compared</span>
              <div style={{ flex: 1 }} />
              {run.page ? <span style={muted(t)}>Page built</span> : null}
              <span style={muted(t)}>{new Date(run.createdAt).toLocaleDateString()}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** Certify refuses a saved query without an owner, so the tiles get one when they are brought in. */
const OWNER_HINT = 'Who answers for these tiles: a name, email or team. Certify needs it.';

const SQL_EXAMPLE = `-- name: Revenue by Region
SELECT region, SUM(amount) AS revenue FROM orders GROUP BY region;

-- name: Total Revenue
SELECT SUM(amount) AS total_revenue FROM orders;`;

function StartCheck({ t, onStarted, onCancel }: { t: Theme; onStarted: (run: CheckChecklist, notes: string[]) => void; onCancel?: () => void }): JSX.Element {
  const [report, setReport] = useState('');
  const [tool, setTool] = useState<CheckTool>('tableau');
  const [domain, setDomain] = useState('');
  const [owner, setOwner] = useState('');
  const ownerTyped = useRef(false);
  const [sql, setSql] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Certify needs an owner on each saved query: the person checking, from who is signed in, as the import does.
  useEffect(() => {
    let cancelled = false;
    api.getIdentity()
      .then((identity) => { if (!cancelled && identity?.owner && !ownerTyped.current) setOwner(identity.owner); })
      .catch(() => { /* identity is optional: the owner is then typed */ });
    return () => { cancelled = true; };
  }, []);
  const statements = (sql.match(/^\s*--\s*name\s*:/gim) ?? []).length;
  const ready = report.trim().length > 0 && owner.trim().length > 0 && statements > 0 && !busy;
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const started = await checkReleaseApi.start({ report: report.trim(), tool, sql, domain, owner: owner.trim() });
      onStarted(started.run, started.notes);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section style={card(t)} data-testid="check-release-start">
      <Step t={t} number={1} title="Bring in the new dashboard's tiles" />
      <p style={muted(t, { margin: 0 })}>
        Paste the SQL of each tile on the new Snowflake dashboard, with a <code>-- name:</code> line above each statement. Name each tile as its
        worksheet or visual is named in the old report: that is how its export finds it. Each statement becomes a saved query draft.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)', gap: 12 }}>
        <Field t={t} label="The report you are checking">
          <input value={report} onChange={(event) => setReport(event.target.value)} placeholder="Sales review" style={input(t)} aria-label="Report name" />
        </Field>
        <Field t={t} label="The old report is in">
          <div style={{ display: 'flex', gap: 6 }}>
            {(['tableau', 'powerbi'] as const).map((value) => (
              <button key={value} type="button" onClick={() => setTool(value)} aria-pressed={tool === value} style={toggle(t, tool === value)}>{toolWords(value).tool}</button>
            ))}
          </div>
        </Field>
        <Field t={t} label="Domain (optional)">
          <input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder="sales" style={input(t)} aria-label="Domain" />
        </Field>
        <Field t={t} label="Owner">
          <input value={owner} onChange={(event) => { ownerTyped.current = true; setOwner(event.target.value); }} placeholder={OWNER_HINT} style={input(t)} aria-label="Owner" />
        </Field>
      </div>
      {report.trim() && statements > 0 && !owner.trim() ? <p style={muted(t, { margin: 0 })}>{OWNER_HINT}</p> : null}
      <Field t={t} label={`Tiles' SQL${statements ? ` · ${plural(statements, 'tile')}` : ''}`}>
        <textarea value={sql} onChange={(event) => setSql(event.target.value)} placeholder={SQL_EXAMPLE} rows={12} spellCheck={false} style={{ ...input(t), height: 'auto', padding: 10, fontFamily: t.fontMono, fontSize: 12.5, resize: 'vertical' }} aria-label="Tiles SQL" />
      </Field>
      {error ? <Notice t={t} tone="error">{error}</Notice> : null}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" style={button(t, ready, true)} disabled={!ready} onClick={() => void start()} data-testid="check-release-start-button">
          {busy ? 'Saving the drafts…' : statements ? `Bring in ${plural(statements, 'tile')}` : 'Bring in the tiles'}
        </button>
        {onCancel ? <button type="button" style={button(t)} onClick={onCancel}>Cancel</button> : null}
      </div>
    </section>
  );
}

/** The exports sent in this visit, by file name, so a suggested pairing can be tried without picking the file again. */
type HeldExports = Record<string, ExportToCompare>;

function CheckView({ t, run, notes = [], onChange, onBack }: { t: Theme; run: CheckChecklist; notes?: string[]; onChange: (run: CheckChecklist) => void; onBack: () => void }): JSX.Element {
  const words = toolWords(run.tool);
  const [held, setHeld] = useState<HeldExports>({});
  const hold = (files: ExportToCompare[]) => setHeld((current) => ({ ...current, ...Object.fromEntries(files.map((file) => [file.name, file])) }));
  // What the last compare said per file. Compare again replaces its file's line, so the list never contradicts the checklist.
  const [results, setResults] = useState<CompareResult[] | null>(null);
  const showResults = (next: CompareResult[] | null, replace = true) => setResults((current) => (replace || !current || !next ? next : [
    ...current.map((item) => next.find((result) => result.fileName === item.fileName) ?? item),
    ...next.filter((result) => !current.some((item) => item.fileName === result.fileName)),
  ]));
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <button type="button" onClick={onBack} style={{ ...linkButton(t), display: 'inline-flex', alignItems: 'center', gap: 5, justifySelf: 'start', textDecoration: 'none' }}>
        <ArrowLeft size={13} aria-hidden="true" /> Your checks
      </button>
      <header style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 19, fontWeight: 650 }}>{run.report}</h2>
        <span style={muted(t)}>{words.tool} · {plural(run.rows.length, 'tile')}</span>
      </header>
      {notes.length ? <Notice t={t} tone="warning">{notes.join(' ')}</Notice> : null}
      <Exports t={t} run={run} onChange={onChange} onSent={hold} results={results} onResults={(next) => showResults(next)} />
      <Checklist t={t} run={run} onChange={onChange} held={held} onSent={hold} onResults={(next) => showResults(next, false)} />
      <PageStep t={t} run={run} onChange={onChange} />
    </div>
  );
}

// ── Exports ────────────────────────────────────────────────────────────────

interface PickedExport {
  file: File;
  sheet: string;
  parameters: string;
  tileAppliesFilters: boolean;
  /** `Count of order_id = orders`: export columns paired with the tile's. */
  pairs: string;
  /** `order_id`: the export columns that tell its rows apart. */
  keys: string;
}

function columnsOf(item: PickedExport): { map?: Record<string, string>; keys?: string[] } {
  const map = parsePairs(item.pairs);
  const keys = parseKeys(item.keys);
  return { ...(Object.keys(map).length ? { map } : {}), ...(keys.length ? { keys } : {}) };
}

interface SharedForm {
  signedInAs: string;
  filters: string;
  exportedAt: string;
  refreshedAt: string;
}

function Exports({ t, run, onChange, onSent, results, onResults }: {
  t: Theme;
  run: CheckChecklist;
  onChange: (run: CheckChecklist) => void;
  onSent: (files: ExportToCompare[]) => void;
  results: CompareResult[] | null;
  onResults: (results: CompareResult[] | null) => void;
}): JSX.Element {
  const words = toolWords(run.tool);
  const [picked, setPicked] = useState<PickedExport[]>([]);
  const [shared, setShared] = useState<SharedForm>({ signedInAs: '', filters: '', exportedAt: '', refreshedAt: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const forms: ExportForm[] = picked.map((item) => ({
    tool: run.tool,
    sheet: item.sheet.trim(),
    signedInAs: shared.signedInAs.trim(),
    filters: shared.filters.trim(),
    exportedAt: shared.exportedAt,
    ...(item.parameters.trim() ? { parameters: item.parameters.trim() } : {}),
    ...(shared.refreshedAt ? { refreshedAt: shared.refreshedAt } : {}),
    ...(item.tileAppliesFilters ? { tileAppliesFilters: true } : {}),
  }));
  const problems = picked.length ? [...new Set([...picked.map((item) => exportFileProblem(item.file.name)).filter(Boolean) as string[], ...forms.flatMap((form) => formProblems(form))])] : [];
  const compare = async () => {
    setBusy(true);
    setError(null);
    try {
      const files: ExportToCompare[] = await Promise.all(picked.map(async (item, index) => ({ ...(await fileAsUpload(item.file)), form: forms[index]!, ...columnsOf(item) })));
      const answer = await checkReleaseApi.compare(run.id, files);
      onSent(files);
      onResults(answer.results);
      setPicked([]);
      onChange(answer.run);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section style={card(t)} data-testid="check-release-exports">
      <Step t={t} number={2} title={`Compare with the ${words.tool} exports`} />
      <p style={muted(t, { margin: 0 })}>{words.exportHint} Add several at once: each is paired with the tile of the same name, by the {words.sheet} you name below or by the file's name.</p>
      <label style={{ ...button(t), justifySelf: 'start' }}>
        <Plus size={13} aria-hidden="true" /> Add exports
        <input
          type="file"
          multiple
          accept=".csv,.tsv,.txt,.xlsx"
          style={{ display: 'none' }}
          data-testid="check-release-export-input"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            setPicked((current) => [...current, ...files.map((file) => ({ file, sheet: sheetFromFileName(file.name), parameters: '', tileAppliesFilters: false, pairs: '', keys: '' }))]);
            onResults(null);
            event.target.value = '';
          }}
        />
      </label>
      {picked.length ? (
        <>
          <div style={{ display: 'grid', gap: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 650 }}>The same for every file</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
              <Field t={t} label={`Signed in to ${words.tool} as`}>
                <input value={shared.signedInAs} onChange={(event) => setShared({ ...shared, signedInAs: event.target.value })} placeholder="the user whose numbers these are" style={input(t)} aria-label="Signed in as" />
              </Field>
              <Field t={t} label="Filters on screen">
                <input value={shared.filters} onChange={(event) => setShared({ ...shared, filters: event.target.value })} placeholder="none, or Region = East; Year = 2026" style={input(t)} aria-label="Filters on screen" />
              </Field>
              <Field t={t} label="Exported at">
                <input type="datetime-local" value={shared.exportedAt} onChange={(event) => setShared({ ...shared, exportedAt: event.target.value })} style={input(t)} aria-label="Exported at" />
              </Field>
              <Field t={t} label={`${words.refreshTitle} refreshed at (if any)`}>
                <input type="datetime-local" value={shared.refreshedAt} onChange={(event) => setShared({ ...shared, refreshedAt: event.target.value })} style={input(t)} aria-label="Refreshed at" />
              </Field>
            </div>
          </div>
          <div style={{ border: `1px solid ${t.cellBorder}`, borderRadius: 10, overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead>
                <tr>
                  <th style={th(t)}>File</th>
                  <th style={th(t)}>{capital(words.sheet)} it was exported from</th>
                  <th style={th(t)}>Parameters on screen</th>
                  <th style={th(t)}>The tile's SQL applies the filters</th>
                  <th style={th(t)}>Columns (if the names differ)</th>
                  <th style={th(t)} />
                </tr>
              </thead>
              <tbody>
                {picked.map((item, index) => (
                  <tr key={`${item.file.name}-${index}`}>
                    <td style={td(t, { fontFamily: t.fontMono, fontSize: 12 })}>{item.file.name}</td>
                    <td style={td(t)}><input value={item.sheet} onChange={(event) => setPicked(update(picked, index, { sheet: event.target.value }))} style={input(t)} aria-label={`${capital(words.sheet)} of ${item.file.name}`} /></td>
                    <td style={td(t)}><input value={item.parameters} onChange={(event) => setPicked(update(picked, index, { parameters: event.target.value }))} placeholder="none" style={input(t)} aria-label={`Parameters of ${item.file.name}`} /></td>
                    <td style={td(t, { textAlign: 'center' })}><input type="checkbox" checked={item.tileAppliesFilters} onChange={(event) => setPicked(update(picked, index, { tileAppliesFilters: event.target.checked }))} aria-label={`The tile's SQL applies the filters of ${item.file.name}`} /></td>
                    <td style={td(t)}>
                      <div style={{ display: 'grid', gap: 4 }}>
                        <input value={item.pairs} onChange={(event) => setPicked(update(picked, index, { pairs: event.target.value }))} placeholder="Count of order_id = orders" style={input(t)} aria-label={`Column pairs of ${item.file.name}`} title="An export column = the tile's column, separated by ;" />
                        <input value={item.keys} onChange={(event) => setPicked(update(picked, index, { keys: event.target.value }))} placeholder="key: order_id" style={input(t)} aria-label={`Key columns of ${item.file.name}`} title="The export columns that tell its rows apart, separated by commas" />
                      </div>
                    </td>
                    <td style={td(t, { textAlign: 'right' })}><button type="button" style={linkButton(t)} onClick={() => setPicked(picked.filter((_, at) => at !== index))}>Remove</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {problems.length ? <Notice t={t} tone="warning">{problems.join(' ')}</Notice> : null}
          <button type="button" style={{ ...button(t, !problems.length && !busy, true), justifySelf: 'start' }} disabled={Boolean(problems.length) || busy} onClick={() => void compare()} data-testid="check-release-compare">
            {busy ? `Comparing ${plural(picked.length, 'export')}…` : `Compare ${plural(picked.length, 'export')}`}
          </button>
        </>
      ) : null}
      {error ? <Notice t={t} tone="error">{error}</Notice> : null}
      {results ? (
        <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4, fontSize: 12.5 }} data-testid="check-release-compare-results">
          {results.map((result, index) => (
            <li key={`${result.fileName}-${index}`}>
              <strong>{result.fileName}</strong>
              {result.tileName ? ` → ${result.tileName}` : ''}
              {result.stopped ? <span style={{ color: t.error }}> · not compared: {result.stopped}</span> : result.verdict ? ` · ${stateLabel(result.verdict === 'not-proven' ? 'not-checked' : result.verdict)}` : ''}
              {result.suggested ? <span style={muted(t)}> · it suggests {columnsWords(result.suggested)}: see the checklist</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ── Checklist ──────────────────────────────────────────────────────────────

function Checklist({ t, run, onChange, held, onSent, onResults }: {
  t: Theme;
  run: CheckChecklist;
  onChange: (run: CheckChecklist) => void;
  held: HeldExports;
  onSent: (files: ExportToCompare[]) => void;
  onResults: (results: CompareResult[]) => void;
}): JSX.Element {
  const [again, setAgain] = useState<string | null>(null);
  /** The same file, compared again with what the comparison suggested, added to what the person had said. */
  const compareAgain = async (row: ChecklistRow) => {
    const file = row.exportFile ? held[row.exportFile] : undefined;
    if (!file || !row.suggested) return;
    const map = { ...(file.map ?? {}), ...(row.suggested.map ?? {}) };
    const keys = [...new Set([...(file.keys ?? []), ...(row.suggested.keys ?? [])])];
    const next: ExportToCompare = { ...file, ...(Object.keys(map).length ? { map } : {}), ...(keys.length ? { keys } : {}) };
    setAgain(row.path);
    setError(null);
    try {
      const answer = await checkReleaseApi.compare(run.id, [next]);
      onSent([next]);
      onResults(answer.results);
      onChange(answer.run);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setAgain(null);
    }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<CertifyOutcome[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const certifiable = run.rows.filter((row) => row.state === 'matches' && row.status === 'draft').length;
  const certify = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await checkReleaseApi.certifyMatches(run.id);
      setOutcomes(answer.results.filter((result) => result.outcome !== 'skipped'));
      onChange(answer.run);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section style={card(t)} data-testid="check-release-checklist">
      <Step t={t} number={3} title="The checklist" />
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12.5 }}>
        <Count t={t} tone="success" label="Match" value={run.counts.matches} />
        <Count t={t} tone="error" label="Differ" value={run.counts.differs} />
        <Count t={t} tone="muted" label="Not checked" value={run.counts.notChecked} />
        <Count t={t} tone="accent" label="Certified" value={run.counts.certified} />
      </div>
      <div style={{ border: `1px solid ${t.cellBorder}`, borderRadius: 10, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
          <thead>
            <tr>
              <th style={th(t, { width: '22%' })}>Tile</th>
              <th style={th(t, { width: '13%' })}>Result</th>
              <th style={th(t)}>Why</th>
              <th style={th(t, { width: '12%' })}>Saved query</th>
            </tr>
          </thead>
          <tbody>
            {run.rows.map((row) => (
              <ChecklistLine
                key={row.path}
                t={t}
                row={row}
                open={open === row.path}
                onToggle={() => setOpen(open === row.path ? null : row.path)}
                held={Boolean(row.exportFile && held[row.exportFile])}
                busy={again === row.path}
                onCompareAgain={() => void compareAgain(row)}
              />
            ))}
          </tbody>
        </table>
      </div>
      {run.unmatched.length ? (
        <Notice t={t} tone="warning">
          Not compared: {run.unmatched.map((item) => `${item.fileName} (${item.why})`).join(' · ')}
        </Notice>
      ) : null}
      <p style={muted(t, { margin: 0 })}>{CHECK_WORDS.certifyRule}</p>
      <button type="button" style={{ ...button(t, certifiable > 0 && !busy, true), justifySelf: 'start' }} disabled={!certifiable || busy} onClick={() => void certify()} data-testid="check-release-certify">
        <ShieldCheck size={13} aria-hidden="true" /> {busy ? 'Certifying…' : `Certify all that match (${certifiable})`}
      </button>
      {error ? <Notice t={t} tone="error">{error}</Notice> : null}
      {outcomes?.length ? (
        <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4, fontSize: 12.5 }} data-testid="check-release-certify-results">
          {outcomes.map((outcome) => (
            <li key={outcome.path}>
              <strong>{outcome.name}</strong>: {outcome.outcome === 'certified' ? 'certified' : outcome.outcome === 'already certified' ? 'already certified' : `not certified: ${'why' in outcome ? outcome.why : ''}`}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ChecklistLine({ t, row, open, onToggle, held, busy, onCompareAgain }: { t: Theme; row: ChecklistRow; open: boolean; onToggle: () => void; held: boolean; busy: boolean; onCompareAgain: () => void }): JSX.Element {
  const tone = row.state === 'matches' ? t.success : row.state === 'differs' ? t.error : t.textMuted;
  const Icon = row.state === 'matches' ? CheckCircle2 : row.state === 'differs' ? XCircle : CircleDashed;
  const details = [
    ...(row.exportFile ? [`Compared with ${row.exportFile}${row.form ? `, the ${toolWords(row.form.tool).sheet} ${row.form.sheet}, exported ${row.form.exportedAt} as ${row.form.signedInAs}` : ''}.`] : []),
    ...(row.form ? [`Filters on screen: ${row.form.filters}.`] : []),
    ...(row.columns ? [`Compared with ${columnsWords(row.columns)}.`] : []),
    ...row.notes,
  ];
  return (
    <>
      <tr>
        <td style={td(t, { fontWeight: 600 })}>{row.name}</td>
        <td style={td(t)}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: tone, fontWeight: 650 }}><Icon size={13} aria-hidden="true" />{stateLabel(row.state)}</span>
        </td>
        <td style={td(t)}>
          {row.why}
          {details.length ? <> <button type="button" style={linkButton(t)} onClick={onToggle} aria-expanded={open}>{open ? 'Less' : 'More'}</button></> : null}
          {row.suggested ? (
            held ? (
              <div style={{ marginTop: 6 }}>
                <button type="button" style={button(t, !busy)} disabled={busy} onClick={onCompareAgain} data-testid="check-release-compare-again">
                  {busy ? 'Comparing…' : `Compare again with ${columnsWords(row.suggested)}`}
                </button>
              </div>
            ) : (
              <div style={muted(t, { marginTop: 6 })}>Add {row.exportFile} again, with {columnsWords(row.suggested)} under its Columns.</div>
            )
          ) : null}
        </td>
        <td style={td(t, { color: row.status === 'certified' ? t.success : t.textSecondary })}>{row.status === 'certified' ? 'Certified' : row.status === 'missing' ? 'Missing' : 'Draft'}</td>
      </tr>
      {open && details.length ? (
        <tr>
          <td style={td(t)} />
          <td colSpan={3} style={td(t, { color: t.textSecondary })}>
            <ul style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 3 }}>{details.map((line, index) => <li key={index}>{line}</li>)}</ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}

// ── The page ───────────────────────────────────────────────────────────────

function PageStep({ t, run, onChange }: { t: Theme; run: CheckChecklist; onChange: (run: CheckChecklist) => void }): JSX.Element {
  const dispatch = useDispatch();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [built, setBuilt] = useState<{ appId: string; dashboardId: string; name: string; tiles: number; drafts: number } | null>(null);
  const build = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await checkReleaseApi.buildPage(run.id);
      setBuilt(answer.page);
      onChange(answer.run);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  const page = built ?? (run.page ? { appId: run.page.appId, dashboardId: run.page.dashboardId } : null);
  return (
    <section style={card(t)} data-testid="check-release-page-step">
      <Step t={t} number={4} title="Open the tiles as a page" />
      <p style={muted(t, { margin: 0 })}>{CHECK_WORDS.pageRule}</p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" style={button(t, !busy, !page)} disabled={busy} onClick={() => void build()} data-testid="check-release-build-page">
          <LayoutDashboard size={13} aria-hidden="true" /> {busy ? 'Building…' : page ? 'Build another page' : 'Build the page'}
        </button>
        {page ? (
          <button type="button" style={button(t, true, true)} onClick={() => dispatch({ type: 'OPEN_APP', appId: page.appId, dashboardId: page.dashboardId, experience: 'view' })}>
            Open the page
          </button>
        ) : null}
        {built ? <span style={muted(t)}>{built.name}: {plural(built.tiles, 'tile')}, {built.tiles - built.drafts} certified, {plural(built.drafts, 'draft')}.</span> : null}
      </div>
      {error ? <Notice t={t} tone="error">{error}</Notice> : null}
    </section>
  );
}

// ── Readiness ──────────────────────────────────────────────────────────────

function Readiness({ t }: { t: Theme }): JSX.Element {
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ReadinessReport | null>(null);
  const read = async () => {
    setBusy(true);
    setError(null);
    try {
      const uploads = await Promise.all(files.map(fileAsUpload));
      setReport((await checkReleaseApi.readiness(uploads)).readiness);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };
  const counts = report?.counts;
  const tiles = useMemo(() => (counts ? [
    ['Worksheets and pages', counts.worksheets], ['Dashboards', counts.dashboards], ['Saved queries an import makes', counts.queries],
    ['Calculations', counts.calculations], ['Become metric drafts', counts.becomeMetricDrafts], ['Left out', counts.leftOut], ['Row rules (who is viewing)', counts.rowRules],
  ] as const : []), [counts]);
  return (
    <section style={card(t)} data-testid="check-release-readiness">
      <p style={muted(t, { margin: 0 })}>{CHECK_WORDS.readinessIntro}</p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={button(t)}>
          <Plus size={13} aria-hidden="true" /> Add workbooks
          <input type="file" multiple accept=".twb,.twbx,.pbix,.pbit" style={{ display: 'none' }} onChange={(event) => { setFiles([...files, ...Array.from(event.target.files ?? [])]); event.target.value = ''; }} />
        </label>
        {files.length ? <span style={muted(t)}>{files.map((file) => file.name).join(', ')}</span> : null}
        <button type="button" style={button(t, files.length > 0 && !busy, true)} disabled={!files.length || busy} onClick={() => void read()}>
          {busy ? 'Reading…' : 'Read them'}
        </button>
      </div>
      {error ? <Notice t={t} tone="error">{error}</Notice> : null}
      {report ? (
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
            {tiles.map(([label, value]) => (
              <div key={label} style={{ border: `1px solid ${t.cellBorder}`, borderRadius: 10, padding: '10px 12px' }}>
                <div style={{ fontSize: 20, fontWeight: 650 }}>{value}</div>
                <div style={muted(t)}>{label}</div>
              </div>
            ))}
          </div>
          {report.leftOut.length ? (
            <div style={{ display: 'grid', gap: 6 }}>
              <h3 style={sectionTitle()}>What is left out, and why</h3>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                <thead><tr><th style={th(t)}>Calculation</th><th style={th(t)}>Kind</th><th style={th(t)}>Why</th><th style={th(t)}>File</th></tr></thead>
                <tbody>
                  {report.leftOut.map((item, index) => (
                    <tr key={`${item.file}-${item.name}-${index}`}><td style={td(t, { fontWeight: 600 })}>{item.name}</td><td style={td(t)}>{item.kind}</td><td style={td(t)}>{item.reason}</td><td style={td(t, { fontFamily: t.fontMono, fontSize: 12 })}>{item.file}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {report.rowRules.length ? (
            <Notice t={t} tone="warning">
              {plural(report.rowRules.length, 'calculation')} {report.rowRules.length === 1 ? 'filters' : 'filter'} by who is viewing ({report.rowRules.map((rule) => rule.name).join(', ')}). {report.rowRules.length === 1 ? 'It is a row rule' : 'They are row rules'}, not {report.rowRules.length === 1 ? 'a metric' : 'metrics'}: a match proves the numbers for the person who exported, not for everyone.
            </Notice>
          ) : null}
          {report.notRead.length ? <Notice t={t} tone="warning">Not read: {report.notRead.map((item) => `${item.file} (${item.reason})`).join(' · ')}</Notice> : null}
        </div>
      ) : null}
    </section>
  );
}

// ── Pieces ─────────────────────────────────────────────────────────────────

function Step({ t, number, title }: { t: Theme; number: number; title: string }): JSX.Element {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <span style={{ display: 'inline-grid', placeItems: 'center', width: 22, height: 22, borderRadius: 11, background: t.accent, color: 'var(--accent-fg, #fff)', fontSize: 12, fontWeight: 700 }}>{number}</span>
      <h2 style={sectionTitle()}>{title}</h2>
    </div>
  );
}

function Field({ t, label, children }: { t: Theme; label: string; children: ReactNode }): JSX.Element {
  return (
    <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
      <span style={{ fontSize: 12, fontWeight: 600, color: t.textSecondary }}>{label}</span>
      {children}
    </label>
  );
}

function Notice({ t, tone, children }: { t: Theme; tone: 'error' | 'warning'; children: ReactNode }): JSX.Element {
  const color = tone === 'error' ? t.error : t.warning;
  return <div role={tone === 'error' ? 'alert' : 'status'} style={{ border: `1px solid ${color}`, borderRadius: 8, padding: '8px 10px', fontSize: 12.5, color: t.textPrimary, lineHeight: 1.5 }}>{children}</div>;
}

function Count({ t, tone, label, value }: { t: Theme; tone: 'success' | 'error' | 'muted' | 'accent'; label: string; value: number }): JSX.Element {
  const color = tone === 'success' ? t.success : tone === 'error' ? t.error : tone === 'accent' ? t.accent : t.textMuted;
  return <span><strong style={{ color, fontSize: 15 }}>{value}</strong> <span style={{ color: t.textSecondary }}>{label}</span></span>;
}

function update<T>(list: T[], index: number, patch: Partial<T>): T[] {
  return list.map((item, at) => (at === index ? { ...item, ...patch } : item));
}

function message(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sectionTitle(): CSSProperties {
  return { margin: 0, fontSize: 15, fontWeight: 650 };
}

function muted(t: Theme, extra: CSSProperties = {}): CSSProperties {
  return { fontSize: 12.5, color: t.textSecondary, lineHeight: 1.55, ...extra };
}

function card(t: Theme): CSSProperties {
  return { display: 'grid', gap: 12, border: `1px solid ${t.cellBorder}`, borderRadius: 12, background: t.cellBg, padding: '16px 18px' };
}

function input(t: Theme): CSSProperties {
  return { width: '100%', boxSizing: 'border-box', height: 32, padding: '0 9px', borderRadius: 7, border: `1px solid ${t.inputBorder}`, background: t.inputBg, color: t.textPrimary, font: `13px ${t.font}` };
}

function th(t: Theme, extra: CSSProperties = {}): CSSProperties {
  return { padding: '8px 10px', borderBottom: `1px solid ${t.cellBorder}`, fontSize: 11.5, fontWeight: 650, color: t.textSecondary, textAlign: 'left', ...extra };
}

function td(t: Theme, extra: CSSProperties = {}): CSSProperties {
  return { padding: '8px 10px', borderBottom: `1px solid ${t.cellBorder}`, verticalAlign: 'top', lineHeight: 1.5, ...extra };
}

function button(t: Theme, enabled = true, primary = false): CSSProperties {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 30, padding: '0 12px', borderRadius: 7,
    border: `1px solid ${primary ? t.accent : t.btnBorder}`, background: primary ? t.accent : t.btnBg,
    color: primary ? 'var(--accent-fg, #fff)' : enabled ? t.textPrimary : t.textMuted,
    cursor: enabled ? 'pointer' : 'not-allowed', opacity: enabled ? 1 : 0.6, font: `${primary ? 650 : 500} 12.5px ${t.font}`, whiteSpace: 'nowrap',
  };
}

function toggle(t: Theme, on: boolean): CSSProperties {
  return { ...button(t), background: on ? t.accent : t.btnBg, color: on ? 'var(--accent-fg, #fff)' : t.textPrimary, borderColor: on ? t.accent : t.btnBorder };
}

function tabButton(t: Theme, on: boolean): CSSProperties {
  return { padding: '8px 12px', border: 'none', borderBottom: `2px solid ${on ? t.accent : 'transparent'}`, background: 'transparent', color: on ? t.textPrimary : t.textSecondary, cursor: 'pointer', font: `${on ? 650 : 500} 13px ${t.font}` };
}

function linkButton(t: Theme): CSSProperties {
  return { padding: 0, border: 'none', background: 'transparent', color: t.accent, cursor: 'pointer', font: `600 12.5px ${t.font}`, textDecoration: 'underline', textUnderlineOffset: 2 };
}
