import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { themes } from '../themes/notebook-theme';
import { certifiedVersionLine, SavedQueriesHome, SavedQueryListRow, savedQueryRows } from '../components/block-studio/SavedQueriesHome';
import type { BlockEntry } from '../components/blocks/block-types';
import { KeepRightBar, KeepRightCard } from './KeepRight';
import {
  checkKeepRightNow,
  fetchKeepRight,
  keepRightDay,
  keepRightHeldLine,
  keepRightLastCheckLine,
  keepRightNoteLine,
  type KeepRightAnswer,
  type KeepRightState,
} from './keep-right';
import { setSnowflakeApp } from './snowflake-app-mode';

// Times show on the reader's clock (local-time.ts); these lines are read on a UTC clock unless a test moves it.
const readerClock = process.env.TZ;
beforeAll(() => { process.env.TZ = 'UTC'; });
afterAll(() => { if (readerClock === undefined) delete process.env.TZ; else process.env.TZ = readerClock; });

/**
 * The keep-right check on Saved queries, in the ZLens app for Snowflake only: a held answer's card (what broke and
 * when, Edit, Certify again, Withdraw, the removal script), a past-period note (never a hold), the Held count, the
 * last check and Check now. Outside the app none of it shows. Made-up names.
 */
const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

afterEach(() => {
  vi.unstubAllGlobals();
  setSnowflakeApp(false);
});

const answer = (extra: Partial<KeepRightAnswer>): KeepRightAnswer => ({
  name: 'net_sales_by_channel',
  version: 2,
  checkedAt: '2026-12-14T06:00:00.000Z',
  outcome: 'ok',
  reason: null,
  detail: null,
  tablesChanged: null,
  oldTotals: null,
  newTotals: null,
  foundAt: null,
  ...extra,
});

const HELD: Array<[string, string, string]> = [
  ['column_changed', 'Column NET_SALES in SALES_LINES is now text', 'Held: Column NET_SALES in SALES_LINES is now text. Found 14 Dec 2026.'],
  ['stopped_running', 'It stopped running: Object \'SALES.RETAIL.SALES_LINES\' does not exist or not authorized.', 'Held: It stopped running: Object \'SALES.RETAIL.SALES_LINES\' does not exist or not authorized. Found 14 Dec 2026.'],
  ['join_doubles', 'The join on CUSTOMER_ID in CUSTOMERS now matches more than one row, so it can count rows twice.', 'Held: The join on CUSTOMER_ID in CUSTOMERS now matches more than one row, so it can count rows twice. Found 14 Dec 2026.'],
  ['now_empty', 'It returns nothing now, where it returned rows when it was approved.', 'Held: It returns nothing now, where it returned rows when it was approved. Found 14 Dec 2026.'],
];

