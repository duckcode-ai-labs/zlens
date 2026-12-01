import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
 * on every import. Now the report names, places and gives entities to each
 * draft; AI writes only the description.
 */

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const revenue = { id: 'warehouse.analytics.tpch.tpch_revenue', name: 'TPCH_REVENUE', schema: 'TPCH', relation: 'ANALYTICS.TPCH.TPCH_REVENUE', kind: 'table' as const, columns: ['NATION', 'REGION', 'SHIP_YEAR', 'LINE_ITEMS', 'NET_REVENUE'].map((name) => ({ name })) };

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-report-metadata-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'report_metadata' }));
  writeWarehouseCatalog(root, { version: 1, driver: 'snowflake', connectionId: 'test', scopes: [], capturedAt: '2026-11-30T00:00:00Z', relations: [revenue] });
  saveProviderSettings(root, { id: 'openai', enabled: true, apiKey: 'sk-test-openai', model: 'gpt-test' });
  return root;
}

/** A model that names, places and describes each draft differently on every call, as a real one may. */
function stubModel(): void {
  let call = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    call += 1;
    const domains = ['finance', 'revenue', 'sales'];
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        name: `total_net_revenue_${call}`,
        domain: domains[call % domains.length],
        entities: ['Nation', 'Tpch', 'Region', 'Order', 'Lineitem', 'Customer'],
        description: `Net revenue from TPCH_REVENUE for ship year 1997, by NATION (take ${call}).`,
      }) } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
}

const importPbix = (root: string, domain?: string) => createDqlGenerationSessionForProject(root, {
  inputMode: 'upload',
  sourceKind: 'raw-sql',
  sources: [{ path: 'net-revenue-by-nation-1997.pbix', content: demoPbix().toString('base64'), encoding: 'base64' }],
  ...(domain ? { domain } : {}),
  owner: 'Finance',
  provider: 'openai',
  persistence: 'session-only',
});

describe("a .pbix import's draft metadata (M9)", () => {
  it('keeps the name, one domain and the entities the report gave each draft; AI writes only the description', async () => {
    const root = project();
    stubModel();
    const first = await importPbix(root);
    const second = await importPbix(root);

    for (const session of [first, second]) {
      expect(session.candidates.every((candidate) => candidate.generationMode === 'ai')).toBe(true);
      expect(session.candidates.map((candidate) => candidate.name)).toEqual(['Net revenue by nation, 1997', 'Line items shipped, 1997', 'Total net revenue, 1997']);
      expect(new Set(session.candidates.map((candidate) => candidate.domain))).toEqual(new Set(['net-revenue-by-nation-1997']));
      expect(session.candidates.map((candidate) => candidate.entities)).toEqual([['Nation'], [], []]);
      // The description is the model's.
      expect(session.candidates[0]!.description).toMatch(/^Net revenue from TPCH_REVENUE for ship year 1997, by NATION \(take \d\)\.$/);
      // The saved query says the same.
      expect(session.candidates[0]!.dqlSource).toContain('block "Net revenue by nation, 1997"');
      expect(session.candidates[0]!.dqlSource).toContain('domain = "net-revenue-by-nation-1997"');
      expect(session.candidates[0]!.dqlSource).toContain('entities = ["Nation"]');
      expect(session.candidates[1]!.dqlSource).not.toContain('entities =');
    }
    // The descriptions may differ between imports; nothing else that names or places a draft does.
    const shape = (session: typeof first) => session.candidates.map((candidate) => [candidate.name, candidate.domain, candidate.entities]);
    expect(shape(second)).toEqual(shape(first));
  }, 60_000);

  it("takes the Import screen's domain for every draft of the report", async () => {
    const root = project();
    stubModel();
    const session = await importPbix(root, 'finance');
    expect(new Set(session.candidates.map((candidate) => candidate.domain))).toEqual(new Set(['finance']));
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
    expect(candidate.fromReport).toBeUndefined();
  }, 60_000);
});
