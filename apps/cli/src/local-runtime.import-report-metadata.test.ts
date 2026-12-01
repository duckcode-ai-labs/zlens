import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeWarehouseCatalog } from '@zlens/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoPbix } from './bi-import/demo-pbix.test-helper.js';
import { createDqlGenerationSessionForProject } from './local-runtime.js';
import { saveProviderSettings } from './settings/provider-settings.js';

/**
 * Migration, M9: importing the same .pbix gave different draft names
 * ("total_net_revenue_1997", "Line Items Shipped by Year"), split one report
 * across domains (finance, revenue, sales) and filled entities with guesses
 * ("Nation, Tpch, Region, Order, Lineitem, Customer"), because AI rewrote them
 * on every draft. Now the report names each draft and gives it its entities,
 * and the report has one domain, chosen once per import: the Import screen's;
 * else an existing project domain its tables or terms fit; else the AI's
 * domain for its first draft (the project's own domain of that name when it
 * has one); with no AI model, the report's file name.
 */

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const revenue = { id: 'warehouse.analytics.tpch.tpch_revenue', name: 'TPCH_REVENUE', schema: 'TPCH', relation: 'ANALYTICS.TPCH.TPCH_REVENUE', kind: 'table' as const, columns: ['NATION', 'REGION', 'SHIP_YEAR', 'LINE_ITEMS', 'NET_REVENUE'].map((name) => ({ name })) };
const NAMES = ['Net revenue by nation, 1997', 'Line items shipped, 1997', 'Total net revenue, 1997'];

function project(options: { ai?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-report-metadata-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'report_metadata' }));
  writeWarehouseCatalog(root, { version: 1, driver: 'snowflake', connectionId: 'test', scopes: [], capturedAt: '2026-11-30T00:00:00Z', relations: [revenue] });
  if (options.ai !== false) saveProviderSettings(root, { id: 'openai', enabled: true, apiKey: 'sk-test-openai', model: 'gpt-test' });
  return root;
}

/** An authored domain package, with a glossary term when one is given. */
function domainPackage(root: string, id: string, name: string, term?: string): void {
  mkdirSync(join(root, 'domains', id, 'terms'), { recursive: true });
  writeFileSync(join(root, 'domains', id, 'domain.dql'), `// dql-format: 1\n\ndomain "${name}" {\n  id = "${id}"\n  owner = "Finance"\n}\n`);
  if (term) writeFileSync(join(root, 'domains', id, 'terms', 'term.dql'), `// dql-format: 1\n\nterm "${term}" {\n  domain = "${id}"\n  type = "metric"\n  status = "draft"\n  description = "${term}."\n  owner = "Finance"\n}\n`);
}

/**
 * A model that names, places and describes each draft differently on every call, as a real one may. Each call's
 * domain is `<word> <call number>`; `said` lists them in the order they were given.
 */
function stubModel(word = 'Revenue'): { said: string[] } {
  const said: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async () => {
    const domain = `${word} ${said.length + 1}`;
    said.push(domain);
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        name: `total_net_revenue_${said.length}`,
        domain,
        entities: ['Nation', 'Tpch', 'Region', 'Order', 'Lineitem', 'Customer'],
        description: `Net revenue from TPCH_REVENUE for ship year 1997, by NATION (take ${said.length}).`,
      }) } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return { said };
}

const importPbix = (root: string, options: { domain?: string; provider?: string } = {}) => createDqlGenerationSessionForProject(root, {
  inputMode: 'upload',
  sourceKind: 'raw-sql',
  sources: [{ path: 'net-revenue-by-nation-1997.pbix', content: demoPbix().toString('base64'), encoding: 'base64' }],
  ...(options.domain ? { domain: options.domain } : {}),
  owner: 'Finance',
  provider: options.provider ?? 'openai',
  persistence: 'session-only',
});

type Session = Awaited<ReturnType<typeof importPbix>>;
const domainsOf = (session: Session) => Array.from(new Set(session.candidates.map((candidate) => candidate.domain)));

