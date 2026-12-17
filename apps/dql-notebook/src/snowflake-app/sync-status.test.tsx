import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { themes } from '../themes/notebook-theme';
import { SemanticViewImportView, type SemanticViewsImportResponse } from '../components/modals/SemanticViewImportCard';
import { SendToSemanticViewView } from './SendToSemanticView';
import { SentFromZlensList, SyncStatusLines } from './SyncStatus';
import type { SendBackOverview } from './send-back';
import {
  syncDetail,
  syncDifferenceLines,
  syncImportLine,
  syncSummaryLine,
  syncViewName,
  type VerifiedQuerySync,
  type VerifiedQuerySyncSummary,
} from './sync-status';

// Times show on the reader's clock (local-time.ts); these lines are read on a UTC clock unless a test moves it.
const readerClock = process.env.TZ;
beforeAll(() => { process.env.TZ = 'UTC'; });
afterAll(() => { if (readerClock === undefined) delete process.env.TZ; else process.env.TZ = readerClock; });

/**
 * Whether the answers ZLens sent are in the semantic views, on the page, in the ZLens app for Snowflake only: the
 * certified answer's page, the check-up list (Saved queries » Drafts » From Snowflake) and the import card. Made-up
 * names.
 */
const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const READ_AT = '2026-12-10T12:00:00.000Z';
const row = (view: string, status: VerifiedQuerySync['status'], overrides: Partial<VerifiedQuerySync> = {}): VerifiedQuerySync => ({
  view,
  entry: 'ZLENS_NET_SALES_Q1',
  status,
  answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1' },
  certifiedVersion: 1,
  lastSend: { action: 'add', mode: 'script', version: 1, preparedAt: '2026-12-09T10:00:00.000Z', preparedBy: 'JSMITH' },
  readAt: READ_AT,
  ...overrides,
});
const FINANCE = 'DEMO_DB.FIN.FINANCE_SV';
const SALES = 'DEMO_DB.ERP.SALES_SV';
const summary = (overrides: Partial<VerifiedQuerySyncSummary>): VerifiedQuerySyncSummary => ({
  total: 0, inSync: 0, notApplied: 0, olderVersion: 0, lineOutOfDate: 0, changedInSnowflake: 0, notCertified: 0, notSentHere: 0, ...overrides,
});

