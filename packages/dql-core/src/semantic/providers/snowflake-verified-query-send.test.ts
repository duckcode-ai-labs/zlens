import { describe, expect, it } from 'vitest';
import { wrapVerifiedQuerySql } from './snowflake-verified-queries.js';
import { mapCertifiedSqlToView, plainColumnOf, semanticViewYamlModel, type MapCertifiedSqlResult } from './snowflake-verified-query-send.js';

/**
 * Sending a certified answer to a semantic view (the ZLens app for Snowflake): the view as its YAML describes it,
 * and a certified answer's SQL rewritten in the view's own names, or refused with the reason. The YAML has the
 * shape Snowflake's `SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW` returns, with made-up names.
 */
const VIEW_YAML = `name: SALES_SV
description: 'Sales lines and stores'
execute_as: OWNER
tables:
- name: LINES
  description: One row per sale line.
  base_table:
    database: DEMO_DB
    schema: ERP
    table: SALE_LINES
  primary_key:
    columns:
    - LINE_ID
  dimensions:
  - name: CHANNEL
    expr: CHANNEL
    data_type: VARCHAR(16777216)
    access_modifier: public_access
  - name: LINE_STATUS
    expr: STATUS_CODE
    data_type: VARCHAR(16777216)
    access_modifier: public_access
  - name: COST_NOTE
    expr: COST_NOTE
    data_type: VARCHAR(16777216)
    access_modifier: private_access
  time_dimensions:
  - name: ORDER_DATE
    expr: ORDER_DATE
    data_type: DATE
    access_modifier: public_access
  facts:
  - name: LINE_NET_SALES
    expr: NET_SALES
    data_type: NUMBER(12,2)
    access_modifier: public_access
  - name: LINE_MARGIN
    expr: NET_SALES - COST
    data_type: NUMBER(12,2)
    access_modifier: public_access
  - name: LINE_TAX
    expr: lines.line_net_sales * 0.1
    data_type: NUMBER(12,2)
    access_modifier: public_access
  metrics:
  - name: TOTAL_NET_SALES
    expr: SUM(lines.line_net_sales)
    access_modifier: public_access
- name: STORES
  base_table:
    database: DEMO_DB
    schema: ERP
    table: STORES
  primary_key:
    columns:
    - STORE_ID
  dimensions:
  - name: STORE
    expr: STORE_NAME
    data_type: VARCHAR(16777216)
    access_modifier: public_access
  - name: REGION
    expr: REGION
    data_type: VARCHAR(16777216)
    access_modifier: public_access
relationships:
- name: LINES_TO_STORES
  left_table: LINES
  right_table: STORES
  relationship_columns:
  - left_column: STORE_ID
    right_column: STORE_ID
verified_queries:
- name: THEIR_Q
  sql: SELECT SUM(line_net_sales) FROM __lines
  question: What were sales?
  verified_at: 1765000000
  use_as_onboarding_question: false
`;

const model = semanticViewYamlModel(VIEW_YAML);
const options = { view: 'DEMO_DB.ERP.SALES_SV', defaultDatabase: 'DEMO_DB', defaultSchema: 'ERP' };
const map = (sql: string): MapCertifiedSqlResult => mapCertifiedSqlToView(sql, model, options);
const mapped = (sql: string): string => {
  const result = map(sql);
  if ('refused' in result) throw new Error(`refused: ${result.refused}`);
  return result.sql;
};
const refused = (sql: string): string => {
  const result = map(sql);
  if (!('refused' in result)) throw new Error(`mapped: ${result.sql}`);
  return result.refused;
};

