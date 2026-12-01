import { describe, expect, it } from 'vitest';
import { matchSqlOutputColumn, sqlOutputColumns } from './sql-output-columns.js';
import { applyDashboardFiltersToBlockExecution } from './local-runtime.js';
import { dashboardFilterableResultColumns } from './sql-result-filter.js';
import { viewerFilterBindingsForBlockTile, viewerFilterDeclarations } from './app-viewer-filters.js';

/** The Power BI draft's SQL from the V18 p8 test, exactly as History showed it. */
const POWER_BI_NATION_SQL = 'SELECT NATION AS "Nation", SUM(NET_REVENUE) AS "Net revenue" FROM ZLENS_REVIEW.TPCH.TPCH_REVENUE WHERE SHIP_YEAR = ${ship_year} GROUP BY NATION ORDER BY "Net revenue" DESC';

describe('sqlOutputColumns', () => {
  it('reads quoted aliases, their source column, and an aggregate alias', () => {
    expect(sqlOutputColumns(POWER_BI_NATION_SQL)).toEqual({
      complete: true,
      columns: [
        { name: 'Nation', quoted: true, written: '"Nation"', source: 'NATION' },
        { name: 'Net revenue', quoted: true, written: '"Net revenue"' },
      ],
    });
  });

  it('reads bare, qualified and implicit aliases', () => {
    const outputs = sqlOutputColumns('SELECT region, t.channel, n_name nation, SUM(x) total, CAST(y AS INT) AS y_int FROM t GROUP BY 1, 2, 3');
    expect(outputs?.complete).toBe(true);
    expect(outputs?.columns.map((column) => [column.name, column.quoted, column.source ?? null])).toEqual([
      ['region', false, 'region'],
      ['channel', false, 'channel'],
      ['nation', false, 'n_name'],
      ['total', false, null],
      ['y_int', false, null],
    ]);
  });

  it('reads the outer SELECT of a WITH query, not a CTE', () => {
    const outputs = sqlOutputColumns('WITH base AS (SELECT a AS inner_a FROM t) SELECT inner_a AS "Outer" FROM base');
    expect(outputs?.columns.map((column) => column.written)).toEqual(['"Outer"']);
  });

  it('says it is incomplete for a star or an unnamed expression', () => {
    expect(sqlOutputColumns('SELECT * FROM t')?.complete).toBe(false);
    expect(sqlOutputColumns('SELECT t.*, x FROM t')?.complete).toBe(false);
    expect(sqlOutputColumns('SELECT a + b FROM t')?.complete).toBe(false);
    expect(sqlOutputColumns("SELECT CASE WHEN a THEN 1 ELSE 2 END FROM t")?.complete).toBe(false);
  });

  it('ignores commas and keywords inside strings, comments and calls', () => {
    const outputs = sqlOutputColumns("SELECT COALESCE(a, 'x, FROM y') AS \"A, b\" -- , c\n, d FROM t");
    expect(outputs?.columns.map((column) => column.name)).toEqual(['A, b', 'd']);
  });

  it('reads past the note a Power BI draft starts with', () => {
    const outputs = sqlOutputColumns(`-- zlens-note: From Power BI net-revenue-by-nation-1997.pbix, page Page 1, visual "Net revenue by nation, 1997".\n${POWER_BI_NATION_SQL}`);
    expect(outputs?.columns.map((column) => column.written)).toEqual(['"Nation"', '"Net revenue"']);
  });

  it('is null for a statement that is not a SELECT', () => {
    expect(sqlOutputColumns('DELETE FROM t')).toBeNull();
    expect(sqlOutputColumns("SELECT 'open")).toBeNull();
  });
});

describe('matchSqlOutputColumn', () => {
  it('matches a quoted alias in any case, and by the column it renames', () => {
    expect(matchSqlOutputColumn(POWER_BI_NATION_SQL, 'NATION')).toEqual({ kind: 'found', column: expect.objectContaining({ written: '"Nation"' }) });
    expect(matchSqlOutputColumn(POWER_BI_NATION_SQL, 'nation')).toEqual({ kind: 'found', column: expect.objectContaining({ written: '"Nation"' }) });
    expect(matchSqlOutputColumn('SELECT n_name AS nation FROM t', 'N_NAME')).toEqual({ kind: 'found', column: expect.objectContaining({ written: 'nation' }) });
  });

  it('is missing only when the whole list was read', () => {
    expect(matchSqlOutputColumn(POWER_BI_NATION_SQL, 'region')).toEqual({ kind: 'missing' });
    expect(matchSqlOutputColumn('SELECT * FROM t', 'region')).toEqual({ kind: 'unknown' });
  });
});