describe('the words', () => {
  it('one line per answer: "FINANCE_SV: Certified v1, in sync. SALES_SV: not applied yet."', () => {
    expect(syncSummaryLine([row(FINANCE, 'in_sync', { viewVersion: 1 }), row(SALES, 'not_applied')])).toBe('FINANCE_SV: Certified v1, in sync. SALES_SV: not applied yet.');
    expect(syncSummaryLine([row(SALES, 'older_version', { viewVersion: 1, certifiedVersion: 2 })])).toBe('SALES_SV: older version: it holds Certified v1, and v2 is certified.');
    expect(syncSummaryLine([row(SALES, 'changed_in_snowflake')])).toBe('SALES_SV: changed in Snowflake.');
    expect(syncSummaryLine([row(SALES, 'not_certified', { certifiedVersion: undefined })])).toBe('SALES_SV: still holds ZLENS_NET_SALES_Q1, and the answer is no longer certified.');
    expect(syncSummaryLine([row(SALES, 'not_sent_here', { answer: undefined })])).toBe('SALES_SV: holds ZLENS_NET_SALES_Q1, which this app did not send.');
    // Two views with one name are named in full.
    expect(syncViewName(SALES, [row(SALES, 'in_sync'), row('DEMO_DB.OTHER.SALES_SV', 'in_sync')])).toBe(SALES);
    expect(syncViewName(SALES, [row(SALES, 'in_sync'), row(FINANCE, 'in_sync')])).toBe('SALES_SV');
  });

  it('what to know or do next, per status', () => {
    expect(syncDetail(row(SALES, 'in_sync'))).toBeNull();
    expect(syncDetail(row(SALES, 'not_applied'))).toBe('The script to add ZLENS_NET_SALES_Q1 (Certified v1) was prepared on 9 Dec 2026; the import of 10 Dec 2026 did not find it in the view. Run the script, then import the view again.');
    expect(syncDetail(row(SALES, 'not_applied', { lastSend: { action: 'add', mode: 'git', version: 1, preparedAt: '2026-12-09T10:00:00.000Z' } })))
      .toBe('The Git entry to add ZLENS_NET_SALES_Q1 (Certified v1) was prepared on 9 Dec 2026; the import of 10 Dec 2026 did not find it in the view. Deploy the entry, then import the view again.');
    expect(syncDetail(row(SALES, 'not_applied', { sentAfterRead: true, lastSend: { action: 'add', mode: 'script', version: 1, preparedAt: '2026-12-10T13:00:00.000Z' } })))
      .toBe('The script to add ZLENS_NET_SALES_Q1 (Certified v1) was prepared on 10 Dec 2026, after the import of 10 Dec 2026 read the view. Import the view again once it is applied.');
    // A deploy dropped it.
    expect(syncDetail(row(SALES, 'not_applied', { lastSeenAt: '2026-12-08T12:00:00.000Z' })))
      .toBe("It was in the view on 8 Dec 2026 and the import of 10 Dec 2026 did not find it: a deploy may have replaced the view without it. Prepare it again, or add it back to the view's file.");
    expect(syncDetail(row(SALES, 'older_version', { viewVersion: 1, certifiedVersion: 2 }))).toBe('Prepare it again to send v2.');
    expect(syncDetail(row(SALES, 'older_version', { viewVersion: 1, certifiedVersion: 2, lastSend: { action: 'replace', mode: 'script', version: 2, preparedAt: '2026-12-10T09:00:00.000Z' } })))
      .toBe('The script to replace ZLENS_NET_SALES_Q1 (Certified v2) was prepared on 10 Dec 2026 and is not applied yet.');
    expect(syncDetail(row(SALES, 'changed_in_snowflake'))).toBe('ZLENS_NET_SALES_Q1 in the view is not what ZLens sent. Prepare it again to put the certified answer back, or ask who changed it.');
    expect(syncDetail(row(SALES, 'not_certified'))).toBe("Its removal can be prepared on the saved query's page.");
    expect(syncDetail(row(SALES, 'not_certified', { lastSend: { action: 'remove', mode: 'script', preparedAt: '2026-12-10T09:00:00.000Z' } })))
      .toBe('The script to remove ZLENS_NET_SALES_Q1 was prepared on 10 Dec 2026 and is not applied yet.');
    expect(syncDetail(row(SALES, 'not_sent_here', { answer: undefined, lastSend: undefined, verifiedBy: 'Ana via ZLens, Certified v3' })))
      .toBe("This app has no record of sending it: another ZLens app may have, or this app's own state was reset. Verified by: Ana via ZLens, Certified v3.");
  });

  it('Certified line out of date: sent before ZLens wrote the line, or certified again since, or prepared again', () => {
    const before = row(SALES, 'line_out_of_date', { viewVersion: 1, certifiedLine: 'Certified: net_sales_q1 (v1). Approved by Dana Lee, 9 Dec 2026.' });
    expect(syncSummaryLine([before])).toBe('SALES_SV: sent without the Certified line.');
    expect(syncDetail(before)).toBe('It was sent before ZLens added the Certified line to its verified queries, so an agent that answers from it gives no line. Prepare it again to send it with the line.');
    const again = row(SALES, 'line_out_of_date', {
      viewVersion: 1,
      sentLine: 'Certified: net_sales_q1 (v1). Approved by Dana Lee, 9 Dec 2026.',
      certifiedLine: 'Certified: net_sales_q1 (v1). Approved by Ana Diaz, 11 Dec 2026.',
    });
    expect(syncSummaryLine([again])).toBe('SALES_SV: its Certified line is out of date.');
    expect(syncDetail(again)).toBe('It was sent with "Certified: net_sales_q1 (v1). Approved by Dana Lee, 9 Dec 2026.", and the answer is now "Certified: net_sales_q1 (v1). Approved by Ana Diaz, 11 Dec 2026.". Prepare it again to send the new line.');
    expect(syncDetail(row(SALES, 'line_out_of_date', { sentAgain: true, lastSend: { action: 'replace', mode: 'script', version: 1, preparedAt: '2026-12-11T09:00:00.000Z' } })))
      .toBe('The script to replace ZLENS_NET_SALES_Q1 (Certified v1) was prepared on 11 Dec 2026 and is not applied yet.');
    expect(syncImportLine(summary({ total: 3, inSync: 1, lineOutOfDate: 2 }))).toBe("ZLens's answers in these views: 1 in sync, 2 with the Certified line out of date.");
    for (const value of [syncDetail(before), syncDetail(again), syncSummaryLine([before, again])]) expect(value).not.toMatch(/[\u2014\u2013]/);
  });

  it('Changed in Snowflake shows the difference, field by field', () => {
    expect(syncDifferenceLines(row(SALES, 'changed_in_snowflake', {
      differences: [
        { field: 'sql', sent: 'SELECT SUM(line_net_sales)\n  FROM __sales', inView: 'SELECT SUM(line_net_sales) * 1.1 FROM __sales' },
        { field: 'verified_by', sent: 'Finance lead via ZLens, Certified v1', inView: '' },
        { field: 'verified_at', sent: '2026-12-09T08:00:00.000Z', inView: '2026-12-09T08:01:40.000Z' },
      ],
    }))).toEqual([
      'SQL: ZLens sent "SELECT SUM(line_net_sales) FROM __sales"; the view has "SELECT SUM(line_net_sales) * 1.1 FROM __sales".',
      'Verified by: ZLens sent "Finance lead via ZLens, Certified v1"; the view has nothing.',
      'Verified at: ZLens sent 9 Dec 2026, 08:00:00; the view has 9 Dec 2026, 08:01:40.',
    ]);
  });

  it('a removal not applied yet: on a certified answer taken out of a view, and where the page shows the removal below', () => {
    const removal = { action: 'remove' as const, mode: 'script' as const, preparedAt: '2026-12-11T09:00:00.000Z', preparedBy: 'JSMITH' };
    expect(syncSummaryLine([row(SALES, 'not_applied', { lastSend: removal, sentAfterRead: true })])).toBe('SALES_SV: its removal is not applied yet.');
    expect(syncDetail(row(SALES, 'not_applied', { lastSend: removal, sentAfterRead: true })))
      .toBe('The script to remove ZLENS_NET_SALES_Q1 was prepared on 11 Dec 2026, after the import of 10 Dec 2026 read the view. Import the view again once it is applied.');
    expect(syncDetail(row(SALES, 'not_applied', { lastSend: removal, readAt: '2026-12-12T09:00:00.000Z' })))
      .toBe('The script to remove ZLENS_NET_SALES_Q1 was prepared on 11 Dec 2026; the import of 12 Dec 2026 still found it in the view. Run the script, then import the view again.');
    // On the page (or the held card) the removal is right below; the check-up list sends to the page.
    expect(syncDetail(row(SALES, 'not_certified'), 'page')).toBe('Prepare its removal script below.');
    expect(syncDetail(row(SALES, 'not_certified'))).toBe("Its removal can be prepared on the saved query's page.");
  });

  it('the import card\'s line counts them; nothing when none were sent', () => {
    expect(syncImportLine(summary({ total: 3, inSync: 1, notApplied: 1, changedInSnowflake: 1 }))).toBe("ZLens's answers in these views: 1 in sync, 1 not applied yet, 1 changed in Snowflake.");
    expect(syncImportLine(summary({ total: 3, olderVersion: 2, notCertified: 1 }))).toBe("ZLens's answers in these views: 2 older versions, 1 no longer certified.");
    expect(syncImportLine(summary({}))).toBeNull();
  });
});

