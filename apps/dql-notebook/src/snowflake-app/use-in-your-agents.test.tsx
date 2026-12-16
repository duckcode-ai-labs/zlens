import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { themes } from '../themes/notebook-theme';
import { SavedQueriesHome } from '../components/block-studio/SavedQueriesHome';
import {
  agentToolsHeldLine,
  agentToolsListLine,
  agentToolsServerLine,
  agentToolsTime,
  agentToolsUnreadableLine,
  agentToolsWarehouseLine,
  type AgentToolsPageData,
} from './agent-tools';
import { UseInYourAgents, UseInYourAgentsEntry, UseInYourAgentsView } from './UseInYourAgents';
import { setSnowflakeApp } from './snowflake-app-mode';

// Times show on the reader's clock (local-time.ts); these lines are read on a UTC clock unless a test moves it.
const readerClock = process.env.TZ;
beforeAll(() => { process.env.TZ = 'UTC'; });
afterAll(() => { if (readerClock === undefined) delete process.env.TZ; else process.env.TZ = readerClock; });

/**
 * "Use in your agents", on the page, in the ZLens app for Snowflake only: what to copy and where things stand, from
 * Saved queries' Certified tab. Outside the app it is not there. Made-up names.
 */
const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

afterEach(() => setSnowflakeApp(false));

const DATA: AgentToolsPageData = {
  appName: 'ZLENS_APP',
  list: { state: 'written', answers: 3, offered: 2, lastWrittenAt: '2026-12-11T11:58:00.000Z', current: { answers: 3, offered: 2 } },
  notOffered: [{ name: 'top_stores', reason: 'Its SQL has a row count in 2 places. Agents can pass a row count in one place only.' }],
  server: { name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'created', warehouse: 'ZLENS_APP_WH', checkedAt: '2026-12-11T10:00:00.000Z' },
  warehouse: { name: 'ZLENS_APP_WH', chosen: false, known: true, ownWarehouseGrant: 'granted' },
  unreadableTables: [],
  snippets: {
    grants: '-- Once, by your Snowflake admin.\nGRANT APPLICATION ROLE ZLENS_APP.APP_USER TO ROLE <your_role>;\nGRANT CALLER SELECT ON TABLE SALES.RETAIL.STORE_SALES TO APPLICATION ZLENS_APP;',
    schemaGrants: 'GRANT INHERITED CALLER SELECT ON ALL TABLES IN SCHEMA SALES.RETAIL TO APPLICATION ZLENS_APP;',
    warehouseOption: "-- To move back later, run ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('') while using a warehouse of your own, not ZLENS_APP_WH.\nCALL ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('MY_WH');",
    check: 'SHOW CALLER GRANTS ON TABLE SALES.RETAIL.STORE_SALES;',
    mcpSpec: 'mcp_servers:\n  - server_spec:\n      name: "ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS"',
    procedureSpec: 'tools:\n  - tool_spec:\n      type: "generic"\n      name: "find_certified_answers"',
    instructions: 'Before answering a question with a number, call find_certified_answers. If one fits, call run_certified_answer and give its Certified line word for word. If a result already carries a Certified line (a column named certified), give that line word for word. Say an answer is not certified only when find_certified_answers was called and nothing fit.',
  },
  exactWordingNote: "A question worded exactly as a certified answer that ZLens sent to one of your semantic views is answered from that view's verified query: the same certified number, with its Certified line as a column named certified. An answer sent before ZLens added that column has no line until you send it again from its page.",
};