describe("a .pbix import's draft metadata (M9)", () => {
  it('keeps the names and entities the report gave each draft, and gives the whole report one domain: the AI\'s for its first draft', async () => {
    const root = project();
    const model = stubModel();
    const sessions: Session[] = [];
    const firstDomainAsked: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      firstDomainAsked.push(String(model.said.length));
      sessions.push(await importPbix(root));
    }

    for (const [index, session] of sessions.entries()) {
      expect(session.candidates.every((candidate) => candidate.generationMode === 'ai')).toBe(true);
      expect(session.candidates.map((candidate) => candidate.name)).toEqual(NAMES);
      expect(session.candidates.map((candidate) => candidate.entities)).toEqual([['Nation'], [], []]);
      // One domain for every draft, though the model said a different one on every call: the first draft's,
      // asked once, before the drafts were written up.
      const first = model.said[Number(firstDomainAsked[index])]!;
      expect(domainsOf(session)).toEqual([first.toLowerCase().replace(/\s+/g, '-')]);
      expect(session.candidates.every((candidate) => candidate.fromReport?.domainFrom === 'ai')).toBe(true);
      // The description is the model's.
      expect(session.candidates[0]!.description).toMatch(/^Net revenue from TPCH_REVENUE for ship year 1997, by NATION \(take \d+\)\.$/);
      // The saved query says the same.
      expect(session.candidates[0]!.dqlSource).toContain('block "Net revenue by nation, 1997"');
      expect(session.candidates[0]!.dqlSource).toContain(`domain = "${domainsOf(session)[0]}"`);
      expect(session.candidates[0]!.dqlSource).toContain('entities = ["Nation"]');
      expect(session.candidates[1]!.dqlSource).not.toContain('entities =');
    }
    // One question per draft: the first draft's answer gave the domain and its description.
    expect(model.said).toHaveLength(6);
    // Names and entities never change between imports; the domain may, as the AI's.
    const shape = (session: Session) => session.candidates.map((candidate) => [candidate.name, candidate.entities]);
    expect(shape(sessions[1]!)).toEqual(shape(sessions[0]!));
  }, 60_000);

  it("takes the Import screen's domain for every draft of the report", async () => {
    const root = project();
    stubModel();
    const session = await importPbix(root, { domain: 'finance' });
    expect(domainsOf(session)).toEqual(['finance']);
    expect(session.candidates.every((candidate) => candidate.fromReport?.domainFrom === 'import')).toBe(true);
    // The domain is each draft's Domain, not one of its Tags too (V18 p9).
    for (const candidate of session.candidates) {
      expect(candidate.tags).not.toContain('finance');
      expect(candidate.dqlSource).toContain('domain = "finance"');
    }
  }, 60_000);

  it('takes an existing project domain the report fits over the AI\'s, the same on every import', async () => {
    const root = project();
    domainPackage(root, 'marketing', 'Marketing', 'Campaign');
    domainPackage(root, 'finance', 'Finance', 'Net revenue');
    stubModel();
    for (let run = 0; run < 2; run += 1) {
      const session = await importPbix(root);
      expect(domainsOf(session)).toEqual(['finance']);
      expect(session.candidates.every((candidate) => candidate.fromReport?.domainFrom === 'project')).toBe(true);
    }
  }, 60_000);

  it("keeps the AI's domain to the project's own domain of that name", async () => {
    const root = project();
    domainPackage(root, 'sales_ops', 'Sales 1');
    stubModel('Sales');
    const session = await importPbix(root);
    expect(domainsOf(session)).toEqual(['sales_ops']);
  }, 60_000);

  it("names the domain after the report only when there is no AI model", async () => {
    const root = project({ ai: false });
    const session = await importPbix(root, { provider: 'deterministic' });
    expect(session.candidates.map((candidate) => candidate.name)).toEqual(NAMES);
    expect(domainsOf(session)).toEqual(['net-revenue-by-nation-1997']);
    expect(session.candidates.every((candidate) => candidate.fromReport?.domainFrom === 'report-name')).toBe(true);
  }, 60_000);

  it('still lets AI name, place and describe a pasted SQL query', async () => {
    const root = project();
    stubModel();
    const session = await createDqlGenerationSessionForProject(root, {
      inputMode: 'paste',
      sourceKind: 'raw-sql',
      sources: [{ path: 'pasted.sql', content: 'SELECT NATION, SUM(NET_REVENUE) AS net_revenue FROM ANALYTICS.TPCH.TPCH_REVENUE GROUP BY NATION' }],
      owner: 'Finance',
      provider: 'openai',
      persistence: 'session-only',
    });
    const candidate = session.candidates[0]!;
    expect(candidate.name).toMatch(/^total_net_revenue_\d$/);
    expect(candidate.domain).toBe('revenue-1');
    expect(candidate.fromReport).toBeUndefined();
  }, 60_000);
});

