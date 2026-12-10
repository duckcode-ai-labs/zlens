import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SemanticLayer } from '../semantic-layer.js';
import { SnowflakeSemanticProvider, importSnowflakeSemanticView } from './snowflake-provider.js';
import { blankSqlStringsAndComments, wrapVerifiedQuerySql, type VerifiedQueryWrapperModel } from './snowflake-verified-queries.js';

/**
 * Verified queries in the ZLens app for Snowflake: the wrapper Cortex Analyst
 * puts in front of verified SQL, rebuilt from the view, and what is left out.
 * The view below has the shape of a live read (DESC rows and a Cortex Analyst
 * reply of 10 Dec 2026) with made-up names; the two-table case is the live
 * fixture of 2 Dec 2026.
 */
const row = (object_kind: string | null, object_name: string | null, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
const VIEW = { databaseName: 'DEMO_DB', schemaName: 'ERP', name: 'SALES_SV' };
const SALES_DESC = [
  row(null, null, null, 'COMMENT', 'Sales lines'),
  row('CUSTOM_INSTRUCTION', null, null, 'AI_SQL_GENERATION', 'Round money to 2 decimal places.'),
  row('TABLE', 'SALES', null, 'BASE_TABLE_DATABASE_NAME', 'DEMO_DB'),
  row('TABLE', 'SALES', null, 'BASE_TABLE_SCHEMA_NAME', 'ERP'),
  row('TABLE', 'SALES', null, 'BASE_TABLE_NAME', 'SALES_LINES'),
  row('TABLE', 'SALES', null, 'PRIMARY_KEY', '["SALES_LINE_ID"]'),
  row('DIMENSION', 'CHANNEL', 'SALES', 'TABLE', 'SALES'),
  row('DIMENSION', 'CHANNEL', 'SALES', 'EXPRESSION', 'CHANNEL'),
  row('DIMENSION', 'CHANNEL', 'SALES', 'DATA_TYPE', 'VARCHAR(8)'),
  row('DIMENSION', 'CHANNEL', 'SALES', 'ACCESS_MODIFIER', 'PUBLIC'),
  row('DIMENSION', 'ORDER_DATE', 'SALES', 'TABLE', 'SALES'),
  row('DIMENSION', 'ORDER_DATE', 'SALES', 'EXPRESSION', 'ORDER_DATE'),
  row('DIMENSION', 'ORDER_DATE', 'SALES', 'DATA_TYPE', 'DATE'),
  row('DIMENSION', 'ORDER_DATE', 'SALES', 'ACCESS_MODIFIER', 'PUBLIC'),
  row('FACT', 'LINE_NET_SALES', 'SALES', 'TABLE', 'SALES'),
  row('FACT', 'LINE_NET_SALES', 'SALES', 'EXPRESSION', 'NET_SALES'),
  row('FACT', 'LINE_NET_SALES', 'SALES', 'DATA_TYPE', 'NUMBER(38,6)'),
  row('FACT', 'LINE_NET_SALES', 'SALES', 'ACCESS_MODIFIER', 'PUBLIC'),
  row('FACT', 'LINE_ORDER_ID', 'SALES', 'TABLE', 'SALES'),
  row('FACT', 'LINE_ORDER_ID', 'SALES', 'EXPRESSION', 'ORDER_ID'),
  row('FACT', 'LINE_ORDER_ID', 'SALES', 'ACCESS_MODIFIER', 'PUBLIC'),
  row('FACT', 'LINE_COST', 'SALES', 'TABLE', 'SALES'),
  row('FACT', 'LINE_COST', 'SALES', 'EXPRESSION', 'COST'),
  row('FACT', 'LINE_COST', 'SALES', 'ACCESS_MODIFIER', 'PRIVATE'),
  row('METRIC', 'TOTAL_NET_SALES', 'SALES', 'TABLE', 'SALES'),
  row('METRIC', 'TOTAL_NET_SALES', 'SALES', 'EXPRESSION', 'SUM(sales.line_net_sales)'),
  row('METRIC', 'TOTAL_NET_SALES', 'SALES', 'ACCESS_MODIFIER', 'PUBLIC'),
  row('AI_VERIFIED_QUERY', 'ONLINE_ORDERS_MAR_2025', null, 'VERIFIED_AT', '1765000000'),
  row('AI_VERIFIED_QUERY', 'ONLINE_ORDERS_MAR_2025', null, 'ONBOARDING_QUESTION', 'FALSE'),
  row('AI_VERIFIED_QUERY', 'ONLINE_ORDERS_MAR_2025', null, 'QUESTION', 'How many online orders were placed in March 2025?'),
  row('AI_VERIFIED_QUERY', 'ONLINE_ORDERS_MAR_2025', null, 'SQL', "SELECT COUNT(DISTINCT line_order_id) AS orders FROM __sales WHERE channel = 'Online' AND order_date >= '2025-03-01' AND order_date < '2025-04-01'"),
  row('AI_VERIFIED_QUERY', 'NET_SALES_Q1_2025', null, 'VERIFIED_AT', '1796912699'),
  row('AI_VERIFIED_QUERY', 'NET_SALES_Q1_2025', null, 'ONBOARDING_QUESTION', 'TRUE'),
  row('AI_VERIFIED_QUERY', 'NET_SALES_Q1_2025', null, 'VERIFIED_BY', 'Finance lead'),
  row('AI_VERIFIED_QUERY', 'NET_SALES_Q1_2025', null, 'QUESTION', 'What was net sales in the first quarter of 2025?'),
  row('AI_VERIFIED_QUERY', 'NET_SALES_Q1_2025', null, 'SQL', "SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'"),
];

/** The wrapper's view of SALES_SV (as the importer builds it, see the first test), with a table left out. */
function salesModel(): VerifiedQueryWrapperModel {
  return {
    tables: new Map([['SALES', {
      name: 'SALES',
      base: ['DEMO_DB', 'ERP', 'SALES_LINES'],
      columns: [
        { name: 'CHANNEL', sql: 'CHANNEL' },
        { name: 'ORDER_DATE', sql: 'ORDER_DATE' },
        { name: 'LINE_NET_SALES', sql: 'NET_SALES' },
        { name: 'LINE_ORDER_ID', sql: 'ORDER_ID' },
        { name: 'SALES_LINE_ID', sql: 'SALES_LINE_ID' },
      ],
      undefinable: [{ name: 'LINE_COST', reason: 'it is private in the semantic view' }],
    }]]),
    leftOutTables: new Map([['RETURNS', 'it is a SQL query, not a table']]),
  };
}

describe('the wrapper: their SQL runs as Cortex Analyst runs it', () => {
  it('one table: a WITH that defines each fact and dimension under its logical name, keys under their own, then their SQL unchanged', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, VIEW, SALES_DESC, { verifiedQueries: true });
    const query = report.verifiedQueries!.find((entry) => entry.name === 'NET_SALES_Q1_2025')!;
    const theirs = "SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'";
    expect(query.runnableSql).toBe([
      'WITH __sales AS (',
      '  SELECT',
      '    CHANNEL,',
      '    ORDER_DATE,',
      '    NET_SALES AS line_net_sales,',
      '    ORDER_ID AS line_order_id,',
      '    SALES_LINE_ID',
      '  FROM DEMO_DB.ERP.SALES_LINES',
      ')',
      theirs,
    ].join('\n'));
    expect(query.runnableSql!.endsWith(theirs)).toBe(true);
    expect(query.logicalTables).toEqual(['SALES']);
    // The private fact is not defined: Snowflake keeps it out of queries.
    expect(query.runnableSql).not.toMatch(/COST/);
  });

  it('two tables: a join on the relationship\'s key works, because key columns keep their own names (live fixture)', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/snowflake-flight-ops.live-2026-12-02.json', import.meta.url), 'utf-8')) as {
      view: { database: string; schema: string; name: string };
      desc_semantic_view: Array<Record<string, unknown>>;
    };
    const view = { name: fixture.view.name, databaseName: fixture.view.database, schemaName: fixture.view.schema };
    const report = importSnowflakeSemanticView(new SemanticLayer(), view, fixture.desc_semantic_view, { verifiedQueries: true });
    expect(report.verifiedQueries).toHaveLength(1);
    const [query] = report.verifiedQueries!;
    expect(query).toMatchObject({
      name: 'CX_BY_AIRLINE_DEC_2022',
      objectId: '"FLIGHTS_DB"."AA_FLIGHTS"."FLIGHT_OPS".CX_BY_AIRLINE_DEC_2022',
      view: 'FLIGHTS_DB.AA_FLIGHTS.FLIGHT_OPS',
      question: 'How many flights did each airline cancel in December 2022?',
      onboardingQuestion: true,
      logicalTables: ['FLIGHTS', 'AIRLINES'],
    });
    expect(query!.leftOut).toBeUndefined();
    const sql = query!.runnableSql!;
    expect(sql).toMatch(/^WITH __flights AS \(\n {2}SELECT\n/);
    expect(sql).toContain('    CANCELLED AS cancelled_flag,');
    expect(sql).toContain("    DATE_TRUNC('month', FLIGHT_DATE) AS flight_month,");
    // FLIGHTS has no AIRLINE_CODE dimension: its relationship's key is what `USING (airline_code)` needs.
    expect(sql).toMatch(/__flights AS \([\s\S]*\n {4}AIRLINE_CODE,\n {4}CANCELLATION_CODE\n {2}FROM FLIGHTS_DB\.AA_FLIGHTS\.FLIGHTS\n\)/);
    expect(sql).toMatch(/__airlines AS \(\n {2}SELECT\n {4}AIRLINE_NAME,\n {4}AIRLINE_CODE\n {2}FROM FLIGHTS_DB\.AA_FLIGHTS\.AIRLINES\n\)/);
    // The private fact is defined nowhere; the reasons table is not read, so it is not defined.
    expect(sql).not.toMatch(/DEP_DELAY|__reasons/);
    expect(sql.endsWith("SELECT airline_name, SUM(cancelled_flag) AS cancelled_flights FROM __flights JOIN __airlines USING (airline_code) WHERE flight_date BETWEEN '2022-12-01' AND '2022-12-31' GROUP BY airline_name")).toBe(true);
    // No verified query is left out, so the report names none.
    expect(report.leftOut.filter((item) => item.kind === 'verified_query')).toEqual([]);
  });

  it('their own WITH: one list, the wrapper first, their CTEs after it, and a CTE of their own is never redefined', () => {
    const theirs = 'WITH monthly AS (SELECT DATE_TRUNC(\'month\', order_date) AS m, SUM(line_net_sales) AS s FROM __sales GROUP BY 1), __best AS (SELECT * FROM monthly ORDER BY s DESC LIMIT 1) SELECT * FROM __best';
    const wrapped = wrapVerifiedQuerySql(theirs, salesModel());
    expect('sql' in wrapped && wrapped.sql).toBe([
      'WITH __sales AS (',
      '  SELECT',
      '    CHANNEL,',
      '    ORDER_DATE,',
      '    NET_SALES AS line_net_sales,',
      '    ORDER_ID AS line_order_id,',
      '    SALES_LINE_ID',
      '  FROM DEMO_DB.ERP.SALES_LINES',
      `), monthly AS (SELECT DATE_TRUNC('month', order_date) AS m, SUM(line_net_sales) AS s FROM __sales GROUP BY 1), __best AS (SELECT * FROM monthly ORDER BY s DESC LIMIT 1) SELECT * FROM __best`,
    ].join('\n'));
    expect('tables' in wrapped && wrapped.tables).toEqual(['SALES']);
  });

  it('a trailing semicolon ends the statement; comments and strings never name a table', () => {
    const wrapped = wrapVerifiedQuerySql("-- reads __returns? no\nSELECT COUNT(*) FROM __SALES WHERE channel <> '__returns' /* __returns */;\n", salesModel());
    expect('sql' in wrapped && wrapped.sql.endsWith("-- reads __returns? no\nSELECT COUNT(*) FROM __SALES WHERE channel <> '__returns' /* __returns */")).toBe(true);
    const source = "a '__x' -- __y\n\"__z\" $$__w$$ /* __v */ b";
    const blanked = blankSqlStringsAndComments(source);
    expect(blanked).toHaveLength(source.length);
    expect(blanked).toBe(`a${' '.repeat(13)}\n"__z"${' '.repeat(19)}b`);
  });

  it('a table the view does not have is not defined: the query is kept, and running it shows Snowflake\'s error', () => {
    const wrapped = wrapVerifiedQuerySql('SELECT SUM(amount) FROM __made_up JOIN __sales USING (sales_line_id)', salesModel());
    expect('sql' in wrapped && wrapped.sql).toMatch(/^WITH __sales AS \([\s\S]*\)\nSELECT SUM\(amount\) FROM __made_up JOIN __sales USING \(sales_line_id\)$/);
    expect('sql' in wrapped && wrapped.sql).not.toMatch(/__made_up AS/);
  });

  it('a key column is defined under its own name even when a private fact has that name', () => {
    const report = importSnowflakeSemanticView(new SemanticLayer(), VIEW, [
      ...SALES_DESC.filter((item) => item.object_name !== 'NET_SALES_Q1_2025' && item.object_name !== 'ONLINE_ORDERS_MAR_2025'),
      row('FACT', 'SALES_LINE_ID', 'SALES', 'TABLE', 'SALES'),
      row('FACT', 'SALES_LINE_ID', 'SALES', 'EXPRESSION', 'SALES_LINE_ID'),
      row('FACT', 'SALES_LINE_ID', 'SALES', 'ACCESS_MODIFIER', 'PRIVATE'),
      row('AI_VERIFIED_QUERY', 'LINES', null, 'QUESTION', 'How many lines?'),
      row('AI_VERIFIED_QUERY', 'LINES', null, 'SQL', 'SELECT COUNT(DISTINCT sales_line_id) AS lines FROM __sales'),
    ], { verifiedQueries: true });
    const [lines] = report.verifiedQueries!;
    expect(lines!.leftOut).toBeUndefined();
    expect(lines!.runnableSql).toContain('    SALES_LINE_ID\n  FROM DEMO_DB.ERP.SALES_LINES');
  });

  it('a query that reads no logical table runs as written', () => {
    expect(wrapVerifiedQuerySql('SELECT 1 AS one', salesModel())).toEqual({ sql: 'SELECT 1 AS one', tables: [] });
  });

  it('drops spaces, tabs and new lines at the end, and stays quick on a long run of spaces inside', () => {
    expect(wrapVerifiedQuerySql('SELECT 1 AS one \t\r\n  ', salesModel())).toEqual({ sql: 'SELECT 1 AS one', tables: [] });
    expect(wrapVerifiedQuerySql('SELECT 1 AS one;\n\t ', salesModel())).toEqual({ sql: 'SELECT 1 AS one', tables: [] });
    const spaced = `SELECT 1${' '.repeat(100_000)}AS one`;
    const started = performance.now();
    expect(wrapVerifiedQuerySql(spaced, salesModel())).toEqual({ sql: spaced, tables: [] });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('leaves out, with a reason, what the wrapper cannot define', () => {
    const model = salesModel();
    const reasonOf = (sql: string) => {
      const wrapped = wrapVerifiedQuerySql(sql, model);
      return 'leftOut' in wrapped ? wrapped.leftOut : undefined;
    };
    expect(reasonOf('SELECT * FROM SEMANTIC_VIEW(DEMO_DB.ERP.SALES_SV METRICS sales.total_net_sales)')).toBe('it uses a SEMANTIC_VIEW(...) clause, which the wrapper Cortex Analyst runs verified SQL in cannot define');
    expect(reasonOf('WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r JOIN __sales ON TRUE')).toBe('it starts WITH RECURSIVE, which cannot follow the wrapper that defines the logical tables');
    expect(reasonOf('SELECT COUNT(*) FROM __returns')).toBe('it reads logical table RETURNS, which was left out of the import (it is a SQL query, not a table)');
    expect(reasonOf('DELETE FROM __sales')).toBe('it is not a read-only query (it starts with DELETE)');
    expect(reasonOf('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x')).toBe('it is not a read-only query (it uses INSERT)');
    expect(reasonOf('SELECT 1; DROP TABLE t')).toBe('it is more than one statement');
    expect(reasonOf('SELECT COUNT(*) FROM __sales; -- checked by finance')).toBeUndefined();
    const commented = wrapVerifiedQuerySql('SELECT COUNT(*) FROM __sales; -- checked by finance', model);
    expect('sql' in commented && commented.sql.endsWith(')\nSELECT COUNT(*) FROM __sales')).toBe(true);
    expect(reasonOf('SELECT SUM(line_cost) FROM __sales')).toBe('it uses SALES.LINE_COST, which the wrapper cannot define: it is private in the semantic view');
    expect(reasonOf('   ')).toBe('it has no SQL');
    // A word inside a string or a quoted name is not a write.
    expect(reasonOf('SELECT \'delete me\' AS "UPDATE" FROM __sales')).toBeUndefined();
  });
});

