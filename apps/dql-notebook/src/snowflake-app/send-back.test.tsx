import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { themes } from '../themes/notebook-theme';
import { SendToSemanticViewView, type SendToSemanticViewState } from './SendToSemanticView';
import { deploymentLine, lastSendLine, preparedLine, shownCell, staysInViewLine, type SendBackOverview, type SendBackPrepared } from './send-back';

// Times show on the reader's clock (local-time.ts); these lines are read on a UTC clock unless a test moves it.
const readerClock = process.env.TZ;
beforeAll(() => { process.env.TZ = 'UTC'; });
afterAll(() => { if (readerClock === undefined) delete process.env.TZ; else process.env.TZ = readerClock; });

/**
 * "Send to a semantic view" on a certified saved query's page, in the ZLens app for Snowflake only: the views, the
 * once-per-view question (Git or Snowflake), and what Prepare gives back. Made-up names.
 */
const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const overview = (overrides: Partial<SendBackOverview> = {}): SendBackOverview => ({
  answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', entryName: 'ZLENS_NET_SALES_Q1', certified: true, question: 'What was net sales in Q1 2025?' },
  views: [{ view: 'DEMO_DB.ERP.SALES_SV', deployment: null, last: null, canRemove: false }],
  ...overrides,
});
const render = (value: SendBackOverview, state: SendToSemanticViewState = {}) => renderToStaticMarkup(
  <SendToSemanticViewView overview={value} state={state} onPrepare={noop} onChoose={noop} onChangeChoice={noop} t={t} />,
);

const READY: Extract<SendBackPrepared, { status: 'ready' }> = {
  status: 'ready',
  view: 'DEMO_DB.ERP.SALES_SV',
  deployment: 'snowflake',
  action: 'add',
  entryName: 'ZLENS_NET_SALES_Q1',
  test: { same: true, detail: 'Both return the same value.', sql: 'WITH __lines AS (...) SELECT ...', view: { columns: ['NET_SALES'], rows: [{ NET_SALES: 1250.5 }], rowCount: 1 }, certified: { columns: ['NET_SALES'], rows: [{ NET_SALES: 1250.5 }], rowCount: 1 } },
  script: '-- ZLens: send certified answers to the semantic view DEMO_DB.ERP.SALES_SV\nEXECUTE IMMEDIATE $$\nBEGIN\n  RETURN 1;\nEND;\n$$;\n',
  scriptFileName: 'zlens_add_zlens_net_sales_q1.sql',
  preparedAt: '2026-12-10T10:00:00.000Z',
};

describe('the words', () => {
  it('says how a view is kept, and what was last prepared', () => {
    expect(deploymentLine(null)).toBe('Not chosen yet');
    expect(deploymentLine('git')).toBe('Deployed from Git');
    expect(lastSendLine({ view: 'V', entry: 'ZLENS_X', action: 'replace', mode: 'script', answer: { path: 'p', name: 'x' }, preparedAt: '2026-12-10T10:00:00.000Z', preparedBy: 'JSMITH' }))
      .toBe('Script prepared to replace ZLENS_X, 10 Dec 2026, by JSMITH.');
    expect(lastSendLine({ view: 'V', entry: 'ZLENS_X', action: 'add', mode: 'git', answer: { path: 'p', name: 'x' }, preparedAt: 'not a date' }))
      .toBe('Git entry prepared to add ZLENS_X.');
    expect(preparedLine(READY)).toBe('This script adds ZLENS_NET_SALES_Q1 in DEMO_DB.ERP.SALES_SV. Run it in a Snowsight worksheet as a role that owns the view. ZLens did not run it. If the view changed after ZLens read it, the script stops and changes nothing. The first time a view is applied this way, Snowflake also adds a CA extension to it; that is expected.');
    expect(preparedLine({ ...READY, deployment: 'git' })).toBe('Add this entry to DEMO_DB.ERP.SALES_SV in your repository, then deploy as you do. ZLens opens no pull request.');
    expect(shownCell(1250.5)).toBe('1,250.5');
    expect(shownCell(null)).toBe('');
  });
});

