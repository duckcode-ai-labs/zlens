import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Comparison } from '../report-match/compare.js';
import { certificateLine, precisionPhrase } from './certificate.js';
import { checklistCounts, checklistRow, largestDifference, screenWords, suggestionWords } from './checklist.js';
import { formMoment, formNotes, readExportForm, saysNoFilters, type ExportForm } from './form.js';
import { matchExportsToTiles, matchExportToTile, plainName } from './names.js';
import { checkedTileKind, planCheckedPage } from './page.js';
import { readinessReport } from './readiness.js';
import { latestExportFor, tileSourceFingerprint, type CheckRun } from './store.js';
import { CHECK_RELEASE_TEST_ENV, checkReleaseEnabled, checkReleaseTestOverride } from './switch.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = new Date('2026-12-04T15:00:00Z');

const tableauForm: ExportForm = {
  tool: 'tableau',
  sheet: 'Revenue by Region',
  signedInAs: 'analyst.one',
  filters: 'none',
  exportedAt: '2026-12-03T10:00',
};

describe('the checkRelease switch', () => {
  it('is off on a laptop and on in the ZLens app for Snowflake', () => {
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: false, env: {} })).toBe(false);
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: true, env: {} })).toBe(true);
  });

  it('takes an explicit test override either way, and ignores anything else', () => {
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: false, override: true, env: {} })).toBe(true);
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: true, override: false, env: {} })).toBe(false);
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: false, env: { [CHECK_RELEASE_TEST_ENV]: '1' } })).toBe(true);
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: true, env: { [CHECK_RELEASE_TEST_ENV]: 'off' } })).toBe(false);
    expect(checkReleaseTestOverride({ [CHECK_RELEASE_TEST_ENV]: 'maybe' })).toBeUndefined();
    expect(checkReleaseEnabled({ snowflakeAppSettingsOn: false, env: { [CHECK_RELEASE_TEST_ENV]: 'maybe' } })).toBe(false);
  });
});

describe('the form for each export', () => {
  it('reads a complete form, keeping only what was given', () => {
    const read = readExportForm({ ...tableauForm, parameters: '', refreshedAt: '2026-12-03T06:00', tileAppliesFilters: true }, NOW);
    expect(read.problems).toEqual([]);
    expect(read.form).toEqual({ ...tableauForm, refreshedAt: '2026-12-03T06:00', tileAppliesFilters: true });
  });

  it('says every problem at once, so the form is fixed in one go', () => {
    const read = readExportForm({ tool: 'looker', sheet: ' ', exportedAt: 'yesterday' }, NOW);
    expect(read.form).toBeUndefined();
    expect(read.problems).toEqual([
      'Say which tool the file came from: Tableau or Power BI.',
      'Name the worksheet the file was exported from.',
      'Say who was signed in to the tool when exporting: the numbers are what that person saw.',
      'Write the filters as they were on screen, or none.',
      '"yesterday" is not a date. Write it as 2026-12-04, or 2026-12-04T14:05.',
    ]);
  });

  it('names the visual for Power BI, and refuses a day that does not exist or an export from the future', () => {
    expect(readExportForm({ tool: 'powerbi', signedInAs: 'a', filters: 'none', exportedAt: '2026-12-01' }, NOW).problems).toEqual(['Name the visual the file was exported from.']);
    expect(readExportForm({ ...tableauForm, exportedAt: '2026-02-31' }, NOW).problems[0]).toContain('is not a date');
    expect(readExportForm({ ...tableauForm, exportedAt: '2026-12-09' }, NOW).problems).toEqual(['The export time 2026-12-09 is in the future.']);
    expect(readExportForm({ ...tableauForm, tileAppliesFilters: 'yes' }, NOW).problems).toEqual(['tileAppliesFilters must be true or false.']);
    expect(formMoment('2026-12-04T14:05+05:30')).toBe(Date.parse('2026-12-04T14:05:00+05:30'));
  });

  it('notes what can change a number: the extract refresh, a refresh after the export, and parameters', () => {
    expect(formNotes(tableauForm)).toEqual([]);
    const notes = formNotes({ ...tableauForm, refreshedAt: '2026-12-03T12:00', parameters: 'Top N = 10' });
    expect(notes[0]).toContain('Tableau\'s numbers come from an extract refreshed 2026-12-03T12:00');
    expect(notes[1]).toBe('The extract refresh time is after the export time: the export shows the data as it was before that refresh.');
    expect(notes[2]).toBe('Parameters on screen when exporting: Top N = 10.');
    expect(saysNoFilters({ filters: 'None.' })).toBe(true);
    expect(saysNoFilters({ filters: 'Region = East' })).toBe(false);
  });
});