describe('the importer, switched on by the app only', () => {
  it('maps each entry: name, question, SQL, who verified it and when, onboarding flag, and the view\'s id', () => {
    const report = importSnowflakeSemanticView(new SemanticLayer(), VIEW, SALES_DESC, { verifiedQueries: true });
    expect(report.verifiedQueries!.map(({ runnableSql: _sql, ...entry }) => entry)).toEqual([
      {
        name: 'ONLINE_ORDERS_MAR_2025', objectId: '"DEMO_DB"."ERP"."SALES_SV".ONLINE_ORDERS_MAR_2025', view: 'DEMO_DB.ERP.SALES_SV',
        question: 'How many online orders were placed in March 2025?',
        sql: "SELECT COUNT(DISTINCT line_order_id) AS orders FROM __sales WHERE channel = 'Online' AND order_date >= '2025-03-01' AND order_date < '2025-04-01'",
        verifiedAt: 1765000000, onboardingQuestion: false, logicalTables: ['SALES'],
      },
      {
        name: 'NET_SALES_Q1_2025', objectId: '"DEMO_DB"."ERP"."SALES_SV".NET_SALES_Q1_2025', view: 'DEMO_DB.ERP.SALES_SV',
        question: 'What was net sales in the first quarter of 2025?',
        sql: "SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'",
        verifiedBy: 'Finance lead', verifiedAt: 1796912699, onboardingQuestion: true, logicalTables: ['SALES'],
      },
    ]);
    // Read one by one: the count "not imported yet" is not said.
    expect(report.leftOut.filter((item) => item.kind === 'verified_query')).toEqual([]);
  });

  it('an entry the wrapper cannot define is named in what was left out, with its reason', () => {
    const report = importSnowflakeSemanticView(new SemanticLayer(), VIEW, [
      ...SALES_DESC,
      row('AI_VERIFIED_QUERY', 'BY_SEMANTIC_VIEW', null, 'QUESTION', 'Net sales?'),
      row('AI_VERIFIED_QUERY', 'BY_SEMANTIC_VIEW', null, 'SQL', 'SELECT * FROM SEMANTIC_VIEW(SALES_SV METRICS sales.total_net_sales)'),
    ], { verifiedQueries: true });
    expect(report.verifiedQueries!.find((entry) => entry.name === 'BY_SEMANTIC_VIEW')).toMatchObject({ leftOut: expect.stringMatching(/^it uses a SEMANTIC_VIEW/) });
    expect(report.leftOut.filter((item) => item.kind === 'verified_query')).toEqual([
      { kind: 'verified_query', name: 'BY_SEMANTIC_VIEW', reason: 'it uses a SEMANTIC_VIEW(...) clause, which the wrapper Cortex Analyst runs verified SQL in cannot define' },
    ]);
    expect(report.notes).toContain('verified query BY_SEMANTIC_VIEW left out: it uses a SEMANTIC_VIEW(...) clause, which the wrapper Cortex Analyst runs verified SQL in cannot define');
  });

  it('Snowflake\'s CA extension (added on the first apply from YAML) is not left out in the app; the standard import names it as before', () => {
    const ca = row('EXTENSION', 'CA', null, 'VALUE', '{"tables":[{"name":"SALES","facts":[{"name":"LINE_NET_SALES"}]}]}');
    const app = importSnowflakeSemanticView(new SemanticLayer(), VIEW, [...SALES_DESC, ca], { verifiedQueries: true });
    expect(app.leftOut.filter((item) => item.kind === 'other')).toEqual([]);
    expect(app.notes.join(' ')).not.toContain('EXTENSION');
    // Only the CA extension: any other extension is named as before.
    const other = importSnowflakeSemanticView(new SemanticLayer(), VIEW, [...SALES_DESC, ca, row('EXTENSION', 'XY', null, 'VALUE', '{}')], { verifiedQueries: true });
    expect(other.leftOut.filter((item) => item.kind === 'other')).toEqual([
      { kind: 'other', name: 'EXTENSION CA', reason: 'ZLens does not read EXTENSION objects yet' },
      { kind: 'other', name: 'EXTENSION XY', reason: 'ZLens does not read EXTENSION objects yet' },
    ]);
    const standard = importSnowflakeSemanticView(new SemanticLayer(), VIEW, [...SALES_DESC, ca]);
    expect(standard.leftOut).toContainEqual({ kind: 'other', name: 'EXTENSION CA', reason: 'ZLens does not read EXTENSION objects yet' });
    expect(standard.notes).toContain('EXTENSION CA left out: ZLens does not read EXTENSION objects yet');
  });

  it('switched off (the standard import): verified queries are counted and left out with today\'s words, and the report has no verifiedQueries', async () => {
    const report = importSnowflakeSemanticView(new SemanticLayer(), VIEW, SALES_DESC);
    expect(report.leftOut).toContainEqual({ kind: 'verified_query', name: '2 verified queries', reason: 'verified queries are not imported yet' });
    expect(report.notes).toContain('2 verified queries not imported: verified queries are not imported yet');
    expect('verifiedQueries' in report).toBe(false);
    const withExtras = importSnowflakeSemanticView(new SemanticLayer(), VIEW, SALES_DESC, { yaml: null, yamlError: 'not read' });
    expect('verifiedQueries' in withExtras).toBe(false);

    // The provider: off unless the option is set, on with it.
    const executor = async (sql: string) => {
      if (sql.startsWith('DESC SEMANTIC VIEW')) return { rows: SALES_DESC };
      if (sql.startsWith('SELECT SYSTEM$READ_YAML')) return { rows: [{ VIEW_YAML: 'name: SALES_SV\n' }] };
      return { rows: [] };
    };
    const root = (await import('node:fs')).mkdtempSync(`${(await import('node:os')).tmpdir()}/zlens-vq-`);
    const views = [{ database: 'DEMO_DB', schema: 'ERP', name: 'SALES_SV' }];
    const standard = new SnowflakeSemanticProvider(executor, { views, fresh: true });
    await standard.loadAsync({ provider: 'snowflake' }, root);
    expect(standard.reports[0]!.verifiedQueries).toBeUndefined();
    expect(standard.notes).toContain('SALES_SV: 2 verified queries not imported: verified queries are not imported yet');
    const app = new SnowflakeSemanticProvider(executor, { views, fresh: true, verifiedQueries: true });
    await app.loadAsync({ provider: 'snowflake' }, root);
    expect(app.reports[0]!.verifiedQueries?.map((entry) => entry.name)).toEqual(['ONLINE_ORDERS_MAR_2025', 'NET_SALES_Q1_2025']);
    (await import('node:fs')).rmSync(root, { recursive: true, force: true });
  });
});
