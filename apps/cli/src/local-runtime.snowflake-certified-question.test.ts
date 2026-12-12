import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QueryExecutor, QueryResult } from '@zlens/connectors';
import { certifiedSourceSha256 } from '@zlens/core';
import { startLocalServer } from './local-runtime.js';
import type { SnowflakeAppQuery } from './snowflake-app-settings.js';
import type { CertifiedAnswersList } from './snowflake-certified-answers.js';

/**
 * The certified question of an answer saved from Ask (the ZLens app for Snowflake). Ask's save keeps the question it
 * answered as `source_question` and writes no example question. The list for agents, and so the keep-right check
 * (which looks only at answers offered to agents) and Use in your agents, read that question. Before, every answer
 * certified from Ask was listed with no question and not offered. Made-up names; no live account.
 */

const companionFor = (name: string, source: string) => `name: ${name}
block: ${name}
reviewStatus: certified
certification:
  certifiedBy: data_lead
  certifiedByName: DATA_LEAD
  certifiedAt: '2026-12-12T00:55:00.000Z'
  via: block-studio
  rules: oss
  sourceSha256: ${certifiedSourceSha256(source)}
`;

/** An AI SQL answer saved from Ask and certified: its question is the one Ask answered, and it has no example. */
const VENDOR = `block "Vendor rejected rate 2025" {
  source_question = "Which vendors had the highest rejected rate in 2025?"
  domain = "purchasing"
  type = "custom"
  status = "certified"
  description = "Rejected quantity as a share of received quantity, per vendor, in 2025."
  owner = "DATA_LEAD"
  query = """
SELECT v.VENDOR_NAME, SUM(p.REJECTED_QTY) / NULLIF(SUM(p.RECEIVED_QTY), 0) AS REJECTED_RATE FROM SALES.ERP.PURCHASE_LINES p JOIN SALES.ERP.VENDORS v ON v.VENDOR_ID = p.VENDOR_ID WHERE p.ORDER_DATE >= '2025-01-01' AND p.ORDER_DATE < '2026-01-01' GROUP BY v.VENDOR_NAME
"""
}
`;

/** A From Metrics answer saved from Ask and certified, with its dates as dynamic inputs (as the run's own saved query). */
const TOTAL = `block "Total net sales" {
  pattern = "custom"
  source_question = "What was net sales in the first quarter of 2025?"
  domain = "sales"
  type = "semantic"
  status = "certified"
  description = "Total net sales for the first quarter of 2025 (January through March 2025), as a single number."
  owner = "DATA_LEAD"
  parameterPolicy {
    order_date_gte = "dynamic"
    order_date_lt = "dynamic"
  }
  filterBindings {
    order_date_gte = "sales_lines.order_date"
    order_date_lt = "sales_lines.order_date"
  }
  metrics = ["total_net_sales"]
  dimensions = []
  requested_filters = []
  params {
    order_date_gte: string = "2025-01-01"
    order_date_lt: string = "2025-04-01"
  }
}
`;

/** A From Metrics answer whose start date has no saved value: it cannot be run as it was certified. */
const NO_SAVED_START = `block "Net sales from a start date" {
  source_question = "What was net sales from the start date to April 2025?"
  domain = "sales"
  type = "semantic"
  status = "certified"
  description = "Net sales from a start date the reader gives, up to April 2025."
  owner = "DATA_LEAD"
  parameterPolicy {
    order_date_gte = "dynamic"
    order_date_lt = "dynamic"
  }
  filterBindings {
    order_date_gte = "sales_lines.order_date"
    order_date_lt = "sales_lines.order_date"
  }
  metrics = ["total_net_sales"]
  dimensions = []
  params {
    order_date_gte: string
    order_date_lt: string = "2025-04-01"
  }
}
`;

