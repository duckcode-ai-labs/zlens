import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '../../api/client';
import { themes } from '../../themes/notebook-theme';
import { analysisOf } from '../agent/analysis-line-view';
import type * as ActionsModule from '../agent/BreakdownTrustActions';
import type * as EventModule from '../agent/stored-answer-event';
import type * as PanelModule from '../agent/UnifiedAgentRunPanel';
import type * as HomeModule from './AnalyticsHome';

/**
 * Snowflake test 1, B3 (the page): after a reload the Ask page draws the browser's saved copy of the chat, then
 * refreshes its answers from the server. The saved copy takes the server's copy of answers it already holds, so the
 * next reload draws an approval and a signed reason at once. A real browser covers the whole reload in
 * browser/journeys/ask-reload-approval.journey.ts.
 */

let home: typeof HomeModule;
let panel: typeof PanelModule;
let actions: typeof ActionsModule;
let events: typeof EventModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost', pathname: '/' } });
  home = await import('./AnalyticsHome');
  panel = await import('../agent/UnifiedAgentRunPanel');
  actions = await import('../agent/BreakdownTrustActions');
  events = await import('../agent/stored-answer-event');
});

const t = Object.values(themes)[0]!;
const CATEGORY = { ref: 'dimension:orders.category', label: 'Category' };
const breakdown = (fields: Record<string, unknown>) => ({
  version: 1,
  line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' },
  trust: 'governed',
  checks: [],
  dimensions: [CATEGORY],
  certifiedChecks: [{ id: 'recipe_approved', passed: false, text: 'No one has approved a breakdown recipe for Revenue yet.' }],
  recipe: { state: 'none', dimensions: [CATEGORY] },
  ...fields,
});
const runWith = (analysis: Record<string, unknown>): AgentRun => ({
  id: 'run-why',
  artifacts: [{ id: 'artifact-why', kind: 'research_run', title: 'Why did it change?', payload: { analysis } }],
} as unknown as AgentRun);

// As the answer was when the browser saved the chat, and as the server keeps it after the approval and the signature.
const before = runWith(breakdown({}));
const stored = runWith(breakdown({
  recipe: { state: 'certified', dimensions: [CATEGORY], by: 'DATA_LEAD', at: '2026-12-05T10:00:00.000Z', approvedHere: true },
  signedFinding: { by: 'DATA_LEAD', at: '2026-12-05T11:00:00.000Z', reason: 'Storms in the Midwest.', figuresMatch: true },
}));
const question = { kind: 'user' as const, id: 'turn-2-q', text: 'Why did it change?' };

function savedChats(): HomeModule.Conversation[] {
  const chats: HomeModule.Conversation[] = [
    { id: 'chat-newer', title: 'Top customers', createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z', items: [], threadId: 'thread-newer' },
    { id: 'chat-why', title: 'Why revenue changed', createdAt: '2026-12-05T09:00:00.000Z', updatedAt: '2026-12-05T09:30:00.000Z', items: [question, { kind: 'run', id: before.id, run: before }], threadId: 'thread-why' },
  ];
  // What the browser kept between page loads.
  return JSON.parse(JSON.stringify(chats)) as HomeModule.Conversation[];
}

const report = (conversations: HomeModule.Conversation[], items: PanelModule.ThreadItem[]) => home.applyAskItemsCallback({
  conversations,
  callbackConversationId: 'chat-why', callbackEpoch: 0, activeConversationId: 'chat-why', activeEpoch: 0, revokedPanelKeys: new Set(),
  items,
  now: '2026-12-06T08:00:00.000Z',
});

describe('after a reload, the saved chat takes the answer the server kept (B3)', () => {
  it('takes the server\'s copy in place: same place in the list, same items, same "last used"', () => {
    const chats = savedChats();
    // The panel drew the saved chat, then refreshed its answers from the server: same turns, the server's copy.
    const refreshed = panel.threadItemsFromTurns(
      [{ id: 'turn-2', threadId: 'thread-why', seq: 2, question: 'Why did it change?', agentRunId: stored.id, createdAt: '2026-12-05T09:30:00.000Z' } as never],
      [stored],
    );
    expect(refreshed).toHaveLength(chats[1].items.length);
    const next = report(chats, refreshed);
    expect(next.map((chat) => chat.id)).toEqual(['chat-newer', 'chat-why']);
    expect(next[1]).toMatchObject({ title: 'Why revenue changed', updatedAt: '2026-12-05T09:30:00.000Z', threadId: 'thread-why' });
    expect(next[1].items.map((item) => item.id)).toEqual(['turn-2-q', 'run-why']);
    expect(next[1].items[1]).toMatchObject({ kind: 'run', run: stored });

    // The next reload draws the saved chat: the approval and the reason, and neither action.
    const saved = JSON.parse(JSON.stringify(next)) as HomeModule.Conversation[];
    const item = saved[1].items[1];
    if (item.kind !== 'run') throw new Error('expected the answer');
    const html = renderToStaticMarkup(createElement(actions.BreakdownTrustActions, {
      analysis: analysisOf(item.run.artifacts[0]!.payload)!, runId: item.run.id, metricLabel: 'Revenue', t,
    }));
    expect(html).toContain('Recipe approved by DATA_LEAD, 5 Dec 2026: Revenue by Category');
    expect(html).toContain('<q>Storms in the Midwest.</q>');
    expect(html).not.toContain('Approve this breakdown recipe');
    expect(html).not.toContain('Sign this finding');
    expect(html).not.toContain('No one has approved a breakdown recipe');
  });

  it('writes nothing when the panel reports the answers the saved chat already holds', () => {
    const chats = savedChats();
    expect(report(chats, chats[1].items)).toBe(chats);
  });

  it('a new turn still moves the chat to the top, as before', () => {
    const chats = savedChats();
    const next = report(chats, [...chats[1].items, { kind: 'user', id: 'turn-3-q', text: 'And by region?' }]);
    expect(next.map((chat) => chat.id)).toEqual(['chat-why', 'chat-newer']);
    expect(next[0].updatedAt).toBe('2026-12-06T08:00:00.000Z');
  });
});

describe('the stored copy of an answer', () => {
  it('replaces only the answers it names, keeping every item and its key', () => {
    const other = { ...before, id: 'run-other' } as AgentRun;
    const items: PanelModule.ThreadItem[] = [question, { kind: 'run', id: 'run-why', run: before }, { kind: 'run', id: 'run-other', run: other }];
    const next = panel.withStoredAnswers(items, [stored]);
    expect(next.map((item) => item.id)).toEqual(['turn-2-q', 'run-why', 'run-other']);
    expect(next[1]).toMatchObject({ run: stored });
    expect(next[2]).toBe(items[2]);
    // Nothing new: the same list, so nothing is drawn or saved again.
    expect(panel.withStoredAnswers(items, [])).toBe(items);
    expect(panel.withStoredAnswers(items, [before, other])).toBe(items);
  });

  it('an approval or a signature announces the answer it changed, by its id only', () => {
    const event = new CustomEvent(events.STORED_ANSWER_CHANGED_EVENT, { detail: { runId: 'run-why' } });
    expect(events.storedAnswerChangedRunId(event)).toBe('run-why');
    expect(events.storedAnswerChangedRunId(new CustomEvent(events.STORED_ANSWER_CHANGED_EVENT, { detail: {} }))).toBeUndefined();
    expect(events.storedAnswerChangedRunId(new CustomEvent(events.STORED_ANSWER_CHANGED_EVENT))).toBeUndefined();
  });
});
