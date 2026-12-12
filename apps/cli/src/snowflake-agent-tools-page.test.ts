import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import {
  AGENT_INSTRUCTION_LINES,
  AGENT_TOOL_SPECS,
  agentToolsPage,
  agentToolsRecordFrom,
  agentToolsRecordStatement,
  agentToolsSnippets,
  appSqlName,
  appWarehouse,
  callerGrantTargets,
  EXACT_WORDING_NOTE,
  keepRightTaskSnippet,
} from './snowflake-agent-tools-page.js';
import type { CertifiedAnswerRow } from './snowflake-certified-answers.js';

/**
 * "Use in your agents" (the ZLens app for Snowflake only): the grants, the agent spec and the instruction lines to copy,
 * with the app's name filled in, and where things stand. ZLens applies none of it. Made-up names; nothing reaches
 * Snowflake. The setup script is read to check that the snippets name what it makes and grants.
 */
const APP_DIR = join(__dirname, '..', '..', '..', 'deploy', 'snowflake-app', 'app');
const setup = readFileSync(join(APP_DIR, 'setup.sql'), 'utf8');

const NOW = new Date('2026-12-11T12:00:00.000Z');

const answer = (name: string, overrides: Partial<CertifiedAnswerRow> = {}): CertifiedAnswerRow => ({
  name,
  question: `What is ${name}?`,
  description: null,
  sqlText: 'SELECT 1',
  binds: [],
  inputs: [],
  version: 1,
  approver: 'Jo Smith',
  certifiedAt: '2026-12-09T08:00:00.000Z',
  tables: [],
  offered: true,
  notOfferedReason: null,
  ...overrides,
});

const yearInput = { name: 'year', kind: 'year' as const, type: 'NUMBER' as const, min: 1900, max: 2100, required: true, description: 'A calendar year.' };

