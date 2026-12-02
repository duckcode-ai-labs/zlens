import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SemanticLayer } from '../semantic-layer.js';
import {
  SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE,
  SnowflakeSemanticProvider,
  importSnowflakeSemanticView,
  semanticViewYamlFacts,
  snowflakeMetricFacts,
} from './snowflake-provider.js';

/**
 * Semantic views as Snowflake documents them on 2 Dec 2026 (DESC SEMANTIC VIEW,
 * SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW and SHOW SEMANTIC DIMENSIONS FOR METRIC
 * reference pages). Built from the docs, NOT read live: the live check is the
 * Phase 0 fixture.
 */
const row = (object_kind: string | null, object_name: string | null, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
const table = (name: string, base: string, primaryKey: string[], extra: Array<[string, string]> = []) => [
  row('TABLE', name, null, 'BASE_TABLE_DATABASE_NAME', 'BANK'),
  row('TABLE', name, null, 'BASE_TABLE_SCHEMA_NAME', 'CORE'),
  row('TABLE', name, null, 'BASE_TABLE_NAME', base),
  row('TABLE', name, null, 'PRIMARY_KEY', JSON.stringify(primaryKey)),
  ...extra.map(([property, value]) => row('TABLE', name, null, property, value)),
];
const dimension = (tableName: string, name: string, expression: string, dataType = 'VARCHAR(16777216)') => [
  row('DIMENSION', name, tableName, 'TABLE', tableName),
  row('DIMENSION', name, tableName, 'EXPRESSION', expression),
  row('DIMENSION', name, tableName, 'DATA_TYPE', dataType),
];
const metric = (tableName: string | null, name: string, expression: string, kind = 'METRIC') => [
  ...(tableName ? [row(kind, name, tableName, 'TABLE', tableName)] : []),
  row(kind, name, tableName, 'EXPRESSION', expression),
  row(kind, name, tableName, 'DATA_TYPE', 'NUMBER(38,2)'),
  row(kind, name, tableName, 'ACCESS_MODIFIER', 'PUBLIC'),
];
const relationship = (name: string, from: string, to: string, foreignKey: string, refKey: string) => [
  row('RELATIONSHIP', name, from, 'TABLE', from),
  row('RELATIONSHIP', name, from, 'REF_TABLE', to),
  row('RELATIONSHIP', name, from, 'FOREIGN_KEY', foreignKey),
  row('RELATIONSHIP', name, from, 'REF_KEY', refKey),
];

const BANK_DESC = [
  row(null, null, null, 'COMMENT', 'Account balances by customer'),
  ...table('ACCOUNTS', 'ACCOUNT_BALANCES', ['ACCOUNT_ID', 'SNAPSHOT_DATE']),
  ...table('CUSTOMERS', 'CUSTOMERS', ['CUSTOMER_ID']),
  ...relationship('ACCOUNT_CUSTOMER', 'ACCOUNTS', 'CUSTOMERS', '["CUSTOMER_ID"]', '["CUSTOMER_ID"]'),
  ...dimension('ACCOUNTS', 'YEAR_DIM', 'YEAR(SNAPSHOT_DATE)', 'NUMBER(4,0)'),
  ...dimension('ACCOUNTS', 'MONTH_DIM', 'MONTH(SNAPSHOT_DATE)', 'NUMBER(2,0)'),
  ...dimension('ACCOUNTS', 'ACCOUNT_TYPE', 'ACCOUNT_TYPE'),
  ...dimension('CUSTOMERS', 'SEGMENT', 'SEGMENT'),
  ...metric('ACCOUNTS', 'M_ACCOUNT_BALANCE', 'SUM(BALANCE)'),
  ...metric('ACCOUNTS', 'DEPOSITS', 'SUM(DEPOSIT_AMOUNT)'),
  ...metric('ACCOUNTS', 'ACCOUNT_COUNT', 'COUNT(DISTINCT ACCOUNT_ID)'),
  ...metric('ACCOUNTS', 'BALANCE_PER_ACCOUNT', 'accounts.m_account_balance / NULLIF(accounts.account_count, 0)'),
];
const BANK_YAML = `
name: BANK_SV
tables:
  - name: ACCOUNTS
    base_table: { database: BANK, schema: CORE, table: ACCOUNT_BALANCES }
    dimensions:
      - name: YEAR_DIM
        expr: YEAR(SNAPSHOT_DATE)
      - name: MONTH_DIM
        expr: MONTH(SNAPSHOT_DATE)
    metrics:
      - name: M_ACCOUNT_BALANCE
        expr: SUM(BALANCE)
        non_additive_dimensions:
          - table: ACCOUNTS
            dimension: YEAR_DIM
            sort_direction: ascending
            null_order: last
          - table: ACCOUNTS
            dimension: MONTH_DIM
            sort_direction: descending
      - name: DEPOSITS
        expr: SUM(DEPOSIT_AMOUNT)
  - name: CUSTOMERS
    base_table: { database: BANK, schema: CORE, table: CUSTOMERS }
relationships:
  - name: ACCOUNT_CUSTOMER
    left_table: ACCOUNTS
    right_table: CUSTOMERS
    relationship_columns:
      - left_column: CUSTOMER_ID
        right_column: CUSTOMER_ID
`;
const bank = { name: 'BANK_SV', databaseName: 'BANK', schemaName: 'CORE' };

describe('Snowflake semantic views: NON ADDITIVE BY becomes the model\'s additivity', () => {
  it('a metric that does not add up is never a plain sum: no table, its own type, and the dimensions it does not add up across', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, bank, BANK_DESC, { yaml: BANK_YAML });
    expect(report.checks.yaml).toBe('read');
    const balance = layer.getMetric('m_account_balance')!;
    expect(balance).toMatchObject({ type: 'custom', table: '', metricType: SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE, sql: 'SUM(BALANCE)' });
    expect(snowflakeMetricFacts(balance)?.nonAdditiveBy).toEqual([
      { dimension: 'bank_sv_accounts.year_dim', snowflakeName: 'ACCOUNTS.YEAR_DIM', sort: 'asc', nulls: 'last' },
      { dimension: 'bank_sv_accounts.month_dim', snowflakeName: 'ACCOUNTS.MONTH_DIM', sort: 'desc' },
    ]);
    // The native engine refuses it rather than summing balances across months.
    expect(layer.composeQuery({ metrics: ['m_account_balance'], dimensions: ['segment'], driver: 'snowflake' })).toBeFalsy();
    expect(layer.composeQuery({ metrics: ['m_account_balance'], dimensions: ['year_dim'], driver: 'snowflake' })).toBeFalsy();
    // A metric that adds up is imported as before, and still composes.
    expect(layer.getMetric('deposits')).toMatchObject({ type: 'sum', sql: 'DEPOSIT_AMOUNT', table: 'BANK.CORE.ACCOUNT_BALANCES', metricType: 'simple' });
    expect(layer.composeQuery({ metrics: ['deposits'], dimensions: ['segment'], driver: 'snowflake' })?.sql).toMatch(/SUM\(.*DEPOSIT_AMOUNT/);
    expect(report.imported).toMatchObject({ metrics: 4, nonAdditiveMetrics: 1 });
  });

  it('a ratio over a metric that does not add up carries the same dimensions, and the engine does not compose it', () => {
    const layer = new SemanticLayer();
    importSnowflakeSemanticView(layer, bank, BANK_DESC, { yaml: BANK_YAML });
    const ratio = layer.getMetric('balance_per_account')!;
    expect(ratio.metricType).toBe('ratio');
    expect(snowflakeMetricFacts(ratio)?.nonAdditiveBy?.map((entry) => entry.dimension)).toEqual(['bank_sv_accounts.year_dim', 'bank_sv_accounts.month_dim']);
    expect(layer.composeQuery({ metrics: ['balance_per_account'], dimensions: ['account_type'], driver: 'snowflake' })).toBeFalsy();
  });

  it('a metric whose NON ADDITIVE BY dimension was not imported is left out, with the reason', () => {
    const layer = new SemanticLayer();
    const desc = BANK_DESC.filter((item) => item.object_name !== 'MONTH_DIM');
    const report = importSnowflakeSemanticView(layer, bank, desc, { yaml: BANK_YAML });
    expect(layer.getMetric('m_account_balance')).toBeUndefined();
    expect(report.leftOut).toContainEqual({ kind: 'metric', name: 'M_ACCOUNT_BALANCE', reason: 'it does not add up across ACCOUNTS.MONTH_DIM (NON ADDITIVE BY), which ZLens did not import' });
    // The ratio over it goes too: it would sum the balance.
    expect(layer.getMetric('balance_per_account')).toBeUndefined();
  });

  it('without the view\'s YAML, NON ADDITIVE BY still comes from DESC (as Snowflake shows it live), and it says what was checked from DESC alone', () => {
    const layer = new SemanticLayer();
    const desc = [
      ...BANK_DESC,
      row('METRIC', 'M_ACCOUNT_BALANCE', 'ACCOUNTS', 'NON_ADDITIVE_DIMENSIONS', '[{"table":"ACCOUNTS","dimension":"YEAR_DIM","order":"ASCENDING","null_order":"LAST"},{"table":"ACCOUNTS","dimension":"MONTH_DIM","order":"DESCENDING"}]'),
    ];
    const report = importSnowflakeSemanticView(layer, bank, desc, { yaml: null, yamlError: 'Insufficient privileges' });
    expect(report.checks.yaml).toBe('not_read');
    expect(report.warnings[0]).toBe('the view\'s YAML could not be read (Insufficient privileges), so level-of-detail expressions, USING paths and range joins were checked from DESC alone');
    expect(snowflakeMetricFacts(layer.getMetric('m_account_balance')!)?.nonAdditiveBy).toEqual([
      { dimension: 'bank_sv_accounts.year_dim', snowflakeName: 'ACCOUNTS.YEAR_DIM', sort: 'asc', nulls: 'last' },
      { dimension: 'bank_sv_accounts.month_dim', snowflakeName: 'ACCOUNTS.MONTH_DIM', sort: 'desc' },
    ]);
  });

  it('a NON ADDITIVE BY that cannot be read, or on a metric that is not one aggregate, leaves the metric out', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, bank, [
      ...BANK_DESC,
      row('METRIC', 'DEPOSITS', 'ACCOUNTS', 'NON_ADDITIVE_DIMENSIONS', 'not json'),
      row('METRIC', 'BALANCE_PER_ACCOUNT', 'ACCOUNTS', 'NON_ADDITIVE_DIMENSIONS', '[{"table":"ACCOUNTS","dimension":"YEAR_DIM","order":"ASCENDING"}]'),
    ]);
    expect(layer.getMetric('deposits')).toBeUndefined();
    expect(report.leftOut).toContainEqual({ kind: 'metric', name: 'DEPOSITS', reason: 'its NON ADDITIVE BY could not be read (not json), so ZLens cannot keep it from being summed' });
    expect(report.leftOut).toContainEqual({ kind: 'metric', name: 'BALANCE_PER_ACCOUNT', reason: 'it does not add up (NON ADDITIVE BY) and is not a single aggregate, which ZLens does not run yet' });
  });
});