describe('the lines', () => {
  it('a hold says what broke and when, in plain words, for each reason', () => {
    for (const [reason, detail, line] of HELD) {
      expect(keepRightHeldLine(answer({ outcome: 'held', reason, detail, foundAt: '2026-12-14T06:00:00.000Z' }))).toBe(line);
    }
    expect(keepRightDay('2026-12-14T23:30:00.000Z')).toBe('14 Dec 2026');
    expect(keepRightHeldLine(answer({ outcome: 'held', detail: null, foundAt: null }))).toBe('Held: Its logic broke since it was approved.');
  });

  it('a past-period note gives the old and new totals and when, and says it is still certified', () => {
    const note = answer({ outcome: 'note', reason: 'past_changed', oldTotals: { rows: 1204, NET_SALES: 1204330.5 }, newTotals: { rows: 1230, NET_SALES: 1229880 }, foundAt: '2026-12-14T06:00:00.000Z' });
    expect(keepRightNoteLine(note)).toBe('Note: a past period it reports changed since it was approved. NET_SALES 1,204,330.5 to 1,229,880; rows 1,204 to 1,230. Found 14 Dec 2026. It is still certified.');
    expect(keepRightNoteLine(note)).not.toMatch(/held|problem|wrong/i);
  });

  it('the last check: when, how many, and its warehouse time; running; none yet; did not finish', () => {
    const run = { startedAt: '2026-12-14T05:59:50.000Z', endedAt: '2026-12-14T06:00:04.000Z', trigger: 'daily', onlyName: null, lookedAt: 12, rerun: 3, held: 1, noted: 0, elapsedMs: 14_000, queryMs: 8_400, stoppedEarly: false, tokenError: null, error: null };
    expect(keepRightLastCheckLine({ lastRun: run, running: false, read: 'ok' })).toBe('Last check 14 Dec 2026, 06:00: 12 answers looked at, 3 re-run, 8 s on the warehouse.');
    expect(keepRightLastCheckLine({ lastRun: { ...run, stoppedEarly: true }, running: false, read: 'ok' })).toContain('It stopped early and finishes at the next check.');
    expect(keepRightLastCheckLine({ lastRun: run, running: true, read: 'ok' })).toBe('Checking now. This page shows the outcome when it is done.');
    expect(keepRightLastCheckLine({ lastRun: null, running: false, read: 'ok' })).toBe('No check has run yet.');
    expect(keepRightLastCheckLine({ lastRun: null, running: false, read: 'failed' })).toBe('ZLens could not read the last check.');
    expect(keepRightLastCheckLine({ lastRun: { ...run, error: 'Warehouse is suspended' }, running: false, read: 'ok' })).toBe('The last check, 14 Dec 2026, 06:00, did not finish: Warehouse is suspended.');
  });
});

describe('the card on a certified answer', () => {
  it('held: what broke and when, Edit, Certify again and Withdraw, for each reason', () => {
    for (const [reason, detail, line] of HELD) {
      const html = text(renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'held', reason, detail, foundAt: '2026-12-14T06:00:00.000Z' })} onEdit={noop} onCertifyAgain={noop} onWithdraw={async () => undefined} t={t} />));
      expect(html).toContain(line);
      expect(html).toContain('Not served as certified, to people or agents, until you certify it again or a later check finds it fixed.');
      for (const action of ['Edit', 'Certify again', 'Withdraw']) expect(html).toContain(action);
    }
  });

  it('held and sent to a semantic view: the removal script is offered there', () => {
    const html = renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'held', detail: 'Column NET_SALES in SALES_LINES is now text.', path: 'blocks/net_sales_by_channel.dql', sentTo: [{ view: 'SALES.RETAIL.STORE_VIEW', entry: 'ZLENS_NET_SALES_BY_CHANNEL' }] })} t={t} />);
    expect(html).toContain('data-testid="keep-right-removal"');
    const notSent = renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'held', detail: 'x', path: 'blocks/net_sales_by_channel.dql' })} t={t} />);
    expect(notSent).not.toContain('keep-right-removal');
  });

  it('held and sent to a semantic view: says the entry stays there until its removal script is applied (run 26: I12)', () => {
    const shown = text(renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'held', detail: 'It returns nothing now, where it returned rows when it was approved.', path: 'blocks/net_sales_by_channel.dql', sentTo: [{ view: 'SALES.RETAIL.STORE_VIEW', entry: 'ZLENS_NET_SALES_BY_CHANNEL' }] })} onWithdraw={async () => undefined} t={t} />));
    expect(shown).toContain('ZLENS_NET_SALES_BY_CHANNEL stays in STORE_VIEW until its removal script is applied there, so Cortex Analyst and agents can still answer from it. Prepare it below.');
    const notSent = text(renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'held', detail: 'x', path: 'blocks/net_sales_by_channel.dql' })} t={t} />));
    expect(notSent).not.toContain('stays in');
  });

  it('read-only: says what it found, with no actions', () => {
    const html = text(renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'held', detail: 'Column NET_SALES in SALES_LINES is now text.' })} t={t} />));
    expect(html).toContain('Held: Column NET_SALES in SALES_LINES is now text.');
    expect(html).not.toMatch(/Edit|Certify again|Withdraw/);
  });

  it('a note shows as a note, never as a hold', () => {
    const html = renderToStaticMarkup(<KeepRightCard answer={answer({ outcome: 'note', oldTotals: { NET_SALES: 100 }, newTotals: { NET_SALES: 102 }, foundAt: '2026-12-14T06:00:00.000Z' })} onEdit={noop} onCertifyAgain={noop} t={t} />);
    expect(html).toContain('data-testid="keep-right-note"');
    expect(html).not.toContain('keep-right-held');
    expect(text(html)).not.toMatch(/Held|Certify again|Withdraw/);
  });

  it('ok, unchanged, a first check or not checked show nothing', () => {
    for (const outcome of ['ok', 'unchanged', 'first_check', 'not_checked']) {
      expect(renderToStaticMarkup(<KeepRightCard answer={answer({ outcome, detail: 'Not checked this time: it did not finish.' })} onEdit={noop} t={t} />)).toBe('');
    }
  });
});

