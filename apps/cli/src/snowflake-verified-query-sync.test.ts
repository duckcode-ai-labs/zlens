import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SnowflakeQueryExecutor, SnowflakeVerifiedQuery } from '@zlens/core';
import { importSemanticViews } from './snowflake-semantic-views.js';
import type { SendBackRecord, SendBackRecordSend } from './snowflake-verified-query-send.js';
import {
  certifiedVersionIn,
  isZlensEntryName,
  readZlensEntriesRecord,
  recordZlensEntries,
  summarizeSync,
  syncForAnswer,
  verifiedQuerySync,
  ZLENS_ENTRIES_RECORD_PATH,
  type SyncAnswerState,
  type ViewZlensEntry,
  type ZlensEntriesRecord,
} from './snowflake-verified-query-sync.js';

/**
 * Sync status, in the ZLens app for Snowflake only: on each import, the view's ZLENS_ entries are compared with what
 * ZLens sent and with the answer's certified version now. They are never drafted as the customer's verified queries.
 * Snowflake's CA extension is not an entry. Made-up names; DESC rows in the shape of the live read of 10 Dec 2026.
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const project = () => {
  const root = mkdtempSync(join(tmpdir(), 'zlens-sync-'));
  roots.push(root);
  return root;
};

const VIEW = 'DEMO_DB.ERP.SALES_SV';
const READ_AT = '2026-12-10T12:00:00.000Z';
// What ZLens sends carries the Certified line as a column (D18 a). SQL_BEFORE is a send from before that.
const LINE_V1 = 'Certified: net_sales_q1 (v1). Approved by Finance lead, 9 Dec 2026.';
const LINE_V2 = 'Certified: net_sales_q1 (v2). Approved by Finance lead, 10 Dec 2026.';
const SQL_V1 = `SELECT SUM(line_net_sales) AS net_sales, '${LINE_V1}' AS certified FROM __sales WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'`;
const SQL_V2 = `SELECT ROUND(SUM(line_net_sales), 2) AS net_sales, '${LINE_V2}' AS certified FROM __sales WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'`;
const SQL_BEFORE = "SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'";
const QUESTION = 'What was net sales in the first quarter of 2025?';

const send = (overrides: Partial<SendBackRecordSend> & { version?: number } = {}): SendBackRecordSend => {
  const { version = 1, ...rest } = overrides;
  return {
    view: VIEW,
    entry: 'ZLENS_NET_SALES_Q1',
    action: 'add',
    mode: 'script',
    answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', question: QUESTION, version, certifiedAt: '2026-12-09T08:00:00.000Z' },
    preparedAt: '2026-12-10T09:00:00.000Z',
    preparedBy: 'JSMITH',
    yamlSha256: 'a'.repeat(64),
    sentYamlSha256: 'b'.repeat(64),
    sql: version === 1 ? SQL_V1 : SQL_V2,
    verifiedBy: `Finance lead via ZLens, Certified v${version}`,
    verifiedAt: version === 1 ? 1796803200 : 1796900000,
    certifiedLine: version === 1 ? LINE_V1 : LINE_V2,
    ...rest,
  };
};
/** A send made before ZLens wrote the Certified line: no line, and SQL without the column. */
const sendBefore = (overrides: Partial<SendBackRecordSend> = {}): SendBackRecordSend => {
  const { certifiedLine: _none, ...plain } = send({ sql: SQL_BEFORE, ...overrides });
  return plain;
};
const inView = (overrides: Partial<ViewZlensEntry> = {}): ViewZlensEntry => ({
  name: 'ZLENS_NET_SALES_Q1', question: QUESTION, sql: SQL_V1, verifiedBy: 'Finance lead via ZLens, Certified v1', verifiedAt: 1796803200, ...overrides,
});
const held = (entries: ViewZlensEntry[], extra: { readAt?: string; lastSeen?: Record<string, string>; view?: string } = {}): ZlensEntriesRecord => ({
  version: 1,
  views: { [extra.view ?? VIEW]: { readAt: extra.readAt ?? READ_AT, entries, lastSeen: extra.lastSeen ?? Object.fromEntries(entries.map((entry) => [entry.name.toUpperCase(), extra.readAt ?? READ_AT])) } },
});
const sends = (...items: SendBackRecordSend[]): SendBackRecord => ({ version: 1, views: {}, sends: items });
/** Certified now, at this version, with its line (the one ZLens sends now; none without History). */
const certified = (version?: number, line?: string): (path: string) => SyncAnswerState => () => {
  const certifiedLine = line ?? { 1: LINE_V1, 2: LINE_V2 }[version ?? 0];
  return { exists: true, certified: true, name: 'net_sales_q1', ...(version ? { version } : {}), ...(certifiedLine ? { certifiedLine } : {}) };
};