describe('pairing exports with tiles by name', () => {
  const tiles = [
    { name: 'Revenue By Region', path: 'blocks/_drafts/sales/revenue-by-region.dql' },
    { name: 'Orders By Month', path: 'blocks/_drafts/sales/orders-by-month.dql' },
    { name: 'Total Revenue', path: 'blocks/_drafts/sales/total-revenue.dql' },
  ];

  it('reads names with case, spaces and download words set aside', () => {
    expect(plainName('Revenue by Region')).toBe('revenuebyregion');
    expect(plainName('revenue_by_region_crosstab (1).csv')).toBe('revenuebyregion');
    expect(plainName('Orders by Month - Data.xlsx')).toBe('ordersbymonth');
  });

  it('pairs by the form\'s worksheet first, then by the file name, and never guesses', () => {
    expect(matchExportToTile({ fileName: 'export.csv', sheet: 'Revenue by Region' }, tiles)).toEqual({ tile: tiles[0], by: 'sheet' });
    expect(matchExportToTile({ fileName: 'orders_by_month_crosstab.csv', sheet: 'Sheet 7' }, tiles)).toEqual({ tile: tiles[1], by: 'file name' });
    const none = matchExportToTile({ fileName: 'profit.csv', sheet: 'Profit' }, tiles);
    expect(none).toEqual({ problem: 'No tile is named like "Profit" or the file name profit.csv. Name the worksheet or visual as its tile is named.' });
    const twice = matchExportToTile({ fileName: 'x.csv', sheet: 'Total revenue' }, [...tiles, { name: 'total_revenue', path: 'b.dql' }]);
    expect('problem' in twice && twice.problem).toContain('2 tiles are named like the sheet "Total revenue"');
  });

  it('refuses two exports of one tile in one batch, and says which', () => {
    const pairs = matchExportsToTiles([
      { fileName: 'a.csv', sheet: 'Total Revenue' },
      { fileName: 'total revenue (1).csv' },
      { fileName: 'orders by month.csv' },
    ], tiles);
    expect(pairs.map((pair) => ('problem' in pair.match ? 'problem' : pair.match.tile.name))).toEqual(['problem', 'problem', 'Orders By Month']);
    expect('problem' in pairs[0]!.match && pairs[0]!.match.problem).toBe('total revenue (1).csv is also an export of Total Revenue. Compare one export per tile at a time.');
  });
});

