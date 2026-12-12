import { appCoreTable } from './history/history-sql-log.js';
import { NO_QUESTION_REASON, sqlTextLiteral, type CertifiedAnswerRow, type CertifiedAnswersListState } from './snowflake-certified-answers.js';

/**
 * "USE IN YOUR AGENTS" (the ZLens app for Snowflake only): what a Snowflake admin and an agent builder copy so their
 * agents can use the app's agent tools, with the app's real name filled in. ZLens applies none of it.
 *
 * Three things to copy:
 * - the one-time grants: the app role to the roles that ask; caller grants on the tables the listed certified answers
 *   read (the run tool reads as the person asking, within the caller grants the app holds); and, only when an admin
 *   chose their own warehouse for the tools, that warehouse;
 * - the agent's spec: the app's MCP server first, then the two procedures named as tools;
 * - the instruction lines for the agent.
 *
 * And where things stand: the list as the container keeps it (snowflake-certified-answers.ts), the answers not
 * offered with their reasons, and the app's own record of its tools (`core.agent_tools`, row 1, which the setup script
 * and `set_agent_tools_warehouse` write): the tools' warehouse and whether Snowflake made the MCP server.
 *
 * Whether an app can see its own caller grants is not documented, and it was not tried in Snowflake, so ZLens does
 * not check them: the page gives the admin the lines to check them.
 */

export const AGENT_TOOLS_PAGE_ROUTE = '/api/snowflake-app/agent-tools';

/** The tools' descriptions and inputs, word for word as the app's MCP server has them (setup.sql, make_agent_tools). */
export const AGENT_TOOL_SPECS = {
  find_certified_answers: {
    procedure: 'FIND_CERTIFIED_ANSWERS',
    description: 'Finds certified answers: numbers that a named person in the company reviewed and approved. Call this first for any question that asks for a number, with the question as the user asked it. It returns up to 20 candidates with their question, inputs, version and approver, or says there is none. One marked held is not certified now, so do not run it. If one fits, call run_certified_answer with its name. If none fits, answer as usual and do not call the result certified.',
    properties: {
      asked: { type: 'string', description: 'The question as the user asked it.' },
    },
    required: ['asked'],
  },
  run_certified_answer: {
    procedure: 'RUN_CERTIFIED_ANSWER',
    description: 'Runs one certified answer by its name from find_certified_answers, with values for its inputs, as the person asking. It returns the rows and a Certified line, or status held with the reason when its logic broke. Give the user the number and the Certified line word for word. If its status is not certified, give no number from it and do not call any answer certified.',
    properties: {
      answer_name: { type: 'string', description: 'The name of one answer from find_certified_answers.' },
      inputs: { type: 'string', description: 'Values for its inputs, as a JSON object of input names and values, for example {"year": 2024} or {"start_date": "2024-01-01", "top_n": 10}. Use {} when it has none.' },
    },
    required: ['answer_name'],
  },
} as const;

/**
 * The lines for the agent's instructions (D11, reworded by D18 b). A question worded exactly as a ZLens verified query in
 * their semantic view is answered from that query without find being called (live check, 11 Dec 2026), so the lines
 * say "not certified" only after find was called and nothing fit, and have the agent give a Certified line a result
 * already carries (the verified query's column named certified, D18 a).
 */
export const AGENT_INSTRUCTION_LINES = 'Before answering a question with a number, call find_certified_answers. If one fits, call run_certified_answer and give its Certified line word for word. If a result already carries a Certified line (a column named certified), give that line word for word. Say an answer is not certified only when find_certified_answers was called and nothing fit.';

/**
 * D16 (a), then D18 (a): a question worded exactly as a ZLens verified query in their semantic view is answered from
 * that verified query, not through the tools. ZLens sends it with the Certified line as a column named certified; one
 * sent before that has no line until it is sent again.
 */
export const EXACT_WORDING_NOTE = 'A question worded exactly as a certified answer that ZLens sent to one of your semantic views is answered from that view\'s verified query: the same certified number, with its Certified line as a column named certified. An answer sent before ZLens added that column has no line until you send it again from its page.';

