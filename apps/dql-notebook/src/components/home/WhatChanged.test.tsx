import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { setAdvancedAnalytics } from '../agent/advanced-analytics-mode';
import { WhatChanged, WhatChangedView } from './WhatChanged';
import {
  checkWhatChanged,
  fetchWhatChanged,
  loadWhatChanged,
  resetWhatChangedSession,
  type WhatChangedPhase,
  type WhatChangedResult,
} from './what-changed-api';

afterEach(() => {
  vi.unstubAllGlobals();
  setAdvancedAnalytics(false);
  resetWhatChangedSession();
});

const result = (extra: Partial<WhatChangedResult> = {}): WhatChangedResult => ({
  version: 1,
  computedAt: '2026-12-03T15:05:00.000Z',
  since: '2026-12-01T09:00:00.000Z',
  watched: { total: 3, checked: 3, standOut: 2 },
  correction: { checks: 2, rate: 0.01 },
  queries: 2,
  items: [
    {
      id: 'alert:commerce:alerts:low:2026-12-01', kind: 'alert', numberId: 'alert:commerce:alerts:low', label: 'Revenue below plan',
      moved: 'Revenue below plan is $9,186, below $10,000.', trust: 'alert', notes: ['Alert you set on Commerce · Overview, checked on its scheduled run of 1 Dec 2026.'],
      source: { kind: 'app_monitor', appId: 'commerce', appName: 'Commerce', pageId: 'overview', pageTitle: 'Overview', scheduleId: 'alerts', monitorId: 'low' },
      followUps: [{ id: 'why-did-it-change', label: 'Why did it change?', question: 'Why did revenue below plan change?' }, { id: 'is-this-unusual', label: 'Is this unusual?', question: 'Is revenue below plan unusual?' }],
    },
    {
      id: 'query:monthly_revenue:revenue:unusual:2026-11-01', kind: 'unusual', numberId: 'query:monthly_revenue:revenue', label: 'Revenue',
      period: { period: '2026-11-01', label: 'November 2026' },
      moved: 'Revenue in November 2026 was $9,000, down 40% from October 2026 ($15,000).', trust: 'governed',
      line: { id: 'unusual_vs_history', words: 'Unusual versus history', sentence: 'Revenue in November 2026 was $9,000, below the range expected from the last 35 months ($14,000 to $17,000, a 99% range).' },
      notes: ['December 2026 is not over yet, so it is not compared.'],
      source: { kind: 'certified_query', name: 'monthly_revenue', path: 'blocks/monthly_revenue.dql' }, qValue: 0.0001,
      followUps: [{ id: 'why-did-it-change', label: 'Why did it change?', question: 'Why did revenue change in November 2026?' }, { id: 'is-this-unusual', label: 'Is this unusual?', question: 'Is revenue in November 2026 unusual?' }],
    },
  ],
  stillStanding: [],
  belowCorrection: [{ label: 'Orders', period: 'November 2026', kind: 'unusual' }],
  notChecked: [{ label: 'Orders by region', reason: 'The saved query splits its numbers by region, so there is no single number over time to check.' }],
  text: { summary: 'Checked 3 numbers you watch. 2 stand out.', when: 'Computed when the app opens, not while it is closed.', correction: 'Corrected for the 2 checks made at once.' },
  ...extra,
});

const render = (state: WhatChangedPhase) => renderToStaticMarkup(<WhatChangedView state={state} onRefresh={() => undefined} onAsk={() => undefined} onOpenApp={() => undefined} />);

