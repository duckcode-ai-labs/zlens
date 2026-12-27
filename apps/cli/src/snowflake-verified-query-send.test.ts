import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildVerifiedQueryEntry,
  certifiedDay,
  certifiedQuestionOf,
  checkSentYaml,
  editVerifiedQueriesYaml,
  prepareSendBack,
  readSemanticViewYamlSql,
  readSendBackRecord,
  rememberDeployment,
  scriptStringLiteral,
  SEND_BACK_RECORD_PATH,
  sendBackGitSnippet,
  sendBackScript,
  sha256Hex,
  verifiedQueryCertifiedLine,
  verifiedQueryEntryName,
  verifiedQuerySqlWithLine,
  type SendBackAnswer,
  type SendBackEntry,
} from './snowflake-verified-query-send.js';
import type { VerifiedQueryResult } from './snowflake-verified-queries.js';

/**
 * Sending a certified answer back to a semantic view (the ZLens app for Snowflake): the entry, the view's YAML with
 * the entry added, replaced or removed and nothing else changed, the script the view's owner runs, the Git snippet,
 * and the record. Nothing here runs against Snowflake. The YAML has the shape Snowflake's
 * `SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW` returns, with made-up names.
 */
const VIEW = { database: 'DEMO_DB', schema: 'ERP', name: 'SALES_SV' };
const VIEW_YAML = `name: SALES_SV
description: 'Sales lines: one row per line'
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
    data_type: VARCHAR(8)
    access_modifier: public_access
  time_dimensions:
  - name: ORDER_DATE
    expr: ORDER_DATE
    data_type: DATE
    access_modifier: public_access
  facts:
  - name: LINE_NET_SALES
    expr: NET_SALES
    data_type: NUMBER(38,6)
    access_modifier: public_access
  metrics:
  - name: TOTAL_NET_SALES
    expr: SUM(lines.line_net_sales)
    access_modifier: public_access
tags:
- name:
    database: DEMO_DB
    schema: ERP
    tag: TEAM_TAG
  value: keep
module_custom_instructions:
  sql_generation: Round money to 2 decimal places.
verified_queries:
- name: THEIR_ONLINE_ORDERS
  sql: SELECT COUNT(*) AS orders FROM __lines WHERE channel = 'Online'
  question: How many online orders were there?
  verified_at: 1765000000
  use_as_onboarding_question: false
- name: ZLENS_OLD_ANSWER
  question: An answer sent earlier?
  sql: SELECT 1 AS one
  verified_at: 1765000001
  verified_by: Someone via ZLens, Certified v1
`;

const ENTRY: SendBackEntry = {
  name: 'ZLENS_NET_SALES_Q1',
  question: 'What was net sales in Q1 2025?',
  sql: "SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'",
  verified_at: 1796912652,
  verified_by: 'Dana Lee via ZLens, Certified v3',
};

/** Reads a Snowflake single-quoted literal back: `''`, `\\` and `\xhh` as Snowflake reads them. */
function decodeLiteral(literal: string): string {
  expect(literal.startsWith("'") && literal.endsWith("'")).toBe(true);
  const body = literal.slice(1, -1);
  let out = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === "'") {
      expect(body[index + 1]).toBe("'");
      out += "'";
      index += 1;
    } else if (char === '\\') {
      const next = body[index + 1];
      if (next === '\\') { out += '\\'; index += 1; } else if (next === 'x') { out += String.fromCharCode(parseInt(body.slice(index + 2, index + 4), 16)); index += 3; } else throw new Error(`unexpected escape \\${next}`);
    } else out += char;
  }
  return out;
}

