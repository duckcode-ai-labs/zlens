import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { blockCompanionRelativePath, type DashboardGridItem } from '@zlens/core';
import { registerAppSourceRecordDecorator } from '@zlens/agent';
import { createStoredAppBuildDraft, plannedAppName, proposeAppBuildDraftOperations, writeNewAppPackage } from './apps-api.js';
import { withImportedReportVisuals } from './report-visual-origin.js';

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

/**
 * New-user test V18 p9: Describe with AI made the nation query a Table (the report draws it as a bar chart and a
 * table), and named the App "Net revenue by nation, 1997" beside the migrated "Net revenue by nation 1997".
 */
describe('Describe with AI: the report\'s own visuals and a name of its own (V18 p9)', () => {
  const REPORT = 'net-revenue-by-nation-1997.pbix';
  const draftPath = (title: string) => `${REPORT}#Page 1/${title}`;
  const NATION = 'Net revenue by nation, 1997';

  function migratedProject(): string {
    const root = powerBiProject();
    // Each query's companion names its own visual's draft, as the import saved it.
    const drafts: Record<string, string> = {
      'net-revenue-by-nation-1997': NATION,
      'total-net-revenue-1997': 'Total net revenue, 1997',
      'line-items-shipped-1997': 'Line items shipped, 1997',
    };
    for (const [file, title] of Object.entries(drafts)) {
      const companion = blockCompanionRelativePath(root, `blocks/revenue/${file}.dql`)!;
      writeFileSync(join(root, companion), [`name: ${file}`, `block: ${file}`, 'domain: revenue', 'import:', '  importId: imp_pbix', '  sourceKind: powerbi-project', `  sourcePath: "${draftPath(title)}"`, ''].join('\n'));
    }
    // The import's report page, as Build this page reads it: the bar chart and the table share the nation draft.
    const visual = (id: string, title: string, visualType: string, position: { x: number; y: number; width: number; height: number }, draft: string, groupBy: string[], values: string[], extra: Record<string, unknown> = {}) => ({ id: `page1/${id}`, title, visualType, position, draft: draftPath(draft), groupBy, values, ...extra });
    const page = {
      report: REPORT,
      page: 'Page 1',
      width: 1920,
      height: 1080,
      visuals: [
        visual('card-items', 'Line items shipped, 1997', 'cardVisual', { x: 1368, y: 289, width: 429, height: 290 }, 'Line items shipped, 1997', [], ['Line items shipped']),
        visual('table', 'Net revenue by Nation', 'tableEx', { x: 930, y: 0, width: 429, height: 1047 }, NATION, ['Nation'], ['Net revenue']),
        visual('bar', NATION, 'clusteredBarChart', { x: 9, y: 0, width: 911, height: 1047 }, NATION, ['Nation'], ['Net revenue'], { format: { displayUnits: 1_000_000, precision: 1 } }),
        visual('card-revenue', 'Total net revenue, 1997', 'cardVisual', { x: 1368, y: 0, width: 429, height: 289 }, 'Total net revenue, 1997', [], ['Total net revenue']),
      ],
      texts: [],
    };
    const importDir = join(root, '.dql', 'imports', 'imp_pbix');
    mkdirSync(importDir, { recursive: true });
    writeFileSync(join(importDir, 'manifest.json'), JSON.stringify({ id: 'imp_pbix', sourceKind: 'powerbi-project', inputPath: REPORT, candidateIds: [], defaults: {} }));
    writeFileSync(join(importDir, 'calculations.json'), JSON.stringify({ calculations: [], models: [], reportPages: [page] }));
    // The App Build this page made from it.
    const written = writeNewAppPackage(root, { name: 'Net revenue by nation 1997', domain: 'revenue', pages: [{ id: 'page-1', title: 'Page 1', items: [] }], savedQueries: [] });
    expect(written.ok).toBe(true);
    return root;
  }

  it('lays the queries out as the report does: the bar by Nation and Net revenue, its table, two KPIs', async () => {
    const root = migratedProject();
    const unregister = registerAppSourceRecordDecorator(root, (record) => withImportedReportVisuals(root, record));
    try {
      const draft = createStoredAppBuildDraft(root, { goal: 'the same numbers as the Power BI report', authoringMode: 'ai', sourcePolicy: 'governed_only', template: 'operational_dashboard' });
      const proposal = await proposeAppBuildDraftOperations(root, draft, { prompt: 'the same numbers as the Power BI report' }, {
        // The V18 p9 plan: the single numbers as KPIs, the nation query as a table, and the report's own title.
        planAppBuild: async ({ user }) => {
          const ids = new Map((JSON.parse(user).candidateCards as Array<{ sourceId: string; title: string }>).map((card) => [card.title, card.sourceId]));
          const id = (title: string) => [...ids.entries()].find(([name]) => name.toLowerCase().includes(title))![1];
          return JSON.stringify({
            requirements: [{ id: 'r1', question: 'The same numbers as the Power BI report', role: 'evidence', required: true, measures: [], dimensions: [], filters: [] }],
            components: [
              { id: 'c1', title: 'Total net revenue, 1997', sourceId: id('total'), requirementIds: ['r1'], role: 'kpi', view: 'kpi', rationale: 'Total' },
              { id: 'c2', title: 'Line items shipped, 1997', sourceId: id('line items'), requirementIds: ['r1'], role: 'kpi', view: 'kpi', rationale: 'Line items' },
              { id: 'c3', title: NATION, sourceId: id('by nation'), requirementIds: ['r1'], role: 'detail', view: 'table', rationale: 'Nations' },
            ],
            frame: { title: NATION, goal: 'the same numbers as the Power BI report' },
          });
        },
      });
      const tiles = proposal.operations.flatMap((operation) => operation.type === 'upsert_page' ? operation.page.layout.items : []).filter((item) => !item.text) as DashboardGridItem[];
      expect(tiles.map((tile) => [tile.title, tile.viz.type])).toEqual([
        [NATION, 'bar'],
        ['Net revenue by Nation', 'table'],
        ['Total net revenue, 1997', 'kpi'],
        ['Line items shipped, 1997', 'kpi'],
      ]);
      // One page, as the report has.
      expect(proposal.operations.filter((operation) => operation.type === 'upsert_page')).toHaveLength(1);
      expect(tiles[0]!.viz).toMatchObject({ options: { x: 'Nation', y: 'Net revenue', orientation: 'horizontal' }, style: { units: 'millions', decimals: 1 } });
      expect(tiles[2]!.viz).toEqual({ type: 'kpi', options: { y: 'Total net revenue' } });
      expect(proposal.summary).toMatchObject({ requirements: 1, covered: 1, gaps: 0 });

      // The plan's title reads as the migrated App's name: the App keeps the name from its request.
      expect(proposal.operations.find((operation) => operation.type === 'set_name')).toBeUndefined();
      expect(draft.name).toBe('Same numbers as the Power BI report');
      expect(plannedAppName(root, draft, NATION, [NATION])).toBeUndefined();
      expect(plannedAppName(root, draft, 'Net revenue by nation, 1997 and totals', [])).toBe('Net revenue by nation, 1997 and totals');
    } finally {
      unregister();
    }
  });

  it('keeps the planned tiles when the import is not there to read', async () => {
    const root = migratedProject();
    rmSync(join(root, '.dql', 'imports'), { recursive: true, force: true });
    const unregister = registerAppSourceRecordDecorator(root, (record) => withImportedReportVisuals(root, record));
    try {
      const draft = createStoredAppBuildDraft(root, { goal: 'the same numbers as the Power BI report', authoringMode: 'ai', sourcePolicy: 'governed_only', template: 'operational_dashboard' });
      const proposal = await proposeAppBuildDraftOperations(root, draft, { prompt: 'the same numbers as the Power BI report' }, {
        planAppBuild: async () => JSON.stringify({
          requirements: [{ id: 'r1', question: 'The same numbers as the Power BI report', role: 'evidence', required: true, measures: [], dimensions: [], filters: [] }],
          components: [],
        }),
      });
      const tiles = proposal.operations.flatMap((operation) => operation.type === 'upsert_page' ? operation.page.layout.items : []).filter((item) => !item.text) as DashboardGridItem[];
      // As before V18 p9: one tile per query, shaped by its result.
      expect(tiles.map((tile) => tile.viz.type).sort()).toEqual(['bar', 'kpi', 'kpi']);
    } finally {
      unregister();
    }
  });
});