describe('Snowflake semantic views: the dimensions each metric may be broken down by', () => {
  it('takes Snowflake\'s own list (SHOW SEMANTIC DIMENSIONS FOR METRIC) and maps it to the model\'s dimensions', () => {
    const layer = new SemanticLayer();
    const shown = (rows: Array<[string, string, boolean]>) => rows.map(([table_name, name, required]) => ({ table_name, name, data_type: 'VARCHAR', required: String(required), synonyms: null, comment: null }));
    const report = importSnowflakeSemanticView(layer, bank, BANK_DESC, {
      yaml: BANK_YAML,
      dimensionsForMetric: {
        'accounts.deposits': shown([['ACCOUNTS', 'ACCOUNT_TYPE', false], ['CUSTOMERS', 'SEGMENT', false], ['CUSTOMERS', 'NOT_IMPORTED', false]]),
        'accounts.m_account_balance': shown([['ACCOUNTS', 'YEAR_DIM', true], ['ACCOUNTS', 'MONTH_DIM', true], ['CUSTOMERS', 'SEGMENT', false]]),
      },
    });
    expect(snowflakeMetricFacts(layer.getMetric('deposits')!)).toEqual({
      validDimensions: ['bank_sv_accounts.account_type', 'bank_sv_customers.segment'],
      validDimensionsSource: 'show_semantic_dimensions',
    });
    expect(snowflakeMetricFacts(layer.getMetric('m_account_balance')!)?.requiredDimensions).toEqual(['bank_sv_accounts.year_dim', 'bank_sv_accounts.month_dim']);
    // The ones Snowflake did not answer for come from the view's structure.
    expect(snowflakeMetricFacts(layer.getMetric('account_count')!)?.validDimensionsSource).toBe('view_structure');
    expect(report.checks.validDimensions).toBe('mixed');
  });

  it('from the view\'s structure: the metric\'s table and the tables it reaches many-to-one, never the other way', () => {
    const layer = new SemanticLayer();
    const desc = [...BANK_DESC, ...metric('CUSTOMERS', 'CUSTOMER_COUNT', 'COUNT(CUSTOMER_ID)')];
    importSnowflakeSemanticView(layer, bank, desc);
    expect(snowflakeMetricFacts(layer.getMetric('deposits')!)).toEqual({
      validDimensions: ['bank_sv_accounts.year_dim', 'bank_sv_accounts.month_dim', 'bank_sv_accounts.account_type', 'bank_sv_customers.segment'],
      validDimensionsSource: 'view_structure',
    });
    // Customers do not reach accounts: one customer has many accounts.
    expect(snowflakeMetricFacts(layer.getMetric('customer_count')!)?.validDimensions).toEqual(['bank_sv_customers.segment']);
  });

  it('the dimension list survives as plain typeParams, which is what the YAML files keep', () => {
    expect(snowflakeMetricFacts({ typeParams: { valid_dimensions: ['m.a', 3, 'm.b'], valid_dimensions_source: 'view_structure' } })).toEqual({ validDimensions: ['m.a', 'm.b'], validDimensionsSource: 'view_structure' });
    expect(snowflakeMetricFacts({ typeParams: { numerator: { name: 'a' } } })).toBeUndefined();
    expect(snowflakeMetricFacts({})).toBeUndefined();
  });
});