describe('the status of each answer ZLens sent, per view', () => {
  it('In sync: the view holds what ZLens sent for the certified version', () => {
    const rows = verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: certified(1) });
    expect(rows).toEqual([{
      view: VIEW,
      entry: 'ZLENS_NET_SALES_Q1',
      status: 'in_sync',
      answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1' },
      certifiedVersion: 1,
      viewVersion: 1,
      lastSend: { action: 'add', mode: 'script', version: 1, preparedAt: '2026-12-10T09:00:00.000Z', preparedBy: 'JSMITH' },
      readAt: READ_AT,
    }]);
  });

  it('In sync when Snowflake hands back the SQL with other white space, and when DDL left VERIFIED_BY out of a Git send', () => {
    const spaced = inView({ sql: `${SQL_V1.replace(' FROM ', '\n  FROM ').replace(' WHERE ', '\n WHERE ')};\n` });
    expect(verifiedQuerySync({ entries: held([spaced]), sends: sends(send()), answer: certified(1) })[0]!.status).toBe('in_sync');
    // DDL's VERIFIED_BY takes "(<purpose> = <contact>)", so the Git snippet's DDL form has none: Snowflake shows it empty.
    const ddl = inView({ verifiedBy: undefined });
    expect(verifiedQuerySync({ entries: held([ddl]), sends: sends(send({ mode: 'git' })), answer: certified(1) })[0]).toMatchObject({ status: 'in_sync', viewVersion: 1 });
    // A script send always carries it: a missing one is a change.
    expect(verifiedQuerySync({ entries: held([ddl]), sends: sends(send()), answer: certified(1) })[0]!.status).toBe('changed_in_snowflake');
  });

  it('Not applied yet: sent, and not in the view when it was read', () => {
    // The script was prepared before this import read the view, and is still not applied.
    const rows = verifiedQuerySync({ entries: held([]), sends: sends(send()), answer: certified(1) });
    expect(rows).toEqual([expect.objectContaining({ status: 'not_applied', entry: 'ZLENS_NET_SALES_Q1', certifiedVersion: 1, readAt: READ_AT })]);
    expect(rows[0]!.sentAfterRead).toBeUndefined();
    expect(rows[0]!.lastSeenAt).toBeUndefined();
    // Prepared after the import read the view: the view was not read since.
    const later = verifiedQuerySync({ entries: held([]), sends: sends(send({ preparedAt: '2026-12-10T13:00:00.000Z' })), answer: certified(1) });
    expect(later[0]).toMatchObject({ status: 'not_applied', sentAfterRead: true });
  });

  it('Not applied yet after a deploy dropped it: an earlier import found it, this one does not', () => {
    const rows = verifiedQuerySync({
      entries: held([], { readAt: '2026-12-11T12:00:00.000Z', lastSeen: { ZLENS_NET_SALES_Q1: '2026-12-10T12:00:00.000Z' } }),
      sends: sends(send()),
      answer: certified(1),
    });
    expect(rows[0]).toMatchObject({ status: 'not_applied', lastSeenAt: '2026-12-10T12:00:00.000Z', readAt: '2026-12-11T12:00:00.000Z' });
  });

  it('Older version: the view holds v1, and v2 is certified (whether v2 was prepared or not)', () => {
    // v2 certified in History; only v1 was ever sent.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: certified(2) })[0]).toMatchObject({ status: 'older_version', viewVersion: 1, certifiedVersion: 2 });
    // v2 prepared, not applied: the view still holds v1.
    const rows = verifiedQuerySync({ entries: held([inView()]), sends: sends(send(), send({ action: 'replace', version: 2 })), answer: certified(2) });
    expect(rows[0]).toMatchObject({ status: 'older_version', viewVersion: 1, certifiedVersion: 2, lastSend: { action: 'replace', version: 2 } });
    // Once v2 is applied, it is in sync.
    const applied = inView({ sql: SQL_V2, verifiedBy: 'Finance lead via ZLens, Certified v2', verifiedAt: 1796900000 });
    expect(verifiedQuerySync({ entries: held([applied]), sends: sends(send(), send({ action: 'replace', version: 2 })), answer: certified(2) })[0]).toMatchObject({ status: 'in_sync', viewVersion: 2 });
    // Without History, the certified version is the last one sent.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send(), send({ action: 'replace', version: 2 })), answer: certified() })[0]).toMatchObject({ status: 'older_version', certifiedVersion: 2 });
  });

  it('Changed in Snowflake: the entry is not what ZLens sent, and each field that differs is named', () => {
    const edited = inView({ sql: SQL_V1.replace('SUM(line_net_sales)', 'SUM(line_net_sales) * 1.1'), verifiedBy: 'Someone else' });
    const rows = verifiedQuerySync({ entries: held([edited]), sends: sends(send()), answer: certified(1) });
    expect(rows[0]).toMatchObject({ status: 'changed_in_snowflake' });
    expect(rows[0]!.viewVersion).toBeUndefined();
    expect(rows[0]!.differences).toEqual([
      { field: 'sql', sent: SQL_V1, inView: edited.sql },
      { field: 'verified_by', sent: 'Finance lead via ZLens, Certified v1', inView: 'Someone else' },
    ]);
    // The question and when it was verified, too; the version in "verified by" is still read.
    const reworded = inView({ question: 'Net sales in Q1 2025?', verifiedAt: 1796803300 });
    const second = verifiedQuerySync({ entries: held([reworded]), sends: sends(send()), answer: certified(1) })[0]!;
    expect(second).toMatchObject({ status: 'changed_in_snowflake', viewVersion: 1 });
    expect(second.differences).toEqual([
      { field: 'question', sent: QUESTION, inView: 'Net sales in Q1 2025?' },
      { field: 'verified_at', sent: '2026-12-09T08:00:00.000Z', inView: '2026-12-09T08:01:40.000Z' },
    ]);
  });

  it('chosen: an answer no longer certified (or gone) whose entry is still in the view is "no longer certified"', () => {
    const withdrawn = (path: string): SyncAnswerState => ({ exists: true, certified: false, name: path.includes('net') ? 'net_sales_q1' : 'x' });
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: withdrawn })[0]).toMatchObject({ status: 'not_certified', viewVersion: 1, lastSend: { action: 'add' } });
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: withdrawn })[0]!.certifiedVersion).toBeUndefined();
    // Its removal prepared and not applied yet.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send(), send({ action: 'remove' })), answer: withdrawn })[0]).toMatchObject({ status: 'not_certified', lastSend: { action: 'remove' } });
    // The saved query is gone from the project: the name comes from the send.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: () => ({ exists: false, certified: false }) })[0]).toMatchObject({ status: 'not_certified', answer: { name: 'net_sales_q1' } });
    // Removed, and gone from the view: nothing to say. Not certified and never applied: nothing either.
    expect(verifiedQuerySync({ entries: held([]), sends: sends(send(), send({ action: 'remove' })), answer: withdrawn })).toEqual([]);
    expect(verifiedQuerySync({ entries: held([]), sends: sends(send()), answer: withdrawn })).toEqual([]);
  });

  it('a certified answer taken out of a view (run 26, I1r): its removal is not applied yet while the view holds it, then gone', () => {
    const removal = send({ action: 'remove', preparedAt: '2026-12-10T13:00:00.000Z' });
    // Prepared after the import read the view: not read since.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send(), removal), answer: certified(1) })).toEqual([
      expect.objectContaining({ status: 'not_applied', sentAfterRead: true, certifiedVersion: 1, viewVersion: 1, lastSend: expect.objectContaining({ action: 'remove' }) }),
    ]);
    // An import after it still finds the entry: the owner has not run it.
    const stillThere = verifiedQuerySync({ entries: held([inView()], { readAt: '2026-12-11T12:00:00.000Z' }), sends: sends(send(), removal), answer: certified(1) });
    expect(stillThere).toEqual([expect.objectContaining({ status: 'not_applied', lastSend: expect.objectContaining({ action: 'remove' }) })]);
    expect(stillThere[0]!.sentAfterRead).toBeUndefined();
    // Applied: the view no longer holds it, and there is nothing to say.
    expect(verifiedQuerySync({ entries: held([], { readAt: '2026-12-11T12:00:00.000Z' }), sends: sends(send(), removal), answer: certified(1) })).toEqual([]);
  });

  it('chosen: a ZLENS_ entry this app never sent is "not sent from here", never drafted, with what the view holds', () => {
    const foreign = inView({ name: 'ZLENS_MARGIN', question: 'What was the margin?', verifiedBy: 'Ana via ZLens, Certified v3' });
    const rows = verifiedQuerySync({ entries: held([inView(), foreign]), sends: sends(send()), answer: certified(1) });
    expect(rows.map((row) => [row.entry, row.status])).toEqual([['ZLENS_NET_SALES_Q1', 'in_sync'], ['ZLENS_MARGIN', 'not_sent_here']]);
    expect(rows[1]).toEqual({ view: VIEW, entry: 'ZLENS_MARGIN', status: 'not_sent_here', readAt: READ_AT, question: 'What was the margin?', verifiedBy: 'Ana via ZLens, Certified v3', viewVersion: 3 });
    // An answer's page shows it only while the answer is certified and is sent under that name.
    expect(syncForAnswer(rows, { path: 'blocks/margin.dql', entryName: 'ZLENS_MARGIN', certified: true }).map((row) => row.entry)).toEqual(['ZLENS_MARGIN']);
    expect(syncForAnswer(rows, { path: 'blocks/margin.dql', entryName: 'ZLENS_MARGIN', certified: false })).toEqual([]);
    expect(syncForAnswer(rows, { path: 'blocks/net_sales_q1.dql', entryName: 'ZLENS_NET_SALES_Q1', certified: true }).map((row) => row.status)).toEqual(['in_sync']);
  });

  it('per view: names match in any case; only the views asked for; an answer renamed since is expected under its new entry only', () => {
    const other = 'DEMO_DB.FIN.FINANCE_SV';
    const record: ZlensEntriesRecord = {
      version: 1,
      views: {
        [VIEW]: { readAt: READ_AT, entries: [inView({ name: 'zlens_net_sales_q1' })], lastSeen: {} },
        [other]: { readAt: READ_AT, entries: [], lastSeen: {} },
      },
    };
    const rows = verifiedQuerySync({ entries: record, sends: sends(send({ view: VIEW.toLowerCase() }), send({ view: other })), answer: certified(1) });
    expect(rows.map((row) => `${row.view}: ${row.status}`)).toEqual([`${VIEW}: in_sync`, `${other}: not_applied`]);
    expect(verifiedQuerySync({ entries: record, sends: sends(send(), send({ view: other })), answer: certified(1), views: [other] }).map((row) => row.view)).toEqual([other]);
    // Renamed: sent as ZLENS_NET_SALES_Q1, then as ZLENS_Q1_NET_SALES. Only the new name is expected in the view.
    const renamed = verifiedQuerySync({ entries: held([]), sends: sends(send(), send({ entry: 'ZLENS_Q1_NET_SALES' })), answer: certified(1) });
    expect(renamed.map((row) => row.entry)).toEqual(['ZLENS_Q1_NET_SALES']);
    expect(summarizeSync(rows)).toEqual({ total: 2, inSync: 1, notApplied: 1, olderVersion: 0, lineOutOfDate: 0, changedInSnowflake: 0, notCertified: 0, notSentHere: 0 });
  });

  it('Certified line out of date: sent before ZLens wrote the line, until it is sent again and applied', () => {
    const old = inView({ sql: SQL_BEFORE });
    const rows = verifiedQuerySync({ entries: held([old]), sends: sends(sendBefore()), answer: certified(1) });
    expect(rows).toEqual([{
      view: VIEW,
      entry: 'ZLENS_NET_SALES_Q1',
      status: 'line_out_of_date',
      answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1' },
      certifiedVersion: 1,
      viewVersion: 1,
      lastSend: { action: 'add', mode: 'script', version: 1, preparedAt: '2026-12-10T09:00:00.000Z', preparedBy: 'JSMITH' },
      readAt: READ_AT,
      certifiedLine: LINE_V1,
    }]);
    // Without History the line now is not known: a send without one is still out of date.
    expect(verifiedQuerySync({ entries: held([old]), sends: sends(sendBefore()), answer: certified() })[0]).toMatchObject({ status: 'line_out_of_date' });
    // Prepared again with the line, not applied yet: the view still holds the old entry.
    const again = verifiedQuerySync({ entries: held([old]), sends: sends(sendBefore(), send({ action: 'replace', preparedAt: '2026-12-11T09:00:00.000Z' })), answer: certified(1) })[0]!;
    expect(again).toMatchObject({ status: 'line_out_of_date', sentAgain: true, lastSend: { action: 'replace' } });
    expect(again.sentLine).toBeUndefined();
    // Applied: in sync.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(sendBefore(), send({ action: 'replace' })), answer: certified(1) })[0]).toMatchObject({ status: 'in_sync', viewVersion: 1 });
  });

  it('Certified line out of date: certified again by someone else or on another day, at the same version', () => {
    const now = 'Certified: net_sales_q1 (v1). Approved by Dana Lee, 11 Dec 2026.';
    const rows = verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: certified(1, now) });
    expect(rows[0]).toMatchObject({ status: 'line_out_of_date', sentLine: LINE_V1, certifiedLine: now, viewVersion: 1, certifiedVersion: 1 });
    expect(rows[0]!.sentAgain).toBeUndefined();
    // A new certified version says more: older version.
    expect(verifiedQuerySync({ entries: held([inView()]), sends: sends(send()), answer: certified(2) })[0]).toMatchObject({ status: 'older_version' });
    // Sent again with the new line and applied: in sync.
    const resent = send({ action: 'replace', sql: SQL_V1.replace(LINE_V1, now), certifiedLine: now, verifiedBy: 'Dana Lee via ZLens, Certified v1', verifiedAt: 1796990000 });
    const applied = inView({ sql: resent.sql!, verifiedBy: resent.verifiedBy!, verifiedAt: 1796990000 });
    expect(verifiedQuerySync({ entries: held([applied]), sends: sends(send(), resent), answer: certified(1, now) })[0]).toMatchObject({ status: 'in_sync' });
  });

  it('an entry whose SQL could not carry the line: in sync while its line is the answer\'s, out of date once certified again', () => {
    const plain = send({ sql: SQL_BEFORE, lineLeftOut: 'it combines queries with UNION, INTERSECT or EXCEPT' });
    const entries = held([inView({ sql: SQL_BEFORE })]);
    expect(verifiedQuerySync({ entries, sends: sends(plain), answer: certified(1) })[0]).toMatchObject({ status: 'in_sync' });
    expect(verifiedQuerySync({ entries, sends: sends(plain), answer: certified(1, 'Certified: net_sales_q1 (v1). Approved by Dana Lee, 11 Dec 2026.') })[0]).toMatchObject({ status: 'line_out_of_date', sentLine: LINE_V1 });
    // Counted on their own.
    const rows = verifiedQuerySync({ entries: held([inView({ sql: SQL_BEFORE })]), sends: sends(sendBefore()), answer: certified(1) });
    expect(summarizeSync(rows)).toMatchObject({ total: 1, inSync: 0, lineOutOfDate: 1 });
  });

  it('reads the version and the ZLENS_ prefix as Snowflake gives them', () => {
    expect(certifiedVersionIn('Finance lead via ZLens, Certified v12')).toBe(12);
    expect(certifiedVersionIn('Finance lead')).toBeUndefined();
    expect(isZlensEntryName('zlens_net_sales')).toBe(true);
    expect(isZlensEntryName('NET_SALES_ZLENS_')).toBe(false);
  });
});