/** The app's record of its agent tools, row 1 of `core.agent_tools`. */
export interface AgentToolsRecord {
  chosenWarehouse: string | null;
  chosenAt: string | null;
  serverStatus: 'created' | 'refused' | null;
  serverError: string | null;
  serverWarehouse: string | null;
  /** `granted`, or why app_user could not be let use the app's own warehouse. */
  warehouseGrant: string | null;
  checkedAt: string | null;
}

export type AgentToolsRecordRead =
  | { read: 'ok'; record: AgentToolsRecord | null }
  | { read: 'failed'; error: string };

/** The one statement the page runs: row 1 of the app's own `core.agent_tools`. Null when the app's name cannot be written. */
export function agentToolsRecordStatement(appName: string): string | null {
  const table = appCoreTable(appName, 'AGENT_TOOLS');
  return table
    ? `SELECT chosen_warehouse, chosen_at, server_status, server_warehouse, server_error, warehouse_grant, checked_at FROM ${table} WHERE id = 1`
    : null;
}

const field = (row: Record<string, unknown>, name: string): unknown => row[name] ?? row[name.toUpperCase()];

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out ? out : null;
}

function time(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const raw = text(value);
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw;
}

/** The record from the rows the statement returned; null when there is no row 1 yet. */
export function agentToolsRecordFrom(rows: Array<Record<string, unknown>>): AgentToolsRecord | null {
  const row = rows[0];
  if (!row) return null;
  const status = text(field(row, 'server_status'))?.toLowerCase();
  return {
    chosenWarehouse: text(field(row, 'chosen_warehouse')),
    chosenAt: time(field(row, 'chosen_at')),
    serverStatus: status === 'created' || status === 'refused' ? status : null,
    serverError: text(field(row, 'server_error')),
    serverWarehouse: text(field(row, 'server_warehouse')),
    warehouseGrant: text(field(row, 'warehouse_grant')),
    checkedAt: time(field(row, 'checked_at')),
  };
}

/* ------------------------------------------------------------------------------------------------------------------
 * Names
 * ---------------------------------------------------------------------------------------------------------------- */

const PLAIN = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const QUOTED = /^"(?:[^"\u0000-\u001f]|"")+"$/;

/** The app's name as SQL writes it (as the app's own tables are named); null when it cannot be written. */
export function appSqlName(appName: string): string | null {
  return appCoreTable(appName, 'X')?.replace(/\.CORE\.X$/, '') ?? null;
}

/** A warehouse name as SQL writes it: unquoted names in capitals, as Snowflake reads them. */
function warehouseSqlName(name: string): string | null {
  const trimmed = name.trim();
  if (PLAIN.test(trimmed)) return trimmed.toUpperCase();
  if (QUOTED.test(trimmed)) return trimmed;
  return /^[^"\u0000-\u001f]+$/.test(trimmed) ? `"${trimmed}"` : null;
}

/** The app's own warehouse, `<app>_WH`, as the setup script names it (UPPER(CURRENT_DATABASE() || '_WH')). */
export function appWarehouse(appName: string): string | null {
  return warehouseSqlName(`${appName.trim().toUpperCase()}_WH`);
}

/** The parts of a table name as SQL writes them: unquoted parts in capitals, quoted parts as they are. */
function tableParts(name: string): string[] | null {
  const parts = name.trim().match(/"(?:[^"]|"")+"|[^."]+/g);
  if (!parts || parts.join('.') !== name.trim()) return null;
  const out: string[] = [];
  for (const part of parts) {
    if (PLAIN.test(part)) out.push(part.toUpperCase());
    else if (QUOTED.test(part)) out.push(part);
    else return null;
  }
  return out;
}

export interface CallerGrantSchema {
  database: string;
  schema: string;
  tables: string[];
}

/**
 * The tables the offered certified answers read, by database and schema, written as SQL names; and the names ZLens
 * could not write a grant for. Answers not offered are left out: the tools never run them.
 */