describe('App page filters on a Power BI draft (V18 p8 item 1)', () => {
  const sqlParams = [{ name: 'ship_year', position: 1 }] as never[];

  it('names the quoted output column the way the query wrote it', () => {
    const applied = applyDashboardFiltersToBlockExecution({
      sql: POWER_BI_NATION_SQL.replace('${ship_year}', '$1'),
      sqlParams,
      variables: { ship_year: 1997, Nation: 'FRANCE' },
      block: { name: 'Net revenue by nation, 1997' },
      dashboard: { filters: viewerFilterDeclarations([{ column: 'Nation', values: ['FRANCE'], tileIds: ['nation'] }]) },
      tileId: 'nation',
      tileFilterBindings: [{ filter: 'Nation', binding: 'Nation', mode: 'predicate' }],
    });
    expect(applied.skippedFilters).toEqual([]);
    expect(applied.appliedFilters).toEqual([expect.objectContaining({ filter: 'Nation', mode: 'predicate' })]);
    expect(applied.sql).toContain('_dql_filter WHERE _dql_filter."Nation" = $2');
    expect(applied.sql).not.toMatch(/_dql_filter\.NATION|_dql_filter\.Nation\b/);
  });

  it('finds the quoted alias from a binding written as the source column', () => {
    const applied = applyDashboardFiltersToBlockExecution({
      sql: POWER_BI_NATION_SQL.replace('${ship_year}', '$1'),
      sqlParams,
      variables: { ship_year: 1997, nation: 'FRANCE' },
      block: { name: 'Net revenue by nation, 1997', allowedFilters: ['NATION'] },
      dashboard: { filters: [{ id: 'nation', type: 'select', bindsTo: 'NATION' }] },
      tileId: 'nation',
    });
    expect(applied.sql).toContain('_dql_filter."Nation" = $2');
  });

  it('keeps an unquoted output unquoted, as before', () => {
    const applied = applyDashboardFiltersToBlockExecution({
      sql: 'SELECT region, SUM(revenue) AS revenue FROM marts.orders GROUP BY 1',
      sqlParams: [],
      variables: { region: 'EMEA' },
      block: { name: 'Revenue by region', allowedFilters: ['region'] },
      dashboard: { filters: [{ id: 'region', type: 'select', bindsTo: 'region' }] },
    });
    expect(applied.sql).toBe('SELECT * FROM (SELECT region, SUM(revenue) AS revenue FROM marts.orders GROUP BY 1) _dql_filter WHERE _dql_filter.region = $1');
  });

  it('says Not filtered by, never a SQL error, when the result has no such column', () => {
    const applied = applyDashboardFiltersToBlockExecution({
      sql: 'SELECT SUM(NET_REVENUE) AS "Total net revenue" FROM ZLENS_REVIEW.TPCH.TPCH_REVENUE WHERE SHIP_YEAR = 1997',
      sqlParams: [],
      variables: { nation: 'FRANCE' },
      block: { name: 'Total net revenue, 1997', filterBindings: [{ filter: 'nation', binding: 'NATION' }] },
      dashboard: { filters: [{ id: 'nation', type: 'select' }] },
    });
    expect(applied.sql).not.toContain('_dql_filter');
    expect(applied.skippedFilters).toEqual([expect.objectContaining({ filter: 'nation', code: 'not_linked' })]);
  });

  it('offers the quoted and the renamed dimension, never the measure', () => {
    expect(dashboardFilterableResultColumns(POWER_BI_NATION_SQL, ['Nation', 'Net revenue'], [], 'snowflake').map((column) => column.column)).toEqual(['Nation']);
    expect(dashboardFilterableResultColumns('SELECT n_name AS country, SUM(revenue) AS revenue FROM nations GROUP BY 1', ['country', 'revenue'])
      .map((column) => column.column)).toEqual(['country']);
    expect(viewerFilterBindingsForBlockTile({
      tileId: 'nation',
      sql: POWER_BI_NATION_SQL,
      filters: [{ column: 'Nation', values: ['FRANCE'], tileIds: ['nation'] }],
      dialect: 'snowflake',
    })).toEqual([{ filter: 'Nation', binding: 'Nation', mode: 'predicate' }]);
  });
});