/** A From Metrics answer with no inputs, saved from Ask and certified. */
const ALL_TIME = `block "Total net sales, all time" {
  source_question = "What is our total net sales?"
  domain = "sales"
  type = "semantic"
  status = "certified"
  description = "Total net sales over every order."
  owner = "DATA_LEAD"
  metrics = ["total_net_sales"]
  dimensions = []
}
`;

/** Made in the builder: no example question, no question from Ask, and a description that asks none. */
const NO_QUESTION = `block "Gross margin" {
  domain = "sales"
  type = "custom"
  status = "certified"
  description = "Gross margin over every order."
  owner = "DATA_LEAD"
  query = """
SELECT SUM(NET_SALES - COST) AS GROSS_MARGIN FROM SALES.ERP.SALES_LINES
"""
}
`;

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start() {
  const root = mkdtempSync(join(tmpdir(), 'zlens-certified-question-'));
  roots.push(root);
  const files: Record<string, string> = {
    'blocks/vendor_rejected_rate_2025.dql': VENDOR,
    'semantic-layer/blocks/vendor_rejected_rate_2025.yaml': companionFor('Vendor rejected rate 2025', VENDOR),
    'blocks/total_net_sales.dql': TOTAL,
    'semantic-layer/blocks/total_net_sales.yaml': companionFor('Total net sales', TOTAL),
    'blocks/gross_margin.dql': NO_QUESTION,
    'semantic-layer/blocks/gross_margin.yaml': companionFor('Gross margin', NO_QUESTION),
    'blocks/net_sales_from_a_start_date.dql': NO_SAVED_START,
    'semantic-layer/blocks/net_sales_from_a_start_date.yaml': companionFor('Net sales from a start date', NO_SAVED_START),
    'blocks/total_net_sales_all_time.dql': ALL_TIME,
    'semantic-layer/blocks/total_net_sales_all_time.yaml': companionFor('Total net sales, all time', ALL_TIME),
    'semantic-layer/cubes/sales_lines.yaml': [
      'name: sales_lines', 'label: Sales lines', 'table: SALES.ERP.SALES_LINES', 'sql: SELECT * FROM SALES.ERP.SALES_LINES',
      'measures:',
      '  - { name: total_net_sales, label: Total net sales, sql: SUM(net_sales), type: sum, aggregation: sum, agg_time_dimension: order_date }',
      'time_dimensions:', '  - { name: order_date, label: Order date, sql: order_date, granularities: [day, month, quarter, year], primary_time: true }', '',
    ].join('\n'),
    'semantic-layer/metrics/sales.yaml': [
      'metrics:',
      '  - { name: total_net_sales, label: Total net sales, cube: sales_lines, table: SALES.ERP.SALES_LINES, sql: SUM(net_sales), type: sum, aggregation: sum, metric_type: simple, type_params: { measure: total_net_sales }, agg_time_dimension: order_date }', '',
    ].join('\n'),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({
    project: 'sf',
    semanticLayer: { provider: 'dql', path: 'semantic-layer' },
    connections: { default: { driver: 'snowflake', account: 'test-account', username: 'app', database: 'SALES' } },
  }));
  const statements: string[] = [];
  const run = async (sql: string): Promise<QueryResult> => {
    statements.push(sql);
    if (sql.includes('CURRENT_ACCOUNT()')) return { columns: [], rows: [{ DQL_ACCOUNT: 'ORG-TEST', DQL_DATABASE: 'SALES', DQL_ROLE: 'APP', DQL_WAREHOUSE: 'WH' }], rowCount: 1, executionTimeMs: 1 };
    return { columns: [], rows: [], rowCount: 0, executionTimeMs: 1 };
  };
  const executor = { executePositional: (sql: string) => run(sql), executeQuery: (sql: string) => run(sql), disconnect: async () => undefined } as unknown as QueryExecutor;
  const appQuery: SnowflakeAppQuery = (async (sql: string) => {
    statements.push(sql);
    if (sql.includes('GET_CONFIGURATION_VALUE')) return [{ V: 'data_lead' }];
    if (sql.startsWith('SHOW TERSE DATABASES')) return [{ name: 'ZLENS_APP', kind: 'STANDARD' }, { name: 'SALES', kind: 'STANDARD' }];
    if (sql.startsWith('SHOW TERSE SCHEMAS IN DATABASE')) return [{ name: 'ERP' }];
    if (sql.startsWith('SHOW TERSE OBJECTS IN SCHEMA')) return [{ name: 'SALES_LINES' }, { name: 'PURCHASE_LINES' }, { name: 'VENDORS' }];
    if (sql.includes('AGENT_TOOLS')) return [{ CHOSEN_WAREHOUSE: null, SERVER_STATUS: 'created', SERVER_WAREHOUSE: 'ZLENS_APP_WH', WAREHOUSE_GRANT: 'granted', CHECKED_AT: '2026-12-12T00:33:00.000Z' }];
    return [];
  }) as SnowflakeAppQuery;
  vi.stubEnv('ZLENS_SNOWFLAKE_APP_SETTINGS', '');
  let list: CertifiedAnswersList | undefined;
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor, preferredPort: 0, host: '127.0.0.1',
    snowflakeIngress: {},
    snowflakeAppSettings: { userConfiguration: 'ZLENS_USER', appName: 'ZLENS_APP', ttlMs: 0 },
    snowflakeAppQuery: appQuery,
    certifiedAnswersList: { refreshDelayMs: 0, capture: (captured) => { list = captured; } },
    captureServer: (created) => { servers.push(created); },
  });
  const call = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'Sf-Context-Current-User': 'DATA_LEAD' } });
  const merge = () => statements.find((sql) => sql.startsWith('MERGE INTO ZLENS_APP.CORE.CERTIFIED_ANSWERS'));
  return { call, merge, list: () => list, statements: () => statements };
}