export function callerGrantTargets(rows: ReadonlyArray<Pick<CertifiedAnswerRow, 'offered' | 'tables'>>): { schemas: CallerGrantSchema[]; unreadable: string[] } {
  const schemas = new Map<string, CallerGrantSchema>();
  const unreadable = new Set<string>();
  for (const row of rows) {
    if (!row.offered) continue;
    for (const table of row.tables) {
      const parts = tableParts(table);
      if (!parts || parts.length !== 3) {
        unreadable.add(table);
        continue;
      }
      const [database, schema, name] = parts as [string, string, string];
      const key = `${database}.${schema}`;
      const entry = schemas.get(key) ?? { database, schema, tables: [] };
      const full = `${database}.${schema}.${name}`;
      if (!entry.tables.includes(full)) entry.tables.push(full);
      schemas.set(key, entry);
    }
  }
  const sorted = [...schemas.values()]
    .map((entry) => ({ ...entry, tables: [...entry.tables].sort() }))
    .sort((left, right) => left.database.localeCompare(right.database) || left.schema.localeCompare(right.schema));
  return { schemas: sorted, unreadable: [...unreadable].sort() };
}

/* ------------------------------------------------------------------------------------------------------------------
 * The snippets
 * ---------------------------------------------------------------------------------------------------------------- */

export interface AgentToolsSnippets {
  /** SQL: the app role, the caller grants on the tables, and the chosen warehouse when there is one. */
  grants: string;
  /** SQL: inherited caller grants per schema, in place of the per-table lines; null with no tables. */
  schemaGrants: string | null;
  /** SQL: as app_admin, set the tools' warehouse (or go back to the app's own). */
  warehouseOption: string;
  /** SQL: lines for the admin to check the caller grants, and to try one answer. */
  check: string;
  /** YAML: the agent spec's MCP server entry. */
  mcpSpec: string;
  /** YAML: the two procedures as the agent's tools, with their tool resources. */
  procedureSpec: string;
  /** The agent's instruction lines. */
  instructions: string;
  /** SQL, optional: a daily task of the customer's own that calls the keep-right check (never the app's). */
  dailyCheck: string;
}

/** A YAML string: JSON's double-quoted form is valid YAML and keeps every character. */
const yamlString = (value: string) => JSON.stringify(value);

const ROLE = '<your_role>';

/** Values to try an answer with: its defaults, else one example per kind (last year, the year from 1 January, 10 rows). */
function tryInputs(row: Pick<CertifiedAnswerRow, 'inputs'>, now: Date): string {
  const year = now.getUTCFullYear() - 1;
  const values: Record<string, number | string> = {};
  let dates = 0;
  for (const input of row.inputs) {
    if (!input.required) continue;
    if (input.kind === 'year') values[input.name] = year;
    else if (input.kind === 'row_count') values[input.name] = 10;
    else values[input.name] = `${dates++ === 0 ? year : year + 1}-01-01`;
  }
  return JSON.stringify(values);
}

