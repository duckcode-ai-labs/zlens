import { useState, type CSSProperties, type DragEvent } from 'react';
import { api } from '../../api/client';
import type { ReportCompareRecording, ReportCompareRequest, ReportComparison, ReportVerdict } from '../../store/types';
import type { Theme } from '../../themes/notebook-theme';

/**
 * Compare with the old report: drop an export, say the report's filters, read
 * every difference. On a saved query's own page and on the Import screen. The
 * same comparison as `zlens migrate compare`, so its messages name the same
 * options; on the screen those are the fields here.
 */

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_SHOWN_DIFFERENCES = 50;

const OPTION_WORDS: Array<[RegExp, string]> = [
  [/Waive it with --waive ("[^"]*")/g, 'To waive it, write $1 in Waived filters'],
  [/name it with --key\b/g, 'name it under More options, in Keys'],
  [/map it with --map ("[^"]*")/g, 'write $1 in Column names, under More options'],
  [/--filter\b/g, 'Filters'],
  [/--waive\b/g, 'Waived filters'],
  [/--map\b/g, 'Column names'],
  [/--key\b/g, 'Keys'],
  [/--ignore\b/g, 'Ignore'],
  [/--file-rows\b/g, "Only the file's rows"],
  [/--tolerance\b/g, 'Tolerance'],
  [/--worksheet\b/g, 'Worksheet'],
  [/--dates dmy\b/g, 'Dates day first'],
  [/--query\b/g, 'a saved query'],
];

/** A message written for the terminal, in the words of this panel. */
export function screenWords(text: string): string {
  return OPTION_WORDS.reduce((words, [flag, label]) => words.replace(flag, label), text);
}

/**
 * A value in the table of differences: a number grouped, at most 15 significant
 * digits (as a spreadsheet shows it), so a file's `1362123458.1901999` reads
 * 1,362,123,458.1902, like the ZLens column. A cell the report printed its own
 * way (`$1,234.50`, `14.9%`) is shown as printed. The same as `shownValue` in
 * the CLI's report check; display only, the comparison keeps every digit.
 */
export function shownValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '(empty)';
  if (typeof value === 'string') {
    const text = value.trim();
    // A whole number is grouped digit for digit; only a fraction can carry float noise.
    if (/^-?\d+$/.test(text)) return grouped(text);
    return /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text) ? shownNumber(Number(text)) : value;
  }
  return shownNumber(value);
}

function shownNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const text = Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(15)));
  return /e/i.test(text) ? text : grouped(text);
}

/** `-1234567.5` as `-1,234,567.5`. */
function grouped(text: string): string {
  const [whole = '', fraction] = text.split('.');
  const sign = whole.startsWith('-') ? '-' : '';
  return `${sign}${whole.slice(sign.length).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction ? `.${fraction}` : ''}`;
}

export function verdictTone(verdict: ReportVerdict): 'ok' | 'warn' | 'info' {
  return verdict === 'matches' ? 'ok' : verdict === 'differs' ? 'warn' : 'info';
}

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);