describe('the certificate line', () => {
  const record = {
    report: 'Sales review · Revenue by Region',
    comparedAt: '2026-12-04T14:59:00.000Z',
    precision: '2 decimals',
    rows: { inFile: 4, inZLens: 4, inBoth: 4, onlyInFile: 0, onlyInZLens: 0 } as never,
    values: { compared: 4, equal: 4 },
    filters: { stated: [], waived: [] },
  };

  it('says what matched, when the numbers were taken, as whom, and how exactly, and nothing wider', () => {
    const line = certificateLine({ ...record, exportForm: tableauForm, numberColumns: ['Revenue'] });
    expect(line).toBe('Matches the Tableau export of the worksheet Revenue by Region on these cells: 4 values in 4 rows (Revenue), exported 2026-12-03T10:00, as analyst.one, to the displayed precision (2 decimals). No filters were on screen. Compared 2026-12-04.');
    expect(line).not.toMatch(/equivalent|convert|migrat/i);
  });

  it('keeps filter values out of the receipt, which is tracked in git, and says the refresh and any waiver', () => {
    const line = certificateLine({
      ...record,
      filters: { stated: [], waived: ['Applied filters: the tile applies them'] },
      exportForm: { ...tableauForm, tool: 'powerbi', sheet: 'Sales by customer', filters: 'Customer = Acme Corp', refreshedAt: '2026-12-03T06:00' },
    });
    expect(line).toContain('Matches the Power BI export of the visual Sales by customer on these cells');
    expect(line).toContain('The filters on screen are noted with the comparison. Its dataset was refreshed 2026-12-03T06:00. 1 filter waived.');
    expect(line).not.toContain('Acme');
  });

  it('says the full value when the file held more digits than it printed', () => {
    expect(precisionPhrase('the full value; the full value')).toBe('at the full value the file holds');
    expect(precisionPhrase('nothing compared')).toBe('with nothing compared');
    expect(precisionPhrase('whole numbers; 1 decimal')).toBe('to the displayed precision (whole numbers; 1 decimal)');
  });
});

describe('the checklist', () => {
  const comparison = (overrides: Partial<Comparison> = {}): Comparison => ({
    verdict: 'differs',
    rows: { inFile: 3, inZLens: 3, inBoth: 3, onlyInFile: 0, onlyInZLens: 0 } as never,
    values: { compared: 3, equal: 1 },
    numbers: [{ column: 'Revenue', name: 'revenue', verdict: 'differs', compared: 3, equal: 1, precision: '2 decimals', coarse: false, percentPoints: false }],
    differences: [
      { key: ['East'], column: 'Revenue', old: '1,200.00', zlens: 1210, kind: 'value' },
      { key: ['West'], column: 'Revenue', old: '900.00', zlens: 600, kind: 'value' },
    ],
    onlyInFile: [],
    onlyInZLens: [],
    notCompared: [],
    missing: [],
    reasons: ['ZLens is lower on 1 row: a join may drop rows the report keeps.'],
    notes: [],
    ...overrides,
  } as Comparison);

  it('shows the largest gap first, with both values and the share', () => {
    const largest = largestDifference(comparison());
    expect(largest).toMatchObject({ row: 'West', column: 'Revenue', old: '900.00', zlens: 600, gap: -300 });
    expect(largest!.words).toBe('West, Revenue: the export says 900, ZLens 600; ZLens is 300 lower (33.3%).');
  });

  it('says rows only on one side when no value differs', () => {
    const largest = largestDifference(comparison({ differences: [], onlyInFile: [['North'], ['South']] }));
    expect(largest!.words).toBe('2 rows only in the export (first North).');
  });

  const base = { name: 'Revenue By Region', path: 'blocks/_drafts/sales/revenue-by-region.dql', status: 'draft' as const };
  const latest = { fileName: 'revenue.csv', at: '2026-12-04T14:59:00.000Z', form: tableauForm, comparisonId: 'cmp_1', tileSourceSha256: 'abc', verdict: 'differs' as const };

  it('puts each tile in one of three states, and says why', () => {
    expect(checklistRow(base)).toMatchObject({ state: 'not-checked', why: 'No export was compared with it.' });
    expect(checklistRow({ ...base, status: 'missing' })).toMatchObject({ state: 'not-checked', why: 'Its saved query is no longer in the project.' });
    const differs = checklistRow({ ...base, sourceNow: 'abc', latest, detail: { comparison: comparison() } as never });
    expect(differs.state).toBe('differs');
    expect(differs.why).toBe('2 values of 3 differ from the Tableau export. Largest: West, Revenue: the export says 900, ZLens 600; ZLens is 300 lower (33.3%).');
    expect(differs.notes[0]).toBe('Possible reason: ZLens is lower on 1 row: a join may drop rows the report keeps.');
    const matches = checklistRow({ ...base, sourceNow: 'abc', latest: { ...latest, verdict: 'matches' }, detail: { comparison: comparison({ verdict: 'matches', values: { compared: 3, equal: 3 }, differences: [], reasons: [] }) } as never });
    expect(matches).toMatchObject({ state: 'matches', why: '3 values in 3 rows match the Tableau export, to the displayed precision (2 decimals).' });
    expect(matches.notes[0]).toBe('Tableau rounds an export to the display format, so the values were compared to the displayed precision (2 decimals).');
    expect(checklistCounts([differs, matches, checklistRow(base)])).toEqual({ matches: 1, differs: 1, notChecked: 1, certified: 0 });
  });

  it('marks a tile whose SQL changed since it was compared as not checked, and a stopped comparison with its reason', () => {
    const changed = checklistRow({ ...base, sourceNow: 'other', latest: { ...latest, verdict: 'matches' } });
    expect(changed).toMatchObject({ state: 'not-checked', why: 'Its SQL changed after it was compared with revenue.csv. Compare it again.' });
    const stopped = checklistRow({ ...base, latest: { fileName: 'revenue.csv', at: latest.at, stopped: 'The file is empty.' } });
    expect(stopped).toMatchObject({ state: 'not-checked', why: 'revenue.csv could not be compared: The file is empty.' });
  });

  it('reads the newest export for a tile, and fingerprints a source without its status line', () => {
    const run = { exports: [{ fileName: 'a', at: '1', tilePath: 'p' }, { fileName: 'b', at: '2', tilePath: 'q' }, { fileName: 'c', at: '3', tilePath: 'p' }] } as CheckRun;
    expect(latestExportFor(run, 'p')?.fileName).toBe('c');
    const draft = 'block "x" {\n  status = "draft"\n  query = """SELECT 1"""\n}\n';
    expect(tileSourceFingerprint(draft)).toBe(tileSourceFingerprint(draft.replace('"draft"', '"certified"')));
    expect(tileSourceFingerprint(draft)).not.toBe(tileSourceFingerprint(draft.replace('SELECT 1', 'SELECT 2')));
  });
});