/** One answer's row in the MERGE: its values, from its name up to the row's end. */
const rowOf = (merge: string, name: string) => {
  const start = merge.indexOf(`('${name}', `);
  expect(start).toBeGreaterThanOrEqual(0);
  return merge.slice(start, merge.indexOf('\n', start) === -1 ? undefined : merge.indexOf('\n', start));
};

describe('the certified question of an answer saved from Ask, in the app for Snowflake', () => {
  it('reaches the list for agents: an AI SQL answer and a From Metrics one with saved dates are offered, so the keep-right check looks at them and agents can run them', async () => {
    const app = await start();
    await vi.waitFor(() => expect(app.list()?.status().state).toBe('written'), { timeout: 15_000, interval: 50 });
    const merge = app.merge()!;
    expect(merge).toBeDefined();

    // The question Ask answered is the certified question; the answer is offered, with its SQL and what the check watches.
    const vendor = rowOf(merge, 'Vendor rejected rate 2025');
    expect(vendor).toContain("'Vendor rejected rate 2025', 'Which vendors had the highest rejected rate in 2025?', 'Rejected quantity as a share of received quantity, per vendor, in 2025.', 'SELECT v.VENDOR_NAME");
    expect(vendor).toContain("TRUE, NULL, '{\"parsed\":true,");
    expect(vendor).toContain('"SALES.ERP.PURCHASE_LINES"');

    // A From Metrics answer with no inputs is offered too.
    const allTime = rowOf(merge, 'Total net sales, all time');
    expect(allTime).toContain("'Total net sales, all time', 'What is our total net sales?'");
    expect(allTime).toContain("TRUE, NULL, '{\"parsed\":true,");

    // A From Metrics answer whose dates are inputs (run 25's own) is offered as it was certified: compiled with its
    // saved dates, as fixed SQL with no inputs, so it is exactly the certified answer to its certified question.
    const total = rowOf(merge, 'Total net sales');
    expect(total).toContain("'Total net sales', 'What was net sales in the first quarter of 2025?', 'Total net sales for the first quarter of 2025 (January through March 2025), as a single number.', 'SELECT\\n  SUM(net_sales) AS total_net_sales\\nFROM SALES.ERP.SALES_LINES\\nWHERE order_date >= ''2025-01-01''\\n  AND order_date < ''2025-04-01''', '[]', '[]', 1, 'DATA_LEAD',");
    // The keep-right check runs every offered answer: it re-runs this SQL and watches its table, columns and last date.
    expect(total).toContain(`TRUE, NULL, '${JSON.stringify({ parsed: true, tables: { 'SALES.ERP.SALES_LINES': ['NET_SALES', 'ORDER_DATE'] }, joins: [], relative: false, latestDate: '2025-03-31' })}')`);
    // One with an input that has no saved value cannot be run as it was certified: not offered, and it says why.
    expect(rowOf(merge, 'Net sales from a start date')).toContain("NULL, '[]', '[]', 1, 'DATA_LEAD', '2026-12-12T00:55:00.000Z', '[\"SALES.ERP.SALES_LINES\"]', FALSE, 'Agents can run it only for the period it was certified for, and it has no saved value for order_date_gte. Save a value for each input and certify it again.', NULL)");
    // Only an answer with no question at all still has none.
    expect(rowOf(merge, 'Gross margin')).toContain("'Gross margin', NULL, 'Gross margin over every order.', NULL,");
    expect(merge.match(/It has no question/g)).toHaveLength(1);
    expect(app.list()?.status()).toMatchObject({ answers: 5, offered: 3 });
    // Once the list is written, the keep-right check is called (the first time after a start, its start run).
    await vi.waitFor(() => expect(app.statements().some((sql) => /^CALL ZLENS_APP\.APP_PUBLIC\.KEEP_RIGHT_CHECK\(NULL, '(start|certify)'\)/i.test(sql))).toBe(true), { timeout: 15_000, interval: 50 });
  }, 30_000);

  it('Use in your agents counts them as offered, says why the others are not, and links the one with no question to its saved query', async () => {
    const app = await start();
    await vi.waitFor(() => expect(app.list()?.status().state).toBe('written'), { timeout: 15_000, interval: 50 });
    const body = await (await app.call('/api/snowflake-app/agent-tools')).json() as {
      list: { answers: number; offered: number; current: { answers: number; offered: number } };
      notOffered: Array<{ name: string; reason: string; path?: string; needsQuestion?: boolean }>;
      snippets: { grants: string };
    };
    expect(body.list).toMatchObject({ answers: 5, offered: 3, current: { answers: 5, offered: 3 } });
    expect(body.notOffered).toEqual([
      { name: 'Gross margin', path: 'blocks/gross_margin.dql', needsQuestion: true, reason: 'It has no question. Give it an example question, word for word as people ask it, and certify it again.' },
      { name: 'Net sales from a start date', path: 'blocks/net_sales_from_a_start_date.dql', reason: 'Agents can run it only for the period it was certified for, and it has no saved value for order_date_gte. Save a value for each input and certify it again.' },
    ]);
    // Saved queries' list names each certified query's version and who approved it (run 25, C7).
    const library = await (await app.call('/api/blocks/library')).json() as { blocks: Array<{ name: string; certification?: unknown }> };
    expect(library.blocks.find((block) => block.name === 'Vendor rejected rate 2025')?.certification).toEqual({ version: 1, approver: 'DATA_LEAD' });
    expect(library.blocks.find((block) => block.name === 'Total net sales')?.certification).toEqual({ version: 1, approver: 'DATA_LEAD' });
    // The offered answers' tables get their caller grants.
    expect(body.snippets.grants).toContain('GRANT CALLER SELECT ON TABLE SALES.ERP.PURCHASE_LINES TO APPLICATION ZLENS_APP;');
  }, 30_000);
});
