import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { themes } from '../themes/notebook-theme';
import { SemanticViewImportView, type SemanticViewsImportResponse } from '../components/modals/SemanticViewImportCard';
import { savedQuerySourceLine, type SavedQueryRow } from '../components/block-studio/SavedQueriesHome';
import type { BlockEntry } from '../components/blocks/block-types';
import { VerifiedQueryProvenanceView } from './VerifiedQueryProvenance';
import {
  fromSnowflakeRows,
  verifiedInSnowflakeLine,
  verifiedQueriesImportLine,
  verifiedQueryCheckUpLines,
  verifiedQueryStatusCounts,
  verifiedQueryViewName,
  type VerifiedQueriesSummary,
  type VerifiedQueryCheck,
} from './verified-queries';

// Times show on the reader's clock (local-time.ts); these lines are read on a UTC clock unless a test moves it.
const readerClock = process.env.TZ;
beforeAll(() => { process.env.TZ = 'UTC'; });
afterAll(() => { if (readerClock === undefined) delete process.env.TZ; else process.env.TZ = readerClock; });

/**
 * Their verified queries on the page, in the ZLens app for Snowflake only: the import card's line, the Saved queries
 * filter and its chips, and a draft's provenance line with its check-up. Made-up names.
 */
const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const summary = (overrides: Partial<VerifiedQueriesSummary>): VerifiedQueriesSummary => ({
  total: 0, drafted: 0, runs: 0, broken: 0, empty: 0, cantRead: 0, noOwner: 0, old: 0, sameAsCertified: 0, differsFromCertified: 0, notChecked: 0, ...overrides,
});
const entry = (name: string, overrides: Partial<VerifiedQueryCheck> = {}): VerifiedQueryCheck => ({
  objectId: `"DEMO_DB"."ERP"."SALES_SV".${name}`,
  name,
  view: 'DEMO_DB.ERP.SALES_SV',
  question: `What about ${name}?`,
  verifiedBy: 'Finance lead',
  verifiedAt: '2025-12-06T05:46:40.000Z',
  path: `blocks/_drafts/${name.toLowerCase()}.dql`,
  draft: 'written',
  statuses: ['runs'],
  rows: 3,
  checkedAt: '2026-12-10T12:00:00.000Z',
  ...overrides,
});

describe('the import card says what the verified queries gave', () => {
  it('one line: how many were drafted, then only what needs a look', () => {
    expect(verifiedQueriesImportLine(summary({ total: 14, drafted: 14, runs: 11, broken: 3, noOwner: 9 }))).toBe('14 verified queries drafted: 3 broken, 9 with no owner.');
    expect(verifiedQueriesImportLine(summary({ total: 3, drafted: 2, runs: 1, empty: 1, cantRead: 1, old: 2, differsFromCertified: 1, notChecked: 0 })))
      .toBe("2 verified queries drafted: 1 empty, 1 ZLens can't read, 1 differs from certified, 2 verified over 180 days ago.");
    expect(verifiedQueriesImportLine(summary({ total: 1, drafted: 1, runs: 1 }))).toBe('1 verified query drafted; it runs.');
    expect(verifiedQueriesImportLine(summary({ total: 2, drafted: 0, cantRead: 2 }))).toBe("No verified query drafted of 2: 2 ZLens can't read.");
    expect(verifiedQueriesImportLine(summary({}))).toBeNull();
  });

  it('shows the line after an import that drafted them, and nothing when the response has none', () => {
    const base: SemanticViewsImportResponse = {
      counts: { metric: 1 }, skippedViews: [], unreadableBaseTables: [], removedViews: [],
      views: [{ view: 'DEMO_DB.ERP.SALES_SV', imported: { tables: 1, relationships: 0, dimensions: 2, metrics: 1, nonAdditiveMetrics: 0 }, leftOut: [], warnings: [] }],
    };
    const render = (result: SemanticViewsImportResponse) => text(renderToStaticMarkup(
      <SemanticViewImportView t={t} open loading={false} list={{ grant: 'g', views: [] }} chosen={new Set()} importing={false} result={result} error={null} onOpen={noop} onToggle={noop} onImport={noop} onRefresh={noop} />,
    ));
    const words = render({ ...base, verifiedQueries: { summary: summary({ total: 14, drafted: 14, runs: 11, broken: 3, noOwner: 9 }) } });
    expect(words).toContain('14 verified queries drafted: 3 broken, 9 with no owner. Review them in Saved queries » Drafts » From Snowflake. They are drafts until you certify them.');
    expect(words).not.toMatch(/[—–]/);
    expect(render(base)).not.toContain('verified quer');
    expect(render({ ...base, verifiedQueries: { summary: summary({ total: 1, drafted: 1, runs: 1 }), removed: ['blocks/_drafts/gone_q.dql'] } }))
      .toContain('Removed 1 draft nobody had changed, because its verified query is no longer in Snowflake: blocks/_drafts/gone_q.dql.');
  });
});

