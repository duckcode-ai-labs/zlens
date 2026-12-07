import { describe, expect, it } from 'vitest';
import { checkTileUnusual, foldForecastTile, planDriverQueries, type DriverAnalysisV1, type ForecastTilePlan } from '@zlens/agent';
import { ANALYSIS_LINES, savedQueryResultDescriptor, tileQueryOutputAliases, type DashboardDocument, type DashboardGridItem, type DatasetDescriptor, type TileQuery } from '@zlens/core';
import {
  APP_TILE_ANSWER_WORDS,
  appTileAnswerResponse,
  appTileLinkAnswer,
  appTileNextProbeItem,
  appTileQuestionEvidence,
  appTileQuestionKindOf,
  appTileQuestionProblem,
  appTileQuestionResult,
  appTileSourceProblem,
  appTileWhyDataProblem,
  couldNotAnswer,
  isSemanticDatasetTile,
  markTileQuestionsNotOffered,
  NO_SPLIT_WHY_PROBLEM,
  readAppTileQuestion,
  SAVED_QUERY_WHY_PROBLEM,
  type AppTileQuestionEvidence,
} from './app-tile-question.js';
import type { AppViewTileV1 } from './app-view-answer.js';

// The Commerce pilot's "Revenue by month": a Dataset tile, revenue by order month.
const query: TileQuery = { measures: [{ measure: 'revenue' }], dimensions: [{ field: 'order_date', timeGrain: 'month' }] } as TileQuery;
const aliases = tileQueryOutputAliases(query);
const timeAlias = aliases[0]!.alias;
const measureAlias = aliases.find((alias) => alias.kind === 'measure')!.alias;
const revenueByMonth = { i: 'revenue-by-month', x: 0, y: 0, w: 6, h: 4, title: 'Revenue by month', sourceId: 'dataset:order_lines', query } as DashboardGridItem;
const byRegion = { ...revenueByMonth, i: 'revenue-by-region', title: 'Revenue by region and month', query: { ...query, dimensions: [...query.dimensions, { field: 'region' }] } } as DashboardGridItem;
const blockTile = { i: 'monthly-revenue', x: 0, y: 0, w: 6, h: 4, title: 'Monthly revenue (block)', block: { blockId: 'monthly_revenue' } } as unknown as DashboardGridItem;
const textTile = { i: 'note', x: 0, y: 0, w: 6, h: 2, text: 'Notes' } as unknown as DashboardGridItem;
const page = { id: 'overview', layout: { cols: 12, items: [revenueByMonth, byRegion, blockTile, textTile] } } as unknown as DashboardDocument;

const certified = { state: 'certified' as const, label: 'Certified', detail: 'Runs on certified data, within what it certifies.' };
// Two years of a steady month, then November 2026 at 250 (the latest complete month on 4 Dec 2026).
const rows = Array.from({ length: 30 }, (_, index) => {
  const month = new Date(Date.UTC(2024, 5 + index, 1)).toISOString().slice(0, 10);
  return { [timeAlias]: month, [measureAlias]: month === '2026-11-01' ? 250 : month === '2026-10-01' ? 100 : 100 + ((index * 37) % 23) };
});
const tileOnScreen = (figures = rows) => ({ tileId: 'revenue-by-month', result: { columns: [timeAlias, measureAlias], rows: figures } }) as unknown as AppViewTileV1;
const today = new Date('2026-12-04T12:00:00Z');