describe('the bar: the Held count, the last check and Check now', () => {
  const state = (answers: KeepRightAnswer[], running = false): KeepRightState => ({ managed: true, read: 'ok', running, answers, lastRun: null });

  it('counts the held answers, not the notes', () => {
    const html = text(renderToStaticMarkup(<KeepRightBar state={state([answer({ outcome: 'held' }), answer({ name: 'b', outcome: 'held' }), answer({ name: 'c', outcome: 'note' }), answer({ name: 'd' })])} checking={false} onCheckNow={noop} t={t} />));
    expect(html).toContain('Held (2)');
    expect(html).toContain('No check has run yet.');
    expect(html).toContain('Check now');
  });

  it('shows Checking while a check runs', () => {
    expect(text(renderToStaticMarkup(<KeepRightBar state={state([], true)} checking={false} onCheckNow={noop} t={t} />))).toContain('Checking');
    expect(text(renderToStaticMarkup(<KeepRightBar state={state([])} checking onCheckNow={noop} t={t} />))).toContain('Checking');
  });

  it('Check now starts the check and reads the outcomes from the app\'s routes', async () => {
    const calls: Array<[string, string]> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([String(url), init?.method ?? 'GET']);
      const body = String(url).endsWith('/check')
        ? { managed: true, started: true, running: true }
        : { managed: true, read: 'ok', running: false, answers: [answer({ outcome: 'held', detail: 'x' })], lastRun: null };
      return new Response(JSON.stringify(body), { status: String(url).endsWith('/check') ? 202 : 200, headers: { 'Content-Type': 'application/json' } });
    }));
    expect(await checkKeepRightNow()).toEqual({ started: true, running: true });
    const read = await fetchKeepRight();
    expect(read?.answers).toHaveLength(1);
    expect(calls.map(([url, method]) => `${method} ${url.replace(/^https?:\/\/[^/]+/, '')}`)).toEqual(['POST /api/snowflake-app/keep-right/check', 'GET /api/snowflake-app/keep-right']);
  });

  it('outside the app the route answers 404 and the page has nothing to show', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ managed: false, error: 'The keep-right check is part of the ZLens app for Snowflake.' }), { status: 404, headers: { 'Content-Type': 'application/json' } })));
    expect(await fetchKeepRight()).toBeNull();
  });
});

