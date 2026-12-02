import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE,
  loadSemanticLayerFromDir,
  resolveTrustLabel,
  snowflakeMetricFacts,
  trustLabelIdForRoute,
  trustLabelIdForStatus,
  type SnowflakeQueryExecutor,
} from '@zlens/core';
import { performSemanticImport, syncSemanticImport } from './semantic-import.js';

/**
 * `zlens semantic import snowflake` end to end on recorded metadata: what the
 * import writes, what the model reads back from those files, and the label an
 * imported metric answers with. The metadata follows Snowflake's documented
 * format (2 Dec 2026), not a live read.
 */
const row = (object_kind: string | null, object_name: string | null, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
const DESC = [
  row(null, null, null, 'COMMENT', 'Account balances by customer'),
  row('TABLE', 'ACCOUNTS', null, 'BASE_TABLE_DATABASE_NAME', 'BANK'),
  row('TABLE', 'ACCOUNTS', null, 'BASE_TABLE_SCHEMA_NAME', 'CORE'),
  row('TABLE', 'ACCOUNTS', null, 'BASE_TABLE_NAME', 'ACCOUNT_BALANCES'),
  row('TABLE', 'ACCOUNTS', null, 'PRIMARY_KEY', '["ACCOUNT_ID","SNAPSHOT_DATE"]'),
  row('TABLE', 'CUSTOMERS', null, 'BASE_TABLE_DATABASE_NAME', 'BANK'),
  row('TABLE', 'CUSTOMERS', null, 'BASE_TABLE_SCHEMA_NAME', 'CORE'),
  row('TABLE', 'CUSTOMERS', null, 'BASE_TABLE_NAME', 'CUSTOMERS'),
  row('TABLE', 'CUSTOMERS', null, 'PRIMARY_KEY', '["CUSTOMER_ID"]'),
  row('RELATIONSHIP', 'ACCOUNT_CUSTOMER', 'ACCOUNTS', 'TABLE', 'ACCOUNTS'),
  row('RELATIONSHIP', 'ACCOUNT_CUSTOMER', 'ACCOUNTS', 'REF_TABLE', 'CUSTOMERS'),
  row('RELATIONSHIP', 'ACCOUNT_CUSTOMER', 'ACCOUNTS', 'FOREIGN_KEY', '["CUSTOMER_ID"]'),
  row('RELATIONSHIP', 'ACCOUNT_CUSTOMER', 'ACCOUNTS', 'REF_KEY', '["CUSTOMER_ID"]'),
  row('DIMENSION', 'SNAPSHOT_MONTH', 'ACCOUNTS', 'EXPRESSION', "DATE_TRUNC('MONTH', SNAPSHOT_DATE)"),
  row('DIMENSION', 'SNAPSHOT_MONTH', 'ACCOUNTS', 'DATA_TYPE', 'DATE'),
  row('DIMENSION', 'ACCOUNT_TYPE', 'ACCOUNTS', 'EXPRESSION', 'ACCOUNT_TYPE'),
  row('DIMENSION', 'ACCOUNT_TYPE', 'ACCOUNTS', 'DATA_TYPE', 'VARCHAR(16777216)'),
  row('DIMENSION', 'SEGMENT', 'CUSTOMERS', 'EXPRESSION', 'SEGMENT'),
  row('DIMENSION', 'SEGMENT', 'CUSTOMERS', 'DATA_TYPE', 'VARCHAR(16777216)'),
  row('METRIC', 'TOTAL_BALANCE', 'ACCOUNTS', 'EXPRESSION', 'SUM(BALANCE)'),
  row('METRIC', 'TOTAL_BALANCE', 'ACCOUNTS', 'COMMENT', 'Certified by Finance in Horizon'),
  row('METRIC', 'DEPOSITS', 'ACCOUNTS', 'EXPRESSION', 'SUM(DEPOSIT_AMOUNT)'),
  row('METRIC', 'DEPOSITS', 'ACCOUNTS', 'ACCESS_MODIFIER', 'PUBLIC'),
  row('AI_VERIFIED_QUERY', 'DEPOSITS_BY_SEGMENT', null, 'QUESTION', 'Deposits by segment?'),
  row('AI_VERIFIED_QUERY', 'DEPOSITS_BY_SEGMENT', null, 'VERIFIED_BY', 'an analyst'),
  row('AI_VERIFIED_QUERY', 'DEPOSITS_BY_SEGMENT', null, 'SQL', 'SELECT * FROM SEMANTIC_VIEW(BANK_SV METRICS accounts.deposits DIMENSIONS customers.segment)'),
];
const YAML = `
name: BANK_SV
tables:
  - name: ACCOUNTS
    metrics:
      - name: TOTAL_BALANCE
        expr: SUM(BALANCE)
        non_additive_dimensions:
          - table: ACCOUNTS
            dimension: SNAPSHOT_MONTH
            sort_direction: ascending
`;

function bankExecutor(sent: string[] = []): SnowflakeQueryExecutor {
  return async (sql) => {
    sent.push(sql);
    if (sql.startsWith('DESC SEMANTIC VIEW "BANK"."CORE"."BANK_SV"')) return { rows: DESC };
    if (sql.startsWith('SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW')) return { rows: [{ VIEW_YAML: YAML }] };
    if (sql.includes('FOR METRIC "ACCOUNTS"."DEPOSITS"')) return { rows: [{ table_name: 'ACCOUNTS', name: 'ACCOUNT_TYPE', required: 'false' }, { table_name: 'CUSTOMERS', name: 'SEGMENT', required: 'false' }] };
    if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) throw new Error('not available');
    throw new Error(`unexpected: ${sql}`);
  };
}
const BANK_VIEW = { database: 'BANK', schema: 'CORE', name: 'BANK_SV' };