export function agentToolsSnippets(input: {
  appName: string;
  /** The warehouse the tools run on: the one an admin chose, else the app's own. */
  warehouse: string;
  /** An admin chose it (set_agent_tools_warehouse). */
  warehouseChosen: boolean;
  schemas: CallerGrantSchema[];
  /** An offered answer to try, with its inputs. */
  tryAnswer?: Pick<CertifiedAnswerRow, 'name' | 'inputs'>;
  now?: Date;
}): AgentToolsSnippets {
  const app = appSqlName(input.appName) ?? input.appName;
  const ownWarehouse = appWarehouse(input.appName) ?? `${app}_WH`;
  const proc = (name: string) => `${app}.APP_PUBLIC.${name}`;
  const tables = input.schemas.flatMap((entry) => entry.tables);
  const databases = [...new Set(input.schemas.map((entry) => entry.database))];

  const grants = [
    '-- Once, by your Snowflake admin. ZLens applies none of this.',
    `-- 1. The app role, for each role whose people ask through agents or MCP clients. Replace ${ROLE}.`,
    `GRANT APPLICATION ROLE ${app}.APP_USER TO ROLE ${ROLE};`,
    '',
    '-- 2. Caller grants, as ACCOUNTADMIN or a role with MANAGE CALLER GRANTS. The run tool reads as the person asking,',
    '--    and only within these: the tables your certified answers read. People still need their own SELECT on them.',
    ...(tables.length
      ? [
        ...databases.map((database) => `GRANT CALLER USAGE ON DATABASE ${database} TO APPLICATION ${app};`),
        ...input.schemas.map((entry) => `GRANT CALLER USAGE ON SCHEMA ${entry.database}.${entry.schema} TO APPLICATION ${app};`),
        '-- For a view, write VIEW in place of TABLE.',
        ...tables.map((table) => `GRANT CALLER SELECT ON TABLE ${table} TO APPLICATION ${app};`),
      ]
      : ['-- No certified answer offered to agents reads a table yet. The grants show here once one does.']),
    ...(input.warehouseChosen
      ? [
        '',
        `-- 3. The tools' warehouse, ${input.warehouse}, which an admin chose for them.`,
        `GRANT CALLER USAGE ON WAREHOUSE ${input.warehouse} TO APPLICATION ${app};`,
        `GRANT USAGE ON WAREHOUSE ${input.warehouse} TO ROLE ${ROLE};`,
      ]
      : []),
  ].join('\n');

  const schemaGrants = tables.length
    ? [
      '-- Or, in place of the GRANT CALLER SELECT lines: every table and view in these schemas, now and later.',
      ...input.schemas.flatMap((entry) => [
        `GRANT INHERITED CALLER SELECT ON ALL TABLES IN SCHEMA ${entry.database}.${entry.schema} TO APPLICATION ${app};`,
        `GRANT INHERITED CALLER SELECT ON ALL VIEWS IN SCHEMA ${entry.database}.${entry.schema} TO APPLICATION ${app};`,
      ]),
    ].join('\n')
    : null;

  // D20: moving the tools takes back app_user's use of the app's own warehouse, so the call that moves back fails with
  // "No warehouse is selected" when it runs there. Both forms say where to run it from.
  const warehouseOption = input.warehouseChosen
    ? [
      `-- As app_admin: the tools go back to the app's own warehouse, ${ownWarehouse}.`,
      `-- Run it while using a warehouse of your own, not ${ownWarehouse}: your roles lost the use of it when the tools moved.`,
      `CALL ${proc('SET_AGENT_TOOLS_WAREHOUSE')}('');`,
    ].join('\n')
    : [
      `-- Optional, as app_admin: run the tools on one of your warehouses instead of the app's own, ${ownWarehouse}.`,
      '-- The call answers with the grant to run next, and this page then adds it to the grants above.',
      `-- To move back later, run ${proc('SET_AGENT_TOOLS_WAREHOUSE')}('') while using a warehouse of your own, not ${ownWarehouse}.`,
      `CALL ${proc('SET_AGENT_TOOLS_WAREHOUSE')}('MY_WH');`,
    ].join('\n');

  const check = [
    '-- ZLens does not check the app\'s caller grants. Each line lists the caller grants on one table: look for',
    `-- ${app} among the grantees.`,
    ...(tables.length ? tables.map((table) => `SHOW CALLER GRANTS ON TABLE ${table};`) : ['-- (No table to check yet.)']),
    ...(input.tryAnswer
      ? [
        '-- Then, as a role that asks, try one certified answer. The status no_access means a grant is missing.',
        `CALL ${proc('RUN_CERTIFIED_ANSWER')}(${sqlTextLiteral(input.tryAnswer.name)}, ${sqlTextLiteral(tryInputs(input.tryAnswer, input.now ?? new Date()))});`,
      ]
      : []),
  ].join('\n');

  const mcpSpec = [
    '# In the agent\'s specification. Its tools show as zlens_tools_find_certified_answers and zlens_tools_run_certified_answer.',
    'mcp_servers:',
    '  - server_spec:',
    `      name: ${yamlString(proc('ZLENS_TOOLS'))}`,
  ].join('\n');

  const toolSpec = (name: keyof typeof AGENT_TOOL_SPECS) => {
    const tool = AGENT_TOOL_SPECS[name];
    return [
      '  - tool_spec:',
      '      type: "generic"',
      `      name: ${yamlString(name)}`,
      `      description: ${yamlString(tool.description)}`,
      '      input_schema:',
      '        type: "object"',
      '        properties:',
      ...Object.entries(tool.properties).flatMap(([property, schema]) => [
        `          ${property}:`,
        `            type: ${yamlString(schema.type)}`,
        `            description: ${yamlString(schema.description)}`,
      ]),
      `        required: [${tool.required.map(yamlString).join(', ')}]`,
    ];
  };
  const resource = (name: keyof typeof AGENT_TOOL_SPECS) => [
    `  ${name}:`,
    `    identifier: ${yamlString(proc(AGENT_TOOL_SPECS[name].procedure))}`,
    '    type: "procedure"',
    '    execution_environment:',
    '      type: "warehouse"',
    `      warehouse: ${yamlString(input.warehouse)}`,
  ];
  const procedureSpec = [
    '# Or, with no MCP server: the two procedures as the agent\'s own tools.',
    'tools:',
    ...toolSpec('find_certified_answers'),
    ...toolSpec('run_certified_answer'),
    'tool_resources:',
    ...resource('find_certified_answers'),
    ...resource('run_certified_answer'),
  ].join('\n');

  const dailyCheck = keepRightTaskSnippet({ appName: input.appName, warehouse: input.warehouse, warehouseChosen: input.warehouseChosen });

  return { grants, schemaGrants, warehouseOption, check, mcpSpec, procedureSpec, instructions: AGENT_INSTRUCTION_LINES, dailyCheck };
}

