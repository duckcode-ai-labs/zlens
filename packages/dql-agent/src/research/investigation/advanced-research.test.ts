import { describe, expect, it } from 'vitest';
import { breakdownWordingProblems } from '@zlens/core';
import { parseExactDecimal } from '../../analytical-execution-graph.js';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { verifyAskNarration } from '../../ask-result-narration.js';
import { breakdownAnswer, incompletePeriodAnswerText } from './breakdown-answer.js';
import { contributionTable, mixRateSplit } from './contribution.js';
import { candidateDimensions } from './dimensions.js';
import { runInvestigation } from './loop.js';
import { buildInvestigationReport } from './report.js';
import type { InvestigationFrameV1, InvestigationReportV1, InvestigationRuntime } from './types.js';
import { dimensionVerdict, offsettingMovers, simpsonsParadox, strongestDrillParent } from './verdicts.js';

/**
 * ADVANCED ANALYTICS RESEARCH (the ZLens app for Snowflake only): the gaps the why-and-forecast benchmark and the
 * Phase 0 test found, each fixed with the host's `advancedAnalytics` switch on and shown unchanged with it off.
 */
const d = (text: string) => parseExactDecimal(text)!;
const TIME = 'dimension:sales.sold_at';
const REVENUE = 'metric:sales.revenue';
const DIMS = ['a_region', 'b_channel', 'c_category', 'd_segment'] as const;
type Dim = (typeof DIMS)[number];
const REF = (dim: Dim) => `dimension:sales.${dim}`;
const LABEL: Record<Dim, string> = { a_region: 'A region', b_channel: 'B channel', c_category: 'C category', d_segment: 'D segment' };
const MEMBERS: Record<Dim, [string, string]> = { a_region: ['Europe', 'Asia'], b_channel: ['Online', 'Store'], c_category: ['Kitchen', 'Bags'], d_segment: ['Gold', 'Silver'] };
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'revenue', model: 'sales', label: 'Revenue', aggregation: 'sum' }],
  dimensions: [
    { name: 'sold_at', model: 'sales', dataType: 'timestamp', isTime: true, timeGrains: ['day', 'month'] },
    ...DIMS.map((name) => ({ name, model: 'sales', label: LABEL[name], dataType: 'string' })),
  ],
});
type Row = Record<Dim, string> & { month: string; revenue: number };

/** Every cell 100 a month in July and August 2024 and July 2025; August 2025 is what `august` says. */
function rows(august: (cell: Record<Dim, string>) => number): Row[] {
  const out: Row[] = [];
  for (const month of ['2024-07-01', '2024-08-01', '2025-07-01', '2025-08-01']) {
    for (const a of MEMBERS.a_region) for (const b of MEMBERS.b_channel) for (const c of MEMBERS.c_category) for (const s of MEMBERS.d_segment) {
      const cell = { a_region: a, b_channel: b, c_category: c, d_segment: s };
      out.push({ month, ...cell, revenue: month === '2025-08-01' ? august(cell) : 100 });
    }
  }
  return out;
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);
const dimOf = (ref: string) => DIMS.find((dim) => REF(dim) === ref);

function answer(data: Row[], intent: AnalyticalIntentV1): PipelineOutcome {
  const window = intent.time?.window;
  let kept = data.filter((row) => !window || (row.month >= window.start && row.month < window.end));
  for (const filter of intent.filters) {
    const dim = dimOf(filter.ref);
    if (dim && filter.op === 'eq') kept = kept.filter((row) => row[dim] === filter.values[0]);
  }
  const columnOf = (group: AnalyticalIntentV1['groupBy'][number]) => (group.role === 'time' ? `sold_at__${group.grain}` : dimOf(group.ref)!);
  const groups = new Map<string, { key: Record<string, unknown>; value: number }>();
  for (const row of kept) {
    const key = Object.fromEntries(intent.groupBy.map((group) => [columnOf(group), group.role === 'time' ? row.month : row[dimOf(group.ref)!]]));
    const id = JSON.stringify(key);
    const entry = groups.get(id) ?? { key, value: 0 };
    entry.value += row.revenue;
    groups.set(id, entry);
  }
  return {
    kind: 'answered', intent, text: '',
    result: {
      columns: [...intent.groupBy.map(columnOf), 'value'],
      rows: [...groups.values()].map((entry) => ({ ...entry.key, value: entry.value })),
      rowCount: groups.size, executionTimeMs: 1,
      columnsMeta: [
        ...intent.groupBy.map((group) => (group.role === 'time' ? { name: columnOf(group), kind: 'date' as const, ref: TIME } : { name: columnOf(group), kind: 'text' as const, ref: group.ref })),
        { name: 'value', kind: 'currency' as const, unit: 'USD', ref: REVENUE },
      ] as never,
    },
    candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } as never,
    receipt: receipt(),
  } as PipelineOutcome;
}