describe('semanticViewYamlModel', () => {
  it('reads each logical table, its base table, the columns the wrapper defines and the relationships', () => {
    expect(model.name).toBe('SALES_SV');
    const lines = model.tables.find((table) => table.name === 'LINES')!;
    expect(lines.base).toEqual({ database: 'DEMO_DB', schema: 'ERP', table: 'SALE_LINES' });
    expect(lines.columns.map((column) => [column.name, column.kind, column.column ?? null])).toEqual([
      ['LINE_NET_SALES', 'fact', 'NET_SALES'],
      ['LINE_MARGIN', 'fact', null],
      ['CHANNEL', 'dimension', 'CHANNEL'],
      ['LINE_STATUS', 'dimension', 'STATUS_CODE'],
      ['ORDER_DATE', 'time_dimension', 'ORDER_DATE'],
      ['LINE_ID', 'key', 'LINE_ID'],
      ['STORE_ID', 'key', 'STORE_ID'],
    ]);
    expect(model.relationships).toEqual([{ name: 'LINES_TO_STORES', left: 'LINES', right: 'STORES', columns: [{ left: 'STORE_ID', right: 'STORE_ID' }] }]);
    const wrapper = model.wrapper.tables.get('LINES')!;
    expect(wrapper.base).toEqual(['DEMO_DB', 'ERP', 'SALE_LINES']);
    expect(wrapper.undefinable).toEqual([
      { name: 'LINE_TAX', reason: 'it is built on other facts or dimensions of the view' },
      { name: 'COST_NOTE', reason: 'it is private in the semantic view' },
    ]);
  });

  it('reads a plain column the way Snowflake resolves it', () => {
    expect(plainColumnOf('net_sales')).toBe('NET_SALES');
    expect(plainColumnOf('"Net Sales"')).toBe('Net Sales');
    expect(plainColumnOf('NET_SALES - COST')).toBeUndefined();
  });

  it('throws on YAML that is not a view', () => {
    expect(() => semanticViewYamlModel('- a\n- b\n')).toThrow(/not a mapping/);
  });
});