describe('the page of checked tiles', () => {
  it('draws one number as a figure, one key as bars or a line over time, and anything else as a table', () => {
    expect(checkedTileKind({ keys: [], numbers: ['revenue'] })).toBe('kpi');
    expect(checkedTileKind({ keys: ['region'], numbers: ['revenue'] })).toBe('bar');
    expect(checkedTileKind({ keys: ['order_month'], numbers: ['orders', 'revenue'] })).toBe('line');
    expect(checkedTileKind({ keys: ['region', 'segment'], numbers: ['revenue'] })).toBe('table');
    expect(checkedTileKind({ keys: [], numbers: [] })).toBe('table');
  });

  it('lays figures across the top, then charts two to a row, then tables, with no overlap', () => {
    const placed = planCheckedPage([
      { name: 'Revenue by customer', path: 'a', status: 'draft', keys: ['customer', 'region'], numbers: ['revenue'] },
      { name: 'Total revenue', path: 'b', status: 'certified', keys: [], numbers: ['revenue'] },
      { name: 'Revenue by region', path: 'c', status: 'certified', keys: ['region'], numbers: ['revenue'] },
      { name: 'Orders by month', path: 'd', status: 'draft', keys: ['order_month'], numbers: ['orders'] },
    ]);
    expect(placed.map((tile) => [tile.name, tile.kind, tile.x, tile.y, tile.w])).toEqual([
      ['Total revenue', 'kpi', 0, 0, 3],
      ['Revenue by region', 'bar', 3, 0, 6],
      ['Orders by month', 'line', 0, 6, 6],
      ['Revenue by customer', 'table', 0, 12, 12],
    ]);
  });
});

