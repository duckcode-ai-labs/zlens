import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { blockCompanionRelativePath, type DashboardGridItem } from '@zlens/core';
import { createStoredAppBuildDraft, proposeAppBuildDraftOperations } from './apps-api.js';

/**
 * New-user test V18 p8, item 4: Describe with AI "the same numbers as the Power BI report" over the three
 * certified queries drafted from net-revenue-by-nation-1997.pbix.
 */
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function powerBiProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-pbi-plan-'));
  tempDirs.push(root);
  writeFileSync(join(root, 'dql.config.json'), '{}\n');
  const write = (file: string, name: string, sql: string) => {
    const blockPath = `blocks/revenue/${file}.dql`;
    mkdirSync(join(root, 'blocks', 'revenue'), { recursive: true });
    writeFileSync(join(root, blockPath), `block "${name}" {
  domain = "revenue"
  type = "custom"
  status = "certified"
  owner = "DATA_LEAD"
  description = "${name}, from its Power BI visual."
  query = """
${sql}
  """
}\n`);
    const companion = blockCompanionRelativePath(root, blockPath)!;
    mkdirSync(join(root, companion, '..'), { recursive: true });
    writeFileSync(join(root, companion), [
      `name: ${file}`,
      `block: ${file}`,
      'domain: revenue',
      'import:',
      '  importId: imp_pbix',
      '  sourceKind: powerbi-project',
      '  sourcePath: "reports/net-revenue-by-nation-1997.pbix#Page 1"',
      '',
    ].join('\n'));
  };
  write('net-revenue-by-nation-1997', 'Net revenue by nation, 1997', 'SELECT NATION AS "Nation", SUM(NET_REVENUE) AS "Net revenue" FROM TPCH_REVENUE WHERE SHIP_YEAR = 1997 GROUP BY NATION ORDER BY "Net revenue" DESC');
  write('total-net-revenue-1997', 'Total net revenue, 1997', 'SELECT SUM(NET_REVENUE) AS "Total net revenue" FROM TPCH_REVENUE WHERE SHIP_YEAR = 1997');
  write('line-items-shipped-1997', 'Line items shipped, 1997', 'SELECT COUNT(*) AS "Line items shipped" FROM TPCH_REVENUE WHERE SHIP_YEAR = 1997');
  return root;
}

describe('Describe with AI: the same numbers as the Power BI report (V18 p8)', () => {
  it('picks the 3 certified queries drafted from the report, a bar by Nation and a KPI for each single number', async () => {
    const root = powerBiProject();
    const draft = createStoredAppBuildDraft(root, {
      name: 'Power BI report match',
      goal: 'the same numbers as the Power BI report',
      authoringMode: 'ai',
      sourcePolicy: 'governed_only',
      template: 'operational_dashboard',
    });
    let cards: Array<Record<string, unknown>> = [];
    const proposal = await proposeAppBuildDraftOperations(root, draft, { prompt: 'the same numbers as the Power BI report' }, {
      // The V18 p8 plan: one question, no picks.
      planAppBuild: async ({ user }) => {
        cards = JSON.parse(user).candidateCards;
        return JSON.stringify({
          requirements: [{ id: 'r1', question: 'The same numbers as the Power BI report', role: 'evidence', required: true, measures: [], dimensions: [], filters: [] }],
          components: [],
          frame: { title: 'Power BI report match', goal: 'the same numbers as the Power BI report' },
        });
      },
    });
    expect(cards.filter((card) => card.importedFrom === 'the Power BI report net-revenue-by-nation-1997.pbix')).toHaveLength(3);

    const sources = proposal.operations.flatMap((operation) => operation.type === 'upsert_source' ? [operation.source] : []);
    expect(sources).toHaveLength(3);
    expect(proposal.defaultSelectedSourceIds).toHaveLength(3);
    const tiles = proposal.operations.flatMap((operation) => operation.type === 'upsert_page' ? operation.page.layout.items : []) as DashboardGridItem[];
    const tile = (title: string) => tiles.find((item) => item.title === title)!;
    expect(tile('Net revenue by nation, 1997').viz).toEqual({ type: 'bar', options: { x: 'Nation', y: 'Net revenue' } });
    expect(tile('Total net revenue, 1997').viz).toEqual({ type: 'kpi', options: { y: 'Total net revenue' } });
    expect(tile('Line items shipped, 1997').viz).toEqual({ type: 'kpi', options: { y: 'Line items shipped' } });
    // Each tile's reason names its own query.
    expect(tile('Line items shipped, 1997').sourceEvidence?.[0]?.reason).toContain('“Line items shipped, 1997”');
    expect(tile('Total net revenue, 1997').sourceEvidence?.[0]?.reason).toContain('“Total net revenue, 1997”');
    // The request is covered, not a gap.
    expect(proposal.summary).toMatchObject({ requirements: 1, covered: 1, gaps: 0 });
  });
});