describe('Snowflake semantic views: features added after 7 Nov 2026 are named and left out, never guessed', () => {
  const TPCH = { name: 'REVENUE_SV', databaseName: 'BANK', schemaName: 'CORE' };
  const base = [
    ...table('ORDERS', 'ORDERS', ['O_ORDERKEY']),
    ...table('CUSTOMERS', 'CUSTOMER', ['C_CUSTKEY']),
    ...table('RATES', 'FX_RATES', ['CURRENCY', 'VALID_FROM']),
    ...dimension('ORDERS', 'ORDER_STATUS', 'O_ORDERSTATUS'),
    ...dimension('CUSTOMERS', 'MARKET_SEGMENT', 'C_MKTSEGMENT'),
    ...metric('ORDERS', 'ORDER_COUNT', 'COUNT(O_ORDERKEY)'),
    ...metric('ORDERS', 'REVENUE', 'SUM(O_TOTALPRICE)'),
  ];

  it('an ASOF or range join (REF_KEY lists objects) is left out instead of becoming a broken join', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, TPCH, [
      ...base,
      ...relationship('ORDER_RATE', 'ORDERS', 'RATES', '["O_CURRENCY","O_ORDERDATE"]', '["CURRENCY",{"column":"VALID_FROM","type":"ASOF"}]'),
      ...relationship('ORDER_RATE_RANGE', 'ORDERS', 'RATES', '["O_ORDERDATE"]', '["{\\"start_column\\":\\"VALID_FROM\\",\\"end_column\\":\\"VALID_TO\\",\\"type\\":\\"RANGE\\"}"]'),
    ]);
    expect(report.leftOut).toContainEqual({ kind: 'relationship', name: 'ORDER_RATE', reason: 'it is an ASOF join, which ZLens does not run yet' });
    expect(report.leftOut).toContainEqual({ kind: 'relationship', name: 'ORDER_RATE_RANGE', reason: 'it is a RANGE join, which ZLens does not run yet' });
    expect(layer.getCube('revenue_sv_orders')?.joins).toEqual([]);
  });

  it('a relationship on columns that are not a key of the referenced table may be many-to-many: left out', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, TPCH, [...base, ...relationship('ORDER_CUSTOMER_NAME', 'ORDERS', 'CUSTOMERS', '["O_CUSTNAME"]', '["C_NAME"]')]);
    expect(report.leftOut[0]).toMatchObject({ kind: 'relationship', name: 'ORDER_CUSTOMER_NAME' });
    expect(report.leftOut[0]!.reason).toMatch(/not a primary or unique key of CUSTOMERS, so it may be many-to-many/);
    // On the primary key it is a join, as before.
    const kept = new SemanticLayer();
    importSnowflakeSemanticView(kept, TPCH, [...base, ...relationship('ORDER_CUSTOMER', 'ORDERS', 'CUSTOMERS', '["O_CUSTKEY"]', '["C_CUSTKEY"]')]);
    expect(kept.getCube('revenue_sv_orders')?.joins).toEqual([expect.objectContaining({ right: 'revenue_sv_customers', sql: '${left}.O_CUSTKEY = ${right}.C_CUSTKEY' })]);
  });

  it('window, level-of-detail and USING metrics are left out with their reason', () => {
    const layer = new SemanticLayer();
    const yamlText = `
tables:
  - name: ORDERS
    facts:
      - name: CUSTOMER_TOTAL
        expr: O_TOTALPRICE
        lod_dimension_type: fixed
    metrics:
      - name: REVENUE_VIA_PATH
        expr: SUM(O_TOTALPRICE)
        using_relationships: [ORDER_CUSTOMER]
`;
    const report = importSnowflakeSemanticView(layer, TPCH, [
      ...base,
      row('FACT', 'CUSTOMER_TOTAL', 'ORDERS', 'EXPRESSION', 'O_TOTALPRICE'),
      ...metric('ORDERS', 'REVENUE_7D', 'SUM(orders.revenue) OVER (PARTITION BY EXCLUDING orders.order_status ORDER BY orders.order_status)'),
      ...metric('ORDERS', 'AVG_CUSTOMER_TOTAL', 'AVG(orders.customer_total)'),
      ...metric('ORDERS', 'REVENUE_VIA_PATH', 'SUM(O_TOTALPRICE)'),
    ], { yaml: yamlText });
    const reasons = Object.fromEntries(report.leftOut.map((item) => [item.name, item.reason]));
    expect(reasons.REVENUE_7D).toBe('it is a window function metric, which ZLens does not run yet');
    expect(reasons.CUSTOMER_TOTAL).toBe('it is a level-of-detail expression (FIXED), not a value per row');
    expect(reasons.AVG_CUSTOMER_TOTAL).toBe('it uses fact CUSTOMER_TOTAL, which was left out');
    expect(reasons.REVENUE_VIA_PATH).toBe('it names a relationship path (USING ORDER_CUSTOMER), which ZLens does not follow yet');
    expect(layer.getMetric('revenue')).toBeTruthy();
    expect(layer.getMetric('avg_customer_total')).toBeUndefined();
  });

  it('a view-level derived metric is imported over one table\'s metrics, and named when it spans tables', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, TPCH, [
      ...base,
      ...metric('CUSTOMERS', 'CUSTOMER_COUNT', 'COUNT(C_CUSTKEY)'),
      ...metric(null, 'AVG_ORDER_VALUE', 'orders.revenue / NULLIF(orders.order_count, 0)', 'DERIVED_METRIC'),
      ...metric(null, 'ORDERS_PER_CUSTOMER', 'orders.order_count / customers.customer_count', 'DERIVED_METRIC'),
    ]);
    expect(layer.getMetric('avg_order_value')).toMatchObject({ metricType: 'ratio', cube: 'revenue_sv_orders', typeParams: { numerator: { name: 'revenue' }, denominator: { name: 'order_count' } } });
    expect(report.leftOut).toContainEqual({ kind: 'metric', name: 'ORDERS_PER_CUSTOMER', reason: 'it is a view-level metric that is not arithmetic over the metrics of one table, which ZLens does not run yet' });
  });

  it('a SQL-query logical table, an unknown property and an unknown kind are named and left out; verified queries are counted, not imported', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, TPCH, [
      ...base,
      ...table('BIG_ORDERS', 'ORDERS', ['O_ORDERKEY'], [['DEFINITION', 'SELECT * FROM ORDERS WHERE O_TOTALPRICE > 1000']]),
      ...dimension('BIG_ORDERS', 'BIG_STATUS', 'O_ORDERSTATUS'),
      ...metric('ORDERS', 'FILTERED_REVENUE', 'SUM(O_TOTALPRICE)'),
      row('METRIC', 'FILTERED_REVENUE', 'ORDERS', 'FILTER', "O_ORDERSTATUS = 'F'"),
      row('MATERIALIZATION', 'DAILY', null, 'STATE', 'ACTIVE'),
      row('AI_VERIFIED_QUERY', 'Q1', null, 'QUESTION', 'Revenue by segment?'),
      row('AI_VERIFIED_QUERY', 'Q1', null, 'VERIFIED_BY', 'someone'),
      row('AI_VERIFIED_QUERY', 'Q2', null, 'QUESTION', 'Orders last month?'),
      row('CUSTOM_INSTRUCTIONS', null, null, 'AI_SQL_GENERATION', 'Round to two places'),
    ]);
    const names = report.leftOut.map((item) => `${item.kind}:${item.name}`);
    expect(names).toEqual(expect.arrayContaining(['table:BIG_ORDERS', 'dimension:BIG_STATUS', 'metric:FILTERED_REVENUE', 'other:MATERIALIZATION DAILY', 'verified_query:2 verified queries', 'custom_instructions:custom instructions']));
    expect(report.leftOut.find((item) => item.name === 'FILTERED_REVENUE')?.reason).toBe('it has FILTER, which ZLens does not read yet');
    expect(layer.getCube('revenue_sv_big_orders')).toBeUndefined();
    expect(layer.getMetric('revenue')).toBeTruthy();
  });

  it('reads the YAML keys the docs name, and refuses YAML that is not a mapping', () => {
    const facts = semanticViewYamlFacts(`
max_staleness: 7200
tables:
  - name: T
    unique_keys:
      - columns: [A, B]
relationships:
  - name: R
    relationship_columns:
      - { left_column: D, right_column: S, type: range, right_range: { start_column: S, end_column: E } }
`);
    expect(facts.materialized).toBe(true);
    expect(facts.uniqueKeys.get('t')).toEqual([['a', 'b']]);
    expect(facts.specialJoins.get('r')).toBe('range');
    expect(() => semanticViewYamlFacts('- just a list')).toThrow(/not a mapping/);
  });
});