const TASK_ROLE = '<task_role>';
const TASK_SCHEMA = 'MY_DB.MY_SCHEMA';

/**
 * The optional daily check (item 3, D1): the lines an admin runs to make a task in a database of their own that calls
 * the keep-right check once a day, on days nobody opens ZLens. The task is the customer's: they see it, pay for it
 * and stop it. The app owns no task and asks for no task privilege; these lines are only shown, never run.
 */
export function keepRightTaskSnippet(input: { appName: string; warehouse: string; warehouseChosen: boolean }): string {
  const app = appSqlName(input.appName) ?? input.appName;
  const task = `${TASK_SCHEMA}.ZLENS_KEEP_RIGHT_DAILY`;
  return [
    '-- Optional, by your Snowflake admin: a daily keep-right check on days nobody opens ZLens.',
    '-- The task is yours, in a database and schema of your own: you see it, you pay for its warehouse time, and you',
    `-- stop it. ZLens asks for nothing and runs none of this. Replace ${TASK_ROLE} and ${TASK_SCHEMA}.`,
    '',
    '-- 1. Once: what the role that owns the task needs.',
    `GRANT APPLICATION ROLE ${app}.APP_ADMIN TO ROLE ${TASK_ROLE};`,
    `GRANT EXECUTE TASK ON ACCOUNT TO ROLE ${TASK_ROLE};`,
    `GRANT USAGE ON DATABASE ${TASK_SCHEMA.split('.')[0]} TO ROLE ${TASK_ROLE};`,
    `GRANT USAGE, CREATE TASK ON SCHEMA ${TASK_SCHEMA} TO ROLE ${TASK_ROLE};`,
    ...(input.warehouseChosen
      ? [`GRANT USAGE ON WAREHOUSE ${input.warehouse} TO ROLE ${TASK_ROLE};`]
      : [`-- The app's warehouse, ${input.warehouse}, comes with the app role while the agent tools run on it.`]),
    '',
    '-- 2. As that role: the task, every day at 06:00 UTC, and start it. A run stops after 15 minutes; an answer',
    '-- still running then is not checked that day.',
    `CREATE OR REPLACE TASK ${task}`,
    `  WAREHOUSE = ${input.warehouse}`,
    "  SCHEDULE = 'USING CRON 0 6 * * * UTC'",
    '  USER_TASK_TIMEOUT_MS = 900000',
    "  COMMENT = 'Calls the ZLens keep-right check once a day.'",
    'AS',
    `  CALL ${app}.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'task');`,
    `ALTER TASK ${task} RESUME;`,
    '',
    '-- To pause it, and to start it again:',
    `ALTER TASK ${task} SUSPEND;`,
    `ALTER TASK ${task} RESUME;`,
    '',
    '-- To stop it for good:',
    `DROP TASK ${task};`,
  ].join('\n');
}

/* ------------------------------------------------------------------------------------------------------------------
 * The page
 * ---------------------------------------------------------------------------------------------------------------- */

