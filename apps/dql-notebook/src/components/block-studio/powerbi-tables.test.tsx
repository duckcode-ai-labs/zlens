import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ImportReportTable } from '../../store/types';
import { themes } from '../../themes/notebook-theme';
import { LEAVE_OUT, picksFor, PowerBiTablesSection, reportTableWords } from './PowerBiTables';

/**
 * Importing a .pbix (P2): each Power BI table its visuals read is matched to a table ZLens has read, or not; the
 * person confirms the match, picks another table or view, or leaves out data that is not from the database.
 */
const t = themes.paper;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');

const matched: ImportReportTable = {
  file: 'net-revenue-by-nation-1997.pbix',
  entity: 'TPCH revenue',
  columns: ['NATION', 'NET_REVENUE', 'SHIP_YEAR'],
  visuals: 4,
  status: 'matched',
  how: 'name',
  table: { id: 'warehouse.tpch.tpch_revenue', label: 'TPCH.TPCH_REVENUE' },
  options: [{ id: 'warehouse.tpch.tpch_revenue', label: 'TPCH.TPCH_REVENUE', missing: [] }],
};
const notMatched: ImportReportTable = {
  ...matched,
  entity: 'Targets',
  columns: ['REGION', 'TARGET'],
  visuals: 1,
  status: 'not-matched',
  how: undefined,
  table: undefined,
  reason: 'No table ZLens has read has REGION and TARGET. If its data was typed into Power BI ("Enter data") or comes from a file, it is not from Snowflake: leave it out. Otherwise pick its table or view.',
  options: [{ id: 'warehouse.tpch.region', label: 'TPCH.REGION', missing: ['TARGET'] }],
};

describe('Power BI tables on the Import screen', () => {
  it('says what each table was matched to, or why not, with the tables to pick from', () => {
    const words = text(renderToStaticMarkup(<PowerBiTablesSection sessionId="imp_1" tables={[matched, notMatched]} busy={false} onImportAgain={() => {}} primaryButton={{}} t={t} />));
    expect(words).toContain('Power BI tables');
    expect(words).toContain("'TPCH revenue' uses NATION, NET_REVENUE, SHIP_YEAR");
    expect(words).toContain('TPCH.TPCH_REVENUE, matched by its name and columns. 4 visuals became drafts.');
    expect(words).toContain('Not matched, 1 visual. No table ZLens has read has REGION and TARGET. If its data was typed into Power BI ("Enter data")');
    expect(words).toContain('TPCH.REGION (no TARGET)');
    expect(words).toContain('Another table or view…');
    expect(words).toContain('Leave out: not from the database (typed into Power BI, a file)');
    // Nothing changed yet: nothing to import again.
    expect(words).not.toContain('Import again');
  });

  it('says a table left out as left out, and one the person picked as picked', () => {
    expect(reportTableWords({ ...notMatched, status: 'left-out', reason: 'Left out: not from Snowflake. You said its data was typed into Power BI or comes from a file.' })).toBe('Left out, 1 visual. Left out: not from Snowflake. You said its data was typed into Power BI or comes from a file.');
    expect(reportTableWords({ ...matched, status: 'picked', how: undefined })).toBe('TPCH.TPCH_REVENUE, the table you picked. 4 visuals became drafts.');
  });

  it('imports again with every table: the matched ones kept, the others as chosen', () => {
    expect(picksFor([matched, notMatched], { Targets: 'warehouse.tpch.region' })).toEqual({ 'TPCH revenue': 'warehouse.tpch.tpch_revenue', Targets: 'warehouse.tpch.region' });
    expect(picksFor([matched, notMatched], { 'TPCH revenue': LEAVE_OUT })).toEqual({ 'TPCH revenue': 'leave out' });
  });
});
