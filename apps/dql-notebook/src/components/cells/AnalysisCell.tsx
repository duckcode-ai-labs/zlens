import React, { useEffect, useMemo, useState } from 'react';
import { CellChrome } from '@zlens/ui';
import {
  forecastErrorSentence,
  forecastHeldSentence,
  forecastPointSentence,
  seriesFigureText,
  type ForecastTileAnswered,
  type ForecastTileRefused,
} from '@zlens/core/apps/forecast-tile';
import { themes, type Theme } from '../../themes/notebook-theme';
import type { AnalysisCellConfig, AnalysisCellFilter, AnalysisCellMeasure, AnalysisCellRun, AnalysisCellStatement, Cell, ThemeMode } from '../../store/types';
import { makeCell, useNotebook } from '../../store/NotebookStore';
import { api, DqlApiError } from '../../api/client';
import { useAdvancedAnalytics } from '../agent/advanced-analytics-mode';
import {
  ANALYSIS_CELL_DESCRIPTIONS,
  ANALYSIS_CELL_MAX_DIMENSIONS,
  ANALYSIS_CELL_TITLES,
  ANALYSIS_CELL_UNAVAILABLE_TEXT,
  ANALYSIS_GRAIN_OPTIONS,
  ANALYSIS_LEVEL_OPTIONS,
  ANALYSIS_MAX_FILTERS,
  ANALYSIS_MAX_HORIZON,
  STATEMENT_ROWS_SHOWN,
  analysisCellProblems,
  analysisChange,
  analysisFigure,
  analysisFilter,
  analysisShare,
  filterValuesFromText,
  isNegativeFilter,
  metricChoiceLabels,
  sourceCellPayload,
  sourceCellsAbove,
  sourceFromKey,
  sourceKey,
  statementCellText,
} from './analysis-cell-view';

const ACCENT = '#0f9d8a';

interface AnalysisCellProps {
  cell: Cell;
  cells: Cell[];
  index: number;
  themeMode: ThemeMode;
  onUpdate: (updates: Partial<Cell>) => void;
}

type Kind = 'breakdown' | 'forecast';
type Field = { name: string; kind: 'time' | 'number' | 'text' };
type FieldsState =
  | { state: 'idle' }
  | { state: 'loading'; key: string }
  | { state: 'ready'; key: string; fields: Field[]; trustWords: string; metric?: { name: string; label: string; additive: boolean } }
  | { state: 'error'; key: string; message: string };

/**
 * A breakdown cell or a forecast cell (advanced analytics, the ZLens app for
 * Snowflake only). With the server's switch off the cell cannot be added, and
 * a notebook that already holds one shows a plain "not available here" card:
 * its settings stay in the file, nothing runs, and no other cell changes.
 */
export function AnalysisCell(props: AnalysisCellProps) {
  const advanced = useAdvancedAnalytics();
  const kind = props.cell.type as Kind;
  const t: Theme = themes[props.themeMode];
  if (!advanced) {
    return (
      <CellChrome
        typeLabel={ANALYSIS_CELL_TITLES[kind]}
        typeColor={ACCENT}
        idleBorder={t.cellBorder}
        background={t.cellBg}
        headerBackground={`${t.tableHeaderBg}80`}
        title={props.cell.name ? <span style={{ fontSize: 12, fontFamily: t.fontMono, color: t.textSecondary }}>{props.cell.name}</span> : undefined}
      >
        <div data-testid="analysis-cell-unavailable" style={{ padding: '12px 14px', fontSize: 12, color: t.textSecondary, lineHeight: 1.5, fontFamily: t.font }}>
          {ANALYSIS_CELL_UNAVAILABLE_TEXT}
        </div>
      </CellChrome>
    );
  }
  return <AnalysisCellBody {...props} kind={kind} t={t} />;
}