describe('zlens semantic import snowflake: what the model keeps', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'zlens-sv-import-'));
    roots.push(root);
    writeFileSync(join(root, 'dql.config.json'), '{}\n');
    return root;
  };

  it('the files keep NON ADDITIVE BY and each metric\'s dimensions, and the reloaded model never sums the balance', async () => {
    const root = project();
    const sent: string[] = [];
    const result = await performSemanticImport({
      targetProjectRoot: root, provider: 'snowflake', sourceConfig: { provider: 'snowflake' },
      executeQuery: bankExecutor(sent), snowflake: { views: [BANK_VIEW], fresh: true },
    });
    expect(sent.filter((sql) => sql.startsWith('SHOW SEMANTIC VIEWS'))).toEqual([]);
    expect(result.manifest.source.views).toEqual([BANK_VIEW]);
    expect(result.manifest.snowflake?.views[0]).toMatchObject({ view: 'BANK.CORE.BANK_SV', imported: { tables: 2, relationships: 1, dimensions: 3, metrics: 2, nonAdditiveMetrics: 1 }, checks: { yaml: 'read', validDimensions: 'mixed' } });
    expect(result.manifest.warnings).toEqual(expect.arrayContaining([
      'BANK_SV: 1 verified query not imported: verified queries are not imported yet',
      expect.stringMatching(/^BANK_SV: SHOW SEMANTIC DIMENSIONS FOR METRIC did not answer \(not available\)/),
    ]));

    const layer = loadSemanticLayerFromDir(join(root, 'semantic-layer'));
    const balance = layer.getMetric('total_balance')!;
    expect(balance).toMatchObject({ metricType: SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE, type: 'custom', table: '' });
    expect(snowflakeMetricFacts(balance)).toMatchObject({
      nonAdditiveBy: [{ dimension: 'bank_sv_accounts.snapshot_month', snowflakeName: 'ACCOUNTS.SNAPSHOT_MONTH', sort: 'asc' }],
      validDimensionsSource: 'view_structure',
    });
    expect(layer.composeQuery({ metrics: ['total_balance'], dimensions: ['segment'], driver: 'snowflake' })).toBeFalsy();
    expect(snowflakeMetricFacts(layer.getMetric('deposits')!)).toEqual({
      validDimensions: ['bank_sv_accounts.account_type', 'bank_sv_customers.segment'],
      validDimensionsSource: 'show_semantic_dimensions',
    });
    expect(layer.composeQuery({ metrics: ['deposits'], dimensions: ['segment'], driver: 'snowflake' })?.sql).toMatch(/SUM\(.*DEPOSIT_AMOUNT/);
  });

  it('an imported metric answers From Metrics, never Certified: Snowflake\'s own approvals do not certify it', async () => {
    const root = project();
    const result = await performSemanticImport({
      targetProjectRoot: root, provider: 'snowflake', sourceConfig: { provider: 'snowflake' },
      executeQuery: bankExecutor(), snowflake: { views: [BANK_VIEW], fresh: true },
    });
    // No metric file carries a status, whatever the view's comments or verified queries say ...
    const metricFiles = result.manifest.objects.filter((object) => object.kind === 'metric').map((object) => readFileSync(join(root, object.filePath), 'utf-8'));
    expect(metricFiles.length).toBe(2);
    for (const file of metricFiles) expect(file).not.toMatch(/^status:/m);
    const layer = loadSemanticLayerFromDir(join(root, 'semantic-layer'));
    for (const name of ['total_balance', 'deposits']) {
      const metric = layer.getMetric(name)!;
      expect(metric.status).toBeUndefined();
      expect(trustLabelIdForStatus(metric.status)).not.toBe('certified');
    }
    // ... a semantic answer is labelled From Metrics ...
    expect(resolveTrustLabel(trustLabelIdForRoute('semantic_compile')).base).toBe('From Metrics');
    expect(resolveTrustLabel(trustLabelIdForRoute('semantic_answer')).base).toBe('From Metrics');
    // ... and the import writes no saved query and no certification receipt: Certified stays the person's sign-off
    // after the check against the trusted report.
    expect(result.manifest.generatedFiles.some((file) => file.includes('/blocks/') || file.endsWith('.dql'))).toBe(false);
    for (const file of result.manifest.generatedFiles) {
      expect(readFileSync(join(root, file), 'utf-8')).not.toMatch(/certification:|certifiedBy|certified_by/);
    }
  });

  it('a sync imports the same chosen views again', async () => {
    const root = project();
    await performSemanticImport({ targetProjectRoot: root, provider: 'snowflake', sourceConfig: { provider: 'snowflake' }, executeQuery: bankExecutor(), snowflake: { views: [BANK_VIEW], fresh: true } });
    const sent: string[] = [];
    const synced = await syncSemanticImport({ targetProjectRoot: root, executeQuery: bankExecutor(sent) });
    expect(synced.manifest.source.views).toEqual([BANK_VIEW]);
    expect(synced.counts.metric).toBe(2);
  });

  it('with skip_view, a view whose file would replace one no import wrote is left out whole; by default the import stops as before', async () => {
    const root = project();
    const clash = join(root, 'semantic-layer', 'metrics', 'core', 'deposits.yaml');
    mkdirSync(join(root, 'semantic-layer', 'metrics', 'core'), { recursive: true });
    writeFileSync(clash, 'name: deposits\nsql: SUM(x)\ntype: sum\ntable: t\n');
    await expect(performSemanticImport({ targetProjectRoot: root, provider: 'snowflake', sourceConfig: { provider: 'snowflake' }, executeQuery: bankExecutor(), snowflake: { views: [BANK_VIEW], fresh: true } }))
      .rejects.toThrow(/Import conflict: semantic-layer\/metrics\/core\/deposits\.yaml already exists/);
    const skipped = await performSemanticImport({
      targetProjectRoot: root, provider: 'snowflake', sourceConfig: { provider: 'snowflake' },
      executeQuery: bankExecutor(), snowflake: { views: [BANK_VIEW], fresh: true }, onConflict: 'skip_view',
    });
    expect(skipped.skippedViews).toEqual([{ view: 'BANK.CORE.BANK_SV', filePath: 'semantic-layer/metrics/core/deposits.yaml' }]);
    expect(skipped.manifest.objects).toEqual([]);
    expect(skipped.manifest.warnings).toContain('BANK.CORE.BANK_SV: left out, because semantic-layer/metrics/core/deposits.yaml already exists in this project and no import wrote it');
    expect(readFileSync(clash, 'utf-8')).toContain('SUM(x)');
    expect(existsSync(join(root, 'semantic-layer', 'cubes'))).toBe(false);
  });
});