describe('Saved queries lists a held answer under Certified, as held', () => {
  const block = (name: string, extra: Partial<BlockEntry> = {}): BlockEntry => ({ name, domain: 'sales', status: 'certified', owner: 'analytics', tags: [], path: `blocks/${name}.dql`, lastModified: '2026-12-14T06:00:00Z', description: '', ...extra });
  const blocks = [
    block('net_sales_by_channel', { status: 'pending_recertification', keepRightHold: { reason: 'Column NET_SALES in SALES_LINES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 2 } }),
    block('orders_by_store'),
    block('edited_after_certify', { status: 'pending_recertification' }),
  ];

  it('in Certified with the state Held, not among the drafts; an edited one stays a draft', () => {
    const certified = savedQueryRows({ blocks, metricDrafts: [], runs: [], tab: 'certified', kind: 'all' });
    expect(certified.map((row) => [row.name, row.state])).toEqual([['net_sales_by_channel', 'Held'], ['orders_by_store', 'Certified']].sort((a, b) => a[0]!.localeCompare(b[0]!)));
    const drafts = savedQueryRows({ blocks, metricDrafts: [], runs: [], tab: 'drafts', kind: 'all' });
    expect(drafts.map((row) => [row.name, row.state])).toEqual([['edited_after_certify', 'Changed since certified']]);
  });

  it('names each certified query\'s version and who approved it (run 25, C7)', () => {
    const listed = savedQueryRows({
      blocks: [
        block('orders_by_store', { owner: 'DATA_LEAD', sourceQuestion: 'Which stores sold the most?', certification: { version: 3, approver: 'DATA_LEAD' } }),
        block('net_sales_by_channel', { status: 'pending_recertification', keepRightHold: { reason: 'Column NET_SALES in SALES_LINES is now text.', version: 2 }, certification: { version: 2, approver: 'Jo Smith' } }),
      ],
      metricDrafts: [], runs: [], tab: 'certified', kind: 'all',
    });
    expect(listed.map((row) => [row.name, row.certifiedLine])).toEqual([['net_sales_by_channel', 'Certified v2, approved by Jo Smith'], ['orders_by_store', 'Certified v3, approved by DATA_LEAD']]);
    const shown = text(renderToStaticMarkup(<SavedQueryListRow row={listed[1]!} first actionLabel="Open" onOpen={noop} buttonStyle={{}} t={t} />));
    expect(shown).toContain('From Ask · saved by DATA_LEAD · Certified v3, approved by DATA_LEAD');
    expect(text(renderToStaticMarkup(<SavedQueryListRow row={listed[0]!} first actionLabel="Open" onOpen={noop} buttonStyle={{}} t={t} />))).toContain('Certified v2, approved by Jo Smith · held, not certified now');
    expect(certifiedVersionLine({ version: 4 })).toBe('Certified v4');
    expect(certifiedVersionLine({ approver: 'Jo Smith' })).toBe('Approved by Jo Smith');
    expect(certifiedVersionLine(undefined)).toBeUndefined();
    // A draft never carries the line, and outside the app the server sends no certification.
    expect(savedQueryRows({ blocks: [block('a_draft', { status: 'draft', certification: { version: 1, approver: 'Jo Smith' } })], metricDrafts: [], runs: [], tab: 'drafts', kind: 'all' })[0]?.certifiedLine).toBeUndefined();
    expect(savedQueryRows({ blocks: [block('orders_by_store')], metricDrafts: [], runs: [], tab: 'certified', kind: 'all' })[0]?.certifiedLine).toBeUndefined();
  });

  it('with the switch off nothing has a hold, so the lists are as before, and the page shows no keep-right bar', () => {
    const plain = blocks.map(({ keepRightHold: _hold, ...rest }) => rest);
    expect(savedQueryRows({ blocks: plain, metricDrafts: [], runs: [], tab: 'certified', kind: 'all' }).map((row) => row.name)).toEqual(['orders_by_store']);
    expect(savedQueryRows({ blocks: plain, metricDrafts: [], runs: [], tab: 'drafts', kind: 'all' }).map((row) => row.state)).toEqual(['Changed since certified', 'Changed since certified']);
    const html = renderToStaticMarkup(<SavedQueriesHome onAskAi={noop} onReviewMetricDraft={noop} onEditSavedQuery={noop} onCertifySavedQuery={noop} t={t} />);
    expect(html).not.toMatch(/keep-right|Check now|Held \(/);
  });
});