const driver: DriverAnalysisV1 = {
  version: 1,
  measure: { field: 'revenue', label: 'Revenue', additivity: 'additive' },
  grain: 'month',
  // As the driver names periods: by their first instant.
  periods: { current: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z' }, prior: { start: '2026-10-01T00:00:00.000Z', end: '2026-11-01T00:00:00.000Z' } },
  headline: { current: '250', prior: '100', delta: '150', percentDelta: '150' },
  dimensions: [{
    field: 'region',
    label: 'Region',
    reconciles: true,
    members: [
      { label: 'EU', prior: '60', current: '200', delta: '140', share: '0.9333' },
      { label: 'US', prior: '40', current: '50', delta: '10', share: '0.0667' },
    ],
  }],
  unavailable: [],
  summary: 'Revenue rose by 150 (150%), mostly from EU.',
} as unknown as DriverAnalysisV1;

function evidence(kind: 'why' | 'unusual' | 'next', tiles: Parameters<typeof appTileQuestionEvidence>[0]['tiles'], source = revenueByMonth): AppTileQuestionEvidence {
  return appTileQuestionEvidence({ appId: 'commerce-pilot', dashboardId: 'overview', question: { kind, fromTileId: source.i }, source, tiles, trust: certified, now: today.getTime() });
}

function answer(input: { evidence: AppTileQuestionEvidence; tile?: AppViewTileV1; analysisAnswers?: boolean }) {
  return appTileQuestionResult({
    runId: 'run-1', startedAt: today.getTime(), evidence: input.evidence, tile: input.tile ?? tileOnScreen(), pageRunId: 'page-run', probeRunId: 'probe-run',
    analysisAnswers: input.analysisAnswers ?? true,
  });
}

const analysisOf = (result: ReturnType<typeof answer>) => (result.artifacts?.[0]?.payload as { analysis?: Record<string, unknown> } | undefined)?.analysis;
const columnsOf = (result: ReturnType<typeof answer>) => (result.result as { columns?: string[] } | undefined)?.columns;

describe('The App panel\'s tile questions (wave 4, layer B, both versions)', () => {
  it('reads a typed question with Ask\'s own words', () => {
    expect(appTileQuestionKindOf('Why did revenue fall last month?')).toEqual({ kind: 'why' });
    expect(appTileQuestionKindOf('Is this unusual?')).toEqual({ kind: 'unusual' });
    expect(appTileQuestionKindOf('Forecast revenue for the next 3 months')).toEqual({ kind: 'next', horizon: 3 });
    expect(appTileQuestionKindOf('What does this tile show?')).toBeNull();
    expect(appTileQuestionKindOf('')).toBeNull();
  });

  it('takes a page run\'s tile question only in its own shape', () => {
    expect(readAppTileQuestion({ kind: 'why', fromTileId: 'revenue-by-month' })).toEqual({ kind: 'why', fromTileId: 'revenue-by-month' });
    expect(readAppTileQuestion({ kind: 'next', fromTileId: 'revenue-by-month', horizon: 3 })).toEqual({ kind: 'next', fromTileId: 'revenue-by-month', horizon: 3 });
    expect(readAppTileQuestion({ kind: 'why', fromTileId: 'revenue-by-month', horizon: 3 })).toBeNull();
    expect(readAppTileQuestion({ kind: 'next', fromTileId: 'revenue-by-month', horizon: 40 })).toBeNull();
    expect(readAppTileQuestion({ kind: 'drivers', fromTileId: 'revenue-by-month' })).toBeNull();
    expect(readAppTileQuestion({ kind: 'why' })).toBeNull();
  });

  it('says plainly why a tile cannot answer, from its definition', () => {
    expect(appTileQuestionProblem(revenueByMonth, 'why')).toBeUndefined();
    expect(appTileQuestionProblem(revenueByMonth, 'next')).toBeUndefined();
    expect(appTileQuestionProblem(blockTile, 'why')).toMatch(/^This tile is not built from a Dataset/);
    expect(appTileQuestionProblem(textTile, 'why')).toBe('This tile has no figures to explain.');
    // A line split by region still has a change to explain, but no single series to forecast or check.
    expect(appTileQuestionProblem(byRegion, 'why')).toBeUndefined();
    expect(appTileQuestionProblem(byRegion, 'next')).toBe('This tile splits the line by region, so there is no single series to forecast.');
    expect(appTileQuestionProblem(byRegion, 'unusual')).toBe('This tile splits the line by region, so there is no single series to check.');
  });

  it('builds "What\'s next?" from the tile\'s own measure, date and grain', () => {
    const probe = appTileNextProbeItem(page, 'revenue-by-month', 3);
    expect(probe).toMatchObject({ i: 'revenue-by-month::next', sourceId: 'dataset:order_lines', forecast: { version: 1, measure: 'revenue', timeField: 'order_date', grain: 'month', horizon: 3 } });
    expect(appTileNextProbeItem(page, 'revenue-by-month').forecast).not.toHaveProperty('horizon');
    expect(() => appTileNextProbeItem(page, 'monthly-revenue')).toThrow(/not built from a Dataset/);
  });

  it('answers "Why did it change?" on a certified tile as Certified, with "Exact breakdown" when its checks pass', () => {
    const result = answer({ evidence: evidence('why', [{ tileId: 'revenue-by-month::why', status: 'ok', tileType: 'driver', driver }]) });
    expect(result.trustState).toBe('certified');
    expect(analysisOf(result)).toMatchObject({ trust: 'certified', line: { id: 'exact_breakdown', words: ANALYSIS_LINES.exact_breakdown.words } });
    expect(result.answer).toContain('Nov 2026 compared with Oct 2026.');
    expect(result.answer).toContain(ANALYSIS_LINES.exact_breakdown.sentence);
    expect(columnsOf(result)).toEqual(['Region', 'Oct 2026', 'Nov 2026', 'Change', 'Share of change']);
    expect((result.result as { rows: Array<Record<string, unknown>> }).rows[0]).toEqual({ Region: 'EU', 'Oct 2026': 60, 'Nov 2026': 200, Change: 140, 'Share of change': '93%' });
    expect(result.evaluations?.map((check) => [check.id, check.passed])).toEqual([['app-tile-question', true], ['app-tile-adds_up', true], ['app-tile-matches_tile', true]]);
  });

  it('withholds the second line when the figures are not the tile\'s own', () => {
    const shown = rows.map((row) => (row[timeAlias] === '2026-11-01' ? { ...row, [measureAlias]: 240 } : row));
    const result = answer({ evidence: evidence('why', [{ tileId: 'revenue-by-month::why', status: 'ok', driver }]), tile: tileOnScreen(shown) });
    expect(result.trustState).toBe('certified');
    expect(analysisOf(result)).not.toHaveProperty('line');
    expect(analysisOf(result)).toMatchObject({ withheld: 'For Nov 2026 this reads 250, but the tile shows 240.' });
  });

  it('with the new answers off, gives today\'s driver analysis under the tile\'s own label and nothing else', () => {
    const result = answer({ evidence: evidence('why', [{ tileId: 'revenue-by-month::why', status: 'ok', driver }]), analysisAnswers: false });
    expect(result.trustState).toBe('certified');
    expect(analysisOf(result)).toBeUndefined();
    expect(result.artifacts?.[0]?.title).toBe('Why Revenue by month moved');
    const unusual = answer({ evidence: evidence('unusual', [{ tileId: 'revenue-by-month', status: 'ok' }]), analysisAnswers: false });
    expect(unusual.answer).toBe('This question is not available here.');
  });

  it('answers "Is this unusual?" from the tile\'s own rows, never as Certified', () => {
    const check = checkTileUnusual({ query, rows, level: 0.99, additive: true, measureLabel: 'Revenue', today });
    expect(check).toMatchObject({ status: 'checked', target: { period: '2026-11-01', value: 250 } });
    const result = answer({ evidence: evidence('unusual', [{ tileId: 'revenue-by-month', status: 'ok', expectedRangeChecks: [check] }]) });
    expect(result.trustState).toBe('governed');
    expect(analysisOf(result)).toMatchObject({ program: 'unusual', trust: 'governed', line: { id: 'unusual_vs_history' } });
    expect(columnsOf(result)).toEqual(['Period', 'Revenue', 'Expected', 'Low', 'High']);
  });

  it('answers "What\'s next?" from the tile\'s history, never as Certified, and says plainly when it will not forecast', () => {
    const plan: ForecastTilePlan = { query, measure: { field: 'revenue', label: 'Revenue' }, grain: 'month', horizon: 1, level: 0.8, gaps: 'zero' };
    const history = Array.from({ length: 30 }, (_, index) => {
      const date = new Date(Date.UTC(2024, 5 + index, 1));
      return { period: date.toISOString().slice(0, 10), value: 1000 + index * 10 + (index % 3) * 5 };
    });
    const forecast = foldForecastTile({ plan, rows: history, today });
    expect(forecast.status).toBe('answered');
    const shown = history.map((point) => ({ [timeAlias]: point.period, [measureAlias]: point.value }));
    const result = answer({ evidence: evidence('next', [{ tileId: 'revenue-by-month::next', status: 'ok', tileType: 'forecast', forecast }]), tile: tileOnScreen(shown) });
    expect(result.trustState).toBe('governed');
    expect(analysisOf(result)).toMatchObject({ program: 'forecast', trust: 'governed' });
    expect(analysisOf(result)).not.toHaveProperty('forecast');
    expect(columnsOf(result)).toEqual(['Period', 'Forecast', 'Low', 'High']);

    const refused = foldForecastTile({ plan, rows: history.slice(0, 3), today });
    expect(refused.status).toBe('refused');
    const reply = answer({ evidence: evidence('next', [{ tileId: 'revenue-by-month::next', status: 'ok', tileType: 'forecast', forecast: refused }]), tile: tileOnScreen(shown) });
    expect(reply.trustState).toBe('not_applicable');
    expect(reply.answer).toBe(couldNotAnswer('Revenue by month', (refused as { message: string }).message));
    expect(reply.answer).toContain((refused as { message: string }).message);

    // A series with no values (as a semantic Dataset returns today, see the PR) is refused in the engine's words, put
    // after the tile's name as the panel's other refusals are.
    const empty = foldForecastTile({ plan, rows: [], today });
    expect(empty.status).toBe('refused');
    const emptyReply = answer({ evidence: evidence('next', [{ tileId: 'revenue-by-month::next', status: 'ok', tileType: 'forecast', forecast: empty }]), tile: tileOnScreen(shown) });
    expect(emptyReply.answer).toBe('“Revenue by month” could not answer this: the series has no values.');
  });

  it('the long-gap rule: a tile whose history skips a full season or more answers from the months after it, and both answers say where they start', () => {
    const SENTENCE = 'The history starts in December 2023: the 14 months before it have no rows.';
    const monthOf = (year: number, month: number) => new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    // June to September 2022, then no row for 14 months (October 2022 to November 2023), then 36 months to November 2026.
    const before = Array.from({ length: 4 }, (_, index) => ({ period: monthOf(2022, 5 + index), value: 900 + index }));
    const after = Array.from({ length: 36 }, (_, index) => ({ period: monthOf(2023, 11 + index), value: 1000 + index * 10 + (index % 3) * 5 }));
    const shown = (points: Array<{ period: string; value: number }>) => points.map((point) => ({ [timeAlias]: point.period, [measureAlias]: point.value }));
    const plan: ForecastTilePlan = { query, measure: { field: 'revenue', label: 'Revenue' }, grain: 'month', horizon: 1, level: 0.8, gaps: 'zero' };

    // "What's next?": main refused it ("14 months inside the series have no value (the first is October 2022)").
    const forecast = foldForecastTile({ plan, rows: [...before, ...after], today });
    expect(forecast).toMatchObject({ status: 'answered', startsAfterGap: { period: '2023-12-01', sentence: SENTENCE } });
    const next = answer({ evidence: evidence('next', [{ tileId: 'revenue-by-month::next', status: 'ok', tileType: 'forecast', forecast }]), tile: tileOnScreen(shown([...before, ...after])) });
    const nextAlone = answer({
      evidence: evidence('next', [{ tileId: 'revenue-by-month::next', status: 'ok', tileType: 'forecast', forecast: foldForecastTile({ plan, rows: after, today }) }]),
      tile: tileOnScreen(shown(after)),
    });
    const [head, line] = String(nextAlone.answer).split('\n\n');
    expect(line).toBeTruthy();
    expect(next.answer).toBe(`${head} ${SENTENCE}\n\n${line}`);

    // "Is this unusual?": the same start, said after the check's sentence (on months that vary, so a spread is measured).
    const varied = after.map((point, index) => ({ period: point.period, value: 1000 + ((index * 37) % 23) * 4 }));
    const check = checkTileUnusual({ query, rows: shown([...before, ...varied]), level: 0.99, additive: true, measureLabel: 'Revenue', today });
    expect(check).toMatchObject({ status: 'checked', startsAfterGap: { period: '2023-12-01', sentence: SENTENCE } });
    const unusual = answer({ evidence: evidence('unusual', [{ tileId: 'revenue-by-month', status: 'ok', expectedRangeChecks: [check] }]), tile: tileOnScreen(shown([...before, ...varied])) });
    const unusualAlone = answer({
      evidence: evidence('unusual', [{ tileId: 'revenue-by-month', status: 'ok', expectedRangeChecks: [checkTileUnusual({ query, rows: shown(varied), level: 0.99, additive: true, measureLabel: 'Revenue', today })] }]),
      tile: tileOnScreen(shown(varied)),
    });
    expect(unusual.answer).toBe(`${unusualAlone.answer} ${SENTENCE}`);
  });

  it('keeps an engine\'s own sentence and frames a short reason with the tile\'s name', () => {
    expect(couldNotAnswer('Revenue by month', 'The forecast could not say what its test proves, so it is not shown.'))
      .toBe('The forecast could not say what its test proves, so it is not shown.');
    expect(couldNotAnswer('Revenue by month', 'the series has no values')).toBe('“Revenue by month” could not answer this: the series has no values.');
    expect(couldNotAnswer('Revenue by month', '  ')).toBe('“Revenue by month” could not answer this.');
  });

  it('compares with the same period last year when asked, with the same labels and checks', () => {
    // Ask's own words for last year (analytical-frame.ts); a why without them compares with the period before.
    expect(appTileQuestionKindOf('Why did revenue fall vs last year?')).toEqual({ kind: 'why', comparison: 'previous_year' });
    expect(appTileQuestionKindOf('Why did revenue drop year over year?')).toEqual({ kind: 'why', comparison: 'previous_year' });
    expect(appTileQuestionKindOf('Why did revenue fall last month?')).toEqual({ kind: 'why' });
    expect(readAppTileQuestion({ kind: 'why', fromTileId: 'revenue-by-month', comparison: 'previous_year' })).toEqual({ kind: 'why', fromTileId: 'revenue-by-month', comparison: 'previous_year' });
    expect(readAppTileQuestion({ kind: 'why', fromTileId: 'revenue-by-month', comparison: 'previous_period' })).toEqual({ kind: 'why', fromTileId: 'revenue-by-month' });
    expect(readAppTileQuestion({ kind: 'unusual', fromTileId: 'revenue-by-month', comparison: 'previous_year' })).toBeNull();
    expect(readAppTileQuestion({ kind: 'why', fromTileId: 'revenue-by-month', comparison: 'last_week' })).toBeNull();

    // November 2026 against November 2025: both totals are the tile's own figures on screen.
    const nov2025 = Number(rows.find((row) => row[timeAlias] === '2025-11-01')![measureAlias]);
    const yearAgo = {
      ...driver,
      periods: { current: driver.periods.current, prior: { start: '2025-11-01T00:00:00.000Z', end: '2025-12-01T00:00:00.000Z' } },
      headline: { ...driver.headline, prior: String(nov2025) },
    } as DriverAnalysisV1;
    const asked = appTileQuestionEvidence({
      appId: 'commerce-pilot', dashboardId: 'overview', question: { kind: 'why', fromTileId: 'revenue-by-month', comparison: 'previous_year' }, source: revenueByMonth,
      tiles: [{ tileId: 'revenue-by-month::why', status: 'ok', driver: yearAgo }], trust: certified, now: today.getTime(),
    });
    expect(asked.comparison).toBe('previous_year');
    const result = answer({ evidence: asked });
    expect(result.trustState).toBe('certified');
    expect(result.answer).toContain('Nov 2026 compared with Nov 2025.');
    expect(analysisOf(result)).toMatchObject({ trust: 'certified', line: { id: 'exact_breakdown', words: ANALYSIS_LINES.exact_breakdown.words } });
    const askedOf = (answered: ReturnType<typeof answer>) => (answered.artifacts?.[0]?.payload as { appTileQuestion?: Record<string, unknown> }).appTileQuestion;
    expect(askedOf(result)).toMatchObject({ kind: 'why', tileId: 'revenue-by-month', comparison: 'previous_year', grain: 'month' });
    // The period before is the default, and the answer says which it compared with.
    expect(askedOf(answer({ evidence: evidence('why', [{ tileId: 'revenue-by-month::why', status: 'ok', driver }]) }))).toMatchObject({ comparison: 'previous_period', grain: 'month' });
  });

  it('offers nothing a semantic model\'s Dataset can only fail, and says why plainly', () => {
    const semantic = { ...revenueByMonth, i: 'semantic-margin-by-month', title: 'Semantic margin by month', sourceId: 'app:semantic:commerce:74ff4456be9ecc206456' } as DashboardGridItem;
    expect(isSemanticDatasetTile(semantic)).toBe(true);
    expect(isSemanticDatasetTile(revenueByMonth)).toBe(false);
    expect(appTileQuestionProblem(semantic, 'why')).toBe('This tile is built on a semantic model, which does not offer period comparisons, so ZLens cannot split its change by period.');
    expect(appTileQuestionProblem(semantic, 'next')).toBe('This tile is built on a semantic model, and ZLens cannot forecast one yet.');
    expect(appTileQuestionProblem(semantic, 'unusual')).toBeUndefined();
    expect(appTileSourceProblem(revenueByMonth, 'why')).toBeUndefined();
    expect(() => appTileNextProbeItem({ ...page, layout: { ...page.layout, items: [semantic] } } as DashboardDocument, semantic.i)).toThrow(/cannot forecast one yet/);
  });

  describe('"Why did it change?" only where the tile\'s data can compare periods (B13)', () => {
    // Test 1: "How many flights were cancelled each day in Flights live", an Ask answer added to an App, is a saved
    // query (#443). A line built from its fields offered "Why did it change?" and then refused.
    const askAnswer = savedQueryResultDescriptor({
      sourceId: 'app:block:general:ask-daily', sourceRevision: 'sha256:r1', savedQuery: 'How many flights were cancelled each day in Flights live',
      qualifiedId: 'general::block::cancelled_by_day', lifecycle: 'draft', certified: false,
      columns: [{ name: 'FL_DATE', type: 'DATE' }, { name: 'CANCELLED_FLIGHTS', type: 'BIGINT' }], groupBy: ['FL_DATE'], typesFrom: 'run',
    })!;
    const cancelledByDay = {
      i: 'cancelled-by-day', x: 0, y: 0, w: 6, h: 4, title: 'Cancelled Flights by day', sourceId: askAnswer.id,
      query: { dimensions: [{ field: 'FL_DATE', timeGrain: 'day' }], measures: [{ measure: 'CANCELLED_FLIGHTS' }] },
    } as DashboardGridItem;
    const ordersDataset = {
      version: 1, id: 'dataset:order_lines', kind: 'block', sourceRevision: 'r1', snapshotId: 's1', label: 'Order lines',
      contractRef: { kind: 'block_source', id: 'order_lines', fingerprint: 'c1' },
      binding: { sourceQualifiedId: 'order_lines', sourceRevision: 'r1', contractFingerprint: 'c1', state: 'valid' },
      lifecycle: 'certified', trust: 'certified', grain: { entityIds: ['order_line'], keyFields: ['order_line_id'] },
      fields: [
        { kind: 'physical', name: 'order_date', qualifiedId: 'o.order_date', type: 'date', role: 'time', status: 'approved', time: { grains: ['day', 'month'] } },
        { kind: 'physical', name: 'region', qualifiedId: 'o.region', type: 'string', role: 'dimension', status: 'approved' },
        { kind: 'measure', name: 'revenue', qualifiedId: 'o.revenue', aggregation: 'sum', dependsOn: [], additivity: { entities: 'additive', time: 'additive' }, allowedAggs: ['sum'], status: 'approved' },
      ],
      operations: ['filter', 'group', 'trend', 'compare'],
      execution: { route: 'governed_sql' },
    } as unknown as DatasetDescriptor;

    it('reproduces the cause: a saved query\'s fields offer no period comparison, so the driver analysis refuses', () => {
      expect(askAnswer.operations).not.toContain('compare');
      const planned = planDriverQueries({ version: 1, measure: 'CANCELLED_FLIGHTS', timeField: 'FL_DATE', grain: 'day', anchor: '2022-12-23', comparison: 'previous_period', dimensions: ['*'] }, askAnswer);
      expect(planned).toEqual({ status: 'blocked', reason: 'How many flights were cancelled each day in Flights live does not allow period comparisons.' });
    });

    it('marks such a tile in the page run, so the page offers no "Why did it change?"; a Dataset that compares periods is left as it is', () => {
      const tiles: Array<{ tileId: string; status: string; [key: string]: unknown }> = [
        { tileId: 'cancelled-by-day', status: 'ok' },
        { tileId: 'revenue-by-month', status: 'ok' },
        { tileId: 'revenue-by-region', status: 'ok' },
        { tileId: 'monthly-revenue', status: 'ok' },
      ];
      const descriptors = new Map<string, DatasetDescriptor>([[askAnswer.id, askAnswer], [ordersDataset.id, ordersDataset]]);
      markTileQuestionsNotOffered({ tiles, items: [cancelledByDay, revenueByMonth, byRegion, blockTile], descriptorFor: (item) => descriptors.get(item.sourceId ?? '') });
      expect(tiles[0]).toEqual({ tileId: 'cancelled-by-day', status: 'ok', questionsNotOffered: { why: SAVED_QUERY_WHY_PROBLEM } });
      expect(tiles.slice(1).map((tile) => tile.questionsNotOffered)).toEqual([undefined, undefined, undefined]);
      // A tile that did not run, a probe, or a source with no current Dataset: nothing is decided for it.
      const other: Array<{ tileId: string; status: string; [key: string]: unknown }> = [{ tileId: 'cancelled-by-day', status: 'error' }, { tileId: 'cancelled-by-day::why', status: 'ok' }];
      markTileQuestionsNotOffered({ tiles: other, items: [cancelledByDay, { ...cancelledByDay, i: 'cancelled-by-day::why' }], descriptorFor: () => askAnswer });
      markTileQuestionsNotOffered({ tiles: [{ tileId: 'cancelled-by-day', status: 'ok' }], items: [cancelledByDay], descriptorFor: () => undefined });
      expect(other.map((tile) => tile.questionsNotOffered)).toEqual([undefined, undefined]);
    });

    it('a typed "why" on such a tile says plainly what its data lacks; "Is this unusual?" and "What\'s next?" are unchanged', () => {
      expect(appTileQuestionProblem(cancelledByDay, 'why', askAnswer)).toMatch(/^This tile is built on a saved query, which does not offer period comparisons/);
      expect(appTileQuestionProblem(cancelledByDay, 'why', askAnswer)).toBe(SAVED_QUERY_WHY_PROBLEM);
      expect(appTileQuestionProblem(cancelledByDay, 'unusual', askAnswer)).toBeUndefined();
      expect(appTileQuestionProblem(cancelledByDay, 'next', askAnswer)).toBeUndefined();
      expect(appTileQuestionProblem(revenueByMonth, 'why', ordersDataset)).toBeUndefined();
      // Certifying the saved query does not add a period comparison: still not offered.
      expect(appTileWhyDataProblem(cancelledByDay, { ...askAnswer, lifecycle: 'certified', trust: 'certified' } as DatasetDescriptor)).toBe(SAVED_QUERY_WHY_PROBLEM);
      // Periods it can compare, but no field to split the change by.
      const noSplit = { ...ordersDataset, fields: ordersDataset.fields.filter((field) => field.name !== 'region') } as DatasetDescriptor;
      expect(appTileWhyDataProblem(revenueByMonth, noSplit)).toMatch(/has no field to split its change by/);
      expect(appTileWhyDataProblem(revenueByMonth, noSplit)).toBe(NO_SPLIT_WHY_PROBLEM);
      // Without a descriptor (the server could not read it), the answer is today's.
      expect(appTileQuestionProblem(cancelledByDay, 'why')).toBeUndefined();
    });
  });

  it('gives a read-only link the why answer itself, with no action that needs Ask', () => {
    const result = answer({ evidence: evidence('why', [{ tileId: 'revenue-by-month::why', status: 'ok', driver }]) });
    const link = appTileLinkAnswer(result);
    expect(link).toMatchObject({ route: 'certified_answer', status: 'completed', trustState: 'certified', answer: result.answer, evaluations: result.evaluations });
    expect(link).not.toHaveProperty('nextActions');
    expect(JSON.stringify(link)).not.toContain('Research deeper');
  });

  it('says what went wrong when the probe did not run, and never answers from another tile', () => {
    const missing = answer({ evidence: evidence('why', []) });
    expect(missing.trustState).toBe('not_applicable');
    expect(missing.answer).toBe('“Revenue by month” could not answer this: The comparison did not run.');
    const failed = answer({ evidence: evidence('why', [{ tileId: 'revenue-by-month::why', status: 'error', error: 'This tile could not run with the current source and filters.' }]) });
    expect(failed.answer).toBe('“Revenue by month” could not answer this: This tile could not run with the current source and filters.');
    const other = answer({ evidence: evidence('why', [{ tileId: 'revenue-by-region::why', status: 'ok', driver }]) });
    expect(other.trustState).toBe('not_applicable');
  });
});

describe('a read-only link\'s answer route: fixed words, never an error\'s text', () => {
  const secret = 'SELECT secret FROM internal_table at /srv/zlens/apps/cli/src/local-runtime.ts:24132';
  const thrown = () => Object.assign(new Error(secret), { stack: `Error: ${secret}\n    at answerAppTileQuestion (local-runtime.ts:8354:5)` });
  const answered = { summary: 'Revenue fell.', answer: 'Revenue fell.', status: 'completed', trustState: 'certified', resolvedRoute: 'certified_answer', artifacts: [], evaluations: [] } as never;
  const call = (request: { appId?: string; dashboardId?: string; body?: unknown }, deps: Partial<Parameters<typeof appTileAnswerResponse>[1]> = {}) => {
    const logged: unknown[] = [];
    const response = appTileAnswerResponse({ appId: 'commerce-pilot', dashboardId: 'overview', body: { tileId: 'revenue-by-month' }, ...request }, {
      askedAppViewFor: () => ({ context: {} }),
      answer: () => answered,
      logError: (error) => { logged.push(error); },
      ...deps,
    });
    return { ...response, text: JSON.stringify(response.body), logged };
  };

  it('answers a failing answer with one fixed sentence and logs the error on the server only', () => {
    for (const deps of [{ answer: () => { throw thrown(); } }, { askedAppViewFor: () => { throw thrown(); } }]) {
      const failed = call({}, deps);
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: APP_TILE_ANSWER_WORDS.failed });
      expect(failed.text).not.toContain('secret');
      expect(failed.text).not.toContain('local-runtime');
      expect(failed.logged).toHaveLength(1);
      expect((failed.logged[0] as Error).message).toBe(secret);
    }
  });

  it('answers a malformed address with a fixed 400 and runs nothing', () => {
    let asked = 0;
    for (const request of [{ appId: '%E0%A4%A' }, { dashboardId: '%' }, { appId: '%20' }]) {
      const bad = call(request, { askedAppViewFor: () => { asked += 1; return { context: {} }; } });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: APP_TILE_ANSWER_WORDS.badAddress });
      expect(bad.text).not.toMatch(/URI|malformed/i);
      expect(bad.logged).toHaveLength(0);
    }
    expect(asked).toBe(0);
  });

  it('answers each known case in plain words, and a good request with the answer', () => {
    expect(call({ body: {} }).body).toEqual({ error: APP_TILE_ANSWER_WORDS.noTile });
    expect(call({ body: 'not json' }).body).toEqual({ error: APP_TILE_ANSWER_WORDS.noTile });
    expect(call({}, { askedAppViewFor: () => undefined })).toMatchObject({ status: 404, body: { error: APP_TILE_ANSWER_WORDS.noPage } });
    expect(call({}, { answer: () => undefined })).toMatchObject({ status: 400, body: { error: APP_TILE_ANSWER_WORDS.noAnswer } });
    let workspace: Record<string, unknown> | undefined;
    const ok = call({ appId: 'commerce%20pilot', body: { tileId: 'revenue-by-month', pageRunId: 'page-1', probeRunId: 'probe-1', comparison: 'previous_year' } }, {
      answer: (sent) => { workspace = sent; return answered; },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ answer: { route: 'certified_answer', trustState: 'certified', answer: 'Revenue fell.' } });
    expect(workspace).toEqual({
      surface: 'apps', appId: 'commerce pilot', dashboardId: 'overview', dashboardRunId: 'page-1', tileId: 'revenue-by-month',
      tileQuestion: { kind: 'why', runId: 'probe-1', comparison: 'previous_year' },
    });
  });
});
