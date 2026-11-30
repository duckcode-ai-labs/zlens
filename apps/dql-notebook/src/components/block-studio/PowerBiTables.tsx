import { useEffect, useState, type CSSProperties } from 'react';
import type { ImportReportTable } from '../../store/types';
import type { Theme } from '../../themes/notebook-theme';

/**
 * A Power BI report's tables on the Import screen (.pbix, P2): what each was
 * matched to among the tables ZLens has read, or why not. The person confirms
 * a match, picks another table or view, or leaves the table out because its
 * data is not from the database (typed into Power BI, a file). Importing again
 * with those choices drafts each visual on a matched table.
 */

/** What the person may type or pick to leave a table out; the server reads the same words. */
export const LEAVE_OUT = 'leave out';
const OTHER = '__other__';

/** One line for a table: what it is matched to and how, or why not. */
export function reportTableWords(table: ImportReportTable): string {
  const visuals = `${table.visuals} visual${table.visuals === 1 ? '' : 's'}`;
  if (table.table) {
    const how = table.status === 'picked' ? 'the table you picked' : table.how === 'name' ? 'matched by its name and columns' : 'matched by its columns';
    return `${table.table.label}, ${how}. ${visuals} became drafts.`;
  }
  return `${table.status === 'left-out' ? 'Left out' : 'Not matched'}, ${visuals}. ${table.reason ?? ''}`.trim();
}

/** The picks to import again with: every table's choice, the matched ones kept as they are. */
export function picksFor(tables: ImportReportTable[], chosen: Record<string, string>): Record<string, string> {
  const picks: Record<string, string> = {};
  for (const table of tables) {
    const choice = chosen[table.entity]?.trim();
    if (choice) picks[table.entity] = choice;
    else if (table.table) picks[table.entity] = table.table.id;
  }
  return picks;
}

export function PowerBiTablesSection({ sessionId, tables, busy, onImportAgain, primaryButton, t }: {
  /** The import these tables are from: a new one starts from what it matched. */
  sessionId: string;
  tables: ImportReportTable[];
  busy: boolean;
  /** Imports the same files again, each Power BI table matched as picked. */
  onImportAgain: (picks: Record<string, string>) => void;
  primaryButton: CSSProperties;
  t: Theme;
}) {
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  useEffect(() => {
    setChosen({});
    setTyped({});
  }, [sessionId]);

  const text: CSSProperties = { fontSize: 11, color: t.textMuted, lineHeight: 1.4, overflowWrap: 'anywhere' };
  const field: CSSProperties = { fontSize: 11, fontFamily: t.fontMono, color: t.textPrimary, background: 'transparent', border: `1px solid ${t.headerBorder}`, borderRadius: 6, padding: '4px 6px', minWidth: 0, width: '100%', boxSizing: 'border-box' };
  const choiceOf = (table: ImportReportTable) => chosen[table.entity] ?? (table.status === 'left-out' ? LEAVE_OUT : table.table?.id ?? '');
  const pickOf = (table: ImportReportTable) => {
    const choice = choiceOf(table);
    return choice === OTHER ? typed[table.entity]?.trim() ?? '' : choice;
  };
  const changed = tables.some((table) => {
    const pick = pickOf(table);
    return pick !== (table.status === 'left-out' ? LEAVE_OUT : table.table?.id ?? '');
  });
  const picks = picksFor(tables, Object.fromEntries(tables.map((table) => [table.entity, pickOf(table)])));

  return (
    <div data-testid="powerbi-tables" style={{ border: `1px solid ${t.headerBorder}`, borderRadius: 8, padding: '8px 10px', display: 'grid', gap: 8, minWidth: 0 }}>
      <span style={{ fontSize: 12, fontWeight: 800, color: t.textSecondary, fontFamily: t.font }}>Power BI tables</span>
      <span style={text}>Each visual becomes a draft once its Power BI table is matched to a table ZLens has read. Check each match, or pick another table or view.</span>
      {tables.map((table) => {
        const choice = choiceOf(table);
        const known = new Set(table.options.map((option) => option.id));
        return (
          <div key={`${table.file}#${table.entity}`} style={{ display: 'grid', gap: 4, minWidth: 0 }}>
            <span style={{ fontSize: 11.5, fontWeight: 700, color: t.textPrimary, overflowWrap: 'anywhere' }}>'{table.entity}' <span style={{ fontWeight: 400, color: t.textMuted }}>uses {table.columns.join(', ')}</span></span>
            <span style={{ ...text, color: table.table ? t.textMuted : '#d29922' }}>{reportTableWords(table)}</span>
            <select
              aria-label={`Table for ${table.entity}`}
              value={choice && !known.has(choice) && choice !== LEAVE_OUT && choice !== OTHER ? OTHER : choice}
              onChange={(event) => setChosen((current) => ({ ...current, [table.entity]: event.target.value }))}
              style={field}
            >
              <option value="">Not matched</option>
              {table.options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}{option.missing.length ? ` (no ${option.missing.join(', ')})` : ''}
                </option>
              ))}
              <option value={OTHER}>Another table or view…</option>
              <option value={LEAVE_OUT}>Leave out: not from the database (typed into Power BI, a file)</option>
            </select>
            {choice === OTHER && (
              <input
                aria-label={`Another table for ${table.entity}`}
                value={typed[table.entity] ?? ''}
                onChange={(event) => setTyped((current) => ({ ...current, [table.entity]: event.target.value }))}
                placeholder="SCHEMA.TABLE_OR_VIEW"
                style={field}
              />
            )}
          </div>
        );
      })}
      {changed && (
        <button type="button" onClick={() => onImportAgain(picks)} disabled={busy} style={{ ...primaryButton, justifySelf: 'start' }}>
          {busy ? 'Importing...' : 'Import again with these tables'}
        </button>
      )}
    </div>
  );
}