export interface AgentToolsPage {
  appName: string;
  /** The list as the container keeps it: written since ZLens started, waiting, or failed. */
  list: {
    state: CertifiedAnswersListState;
    /** In the list after the last good write. */
    answers: number;
    offered: number;
    lastWrittenAt?: string;
    error?: string;
    /** The certified answers ZLens has to list now. */
    current: { answers: number; offered: number };
  };
  /**
   * The certified answers not offered, with why. `path` is the saved query, when ZLens knows it; `needsQuestion` marks
   * one with no question, which the page links to the saved query's Example question field.
   */
  notOffered: Array<{ name: string; reason: string; path?: string; needsQuestion?: true }>;
  /** The tools' MCP server, from the app's record. */
  server: { name: string; status: 'created' | 'refused' | 'unknown' | 'unread'; warehouse?: string; error?: string; checkedAt?: string };
  /** The warehouse the tools run on. */
  warehouse: { name: string; chosen: boolean; known: boolean; ownWarehouseGrant?: string };
  /** Table names in the certified SQL that ZLens could not write a grant for. */
  unreadableTables: string[];
  snippets: AgentToolsSnippets;
  exactWordingNote: string;
  /** The certified answers the keep-right check holds now (item 3), when ZLens knows. */
  held?: { count: number; names: string[] };
}

export function agentToolsPage(input: {
  appName: string;
  list: { state: CertifiedAnswersListState; answers: number; offered: number; lastWrittenAt?: string; error?: string };
  /** The certified answers as ZLens lists them now. */
  rows: ReadonlyArray<CertifiedAnswerRow>;
  tools: AgentToolsRecordRead;
  /** The names of the certified answers the keep-right check holds now. */
  held?: ReadonlyArray<string>;
  /** Each certified answer's saved query, by name. */
  paths?: ReadonlyMap<string, string>;
  now?: Date;
}): AgentToolsPage {
  const app = appSqlName(input.appName) ?? input.appName;
  const own = appWarehouse(input.appName) ?? `${app}_WH`;
  const record = input.tools.read === 'ok' ? input.tools.record : null;
  const chosen = record?.chosenWarehouse ? warehouseSqlName(record.chosenWarehouse) : null;
  const warehouse = chosen ?? own;
  const offered = input.rows.filter((row) => row.offered);
  const { schemas, unreadable } = callerGrantTargets(input.rows);
  const tryAnswer = [...offered].sort((left, right) => Number(left.inputs.some((item) => item.required)) - Number(right.inputs.some((item) => item.required)) || left.name.localeCompare(right.name))[0];

  const server: AgentToolsPage['server'] = input.tools.read === 'failed'
    ? { name: `${app}.APP_PUBLIC.ZLENS_TOOLS`, status: 'unread', error: input.tools.error }
    : {
      name: `${app}.APP_PUBLIC.ZLENS_TOOLS`,
      status: record?.serverStatus ?? 'unknown',
      ...(record?.serverStatus === 'created' && record.serverWarehouse ? { warehouse: record.serverWarehouse } : {}),
      ...(record?.serverStatus === 'refused' && record.serverError ? { error: record.serverError } : {}),
      ...(record?.checkedAt ? { checkedAt: record.checkedAt } : {}),
    };

  return {
    appName: input.appName,
    list: {
      state: input.list.state,
      answers: input.list.answers,
      offered: input.list.offered,
      ...(input.list.lastWrittenAt ? { lastWrittenAt: input.list.lastWrittenAt } : {}),
      ...(input.list.error ? { error: input.list.error } : {}),
      current: { answers: input.rows.length, offered: offered.length },
    },
    notOffered: input.rows
      .filter((row) => !row.offered)
      .map((row) => {
        const path = input.paths?.get(row.name);
        return {
          name: row.name,
          reason: row.notOfferedReason ?? 'No reason was recorded.',
          ...(path ? { path } : {}),
          ...(row.notOfferedReason === NO_QUESTION_REASON ? { needsQuestion: true as const } : {}),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name)),
    server,
    warehouse: {
      name: warehouse,
      chosen: Boolean(chosen),
      known: input.tools.read === 'ok',
      ...(!chosen && record?.warehouseGrant ? { ownWarehouseGrant: record.warehouseGrant } : {}),
    },
    unreadableTables: unreadable,
    snippets: agentToolsSnippets({
      appName: input.appName,
      warehouse,
      warehouseChosen: Boolean(chosen),
      schemas,
      ...(tryAnswer ? { tryAnswer } : {}),
      ...(input.now ? { now: input.now } : {}),
    }),
    exactWordingNote: EXACT_WORDING_NOTE,
    ...(input.held ? { held: { count: input.held.length, names: [...input.held].sort((left, right) => left.localeCompare(right)) } } : {}),
  };
}