describe('the readiness report on uploaded workbooks', () => {
  const WORKBOOK = `<?xml version='1.0' encoding='utf-8' ?>
<workbook source-build='2024.2.0' version='18.1'>
  <datasources>
    <datasource caption='Orders' inline='true' name='federated.1' version='18.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection caption='warehouse' name='postgres.1'>
            <connection class='postgres' dbname='shop' server='warehouse.internal' />
          </named-connection>
        </named-connections>
        <relation connection='postgres.1' name='Revenue by region (Custom SQL)' type='text'>SELECT region, SUM(amount) AS revenue FROM orders GROUP BY 1</relation>
      </connection>
      <column caption='Revenue' datatype='real' name='[Calculation_1]' role='measure' type='quantitative'>
        <calculation class='tableau' formula='SUM([revenue])' />
      </column>
      <column caption='Share of revenue' datatype='real' name='[Calculation_2]' role='measure' type='quantitative'>
        <calculation class='tableau' formula='[Calculation_1] / TOTAL([Calculation_1])' />
      </column>
      <column caption='My region only' datatype='boolean' name='[Calculation_3]' role='dimension' type='nominal'>
        <calculation class='tableau' formula='ISMEMBEROF(&quot;East&quot;) OR USERNAME() = [owner]' />
      </column>
    </datasource>
  </datasources>
  <worksheets>
    <worksheet name='Revenue by region'>
      <table><view><datasources><datasource caption='Orders' name='federated.1' /></datasources></view><panes><pane><mark class='Bar' /></pane></panes></table>
    </worksheet>
  </worksheets>
  <dashboards>
    <dashboard name='Sales review'><zones /></dashboard>
  </dashboards>
</workbook>
`;

  it('counts what the workbook holds, lists what is left out and why, and keeps nothing on disk', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'zlens-readiness-'));
    roots.push(projectRoot);
    const report = readinessReport(projectRoot, [
      { name: '../../Sales review.twb', bytes: Buffer.from(WORKBOOK) },
      { name: 'notes.docx', bytes: Buffer.from('x') },
    ], NOW);
    expect(report.counts).toMatchObject({ files: 1, worksheets: 1, dashboards: 1, queries: 1, calculations: 3 });
    expect(report.files[0]).toMatchObject({ file: 'Sales review.twb', tool: 'tableau' });
    expect(report.leftOut.map((item) => item.name)).toEqual(expect.arrayContaining(['Share of revenue', 'My region only']));
    expect(report.leftOut.every((item) => item.reason.length > 0)).toBe(true);
    expect(report.rowRules).toEqual([{ name: 'My region only', formula: 'ISMEMBEROF("East") OR USERNAME() = [owner]' }]);
    expect(report.notRead).toEqual([{ file: 'notes.docx', reason: 'Only Tableau workbooks (.twb, .twbx) and Power BI files (.pbix, .pbit) are read here.' }]);
    const privateDir = join(projectRoot, '.dql', 'local', 'private', 'readiness');
    expect(existsSync(privateDir) ? readdirSync(privateDir) : []).toEqual([]);
  });
});

describe('the comparison\'s command-line words, on the check\'s screen', () => {
  it('says what to do on the screen instead of a flag', () => {
    expect(screenWords('Count of order_id was not compared. The saved query\'s orders may be the same number: map it with --map "Count of order_id=orders".'))
      .toBe('Count of order_id was not compared. The saved query\'s orders may be the same number: pair them and compare again.');
    expect(screenWords('The key West repeats in the file, so the view has a field the export does not show. Add that field to the view, or compare a saved query at that grain.'))
      .toBe('The key West repeats in the file, so the view has a field the export does not show. Add that field to the view and export again, or name the column that tells the rows apart as the key, under the file\'s Columns.');
    expect(screenWords('Region could be the metric revenue or the dimension region. Say which: --map "Region=revenue", or --key "Region".'))
      .toBe('Region could be the metric revenue or the dimension region. Pair it with a column of the tile, or name it as the key, under the file\'s Columns.');
    expect(screenWords('Sales changes the rows, and the saved query has no such column. It has region, revenue. Map it with --map "Sales=column".')).not.toMatch(/--/);
    expect(suggestionWords({ map: { 'Count of order_id': 'orders' }, keys: ['order_id'] })).toBe('Count of order_id as orders, order_id as the key');
  });
});