describe('mapCertifiedSqlToView', () => {
  it('puts in the logical table and the view\'s name for each column, and changes nothing else', () => {
    expect(mapped(`SELECT CHANNEL, SUM(NET_SALES) AS net_sales
FROM DEMO_DB.ERP.SALE_LINES
WHERE ORDER_DATE >= '2025-01-01' AND STATUS_CODE <> 'X' -- not cancelled
GROUP BY CHANNEL
ORDER BY net_sales DESC;`)).toBe(`SELECT CHANNEL, SUM(line_net_sales) AS net_sales
FROM __lines
WHERE ORDER_DATE >= '2025-01-01' AND line_status <> 'X' -- not cancelled
GROUP BY CHANNEL
ORDER BY net_sales DESC`);
  });

  it('keeps a renamed column\'s output name and reads a table without its database and schema from the connection', () => {
    expect(mapped('SELECT STATUS_CODE, COUNT(*) AS n FROM sale_lines GROUP BY status_code'))
      .toBe('SELECT line_status AS STATUS_CODE, COUNT(*) AS n FROM __lines GROUP BY line_status');
  });

  it('maps a join that is a relationship of the view, with aliases or full names', () => {
    expect(mapped(`SELECT s.STORE_NAME AS store, SUM(l.NET_SALES) AS sales
FROM DEMO_DB.ERP.SALE_LINES l
JOIN DEMO_DB.ERP.STORES AS s ON l.STORE_ID = s.STORE_ID
GROUP BY s.STORE_NAME
ORDER BY store`)).toBe(`SELECT s.store AS store, SUM(l.line_net_sales) AS sales
FROM __lines l
JOIN __stores AS s ON l.STORE_ID = s.STORE_ID
GROUP BY s.store
ORDER BY store`);
    expect(mapped('SELECT STORES.REGION, SUM(SALE_LINES.NET_SALES) AS sales FROM SALE_LINES LEFT JOIN STORES ON STORES.STORE_ID = SALE_LINES.STORE_ID GROUP BY STORES.REGION'))
      .toBe('SELECT __stores.REGION, SUM(__lines.line_net_sales) AS sales FROM __lines LEFT JOIN __stores ON __stores.STORE_ID = __lines.STORE_ID GROUP BY __stores.REGION');
  });

  it('follows its own WITH parts, subqueries, windows, CASE, casts and date parts', () => {
    expect(mapped(`WITH monthly AS (
  SELECT DATE_TRUNC(month, ORDER_DATE) AS month_start, SUM(NET_SALES) AS sales
  FROM SALE_LINES
  WHERE DATEADD(day, -30, CURRENT_DATE) <= ORDER_DATE AND STATUS_CODE = 'A'
  GROUP BY 1
)
SELECT month_start, sales, SUM(sales) OVER (ORDER BY month_start ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS rolling,
  CASE WHEN sales > 0 THEN 'up' ELSE 'flat' END AS trend, sales::VARCHAR AS shown
FROM monthly
ORDER BY month_start`)).toBe(`WITH monthly AS (
  SELECT DATE_TRUNC(month, ORDER_DATE) AS month_start, SUM(line_net_sales) AS sales
  FROM __lines
  WHERE DATEADD(day, -30, CURRENT_DATE) <= ORDER_DATE AND line_status = 'A'
  GROUP BY 1
)
SELECT month_start, sales, SUM(sales) OVER (ORDER BY month_start ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) AS rolling,
  CASE WHEN sales > 0 THEN 'up' ELSE 'flat' END AS trend, sales::VARCHAR AS shown
FROM monthly
ORDER BY month_start`);
    expect(mapped('SELECT t.CHANNEL, t.sales FROM (SELECT CHANNEL, SUM(NET_SALES) AS sales FROM SALE_LINES GROUP BY CHANNEL) t ORDER BY t.sales DESC'))
      .toBe('SELECT t.CHANNEL, t.sales FROM (SELECT CHANNEL, SUM(line_net_sales) AS sales FROM __lines GROUP BY CHANNEL) t ORDER BY t.sales DESC');
  });

  it('runs in the wrapper Cortex Analyst puts in front of it', () => {
    const result = map('SELECT REGION, SUM(NET_SALES) AS sales FROM SALE_LINES l JOIN STORES s ON s.STORE_ID = l.STORE_ID GROUP BY REGION');
    expect(result).toEqual({ sql: 'SELECT REGION, SUM(line_net_sales) AS sales FROM __lines l JOIN __stores s ON s.STORE_ID = l.STORE_ID GROUP BY REGION', tables: ['LINES', 'STORES'] });
    const wrapped = wrapVerifiedQuerySql((result as { sql: string }).sql, model.wrapper);
    expect(wrapped).toEqual({
      sql: `WITH __lines AS (
  SELECT
    NET_SALES AS line_net_sales,
    NET_SALES - COST AS line_margin,
    CHANNEL,
    STATUS_CODE AS line_status,
    ORDER_DATE,
    LINE_ID,
    STORE_ID
  FROM DEMO_DB.ERP.SALE_LINES
),
__stores AS (
  SELECT
    STORE_NAME AS store,
    REGION,
    STORE_ID
  FROM DEMO_DB.ERP.STORES
)
SELECT REGION, SUM(line_net_sales) AS sales FROM __lines l JOIN __stores s ON s.STORE_ID = l.STORE_ID GROUP BY REGION`,
      tables: ['LINES', 'STORES'],
    });
  });

  it('refuses a table that is not in the view, naming it', () => {
    expect(refused('SELECT SUM(AMOUNT) FROM DEMO_DB.ERP.RETURNS')).toBe('it reads DEMO_DB.ERP.RETURNS, which is not a table of DEMO_DB.ERP.SALES_SV');
    expect(refused('SELECT COUNT(*) FROM OTHER_DB.ERP.SALE_LINES')).toBe('it reads OTHER_DB.ERP.SALE_LINES, which is not a table of DEMO_DB.ERP.SALES_SV');
    expect(mapCertifiedSqlToView('SELECT COUNT(*) FROM SALE_LINES', model, { view: 'DEMO_DB.ERP.SALES_SV' }))
      .toEqual({ refused: 'it names SALE_LINES without its database, and ZLens does not know the connection\'s' });
  });

  it('refuses a column the view does not expose as it is, naming it', () => {
    expect(refused('SELECT SUM(COST) FROM SALE_LINES')).toBe('it uses SALE_LINES.COST, which no fact or dimension of LINES in DEMO_DB.ERP.SALES_SV is as it is');
    expect(refused('SELECT l.COST_NOTE FROM SALE_LINES l')).toBe('it uses SALE_LINES.COST_NOTE, which no fact or dimension of LINES in DEMO_DB.ERP.SALES_SV is as it is');
  });

  it('refuses a join that is not a relationship of the view', () => {
    expect(refused('SELECT COUNT(*) FROM SALE_LINES l JOIN STORES s ON l.LINE_ID = s.STORE_ID'))
      .toBe('its join of SALE_LINES and STORES is not a relationship of DEMO_DB.ERP.SALES_SV');
    expect(refused('SELECT COUNT(*) FROM SALE_LINES l JOIN STORES s ON l.STORE_ID = s.STORE_ID AND s.REGION = \'West\''))
      .toBe('one of its joins has a condition other than column = column pairs, so it is not one of the view\'s relationships');
    expect(refused('SELECT COUNT(*) FROM SALE_LINES, STORES')).toBe('it lists tables with commas; ZLens maps joins written with JOIN ... ON only');
    expect(refused('SELECT COUNT(*) FROM SALE_LINES CROSS JOIN STORES')).toBe('it uses CROSS JOIN, which ZLens does not map (only joins through the view\'s relationships)');
    expect(refused('SELECT COUNT(*) FROM SALE_LINES JOIN STORES USING (STORE_ID)')).toBe('it joins with USING; ZLens maps joins written with ON only');
    expect(refused('WITH s AS (SELECT STORE_ID FROM STORES) SELECT COUNT(*) FROM SALE_LINES l JOIN s ON s.STORE_ID = l.STORE_ID'))
      .toBe('it joins SALE_LINES with one of its own WITH parts or subqueries, not through a relationship of DEMO_DB.ERP.SALES_SV');
  });

  it('refuses a name that could mean two things', () => {
    // STORE_ID is in both tables.
    expect(refused('SELECT STORE_ID FROM SALE_LINES l JOIN STORES s ON l.STORE_ID = s.STORE_ID'))
      .toBe('it uses STORE_ID, which more than one of the tables it reads has, without saying which');
    // LINE_STATUS is its own output name and, in the view, the name of STATUS_CODE.
    expect(refused('SELECT CHANNEL AS line_status, COUNT(*) AS n FROM SALE_LINES WHERE STATUS_CODE = \'A\' GROUP BY CHANNEL'))
      .toBe('it uses STATUS_CODE, and LINE_STATUS, its name in DEMO_DB.ERP.SALES_SV, is also the name of one of its answer\'s columns, so it would mean two things');
    expect(refused('SELECT CHANNEL AS line_status FROM SALE_LINES ORDER BY line_status'))
      .toBe('it orders by line_status, which in DEMO_DB.ERP.SALES_SV would name both a column and one of its answer\'s columns');
    expect(refused('SELECT CHANNEL AS line_status, COUNT(*) AS n FROM SALE_LINES GROUP BY CHANNEL HAVING line_status <> \'X\''))
      .toBe('it uses line_status as the name of one of its answer\'s columns, and LINES in DEMO_DB.ERP.SALES_SV has a column of that name, so the name would mean two things');
  });

  it('keeps an output name that is the same column under the view\'s name', () => {
    expect(mapped('SELECT STATUS_CODE AS line_status, COUNT(*) AS n FROM SALE_LINES GROUP BY STATUS_CODE ORDER BY line_status'))
      .toBe('SELECT line_status AS line_status, COUNT(*) AS n FROM __lines GROUP BY line_status ORDER BY line_status');
  });

  it('refuses SQL it does not follow', () => {
    expect(refused('SELECT * FROM SALE_LINES')).toBe('it selects *, and a logical table holds only the columns the view exposes');
    expect(refused('SELECT CHANNEL FROM SALE_LINES UNION ALL SELECT REGION FROM STORES')).toBe('it combines queries with UNION, INTERSECT or EXCEPT, which ZLens does not map yet');
    expect(refused('SELECT CHANNEL FROM SALE_LINES WHERE STORE_ID IN (SELECT STORE_ID FROM STORES)')).toBe('it uses a subquery inside an expression, which ZLens does not map yet');
    expect(refused('SELECT CHANNEL FROM SALE_LINES WHERE NET_SALES > :limit')).toBe('it takes a value at run time (a bind variable), which a verified query cannot');
    expect(refused('SELECT 1; SELECT 2')).toBe('it is more than one statement');
    expect(refused('SELECT FROM WHERE')).toMatch(/^ZLens cannot read its SQL with certainty/);
    expect(refused('WITH lines AS (SELECT 1 AS x) SELECT x FROM lines')).toBe('its WITH part lines has the name of a table of DEMO_DB.ERP.SALES_SV, so ZLens cannot tell them apart');
    expect(refused('SELECT "Channel" FROM SALE_LINES')).toBe('it writes "Channel" where ZLens cannot tell which column it is');
    expect(refused('SELECT CHANNEL FROM SALE_LINES WHERE CHANNEL IS DISTINCT FROM STATUS_CODE')).toMatch(/which ZLens cannot read with certainty$/);
  });

  it('refuses a base table that two logical tables share', () => {
    const shared = semanticViewYamlModel(VIEW_YAML.replace('    table: STORES', '    table: SALE_LINES'));
    expect(mapCertifiedSqlToView('SELECT COUNT(*) FROM SALE_LINES', shared, options))
      .toEqual({ refused: 'SALE_LINES is the base table of more than one logical table in DEMO_DB.ERP.SALES_SV (LINES, STORES)' });
  });
});