describe('What changed since your last visit: with the switch off (every standard install)', () => {
  it('renders nothing and asks the server nothing', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    setAdvancedAnalytics(false);
    expect(renderToStaticMarkup(<WhatChanged onAsk={() => undefined} />)).toBe('');
    const states: WhatChangedPhase[] = [];
    await loadWhatChanged({ enabled: false, reason: 'open', report: (state) => states.push(state) });
    expect(states).toEqual([{ phase: 'off' }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(render({ phase: 'off' })).toBe('');
  });

  it('is mounted on the Home only behind the switch, and only then may start an Ask question', () => {
    const source = readFileSync(fileURLToPath(new URL('./AnalyticsHome.tsx', import.meta.url)), 'utf8');
    expect(source).toMatch(/\{advancedAnalytics && historyVerified && activeItems\.length === 0 \? \(\s*<React\.Suspense fallback=\{null\}>\s*<WhatChanged/);
    expect(source.match(/<WhatChanged\b/g)).toHaveLength(1);
    expect(source).toMatch(/autoRun=\{advancedAnalytics && homeAsk && /);
    expect(source).toMatch(/onRunningChange=\{advancedAnalytics \? .* : setIsRunning\}/);
  });
});

describe('What changed since your last visit: with the switch on', () => {
  it('shows the kept list and the estimate first, then the fresh result; one check per page load', async () => {
    const kept = result({ computedAt: '2026-12-01T09:00:00.000Z' });
    const fresh = result();
    const fetchKept = vi.fn(async () => ({ kept, estimate: { numbers: 3, queries: 2 } }));
    const check = vi.fn(async () => fresh);
    const states: WhatChangedPhase[] = [];
    await loadWhatChanged({ enabled: true, reason: 'open', report: (state) => states.push(state), fetchKept, check });
    expect(states).toEqual([{ phase: 'checking', kept, estimate: { numbers: 3, queries: 2 } }, { phase: 'done', result: fresh }]);
    // Back to an empty chat: the same list, no new check.
    const again: WhatChangedPhase[] = [];
    await loadWhatChanged({ enabled: true, reason: 'open', report: (state) => again.push(state), fetchKept, check });
    expect(again).toEqual([{ phase: 'done', result: fresh }]);
    expect(check).toHaveBeenCalledTimes(1);
    // A refresh checks again.
    await loadWhatChanged({ enabled: true, reason: 'refresh', report: () => undefined, fetchKept, check });
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith('refresh');
  });

  it('says plainly when the check failed, keeps the old list, and tries again next time', async () => {
    const kept = result();
    const states: WhatChangedPhase[] = [];
    await loadWhatChanged({ enabled: true, reason: 'open', report: (state) => states.push(state), fetchKept: async () => ({ kept }), check: async () => { throw new Error('ZLens could not finish checking what changed.'); } });
    expect(states.at(-1)).toEqual({ phase: 'failed', kept, error: 'ZLens could not finish checking what changed.' });
    const check = vi.fn(async () => kept);
    await loadWhatChanged({ enabled: true, reason: 'open', report: () => undefined, fetchKept: async () => null, check });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('asks the server through start and poll', async () => {
    const calls: Array<{ url: string; method: string; prefer?: string | null; body?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', prefer: new Headers(init?.headers).get('Prefer'), ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
      const body = url === '/api/what-changed' ? { ok: true, estimate: { numbers: 3, queries: 2 } } : { ok: true, result: result() };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    expect(await fetchWhatChanged()).toEqual({ estimate: { numbers: 3, queries: 2 } });
    expect((await checkWhatChanged('open')).text.summary).toBe('Checked 3 numbers you watch. 2 stand out.');
    expect(calls[1]).toMatchObject({ url: '/api/what-changed/check', method: 'POST', prefer: 'respond-async, wait=20', body: '{"reason":"open"}' });
  });

  it('says how many numbers it is checking while it works', () => {
    const html = render({ phase: 'checking', estimate: { numbers: 12, queries: 9 } });
    expect(html).toContain('What changed since your last visit');
    expect(html).toContain('Checking about 12 numbers you watch (9 warehouse queries)…');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('Computed when the app opens, not while it is closed.');
    const withKept = render({ phase: 'checking', kept: result(), estimate: { numbers: 3, queries: 0 } });
    expect(withKept).toContain('(no warehouse queries)');
    expect(withKept).toContain('Showing the list from');
  });

  it('lists each change on one line with both labels, what moved and the two follow-ups', () => {
    const html = render({ phase: 'done', result: result() });
    expect(html).toContain('Checked 3 numbers you watch. 2 stand out.');
    expect(html).toContain('Revenue · November 2026');
    expect(html).toContain('From Metrics');
    expect(html).toContain('data-analysis-line="unusual_vs_history"');
    expect(html).toContain('Unusual versus history');
    expect(html).toContain('Revenue in November 2026 was $9,000, down 40% from October 2026 ($15,000).');
    expect(html).toContain('December 2026 is not over yet, so it is not compared.');
    expect(html).toContain('From the certified saved query monthly_revenue');
    expect(html).toContain('title="Why did revenue change in November 2026?"');
    expect(html).toContain('title="Is revenue in November 2026 unusual?"');
    expect(html).toContain('Alert you set');
    expect(html).toContain('Open Commerce · Overview');
    expect(html).toContain('Outside its own range, but not far enough to stand out with 2 checks made at once: Orders (November 2026).');
    expect(html).toContain('1 number could not be checked');
    expect(html).toContain('Corrected for the 2 checks made at once.');
    expect(html).not.toMatch(/Certified/);
    expect(html.indexOf('Revenue below plan')).toBeLessThan(html.indexOf('Revenue · November 2026'));
  });

  it('says exactly that when nothing stands out, and when the cap was hit', () => {
    const html = render({ phase: 'done', result: result({ items: [], belowCorrection: [], notChecked: [], watched: { total: 25, checked: 25, standOut: 0, cap: { limit: 25, left: 4 } }, text: { summary: 'Checked 25 numbers you watch. Nothing stands out.', nothing: 'Nothing stands out since your last visit on 1 Dec 2026.', when: 'Computed when the app opens, not while it is closed.', cap: 'Watching the first 25 numbers; 4 more numbers were not checked.' } }) });
    expect(html).toContain('Nothing stands out since your last visit on 1 Dec 2026.');
    expect(html).toContain('Watching the first 25 numbers; 4 more numbers were not checked.');
    expect(html).not.toContain('data-what-changed-item');
  });
});

describe('What changed since your last visit: the keep-right check (the app for Snowflake)', () => {
  const held = {
    id: 'keep-right:net_sales_by_channel:v2:held:2026-12-14T06:00:00.000Z', kind: 'held' as const, numberId: 'keep-right:net_sales_by_channel', label: 'net_sales_by_channel',
    moved: 'Held: Column NET_SALES in SALES_LINES is now text. Found 14 Dec 2026.', trust: 'held' as const,
    notes: ['Not served as certified, to people or agents, until it is certified again or a later check finds it fixed.'],
    source: { kind: 'keep_right' as const, name: 'net_sales_by_channel', path: 'blocks/net_sales_by_channel.dql' }, followUps: [],
  };
  const note = {
    id: 'keep-right:q3_total:v1:note:2026-12-14T06:00:00.000Z', kind: 'past_changed' as const, numberId: 'keep-right:q3_total', label: 'q3_total',
    moved: 'A past period it reports changed since it was approved: NET_SALES 1,204,330 to 1,229,880. Found 14 Dec 2026.', trust: 'note' as const,
    notes: ['A note for its approver. It is still certified: its logic did not change.'],
    source: { kind: 'keep_right' as const, name: 'q3_total' }, followUps: [],
  };

  it('lists a held answer as not certified now, and a past-period note as a note, with no Ask follow-ups', () => {
    const html = render({ phase: 'done', result: result({ items: [held, note], belowCorrection: [], notChecked: [] }) });
    expect(html).toContain('data-what-changed-item="held"');
    expect(html).toContain('data-what-changed-item="past_changed"');
    const words = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(words).toContain('Not certified now');
    expect(words).toContain('Held: Column NET_SALES in SALES_LINES is now text. Found 14 Dec 2026.');
    expect(words).toContain('Note for the approver');
    expect(words).toContain('It is still certified: its logic did not change.');
    expect(words).toContain('The keep-right check, on the saved query net_sales_by_channel');
    expect(words).not.toContain('Why did it change?');
  });

  it('names them in a few words when they are still there from before', () => {
    const html = render({ phase: 'done', result: result({ items: [], stillStanding: [held, note], belowCorrection: [], notChecked: [] }) });
    expect(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).toContain('Still standing out from before: net_sales_by_channel (held), q3_total (note for the approver).');
  });
});