function columnNames(text: string): Record<string, string> {
  const named: Record<string, string> = {};
  for (const line of lines(text)) {
    const at = line.indexOf('=');
    if (at <= 0) throw new Error(`Write each column name as Column=metric. "${line}" has no =.`);
    named[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return named;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

export function ReportComparePanel({ query, queryPath, certified = false, worksheets, onRecorded, primaryButton, t }: {
  /** The saved query to compare, instead of the metrics the file's columns name. */
  query?: string;
  /** That saved query is already certified: its receipt keeps what was true then. */
  certified?: boolean;
  /** The saved query's file, so it is found by its file as well as its name. */
  queryPath?: string;
  worksheets?: Array<{ name: string; filters: Array<{ field: string; words: string }> }>;
  onRecorded?: () => void;
  primaryButton: CSSProperties;
  t: Theme;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [worksheet, setWorksheet] = useState('');
  const [filters, setFilters] = useState('');
  const [waived, setWaived] = useState('');
  const [names, setNames] = useState('');
  const [keys, setKeys] = useState('');
  const [ignore, setIgnore] = useState('');
  const [tolerance, setTolerance] = useState('');
  const [fileRows, setFileRows] = useState(false);
  const [dayFirst, setDayFirst] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<ReportComparison | null>(null);
  const [recording, setRecording] = useState<ReportCompareRecording | null>(null);
  const [recorded, setRecorded] = useState(false);

  const choose = (chosen: File | undefined) => {
    if (!chosen) return;
    setResult(null);
    setRecorded(false);
    if (chosen.size > MAX_FILE_BYTES) {
      setFile(null);
      setMessage(`${chosen.name} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      return;
    }
    setMessage(null);
    setFile(chosen);
  };

  const record = async (id: string) => {
    try {
      await api.recordComparison(id);
      setRecorded(true);
      onRecorded?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The result was not recorded.');
    }
  };

  const compare = async () => {
    if (!file) return;
    setBusy(true);
    setMessage(null);
    setResult(null);
    setRecorded(false);
    try {
      const body: ReportCompareRequest = {
        file: { name: file.name, base64: await readAsBase64(file) },
        ...(query ? { query } : {}),
        ...(query && queryPath ? { queryPath } : {}),
        ...(worksheet ? { worksheet } : {}),
        filters: lines(filters),
        waive: lines(waived),
        map: columnNames(names),
        keys: lines(keys),
        ignore: lines(ignore),
        fileRows,
        ...(tolerance.trim() ? { tolerance: tolerance.trim() } : {}),
        ...(dayFirst ? { dates: 'dmy' as const } : {}),
      };
      const compared = await api.compareWithReport(body);
      setResult(compared.comparison);
      setRecording(compared.recording);
      if (compared.recording === 'with-compare') await record(compared.comparison.id);
    } catch (error) {
      setMessage(screenWords(error instanceof Error ? error.message : 'The comparison did not run.'));
    } finally {
      setBusy(false);
    }
  };

  const label: CSSProperties = { display: 'grid', gap: 3, fontSize: 11, fontWeight: 700, color: t.textSecondary, fontFamily: t.font };
  const field: CSSProperties = { fontSize: 11, fontFamily: t.fontMono, color: t.textPrimary, background: 'transparent', border: `1px solid ${t.headerBorder}`, borderRadius: 6, padding: '4px 6px', minWidth: 0, width: '100%', boxSizing: 'border-box' };
  const chosenSheet = worksheets?.find((candidate) => candidate.name === worksheet);
  const waivedField = (
    <label style={label}>
      Waived filters, with your reason
      <textarea rows={1} value={waived} onChange={(event) => setWaived(event.target.value)} placeholder="Order Date: covers every row" style={field} />
    </label>
  );

  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 8, minWidth: 0 }}>
      <label
        onDragOver={(event: DragEvent) => event.preventDefault()}
        onDrop={(event: DragEvent) => {
          event.preventDefault();
          choose(event.dataTransfer.files[0]);
        }}
        style={{ display: 'block', border: `1px dashed ${t.headerBorder}`, borderRadius: 8, padding: 10, cursor: 'pointer', fontSize: 11, color: t.textSecondary, lineHeight: 1.4, overflowWrap: 'anywhere' }}
      >
        <span style={{ display: 'block', fontWeight: 700, color: t.textPrimary }}>The old report's export (CSV or Excel)</span>
        {file ? file.name : "Drop it here, or choose it: from Tableau's Download → Crosstab, a Power BI visual's Export data, or a download of the old query's result."}
        <input type="file" accept=".csv,.tsv,.txt,.xlsx" aria-label="The old report's export" onChange={(event) => choose(event.target.files?.[0])} style={{ display: 'block', marginTop: 6, fontSize: 11, maxWidth: '100%' }} />
      </label>
      {(worksheets?.length ?? 0) > 0 && (
        <label style={label}>
          Worksheet
          <select value={worksheet} onChange={(event) => setWorksheet(event.target.value)} style={field}>
            <option value="">None</option>
            {worksheets!.map((candidate) => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
          </select>
        </label>
      )}
      {chosenSheet && chosenSheet.filters.length > 0 && (
        <span style={{ fontSize: 11, color: t.textMuted, lineHeight: 1.4 }}>
          Saved on this worksheet: {chosenSheet.filters.map((filter) => filter.words).join('; ')}. An export does not show them, so state or waive each one.
        </span>
      )}
      {/* A saved query takes its report's filters as its own parameters: only metrics take stated filters. */}
      {!query && (
        <label style={label}>
          Filters on the report, one per line
          <textarea rows={2} value={filters} onChange={(event) => setFilters(event.target.value)} placeholder="order_date >= 2024-01-01" style={field} />
        </label>
      )}
      {!query && waivedField}
      <details>
        <summary style={{ cursor: 'pointer', fontSize: 11, fontWeight: 700, color: t.textSecondary }}>More options</summary>
        <div style={{ display: 'grid', gap: 8, marginTop: 6 }}>
          {query && waivedField}
          <label style={label}>
            Column names, one per line
            <textarea rows={2} value={names} onChange={(event) => setNames(event.target.value)} placeholder="Sales=total_sales" style={field} />
          </label>
          <label style={label}>
            Keys, one per line
            <textarea rows={1} value={keys} onChange={(event) => setKeys(event.target.value)} style={field} />
          </label>
          <label style={label}>
            Ignore, one per line
            <textarea rows={1} value={ignore} onChange={(event) => setIgnore(event.target.value)} style={field} />
          </label>
          <label style={label}>
            Tolerance
            <input value={tolerance} onChange={(event) => setTolerance(event.target.value)} placeholder="0.5%" style={field} />
          </label>
          <label style={{ ...label, display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={fileRows} onChange={(event) => setFileRows(event.target.checked)} />
            Only the file's rows
          </label>
          <label style={{ ...label, display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={dayFirst} onChange={(event) => setDayFirst(event.target.checked)} />
            Dates day first
          </label>
        </div>
      </details>
      <button onClick={() => void compare()} disabled={!file || busy} style={primaryButton}>{busy ? 'Comparing...' : 'Compare'}</button>
      {message && <span role="alert" style={{ fontSize: 11, color: '#d29922', lineHeight: 1.4, overflowWrap: 'anywhere' }}>{message}</span>}
      {result && (
        <ComparisonResult
          result={result}
          recording={recording}
          recorded={recorded}
          certified={certified}
          onRecord={() => void record(result.id)}
          primaryButton={primaryButton}
          t={t}
        />
      )}
    </div>
  );
}

/**
 * Where a recorded result now lives, and where it shows next. A certified query's receipt keeps what was
 * true when it was certified; a later result shows beside it, and a Differs warns next to Certified (V14).
 */
export function recordedWords(result: ReportComparison, certified = false): string {
  if (result.target?.kind === 'query' && certified) {
    const warns = result.comparison.verdict === 'differs' ? ', with a warning next to Certified' : '';
    return `Recorded for the saved query ${result.target.name}. It is already certified: its receipt keeps what was true when it was certified, and this result shows beside it${warns}.`;
  }
  if (result.target?.kind === 'query') return `Recorded for the saved query ${result.target.name}. When you certify it, its receipt shows this result.`;
  return 'Recorded beside each metric it compared. Approving a draft shows this result.';
}

/**
 * The verdict line over a comparison: what differs first, then what was found (V14 retest: "Differs: 5 of 5 rows,
 * 4 of 5 values." read as if 5 rows differed). "Differs: 1 of 5 values (row FRANCE, Order revenue). 5 of 5 rows
 * found." and "Matches: 5 of 5 rows, every value." The record of it, on the page and the receipt, counts the same
 * way: the values that differ, never the equal ones (V2 retest).
 */
export function comparisonVerdictLine(comparison: ReportComparison['comparison'], scope: string[] = []): string {
  const { rows, values, verdict, differences } = comparison;
  const found = `${rows.inBoth} of ${rows.inFile} ${rows.inFile === 1 ? 'row' : 'rows'}`;
  // Rows only ZLens has are a difference too: said here as on the record (report-match/record.ts, matchWords).
  const extra = verdict === 'differs' && rows.onlyInZLens > 0 ? `, ${rows.onlyInZLens} more in ZLens` : '';
  const withScope = scope.length ? `, with ${scope.join(' and ')}` : '';
  const differing = Math.max(0, values.compared - values.equal);
  if (verdict === 'matches') {
    const shown = values.compared > 0 && differing === 0 ? 'every value' : `${values.equal} of ${values.compared} values`;
    return `Matches: ${found}, ${shown}${withScope}.`;
  }
  if (verdict === 'differs') {
    if (differing > 0) {
      const only = differing === 1 && differences.length === 1 ? differences[0] : undefined;
      const where = only ? ` (${only.key.length ? `row ${only.key.join(' · ')}` : 'the total'}, ${only.column})` : '';
      return `Differs: ${differing} of ${values.compared} ${values.compared === 1 ? 'value' : 'values'}${where}. ${found} found${extra}${withScope}.`;
    }
    const agree = values.compared === 0 ? '' : values.compared === 1 ? '; the value in them matches' : `; all ${values.compared} values in them match`;
    return `Differs: ${found} found${extra}${withScope}${agree}.`;
  }
  return `Not proven: ${found} found, ${values.equal} of ${values.compared} values equal${withScope}.`;
}

/** One comparison, read top to bottom: the verdict, why, then every difference shown. */
export function ComparisonResult({ result, recording, recorded, certified = false, onRecord, primaryButton, t }: {
  result: ReportComparison;
  recording: ReportCompareRecording | null;
  recorded: boolean;
  /** The saved query compared is already certified. */
  certified?: boolean;
  onRecord: () => void;
  primaryButton: CSSProperties;
  t: Theme;
}) {
  const { comparison } = result;
  const { rows, verdict } = comparison;
  const scope = [...result.filters.stated, ...result.filters.waived.map((text) => `waived ${text}`)];
  const heading: CSSProperties = { fontSize: 11, fontWeight: 700, color: t.textSecondary };
  const text: CSSProperties = { fontSize: 11, color: t.textMuted, lineHeight: 1.4, overflowWrap: 'anywhere' };
  const color = verdict === 'matches' ? '#2ea043' : verdict === 'differs' ? '#d29922' : t.accent;
  const cell: CSSProperties = { fontSize: 11, padding: '2px 8px 2px 0', textAlign: 'left', color: t.textPrimary, overflowWrap: 'anywhere' };
  return (
    <div role="status" style={{ display: 'grid', gap: 6, borderTop: `1px solid ${t.headerBorder}`, paddingTop: 8, minWidth: 0 }}>
      <span style={{ fontSize: 12, fontWeight: 800, color }}>
        {comparisonVerdictLine(comparison, scope)}
      </span>
      {comparison.missing.map((item) => <span key={item} style={{ ...text, color: '#d29922' }}>{screenWords(item)}</span>)}
      {rows.totalsSetAside > 0 && <span style={text}>{rows.totalsSetAside} total row{rows.totalsSetAside === 1 ? '' : 's'} set aside.</span>}
      <details>
        <summary style={{ ...heading, cursor: 'pointer' }}>Columns</summary>
        <div style={{ display: 'grid', gap: 2, marginTop: 4 }}>
          {Object.entries(result.mapping).map(([column, meaning]) => {
            const number = comparison.numbers.find((item) => item.column === column);
            return <span key={column} style={text}>{column}: {meaning}{number ? `, at ${number.precision}` : ''}</span>;
          })}
        </div>
      </details>
      {comparison.differences.length > 0 && (
        <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead>
              <tr>{['Row', 'Column', 'Old report', 'ZLens'].map((title) => <th key={title} style={{ ...cell, ...heading }}>{title}</th>)}</tr>
            </thead>
            <tbody>
              {comparison.differences.slice(0, MAX_SHOWN_DIFFERENCES).map((item, index) => (
                <tr key={`${item.key.join('|')}-${item.column}-${index}`}>
                  <td style={cell}>{item.key.join(' · ') || 'The total'}</td>
                  <td style={cell}>{item.column}</td>
                  <td style={cell}>{shownValue(item.old)}</td>
                  <td style={cell}>{shownValue(item.zlens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {comparison.differences.length > MAX_SHOWN_DIFFERENCES && <span style={text}>…and {comparison.differences.length - MAX_SHOWN_DIFFERENCES} more.</span>}
      {comparison.onlyInFile.length > 0 && <span style={text}>Only in the export: {comparison.onlyInFile.slice(0, 20).map((key) => key.join(' · ') || '(empty)').join(', ')}</span>}
      {comparison.onlyInZLens.length > 0 && <span style={text}>Only in ZLens: {comparison.onlyInZLens.slice(0, 20).map((key) => key.join(' · ') || '(empty)').join(', ')}</span>}
      {comparison.reasons.length > 0 && <span style={heading}>Possible reasons</span>}
      {comparison.reasons.map((reason) => <span key={reason} style={text}>{screenWords(reason)}</span>)}
      {comparison.notes.map((note) => <span key={note} style={text}>{screenWords(note)}</span>)}
      {result.filters.seen.length > 0 && (
        <span style={text}>Filters ZLens can see, as saved (they may have been changed before exporting): {result.filters.seen.join('; ')}</span>
      )}
      {recorded && <span style={text}>{recordedWords(result, certified)}</span>}
      {!recorded && recording === 'separate' && <button onClick={onRecord} style={primaryButton}>Record this result</button>}
      {recording === 'refused' && <span style={text}>Another person could see different figures here, so this result is yours and is not recorded. Someone who sees every row can compare the file and record it.</span>}
    </div>
  );
}