describe('the status lines', () => {
  it('the list: written, empty, waiting, failed', () => {
    expect(agentToolsTime('2026-12-11T11:58:00.000Z')).toBe('11 Dec 2026, 11:58');
    expect(agentToolsTime('not a time')).toBeNull();
    expect(agentToolsListLine(DATA.list)).toBe('3 certified answers in the list, 2 offered to agents. Last written 11 Dec 2026, 11:58.');
    expect(agentToolsListLine({ state: 'written', answers: 1, offered: 1, current: { answers: 1, offered: 1 } })).toBe('1 certified answer in the list, 1 offered to agents.');
    expect(agentToolsListLine({ state: 'written', answers: 0, offered: 0, current: { answers: 0, offered: 0 } })).toBe('No certified answers in the list yet. Certify a saved query to list it.');
    expect(agentToolsListLine({ state: 'waiting', answers: 0, offered: 0, current: { answers: 3, offered: 2 } }))
      .toBe('ZLens has not written the list since it started. It writes it a few seconds after it starts, once it is connected to Snowflake. ZLens has 3 certified answers to list, 2 of them offered to agents.');
    expect(agentToolsListLine({ state: 'failed', answers: 0, offered: 0, error: 'Insufficient privileges', current: { answers: 0, offered: 0 } }))
      .toBe('ZLens could not write the list (Insufficient privileges). Agents may see an older list until ZLens writes it again.');
  });

  it('the MCP server: in place, refused, no record, record not read', () => {
    expect(agentToolsServerLine(DATA.server)).toBe('The MCP server ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS is in place, on warehouse ZLENS_APP_WH. Made 11 Dec 2026, 10:00.');
    expect(agentToolsServerLine({ name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'refused', error: 'MCP servers are blocked by a feature policy.' }))
      .toBe('Snowflake did not make the MCP server ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS: MCP servers are blocked by a feature policy. A feature policy can block MCP servers in apps. Agents can still name the two procedures as their tools: use the second spec below.');
    expect(agentToolsServerLine({ name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'unknown' })).toBe('The app has no record of its MCP server yet. The app makes it when it is installed or upgraded.');
    expect(agentToolsServerLine({ name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'unread', error: "Table 'AGENT_TOOLS' does not exist." }))
      .toBe("ZLens could not read the app's record of its tools (Table 'AGENT_TOOLS' does not exist), so it cannot say whether the MCP server is there.");
  });

  it('the warehouse: the app\'s own, one an admin chose, a grant the app could not make, not known', () => {
    expect(agentToolsWarehouseLine(DATA.warehouse)).toBe("The tools run on the app's own warehouse, ZLENS_APP_WH: X-Small, suspended after a minute without use. Nothing to set up.");
    expect(agentToolsWarehouseLine({ name: 'ANALYTICS_WH', chosen: true, known: true })).toBe('The tools run on ANALYTICS_WH, which an admin chose. Its grants are with the others below.');
    expect(agentToolsWarehouseLine({ name: 'ZLENS_APP_WH', chosen: false, known: true, ownWarehouseGrant: 'refused: Insufficient privileges.' }))
      .toBe("The tools run on the app's own warehouse, ZLENS_APP_WH. The app could not let app_user use it (Insufficient privileges): choose one of your warehouses for the tools instead.");
    expect(agentToolsWarehouseLine({ name: 'ZLENS_APP_WH', chosen: false, known: false })).toBe("The specs below name the app's own warehouse, ZLENS_APP_WH. If an admin chose another one for the tools, use that one.");
  });

  it('table names ZLens could not write a grant for', () => {
    expect(agentToolsUnreadableLine([])).toBeNull();
    expect(agentToolsUnreadableLine(['STORE_SALES'])).toBe('ZLens could not write a grant for this table name, so grant it yourself: STORE_SALES.');
  });
});