/**
 * V18 p9, Import › Paste SQL: the tester typed "finance" in Domain for two statements. Both drafts got the AI's
 * domain "revenue", and "finance" went into their Tags. A domain the person gives is every draft's domain and is
 * not a tag; AI's domain is used only when the box is left empty (or says "auto").
 */
describe("the Import screen's Domain on pasted SQL (V18 p9)", () => {
  const TWO_STATEMENTS = [
    'SELECT NATION, SUM(NET_REVENUE) AS NET_REVENUE FROM ANALYTICS.TPCH.TPCH_REVENUE WHERE SHIP_YEAR = 1996 GROUP BY NATION ORDER BY NET_REVENUE DESC;',
    'SELECT SHIP_YEAR, SUM(LINE_ITEMS) AS LINE_ITEMS FROM ANALYTICS.TPCH.TPCH_REVENUE GROUP BY SHIP_YEAR ORDER BY SHIP_YEAR;',
  ].join('\n');
  const paste = (root: string, domain?: string) => createDqlGenerationSessionForProject(root, {
    inputMode: 'paste',
    sourceKind: 'raw-sql',
    sources: [{ path: 'pasted.sql', content: TWO_STATEMENTS }],
    ...(domain !== undefined ? { domain } : {}),
    owner: 'DATA_LEAD',
    provider: 'openai',
    persistence: 'session-only',
  });

  it('files every draft under the typed domain, whatever domain AI says, and keeps it out of Tags', async () => {
    const root = project();
    const model = stubModel();
    const session = await paste(root, 'finance');
    expect(session.candidates).toHaveLength(2);
    // AI was asked and wrote the drafts up, with a domain of its own each time.
    expect(model.said).toHaveLength(2);
    expect(session.candidates.every((candidate) => candidate.generationMode === 'ai')).toBe(true);
    expect(domainsOf(session)).toEqual(['finance']);
    expect(session.defaults.domain).toBe('finance');
    for (const candidate of session.candidates) {
      expect(candidate.dqlSource).toContain('domain = "finance"');
      expect(candidate.tags).not.toContain('finance');
      expect(candidate.tags).toContain('review-required');
    }
  }, 60_000);

  it('keeps a typed domain as written for the drafts (Net Revenue → net-revenue)', async () => {
    const root = project();
    stubModel();
    const session = await paste(root, 'Net Revenue');
    expect(domainsOf(session)).toEqual(['net-revenue']);
    for (const candidate of session.candidates) expect(candidate.tags.some((tag) => tag.replace(/[^a-z]/g, '') === 'netrevenue')).toBe(false);
  }, 60_000);

  for (const left of ['', 'auto', 'AUTO ']) {
    it(`lets AI place each draft when the box is ${left.trim() ? `"${left}"` : 'empty'}`, async () => {
      const root = project();
      stubModel();
      const session = await paste(root, left);
      expect(session.defaults.domain).toBe('imported');
      // Each draft took the AI's domain for it (the model says a different one on every call).
      expect(session.candidates.map((candidate) => candidate.domain).sort()).toEqual(['revenue-1', 'revenue-2']);
      for (const candidate of session.candidates) expect(candidate.tags).not.toContain(candidate.domain);
    }, 60_000);
  }

  it('keeps the typed domain with no AI model too, and out of Tags', async () => {
    const root = project({ ai: false });
    const session = await createDqlGenerationSessionForProject(root, {
      inputMode: 'paste',
      sourceKind: 'raw-sql',
      sources: [{ path: 'pasted.sql', content: TWO_STATEMENTS }],
      domain: 'tpch',
      owner: 'DATA_LEAD',
      provider: 'deterministic',
      persistence: 'session-only',
    });
    expect(domainsOf(session)).toEqual(['tpch']);
    // TPCH_REVENUE's schema word is the domain here: it is not repeated as a tag.
    for (const candidate of session.candidates) expect(candidate.tags).not.toContain('tpch');
  }, 60_000);
});