const ROWS: CertifiedAnswerRow[] = [
  answer('sales_by_year', { binds: ['year'], inputs: [yearInput], tables: ['SALES.RETAIL.STORE_SALES', 'sales.retail.stores'] }),
  answer('total_returns', { tables: ['SALES.RETAIL.RETURNS', 'FIN.LEDGER."Daily Close"'] }),
  answer('top_stores', { offered: false, sqlText: null, notOfferedReason: 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.', tables: ['HR.PEOPLE.SALARIES'] }),
];

describe('the record of the agent tools', () => {
  it('reads row 1 of the app\'s own core.agent_tools, and nothing else', () => {
    expect(agentToolsRecordStatement('ZLENS_APP')).toBe('SELECT chosen_warehouse, chosen_at, server_status, server_warehouse, server_error, warehouse_grant, checked_at FROM ZLENS_APP.CORE.AGENT_TOOLS WHERE id = 1');
    expect(agentToolsRecordStatement('my app')).toContain('FROM "my app".CORE.AGENT_TOOLS WHERE id = 1');
    expect(agentToolsRecordStatement('bad"name')).toBeNull();
    expect(agentToolsRecordStatement('  ')).toBeNull();
    // Every column it reads is one the setup script makes.
    const table = /CREATE TABLE IF NOT EXISTS core\.agent_tools \(([\s\S]*?)\);/.exec(setup)?.[1] ?? '';
    for (const column of ['chosen_warehouse', 'chosen_at', 'server_status', 'server_warehouse', 'server_error', 'warehouse_grant', 'checked_at']) {
      expect(table).toContain(`${column} `);
    }
  });

  it('takes the row as Snowflake returns it, in capitals, with times as text or dates', () => {
    expect(agentToolsRecordFrom([])).toBeNull();
    expect(agentToolsRecordFrom([{
      CHOSEN_WAREHOUSE: 'ANALYTICS_WH', CHOSEN_AT: new Date('2026-12-10T09:00:00.000Z'), SERVER_STATUS: 'created',
      SERVER_WAREHOUSE: 'ANALYTICS_WH', SERVER_ERROR: null, WAREHOUSE_GRANT: null, CHECKED_AT: '2026-12-10 09:00:01.000 +0000',
    }])).toEqual({
      chosenWarehouse: 'ANALYTICS_WH', chosenAt: '2026-12-10T09:00:00.000Z', serverStatus: 'created', serverError: null,
      serverWarehouse: 'ANALYTICS_WH', warehouseGrant: null, checkedAt: '2026-12-10T09:00:01.000Z',
    });
    expect(agentToolsRecordFrom([{ server_status: 'refused', server_error: 'Feature policy blocks MCP servers', chosen_warehouse: '' }]))
      .toMatchObject({ serverStatus: 'refused', serverError: 'Feature policy blocks MCP servers', chosenWarehouse: null });
    expect(agentToolsRecordFrom([{ SERVER_STATUS: 'something else' }])?.serverStatus).toBeNull();
  });
});

describe('the caller grants: the tables the offered answers read, by database and schema', () => {
  it('groups them, writes unquoted names in capitals, keeps quoted ones, and leaves out answers not offered', () => {
    const { schemas, unreadable } = callerGrantTargets(ROWS);
    expect(schemas).toEqual([
      { database: 'FIN', schema: 'LEDGER', tables: ['FIN.LEDGER."Daily Close"'] },
      { database: 'SALES', schema: 'RETAIL', tables: ['SALES.RETAIL.RETURNS', 'SALES.RETAIL.STORES', 'SALES.RETAIL.STORE_SALES'] },
    ]);
    expect(unreadable).toEqual([]);
    expect(JSON.stringify(schemas)).not.toContain('HR');
  });

  it('never writes a name it cannot read as a table into a grant', () => {
    const { schemas, unreadable } = callerGrantTargets([answer('odd', { tables: ['STORE_SALES', 'A.B.C.D', 'X.Y.T; DROP TABLE Z', 'SALES.RETAIL.OK'] })]);
    expect(schemas).toEqual([{ database: 'SALES', schema: 'RETAIL', tables: ['SALES.RETAIL.OK'] }]);
    expect(unreadable).toEqual(['A.B.C.D', 'STORE_SALES', 'X.Y.T; DROP TABLE Z']);
  });
});

describe('the snippets, for a sample app', () => {
  const { schemas } = callerGrantTargets(ROWS);
  const own = agentToolsSnippets({ appName: 'ZLENS_APP', warehouse: 'ZLENS_APP_WH', warehouseChosen: false, schemas, tryAnswer: ROWS[0]!, now: NOW });

  it('the one-time grants: the app role, then caller grants on each database, schema and table', () => {
    expect(own.grants).toBe([
      '-- Once, by your Snowflake admin. ZLens applies none of this.',
      '-- 1. The app role, for each role whose people ask through agents or MCP clients. Replace <your_role>.',
      'GRANT APPLICATION ROLE ZLENS_APP.APP_USER TO ROLE <your_role>;',
      '',
      '-- 2. Caller grants, as ACCOUNTADMIN or a role with MANAGE CALLER GRANTS. The run tool reads as the person asking,',
      '--    and only within these: the tables your certified answers read. People still need their own SELECT on them.',
      'GRANT CALLER USAGE ON DATABASE FIN TO APPLICATION ZLENS_APP;',
      'GRANT CALLER USAGE ON DATABASE SALES TO APPLICATION ZLENS_APP;',
      'GRANT CALLER USAGE ON SCHEMA FIN.LEDGER TO APPLICATION ZLENS_APP;',
      'GRANT CALLER USAGE ON SCHEMA SALES.RETAIL TO APPLICATION ZLENS_APP;',
      '-- For a view, write VIEW in place of TABLE.',
      'GRANT CALLER SELECT ON TABLE FIN.LEDGER."Daily Close" TO APPLICATION ZLENS_APP;',
      'GRANT CALLER SELECT ON TABLE SALES.RETAIL.RETURNS TO APPLICATION ZLENS_APP;',
      'GRANT CALLER SELECT ON TABLE SALES.RETAIL.STORES TO APPLICATION ZLENS_APP;',
      'GRANT CALLER SELECT ON TABLE SALES.RETAIL.STORE_SALES TO APPLICATION ZLENS_APP;',
    ].join('\n'));
    // The app's own warehouse needs no grant from them: no warehouse line.
    expect(own.grants).not.toContain('WAREHOUSE');
    expect(own.schemaGrants).toBe([
      '-- Or, in place of the GRANT CALLER SELECT lines: every table and view in these schemas, now and later.',
      'GRANT INHERITED CALLER SELECT ON ALL TABLES IN SCHEMA FIN.LEDGER TO APPLICATION ZLENS_APP;',
      'GRANT INHERITED CALLER SELECT ON ALL VIEWS IN SCHEMA FIN.LEDGER TO APPLICATION ZLENS_APP;',
      'GRANT INHERITED CALLER SELECT ON ALL TABLES IN SCHEMA SALES.RETAIL TO APPLICATION ZLENS_APP;',
      'GRANT INHERITED CALLER SELECT ON ALL VIEWS IN SCHEMA SALES.RETAIL TO APPLICATION ZLENS_APP;',
    ].join('\n'));
  });

  it('the warehouse grant only when an admin chose their own warehouse; the choice as an option otherwise', () => {
    // D20: both forms say to move back while using a warehouse of their own, not the app's.
    expect(own.warehouseOption).toBe([
      "-- Optional, as app_admin: run the tools on one of your warehouses instead of the app's own, ZLENS_APP_WH.",
      '-- The call answers with the grant to run next, and this page then adds it to the grants above.',
      "-- To move back later, run ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('') while using a warehouse of your own, not ZLENS_APP_WH.",
      "CALL ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('MY_WH');",
    ].join('\n'));
    const chosen = agentToolsSnippets({ appName: 'ZLENS_APP', warehouse: 'ANALYTICS_WH', warehouseChosen: true, schemas, now: NOW });
    expect(chosen.grants.split('\n').slice(-4)).toEqual([
      '',
      "-- 3. The tools' warehouse, ANALYTICS_WH, which an admin chose for them.",
      'GRANT CALLER USAGE ON WAREHOUSE ANALYTICS_WH TO APPLICATION ZLENS_APP;',
      'GRANT USAGE ON WAREHOUSE ANALYTICS_WH TO ROLE <your_role>;',
    ]);
    expect(chosen.warehouseOption).toBe([
      "-- As app_admin: the tools go back to the app's own warehouse, ZLENS_APP_WH.",
      '-- Run it while using a warehouse of your own, not ZLENS_APP_WH: your roles lost the use of it when the tools moved.',
      "CALL ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('');",
    ].join('\n'));
  });

  it('lines to check the caller grants, and one answer to try with values for its inputs', () => {
    expect(own.check).toBe([
      "-- ZLens does not check the app's caller grants. Each line lists the caller grants on one table: look for",
      '-- ZLENS_APP among the grantees.',
      'SHOW CALLER GRANTS ON TABLE FIN.LEDGER."Daily Close";',
      'SHOW CALLER GRANTS ON TABLE SALES.RETAIL.RETURNS;',
      'SHOW CALLER GRANTS ON TABLE SALES.RETAIL.STORES;',
      'SHOW CALLER GRANTS ON TABLE SALES.RETAIL.STORE_SALES;',
      '-- Then, as a role that asks, try one certified answer. The status no_access means a grant is missing.',
      'CALL ZLENS_APP.APP_PUBLIC.RUN_CERTIFIED_ANSWER(\'sales_by_year\', \'{"year":2025}\');',
    ].join('\n'));
    // A name with a quote stays one string literal; a date range gets a start and an end.
    const dates = agentToolsSnippets({
      appName: 'ZLENS_APP', warehouse: 'ZLENS_APP_WH', warehouseChosen: false, schemas: [], now: NOW,
      tryAnswer: answer("o'brien_sales", { inputs: [
        { name: 'start_date', kind: 'date', type: 'DATE', min: '1900-01-01', max: '2100-12-31', required: true, description: '' },
        { name: 'end_date', kind: 'date', type: 'DATE', min: '1900-01-01', max: '2100-12-31', required: true, description: '' },
        { name: 'top_n', kind: 'row_count', type: 'NUMBER', min: 1, max: 1000, required: false, default: 5, description: '' },
      ] }),
    });
    expect(dates.check).toContain('CALL ZLENS_APP.APP_PUBLIC.RUN_CERTIFIED_ANSWER(\'o\'\'brien_sales\', \'{"start_date":"2025-01-01","end_date":"2026-01-01"}\');');
  });

  it('the agent spec: the MCP server first, then the procedures by name, in the shapes that worked live', () => {
    expect(own.mcpSpec).toBe([
      "# In the agent's specification. Its tools show as zlens_tools_find_certified_answers and zlens_tools_run_certified_answer.",
      'mcp_servers:',
      '  - server_spec:',
      '      name: "ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS"',
    ].join('\n'));
    expect(yaml.load(own.mcpSpec)).toEqual({ mcp_servers: [{ server_spec: { name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS' } }] });

    const spec = yaml.load(own.procedureSpec) as {
      tools: Array<{ tool_spec: { type: string; name: string; description: string; input_schema: { type: string; properties: Record<string, { type: string; description: string }>; required: string[] } } }>;
      tool_resources: Record<string, { identifier: string; type: string; execution_environment: { type: string; warehouse: string } }>;
    };
    expect(spec.tools.map((tool) => [tool.tool_spec.type, tool.tool_spec.name])).toEqual([['generic', 'find_certified_answers'], ['generic', 'run_certified_answer']]);
    expect(spec.tools[0]!.tool_spec.input_schema).toEqual({ type: 'object', properties: { asked: { type: 'string', description: 'The question as the user asked it.' } }, required: ['asked'] });
    expect(spec.tools[1]!.tool_spec.input_schema.required).toEqual(['answer_name']);
    // The example JSON in a description survives YAML's quoting.
    expect(spec.tools[1]!.tool_spec.input_schema.properties.inputs!.description).toContain('{"year": 2024}');
    expect(spec.tool_resources).toEqual({
      find_certified_answers: { identifier: 'ZLENS_APP.APP_PUBLIC.FIND_CERTIFIED_ANSWERS', type: 'procedure', execution_environment: { type: 'warehouse', warehouse: 'ZLENS_APP_WH' } },
      run_certified_answer: { identifier: 'ZLENS_APP.APP_PUBLIC.RUN_CERTIFIED_ANSWER', type: 'procedure', execution_environment: { type: 'warehouse', warehouse: 'ZLENS_APP_WH' } },
    });
    // With a chosen warehouse, the tools run there.
    const chosen = yaml.load(agentToolsSnippets({ appName: 'ZLENS_APP', warehouse: 'ANALYTICS_WH', warehouseChosen: true, schemas: [] }).procedureSpec) as typeof spec;
    expect(Object.values(chosen.tool_resources).map((resource) => resource.execution_environment.warehouse)).toEqual(['ANALYTICS_WH', 'ANALYTICS_WH']);
  });

  it('the instruction lines: "not certified" only after find found nothing that fits; a Certified line a result carries is given', () => {
    expect(own.instructions).toBe('Before answering a question with a number, call find_certified_answers. If one fits, call run_certified_answer and give its Certified line word for word. If a result already carries a Certified line (a column named certified), give that line word for word. Say an answer is not certified only when find_certified_answers was called and nothing fit.');
    // D18 b: no sentence calls an answer not certified unless find was called and nothing fit.
    const sentences = own.instructions.split(/(?<=\.)\s+/);
    expect(sentences.filter((sentence) => /not certified/.test(sentence))).toEqual(['Say an answer is not certified only when find_certified_answers was called and nothing fit.']);
    expect(own.instructions).not.toMatch(/If none fits/);
  });

  it('the exact-wording note: the verified query carries the Certified line as a column; an older send has none until sent again', () => {
    expect(EXACT_WORDING_NOTE).toBe('A question worded exactly as a certified answer that ZLens sent to one of your semantic views is answered from that view\'s verified query: the same certified number, with its Certified line as a column named certified. An answer sent before ZLens added that column has no line until you send it again from its page.');
    // The app's readme says the same.
    const readme = readFileSync(join(APP_DIR, 'README.md'), 'utf8').replace(/\s+/g, ' ');
    expect(readme).toContain('The agent says an answer is not certified only when `find_certified_answers` was called and nothing fit.');
    expect(readme).toContain('which carries the Certified line in that column; one sent before ZLens added the column has none until it is sent again.');
  });

  it('with no table yet: the app role, and a line saying the grants come once an answer reads a table', () => {
    const none = agentToolsSnippets({ appName: 'ZLENS_APP', warehouse: 'ZLENS_APP_WH', warehouseChosen: false, schemas: [] });
    expect(none.grants).toContain('GRANT APPLICATION ROLE ZLENS_APP.APP_USER TO ROLE <your_role>;');
    expect(none.grants).toContain('-- No certified answer offered to agents reads a table yet. The grants show here once one does.');
    expect(none.grants).not.toContain('GRANT CALLER');
    expect(none.schemaGrants).toBeNull();
    expect(none.check).toContain('-- (No table to check yet.)');
    expect(none.check).not.toContain('CALL');
  });

  it('an app name that needs quotes is quoted everywhere', () => {
    expect(appSqlName('ZLENS_APP')).toBe('ZLENS_APP');
    expect(appSqlName('zlens app')).toBe('"zlens app"');
    expect(appWarehouse('zlens_app')).toBe('ZLENS_APP_WH');
    const quoted = agentToolsSnippets({ appName: 'zlens app', warehouse: '"ZLENS APP_WH"', warehouseChosen: false, schemas: [] });
    expect(quoted.grants).toContain('GRANT APPLICATION ROLE "zlens app".APP_USER TO ROLE <your_role>;');
    expect((yaml.load(quoted.mcpSpec) as { mcp_servers: Array<{ server_spec: { name: string } }> }).mcp_servers[0]!.server_spec.name).toBe('"zlens app".APP_PUBLIC.ZLENS_TOOLS');
  });
});

describe('the snippets name what the setup script makes and grants', () => {
  it('the procedures, their parameters and who may call them', () => {
    expect(setup).toContain('CREATE OR REPLACE PROCEDURE app_public.find_certified_answers(asked VARCHAR)');
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.find_certified_answers(VARCHAR) TO APPLICATION ROLE app_user;');
    expect(setup).toContain("CREATE OR REPLACE PROCEDURE app_public.run_certified_answer(answer_name VARCHAR, inputs VARCHAR DEFAULT '{}')");
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.run_certified_answer(VARCHAR, VARCHAR) TO APPLICATION ROLE app_user;');
    expect(setup).toContain('CREATE OR REPLACE PROCEDURE app_public.set_agent_tools_warehouse(warehouse_name VARCHAR)');
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.set_agent_tools_warehouse(VARCHAR) TO APPLICATION ROLE app_admin;');
    expect(setup).toContain("EXECUTE IMMEDIATE 'GRANT USAGE ON MCP SERVER app_public.zlens_tools TO APPLICATION ROLE app_user'");
    expect(setup).toMatch(/CREATE APPLICATION ROLE IF NOT EXISTS app_user/);
    // The app's own warehouse, as the page names it.
    expect(setup).toContain("app_wh := UPPER(CURRENT_DATABASE() || '_WH');");
  });

  it('the procedure route\'s tools say what the MCP server\'s tools say', () => {
    const make = setup.slice(setup.indexOf('CREATE OR REPLACE PROCEDURE core.make_agent_tools()'));
    const literal = /\n {2}spec := '([\s\S]*?)';\n/.exec(make)?.[1] ?? '';
    const server = yaml.load(literal.replace(/''/g, "'").replace(/<WAREHOUSE>/g, 'ZLENS_APP_WH')) as {
      tools: Array<{ name: string; identifier: string; description: string; config: { input_schema: { properties: Record<string, { type: string; description: string }>; required: string[] } } }>;
    };
    expect(server.tools.map((tool) => tool.name)).toEqual(Object.keys(AGENT_TOOL_SPECS));
    for (const tool of server.tools) {
      const ours = AGENT_TOOL_SPECS[tool.name as keyof typeof AGENT_TOOL_SPECS];
      expect(tool.identifier.toUpperCase()).toBe(`APP_PUBLIC.${ours.procedure}`);
      expect(ours.description).toBe(tool.description);
      expect(ours.properties).toEqual(tool.config.input_schema.properties);
      expect([...ours.required]).toEqual(tool.config.input_schema.required);
    }
  });
});

describe('the page: where things stand', () => {
  const written = { state: 'written' as const, answers: 3, offered: 2, lastWrittenAt: '2026-12-11T11:58:00.000Z' };
  const created = { read: 'ok' as const, record: { chosenWarehouse: null, chosenAt: null, serverStatus: 'created' as const, serverError: null, serverWarehouse: 'ZLENS_APP_WH', warehouseGrant: 'granted', checkedAt: '2026-12-11T10:00:00.000Z' } };

  it('the list, the answers not offered with their reasons, the server and the app\'s own warehouse', () => {
    const page = agentToolsPage({ appName: 'ZLENS_APP', list: written, rows: ROWS, tools: created, now: NOW });
    expect(page.list).toEqual({ ...written, current: { answers: 3, offered: 2 } });
    expect(page.notOffered).toEqual([{ name: 'top_stores', reason: 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.' }]);
    expect(page.server).toEqual({ name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'created', warehouse: 'ZLENS_APP_WH', checkedAt: '2026-12-11T10:00:00.000Z' });
    expect(page.warehouse).toEqual({ name: 'ZLENS_APP_WH', chosen: false, known: true, ownWarehouseGrant: 'granted' });
    expect(page.exactWordingNote).toBe(EXACT_WORDING_NOTE);
    expect(page.snippets.instructions).toBe(AGENT_INSTRUCTION_LINES);
    // The answer with no required input is the one to try.
    expect(page.snippets.check).toContain("RUN_CERTIFIED_ANSWER('total_returns', '{}');");
    // Not offered: its tables are not granted.
    expect(page.snippets.grants).not.toContain('HR.');
  });

  it('a refused server, with Snowflake\'s reason', () => {
    const page = agentToolsPage({ appName: 'ZLENS_APP', list: written, rows: ROWS, tools: { read: 'ok', record: { ...created.record, serverStatus: 'refused', serverError: 'MCP servers are blocked by a feature policy', serverWarehouse: null } } });
    expect(page.server).toMatchObject({ status: 'refused', error: 'MCP servers are blocked by a feature policy' });
  });

  it('no record yet, and a record ZLens could not read', () => {
    expect(agentToolsPage({ appName: 'ZLENS_APP', list: written, rows: ROWS, tools: { read: 'ok', record: null } }).server.status).toBe('unknown');
    const unread = agentToolsPage({ appName: 'ZLENS_APP', list: written, rows: ROWS, tools: { read: 'failed', error: "Table 'AGENT_TOOLS' does not exist" } });
    expect(unread.server).toEqual({ name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'unread', error: "Table 'AGENT_TOOLS' does not exist" });
    expect(unread.warehouse).toEqual({ name: 'ZLENS_APP_WH', chosen: false, known: false });
  });

  it('a warehouse an admin chose: its grant joins the grants, and the procedures run on it', () => {
    const page = agentToolsPage({ appName: 'ZLENS_APP', list: written, rows: ROWS, tools: { read: 'ok', record: { ...created.record, chosenWarehouse: 'ANALYTICS_WH', serverWarehouse: 'ANALYTICS_WH', warehouseGrant: null } } });
    expect(page.warehouse).toEqual({ name: 'ANALYTICS_WH', chosen: true, known: true });
    expect(page.snippets.grants).toContain('GRANT CALLER USAGE ON WAREHOUSE ANALYTICS_WH TO APPLICATION ZLENS_APP;');
    expect(page.snippets.procedureSpec).toContain('warehouse: "ANALYTICS_WH"');
  });

  it('the app\'s own warehouse that app_user could not be granted says why', () => {
    const page = agentToolsPage({ appName: 'ZLENS_APP', list: written, rows: ROWS, tools: { read: 'ok', record: { ...created.record, warehouseGrant: 'refused: Insufficient privileges' } } });
    expect(page.warehouse.ownWarehouseGrant).toBe('refused: Insufficient privileges');
  });

  it('a list not written yet, or that failed, still counts what ZLens has to list', () => {
    const waiting = agentToolsPage({ appName: 'ZLENS_APP', list: { state: 'waiting', answers: 0, offered: 0 }, rows: ROWS, tools: created });
    expect(waiting.list).toEqual({ state: 'waiting', answers: 0, offered: 0, current: { answers: 3, offered: 2 } });
    const failed = agentToolsPage({ appName: 'ZLENS_APP', list: { state: 'failed', answers: 0, offered: 0, error: 'Insufficient privileges' }, rows: [], tools: created });
    expect(failed.list).toEqual({ state: 'failed', answers: 0, offered: 0, error: 'Insufficient privileges', current: { answers: 0, offered: 0 } });
  });
});

describe('the optional daily check (item 3): a task of the customer\'s own, shown, never run', () => {
  const created = { read: 'ok' as const, record: { chosenWarehouse: null, chosenAt: null, serverStatus: 'created' as const, serverError: null, serverWarehouse: 'ZLENS_APP_WH', warehouseGrant: 'granted', checkedAt: '2026-12-11T10:00:00.000Z' } };

  it('makes, starts, pauses and drops a daily task in their own schema that calls the check on the app\'s warehouse', () => {
    expect(keepRightTaskSnippet({ appName: 'ZLENS_APP', warehouse: 'ZLENS_APP_WH', warehouseChosen: false })).toBe([
      '-- Optional, by your Snowflake admin: a daily keep-right check on days nobody opens ZLens.',
      '-- The task is yours, in a database and schema of your own: you see it, you pay for its warehouse time, and you',
      '-- stop it. ZLens asks for nothing and runs none of this. Replace <task_role> and MY_DB.MY_SCHEMA.',
      '',
      '-- 1. Once: what the role that owns the task needs.',
      'GRANT APPLICATION ROLE ZLENS_APP.APP_ADMIN TO ROLE <task_role>;',
      'GRANT EXECUTE TASK ON ACCOUNT TO ROLE <task_role>;',
      'GRANT USAGE ON DATABASE MY_DB TO ROLE <task_role>;',
      'GRANT USAGE, CREATE TASK ON SCHEMA MY_DB.MY_SCHEMA TO ROLE <task_role>;',
      "-- The app's warehouse, ZLENS_APP_WH, comes with the app role while the agent tools run on it.",
      '',
      '-- 2. As that role: the task, every day at 06:00 UTC, and start it. A run stops after 15 minutes; an answer',
      '-- still running then is not checked that day.',
      'CREATE OR REPLACE TASK MY_DB.MY_SCHEMA.ZLENS_KEEP_RIGHT_DAILY',
      '  WAREHOUSE = ZLENS_APP_WH',
      "  SCHEDULE = 'USING CRON 0 6 * * * UTC'",
      '  USER_TASK_TIMEOUT_MS = 900000',
      "  COMMENT = 'Calls the ZLens keep-right check once a day.'",
      'AS',
      "  CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'task');",
      'ALTER TASK MY_DB.MY_SCHEMA.ZLENS_KEEP_RIGHT_DAILY RESUME;',
      '',
      '-- To pause it, and to start it again:',
      'ALTER TASK MY_DB.MY_SCHEMA.ZLENS_KEEP_RIGHT_DAILY SUSPEND;',
      'ALTER TASK MY_DB.MY_SCHEMA.ZLENS_KEEP_RIGHT_DAILY RESUME;',
      '',
      '-- To stop it for good:',
      'DROP TASK MY_DB.MY_SCHEMA.ZLENS_KEEP_RIGHT_DAILY;',
    ].join('\n'));
  });

  it('on the warehouse an admin chose for the tools, with its grant, when the app\'s own is not theirs to use', () => {
    const chosen = keepRightTaskSnippet({ appName: 'ZLENS_APP', warehouse: 'ANALYTICS_WH', warehouseChosen: true });
    expect(chosen).toContain('GRANT USAGE ON WAREHOUSE ANALYTICS_WH TO ROLE <task_role>;');
    expect(chosen).toContain('  WAREHOUSE = ANALYTICS_WH');
    expect(chosen).not.toContain('ZLENS_APP_WH');
  });

  it('is on the page with "N held"; a page with no holds read says nothing about them', () => {
    const list = { state: 'written' as const, answers: 3, offered: 2 };
    const page = agentToolsPage({ appName: 'ZLENS_APP', list, rows: ROWS, tools: created, held: ['net_sales_by_channel', 'avg_basket'], now: NOW });
    expect(page.held).toEqual({ count: 2, names: ['avg_basket', 'net_sales_by_channel'] });
    expect(page.snippets.dailyCheck).toContain("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'task');");
    expect(agentToolsPage({ appName: 'ZLENS_APP', list, rows: ROWS, tools: created, now: NOW }).held).toBeUndefined();
  });

  it('the app itself still makes no task: the lines live only in the page, never in the setup script', () => {
    expect(setup).not.toMatch(/CREATE (OR REPLACE )?TASK\b/i);
    expect(setup).not.toContain('ZLENS_KEEP_RIGHT_DAILY');
  });
});