describe('a certified answer\'s page', () => {
  const overview = (overrides: Partial<SendBackOverview> = {}): SendBackOverview => ({
    answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', entryName: 'ZLENS_NET_SALES_Q1', certified: true, question: 'What was net sales in Q1 2025?' },
    views: [
      { view: FINANCE, deployment: 'snowflake', last: null, canRemove: false },
      { view: SALES, deployment: 'git', last: null, canRemove: false },
    ],
    ...overrides,
  });
  const render = (value: SendBackOverview) => text(renderToStaticMarkup(
    <SendToSemanticViewView overview={value} state={{}} onPrepare={noop} onChoose={noop} onChangeChoice={noop} t={t} />,
  ));

  it('says, beside Send to a semantic view, which view holds it and whether it is in sync', () => {
    const shown = render(overview({ sync: [row(FINANCE, 'in_sync', { viewVersion: 1 }), row(SALES, 'not_applied', { lastSend: { action: 'add', mode: 'git', version: 1, preparedAt: '2026-12-09T10:00:00.000Z' } })] }));
    expect(shown).toContain('Send to a semantic view In the views, as the last import read them: FINANCE_SV: Certified v1, in sync. SALES_SV: not applied yet.');
    expect(shown).toContain('SALES_SV: The Git entry to add ZLENS_NET_SALES_Q1 (Certified v1) was prepared on 9 Dec 2026; the import of 10 Dec 2026 did not find it in the view. Deploy the entry, then import the view again.');
    // The send-back list stays as it was.
    expect(shown).toContain('DEMO_DB.ERP.SALES_SV Deployed from Git · change Prepare');
    expect(shown).not.toMatch(/[—–]/);
  });

  it('shows the difference when the entry was changed in Snowflake', () => {
    const shown = render(overview({ sync: [row(SALES, 'changed_in_snowflake', { differences: [{ field: 'question', sent: 'What was net sales in Q1 2025?', inView: 'Net sales in Q1?' }] })] }));
    expect(shown).toContain('SALES_SV: changed in Snowflake.');
    expect(shown).toContain('Question: ZLens sent "What was net sales in Q1 2025?"; the view has "Net sales in Q1?".');
  });

  it('an answer no longer certified: the status shows even when its removal was already prepared', () => {
    const withdrawn = overview({
      answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', certified: false },
      views: [{ view: SALES, deployment: 'snowflake', last: null, canRemove: false }],
      sync: [row(SALES, 'not_certified', { certifiedVersion: undefined, viewVersion: 1, lastSend: { action: 'remove', mode: 'script', preparedAt: '2026-12-10T09:00:00.000Z' } })],
    });
    const shown = render(withdrawn);
    expect(shown).toContain('SALES_SV: still holds ZLENS_NET_SALES_Q1, and the answer is no longer certified.');
    expect(shown).toContain('The script to remove ZLENS_NET_SALES_Q1 was prepared on 10 Dec 2026 and is not applied yet.');
    expect(shown).not.toContain('Prepare removal');
    // Nothing sent and nothing in the views: nothing shows, as before.
    expect(render(overview({ answer: { path: 'p', certified: false }, sync: [] }))).toBe('');
    expect(renderToStaticMarkup(<SyncStatusLines rows={[]} t={t} />)).toBe('');
  });
});

