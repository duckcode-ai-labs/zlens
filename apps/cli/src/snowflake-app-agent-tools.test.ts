import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import { CERTIFIED_ANSWER_INPUT_LIMITS, CERTIFIED_ANSWER_MAX_BINDS } from './snowflake-certified-answers.js';

/**
 * Certified answers as tools in the customer's agents (the ZLens app for Snowflake only): the two procedures, the MCP
 * server that holds them, and the warehouse they run on, as the app's setup script makes them. All of it runs only in
 * Snowflake, so these tests read the script: who each procedure runs as, what it reads, how inputs are bound (never
 * written into SQL), the caps, the server's spec and grants, a refused server, and the warehouse choice kept through
 * upgrades. Made-up names; nothing reaches Snowflake.
 */
const APP = join(__dirname, '..', '..', '..', 'deploy', 'snowflake-app', 'app');
const setup = readFileSync(join(APP, 'setup.sql'), 'utf8');
const readme = readFileSync(join(APP, 'README.md'), 'utf8');
const architecture = readFileSync(join(APP, '..', 'ARCHITECTURE.md'), 'utf8');

/** One procedure of the setup script: its parameters, what comes before its body, and its body (between its $$). */
function procedure(name: string): { params: string; header: string; body: string } {
  const start = setup.indexOf(`CREATE OR REPLACE PROCEDURE ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const open = setup.indexOf('$$', start);
  const header = setup.slice(start, open);
  const params = header.slice(header.indexOf('(') + 1, header.indexOf(')\n'));
  return { params, header, body: setup.slice(open + 2, setup.indexOf('$$', open + 2)) };
}

/** The code of a body without its -- comments. */
const code = (body: string) => body.split('\n').map((line) => line.replace(/^\s*--.*$/, '')).join('\n');

const find = procedure('app_public.find_certified_answers');
const run = procedure('app_public.run_certified_answer');
const make = procedure('core.make_agent_tools');
const setWarehouse = procedure('app_public.set_agent_tools_warehouse');

/** The MCP server's spec as `make_agent_tools` writes it, for one warehouse. */
function spec(warehouse: string): { tools: Array<{ name: string; identifier: string; type: string; description: string; config: { type: string; warehouse: string; input_schema: { type: string; properties: Record<string, { type: string; description: string }>; required: string[] } } }> } {
  const literal = /\n {2}spec := '([\s\S]*?)';\n/.exec(make.body)?.[1];
  expect(literal).toBeDefined();
  // A SQL string literal: '' is one quote. No backslash and no $$ in it, so nothing else is read differently.
  expect(literal).not.toContain('\\');
  expect(literal).not.toContain('$$');
  return yaml.load(literal!.replace(/''/g, "'").replace(/<WAREHOUSE>/g, warehouse)) as ReturnType<typeof spec>;
}

describe('the agent tools in the setup script', () => {
  it('finds answers with the app\'s own rights from the table: at most 20, no SQL, none offered that cannot run', () => {
    expect(find.params).toBe('asked VARCHAR');
    expect(find.header).toMatch(/RETURNS VARIANT\nLANGUAGE SQL\nEXECUTE AS OWNER\nAS\n$/);
    const body = code(find.body);
    expect(body).toContain('FROM core.certified_answers c,');
    expect(body).toContain('WHERE COALESCE(c.offered, FALSE)');
    // Word overlap, as tested: words of 3 letters or more that are not stop words, at the start of a word.
    expect(body).toContain("LATERAL SPLIT_TO_TABLE(REGEXP_REPLACE(LOWER(:asked), '[^a-z0-9]+', ' '), ' ') w");
    expect(body).toContain('AND LENGTH(w.value) >= 3');
    for (const word of ['the', 'what', 'was', 'were', 'how', 'much', 'last', 'show', 'tell']) expect(body).toMatch(new RegExp(`w\\.value NOT IN \\([^)]*'${word}'`));
    expect(body).toMatch(/CONTAINS\(' ' \|\| REGEXP_REPLACE\(LOWER\(c\.name \|\| ' ' \|\| COALESCE\(c\.question, ''\) \|\| ' '\s+\|\| COALESCE\(c\.description, ''\)\), '\[\^a-z0-9\]\+', ' '\) \|\| ' ', ' ' \|\| w\.value\)/);
    // Each answer: its name, question, description, inputs, version and approver. Never its SQL or its tables.
    const answer = /ANY_VALUE\(OBJECT_CONSTRUCT\(([^)]*)\)\) AS answer/.exec(body)?.[1] ?? '';
    expect([...answer.matchAll(/'(\w+)', c\.\w+/g)].map((match) => match[1])).toEqual(['name', 'question', 'description', 'inputs', 'version', 'approver']);
    expect(body).not.toMatch(/sql_text|binds|tables_read|EXECUTE IMMEDIATE/i);
    // Best first, at most 20, and fewer when they are long, well under the 32 KB an agent reads.
    expect(body).toContain('ARRAY_AGG(m.answer) WITHIN GROUP (ORDER BY m.score DESC, m.name)');
    const caps = /WHERE m\.pos <= (\d+) AND \(m\.pos = 1 OR m\.running_bytes <= (\d+)\);/.exec(body);
    expect(Number(caps?.[1])).toBe(20);
    expect(Number(caps?.[2])).toBeLessThanOrEqual(24 * 1024);
    // Found, or none with the fixed line; a failure says so and calls nothing certified.
    expect(body).toContain("RETURN OBJECT_CONSTRUCT('status', 'none', 'line', 'No certified answer for this question. Answer as usual, and do not call the result certified.');");
    expect(body).toContain("RETURN OBJECT_CONSTRUCT('status', 'found', 'answers', res,");
    expect(body).toMatch(/EXCEPTION\n\s+WHEN OTHER THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'error'/);
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.find_certified_answers(VARCHAR) TO APPLICATION ROLE app_user;');
  });

  it('runs an answer as the person asking, and reads the list only through the app_public view, never core', () => {
    expect(run.params).toBe("answer_name VARCHAR, inputs VARCHAR DEFAULT '{}'");
    expect(run.header).toMatch(/RETURNS VARIANT\nLANGUAGE SQL\nEXECUTE AS RESTRICTED CALLER\nAS\n$/);
    const body = code(run.body);
    expect(body).toContain('FROM app_public.certified_answers a\n     WHERE a.name = :answer_name;');
    expect(body).not.toMatch(/\bcore\./i);
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.run_certified_answer(VARCHAR, VARCHAR) TO APPLICATION ROLE app_user;');
    // Unknown, not offered (with its reason, never run), or unreadable: each says so, with no number.
    expect(body).toMatch(/IF \(ans_txt IS NULL\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'unknown_answer', 'message', 'No certified answer has this name\. Call find_certified_answers first\.'\);/);
    expect(body).toMatch(/IF \(NOT COALESCE\(GET\(ans, 'offered'\)::BOOLEAN, FALSE\) OR GET\(ans, 'sql_text'\) IS NULL\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused', 'message', 'This certified answer is not offered to agents\. '\n\s+\|\| COALESCE\(GET\(ans, 'reason'\)::VARCHAR, ''\)/);
    expect(body.indexOf("'This certified answer is not offered to agents. '")).toBeLessThan(body.indexOf('EXECUTE IMMEDIATE'));
    // The statuses it gives, and no other.
    expect(new Set([...body.matchAll(/'status', '(\w+)'/g)].map((match) => match[1]))).toEqual(new Set(['unknown_answer', 'refused', 'held', 'error', 'no_access', 'certified']));
  });

  it('checks every input before binding: a JSON object, declared names only, each kind\'s form and limits, defaults', () => {
    const body = code(run.body);
    expect(body).toContain("given := TRY_PARSE_JSON(COALESCE(NULLIF(TRIM(inputs), ''), '{}'));");
    expect(body).toMatch(/IF \(given IS NULL OR NOT IS_OBJECT\(given\)\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused', 'message', 'inputs must be a JSON object, for example \{"year": 2024\}, or \{\}\.'\);/);
    // The names it declares, as tested (no lambda in an assignment), and nothing else.
    expect(body).toContain('SELECT COALESCE(ARRAY_AGG(f.value:name), ARRAY_CONSTRUCT()) INTO :names');
    expect(body).not.toContain('TRANSFORM(');
    expect(body).toMatch(/unknown := ARRAY_EXCEPT\(OBJECT_KEYS\(given::OBJECT\), names\);\n\s+IF \(ARRAY_SIZE\(unknown\) > 0\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused', 'message', 'This certified answer has no input named '/);
    // Left out: its default; still missing: refused.
    expect(body).toMatch(/raw := GET\(given, input_name\);\n\s+IF \(raw IS NULL OR IS_NULL_VALUE\(raw\)\) THEN\n\s+raw := GET\(inp, 'default'\);/);
    expect(body).toMatch(/IF \(raw IS NULL OR IS_NULL_VALUE\(raw\)\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused', 'message', 'This certified answer needs the input '/);
    // Only text or a number is read as a value: an object, a list or yes/no is refused by the checks below.
    expect(body).toMatch(/IF \(IS_VARCHAR\(raw\) OR IS_INTEGER\(raw\) OR IS_DECIMAL\(raw\) OR IS_DOUBLE\(raw\)\) THEN\n\s+txt := TRIM\(raw::VARCHAR\);/);
    // Exactly the kinds the list writes: a date as YYYY-MM-DD, a real day, within its limits...
    const kinds = [...body.matchAll(/input_kind = '(\w+)'/g)].map((match) => match[1]);
    expect(new Set(kinds)).toEqual(new Set(Object.keys(CERTIFIED_ANSWER_INPUT_LIMITS)));
    expect(body).toMatch(/IF \(REGEXP_LIKE\(COALESCE\(txt, ''\), '\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}'\)\) THEN\n\s+as_date := TRY_TO_DATE\(txt, 'YYYY-MM-DD'\);/);
    expect(body).toMatch(/IF \(as_date IS NULL OR TO_CHAR\(as_date, 'YYYY-MM-DD'\) <> txt\n\s+OR as_date < TRY_TO_DATE\(GET\(inp, 'min'\)::VARCHAR, 'YYYY-MM-DD'\)\n\s+OR as_date > TRY_TO_DATE\(GET\(inp, 'max'\)::VARCHAR, 'YYYY-MM-DD'\)\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused'/);
    // ...a year or a row count as a whole number within its limits ("2024; DROP ..." is no number)...
    expect(body).toMatch(/whole := TRY_TO_DECIMAL\(txt, 20, 4\);\n\s+IF \(whole IS NULL OR whole <> FLOOR\(whole\)\n\s+OR whole < GET\(inp, 'min'\)::NUMBER OR whole > GET\(inp, 'max'\)::NUMBER\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused'/);
    // ...and any other kind refused. What is bound is the checked value, written again from the date or number.
    expect(body).toMatch(/ELSE\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused', 'message', 'This certified answer has an input this tool cannot pass: '/);
    expect(body).toContain("txt := TO_CHAR(as_date, 'YYYY-MM-DD');");
    expect(body).toContain('txt := TO_VARCHAR(whole::NUMBER);');
    expect(body).toContain('checked := OBJECT_INSERT(checked, input_name, txt::VARIANT, TRUE);');
  });

  it('binds values with USING, one branch per count, and writes only a checked row count into the SQL', () => {
    const body = code(run.body);
    // Text variables for years and dates, one number for the row count.
    for (let place = 1; place <= CERTIFIED_ANSWER_MAX_BINDS; place += 1) {
      expect(body).toMatch(new RegExp(`\\n  s${place} VARCHAR;\\n`));
      expect(body).toContain(`s${place} := GET(vals, ${place - 1})::VARCHAR;`);
    }
    expect(body).not.toMatch(/\n {2}s9 /);
    expect(body).toMatch(/\n {2}row_limit NUMBER;\n/);
    expect(body).toContain(`IF (k > ${CERTIFIED_ANSWER_MAX_BINDS}) THEN`);
    // Each marker's value is the checked one; the row count is kept apart as a number, in one place only, and leaves
    // the bound list.
    expect(body).toMatch(/input_name := GET\(bind_names, p - 1\)::VARCHAR;\n\s+txt := GET\(checked, input_name\)::VARCHAR;/);
    expect(body).toMatch(/IF \(GET\(kinds, input_name\)::VARCHAR = 'row_count'\) THEN\n\s+IF \(r > 0\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused'[^\n]*\n\s+END IF;\n\s+r := p;\n\s+row_limit := TO_NUMBER\(txt\);\n\s+ELSE\n\s+vals := ARRAY_APPEND\(vals, txt::VARIANT\);\n\s+END IF;/);
    // Snowflake takes no bind after LIMIT: the one LIMIT ? place gets the checked whole number, made again from a
    // NUMBER; not exactly one such place is refused. Nothing else from an input is written into the SQL.
    const sqlText = [...body.matchAll(/\bsql_text := ([^;]*);/g)].map((match) => match[1]!);
    expect(sqlText).toEqual([
      "GET(ans, 'sql_text')::VARCHAR",
      "REGEXP_REPLACE(sql_text, 'LIMIT[[:space:]]+[?]', 'LIMIT ' || TO_VARCHAR(row_limit::INTEGER), 1, 0, 'i')",
    ]);
    expect(body).toMatch(/IF \(r > 0\) THEN\n\s+IF \(REGEXP_COUNT\(sql_text, 'LIMIT\[\[:space:\]\]\+\[\?\]', 1, 'i'\) <> 1\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'refused'[^\n]*\n\s+END IF;\n\s+sql_text := REGEXP_REPLACE[^\n]*\n\s+k := k - 1;\n\s+END IF;/);
    // One branch for every count of bound markers, 0 to the most.
    const branches = new Map([...body.matchAll(/WHEN (\d+) THEN rs := \(EXECUTE IMMEDIATE :wrapped(?: USING \(([^)]*)\))?\);/g)].map((match) => [Number(match[1]), match[2] ?? '']));
    const expected = new Map<number, string>();
    for (let count = 0; count <= CERTIFIED_ANSWER_MAX_BINDS; count += 1) {
      expected.set(count, Array.from({ length: count }, (_, index) => `s${index + 1}`).join(', '));
    }
    expect(branches).toEqual(expected);
    expect(body).toContain('CASE (k)');
    // Every statement it runs is the stored SQL, wrapped: no other EXECUTE IMMEDIATE, and none with values in it.
    expect(body.match(/EXECUTE IMMEDIATE/g)).toHaveLength(CERTIFIED_ANSWER_MAX_BINDS + 1);
    expect(body.match(/EXECUTE IMMEDIATE :wrapped(?: USING \(s[1-8](?:, s[1-8])*\))?\);/g)).toHaveLength(CERTIFIED_ANSWER_MAX_BINDS + 1);
    const assignments = [...body.matchAll(/\bwrapped := ([^;]*);/g)].map((match) => match[1]!);
    expect(assignments).toEqual(["'SELECT OBJECT_CONSTRUCT_KEEP_NULL(*) AS answer_row FROM (' || CHR(10) || sql_text || CHR(10) || ') LIMIT 51'"]);
    for (const name of ['txt', 'raw', 'given', 'inputs', 'checked', 'vals', 'row_limit', 'input_name', 'for_inputs', ...Array.from({ length: 8 }, (_, index) => `s${index + 1}`)]) {
      expect(assignments[0]).not.toMatch(new RegExp(`\\b${name}\\b`));
      expect(sqlText[0]).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it('caps the rows at 50 of 51 and the result well under 32 KB, and says when it cut them', () => {
    const body = code(run.body);
    // A line end on each side of the stored SQL: a last line that is a comment ends before the wrapper's ) LIMIT 51.
    expect(body).toContain("FROM (' || CHR(10) || sql_text || CHR(10) || ') LIMIT 51'");
    expect(body).toMatch(/seen := seen \+ 1;\n\s+IF \(seen > 50\) THEN\n\s+cut := 'rows';\n\s+BREAK;/);
    const budget = /budget := (\d+) - OCTET_LENGTH\(TO_JSON\(OBJECT_CONSTRUCT\('answer', answer_name, 'question', GET\(ans, 'question'\),\n\s+'inputs', checked, 'line', line\)\)\);/.exec(body);
    expect(Number(budget?.[1])).toBeLessThanOrEqual(24 * 1024);
    expect(body).toMatch(/row_bytes := OCTET_LENGTH\(TO_JSON\(rec\.answer_row\)\);\n\s+IF \(used_bytes \+ row_bytes > budget\) THEN\n\s+cut := 'size';\n\s+BREAK;/);
    expect(body).toContain("'rows_cut', cut <> ''");
    expect(body).toContain("'Only the first 50 rows are here: the answer has more.'");
    expect(body).toContain("' rows are here, to stay under the 32 KB an agent reads of a tool result.'");
    // A first row too big for any answer gives no number rather than an empty certified answer.
    expect(body).toMatch(/IF \(cut = 'size' AND ARRAY_SIZE\(rows_out\) = 0\) THEN\n\s+RETURN OBJECT_CONSTRUCT\('status', 'error'/);
    // The column names come with the rows.
    expect(body).toContain('cols := OBJECT_KEYS(rec.answer_row::OBJECT);');
    expect(body).toContain("'columns', cols, 'rows', rows_out");
  });

  it('gives the Certified line in the fixed form, and no number when the role cannot read the data', () => {
    const body = code(run.body);
    // "Certified: <name> (v<n>)[, for <input> <value>]. Approved by <approver>, <D Mon YYYY>." The answer's own name
    // (D19), never its example question, which may state another year or N than the inputs used.
    expect(body).toContain("'certified_on', TO_VARCHAR(DAY(a.certified_at)) || ' ' || TO_CHAR(a.certified_at, 'Mon YYYY'),");
    expect(body).toContain("for_inputs := for_inputs || IFF(for_inputs = '', ', for ', ', ') || input_name || ' ' || txt;");
    expect(body).toContain("line := 'Certified: ' || answer_name || ' (v' || COALESCE(GET(ans, 'version')::VARCHAR, '?') || ')'\n    || for_inputs || '. Approved by ' || COALESCE(GET(ans, 'approver')::VARCHAR, '?') || ', '\n    || COALESCE(GET(ans, 'certified_on')::VARCHAR, '?') || '.';");
    expect(body).toContain('WHERE a.name = :answer_name;');
    expect(body.slice(body.indexOf('line := '), body.indexOf('budget := '))).not.toContain("'question'");
    expect(body).toContain("'note', 'Give the user the number and this Certified line word for word.');");
    // A privilege error: no_access, the fixed line, and no rows. A warehouse error is not called a privilege error.
    const handler = body.slice(body.indexOf('WHEN OTHER THEN', body.indexOf('FOR rec IN c DO')));
    expect(handler.indexOf("'%operate on warehouse%'")).toBeLessThan(handler.indexOf("'%insufficient privileges%'"));
    expect(handler).toContain("RETURN OBJECT_CONSTRUCT('status', 'no_access', 'line', 'A certified answer exists, but your role cannot read its data.', 'detail', SQLERRM);");
    for (const returned of handler.slice(0, handler.indexOf('END;')).match(/RETURN OBJECT_CONSTRUCT\([^;]*;/g) ?? []) expect(returned).not.toContain("'rows'");
  });

  it('makes the MCP server with both tools on the tools\' warehouse, input schemas that match, and grants it again', () => {
    const tools = spec('ZLENS_APP_WH').tools;
    expect(tools.map((tool) => [tool.name, tool.identifier, tool.type, tool.config.type, tool.config.warehouse])).toEqual([
      ['find_certified_answers', 'app_public.find_certified_answers', 'GENERIC', 'procedure', 'ZLENS_APP_WH'],
      ['run_certified_answer', 'app_public.run_certified_answer', 'GENERIC', 'procedure', 'ZLENS_APP_WH'],
    ]);
    // Each input schema names the procedure's parameters; those without a default are required.
    for (const [tool, proc] of [[tools[0]!, find], [tools[1]!, run]] as const) {
      const params = proc.params.split(', ').map((param) => ({ name: param.split(' ')[0]!, optional: / DEFAULT /.test(param) }));
      expect(tool.config.input_schema.type).toBe('object');
      expect(Object.keys(tool.config.input_schema.properties)).toEqual(params.map((param) => param.name));
      expect(Object.values(tool.config.input_schema.properties).every((property) => property.type === 'string' && property.description.length > 0)).toBe(true);
      expect(tool.config.input_schema.required).toEqual(params.filter((param) => !param.optional).map((param) => param.name));
    }
    // Written for the agent's model: call find first for a number; give the Certified line word for word.
    expect(tools[0]!.description).toContain('Call this first for any question that asks for a number');
    expect(tools[0]!.description).toContain('do not call the result certified');
    expect(tools[1]!.description).toContain('Give the user the number and the Certified line word for word.');
    // The examples it gives the agent are JSON the run tool takes.
    for (const example of tools[1]!.config.input_schema.properties.inputs!.description.match(/\{[^{}]*\}/g) ?? []) expect(() => JSON.parse(example)).not.toThrow();
    // Its warehouse name is the app's, so it is made with EXECUTE IMMEDIATE; $$ is written as REPEAT('$', 2), so it
    // cannot end the procedure's own body. Replacing it drops its grants: USAGE is granted again right after.
    const body = code(make.body);
    expect(body).toContain("dollars VARCHAR DEFAULT REPEAT('$', 2);");
    expect(body).toMatch(/stmt := 'CREATE OR REPLACE MCP SERVER app_public\.zlens_tools FROM SPECIFICATION ' \|\| dollars \|\| REPLACE\(spec, '<WAREHOUSE>', wh\) \|\| dollars;\n\s+EXECUTE IMMEDIATE :stmt;\n\s+EXECUTE IMMEDIATE 'GRANT USAGE ON MCP SERVER app_public\.zlens_tools TO APPLICATION ROLE app_user';/);
    // A name that cannot sit in the spec is not written into it.
    expect(body).toMatch(/IF \(NOT REGEXP_LIKE\(wh, '\[A-Z_\]\[A-Z0-9_\$\]\*'\) OR CONTAINS\(wh, dollars\)\) THEN\n\s+made := 'refused';/);
    // The one MCP server the script makes is this one, in this procedure.
    expect(setup.match(/MCP SERVER/g)).toHaveLength(2);
    expect(setup.indexOf('MCP SERVER')).toBeGreaterThan(setup.indexOf('CREATE OR REPLACE PROCEDURE core.make_agent_tools()'));
  });

  it('catches a refused server, records it for the page, and lets install and upgrade carry on', () => {
    const body = code(make.body);
    // The server and its grant in one block: anything Snowflake refuses there is recorded as refused, with its words.
    expect(body).toMatch(/EXECUTE IMMEDIATE 'GRANT USAGE ON MCP SERVER[^\n]*\n\s+END IF;\n\s+EXCEPTION\n\s+WHEN OTHER THEN\n\s+made := 'refused';\n\s+why := SQLERRM;\n\s+END;/);
    expect(body).toMatch(/MERGE INTO core\.agent_tools t\n\s+USING \(SELECT 1 AS id\) s ON t\.id = s\.id\n\s+WHEN MATCHED THEN UPDATE SET server_status = :made, server_error = :why,\n\s+server_warehouse = IFF\(:made = 'created', :wh, t\.server_warehouse\), warehouse_grant = :wh_grant,/);
    // Recording is best effort too, and the procedure returns created or refused.
    expect(body).toMatch(/VALUES \(1, :made, :why, IFF\(:made = 'created', :wh, NULL\), :wh_grant, CURRENT_TIMESTAMP\(\)\);\n\s+EXCEPTION\n\s+WHEN OTHER THEN\n\s+NULL;\n\s+END;\n\s+RETURN made;\n/);
    expect(body).toMatch(/made VARCHAR DEFAULT 'created';/);
    // Setup calls it once both procedures and the table exist, inside a block that catches anything left.
    const call = setup.indexOf('EXECUTE IMMEDIATE $$\nDECLARE\n  why VARCHAR;\nBEGIN\n  CALL core.make_agent_tools();');
    expect(call).toBeGreaterThan(-1);
    for (const before of ['CREATE TABLE IF NOT EXISTS core.agent_tools', 'CREATE OR REPLACE PROCEDURE app_public.find_certified_answers(', 'CREATE OR REPLACE PROCEDURE app_public.run_certified_answer(', 'CREATE OR REPLACE PROCEDURE core.make_agent_tools(', 'GRANT USAGE ON PROCEDURE app_public.run_certified_answer']) {
      expect(setup.indexOf(before), before).toBeLessThan(call);
    }
    const block = setup.slice(call, setup.indexOf('$$;', call + 20));
    expect(block).toMatch(/EXCEPTION\n\s+WHEN OTHER THEN\n\s+why := SQLERRM;\n\s+BEGIN\n\s+MERGE INTO core\.agent_tools t[\s\S]*server_status = 'refused', server_error = :why[\s\S]*EXCEPTION\n\s+WHEN OTHER THEN\n\s+NULL;\n\s+END;\n\s+RETURN /);
    // The record has the server's state and the warehouse; nobody is granted it.
    expect(setup).toMatch(/CREATE TABLE IF NOT EXISTS core\.agent_tools \(\s+id NUMBER,\s+chosen_warehouse VARCHAR,\s+chosen_at TIMESTAMP_TZ,\s+server_status VARCHAR,\s+server_warehouse VARCHAR,\s+server_error VARCHAR,\s+warehouse_grant VARCHAR,\s+checked_at TIMESTAMP_TZ\s+\);/);
    expect(setup).not.toMatch(/ON (TABLE|VIEW) [a-z_.]*agent_tools/i);
  });

  it('runs on the app\'s own warehouse, granted to app_user, unless an admin picks another; the choice outlives upgrades', () => {
    const body = code(make.body);
    // The same name ensure_zlens gives the app's warehouse.
    expect(procedure('core.ensure_zlens').body).toContain("wh := app || '_WH';");
    expect(body).toContain("app_wh := UPPER(CURRENT_DATABASE() || '_WH');");
    expect(body).toContain('SELECT ANY_VALUE(chosen_warehouse) INTO :chosen FROM core.agent_tools WHERE id = 1;');
    expect(body).toContain("wh := UPPER(COALESCE(NULLIF(TRIM(chosen), ''), app_wh));");
    expect(body).toMatch(/IF \(wh = app_wh\) THEN\n\s+BEGIN\n\s+EXECUTE IMMEDIATE 'GRANT USAGE ON WAREHOUSE ' \|\| :app_wh \|\| ' TO APPLICATION ROLE app_user';\n\s+wh_grant := 'granted';/);
    // Another warehouse: the grant is taken back only once the server is made with it, so a refused server keeps working.
    expect(body).toMatch(/IF \(wh <> app_wh AND made = 'created'\) THEN\n\s+BEGIN\n\s+EXECUTE IMMEDIATE 'REVOKE USAGE ON WAREHOUSE ' \|\| :app_wh \|\| ' FROM APPLICATION ROLE app_user';/);
    expect(body.indexOf('REVOKE USAGE')).toBeGreaterThan(body.indexOf('CREATE OR REPLACE MCP SERVER'));
    // Kept through upgrades: created only when missing, never replaced, emptied or dropped.
    expect(setup).not.toMatch(/CREATE OR REPLACE TABLE core\.agent_tools|(DROP TABLE|TRUNCATE TABLE|TRUNCATE|DELETE FROM)\s+(IF EXISTS\s+)?core\.agent_tools/i);
    // An admin's procedure keeps the choice there and makes the server again at once; only app_admin may call it.
    expect(setWarehouse.params).toBe('warehouse_name VARCHAR');
    const set = code(setWarehouse.body);
    expect(set).toContain("wh := UPPER(TRIM(COALESCE(warehouse_name, '')));");
    expect(set).toMatch(/IF \(wh <> '' AND NOT REGEXP_LIKE\(wh, '\[A-Z_\]\[A-Z0-9_\]\{0,254\}'\)\) THEN\n\s+RETURN 'Not a warehouse name: '/);
    expect(set).toMatch(/MERGE INTO core\.agent_tools t\n\s+USING \(SELECT 1 AS id\) s ON t\.id = s\.id\n\s+WHEN MATCHED THEN UPDATE SET chosen_warehouse = NULLIF\(:wh, ''\), chosen_at = CURRENT_TIMESTAMP\(\)/);
    expect(set.indexOf('CALL core.make_agent_tools();')).toBeGreaterThan(set.indexOf('MERGE INTO core.agent_tools'));
    expect(set).toContain('GRANT CALLER USAGE ON WAREHOUSE');
    // D20: the move took back app_user's use of the app's own warehouse, so the answer says where to call from to go
    // back. Only a move to another warehouse says it.
    const moved = /IF \(made = 'created'\) THEN\n\s+RETURN ([^;]*;[^;]*);\n/.exec(set)?.[1] ?? '';
    expect(moved).toContain("|| ' To move back later, run set_agent_tools_warehouse('''') while using a warehouse of your own, not ' || app_wh || '.'");
    expect(set.match(/To move back later/g)).toHaveLength(1);
    expect(setup).toContain('GRANT USAGE ON PROCEDURE app_public.set_agent_tools_warehouse(VARCHAR) TO APPLICATION ROLE app_admin;');
    expect(setup).not.toMatch(/ON PROCEDURE app_public\.set_agent_tools_warehouse\(VARCHAR\) TO APPLICATION ROLE app_user/);
    expect(setup).not.toMatch(/ON PROCEDURE core\.make_agent_tools/);
  });

  it('documents the tools, the server, the warehouse and a blocked server in the readme and the architecture page', () => {
    const section = readme.slice(readme.indexOf('### Certified answers in your agents'), readme.indexOf('### What it costs to run'));
    expect(section).toContain('`ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS`');
    expect(section).toMatch(/```sql\nCALL ZLENS_APP\.app_public\.find_certified_answers\('[^']+'\);\nCALL ZLENS_APP\.app_public\.run_certified_answer\('[^']+', '\{"year": \d{4}\}'\);\n```/);
    expect(section).toMatch(/```sql\nGRANT CALLER USAGE ON WAREHOUSE MY_WH TO APPLICATION ZLENS_APP;\nCALL ZLENS_APP\.app_public\.set_agent_tools_warehouse\('MY_WH'\);\n```/);
    expect(section).toContain('Certified: Net sales by channel (v2), for year 2024. Approved by Finance lead, 10 Dec 2026.');
    expect(section).toContain('It names the answer, not its');
    expect(section).toContain("CALL ZLENS_APP.app_public.run_certified_answer('Net sales by channel', '{\"year\": 2024}');");
    expect(section).toContain("run\n`set_agent_tools_warehouse('')` while using a warehouse of your own, not `ZLENS_APP_WH`");
    expect(section).toContain('restricted caller');
    expect(section).toContain('feature policy');
    expect(readme.slice(readme.indexOf('## Privileges'), readme.indexOf('## What ZLens reaches'))).toContain('one MCP server');
    expect(architecture).toContain('`run_certified_answer`');
    expect(architecture).toContain('EXECUTE AS RESTRICTED CALLER');
    expect(architecture).toContain('`app_public.zlens_tools`');
    expect(architecture).toContain('`core.agent_tools`');
  });
});