const august = {
  version: 1, kind: 'analytics', reading: 'Revenue in August 2025.', measures: [{ ref: REVENUE }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
  time: { ref: TIME, grain: 'month', window: { start: '2025-08-01', end: '2025-09-01' } },
} as AnalyticalIntentV1;

async function investigate(data: Row[], advancedAnalytics: boolean): Promise<InvestigationReportV1> {
  const runtime: InvestigationRuntime = {
    read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
    runIntent: async (intent) => answer(data, intent),
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: () => undefined,
    ...(advancedAnalytics ? { advancedAnalytics: true } : {}),
  };
  const outcome = await runInvestigation({ question: 'Why did revenue change in August 2025?', source: { kind: 'run', runId: 'run-1', intent: august }, runtime, now: () => new Date('2025-09-12T12:00:00Z') });
  if (outcome.kind !== 'report') throw new Error(`expected a report, got ${outcome.kind}`);
  return outcome.report;
}

describe('a change in two crossed dimensions (benchmark where-14 to where-17)', () => {
  // Only Europe's Gold customers fell: 50 in each of its four cells.
  const crossed = rows((cell) => (cell.a_region === 'Europe' && cell.d_segment === 'Gold' ? 50 : 100));

  it('on: the drill looks at every measured dimension, so it reaches the cell in the fourth one', async () => {
    const report = await investigate(crossed, true);
    const cell = report.drivers.find((driver) => driver.path.length === 2 && driver.path[0]!.member.label === 'Europe' && driver.path[1]!.member.label === 'Gold');
    expect(cell, report.text).toBeDefined();
    expect(Number(cell!.share)).toBe(1);
    expect(report.text).toMatch(/Within A region: Europe, D segment: Gold accounted for 100\.0% of its change/);
  });

  it('off: the drill stops at the next two dimensions, exactly as before (Standard OSS impact: none)', async () => {
    const report = await investigate(crossed, false);
    expect(report.drivers.some((driver) => driver.path.length === 2 && driver.path[1]!.dimension.label === 'D segment')).toBe(false);
    expect(report).not.toHaveProperty('offsetting');
  });
});

describe('the drill starts from the most concentrated member (benchmark where-04)', () => {
  it('picks the member far beyond its size over an earlier dimension\'s member that is mostly its own size', () => {
    // Region: the UK is 60% of the prior total and makes 97% of the fall. Customer type: Guests are 30% and make all of it.
    const region = dimensionVerdict(contributionTable({ additivity: 'additive', totalCurrent: d('900'), totalPrior: d('1000'), members: [
      { key: 'UK', value: 'UK', label: 'UK', prior: d('600'), current: d('503') },
      { key: 'EU', value: 'EU', label: 'EU', prior: d('400'), current: d('397') },
    ] }));
    const customer = dimensionVerdict(contributionTable({ additivity: 'additive', totalCurrent: d('900'), totalPrior: d('1000'), members: [
      { key: 'Guest', value: 'Guest', label: 'Guest', prior: d('300'), current: d('199.6') },
      { key: 'Member', value: 'Member', label: 'Member', prior: d('700'), current: d('700.4') },
    ] }));
    const items = [{ name: 'region', verdict: region }, { name: 'customer type', verdict: customer }];
    expect(strongestDrillParent(items)).toMatchObject({ item: { name: 'customer type' }, target: { label: 'Guest' } });
    // The old choice was the first dimension with a member worth drilling.
    expect(items.find((item) => item.verdict.members.some((member) => member.verdict === 'supported'))?.name).toBe('region');
  });
});

describe('two members that offset each other (benchmark where-22 to where-26)', () => {
  // Online rose 200 and Store fell 160; the total moved 40.
  const offset = rows((cell) => (cell.b_channel === 'Online' ? 125 : cell.b_channel === 'Store' ? 80 : 100));

  it('on: names both movers, with their changes, and says they offset each other', async () => {
    const report = await investigate(offset, true);
    expect(report.offsetting?.[0]).toMatchObject({ dimension: { label: 'B channel' }, rising: { label: 'Online' }, falling: { label: 'Store' } });
    expect(Number(report.offsetting![0]!.rising.delta.value)).toBe(200);
    expect(Number(report.offsetting![0]!.falling.delta.value)).toBe(-160);
    expect(report.offsetting![0]!.text).toBe('B channel: Online rose 200.00 and B channel: Store fell 160.00; they offset each other, so Revenue moved 40.00 in all.');
    expect(report.text.split('\n\n')[1]!.startsWith(report.offsetting![0]!.text)).toBe(true);
    expect(breakdownAnswer(report)?.offsetting).toEqual([{ dimension: 'B channel', rising: 'Online', falling: 'Store', text: report.offsetting![0]!.text }]);
    expect(verifyAskNarration({ text: report.text, factSet: report.facts }), report.text).toMatchObject({ ok: true });
    expect(breakdownWordingProblems(report.text)).toEqual([]);
  });

  it('off: neither mover is named, exactly as before', async () => {
    const report = await investigate(offset, false);
    expect(report).not.toHaveProperty('offsetting');
    expect(report.text).not.toMatch(/offset each other/);
  });

  it('needs two big movers that really offset', () => {
    const table = (members: Array<[string, string, string]>) => contributionTable({ additivity: 'additive', totalPrior: d('300'), totalCurrent: d(String(300 + members.reduce((sum, [, prior, current]) => sum + Number(current) - Number(prior), 0))),
      members: members.map(([label, prior, current]) => ({ key: label, value: label, label, prior: d(prior), current: d(current) })) });
    expect(offsettingMovers(table([['A', '100', '200'], ['B', '100', '20'], ['C', '100', '100']]))).toMatchObject({ rising: { label: 'A' }, falling: { label: 'B' } });
    // Both fell: nothing offsets.
    expect(offsettingMovers(table([['A', '100', '50'], ['B', '100', '60'], ['C', '100', '100']]))).toBeUndefined();
    // The total moved more than the smaller mover: one move, not two offsetting ones.
    expect(offsettingMovers(table([['A', '100', '300'], ['B', '100', '90'], ['C', '100', '100']]))).toBeUndefined();
  });
});

describe("Simpson's paradox in a ratio (benchmark mix-10)", () => {
  // Price per unit: every category's own price rose 3%, but volume moved to the cheap category, so the average fell.
  const members = [
    { key: 'Beer', label: 'Beer', priorNumerator: d('200'), priorDenominator: d('100'), currentNumerator: d('391.4'), currentDenominator: d('190') },
    { key: 'Spirits', label: 'Spirits', priorNumerator: d('3000'), priorDenominator: d('100'), currentNumerator: d('2317.5'), currentDenominator: d('75') },
  ];

  it('is flagged when every member\'s own rate moved one way and the total the other', () => {
    const split = mixRateSplit(members)!;
    expect(Number(split.change.coefficient)).toBeLessThan(0);
    expect(simpsonsParadox(split)).toEqual({ membersMoved: 'up', totalMoved: 'down', members: 2 });
    // Members that moved both ways are no paradox.
    expect(simpsonsParadox(mixRateSplit([members[0]!, { ...members[1]!, currentNumerator: d('2000') }])!)).toBeUndefined();
  });

  it('on: the report says so in plain words; off: it does not', () => {
    const split = mixRateSplit(members)!;
    const frame = {
      version: 1, question: 'q', reading: 'r', source: { kind: 'question' }, timeRef: TIME, grain: 'month', baseFilters: [], shape: 'change', lane: 'governed', notes: [], windowBasis: 'stated',
      metric: { ref: 'metric:sales.price_per_unit', label: 'price per unit', additivity: 'ratio', ratio: { numeratorRef: 'metric:sales.revenue', denominatorRef: 'metric:sales.units' } },
      windows: {
        current: { start: '2025-08-01', end: '2025-09-01', label: 'August 2025' }, prior: { start: '2025-07-01', end: '2025-08-01', label: 'July 2025' },
        yearAgo: { start: '2024-08-01', end: '2024-09-01', label: 'August 2024' }, yearAgoPrior: { start: '2024-07-01', end: '2024-08-01', label: 'July 2024' },
      },
    } as unknown as InvestigationFrameV1;
    const build = (advanced: boolean) => buildInvestigationReport({
      question: 'Did prices go down?', frame,
      headline: { current: split.currentRatio, prior: split.priorRatio, queryIds: ['q1'], aiSql: false, noData: false } as never,
      drivers: { analysed: [], drilled: [], notInvestigated: [], excluded: [], candidates: 1, selection: 'ranked', aiSql: false, mixRate: { dimension: { ref: 'dimension:sales.category', label: 'category' }, split, queryIds: ['q2'] } } as never,
      caveats: [], queries: [], context: [], ...(advanced ? { advanced: true } : {}),
    });
    const on = build(true);
    expect(on.paradox).toMatchObject({ membersMoved: 'up', totalMoved: 'down', dimension: { label: 'category' } });
    expect(on.text).toContain("By category, every member's own price per unit rose, yet the total fell: the mix shifted toward members with lower price per unit (Simpson's paradox).");
    expect(breakdownWordingProblems(on.text)).toEqual([]);
    const off = build(false);
    expect(off).not.toHaveProperty('paradox');
    expect(off.text).not.toContain('paradox');
  });
});

describe('a code column is a category (Phase 0, story 1: the airline)', () => {
  const flights = buildVocabularyIndex({
    relations: [{ schema: 'aa', name: 'flights', columns: [
      { name: 'cancelled', dataType: 'number' }, { name: 'flight_date', dataType: 'date' }, { name: 'airline_code', dataType: 'varchar' },
      { name: 'cancellation_code', dataType: 'varchar' }, { name: 'flight_id', dataType: 'integer' }, { name: 'tail_number', dataType: 'varchar' }, { name: 'origin_state', dataType: 'varchar' },
    ] }],
  });
  const frame = { metric: { ref: 'column:aa.flights.cancelled', label: 'cancelled', additivity: 'additive' as const }, timeRef: 'column:aa.flights.flight_date', baseFilters: [], lane: 'ai' as const, reading: 'Cancellations in December 2022.' };
  const refs = (codesAsCategories: boolean) => candidateDimensions({ vocabulary: flights, frame, question: 'Why did cancellations rise?', relations: ['aa.flights'], cap: 8, ...(codesAsCategories ? { codesAsCategories } : {}) }).candidates.map((candidate) => candidate.ref);

  it('on: the airline and cancellation codes are candidates; an id or a number is not', () => {
    expect(refs(true)).toEqual(expect.arrayContaining(['column:aa.flights.airline_code', 'column:aa.flights.cancellation_code']));
    expect(refs(true)).not.toContain('column:aa.flights.flight_id');
    expect(refs(true)).not.toContain('column:aa.flights.tail_number');
  });

  it('off: codes are keys, exactly as before', () => {
    expect(refs(false)).not.toContain('column:aa.flights.airline_code');
    expect(refs(false)).toEqual(['column:aa.flights.origin_state']);
  });
});

describe('an incomplete period leads and replaces the segments (Phase 0, story 2)', () => {
  it('says the periods cannot be compared first, keeps the measured figures, and lists no segment', async () => {
    const report = await investigate(rows((cell) => (cell.b_channel === 'Online' ? 50 : 100)), true);
    const partial: InvestigationReportV1 = { ...report, caveats: [...report.caveats, { code: 'coverage_gap', text: 'August 2025 has data on 26% of its days against 87% for July 2025; a period with fewer days of data can look like a drop.' }] };
    const analysis = breakdownAnswer(partial)!;
    expect(analysis.periodsIncomplete?.text).toBe('August 2025 and July 2025 cannot be compared as they are. August 2025 has data on 26% of its days against 87% for July 2025; a period with fewer days of data can look like a drop.');
    expect(analysis.line).toBeUndefined();
    expect(analysis.spreadOut).toBeUndefined();
    const text = incompletePeriodAnswerText(partial, analysis);
    const [first, second] = text.split('\n\n');
    expect(first).toBe(analysis.periodsIncomplete!.text);
    expect(second!.startsWith('Measured as they are: Revenue fell')).toBe(true);
    expect(text).not.toMatch(/accounted for/);
    expect(text.match(/26% of its days/g)).toHaveLength(1);
  });
});