describe('what the import keeps of the views\' ZLENS_ entries', () => {
  const query = (view: string, name: string, extra: Partial<SnowflakeVerifiedQuery> = {}): SnowflakeVerifiedQuery => ({
    name, view, objectId: `"${view.split('.').join('"."')}".${name}`, question: `${name}?`, sql: 'SELECT 1', ...extra,
  });

  it('only ZLENS_ entries; a view not read keeps what was found before; a view no longer chosen is forgotten', () => {
    const root = project();
    const a = 'DEMO_DB.ERP.SALES_SV';
    const b = 'DEMO_DB.FIN.FINANCE_SV';
    const c = 'DEMO_DB.OPS.OPS_SV';
    recordZlensEntries(root, {
      read: [a, b, c], chosen: [a, b, c], now: new Date(READ_AT),
      queries: [query(a, 'ZLENS_ONE', { verifiedBy: 'X via ZLens, Certified v1', verifiedAt: 1 }), query(a, 'THEIRS'), query(b, 'ZLENS_TWO'), query(c, 'ZLENS_THREE')],
    });
    const second = recordZlensEntries(root, { read: [a], chosen: [a, b], now: new Date('2026-12-11T12:00:00.000Z'), queries: [] });
    expect(second.views[a]).toEqual({ readAt: '2026-12-11T12:00:00.000Z', entries: [], lastSeen: { ZLENS_ONE: READ_AT } });
    expect(second.views[b]).toEqual({ readAt: READ_AT, entries: [{ name: 'ZLENS_TWO', question: 'ZLENS_TWO?', sql: 'SELECT 1' }], lastSeen: { ZLENS_TWO: READ_AT } });
    expect(second.views[c]).toBeUndefined();
    expect(readZlensEntriesRecord(root)).toEqual(second);
  });
});