/**
 * V18 p10, Import › Paste SQL: p9 named the first of the two pasted statements "Net revenue by nation, 1996", p10
 * "Net revenue by nation". The name is AI's whenever it writes one, and nothing kept the year: AI drops it on some
 * runs, and the name read from the SQL had none either, because `SHIP_YEAR = 1996` was not read as a year. Now a
 * draft's name keeps the year its SQL keeps to, with a typed domain and with auto alike.
 */
describe('pasted SQL draft names keep their year (V18 p10)', () => {
  const TWO_STATEMENTS = [
    'SELECT NATION, SUM(NET_REVENUE) AS NET_REVENUE FROM ANALYTICS.TPCH.TPCH_REVENUE WHERE SHIP_YEAR = 1996 GROUP BY NATION ORDER BY NET_REVENUE DESC;',
    'SELECT SHIP_YEAR, SUM(LINE_ITEMS) AS LINE_ITEMS FROM ANALYTICS.TPCH.TPCH_REVENUE GROUP BY SHIP_YEAR ORDER BY SHIP_YEAR;',
  ].join('\n');
  const paste = (root: string, domain: string, provider = 'openai') => createDqlGenerationSessionForProject(root, {
    inputMode: 'paste',
    sourceKind: 'raw-sql',
    sources: [{ path: 'pasted.sql', content: TWO_STATEMENTS }],
    domain,
    owner: 'DATA_LEAD',
    provider,
    persistence: 'session-only',
  });

  /** A model that names each statement as it is told to, with or without the year (p10's model left it out). */
  function namingModel(nationName: string): void {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const sent = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
      const asked = sent.messages?.map((message) => message.content ?? '').join('\n') ?? '';
      const nation = asked.includes('GROUP BY NATION');
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          name: nation ? nationName : 'Line items shipped by ship year',
          domain: 'revenue',
          description: nation
            ? 'Total net revenue for each nation for line items shipped in a selected ship year, ranked from highest to lowest.'
            : 'Total line items shipped for each ship year from TPCH_REVENUE.',
        }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
  }
  const names = (session: Awaited<ReturnType<typeof paste>>) => session.candidates.map((candidate) => candidate.name);

  for (const domain of ['finance', '', 'auto']) {
    it(`keeps the ship year in the name AI wrote without it (Domain ${domain ? `"${domain}"` : 'empty'})`, async () => {
      const root = project();
      namingModel('Net revenue by nation');
      const session = await paste(root, domain);
      expect(session.candidates.every((candidate) => candidate.generationMode === 'ai')).toBe(true);
      // The year is added to the name filtered on it; the per-year query filters on no year and keeps AI's name.
      expect(names(session)).toEqual(['Net revenue by nation, 1996', 'Line items shipped by ship year']);
      expect(session.candidates[0]!.dqlSource).toContain('block "Net revenue by nation, 1996"');
      expect(domainsOf(session)).toEqual(domain === 'finance' ? ['finance'] : ['revenue']);
    }, 60_000);
  }

  it('does not add the year again when AI kept it', async () => {
    const root = project();
    namingModel('Net revenue by nation, 1996');
    const session = await paste(root, 'finance');
    expect(names(session)).toEqual(['Net revenue by nation, 1996', 'Line items shipped by ship year']);
  }, 60_000);

  it('names the year with no AI model too', async () => {
    const root = project({ ai: false });
    const session = await paste(root, 'finance', 'deterministic');
    expect(session.candidates.every((candidate) => candidate.generationMode === 'deterministic')).toBe(true);
    expect(names(session)).toEqual(['Net revenue by nation 1996', 'Line items by ship year']);
  }, 60_000);
});
