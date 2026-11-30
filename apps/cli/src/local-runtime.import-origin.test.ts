import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { blockCompanionImportMeta, blockImportOrigin, saveBlockStudioArtifacts, saveBlockStudioDraftArtifacts } from './local-runtime.js';

/**
 * Bug 10 (Power BI run 2, 30 Nov 2026): a draft imported from Power BI was listed "From Power BI ·
 * net-revenue-by-nation-1997.pbix"; once certified, the Certified tab said "Written here". Certifying moves the
 * draft out of `_drafts` and writes its companion again, without the import record. It now keeps it.
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-import-origin-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'origin' }));
  mkdirSync(join(root, 'blocks'), { recursive: true });
  return root;
}

const source = (status: string) => `block "Net Revenue By Nation" {\n  status = "${status}"\n  domain = "revenue"\n  type = "custom"\n  owner = "Finance"\n  query = """SELECT NATION AS "Nation", SUM(NET_REVENUE) AS "Net revenue" FROM TPCH.TPCH_REVENUE GROUP BY NATION"""\n}\n`;
const importMeta = {
  importId: 'imp_0a1b2c3d4e',
  candidateId: 'cand_5d9a402ce631',
  sourceKind: 'powerbi-project',
  sourcePath: 'net-revenue-by-nation-1997.pbix#Page 1/Net revenue by Nation',
};
const receipt = { certifiedBy: 'FINANCE_ANALYST', certifiedAt: '2026-11-30T18:13:00.000Z', via: 'block-studio' as const, rules: 'oss' as const, sourceSha256: '' };

describe("a saved query keeps where it was imported from", () => {
  it('through a draft saved again and its certification, which moves it out of drafts', () => {
    const root = project();
    const draftPath = saveBlockStudioDraftArtifacts(root, { source: source('draft'), name: 'Net Revenue By Nation', domain: 'revenue', stableSuffix: '5d9a402ce631', importMeta });
    expect(blockImportOrigin(root, draftPath)).toEqual({ kind: 'powerbi-project', path: importMeta.sourcePath });

    // Saved again from the editor, which passes no import record.
    const resaved = saveBlockStudioDraftArtifacts(root, { currentPath: draftPath, source: source('draft').replace('owner = "Finance"', 'owner = "Finance team"'), name: 'Net Revenue By Nation', domain: 'revenue', stableSuffix: '5d9a402ce631' });
    expect(resaved).toBe(draftPath);
    expect(blockCompanionImportMeta(root, draftPath)).toEqual(importMeta);

    // Certified from its saved query page: the certify routes pass no import record either.
    const certifiedPath = saveBlockStudioArtifacts(root, { currentPath: draftPath, source: source('certified'), name: 'Net Revenue By Nation', domain: 'revenue', owner: 'Finance team', certification: receipt });
    expect(certifiedPath).not.toBe(draftPath);
    expect(certifiedPath).not.toMatch(/_drafts/);
    expect(blockImportOrigin(root, certifiedPath)).toEqual({ kind: 'powerbi-project', path: importMeta.sourcePath });
    expect(blockCompanionImportMeta(root, certifiedPath)).toEqual(importMeta);
  });

  it('a saved query written here has none, and a new import record replaces an old one', () => {
    const root = project();
    const written = saveBlockStudioArtifacts(root, { source: source('draft'), name: 'Net Revenue By Nation', domain: 'revenue' });
    expect(blockImportOrigin(root, written)).toBeUndefined();
    const imported = saveBlockStudioArtifacts(root, { currentPath: written, source: source('draft'), name: 'Net Revenue By Nation', domain: 'revenue', importMeta: { sourceKind: 'raw-sql-file', sourcePath: 'queries/revenue.sql' } });
    expect(blockImportOrigin(root, imported)).toEqual({ kind: 'raw-sql-file', path: 'queries/revenue.sql' });
  });
});