describe('Saved queries: From Snowflake, with the check-up as chips', () => {
  const block = (name: string, extra: Partial<BlockEntry> = {}): BlockEntry => ({
    name, domain: 'ERP', status: 'draft', owner: null, tags: [], path: `blocks/_drafts/${name}.dql`, lastModified: '2026-12-10T10:00:00Z', description: '', ...extra,
  });
  const fromSnowflake = (name: string) => block(name, { importedFrom: { kind: 'snowflake-verified-query', path: `"DEMO_DB"."ERP"."SALES_SV".${name.toUpperCase()}` } });
  const row = (name: string): SavedQueryRow => ({ key: `query:blocks/_drafts/${name}.dql`, kind: 'query', name, source: '', askedTimes: 0, state: 'Draft', path: `blocks/_drafts/${name}.dql` });

  it('each draft says it came from Snowflake and which view', () => {
    expect(savedQuerySourceLine(fromSnowflake('net_sales'), 0)).toBe('From Snowflake · SALES_SV');
    expect(verifiedQueryViewName('"DEMO_DB"."ERP"."SALES ""SV"""."Q"')).toBe('SALES "SV"');
    expect(verifiedQueryViewName('not an id')).toBeNull();
    // Other imports read as before.
    expect(savedQuerySourceLine(block('team', { importedFrom: { kind: 'powerbi-project', path: 'Team.pbit#Team' } }), 0)).toBe('From Power BI · Team.pbit');
  });

  it('keeps only the drafts of verified queries, and with a chip picked only those whose check-up gave it', () => {
    const blocks = [fromSnowflake('net_sales'), fromSnowflake('margin'), block('mine')];
    const rows = [row('net_sales'), row('margin'), row('mine')];
    const entries = [entry('NET_SALES', { statuses: ['runs', 'no_owner'] }), entry('MARGIN', { statuses: ['broken', 'no_owner', 'old'] })];
    expect(fromSnowflakeRows(rows, blocks, entries, null).map((item) => item.name)).toEqual(['net_sales', 'margin']);
    expect(fromSnowflakeRows(rows, blocks, entries, 'broken').map((item) => item.name)).toEqual(['margin']);
    expect(fromSnowflakeRows(rows, blocks, entries, 'no_owner').map((item) => item.name)).toEqual(['net_sales', 'margin']);
    expect(fromSnowflakeRows(rows, blocks, entries, 'same_as_certified')).toEqual([]);
    expect(verifiedQueryStatusCounts(entries)).toEqual([{ status: 'runs', count: 1 }, { status: 'broken', count: 1 }, { status: 'no_owner', count: 2 }, { status: 'old', count: 1 }]);
  });

  it('the filter, its chips and the page line are the app\'s only', () => {
    const home = readFileSync(fileURLToPath(new URL('../components/block-studio/SavedQueriesHome.tsx', import.meta.url)), 'utf-8');
    expect(home).toMatch(/const showFromSnowflake = snowflakeApp && fromSnowflake && tab === 'drafts';/);
    expect(home).toMatch(/\{snowflakeApp && \(snowflakeDrafts\.length > 0 \|\| zlensSync\.length > 0 \|\| showFromSnowflake\) \? \(/);
    expect(home).toMatch(/if \(!snowflakeApp\) \{\n\s+setVerified\(\[\]\);/);
    const studio = readFileSync(fileURLToPath(new URL('../components/block-studio/BlockStudio.tsx', import.meta.url)), 'utf-8');
    expect(studio).toMatch(/\{snowflakeApp && blockPath \? <VerifiedQueryProvenance blockPath=\{blockPath\} t=\{t\} \/> : null\}/);
    expect(studio.match(/<VerifiedQueryProvenance /g)).toHaveLength(1);
  });
});

describe('a draft\'s page: where it came from, and its check-up', () => {
  it('a provenance line, never a trust label, and each status in a sentence', () => {
    expect(verifiedInSnowflakeLine(entry('NET_SALES'))).toBe('Verified in Snowflake by Finance lead on 6 Dec 2025 (semantic view DEMO_DB.ERP.SALES_SV).');
    expect(verifiedInSnowflakeLine(entry('NET_SALES', { verifiedBy: undefined }))).toBe('Verified in Snowflake on 6 Dec 2025 (semantic view DEMO_DB.ERP.SALES_SV). Nobody is named as who verified it.');
    const broken = entry('MARGIN', { statuses: ['broken', 'no_owner', 'old'], error: "SQL compilation error: invalid identifier 'MARGIN'" });
    expect(verifiedQueryCheckUpLines(broken)).toEqual([
      "Broken: SQL compilation error: invalid identifier 'MARGIN'.",
      'No owner: nobody is named as who verified it in Snowflake.',
      'Old: verified in Snowflake over 180 days ago.',
    ]);
    expect(verifiedQueryCheckUpLines(entry('BIG', { statuses: ['runs', 'differs_from_certified'], rows: 1000, truncated: true, certified: { name: 'store_sales', path: 'blocks/store_sales.dql', detail: 'Their answer is 980.25; the certified saved query gives 1,011.' } }))).toEqual([
      'Runs: more than 1,000 rows (the first 1,000 were read).',
      'Differs from certified: store_sales. Their answer is 980.25; the certified saved query gives 1,011.',
    ]);
    expect(verifiedQueryCheckUpLines(entry('LATE', { statuses: ['not_checked'] }))).toEqual(['Not checked: an import runs at most 50 verified queries; import again to check the rest.']);
    expect(verifiedQueryCheckUpLines(entry('SEMANTIC', { statuses: ['cant_read'], reason: 'it uses a SEMANTIC_VIEW(...) clause' }))).toEqual(["Can't read: it uses a SEMANTIC_VIEW(...) clause."]);

    const html = renderToStaticMarkup(<VerifiedQueryProvenanceView entry={broken} t={t} />);
    const words = text(html);
    expect(words).toContain('Verified in Snowflake by Finance lead on 6 Dec 2025');
    expect(words).toContain('Their question: What about MARGIN?');
    expect(words).toContain("Check-up (10 Dec 2026): Broken: SQL compilation error: invalid identifier 'MARGIN'.");
    expect(words).not.toMatch(/Certified|Trusted|[—–]/);
  });
});
