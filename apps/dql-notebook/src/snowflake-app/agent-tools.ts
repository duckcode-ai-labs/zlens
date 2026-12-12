import { requestJson } from '../api/client';
import { localDayTime } from './local-time';

/**
 * USE IN YOUR AGENTS, ON THE PAGE: the ZLens app for Snowflake only.
 *
 * The app holds two tools for the customer's own agents, find_certified_answers and run_certified_answer, as
 * procedures and in one MCP server. The server (apps/cli/src/snowflake-agent-tools-page.ts) fills in what an admin and
 * an agent builder copy, with the app's name, and says where things stand. This module holds the types, the call and
 * the status lines. ZLens applies none of the snippets. Nothing here is shown outside the app.
 */

export type AgentToolsListState = 'off' | 'waiting' | 'written' | 'failed';

export interface AgentToolsPageData {
  appName: string;
  list: {
    state: AgentToolsListState;
    answers: number;
    offered: number;
    lastWrittenAt?: string;
    error?: string;
    current: { answers: number; offered: number };
  };
  /**
   * The certified answers not offered, with why. `path` is the saved query; `needsQuestion` marks one with no question,
   * whose line links to the saved query's Example question field.
   */
  notOffered: Array<{ name: string; reason: string; path?: string; needsQuestion?: boolean }>;
  server: { name: string; status: 'created' | 'refused' | 'unknown' | 'unread'; warehouse?: string; error?: string; checkedAt?: string };
  warehouse: { name: string; chosen: boolean; known: boolean; ownWarehouseGrant?: string };
  unreadableTables: string[];
  snippets: {
    grants: string;
    schemaGrants: string | null;
    warehouseOption: string;
    check: string;
    mcpSpec: string;
    procedureSpec: string;
    instructions: string;
    /** Optional: a daily task of the customer's own that calls the keep-right check. */
    dailyCheck?: string;
  };
  exactWordingNote: string;
  /** The certified answers the keep-right check holds now. */
  held?: { count: number; names: string[] };
}

export const AGENT_TOOLS_INTRO = 'Your agents in Snowflake can answer from these certified answers through the app\'s two tools, find_certified_answers and run_certified_answer, and give the Certified line with the number. Copy these three things. ZLens applies none of them: it changes nothing in your grants or your agents.';

export const AGENT_TOOLS_CALLER_GRANTS_NOTE = 'ZLens does not check the app\'s caller grants. Your admin can check them with these lines, and try one answer as a role that asks.';

export const AGENT_TOOLS_ENTRY_LINE = 'Your agents in Snowflake can answer from certified answers too, with the Certified line.';

/** "11 Dec 2026, 11:58" on the reader's clock, or null when it is not a time. */
export function agentToolsTime(iso: string | undefined): string | null {
  return localDayTime(iso);
}

const count = (value: number, one: string, many = `${one}s`) => `${value.toLocaleString('en-US')} ${value === 1 ? one : many}`;

/** Where the list of certified answers stands, as the container keeps it. */
export function agentToolsListLine(list: AgentToolsPageData['list']): string {
  const toList = list.current.answers
    ? ` ZLens has ${count(list.current.answers, 'certified answer')} to list, ${list.current.offered.toLocaleString('en-US')} of them offered to agents.`
    : '';
  switch (list.state) {
    case 'written': {
      if (!list.answers) return 'No certified answers in the list yet. Certify a saved query to list it.';
      const at = agentToolsTime(list.lastWrittenAt);
      return `${count(list.answers, 'certified answer')} in the list, ${list.offered.toLocaleString('en-US')} offered to agents.${at ? ` Last written ${at}.` : ''}`;
    }
    case 'waiting':
      return `ZLens has not written the list since it started. It writes it a few seconds after it starts, once it is connected to Snowflake.${toList}`;
    case 'failed':
      return `ZLens could not write the list (${list.error ?? 'no reason given'}). Agents may see an older list until ZLens writes it again.${toList}`;
    case 'off':
      return 'ZLens keeps no list of certified answers for agents here.';
  }
}

/** Whether the app's MCP server is there, from the app's own record. */
export function agentToolsServerLine(server: AgentToolsPageData['server']): string {
  switch (server.status) {
    case 'created': {
      const at = agentToolsTime(server.checkedAt);
      return `The MCP server ${server.name} is in place${server.warehouse ? `, on warehouse ${server.warehouse}` : ''}.${at ? ` Made ${at}.` : ''}`;
    }
    case 'refused':
      return `Snowflake did not make the MCP server ${server.name}${server.error ? `: ${server.error.replace(/\.\s*$/, '')}` : ''}. A feature policy can block MCP servers in apps. Agents can still name the two procedures as their tools: use the second spec below.`;
    case 'unknown':
      return 'The app has no record of its MCP server yet. The app makes it when it is installed or upgraded.';
    case 'unread':
      return `ZLens could not read the app's record of its tools${server.error ? ` (${server.error.replace(/\.\s*$/, '')})` : ''}, so it cannot say whether the MCP server is there.`;
  }
}

/** The warehouse the tools run on. */
export function agentToolsWarehouseLine(warehouse: AgentToolsPageData['warehouse']): string {
  if (!warehouse.known) return `The specs below name the app's own warehouse, ${warehouse.name}. If an admin chose another one for the tools, use that one.`;
  if (warehouse.chosen) return `The tools run on ${warehouse.name}, which an admin chose. Its grants are with the others below.`;
  if (warehouse.ownWarehouseGrant && warehouse.ownWarehouseGrant !== 'granted') {
    return `The tools run on the app's own warehouse, ${warehouse.name}. The app could not let app_user use it (${warehouse.ownWarehouseGrant.replace(/^refused:\s*/i, '').replace(/\.\s*$/, '')}): choose one of your warehouses for the tools instead.`;
  }
  // D21: the default needs nothing from the customer. The live check (11 Dec 2026) saw the tools' calls and every query
  // in them on this warehouse; the asker's own warehouse only ran Snowflake's skill lookups for the agent.
  return `The tools run on the app's own warehouse, ${warehouse.name}: X-Small, suspended after a minute without use. Nothing to set up.`;
}

/** "N held" in Where things stand: the certified answers the keep-right check holds now. */
export function agentToolsHeldLine(held: NonNullable<AgentToolsPageData['held']>): string {
  if (!held.count) return 'None of the certified answers is held: the keep-right check found no break in their logic.';
  const names = held.names.slice(0, 5).join(', ');
  const more = held.count > 5 ? ` and ${(held.count - 5).toLocaleString('en-US')} more` : '';
  return `${count(held.count, 'certified answer')} held: ${names}${more}. Their logic broke, so find_certified_answers marks them held and run_certified_answer gives no number from them until they are certified again.`;
}

/** The optional daily check: what it is, and whose it is. */
export const AGENT_TOOLS_DAILY_CHECK_NOTE = 'ZLens checks its certified answers when it starts and once a day while it runs. To check them on days nobody opens ZLens, your admin can make a daily task that calls the check. The task is yours: you see it, you pay for it and you stop it. ZLens asks for nothing.';

/** Table names ZLens could not write a grant for; null when there are none. */
export function agentToolsUnreadableLine(tables: ReadonlyArray<string>): string | null {
  return tables.length ? `ZLens could not write a grant for ${tables.length === 1 ? 'this table name' : 'these table names'}, so grant ${tables.length === 1 ? 'it' : 'them'} yourself: ${tables.join(', ')}.` : null;
}

export async function fetchAgentToolsPage(): Promise<AgentToolsPageData> {
  return requestJson<AgentToolsPageData>('/api/snowflake-app/agent-tools');
}