describe('the panel', () => {
  it('lists the imported views for a certified answer, with what it is sent as', () => {
    const shown = text(render(overview()));
    expect(shown).toContain('Send to a semantic view');
    expect(shown).toContain('It is sent as ZLENS_NET_SALES_Q1, with the question "What was net sales in Q1 2025?".');
    expect(shown).toContain('DEMO_DB.ERP.SALES_SV Not chosen yet Prepare');
  });

  it('shows nothing when the app imported no view, or the answer is not certified and nothing was sent', () => {
    expect(render(overview({ views: [] }))).toBe('');
    expect(render(overview({ answer: { path: 'p', certified: false } }))).toBe('');
  });

  it('asks once how the view is kept', () => {
    const shown = text(render(overview(), { choosing: 'DEMO_DB.ERP.SALES_SV' }));
    expect(shown).toContain('How is this view kept? ZLens asks once and remembers it for this view.');
    expect(shown).toContain('Changed in Snowflake People change it in Snowflake.');
    expect(shown).toContain('Deployed from Git Its YAML or DDL lives in a repository');
  });

  it('shows the script to copy or download, and the test that passed', () => {
    const html = render(overview({ views: [{ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: null, canRemove: false }] }), { result: READY });
    const shown = text(html);
    expect(shown).toContain('Changed in Snowflake · change');
    expect(shown).toContain('Test before sending: Both return the same value.');
    expect(shown).toContain('Script Copy Download');
    expect(html).toContain('EXECUTE IMMEDIATE $$');
    expect(html).not.toContain('send-back-line-note');
  });

  it('says the SQL carries the Certified line, and in one sentence when this answer goes without it', () => {
    expect(text(render(overview()))).toContain('Its SQL carries the Certified line as a column named certified, so agents can give the line with the number.');
    const lineNote = 'ZLens sends it without the Certified line as a column, because it combines queries with UNION, INTERSECT or EXCEPT.';
    const html = render(overview({ views: [{ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: null, canRemove: false }] }), { result: { ...READY, lineNote } });
    expect(html).toContain('data-testid="send-back-line-note"');
    expect(text(html)).toContain(`The first time a view is applied this way, Snowflake also adds a CA extension to it; that is expected. ${lineNote} Test before sending`);
    expect(lineNote).not.toMatch(/[\u2014\u2013]/);
  });

  it('shows the Git entry, the DDL clause and why VERIFIED_BY is not in it', () => {
    const git: SendBackPrepared = {
      ...READY,
      deployment: 'git',
      script: undefined,
      git: { entryYaml: '- name: ZLENS_NET_SALES_Q1\n', ddl: 'AI_VERIFIED_QUERIES (\n  ZLENS_NET_SALES_Q1 AS (...)\n)', ddlNote: "VERIFIED_BY is left out of the DDL: there it takes the form '(<purpose> = <contact>)', not a name.", fileName: 'zlens_net_sales_q1.yaml' },
    };
    const shown = text(render(overview(), { result: git }));
    expect(shown).toContain("Entry for verified_queries in the view's YAML Copy Download - name: ZLENS_NET_SALES_Q1");
    expect(shown).toContain('The same entry as DDL Copy AI_VERIFIED_QUERIES');
    expect(shown).toContain("VERIFIED_BY is left out of the DDL: there it takes the form '(<purpose> = <contact>)', not a name.");
    expect(shown).not.toContain('Script Copy');
  });

  it('says why it was not sent, with both answers when the test found a difference', () => {
    const refused: SendBackPrepared = {
      status: 'refused',
      view: 'DEMO_DB.ERP.SALES_SV',
      reason: 'The test before sending did not pass: in the view\'s names it does not return what the certified answer returns.',
      test: { ...READY.test!, same: false, detail: 'In the view\'s names it is 1,250.5; the certified answer gives 1,300.', certified: { columns: ['NET_SALES'], rows: [{ NET_SALES: 1300 }], rowCount: 1 } },
    };
    const shown = text(render(overview(), { result: refused }));
    expect(shown).toContain('Not sent to DEMO_DB.ERP.SALES_SV. The test before sending did not pass');
    expect(shown).toContain("In the view's names (1 row) NET_SALES 1,250.5");
    expect(shown).toContain('The certified answer (1 row) NET_SALES 1,300');
  });

  it('offers to remove the entry of an answer that is no longer certified', () => {
    const shown = text(render(overview({
      answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', certified: false },
      views: [
        { view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: { view: 'DEMO_DB.ERP.SALES_SV', entry: 'ZLENS_NET_SALES_Q1', action: 'add', mode: 'script', answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1' }, preparedAt: '2026-12-09T10:00:00.000Z' }, canRemove: true },
        { view: 'DEMO_DB.ERP.OTHER_SV', deployment: null, last: null, canRemove: false },
      ],
    })));
    expect(shown).toContain('This answer is no longer certified.');
    expect(shown).toContain('DEMO_DB.ERP.SALES_SV Changed in Snowflake · change Prepare removal');
    expect(shown).toContain('Script prepared to add ZLENS_NET_SALES_Q1, 9 Dec 2026.');
    expect(shown).not.toContain('OTHER_SV');
  });
});

describe('the removal script stays on screen (run 26: I12, I1r)', () => {
  const REMOVE: Extract<SendBackPrepared, { status: 'ready' }> = {
    status: 'ready',
    view: 'DEMO_DB.ERP.SALES_SV',
    deployment: 'snowflake',
    action: 'remove',
    entryName: 'ZLENS_NET_SALES_Q1',
    script: '-- ZLens: send certified answers to the semantic view DEMO_DB.ERP.SALES_SV\n-- What it does: removes verified query ZLENS_NET_SALES_Q1\nEXECUTE IMMEDIATE $$\nBEGIN\n  RETURN 1;\nEND;\n$$;\n',
    scriptFileName: 'zlens_remove_zlens_net_sales_q1.sql',
    preparedAt: '2026-12-11T04:31:00.000Z',
  };
  const removalSent = { view: 'DEMO_DB.ERP.SALES_SV', entry: 'ZLENS_NET_SALES_Q1', action: 'remove' as const, mode: 'script' as const, answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1' }, preparedAt: '2026-12-11T04:31:00.000Z', preparedBy: 'JSMITH' };
  const noLonger = (view: SendBackOverview['views'][number]): SendBackOverview => overview({ answer: { path: 'blocks/net_sales_q1.dql', name: 'net_sales_q1', certified: false }, views: [view] });

  for (const which of ['held', 'deprecated'] as const) {
    it(`a ${which} answer: the script, with Copy and Download, right after Prepare removal`, () => {
      // Run 26: the list read again at once answered canRemove false and no script, and the whole block went.
      const html = render(noLonger({ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: removalSent, canRemove: false }), { result: REMOVE });
      const shown = text(html);
      expect(shown).toContain('This script removes ZLENS_NET_SALES_Q1 in DEMO_DB.ERP.SALES_SV.');
      expect(shown).toContain('Script Copy Download');
      expect(html).toContain('EXECUTE IMMEDIATE $$');
    });

    it(`a ${which} answer: the script again after a reload, as the server keeps it`, () => {
      const html = render(noLonger({ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: removalSent, canRemove: true, prepared: REMOVE }));
      const shown = text(html);
      expect(shown).toContain('Script prepared to remove ZLENS_NET_SALES_Q1, 11 Dec 2026, by JSMITH.');
      expect(shown).toContain('This script removes ZLENS_NET_SALES_Q1 in DEMO_DB.ERP.SALES_SV.');
      expect(shown).toContain('Script Copy Download');
      expect(html).toContain('EXECUTE IMMEDIATE $$');
      // It can be prepared again, if the view changed since.
      expect(shown).toContain('Prepare removal');
    });
  }

  it('a send script prepared earlier shows again too, until ZLens sees it applied', () => {
    const html = render(overview({ views: [{ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: { ...removalSent, action: 'add' }, canRemove: true, prepared: READY }] }));
    expect(text(html)).toContain('This script adds ZLENS_NET_SALES_Q1 in DEMO_DB.ERP.SALES_SV.');
    expect(html).toContain('EXECUTE IMMEDIATE $$');
    // What was just prepared wins over what the server kept.
    const fresh = render(overview({ views: [{ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: null, canRemove: false, prepared: READY }] }), { result: REMOVE });
    expect(text(fresh)).toContain('This script removes ZLENS_NET_SALES_Q1');
    expect(text(fresh)).not.toContain('This script adds');
  });

  it('a certified answer in a view offers Remove from semantic view, beside the send', () => {
    const inView = render(overview({ views: [{ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: { ...removalSent, action: 'add' }, canRemove: true }] }));
    expect(text(inView)).toContain('DEMO_DB.ERP.SALES_SV Changed in Snowflake · change Prepare Remove from semantic view');
    // Not in the view (never sent, or gone): no removal.
    expect(text(render(overview()))).not.toContain('Remove from semantic view');
  });

  describe('the line says when an import saw it applied (run 27, gap 3)', () => {
    const SEEN = '2026-12-16T09:41:00.000Z';
    const sent = (action: 'add' | 'replace' | 'remove', mode: 'script' | 'git' = 'script') => ({ ...removalSent, action, mode, preparedAt: '2026-12-16T09:39:00.000Z', preparedBy: 'JSMITH' });
    const row = (view: Partial<SendBackOverview['views'][number]>): SendBackOverview['views'][number] => ({ view: 'DEMO_DB.ERP.SALES_SV', deployment: 'snowflake', last: null, canRemove: false, ...view });

    it('a certified answer taken out of a view: "Removed ... (seen on import, ...)", not "Script prepared to remove"', () => {
      const shown = text(render(overview({ views: [row({ last: sent('remove'), seenAppliedAt: SEEN })] })));
      expect(shown).toContain('Removed ZLENS_NET_SALES_Q1 from SALES_SV (seen on import, 16 Dec 2026).');
      expect(shown).not.toContain('Script prepared');
      // It can be sent again.
      expect(shown).toContain('Prepare');
      expect(shown).not.toContain('Remove from semantic view');
    });

    it('an add or a replace: "Added ... to" and "Replaced ... in", from a script or a Git entry', () => {
      const added = text(render(overview({ views: [row({ last: sent('add'), canRemove: true, seenAppliedAt: SEEN })] })));
      expect(added).toContain('Added ZLENS_NET_SALES_Q1 to SALES_SV (seen on import, 16 Dec 2026).');
      expect(added).not.toContain('Script prepared');
      expect(text(render(overview({ views: [row({ last: sent('replace', 'git'), canRemove: true, seenAppliedAt: SEEN })] }))))
        .toContain('Replaced ZLENS_NET_SALES_Q1 in SALES_SV (seen on import, 16 Dec 2026).');
    });

    it('until an import sees it, the line still says what was prepared', () => {
      const shown = text(render(overview({ views: [row({ last: sent('remove'), canRemove: true, prepared: { ...REMOVE, preparedAt: '2026-12-16T09:39:00.000Z' } })] })));
      expect(shown).toContain('Script prepared to remove ZLENS_NET_SALES_Q1, 16 Dec 2026, by JSMITH.');
      expect(shown).not.toContain('seen on import');
    });

    it('a deprecated answer: the view stays listed with the removal seen, and nothing left to prepare', () => {
      const shown = text(render(noLonger(row({ last: sent('remove'), seenAppliedAt: SEEN }))));
      expect(shown).toContain('DEMO_DB.ERP.SALES_SV');
      expect(shown).toContain('Removed ZLENS_NET_SALES_Q1 from SALES_SV (seen on import, 16 Dec 2026).');
      expect(shown).not.toContain('Prepare removal');
      expect(shown).not.toContain('can be removed');
      // A view it was never removed from, and is not in, is still not listed.
      expect(text(render(noLonger(row({ last: sent('add') }))))).toBe('');
    });

    it('names the view in full when two imported views share a name', () => {
      const twin = overview({ views: [row({ last: sent('remove'), seenAppliedAt: SEEN }), row({ view: 'DEMO_DB.FIN.SALES_SV' })] });
      expect(text(render(twin))).toContain('Removed ZLENS_NET_SALES_Q1 from DEMO_DB.ERP.SALES_SV (seen on import, 16 Dec 2026).');
    });
  });

  it('says the entry stays in the view until its removal script is applied', () => {
    expect(staysInViewLine([{ view: 'DEMO_DB.ERP.SALES_SV', entry: 'ZLENS_NET_SALES_Q1' }]))
      .toBe('ZLENS_NET_SALES_Q1 stays in SALES_SV until its removal script is applied there, so Cortex Analyst and agents can still answer from it.');
    expect(staysInViewLine([{ view: 'DEMO_DB.ERP.SALES_SV', entry: 'ZLENS_NET_SALES_Q1' }, { view: 'DEMO_DB.FIN.FINANCE_SV', entry: 'ZLENS_NET_SALES_Q1' }]))
      .toBe('ZLENS_NET_SALES_Q1 stays in SALES_SV and FINANCE_SV until its removal script is applied there, so Cortex Analyst and agents can still answer from it.');
    expect(staysInViewLine([])).toBe('');
    expect(staysInViewLine([{ view: 'A.B.SALES_SV', entry: 'ZLENS_X' }])).not.toMatch(/[\u2014\u2013]/);
  });
});