describe('the page', () => {
  it('shows where things stand, then the grants, the spec and the instruction lines to copy, and the exact-wording note', () => {
    const page = text(renderToStaticMarkup(<UseInYourAgentsView data={DATA} t={t} />));
    expect(page).toContain('Copy these three things. ZLens applies none of them');
    expect(page).toContain('3 certified answers in the list, 2 offered to agents.');
    expect(page).toContain('The MCP server ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS is in place');
    expect(page.replace(/ :/g, ':')).toContain('Not offered to agents (1): top_stores: Its SQL has a row count in 2 places.');
    expect(page).toContain('GRANT APPLICATION ROLE ZLENS_APP.APP_USER TO ROLE <your_role>;');
    expect(page).toContain('GRANT INHERITED CALLER SELECT ON ALL TABLES IN SCHEMA SALES.RETAIL');
    expect(page).toContain("CALL ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('MY_WH');");
    // D20: beside the warehouse option, where to run the call that moves back.
    expect(page).toContain("To move back later, run ZLENS_APP.APP_PUBLIC.SET_AGENT_TOOLS_WAREHOUSE('') while using a warehouse of your own, not ZLENS_APP_WH.");
    expect(page).toContain("ZLens does not check the app's caller grants.");
    expect(page).toContain('SHOW CALLER GRANTS ON TABLE SALES.RETAIL.STORE_SALES;');
    expect(page).toContain('name: "ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS"');
    expect(page).toContain('name: "find_certified_answers"');
    expect(page).toContain('Before answering a question with a number, call find_certified_answers.');
    expect(page).toContain('Say an answer is not certified only when find_certified_answers was called and nothing fit.');
    expect(page).toContain(DATA.exactWordingNote);
    // In this order: the MCP server before the procedures.
    expect(page.indexOf('mcp_servers:')).toBeLessThan(page.indexOf('tools: - tool_spec:'));
    expect(page.match(/Copy/g)?.length).toBe(8);
    // D21: the app's own warehouse needs nothing, so another one is an option after the three steps, not inside step 1.
    expect(page).toContain('Optional: another warehouse for the tools');
    expect(page.indexOf('Optional: another warehouse for the tools')).toBeGreaterThan(page.indexOf("3. The agent's instructions"));
    expect(page.indexOf("SET_AGENT_TOOLS_WAREHOUSE('MY_WH')")).toBeGreaterThan(page.indexOf("3. The agent's instructions"));
  });

  it('the warehouse is a step, not an option, when an admin chose one or the app could not let app_user use its own', () => {
    const chosen = text(renderToStaticMarkup(<UseInYourAgentsView data={{ ...DATA, warehouse: { name: 'ANALYTICS_WH', chosen: true, known: true } }} t={t} />));
    expect(chosen).not.toContain('Optional: another warehouse');
    expect(chosen).toContain("The tools' warehouse");
    const refusedGrant = text(renderToStaticMarkup(<UseInYourAgentsView data={{ ...DATA, warehouse: { ...DATA.warehouse, ownWarehouseGrant: 'refused: Insufficient privileges.' } }} t={t} />));
    expect(refusedGrant).not.toContain('Optional: another warehouse');
    expect(refusedGrant).not.toContain('Nothing to set up');
  });

  it('a refused server says to use the procedures; no table names it could not grant, no extra line', () => {
    const refused = text(renderToStaticMarkup(<UseInYourAgentsView data={{ ...DATA, server: { ...DATA.server, status: 'refused', error: 'Blocked' } }} t={t} />));
    expect(refused).toContain('Snowflake did not make this server, so this entry will not work until it does. Use the procedures below.');
    expect(text(renderToStaticMarkup(<UseInYourAgentsView data={DATA} t={t} />))).not.toContain('could not write a grant');
    const noSchema = text(renderToStaticMarkup(<UseInYourAgentsView data={{ ...DATA, snippets: { ...DATA.snippets, schemaGrants: null } }} t={t} />));
    expect(noSchema).not.toContain('Or, per schema');
  });

  it('is there only in the app: the page and the way in render nothing with the switch off', () => {
    setSnowflakeApp(false);
    expect(renderToStaticMarkup(<UseInYourAgents onBack={noop} t={t} />)).toBe('');
    expect(renderToStaticMarkup(<UseInYourAgentsEntry onOpen={noop} t={t} />)).toBe('');
    setSnowflakeApp(true);
    expect(text(renderToStaticMarkup(<UseInYourAgents onBack={noop} t={t} />))).toContain('Use in your agents');
    expect(text(renderToStaticMarkup(<UseInYourAgentsEntry onOpen={noop} t={t} />))).toBe('Your agents in Snowflake can answer from certified answers too, with the Certified line. Use in your agents');
  });

  it('Saved queries offers it on the Certified tab in the app only; the standard list is unchanged', () => {
    setSnowflakeApp(false);
    const standard = text(renderToStaticMarkup(<SavedQueriesHome onImport={noop} onAskAi={noop} onBuildManually={noop} onBlankSql={noop} onReviewMetricDraft={noop} t={t} />));
    expect(standard).not.toContain('Use in your agents');
    expect(standard).not.toContain('agents in Snowflake');
    const home = readFileSync(fileURLToPath(new URL('../components/block-studio/SavedQueriesHome.tsx', import.meta.url)), 'utf-8');
    expect(home).toContain("{snowflakeApp && tab === 'certified' ? <UseInYourAgentsEntry onOpen={() => setAgentsOpen(true)} t={t} /> : null}");
    // Its not-offered lines open a saved query at its Example question field (run 25, I4).
    expect(home).toContain('if (snowflakeApp && agentsOpen) return <UseInYourAgents onBack={() => setAgentsOpen(false)} {...(onGiveExampleQuestion ? { onGiveQuestion: onGiveExampleQuestion } : {})} t={t} />;');
    expect(home.match(/<UseInYourAgents(Entry)? /g)).toHaveLength(2);
  });

  it('the keep-right check: "N held" in Where things stand, and the optional daily task of their own, after the warehouse', () => {
    const daily = [
      '-- Optional, by your Snowflake admin: a daily keep-right check on days nobody opens ZLens.',
      'GRANT APPLICATION ROLE ZLENS_APP.APP_ADMIN TO ROLE <task_role>;',
      'CREATE OR REPLACE TASK MY_DB.MY_SCHEMA.ZLENS_KEEP_RIGHT_DAILY',
      "  CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'task');",
    ].join('\n');
    const data = { ...DATA, held: { count: 1, names: ['net_sales_by_channel'] }, snippets: { ...DATA.snippets, dailyCheck: daily } };
    const page = text(renderToStaticMarkup(<UseInYourAgentsView data={data} t={t} />));
    expect(page).toContain('1 certified answer held: net_sales_by_channel. Their logic broke, so find_certified_answers marks them held and run_certified_answer gives no number from them until they are certified again.');
    expect(page).toContain('Optional: a daily check on days nobody opens ZLens');
    expect(page).toContain('The task is yours: you see it, you pay for it and you stop it. ZLens asks for nothing.');
    expect(page).toContain("CALL ZLENS_APP.APP_PUBLIC.KEEP_RIGHT_CHECK(NULL, 'task');");
    expect(page.indexOf('Optional: a daily check')).toBeGreaterThan(page.indexOf('Optional: another warehouse for the tools'));
    expect(agentToolsHeldLine({ count: 0, names: [] })).toBe('None of the certified answers is held: the keep-right check found no break in their logic.');
    expect(agentToolsHeldLine({ count: 7, names: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })).toMatch(/^7 certified answers held: a, b, c, d, e and 2 more\./);
    // A server from before the check: no line, no section.
    const before = text(renderToStaticMarkup(<UseInYourAgentsView data={DATA} t={t} />));
    expect(before).not.toMatch(/held|daily check/i);
  });
});