describe('the import: ZLENS_ entries are ZLens\'s own, never drafted, and give the sync status', () => {
  const row = (object_kind: string | null, object_name: string | null, parent_entity: string | null, property: string, property_value: string) => ({ object_kind, object_name, parent_entity, property, property_value });
  /** A view after a first ZLens apply: their entry, ZLens's entry, and Snowflake's CA extension. */
  const SALES_DESC = [
    row('TABLE', 'SALES', null, 'BASE_TABLE_DATABASE_NAME', 'DEMO_DB'),
    row('TABLE', 'SALES', null, 'BASE_TABLE_SCHEMA_NAME', 'ERP'),
    row('TABLE', 'SALES', null, 'BASE_TABLE_NAME', 'SALES_LINES'),
    row('TABLE', 'SALES', null, 'PRIMARY_KEY', '["SALES_LINE_ID"]'),
    row('DIMENSION', 'ORDER_DATE', 'SALES', 'EXPRESSION', 'ORDER_DATE'),
    row('FACT', 'LINE_NET_SALES', 'SALES', 'EXPRESSION', 'NET_SALES'),
    row('METRIC', 'TOTAL_NET_SALES', 'SALES', 'EXPRESSION', 'SUM(sales.line_net_sales)'),
    row('EXTENSION', 'CA', null, 'VALUE', '{"tables":[{"name":"SALES","dimensions":[{"name":"ORDER_DATE"}],"facts":[{"name":"LINE_NET_SALES"}],"metrics":[{"name":"TOTAL_NET_SALES"}]}]}'),
    row('AI_VERIFIED_QUERY', 'THEIR_NET_SALES_2024', null, 'SQL', "SELECT SUM(line_net_sales) AS net_sales FROM __sales WHERE order_date >= '2024-01-01' AND order_date < '2025-01-01'"),
    row('AI_VERIFIED_QUERY', 'THEIR_NET_SALES_2024', null, 'QUESTION', 'What was net sales in 2024?'),
    row('AI_VERIFIED_QUERY', 'THEIR_NET_SALES_2024', null, 'VERIFIED_AT', '1796000000'),
    row('AI_VERIFIED_QUERY', 'THEIR_NET_SALES_2024', null, 'VERIFIED_BY', 'Finance lead'),
    row('AI_VERIFIED_QUERY', 'ZLENS_NET_SALES_Q1', null, 'SQL', SQL_V1),
    row('AI_VERIFIED_QUERY', 'ZLENS_NET_SALES_Q1', null, 'ONBOARDING_QUESTION', 'FALSE'),
    row('AI_VERIFIED_QUERY', 'ZLENS_NET_SALES_Q1', null, 'QUESTION', QUESTION),
    row('AI_VERIFIED_QUERY', 'ZLENS_NET_SALES_Q1', null, 'VERIFIED_AT', '1796803200'),
    row('AI_VERIFIED_QUERY', 'ZLENS_NET_SALES_Q1', null, 'VERIFIED_BY', 'Finance lead via ZLens, Certified v1'),
  ];
  const metadata = (sent: string[] = [], options: { describeFails?: boolean } = {}): SnowflakeQueryExecutor => async (sql) => {
    sent.push(sql);
    if (sql.startsWith('DESC SEMANTIC VIEW "DEMO_DB"."ERP"."SALES_SV"')) {
      if (options.describeFails) throw new Error('Insufficient privileges to operate on semantic view');
      return { rows: SALES_DESC };
    }
    if (sql.startsWith('SELECT SYSTEM$READ_YAML')) return { rows: [{ VIEW_YAML: 'name: SALES_SV\ntables: []\n' }] };
    if (sql.startsWith('SHOW SEMANTIC DIMENSIONS')) return { rows: [] };
    throw new Error(`unexpected: ${sql}`);
  };
  const SALES = { database: 'DEMO_DB', schema: 'ERP', name: 'SALES_SV' };
  const writeSends = (root: string, record: SendBackRecord) => {
    mkdirSync(join(root, '.dql', 'local'), { recursive: true });
    writeFileSync(join(root, '.dql', 'local', 'snowflake-send-back.json'), JSON.stringify(record));
  };

  it('switched on: their entry drafted and run; ZLens\'s entry not drafted, not run, kept, and in sync; the CA extension ignored', async () => {
    const root = project();
    writeSends(root, sends(send()));
    const ran: string[] = [];
    const result = await importSemanticViews({
      executeQuery: metadata(), projectRoot: root, views: [SALES],
      verifiedQueries: {
        now: new Date(READ_AT),
        run: async (sql) => {
          ran.push(sql);
          return { columns: ['NET_SALES'], rows: [{ NET_SALES: 1250.5 }] };
        },
        sentAnswers: certified(1),
      },
    });
    expect(result.verifiedQueries!.summary).toMatchObject({ total: 1, drafted: 1, runs: 1 });
    expect(result.verifiedQueries!.queries.map((entry) => entry.name)).toEqual(['THEIR_NET_SALES_2024']);
    expect(ran).toHaveLength(1);
    expect(ran[0]).toContain("WHERE order_date >= '2024-01-01'");
    expect(existsSync(join(root, 'blocks', '_drafts', 'their_net_sales_2024.dql'))).toBe(true);
    expect(existsSync(join(root, 'blocks', '_drafts', 'zlens_net_sales_q1.dql'))).toBe(false);
    // Snowflake's own CA marker is not left out: it holds nothing to import.
    expect(result.views[0]!.leftOut).toEqual([]);
    expect(result.views[0]!.notes.join(' ')).not.toContain('EXTENSION');
    // Kept for the sync status, and in sync.
    expect(readZlensEntriesRecord(root).views[VIEW]).toEqual({
      readAt: READ_AT,
      entries: [{ name: 'ZLENS_NET_SALES_Q1', question: QUESTION, sql: SQL_V1, verifiedBy: 'Finance lead via ZLens, Certified v1', verifiedAt: 1796803200 }],
      lastSeen: { ZLENS_NET_SALES_Q1: READ_AT },
    });
    expect(result.sync!.rows).toEqual([expect.objectContaining({ view: VIEW, entry: 'ZLENS_NET_SALES_Q1', status: 'in_sync', viewVersion: 1, certifiedVersion: 1 })]);
    expect(result.sync!.summary).toMatchObject({ total: 1, inSync: 1 });
    // The check-up record holds their entry only.
    const record = JSON.parse(readFileSync(join(root, '.dql', 'local', 'snowflake-verified-queries.json'), 'utf-8')) as { queries: Array<{ name: string }> };
    expect(record.queries.map((entry) => entry.name)).toEqual(['THEIR_NET_SALES_2024']);
  });

  it('a draft an earlier import made of a ZLENS_ entry, unchanged since, is removed: it is ZLens\'s own answer', async () => {
    const root = project();
    const options = { now: new Date(READ_AT), run: async () => ({ columns: ['N'], rows: [{ N: 1 }] }) };
    // As an import before ZLens knew its own entries would have drafted it.
    const { draftVerifiedQueries } = await import('./snowflake-verified-queries.js');
    await draftVerifiedQueries({
      projectRoot: root, views: [VIEW], now: new Date(READ_AT),
      queries: [{ name: 'ZLENS_NET_SALES_Q1', objectId: '"DEMO_DB"."ERP"."SALES_SV".ZLENS_NET_SALES_Q1', view: VIEW, question: QUESTION, sql: SQL_V1, runnableSql: `WITH __sales AS (SELECT 1)\n${SQL_V1}` }],
    });
    expect(existsSync(join(root, 'blocks', '_drafts', 'zlens_net_sales_q1.dql'))).toBe(true);
    const result = await importSemanticViews({ executeQuery: metadata(), projectRoot: root, views: [SALES], verifiedQueries: options });
    expect(result.verifiedQueries!.removed).toEqual(['blocks/_drafts/zlens_net_sales_q1.dql']);
    expect(existsSync(join(root, 'blocks', '_drafts', 'zlens_net_sales_q1.dql'))).toBe(false);
    // Without the sent answers, the import gives no sync status; the entries are still kept.
    expect('sync' in result).toBe(false);
    expect(readZlensEntriesRecord(root).views[VIEW]!.entries).toHaveLength(1);
  });

  it('a view that could not be described was not read: what an earlier import found there stays, and its drafts too', async () => {
    const root = project();
    const options = { now: new Date(READ_AT), run: async () => ({ columns: ['N'], rows: [{ N: 1 }] }), sentAnswers: certified(1) };
    writeSends(root, sends(send()));
    await importSemanticViews({ executeQuery: metadata(), projectRoot: root, views: [SALES], verifiedQueries: options });
    const failed = await importSemanticViews({ executeQuery: metadata([], { describeFails: true }), projectRoot: root, views: [SALES], verifiedQueries: { ...options, now: new Date('2026-12-11T12:00:00.000Z') } });
    expect(failed.views[0]!.leftOut[0]).toMatchObject({ kind: 'view' });
    expect(failed.verifiedQueries!.removed).toEqual([]);
    expect(existsSync(join(root, 'blocks', '_drafts', 'their_net_sales_2024.dql'))).toBe(true);
    // Not "not applied yet": the view was not read, so the last read stands.
    expect(failed.sync!.rows).toEqual([expect.objectContaining({ status: 'in_sync', readAt: READ_AT })]);
  });

  it('switched off (the standard import): ZLENS_ entries are counted with theirs and left out with today\'s words, the CA extension too, nothing kept', async () => {
    const root = project();
    writeSends(root, sends(send()));
    const result = await importSemanticViews({ executeQuery: metadata(), projectRoot: root, views: [SALES] });
    expect(result.views[0]!.leftOut).toEqual([
      { kind: 'other', name: 'EXTENSION CA', reason: 'ZLens does not read EXTENSION objects yet' },
      { kind: 'verified_query', name: '2 verified queries', reason: 'verified queries are not imported yet' },
    ]);
    expect('verifiedQueries' in result).toBe(false);
    expect('sync' in result).toBe(false);
    expect(existsSync(join(root, ZLENS_ENTRIES_RECORD_PATH))).toBe(false);
    expect(existsSync(join(root, 'blocks'))).toBe(false);
  });
});