describe('the check-up list and the import card', () => {
  it('lists every answer ZLens sent with its status, and opens the answer', () => {
    const html = renderToStaticMarkup(<SentFromZlensList rows={[
      row(FINANCE, 'in_sync', { viewVersion: 1 }),
      row(SALES, 'older_version', { viewVersion: 1, certifiedVersion: 2 }),
      row(SALES, 'not_sent_here', { entry: 'ZLENS_MARGIN', answer: undefined, lastSend: undefined }),
      row(FINANCE, 'line_out_of_date', { entry: 'ZLENS_MARGIN_Q1', viewVersion: 1 }),
    ]} onOpen={noop} t={t} />);
    const shown = text(html);
    expect(shown).toContain('FINANCE_SV · ZLENS_MARGIN_Q1 · net_sales_q1 : Certified line out of date. It was sent before ZLens added the Certified line to its verified queries');
    expect(shown).toContain("Sent from ZLens Certified answers ZLens sent to these views, as the last import read each view. They are ZLens's own, not drafts.");
    expect(shown).toContain('FINANCE_SV · ZLENS_NET_SALES_Q1 · net_sales_q1 : In sync. Certified v1.');
    expect(shown).toContain('SALES_SV · ZLENS_NET_SALES_Q1 · net_sales_q1 : Older version. It holds Certified v1, and v2 is certified. Prepare it again to send v2.');
    expect(shown).toContain('SALES_SV · ZLENS_MARGIN : Not sent from here.');
    expect(html.match(/data-testid="sent-from-zlens-row"/g)).toHaveLength(4);
    expect(renderToStaticMarkup(<SentFromZlensList rows={[]} onOpen={noop} t={t} />)).toBe('');
  });

  it('the import card says how many are in sync', () => {
    const result: SemanticViewsImportResponse = {
      counts: { metric: 1 }, skippedViews: [], unreadableBaseTables: [], removedViews: [],
      views: [{ view: SALES, imported: { tables: 1, relationships: 0, dimensions: 2, metrics: 1, nonAdditiveMetrics: 0 }, leftOut: [], warnings: [] }],
      sync: { rows: [row(SALES, 'in_sync')], summary: summary({ total: 1, inSync: 1 }) },
    };
    const render = (value: SemanticViewsImportResponse) => text(renderToStaticMarkup(
      <SemanticViewImportView t={t} open loading={false} list={{ grant: 'g', views: [] }} chosen={new Set()} importing={false} result={value} error={null} onOpen={noop} onToggle={noop} onImport={noop} onRefresh={noop} />,
    ));
    expect(render(result)).toContain("ZLens's answers in these views: 1 in sync. Each certified answer's page says which view holds which version.");
    const { sync: _sync, ...without } = result;
    expect(render(without)).not.toContain("ZLens's answers");
  });

  it('the list and the page lines are the app\'s only', () => {
    const home = readFileSync(fileURLToPath(new URL('../components/block-studio/SavedQueriesHome.tsx', import.meta.url)), 'utf-8');
    expect(home).toMatch(/\{showFromSnowflake \? \(\n\s+<SentFromZlensList/);
    expect(home.match(/<SentFromZlensList/g)).toHaveLength(1);
    expect(home).toMatch(/if \(!snowflakeApp\) \{\n\s+setVerified\(\[\]\);\n\s+setZlensSync\(\[\]\);/);
    // The page lines live in the send-back panel, which the page shows in the app only.
    const studio = readFileSync(fileURLToPath(new URL('../components/block-studio/BlockStudio.tsx', import.meta.url)), 'utf-8');
    expect(studio).toMatch(/\{snowflakeApp && blockPath && !proposed \? <SendToSemanticView blockPath=\{blockPath\} refreshKey=\{metadata\?\.reviewStatus \?\? ''\} t=\{t\} \/> : null\}/);
    expect(studio).not.toContain('SyncStatusLines');
  });
});