describe('SnowflakeSemanticProvider: the chosen views, read fresh', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it('describes only the chosen views, reads their YAML and asks Snowflake for each metric\'s dimensions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-sv-'));
    roots.push(root);
    const sent: string[] = [];
    const provider = new SnowflakeSemanticProvider(async (sql) => {
      sent.push(sql);
      if (sql.startsWith('DESC SEMANTIC VIEW "BANK"."CORE"."BANK_SV"')) return { rows: BANK_DESC };
      if (sql.startsWith('DESC SEMANTIC VIEW')) throw new Error('Semantic view does not exist or not authorized.');
      if (sql.startsWith('SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW')) return { rows: [{ VIEW_YAML: BANK_YAML }] };
      // The qualified spelling fails here; the bare one answers.
      if (/FOR METRIC "ACCOUNTS"\./.test(sql)) throw new Error('syntax error');
      if (sql.includes('FOR METRIC "DEPOSITS"')) return { rows: [{ table_name: 'CUSTOMERS', name: 'SEGMENT', required: 'false' }] };
      if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) return { rows: [] };
      throw new Error(`unexpected: ${sql}`);
    }, { views: [{ database: 'BANK', schema: 'CORE', name: 'BANK_SV' }, { database: 'BANK', schema: 'CORE', name: 'GONE_SV' }], fresh: true });
    const layer = await provider.loadAsync({ provider: 'snowflake' }, root);
    expect(sent.some((sql) => sql.startsWith('SHOW SEMANTIC VIEWS'))).toBe(false);
    expect(sent).toContain(`SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW('"BANK"."CORE"."BANK_SV"') AS VIEW_YAML`);
    expect(sent).toContain('SHOW SEMANTIC DIMENSIONS IN "BANK"."CORE"."BANK_SV" FOR METRIC "DEPOSITS"');
    expect(snowflakeMetricFacts(layer.getMetric('deposits')!)?.validDimensions).toEqual(['bank_sv_customers.segment']);
    expect(layer.getMetric('m_account_balance')?.metricType).toBe(SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE);
    expect(provider.reports.map((report) => report.view)).toEqual(['BANK.CORE.GONE_SV', 'BANK.CORE.BANK_SV']);
    expect(provider.reports[0]!.leftOut[0]!.reason).toMatch(/cannot describe it \(Semantic view does not exist or not authorized\.\)\. Your Snowflake admin grants REFERENCES/);

    // The same choice within the hour comes from the cache; another choice does not.
    const again: string[] = [];
    const cachedProvider = new SnowflakeSemanticProvider(async (sql) => { again.push(sql); return { rows: [] }; }, { views: [{ database: 'bank', schema: 'core', name: 'bank_sv' }, { database: 'BANK', schema: 'CORE', name: 'GONE_SV' }] });
    const cached = await cachedProvider.loadAsync({ provider: 'snowflake' }, root);
    expect(again).toEqual([]);
    expect(cached.getMetric('m_account_balance')?.metricType).toBe(SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE);
    const other: string[] = [];
    await new SnowflakeSemanticProvider(async (sql) => { other.push(sql); return { rows: [] }; }, { views: [{ database: 'BANK', schema: 'CORE', name: 'OTHER_SV' }] }).loadAsync({ provider: 'snowflake' }, root);
    expect(other[0]).toBe('DESC SEMANTIC VIEW "BANK"."CORE"."OTHER_SV"');
  });

  it('lists the views it can see across the account', async () => {
    const provider = new SnowflakeSemanticProvider(async (sql) => {
      expect(sql).toBe('SHOW SEMANTIC VIEWS IN ACCOUNT');
      return { rows: [{ name: 'BANK_SV', database_name: 'BANK', schema_name: 'CORE', comment: 'Balances' }, { name: 'X', database_name: '', schema_name: '' }] };
    });
    expect(await provider.listSemanticViews()).toEqual([{ name: 'BANK_SV', database: 'BANK', schema: 'CORE', comment: 'Balances' }]);
  });
});