function AnalysisCellBody({ cell, cells, index, onUpdate, kind, t }: AnalysisCellProps & { kind: Kind; t: Theme }) {
  const { state, dispatch } = useNotebook();
  const config: AnalysisCellConfig = cell.analysisConfig ?? { version: 1 };
  const run = cell.analysisRun;
  const [error, setError] = useState<{ message: string; statements?: AnalysisCellStatement[] } | null>(null);
  const [savedQueries, setSavedQueries] = useState<string[]>([]);
  const [fields, setFields] = useState<FieldsState>({ state: 'idle' });
  const [settingsOpen, setSettingsOpen] = useState(!run);
  const above = useMemo(() => sourceCellsAbove(cells, index), [cells, index]);
  const metrics = state.semanticLayer?.metrics ?? [];
  const metricLabels = useMemo(() => metricChoiceLabels(metrics), [metrics]);
  const sourceCell = config.source?.kind === 'cell' ? above.find((candidate) => candidate.name === (config.source as { cellName: string }).cellName) : undefined;
  const key = sourceKey(config.source);

  useEffect(() => {
    let cancelled = false;
    api.getBlockLibrary()
      .then((library) => {
        if (!cancelled) setSavedQueries(library.blocks.filter((block) => block.status === 'certified').map((block) => block.name).sort());
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  // The source's fields, once per source (a cell above: once per its query text).
  const fieldsKey = `${key}|${sourceCell?.content ?? ''}`;
  useEffect(() => {
    if (!config.source || (config.source.kind === 'cell' && !sourceCell)) {
      setFields({ state: 'idle' });
      return;
    }
    let cancelled = false;
    setFields({ state: 'loading', key: fieldsKey });
    api.analysisCellFields({
      source: config.source,
      ...(sourceCell ? { sourceCell: sourceCellPayload(sourceCell) } : {}),
      ...(sourceCell?.executionTarget ? { executionTarget: sourceCell.executionTarget } : {}),
    })
      .then((answer) => {
        if (!cancelled) setFields({ state: 'ready', key: fieldsKey, fields: answer.fields, trustWords: answer.trust.words, ...(answer.metric ? { metric: answer.metric } : {}) });
      })
      .catch((reason: unknown) => {
        if (!cancelled) setFields({ state: 'error', key: fieldsKey, message: reason instanceof Error ? reason.message : 'The source could not be read.' });
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fieldsKey]);

  // A result belongs to the settings it ran with: a change clears it, so nothing on screen answers other settings.
  const update = (patch: Partial<AnalysisCellConfig>) => onUpdate({ analysisConfig: { ...config, ...patch, version: 1 }, analysisRun: undefined });
  const problems = analysisCellProblems(kind, config);
  const ready = fields.state === 'ready' ? fields : undefined;
  const timeFields = ready?.fields.filter((field) => field.kind === 'time') ?? [];
  const numberFields = ready?.fields.filter((field) => field.kind === 'number') ?? [];
  const splitFields = ready?.fields.filter((field) => field.kind !== 'time') ?? [];
  const running = cell.status === 'running';

  const runCell = async () => {
    if (problems.length || running) return;
    setError(null);
    onUpdate({ status: 'running' });
    try {
      const answer = await api.runAnalysisCell({
        kind,
        config,
        ...(sourceCell ? { sourceCell: sourceCellPayload(sourceCell) } : {}),
        ...(sourceCell?.executionTarget ? { executionTarget: sourceCell.executionTarget } : {}),
      });
      onUpdate({ status: 'success', analysisRun: answer.run });
      setSettingsOpen(false);
    } catch (reason) {
      const statements = reason instanceof DqlApiError
        ? (reason.details as { statements?: AnalysisCellStatement[] } | undefined)?.statements
        : undefined;
      setError({ message: reason instanceof Error ? reason.message : 'The cell did not run.', ...(statements?.length ? { statements } : {}) });
      onUpdate({ status: 'error' });
    }
  };

  const addSqlCell = (statement: AnalysisCellStatement) => {
    const next = makeCell('sql', statement.sql);
    next.name = `${cell.name ?? kind}_${statement.id.replace(/-/g, '_')}`;
    dispatch({ type: 'ADD_CELL', cell: next, afterId: cell.id });
  };

  const label: React.CSSProperties = { fontSize: 11, color: t.textMuted, fontFamily: t.font, display: 'flex', flexDirection: 'column', gap: 4 };
  const input: React.CSSProperties = { background: t.editorBg, border: `1px solid ${t.cellBorder}`, borderRadius: 4, color: t.textPrimary, fontSize: 12, fontFamily: t.font, padding: '4px 6px', minWidth: 140 };
  const button: React.CSSProperties = { background: 'transparent', border: `1px solid ${t.cellBorder}`, borderRadius: 4, color: t.textSecondary, fontSize: 11, fontFamily: t.font, padding: '3px 8px', cursor: 'pointer' };

  const measureKind = config.measure?.kind ?? '';
  const setMeasure = (measure: AnalysisCellMeasure | undefined) => update({ measure });

  // The notebook's own cell frame already shows the type and the name; this card adds only its two actions.
  return (
    <div style={{ background: t.cellBg, border: `1px solid ${cell.status === 'error' ? t.error : t.cellBorder}`, borderRadius: 6, overflow: 'hidden' }}>
      <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '6px 10px 0' }}>
        <span style={{ display: 'flex', gap: 6 }}>
          <button type="button" style={button} onClick={() => setSettingsOpen((open) => !open)} aria-expanded={settingsOpen}>
            {settingsOpen ? 'Hide settings' : 'Settings'}
          </button>
          <button
            type="button"
            data-testid="analysis-cell-run"
            disabled={problems.length > 0 || running}
            title={problems.join(' ') || undefined}
            onClick={() => void runCell()}
            style={{ ...button, color: problems.length ? t.textMuted : ACCENT, borderColor: problems.length ? t.cellBorder : ACCENT, cursor: problems.length ? 'not-allowed' : 'pointer' }}
          >
            {running ? 'Running…' : run ? 'Run again' : 'Run'}
          </button>
        </span>
      </div>
      <div data-testid={`analysis-cell-${kind}`} style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 10, fontFamily: t.font, color: t.textPrimary }}>
        {settingsOpen ? (
          <div data-testid="analysis-cell-settings" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>{ANALYSIS_CELL_DESCRIPTIONS[kind]}</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
              <label style={label}>
                Numbers from
                <select
                  aria-label="Numbers from"
                  value={key}
                  style={input}
                  onChange={(event) => update({ source: sourceFromKey(event.target.value), measure: undefined, timeField: undefined, dimensions: undefined, filters: undefined })}
                >
                  <option value="">Choose a source…</option>
                  {above.length ? (
                    <optgroup label="A cell above">
                      {above.map((candidate) => <option key={candidate.id} value={`cell:${candidate.name}`}>{candidate.name}</option>)}
                    </optgroup>
                  ) : null}
                  {savedQueries.length ? (
                    <optgroup label="Certified saved queries">
                      {savedQueries.map((name) => <option key={name} value={`saved:${name}`}>{name}</option>)}
                    </optgroup>
                  ) : null}
                  {metrics.length ? (
                    <optgroup label="Metrics">
                      {metrics.map((metric) => <option key={metric.name} value={`metric:${metric.name}`}>{metricLabels.get(metric.name) ?? (metric.label || metric.name)}</option>)}
                    </optgroup>
                  ) : null}
                </select>
              </label>
              {config.source && config.source.kind !== 'metric' ? (
                <label style={label}>
                  Measure
                  <select
                    aria-label="Measure"
                    value={measureKind}
                    style={input}
                    onChange={(event) => {
                      const next = event.target.value;
                      const firstNumber = preferredMeasureColumn(numberFields);
                      if (next === 'count') setMeasure({ kind: 'count' });
                      else if (next === 'sum' && firstNumber) setMeasure({ kind: 'sum', column: firstNumber });
                      else if (next === 'rate' && firstNumber) setMeasure({ kind: 'rate', numerator: firstNumber, denominator: numberFields[1]?.name ?? firstNumber });
                      else setMeasure(undefined);
                    }}
                  >
                    <option value="">Choose…</option>
                    <option value="sum" disabled={!numberFields.length}>Sum of a column</option>
                    <option value="count">Count of rows</option>
                    <option value="rate" disabled={!numberFields.length}>Rate: a sum over a sum</option>
                  </select>
                </label>
              ) : null}
              {config.measure?.kind === 'sum' ? (
                <label style={label}>
                  Column
                  <select aria-label="Column to sum" value={config.measure.column} style={input} onChange={(event) => setMeasure({ kind: 'sum', column: event.target.value })}>
                    {numberFields.map((field) => <option key={field.name} value={field.name}>{field.name}</option>)}
                  </select>
                </label>
              ) : null}
              {config.measure?.kind === 'rate' ? (
                <>
                  <label style={label}>
                    Sum of
                    <select aria-label="Rate numerator" value={config.measure.numerator} style={input} onChange={(event) => setMeasure({ ...config.measure as { kind: 'rate'; numerator: string; denominator: string }, numerator: event.target.value })}>
                      {numberFields.map((field) => <option key={field.name} value={field.name}>{field.name}</option>)}
                    </select>
                  </label>
                  <label style={label}>
                    Over the sum of
                    <select aria-label="Rate denominator" value={config.measure.denominator} style={input} onChange={(event) => setMeasure({ ...config.measure as { kind: 'rate'; numerator: string; denominator: string }, denominator: event.target.value })}>
                      {numberFields.map((field) => <option key={field.name} value={field.name}>{field.name}</option>)}
                    </select>
                  </label>
                </>
              ) : null}
              {config.source ? (
                <label style={label}>
                  Date field
                  <select aria-label="Date field" value={config.timeField ?? ''} style={input} onChange={(event) => update({ timeField: event.target.value || undefined })}>
                    <option value="">Choose…</option>
                    {timeFields.map((field) => <option key={field.name} value={field.name}>{field.name}</option>)}
                  </select>
                </label>
              ) : null}
              <label style={label}>
                {kind === 'breakdown' ? 'Period' : 'Forecast by'}
                <select aria-label="Period length" value={config.grain ?? ''} style={input} onChange={(event) => update({ grain: (event.target.value || undefined) as AnalysisCellConfig['grain'] })}>
                  {ANALYSIS_GRAIN_OPTIONS.map((grain) => <option key={grain} value={grain}>{grain}</option>)}
                </select>
              </label>
              {kind === 'breakdown' ? (
                <>
                  <label style={label}>
                    Period to explain
                    <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <select aria-label="Period to explain" value={config.period && config.period !== 'latest' ? 'day' : 'latest'} style={input} onChange={(event) => update({ period: event.target.value === 'latest' ? 'latest' : new Date().toISOString().slice(0, 10) })}>
                        <option value="latest">The latest complete {config.grain ?? 'period'}</option>
                        <option value="day">The {config.grain ?? 'period'} holding a date…</option>
                      </select>
                      {config.period && config.period !== 'latest' ? (
                        <input aria-label="A date in the period" type="date" value={config.period} style={input} onChange={(event) => update({ period: event.target.value || 'latest' })} />
                      ) : null}
                    </span>
                  </label>
                  <label style={label}>
                    Compared with
                    <select aria-label="Compared with" value={config.comparison ?? 'previous_period'} style={input} onChange={(event) => update({ comparison: event.target.value as AnalysisCellConfig['comparison'] })}>
                      <option value="previous_period">The {config.grain ?? 'period'} before</option>
                      <option value="year_earlier">The same {config.grain ?? 'period'} a year earlier</option>
                    </select>
                  </label>
                </>
              ) : (
                <>
                  <label style={label}>
                    How far ahead
                    <select aria-label="How far ahead" value={config.horizon ?? 1} style={input} onChange={(event) => update({ horizon: Number(event.target.value) })}>
                      {Array.from({ length: ANALYSIS_MAX_HORIZON }, (_, step) => step + 1).map((step) => <option key={step} value={step}>{step} {config.grain ?? 'period'}{step === 1 ? '' : 's'}</option>)}
                    </select>
                  </label>
                  <label style={label}>
                    Range
                    <select aria-label="Range" value={config.level ?? 0.8} style={input} onChange={(event) => update({ level: Number(event.target.value) })}>
                      {ANALYSIS_LEVEL_OPTIONS.map((level) => <option key={level} value={level}>{Math.round(level * 100)}%</option>)}
                    </select>
                  </label>
                </>
              )}
            </div>
            {kind === 'breakdown' && config.source ? (
              <fieldset style={{ border: `1px solid ${t.cellBorder}`, borderRadius: 4, padding: '6px 10px', margin: 0 }}>
                <legend style={{ fontSize: 11, color: t.textMuted }}>Split the change by (up to {ANALYSIS_CELL_MAX_DIMENSIONS})</legend>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                  {splitFields.map((field) => {
                    const chosen = config.dimensions?.includes(field.name) ?? false;
                    const full = (config.dimensions?.length ?? 0) >= ANALYSIS_CELL_MAX_DIMENSIONS;
                    return (
                      <label key={field.name} style={{ fontSize: 12, color: t.textSecondary, display: 'flex', gap: 4, alignItems: 'center' }}>
                        <input
                          type="checkbox"
                          checked={chosen}
                          disabled={!chosen && full}
                          onChange={(event) => update({ dimensions: event.target.checked ? [...(config.dimensions ?? []), field.name] : (config.dimensions ?? []).filter((name) => name !== field.name) })}
                        />
                        {field.name}
                      </label>
                    );
                  })}
                  {!splitFields.length && fields.state === 'ready' ? <span style={{ fontSize: 12, color: t.textMuted }}>This source has no fields to split by.</span> : null}
                </div>
              </fieldset>
            ) : null}
            {config.source && ready ? (
              <FiltersEditor
                filters={config.filters ?? []}
                fields={splitFields.map((field) => field.name)}
                t={t}
                input={input}
                button={button}
                onChange={(filters) => update({ filters: filters.length ? filters : undefined })}
              />
            ) : null}
            {fields.state === 'loading' ? <p style={{ margin: 0, fontSize: 12, color: t.textMuted }}>Reading the source’s fields…</p> : null}
            {fields.state === 'error' ? <p role="alert" style={{ margin: 0, fontSize: 12, color: t.error }}>{fields.message}</p> : null}
            {ready ? (
              <p data-testid="analysis-cell-trust-preview" style={{ margin: 0, fontSize: 12, color: t.textMuted }}>
                Numbers from this source are labelled <strong style={{ color: t.textSecondary }}>{ready.trustWords}</strong>.
                {ready.metric && !ready.metric.additive && kind === 'breakdown' ? ` ${ready.metric.label} does not add up across segments, so a breakdown cannot split it.` : ''}
              </p>
            ) : null}
            {problems.length ? <p style={{ margin: 0, fontSize: 12, color: t.textMuted }}>{problems.join(' ')}</p> : null}
          </div>
        ) : null}

        {error ? (
          <div role="alert" style={{ fontSize: 12, color: t.error }}>
            {error.message}
            {error.statements?.length ? <StatementsView statements={error.statements} t={t} onCopyToCell={addSqlCell} open /> : null}
          </div>
        ) : null}

        {run ? <AnalysisRunView run={run} t={t} onCopyToCell={addSqlCell} /> : null}
        {!run && !error && !settingsOpen ? <p style={{ margin: 0, fontSize: 12, color: t.textMuted }}>Run the cell to see the result.</p> : null}
      </div>
    </div>
  );
}

/**
 * "Only the rows where": a field, "is" or "is not", and the values as typed
 * (a comma between values). Values are matched exactly, capitals included,
 * as the warehouse holds them. The typed text is kept while typing and saved
 * when the box is left, so a comma can be typed before the next value.
 */
function FiltersEditor({ filters, fields, t, input, button, onChange }: {
  filters: AnalysisCellFilter[];
  fields: string[];
  t: Theme;
  input: React.CSSProperties;
  button: React.CSSProperties;
  onChange: (filters: AnalysisCellFilter[]) => void;
}) {
  const [adding, setAdding] = useState(false);
  const rows: Array<AnalysisCellFilter | null> = adding ? [...filters, null] : filters;
  const change = (index: number, next: AnalysisCellFilter | null) => {
    const kept = rows.map((filter, at) => (at === index ? next : filter)).filter((filter): filter is AnalysisCellFilter => Boolean(filter && filter.values.length));
    if (index === filters.length && adding) setAdding(false);
    onChange(kept);
  };
  return (
    <fieldset data-testid="analysis-cell-filters" style={{ border: `1px solid ${t.cellBorder}`, borderRadius: 4, padding: '6px 10px', margin: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <legend style={{ fontSize: 11, color: t.textMuted }}>Only the rows where</legend>
      {rows.map((filter, index) => (
        <FilterRow key={index} filter={filter} fields={fields} t={t} input={input} button={button} onChange={(next) => change(index, next)} onRemove={() => change(index, null)} />
      ))}
      {!rows.length ? <span style={{ fontSize: 12, color: t.textMuted }}>Every row is read.</span> : null}
      {!adding && filters.length < ANALYSIS_MAX_FILTERS && fields.length ? (
        <span><button type="button" style={button} onClick={() => setAdding(true)}>Add a filter</button></span>
      ) : null}
      {!fields.length ? <span style={{ fontSize: 12, color: t.textMuted }}>This source has no fields to filter by.</span> : null}
    </fieldset>
  );
}

function FilterRow({ filter, fields, t, input, button, onChange, onRemove }: {
  filter: AnalysisCellFilter | null;
  fields: string[];
  t: Theme;
  input: React.CSSProperties;
  button: React.CSSProperties;
  onChange: (filter: AnalysisCellFilter) => void;
  onRemove: () => void;
}) {
  const [field, setField] = useState(filter?.field ?? fields[0] ?? '');
  const [negative, setNegative] = useState(filter ? isNegativeFilter(filter) : false);
  const [text, setText] = useState(filter?.values.join(', ') ?? '');
  useEffect(() => {
    if (!filter) return;
    setField(filter.field);
    setNegative(isNegativeFilter(filter));
    setText(filter.values.join(', '));
  }, [filter]);
  const commit = (next: { field?: string; negative?: boolean; text?: string }) => {
    const values = filterValuesFromText(next.text ?? text);
    if (!values.length) return;
    onChange(analysisFilter(next.field ?? field, next.negative ?? negative, values));
  };
  return (
    <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
      <select aria-label="Filter field" value={field} style={input} onChange={(event) => { setField(event.target.value); commit({ field: event.target.value }); }}>
        {fields.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
      <select aria-label="Filter is or is not" value={negative ? 'not' : 'is'} style={{ ...input, minWidth: 70 }} onChange={(event) => { setNegative(event.target.value === 'not'); commit({ negative: event.target.value === 'not' }); }}>
        <option value="is">is</option>
        <option value="not">is not</option>
      </select>
      <input
        aria-label="Filter values"
        placeholder="Online, or EMEA, APAC"
        value={text}
        style={input}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => commit({})}
        onKeyDown={(event) => { if (event.key === 'Enter') commit({}); }}
      />
      <button type="button" style={button} aria-label="Remove this filter" onClick={onRemove}>Remove</button>
      <span style={{ fontSize: 11, color: t.textMuted }}>Matched exactly, capitals included.</span>
    </span>
  );
}

/** The first number column that is not a key (`order_id`, `id`), else the first. */
function preferredMeasureColumn(fields: Field[]): string | undefined {
  return (fields.find((field) => !/(^|_)(id|key)$/i.test(field.name)) ?? fields[0])?.name;
}

/** The result with both label lines, then "SQL this ran". */
export function AnalysisRunView({ run, t, onCopyToCell }: { run: AnalysisCellRun; t: Theme; onCopyToCell?: (statement: AnalysisCellStatement) => void }) {
  const result = run.result as Record<string, any>;
  const line = result.status === 'answered' ? (result.line as { words: string; sentence: string } | undefined) : undefined;
  return (
    <div data-testid="analysis-cell-result" data-analysis-line={line ? (result.line as { id: string }).id : 'none'} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <p data-testid="analysis-cell-labels" style={{ margin: 0, fontSize: 13 }}>
        <strong>{run.trust.words}</strong>
        {line ? <><span aria-hidden="true"> · </span><span>{line.words}</span></> : null}
      </p>
      {run.kind === 'breakdown' ? <BreakdownView result={result} t={t} /> : <ForecastView result={result as ForecastTileAnswered | ForecastTileRefused} t={t} />}
      <p style={{ margin: 0, fontSize: 11, color: t.textMuted }}>
        From {run.source.label}. Ran {new Date(run.ranAt).toLocaleString()}.
        {run.notes.length ? ` ${run.notes.join(' ')}` : ''}
      </p>
      <StatementsView statements={run.statements} t={t} onCopyToCell={onCopyToCell} />
    </div>
  );
}

function ChecksList({ checks, t }: { checks: Array<{ id: string; passed?: boolean; status?: string; text?: string; reason?: string }>; t: Theme }) {
  return (
    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: t.textSecondary, display: 'flex', flexDirection: 'column', gap: 2 }}>
      {checks.map((check) => {
        const passed = check.passed ?? check.status === 'passed';
        const word = check.status === 'not_run' ? 'Not run' : passed ? 'Passed' : 'Failed';
        return (
          <li key={check.id}>
            <span style={{ color: check.status === 'not_run' ? t.textMuted : passed ? t.success : t.warning, fontWeight: 600 }}>{word}</span> {check.text ?? check.reason}
          </li>
        );
      })}
    </ul>
  );
}

function BreakdownView({ result, t }: { result: Record<string, any>; t: Theme }) {
  if (result.status === 'refused') {
    return <p data-testid="analysis-cell-refused" style={{ margin: 0, fontSize: 13 }}>{result.message}</p>;
  }
  const rate = result.measure?.kind === 'rate';
  const periods = result.periods as { current: { label: string }; comparison: { label: string } };
  return (
    <>
      {/* Without the line, why comes first, before any figure. */}
      {result.withheld ? <p data-testid="analysis-cell-withheld" style={{ margin: 0, fontSize: 12, color: t.warning }}>No “Exact breakdown” line: {result.withheld}</p> : null}
      {(result.summary as string[]).map((sentence) => <p key={sentence} style={{ margin: 0, fontSize: 13 }}>{sentence}</p>)}
      {result.line ? <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>{result.line.sentence}</p> : null}
      <details>
        <summary style={{ fontSize: 12, color: t.textSecondary, cursor: 'pointer' }}>Checks</summary>
        <ChecksList checks={result.checks} t={t} />
      </details>
      {(result.dimensions as Array<Record<string, any>>).map((dimension) => (
        <div key={dimension.field} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <p style={{ margin: 0, fontSize: 12, fontWeight: 600 }}>
            By {String(dimension.label).toLowerCase()}
            {dimension.mixRate ? <span style={{ fontWeight: 400, color: t.textSecondary }}> · mix {analysisChange(dimension.mixRate.mix, true)}, rate {analysisChange(dimension.mixRate.rate, true)}</span> : null}
            {dimension.cut ? <span style={{ fontWeight: 400, color: t.warning }}> · more than 500 segments; the first 500 are shown</span> : null}
          </p>
          {dimension.problem ? <p style={{ margin: 0, fontSize: 12, color: t.warning }}>{dimension.problem}</p> : (
            <div style={{ overflowX: 'auto', maxHeight: 260, overflowY: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', fontSize: 12, minWidth: 420 }}>
                <thead>
                  <tr style={{ background: t.tableHeaderBg }}>
                    {[dimension.label, periods.comparison.label, periods.current.label, 'Change', ...(rate ? ['Weight before', 'Weight after'] : ['Part of the change'])].map((head: string) => (
                      <th key={head} style={{ textAlign: 'left', padding: '3px 8px', borderBottom: `1px solid ${t.tableBorder}`, fontWeight: 600 }}>{head}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(dimension.segments as Array<Record<string, any>>).map((segment, row) => (
                    <tr key={`${segment.label}-${row}`}>
                      <td style={{ padding: '2px 8px' }}>{segment.label}{segment.status === 'new' ? ' (new)' : segment.status === 'gone' ? ' (gone)' : ''}</td>
                      <td style={{ padding: '2px 8px', textAlign: 'right' }}>{analysisFigure(segment.prior, rate)}</td>
                      <td style={{ padding: '2px 8px', textAlign: 'right' }}>{analysisFigure(segment.current, rate)}</td>
                      <td style={{ padding: '2px 8px', textAlign: 'right', color: segment.role === 'driver' ? t.textPrimary : t.textSecondary }}>{analysisChange(segment.delta, rate)}</td>
                      {rate ? (
                        <>
                          <td style={{ padding: '2px 8px', textAlign: 'right' }}>{analysisShare(segment.priorWeight)}</td>
                          <td style={{ padding: '2px 8px', textAlign: 'right' }}>{analysisShare(segment.currentWeight)}</td>
                        </>
                      ) : <td style={{ padding: '2px 8px', textAlign: 'right' }}>{analysisShare(segment.share)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

function ForecastView({ result, t }: { result: ForecastTileAnswered | ForecastTileRefused; t: Theme }) {
  if (result.status === 'refused') {
    const from = result.history[0];
    const to = result.history.at(-1);
    return (
      <>
        <p data-testid="analysis-cell-refused" style={{ margin: 0, fontSize: 13 }}>{result.message}</p>
        {from && to ? <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>History read: {result.history.length} {result.grain}{result.history.length === 1 ? '' : 's'}, {from.label} to {to.label}.</p> : null}
        <details>
          <summary style={{ fontSize: 12, color: t.textSecondary, cursor: 'pointer' }}>Checks</summary>
          <ChecksList checks={result.checks} t={t} />
        </details>
      </>
    );
  }
  const error = forecastErrorSentence(result);
  return (
    <>
      {result.points.map((point) => <p key={point.period} style={{ margin: 0, fontSize: 13 }}>{forecastPointSentence(point, result.measure.label, result.level, result.unit)}</p>)}
      <ForecastChart forecast={result} t={t} />
      <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>{forecastHeldSentence(result)}{error ? ` ${error}` : ''}</p>
      <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>{result.line.sentence}</p>
      {result.startsAfterGap ? <p style={{ margin: 0, fontSize: 12, color: t.textSecondary }}>{result.startsAfterGap.sentence}</p> : null}
      {result.droppedPartial ? <p style={{ margin: 0, fontSize: 12, color: t.textMuted }}>{result.droppedPartial.label} is still running, so it was left out.</p> : null}
      <details>
        <summary style={{ fontSize: 12, color: t.textSecondary, cursor: 'pointer' }}>How this was checked</summary>
        <p style={{ margin: '4px 0', fontSize: 12, color: t.textSecondary }}>
          Method: {result.method.label}, compared with {result.baseline.label}, from {result.history.length} {result.grain}s of history{result.startsAfterShift ? ` (starting after the level shifted in ${result.startsAfterShift})` : ''}.
        </p>
        <ChecksList checks={result.checks} t={t} />
      </details>
    </>
  );
}

/** History as a line, the forecast inside its range band. Axis ends to the range's rounding step. */
function ForecastChart({ forecast, t }: { forecast: ForecastTileAnswered; t: Theme }) {
  const history = forecast.history.slice(-48);
  if (history.length < 2 || !forecast.points.length) return null;
  const width = 600;
  const height = 150;
  const pad = 6;
  const values = [...history.map((point) => point.value), ...forecast.points.flatMap((point) => [point.low, point.high])];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.abs(max) || 1;
  const count = history.length + forecast.points.length;
  const x = (at: number) => pad + (at / Math.max(1, count - 1)) * (width - pad * 2);
  const y = (value: number) => pad + (1 - (value - min) / span) * (height - pad * 2);
  const last = history.at(-1)!;
  const lastX = x(history.length - 1);
  const ahead = forecast.points.map((point, at) => ({ point, at: x(history.length + at) }));
  const path = history.map((point, at) => `${at ? 'L' : 'M'}${x(at).toFixed(1)},${y(point.value).toFixed(1)}`).join(' ');
  const band = [
    `${lastX.toFixed(1)},${y(last.value).toFixed(1)}`,
    ...ahead.map(({ point, at }) => `${at.toFixed(1)},${y(point.high).toFixed(1)}`),
    ...ahead.slice().reverse().map(({ point, at }) => `${at.toFixed(1)},${y(point.low).toFixed(1)}`),
  ].join(' ');
  const centre = [`M${lastX.toFixed(1)},${y(last.value).toFixed(1)}`, ...ahead.map(({ point, at }) => `L${at.toFixed(1)},${y(point.value).toFixed(1)}`)].join(' ');
  const step = forecast.points[0]!.rounded.step;
  const figure = (value: number) => seriesFigureText(step > 0 ? Math.round(value / step) * step : value, forecast.unit, step);
  return (
    <figure style={{ margin: 0 }} aria-label={`${forecast.measure.label}: ${history.length} ${forecast.grain}s of history and the forecast with its ${Math.round(forecast.level * 100)}% range`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: t.textMuted }}><span>{figure(max)}</span></div>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" style={{ width: '100%', height: 150, display: 'block' }} aria-hidden="true">
        <line x1={lastX} x2={lastX} y1={pad} y2={height - pad} stroke={t.cellBorder} strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
        <polygon points={band} fill={ACCENT} fillOpacity={0.18} />
        <path d={path} fill="none" stroke={t.textSecondary} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        <path d={centre} fill="none" stroke={ACCENT} strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
      </svg>
      <figcaption style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: t.textMuted }}>
        <span>{history[0]!.label} · {figure(min)}</span>
        <span>{forecast.points.at(-1)!.label}</span>
      </figcaption>
    </figure>
  );
}

/** "SQL this ran": every statement in order, exactly as executed, with its rows. */
export function StatementsView({ statements, t, onCopyToCell, open = false }: { statements: AnalysisCellStatement[]; t: Theme; onCopyToCell?: (statement: AnalysisCellStatement) => void; open?: boolean }) {
  return (
    <details data-testid="analysis-cell-sql" open={open} style={{ borderTop: `1px solid ${t.cellBorder}`, paddingTop: 6 }}>
      <summary style={{ fontSize: 12, color: t.textSecondary, cursor: 'pointer' }}>SQL this ran ({statements.length} statement{statements.length === 1 ? '' : 's'}, in order)</summary>
      <ol style={{ margin: '6px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {statements.map((statement) => <StatementView key={statement.id} statement={statement} t={t} onCopyToCell={onCopyToCell} />)}
      </ol>
    </details>
  );
}

function StatementView({ statement, t, onCopyToCell }: { statement: AnalysisCellStatement; t: Theme; onCopyToCell?: (statement: AnalysisCellStatement) => void }) {
  const [all, setAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const rows = all ? statement.rows : statement.rows.slice(0, STATEMENT_ROWS_SHOWN);
  const button: React.CSSProperties = { background: 'transparent', border: `1px solid ${t.cellBorder}`, borderRadius: 4, color: t.textSecondary, fontSize: 11, padding: '2px 8px', cursor: 'pointer' };
  return (
    <li data-testid={`analysis-statement-${statement.id}`} style={{ fontSize: 12 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong>{statement.title}</strong>
        <span style={{ color: t.textMuted }}>
          {statement.error ? 'did not run' : `${statement.cut ? `more than ${statement.rows.length}` : statement.rowCount} row${statement.rowCount === 1 ? '' : 's'} · ${statement.durationMs} ms`}
        </span>
        <button
          type="button"
          style={button}
          onClick={() => {
            void navigator.clipboard?.writeText(statement.sql).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        {onCopyToCell ? <button type="button" style={button} onClick={() => onCopyToCell(statement)}>Copy to a new SQL cell</button> : null}
      </div>
      <pre style={{ margin: '4px 0', padding: 8, background: t.editorBg, border: `1px solid ${t.cellBorder}`, borderRadius: 4, fontFamily: t.fontMono, fontSize: 11, whiteSpace: 'pre-wrap', overflowX: 'auto' }}>{statement.sql}</pre>
      {statement.error ? <p role="alert" style={{ margin: 0, color: t.error }}>{statement.error}</p> : null}
      {statement.columns.length && statement.rows.length ? (
        <div style={{ overflowX: 'auto', maxHeight: 240, overflowY: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', fontSize: 11, fontFamily: t.fontMono }}>
            <thead>
              <tr style={{ background: t.tableHeaderBg }}>
                {statement.columns.map((column) => <th key={column} style={{ textAlign: 'left', padding: '2px 8px', borderBottom: `1px solid ${t.tableBorder}` }}>{column}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, at) => (
                <tr key={at}>
                  {statement.columns.map((column) => <td key={column} style={{ padding: '1px 8px' }}>{statementCellText(row[column])}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
          {statement.rows.length > STATEMENT_ROWS_SHOWN ? (
            <button type="button" style={{ ...button, marginTop: 4 }} onClick={() => setAll((value) => !value)}>
              {all ? `Show the first ${STATEMENT_ROWS_SHOWN}` : `Show all ${statement.rows.length} rows`}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