describe('the entry', () => {
  it('is named ZLENS_ and the saved query\'s name, with the question word for word and who approved it', () => {
    expect(verifiedQueryEntryName('net_sales q1-2025')).toBe('ZLENS_NET_SALES_Q1_2025');
    expect(verifiedQueryEntryName('***')).toBe('ZLENS_ANSWER');
    const answer: SendBackAnswer = { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', question: 'What was net sales in Q1 2025?', sql: 'SELECT 1', version: 3, certifiedAt: '2026-12-10T09:04:12.000Z', approver: 'Dana Lee' };
    expect(buildVerifiedQueryEntry(answer, ENTRY.sql)).toEqual({ ...ENTRY, verified_at: 1796893452 });
    // Fields in the view's order, and never use_as_onboarding_question.
    expect(Object.keys(buildVerifiedQueryEntry(answer, 'SELECT 1'))).toEqual(['name', 'question', 'sql', 'verified_at', 'verified_by']);
  });

  it('carries the Certified line in the run tool\'s words: the answer\'s name, version, approver and day (UTC)', () => {
    const answer: SendBackAnswer = { path: 'blocks/q.dql', name: 'Top customers by net sales', question: 'Who were the top 10 customers by net sales in 2024?', sql: 'SELECT 1', version: 2, certifiedAt: '2026-12-11T16:58:14.872Z', approver: 'DATA_LEAD' };
    expect(verifiedQueryCertifiedLine(answer)).toBe('Certified: Top customers by net sales (v2). Approved by DATA_LEAD, 11 Dec 2026.');
    // The day as Snowflake's DAY and TO_CHAR 'Mon YYYY' give it in UTC: no leading zero.
    expect(certifiedDay('2026-12-01T23:59:59.000Z')).toBe('1 Dec 2026');
    expect(certifiedDay('2027-01-01T00:30:00.000+02:00')).toBe('31 Dec 2026');
    expect(certifiedDay('not a time')).toBeUndefined();
    expect(verifiedQueryCertifiedLine({ ...answer, approver: '  Dana\n Lee ', certifiedAt: 'never' })).toBe('Certified: Top customers by net sales (v2). Approved by Dana Lee, ?.');
  });

  it('puts the line at the end of the outer SELECT list, or sends the SQL as it is and says why', () => {
    const answer: SendBackAnswer = { path: 'blocks/q.dql', name: "Bob's net sales", question: 'What were Bob\'s net sales?', sql: 'SELECT 1', version: 3, certifiedAt: '2026-12-10T09:04:12.000Z', approver: "Dana O'Neil" };
    const line = "Certified: Bob's net sales (v3). Approved by Dana O'Neil, 10 Dec 2026.";
    // A quote in the name or the approver: doubled in the SQL string.
    expect(verifiedQuerySqlWithLine(answer, 'SELECT SUM(line_net_sales) AS net_sales FROM __lines')).toEqual({
      sql: "SELECT SUM(line_net_sales) AS net_sales, 'Certified: Bob''s net sales (v3). Approved by Dana O''Neil, 10 Dec 2026.' AS certified FROM __lines",
      line,
    });
    // The fallback: the SQL as it is, with the line it would have carried and the reason.
    expect(verifiedQuerySqlWithLine(answer, 'SELECT CHANNEL FROM __lines UNION ALL SELECT CHANNEL FROM __lines')).toEqual({
      sql: 'SELECT CHANNEL FROM __lines UNION ALL SELECT CHANNEL FROM __lines',
      line,
      leftOut: 'it combines queries with UNION, INTERSECT or EXCEPT',
    });
  });

  it('keeps a quote and a backslash in the line right through the YAML entry, the DDL clause and the script', () => {
    const answer: SendBackAnswer = { path: 'blocks/q.dql', name: "Bob's \\ sales: #1", question: 'Q?', sql: 'SELECT 1', version: 1, certifiedAt: '2026-12-10T09:04:12.000Z', approver: 'Dana' };
    const { sql } = verifiedQuerySqlWithLine(answer, 'SELECT SUM(line_net_sales) AS net_sales FROM __lines');
    expect(sql).toBe("SELECT SUM(line_net_sales) AS net_sales, 'Certified: Bob''s \\\\ sales: #1 (v1). Approved by Dana, 10 Dec 2026.' AS certified FROM __lines");
    const entry = buildVerifiedQueryEntry(answer, sql);
    // The YAML entry reads back as the same SQL.
    expect((loadYaml(sendBackGitSnippet(entry).entryYaml) as SendBackEntry[])[0]!.sql).toBe(sql);
    // The DDL clause holds the SQL as a string: each quote and backslash doubled once more.
    expect(sendBackGitSnippet(entry).ddl).toContain(`    SQL '${sql.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
    expect(decodeLiteral(sendBackGitSnippet(entry).ddl.split('\n').find((row) => row.startsWith('    SQL '))!.slice('    SQL '.length))).toBe(sql);
    // The script's YAML literal reads back as YAML that holds the same SQL.
    const edited = editVerifiedQueriesYaml(VIEW_YAML, { kind: 'put', entry });
    const script = sendBackScript({ view: VIEW, readYamlSha256: 'a'.repeat(64), yaml: (edited as { yaml: string }).yaml, action: 'add', entryName: entry.name, answer: { name: answer.name, version: 1 }, preparedAt: '2026-12-10T10:00:00.000Z' });
    const literal = /SYSTEM\$CREATE_SEMANTIC_VIEW_FROM_YAML\('[^']*', ('(?:[^']|'')*'), FALSE, TRUE\)/.exec(script)![1]!;
    const sent = loadYaml(decodeLiteral(literal)) as { verified_queries: SendBackEntry[] };
    expect(sent.verified_queries.find((item) => item.name === entry.name)!.sql).toBe(sql);
  });
});

describe('the view\'s YAML, edited', () => {
  const tagLines = `tags:
- name:
    database: DEMO_DB
    schema: ERP
    tag: TEAM_TAG
  value: keep
`;

  it('adds the entry after the others, leaves the tags out and keeps every other line as read', () => {
    const edited = editVerifiedQueriesYaml(VIEW_YAML, { kind: 'put', entry: ENTRY });
    expect(edited).toEqual({
      action: 'add',
      yaml: `${VIEW_YAML.replace(tagLines, '')}- name: ZLENS_NET_SALES_Q1
  question: What was net sales in Q1 2025?
  sql: SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'
  verified_at: 1796912652
  verified_by: Dana Lee via ZLens, Certified v3
`,
    });
    expect(checkSentYaml(VIEW_YAML, (edited as { yaml: string }).yaml, { kind: 'put', entry: ENTRY })).toEqual({ ok: true });
  });

  it('replaces the entry of that name, in any case, in its place', () => {
    const entry = { ...ENTRY, name: 'ZLENS_OLD_ANSWER' };
    const edited = editVerifiedQueriesYaml(VIEW_YAML.replace('ZLENS_OLD_ANSWER', 'zlens_old_answer'), { kind: 'put', entry });
    expect('yaml' in edited && edited.action).toBe('replace');
    const yaml = (edited as { yaml: string }).yaml;
    expect(yaml).not.toContain('An answer sent earlier?');
    expect(yaml.endsWith(`- name: ZLENS_OLD_ANSWER
  question: What was net sales in Q1 2025?
  sql: SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'
  verified_at: 1796912652
  verified_by: Dana Lee via ZLens, Certified v3
`)).toBe(true);
    expect(checkSentYaml(VIEW_YAML, yaml, { kind: 'put', entry })).toEqual({ ok: true });
  });

  it('removes the entry of an answer that is no longer certified, and the key with the last one', () => {
    const edited = editVerifiedQueriesYaml(VIEW_YAML, { kind: 'remove', name: 'ZLENS_OLD_ANSWER' });
    expect(edited).toEqual({
      action: 'remove',
      yaml: VIEW_YAML.replace(tagLines, '').replace(/- name: ZLENS_OLD_ANSWER[\s\S]*$/, ''),
    });
    expect(checkSentYaml(VIEW_YAML, (edited as { yaml: string }).yaml, { kind: 'remove', name: 'ZLENS_OLD_ANSWER' })).toEqual({ ok: true });

    const onlyOurs = VIEW_YAML.replace(/- name: THEIR_ONLINE_ORDERS[\s\S]*?(?=- name: ZLENS_OLD_ANSWER)/, '');
    const removed = editVerifiedQueriesYaml(onlyOurs, { kind: 'remove', name: 'ZLENS_OLD_ANSWER' });
    expect((removed as { yaml: string }).yaml).toBe(onlyOurs.replace(tagLines, '').replace(/verified_queries:[\s\S]*$/, ''));
    expect(editVerifiedQueriesYaml(VIEW_YAML, { kind: 'remove', name: 'ZLENS_NOT_THERE' })).toEqual({ refused: 'ZLENS_NOT_THERE is not in the view: there is nothing to remove' });
  });

  it('starts the list when the view has none, in the view\'s own list style', () => {
    const none = VIEW_YAML.replace(/verified_queries:[\s\S]*$/, '');
    const edited = editVerifiedQueriesYaml(none, { kind: 'put', entry: ENTRY });
    expect((edited as { yaml: string }).yaml.endsWith('sql_generation: Round money to 2 decimal places.\nverified_queries:\n- name: ZLENS_NET_SALES_Q1\n  question: What was net sales in Q1 2025?\n  sql: SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= \'2025-01-01\' AND ORDER_DATE < \'2025-04-01\'\n  verified_at: 1796912652\n  verified_by: Dana Lee via ZLens, Certified v3\n')).toBe(true);
    // Items written further in than their key keep that indent.
    const indented = `name: V\ntables:\n  - name: T\n    base_table: {database: D, schema: S, table: T}\nverified_queries:\n  - name: THEIRS\n    sql: SELECT 1\n    question: One?\n`;
    expect((editVerifiedQueriesYaml(indented, { kind: 'put', entry: { ...ENTRY, sql: 'SELECT 2' } }) as { yaml: string }).yaml)
      .toBe(`${indented}  - name: ZLENS_NET_SALES_Q1\n    question: What was net sales in Q1 2025?\n    sql: SELECT 2\n    verified_at: 1796912652\n    verified_by: Dana Lee via ZLens, Certified v3\n`);
  });

  it('refuses YAML it cannot edit with certainty', () => {
    expect(editVerifiedQueriesYaml('name: V\nverified_queries: [{name: A, sql: SELECT 1}]\n', { kind: 'put', entry: ENTRY }))
      .toEqual({ refused: 'ZLens cannot edit the view\'s YAML with certainty (verified_queries is written in one line)' });
    expect(editVerifiedQueriesYaml('- a\n', { kind: 'put', entry: ENTRY })).toEqual({ refused: 'ZLens cannot edit the view\'s YAML with certainty (it is not a mapping)' });
  });

  it('the safety rule: tags left out and the ZLens entries changed as asked, nothing else', () => {
    const edited = (editVerifiedQueriesYaml(VIEW_YAML, { kind: 'put', entry: ENTRY }) as { yaml: string }).yaml;
    expect(checkSentYaml(VIEW_YAML, edited.replace('expr: NET_SALES', 'expr: NET_SALES * 2'), { kind: 'put', entry: ENTRY }))
      .toEqual({ refused: 'the YAML to send would change tables[0].facts[0].expr, which is not a ZLens entry' });
    expect(checkSentYaml(VIEW_YAML, edited.replace("channel = 'Online'", "channel = 'Store'"), { kind: 'put', entry: ENTRY }))
      .toEqual({ refused: 'the YAML to send would change verified_queries[0].sql, which is not a ZLens entry' });
    expect(checkSentYaml(VIEW_YAML, `${edited}${tagLines}`, { kind: 'put', entry: ENTRY }))
      .toEqual({ refused: 'the YAML to send still holds tags, which Snowflake refuses here' });
    expect(checkSentYaml(VIEW_YAML, edited.replace('An answer sent earlier?', 'Changed?'), { kind: 'put', entry: ENTRY }))
      .toEqual({ refused: 'the YAML to send would change the ZLens entries other than as asked (verified_queries[0].question)' });
    expect(checkSentYaml(VIEW_YAML, edited, { kind: 'put', entry: { ...ENTRY, verified_at: 1 } }))
      .toEqual({ refused: 'the YAML to send would change the ZLens entries other than as asked (verified_queries[1].verified_at)' });
  });
});

describe('the script', () => {
  it('keeps quotes, backslashes and $$ inside the YAML literal, and the YAML reads back as sent', () => {
    const tricky: SendBackEntry = {
      ...ENTRY,
      question: "What did O'Brien's stores sell?",
      sql: "SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE channel <> 'a\\b' AND channel <> '$$' AND channel <> 'it''s $$$'",
    };
    const yaml = (editVerifiedQueriesYaml(VIEW_YAML, { kind: 'put', entry: tricky }) as { yaml: string }).yaml;
    const script = sendBackScript({ view: VIEW, readYamlSha256: sha256Hex(VIEW_YAML), yaml, action: 'add', entryName: tricky.name, answer: { name: 'net_sales_q1', version: 3 }, preparedAt: '2026-12-10T10:00:00.000Z' });
    const body = script.slice(script.indexOf('EXECUTE IMMEDIATE $$') + 'EXECUTE IMMEDIATE $$'.length, script.lastIndexOf('$$;'));
    expect(body).not.toContain('$$');
    const call = /CALL SYSTEM\$CREATE_SEMANTIC_VIEW_FROM_YAML\('DEMO_DB\.ERP', ('(?:[^']|'')*'), FALSE, TRUE\);/.exec(body);
    expect(call).not.toBeNull();
    const sent = decodeLiteral(call![1]!);
    expect(sent).toBe(yaml);
    const entry = (loadYaml(sent) as { verified_queries: SendBackEntry[] }).verified_queries.at(-1);
    expect(entry).toEqual(tricky);
    expect(scriptStringLiteral("a'b\\c$$d$$$e$")).toBe("'a''b\\\\c\\x24$d\\x24\\x24$e$'");
    expect(decodeLiteral(scriptStringLiteral("a'b\\c$$d$$$e$"))).toBe("a'b\\c$$d$$$e$");
  });

  it('says why in a removal script for an answer the keep-right check holds (the app for Snowflake), and not otherwise', () => {
    const yaml = 'name: SALES_SV\n';
    const held = sendBackScript({ view: VIEW, readYamlSha256: 'ab12', yaml, action: 'remove', entryName: 'ZLENS_X', answer: { name: 'x', heldReason: 'Column AMOUNT in SALES is now text.' }, preparedAt: '2026-12-14T10:00:00.000Z' });
    expect(held).toContain('-- What it does: removes verified query ZLENS_X (the answer "x" is held: Column AMOUNT in SALES is now text). Nothing else in the view changes.');
    const withdrawn = sendBackScript({ view: VIEW, readYamlSha256: 'ab12', yaml, action: 'remove', entryName: 'ZLENS_X', answer: { name: 'x' }, preparedAt: '2026-12-14T10:00:00.000Z' });
    expect(withdrawn).toContain('-- What it does: removes verified query ZLENS_X (the answer "x" is no longer certified). Nothing else in the view changes.');
  });

  it('a removal script says the CA extension stays in the view after it (run 27, item 2); an add script does not', () => {
    const stays = '-- Removing the entry leaves that CA extension in the view, so the view is not exactly as it was before the first ZLens script. That is expected.';
    const removal = sendBackScript({ view: VIEW, readYamlSha256: 'ab12', yaml: 'name: SALES_SV\n', action: 'remove', entryName: 'ZLENS_X', answer: { name: 'x', stillCertified: true }, preparedAt: '2026-12-16T09:39:00.000Z' });
    const header = removal.slice(0, removal.indexOf('EXECUTE IMMEDIATE $$')).split('\n');
    // Right after the line that says Snowflake adds it, in the header the worksheet shows first.
    const added = header.indexOf('-- The first time a view is applied from YAML, Snowflake adds a CA extension to it (DESC SEMANTIC VIEW shows it). That is expected.');
    expect(added).toBeGreaterThan(0);
    expect(header[added + 1]).toBe(stays);
    expect(stays).not.toMatch(/[\u2014\u2013]/);
    const add = sendBackScript({ view: VIEW, readYamlSha256: 'ab12', yaml: 'name: SALES_SV\n', action: 'add', entryName: 'ZLENS_X', answer: { name: 'x', version: 1 }, preparedAt: '2026-12-16T09:39:00.000Z' });
    expect(add).not.toContain('Removing the entry');
  });

  it('checks the view is the one ZLens read, then applies it, in one block a worksheet runs', () => {
    const yaml = "name: SALES_SV\nverified_queries:\n- name: ZLENS_X\n  question: It's $$1?\n  sql: SELECT 'a\\b' AS x\n";
    const script = sendBackScript({
      view: VIEW,
      readYamlSha256: 'ab12',
      yaml,
      action: 'add',
      entryName: 'ZLENS_X',
      answer: { name: 'x', version: 2 },
      preparedAt: '2026-12-10T10:00:00.000Z',
      preparedBy: 'JSMITH',
    });
    expect(script).toBe(`-- ZLens: send certified answers to the semantic view DEMO_DB.ERP.SALES_SV
-- Prepared 2026-12-10T10:00:00.000Z by JSMITH. ZLens did not run it and never changes the view itself.
-- What it does: adds verified query ZLENS_X (the certified answer "x", Certified v2). Nothing else in the view changes.
-- The view's tags are left out of the YAML because Snowflake refuses them here; the tags themselves stay as they are.
-- The first time a view is applied from YAML, Snowflake adds a CA extension to it (DESC SEMANTIC VIEW shows it). That is expected.
-- Run it as a role that owns the view. If the view changed after ZLens read it, the script stops and changes nothing.
EXECUTE IMMEDIATE $$
DECLARE
  read_hash VARCHAR;
  view_changed EXCEPTION (-20001, 'ZLens: the view changed after ZLens read it, so nothing was applied. Prepare the script again in ZLens.');
BEGIN
  SELECT SHA2(SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW('"DEMO_DB"."ERP"."SALES_SV"'), 256) INTO :read_hash;
  IF (read_hash IS NULL OR read_hash <> 'ab12') THEN
    RAISE view_changed;
  END IF;
  CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_YAML('DEMO_DB.ERP', 'name: SALES_SV
verified_queries:
- name: ZLENS_X
  question: It''s \\x24$1?
  sql: SELECT ''a\\\\b'' AS x
', FALSE, TRUE);
  RETURN 'ZLens: added ZLENS_X in DEMO_DB.ERP.SALES_SV.';
END;
$$;
`);
  });

  it('reads the view with the statement the import uses', () => {
    expect(readSemanticViewYamlSql({ database: 'DEMO_DB', schema: 'ERP', name: "O'Brien SV" }))
      .toBe(`SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW('"DEMO_DB"."ERP"."O''Brien SV"') AS VIEW_YAML`);
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('the Git snippet', () => {
  it('is the YAML entry, and the same entry as a DDL clause without VERIFIED_BY, said beside it', () => {
    const snippet = sendBackGitSnippet({ ...ENTRY, question: "What did O'Brien sell?" });
    expect(snippet.entryYaml).toBe(`- name: ZLENS_NET_SALES_Q1
  question: What did O'Brien sell?
  sql: SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'
  verified_at: 1796912652
  verified_by: Dana Lee via ZLens, Certified v3
`);
    expect(snippet.ddl).toBe(`AI_VERIFIED_QUERIES (
  ZLENS_NET_SALES_Q1 AS (
    QUESTION 'What did O''Brien sell?'
    VERIFIED_AT 1796912652
    SQL 'SELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= ''2025-01-01'' AND ORDER_DATE < ''2025-04-01'''
  )
)`);
    expect(snippet.ddlNote).toContain("VERIFIED_BY is left out of the DDL: there it takes the form '(<purpose> = <contact>)', not a name.");
    expect(snippet.fileName).toBe('zlens_net_sales_q1.yaml');
  });
});

describe('prepareSendBack', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });
  const answer: SendBackAnswer = {
    path: 'blocks/net_sales_q1.dql',
    name: 'net_sales_q1',
    question: 'What was net sales in Q1 2025?',
    sql: "SELECT SUM(NET_SALES) AS net_sales FROM DEMO_DB.ERP.SALE_LINES WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'",
    version: 3,
    certifiedAt: '2026-12-10T09:04:12.000Z',
    approver: 'Dana Lee',
  };
  const runs = (view: VerifiedQueryResult, certified: VerifiedQueryResult) => {
    const ran: string[] = [];
    return {
      ran,
      run: async (sql: string) => {
        ran.push(sql);
        return sql.startsWith('WITH __lines') ? view : certified;
      },
    };
  };
  const value = (n: number): VerifiedQueryResult => ({ columns: ['NET_SALES'], rows: [{ NET_SALES: n }] });

  it('maps, tests, writes the script and records the send', async () => {
    root = mkdtempSync(join(tmpdir(), 'zlens-send-back-'));
    const { ran, run } = runs(value(1250.5), value(1250.5));
    const prepared = await prepareSendBack({
      projectRoot: root,
      view: VIEW,
      deployment: 'snowflake',
      change: { kind: 'send', answer },
      defaults: {},
      preparedBy: 'JSMITH',
      readYaml: async () => VIEW_YAML,
      run,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    expect(prepared.status).toBe('ready');
    if (prepared.status !== 'ready') return;
    expect(prepared.action).toBe('add');
    // The entry carries the Certified line as a constant column at the end of its SELECT list (D18 a).
    expect(prepared.entry).toEqual({ ...ENTRY, sql: "SELECT SUM(line_net_sales) AS net_sales, 'Certified: net_sales_q1 (v3). Approved by Dana Lee, 10 Dec 2026.' AS certified FROM __lines WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'", verified_at: 1796893452 });
    expect(prepared.lineNote).toBeUndefined();
    // The test ran the answer as mapped, without the line: the values are what is compared.
    expect(ran).toEqual([
      "WITH __lines AS (\n  SELECT\n    NET_SALES AS line_net_sales,\n    CHANNEL,\n    ORDER_DATE,\n    LINE_ID\n  FROM DEMO_DB.ERP.SALE_LINES\n)\nSELECT SUM(line_net_sales) AS net_sales FROM __lines WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2025-04-01'",
      answer.sql,
    ]);
    expect(prepared.script).toContain("AS certified FROM __lines");
    expect(prepared.test).toMatchObject({ same: true, detail: 'Both return the same value.' });
    expect(prepared.script).toContain(`read_hash <> '${sha256Hex(VIEW_YAML)}'`);
    expect(prepared.scriptFileName).toBe('zlens_add_zlens_net_sales_q1.sql');
    const record = readSendBackRecord(root);
    expect(record.sends).toEqual([{
      view: 'DEMO_DB.ERP.SALES_SV',
      entry: 'ZLENS_NET_SALES_Q1',
      action: 'add',
      mode: 'script',
      answer: { path: answer.path, name: answer.name, question: answer.question, version: 3, certifiedAt: answer.certifiedAt },
      preparedAt: '2026-12-10T10:00:00.000Z',
      preparedBy: 'JSMITH',
      yamlSha256: sha256Hex(VIEW_YAML),
      sentYamlSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      sql: prepared.entry!.sql,
      verifiedBy: 'Dana Lee via ZLens, Certified v3',
      verifiedAt: 1796893452,
      certifiedLine: 'Certified: net_sales_q1 (v3). Approved by Dana Lee, 10 Dec 2026.',
      // What the page showed, so it shows it again after a reload (run 26); the test's rows are not kept.
      shown: { script: prepared.script, scriptFileName: 'zlens_add_zlens_net_sales_q1.sql', test: { same: true, detail: 'Both return the same value.' } },
    }]);
    expect(readFileSync(join(root, SEND_BACK_RECORD_PATH), 'utf-8')).toContain('"version": 1');

    // Later, the answer is withdrawn: its entry is removed.
    const sent = (editVerifiedQueriesYaml(VIEW_YAML, { kind: 'put', entry: prepared.entry! }) as { yaml: string }).yaml;
    const removed = await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'snowflake', change: { kind: 'remove', answer: { path: answer.path, name: answer.name } }, defaults: {}, readYaml: async () => sent, run, now: new Date('2026-12-11T10:00:00.000Z') });
    expect(removed).toMatchObject({ status: 'ready', action: 'remove', entryName: 'ZLENS_NET_SALES_Q1' });
    expect((removed as { script: string }).script).toContain('-- What it does: removes verified query ZLENS_NET_SALES_Q1 (the answer "net_sales_q1" is no longer certified).');
    expect(readSendBackRecord(root).sends.map((send) => send.action)).toEqual(['add', 'remove']);
    // Only the last send of an answer to a view keeps what the page showed.
    expect(readSendBackRecord(root).sends.map((send) => send.shown?.script)).toEqual([undefined, (removed as { script: string }).script]);
    // A removal can be prepared again (the view may have changed): the entry is the one last put there.
    const again = await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'snowflake', change: { kind: 'remove', answer: { path: answer.path, name: answer.name }, stillCertified: true }, defaults: {}, readYaml: async () => sent, run, now: new Date('2026-12-12T10:00:00.000Z') });
    expect(again).toMatchObject({ status: 'ready', action: 'remove', entryName: 'ZLENS_NET_SALES_Q1' });
    expect((again as { script: string }).script).toContain('-- What it does: removes verified query ZLENS_NET_SALES_Q1 (the certified answer "net_sales_q1" is taken out of this view only; it stays certified in ZLens).');
  });

  it('refuses when the answer in the view\'s names returns something else, and shows both', async () => {
    root = mkdtempSync(join(tmpdir(), 'zlens-send-back-'));
    const { run } = runs(value(1250.5), value(1300));
    const prepared = await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'snowflake', change: { kind: 'send', answer }, defaults: {}, readYaml: async () => VIEW_YAML, run });
    expect(prepared).toMatchObject({
      status: 'refused',
      reason: 'The test before sending did not pass: in the view\'s names it does not return what the certified answer returns.',
      test: { same: false, detail: 'In the view\'s names it is 1,250.5; the certified answer gives 1,300.', view: { rows: [{ NET_SALES: 1250.5 }] }, certified: { rows: [{ NET_SALES: 1300 }] } },
    });
    expect(readSendBackRecord(root).sends).toEqual([]);
  });

  it('refuses, naming why, when it cannot write the answer in the view\'s names or a run fails', async () => {
    root = mkdtempSync(join(tmpdir(), 'zlens-send-back-'));
    const { ran, run } = runs(value(1), value(1));
    expect(await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'send', answer: { ...answer, sql: 'SELECT SUM(COST) FROM DEMO_DB.ERP.SALE_LINES' } }, defaults: {}, readYaml: async () => VIEW_YAML, run }))
      .toEqual({ status: 'refused', view: 'DEMO_DB.ERP.SALES_SV', reason: 'ZLens cannot write this answer in the view\'s names: it uses DEMO_DB.ERP.SALE_LINES.COST, which no fact or dimension of LINES in DEMO_DB.ERP.SALES_SV is as it is.' });
    expect(ran).toEqual([]);
    expect(await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'send', answer }, defaults: {}, readYaml: async () => VIEW_YAML, run: async () => { throw new Error('SQL compilation error:\ninvalid identifier'); } }))
      .toMatchObject({ status: 'refused', reason: 'The test before sending did not pass: in the view\'s names it did not run: SQL compilation error.' });
    expect(await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'send', answer }, defaults: {}, readYaml: async () => { throw new Error('does not exist or not authorized'); }, run }))
      .toMatchObject({ status: 'refused', reason: 'ZLens could not read the view\'s YAML: does not exist or not authorized' });
    expect(await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'remove', answer: { path: answer.path, name: answer.name } }, defaults: {}, readYaml: async () => VIEW_YAML, run }))
      .toMatchObject({ status: 'refused', reason: 'ZLens has not sent this answer to DEMO_DB.ERP.SALES_SV, so there is nothing of it to remove' });
  });

  it('for a view deployed from Git: the entry and the DDL clause, no script, and the send is recorded', async () => {
    root = mkdtempSync(join(tmpdir(), 'zlens-send-back-'));
    rememberDeployment(root, 'DEMO_DB.ERP.SALES_SV', 'git', 'JSMITH', new Date('2026-12-10T09:00:00.000Z'));
    const { run } = runs(value(7), value(7));
    const prepared = await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'send', answer }, defaults: {}, readYaml: async () => VIEW_YAML, run });
    expect(prepared).toMatchObject({ status: 'ready', deployment: 'git', action: 'add' });
    if (prepared.status !== 'ready') return;
    expect(prepared.script).toBeUndefined();
    expect(prepared.git?.entryYaml).toContain('- name: ZLENS_NET_SALES_Q1\n');
    expect(prepared.git?.ddl).toContain('ZLENS_NET_SALES_Q1 AS (');
    const record = readSendBackRecord(root);
    expect(record.views).toEqual({ 'DEMO_DB.ERP.SALES_SV': { deployment: 'git', chosenBy: 'JSMITH', chosenAt: '2026-12-10T09:00:00.000Z' } });
    expect(record.sends).toMatchObject([{ mode: 'git', action: 'add', entry: 'ZLENS_NET_SALES_Q1' }]);

    expect(prepared.git?.entryYaml).toContain("AS certified FROM __lines");
    expect(prepared.git?.ddl).toContain("''Certified: net_sales_q1 (v3). Approved by Dana Lee, 10 Dec 2026.'' AS certified");

    // Another saved query whose name gives the same entry is refused for that view.
    const clash = await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'send', answer: { ...answer, path: 'blocks/other.dql', name: 'Net Sales Q1' } }, defaults: {}, readYaml: async () => VIEW_YAML, run });
    expect(clash).toMatchObject({ status: 'refused', reason: 'ZLENS_NET_SALES_Q1 in DEMO_DB.ERP.SALES_SV already holds another certified answer (blocks/net_sales_q1.dql). Rename one of the two saved queries.' });
  });
});

describe('prepareSendBack, when the line cannot be added as a column', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('sends the entry without it, says so in one sentence, and records why', async () => {
    root = mkdtempSync(join(tmpdir(), 'zlens-send-back-'));
    const answer: SendBackAnswer = {
      path: 'blocks/certified_sales.dql',
      name: 'certified_sales',
      question: 'What were certified sales?',
      sql: 'SELECT SUM(NET_SALES) AS certified FROM DEMO_DB.ERP.SALE_LINES',
      version: 2,
      certifiedAt: '2026-12-10T09:04:12.000Z',
      approver: 'Dana Lee',
    };
    const run = async () => ({ columns: ['CERTIFIED'], rows: [{ CERTIFIED: 5 }] });
    const prepared = await prepareSendBack({ projectRoot: root, view: VIEW, deployment: 'git', change: { kind: 'send', answer }, defaults: {}, readYaml: async () => VIEW_YAML, run });
    expect(prepared).toMatchObject({
      status: 'ready',
      entry: { sql: 'SELECT SUM(line_net_sales) AS certified FROM __lines' },
      lineNote: 'ZLens sends it without the Certified line as a column, because its answer already has a column named certified.',
    });
    expect(readSendBackRecord(root).sends).toMatchObject([{
      sql: 'SELECT SUM(line_net_sales) AS certified FROM __lines',
      certifiedLine: 'Certified: certified_sales (v2). Approved by Dana Lee, 10 Dec 2026.',
      lineLeftOut: 'its answer already has a column named certified',
    }]);
  });
});

describe('the certified question', () => {
  it('is the first example question, else the question Ask answered when it was saved (source_question), else a description that asks one', () => {
    // As the project's manifest holds a saved query: Ask's save writes source_question, which the manifest keeps with the draft fields.
    const fromAsk = { description: 'Total net sales for the first quarter of 2025 (January through March 2025), as a single number.', draftMetadata: { sourceQuestion: 'What was net sales in the first quarter of 2025?' } };
    expect(certifiedQuestionOf(fromAsk)).toBe('What was net sales in the first quarter of 2025?');
    // An example question someone gave wins over the question Ask answered.
    expect(certifiedQuestionOf({ ...fromAsk, examples: [{ question: '  ' }, { question: 'Net sales in Q1 2025?' }] })).toBe('Net sales in Q1 2025?');
    // No example and no question from Ask: a description that asks one, else none.
    expect(certifiedQuestionOf({ description: 'What were sales by store?' })).toBe('What were sales by store?');
    expect(certifiedQuestionOf({ description: 'Sales by store', draftMetadata: { sourceQuestion: '   ' } })).toBeUndefined();
  });
});
