import { describe, expect, it } from 'vitest';
import { ANALYSIS_LINES, breakdownWordingProblems } from '@zlens/core';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { verifyAskNarration } from '../../ask-result-narration.js';
import {
  BREAKDOWN_COMPARISON, breakdownAddsUpExactly, breakdownAnswer, breakdownAnswerText, breakdownPeriodTotals, breakdownRecipeStatus, certifiedBreakdownChecks, matchesCertifiedAnswer,
  EXACT_BREAKDOWN_LINE, signedFindingLine, SPREAD_OUT_SENTENCE, type BreakdownRecipeRefV1,
} from './breakdown-answer.js';
import { runInvestigation } from './loop.js';
import type { InvestigationReportV1, InvestigationRuntime } from './types.js';

const TIME = 'dimension:orders.ordered_at';
const REVENUE = 'metric:orders.revenue';
const CATEGORY = 'dimension:orders.category';
const LOCATION = 'dimension:orders.location';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'revenue', model: 'orders', label: 'Revenue', aggregation: 'sum' }],
  dimensions: [
    { name: 'ordered_at', model: 'orders', dataType: 'timestamp', isTime: true, timeGrains: ['day', 'month'] },
    { name: 'category', model: 'orders', label: 'Category', dataType: 'string' },
    { name: 'location', model: 'orders', label: 'Location', dataType: 'string' },
  ],
});
const FIELD: Record<string, 'category' | 'location'> = { [CATEGORY]: 'category', [LOCATION]: 'location' };
type Row = { month: string; category: string; location: string; revenue: number };

/**
 * July and August 2024 and July 2025: beverage 300 and food 700 a month, split
 * evenly between two locations. August 2025 is what each story says.
 */
function months(august2025: (category: string, location: string) => number): Row[] {
  const rows: Row[] = [];
  for (const month of ['2024-07-01', '2024-08-01', '2025-07-01', '2025-08-01']) {
    for (const location of ['Downtown', 'Airport']) {
      for (const [category, base] of [['beverage', 150], ['food', 350]] as const) {
        rows.push({ month, category, location, revenue: month === '2025-08-01' ? august2025(category, location) : base });
      }
    }
  }
  return rows;
}
/** Beverage halves in both locations: the whole fall is beverage. */
const CONCENTRATED = months((category) => (category === 'beverage' ? 75 : 350));
/** Every part falls by the same fifth: nothing stands out. */
const SPREAD = months((category) => (category === 'beverage' ? 120 : 280));
/** Flat: August 2025 is the same as July. */
const STEADY = months((category) => (category === 'beverage' ? 150 : 350));

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);

interface Story {
  rows: Row[];
  tier?: 'semantic' | 'exploratory';
  /** A grouped statement that leaves this category out: its members no longer add up to the change. */
  lose?: string;
  /** Added to one grouped member's figure, as a floating-point sum can be. */
  noise?: number;
  /** A certified saved query answers the headline (the number explained is certified). */
  certifiedHeadline?: boolean;
  /** Added to one member in every month of a grouped result: the change still adds up, the totals do not. */
  periodOffset?: number;
}

function answer(story: Story, intent: AnalyticalIntentV1): PipelineOutcome {
  const window = intent.time?.window;
  let rows = story.rows.filter((row) => !window || (row.month >= window.start && row.month < window.end));
  for (const filter of intent.filters) {
    const field = FIELD[filter.ref];
    if (field && filter.op === 'eq') rows = rows.filter((row) => row[field] === filter.values[0]);
  }
  const grouped = intent.groupBy.some((group) => group.role !== 'time');
  if (grouped && story.lose) rows = rows.filter((row) => row.category !== story.lose);
  const columnOf = (group: AnalyticalIntentV1['groupBy'][number]) => (group.role === 'time' ? `ordered_at__${group.grain}` : FIELD[group.ref]!);
  const groups = new Map<string, { key: Record<string, unknown>; value: number }>();
  for (const row of rows) {
    const key = Object.fromEntries(intent.groupBy.map((group) => [columnOf(group), group.role === 'time' ? row.month : row[FIELD[group.ref]!]]));
    const id = JSON.stringify(key);
    const entry = groups.get(id) ?? { key, value: 0 };
    entry.value += row.revenue;
    groups.set(id, entry);
  }
  const values = [...groups.values()];
  if (grouped && story.noise && values[0]) values[0].value += story.noise;
  if (grouped && story.periodOffset) for (const entry of values) if (Object.values(entry.key).includes('food') || Object.values(entry.key).includes('Downtown')) entry.value += story.periodOffset;
  const certified = !grouped && story.certifiedHeadline && intent.groupBy.some((group) => group.role === 'time');
  const tier = certified ? 'certified' : story.tier ?? 'semantic';
  return {
    kind: 'answered', intent, text: '',
    result: {
      columns: [...intent.groupBy.map(columnOf), 'value'],
      rows: values.map((entry) => ({ ...entry.key, value: entry.value })),
      rowCount: groups.size,
      executionTimeMs: 1,
      columnsMeta: [
        ...intent.groupBy.map((group) => (group.role === 'time' ? { name: columnOf(group), kind: 'date' as const, ref: TIME } : { name: columnOf(group), kind: 'text' as const, ref: group.ref })),
        { name: 'value', kind: 'currency' as const, unit: 'USD', ref: REVENUE },
      ] as never,
    },
    candidate: { tier, trust: tier === 'exploratory' ? 'review_required' : tier === 'certified' ? 'certified' : 'governed', sql: 'SELECT 1', proof: [] } as never,
    receipt: receipt(),
  } as PipelineOutcome;
}

const august = {
  version: 1, kind: 'analytics', reading: 'Revenue in August 2025.', measures: [{ ref: REVENUE }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
  time: { ref: TIME, grain: 'month', window: { start: '2025-08-01', end: '2025-09-01' } },
} as AnalyticalIntentV1;

async function investigate(story: Story): Promise<InvestigationReportV1> {
  const runtime: InvestigationRuntime = {
    read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
    runIntent: async (intent) => answer(story, intent),
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: () => undefined,
  };
  const outcome = await runInvestigation({ question: 'Why did revenue fall in August 2025?', source: { kind: 'run', runId: 'run-1', intent: august }, runtime, now: () => new Date('2025-09-12T12:00:00Z') });
  if (outcome.kind !== 'report') throw new Error(`expected a report, got ${outcome.kind}`);
  return outcome.report;
}

describe('an investigation as a labeled answer', () => {
  it('shows "Exact breakdown" when the parts add up exactly and both periods are complete', async () => {
    const report = await investigate({ rows: CONCENTRATED });
    expect(report.headline.verdict).toBe('change');
    const analysis = breakdownAnswer(report)!;
    expect(analysis.line).toEqual({ id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' });
    expect(EXACT_BREAKDOWN_LINE.words).toBe(ANALYSIS_LINES.exact_breakdown.words);
    expect(analysis.trust).toBe('governed');
    expect(analysis.withheld).toBeUndefined();
    expect(analysis.spreadOut).toBeUndefined();
    expect(analysis.checks.find((check) => check.id === 'adds_up')).toMatchObject({ passed: true, required: true });
    expect(analysis.checks.find((check) => check.id === 'periods_complete')).toMatchObject({ passed: true, required: true });
    expect(analysis.checks.find((check) => check.id === 'year_earlier')).toMatchObject({ required: false });
    // Beverage accounts for the change; the answer says where, never why.
    const text = breakdownAnswerText(report.text, analysis);
    expect(text).toMatch(/Category: beverage accounted for 100\.0% of the change/);
    expect(text.endsWith('This shows where the change is, not what caused it.')).toBe(true);
    expect(breakdownWordingProblems(text)).toEqual([]);
  });

  it('makes "spread out, no segment stands out" a result of its own, not an empty list', async () => {
    const report = await investigate({ rows: SPREAD });
    expect(report.drivers.filter((driver) => driver.role === 'driver')).toEqual([]);
    const analysis = breakdownAnswer(report)!;
    expect(analysis.spreadOut).toEqual({ dimensions: expect.arrayContaining(['Category', 'Location']), text: SPREAD_OUT_SENTENCE });
    expect(analysis.line?.id).toBe('exact_breakdown');
    const text = breakdownAnswerText(report.text, analysis);
    const [headline, second] = text.split('\n\n');
    expect(headline).toMatch(/^Revenue fell/);
    expect(second).toBe('The change is spread out: no segment stands out.');
    expect(breakdownWordingProblems(text)).toEqual([]);
  });

  it('says who vouches for the figures from the tiers they ran on: AI-written SQL is AI-generated', async () => {
    const report = await investigate({ rows: CONCENTRATED, tier: 'exploratory' });
    expect(breakdownAnswer(report)!.trust).toBe('ai_generated');
  });

  it('withholds the line when the parts do not add up to the change', async () => {
    const report = await investigate({ rows: CONCENTRATED, lose: 'beverage' });
    const analysis = breakdownAnswer(report)!;
    expect(analysis.line).toBeUndefined();
    expect(analysis.checks.find((check) => check.id === 'adds_up')).toMatchObject({ passed: false });
    expect(analysis.withheld).toMatch(/do not add up to the change exactly/);
    expect(breakdownAnswerText(report.text, analysis)).not.toContain(ANALYSIS_LINES.exact_breakdown.sentence);
  });

  it('treats the last digits of a floating-point sum as adding up, and a real gap within the old tolerance as not exact', async () => {
    const noisy = await investigate({ rows: CONCENTRATED, noise: 1e-10 });
    expect(breakdownAnswer(noisy)!.line?.id).toBe('exact_breakdown');
    // 0.5 of a 1,000 prior total reconciles under Research's 0.5% tolerance, but is not exact.
    const gap = await investigate({ rows: CONCENTRATED, noise: 0.5 });
    expect(gap.breakdowns?.every((entry) => entry.reconciles)).toBe(true);
    expect(breakdownAnswer(gap)!.line).toBeUndefined();
    expect(breakdownAddsUpExactly(gap, '0')).toBe(true);
  });

  it('withholds the line when nothing changed, and when a period is incomplete', async () => {
    const steady = breakdownAnswer(await investigate({ rows: STEADY }))!;
    expect(steady.line).toBeUndefined();
    expect(steady.withheld).toMatch(/did not change enough/);

    const report = await investigate({ rows: CONCENTRATED });
    const partial: InvestigationReportV1 = { ...report, caveats: [...report.caveats, { code: 'partial_period', text: 'The data runs only through 2025-08-20, before August 2025 ends.' }] };
    const analysis = breakdownAnswer(partial)!;
    expect(analysis.line).toBeUndefined();
    expect(analysis.checks.find((check) => check.id === 'periods_complete')).toMatchObject({ passed: false });
    expect(analysis.withheld).toMatch(/cannot be compared exactly/);
  });

  it('says nothing for an investigation that measured nothing', async () => {
    const report = await investigate({ rows: CONCENTRATED });
    expect(breakdownAnswer({ ...report, status: 'no_data' })).toBeUndefined();
    expect(breakdownAnswerText(report.text, undefined)).toBe(report.text);
  });

  it('keeps every number in the answer a computed fact, and names no cause in any story', async () => {
    for (const rows of [CONCENTRATED, SPREAD, STEADY]) {
      const report = await investigate({ rows });
      const analysis = breakdownAnswer(report);
      // The existing check (every number a computed fact, no causal words) reads the words before the fixed
      // sentence is added: that sentence names a cause only to deny one.
      const worded = breakdownAnswerText(report.text, analysis ? { ...analysis, line: undefined } : undefined);
      expect(verifyAskNarration({ text: worded, factSet: report.facts }), worded).toMatchObject({ ok: true });
      expect(breakdownWordingProblems(breakdownAnswerText(report.text, analysis)), worded).toEqual([]);
    }
  });
});

const recipe = (over: Partial<BreakdownRecipeRefV1> = {}): BreakdownRecipeRefV1 => ({
  metricRef: REVENUE,
  dimensions: [{ ref: CATEGORY, label: 'Category' }, { ref: LOCATION, label: 'Location' }],
  compare: BREAKDOWN_COMPARISON,
  state: 'certified',
  certifiedBy: 'DATA_LEAD',
  certifiedAt: '2026-12-03T10:00:00.000Z',
  ...over,
});

describe('when a breakdown may say Certified (decision D3)', () => {
  it('says Certified when the number is certified, the parts add up to it exactly in both periods, and the recipe is approved', async () => {
    const report = await investigate({ rows: CONCENTRATED, certifiedHeadline: true });
    const analysis = breakdownAnswer(report)!;
    const verdict = certifiedBreakdownChecks(report, analysis, recipe());
    expect(verdict.checks.map((check) => [check.id, check.passed])).toEqual([['certified_number', true], ['adds_up_to_certified', true], ['recipe_approved', true]]);
    expect(verdict.certified).toBe(true);
    expect(verdict.checks[2]!.text).toBe('DATA_LEAD approved the recipe on 3 Dec 2026: Revenue by Category, Location, compared with the period before and a year earlier.');
    // Each breakdown's own rows sum to the certified figures.
    for (const entry of report.breakdowns!.filter((item) => !item.within)) {
      const totals = breakdownPeriodTotals(report, entry)!;
      expect([Number(totals.current.coefficient) / 10 ** totals.current.scale, Number(totals.prior.coefficient) / 10 ** totals.prior.scale]).toEqual([850, 1000]);
    }
  });

  it('is not Certified when the number explained is not a certified number', async () => {
    const report = await investigate({ rows: CONCENTRATED });
    const verdict = certifiedBreakdownChecks(report, breakdownAnswer(report)!, recipe());
    expect(verdict.certified).toBe(false);
    expect(verdict.checks[0]).toMatchObject({ id: 'certified_number', passed: false, text: 'Revenue is not a certified number here: no certified saved query gives it for these periods.' });
  });

  it('counts the number as certified when it is exactly the certified answer the question started from, in both periods', async () => {
    const report = await investigate({ rows: CONCENTRATED });
    const certifiedAnswer = {
      columns: ['month', 'gross_revenue', 'order_count'],
      rows: [{ month: '2025-06-01', gross_revenue: 990, order_count: 9 }, { month: '2025-07-01', gross_revenue: 1000, order_count: 10 }, { month: '2025-08-01T00:00:00.000Z', gross_revenue: 850, order_count: 8 }],
    };
    expect(matchesCertifiedAnswer(report, certifiedAnswer)).toBe('gross_revenue');
    expect(matchesCertifiedAnswer(report, { ...certifiedAnswer, rows: certifiedAnswer.rows.map((row) => ({ ...row, gross_revenue: row.gross_revenue + 1 })) })).toBeUndefined();
    expect(matchesCertifiedAnswer(report, { columns: ['gross_revenue'], rows: [{ gross_revenue: 850 }] })).toBeUndefined();
    const verdict = certifiedBreakdownChecks(report, breakdownAnswer(report)!, recipe(), { name: 'monthly_revenue', column: 'gross_revenue' });
    expect(verdict.checks[0]).toEqual({ id: 'certified_number', passed: true, text: 'Revenue for August 2025 and July 2025 is exactly the certified saved query monthly_revenue (gross_revenue).' });
    expect(verdict.checks[1]!.text).toBe("Every breakdown's parts add up to the certified total exactly, in both periods.");
    expect(verdict.certified).toBe(true);
    // Without a certified number, the parts add up to "the total", never "the certified total".
    expect(certifiedBreakdownChecks(report, breakdownAnswer(report)!, recipe()).checks[1]!.text).toBe("Every breakdown's parts add up to the total exactly, in both periods.");
  });

  it('is not Certified when the parts do not add up to the certified total exactly, even when the change does', async () => {
    const offset = await investigate({ rows: CONCENTRATED, certifiedHeadline: true, periodOffset: 5 });
    expect(breakdownAnswer(offset)!.line?.id).toBe('exact_breakdown');
    const verdict = certifiedBreakdownChecks(offset, breakdownAnswer(offset)!, recipe());
    expect(verdict.checks[1]).toMatchObject({ id: 'adds_up_to_certified', passed: false });
    expect(verdict.checks[1]!.text).toMatch(/do not add up to the certified total exactly/);
    const gap = await investigate({ rows: CONCENTRATED, certifiedHeadline: true, noise: 0.5 });
    expect(certifiedBreakdownChecks(gap, breakdownAnswer(gap)!, recipe()).checks[1]).toMatchObject({ passed: false, text: 'It is not an exact breakdown. By Category and Location, the parts do not add up to the change exactly.' });
  });

  it('is not Certified without an approved recipe, after the recipe changed, or with a dimension the recipe does not name', async () => {
    const report = await investigate({ rows: CONCENTRATED, certifiedHeadline: true });
    const analysis = breakdownAnswer(report)!;
    expect(certifiedBreakdownChecks(report, analysis, undefined).checks[2]).toMatchObject({ passed: false, text: 'No one has approved a breakdown recipe for Revenue yet.' });
    expect(certifiedBreakdownChecks(report, analysis, recipe({ state: 'changed' })).checks[2]).toMatchObject({ passed: false, text: 'The approved recipe for Revenue was changed after it was approved.' });
    expect(certifiedBreakdownChecks(report, analysis, recipe({ dimensions: [{ ref: CATEGORY, label: 'Category' }] })).checks[2]).toMatchObject({ passed: false, text: 'This breakdown used a dimension the approved recipe does not name.' });
    expect(certifiedBreakdownChecks(report, analysis, recipe({ metricRef: 'metric:orders.other' })).certified).toBe(false);
    expect(certifiedBreakdownChecks(report, analysis, recipe({ compare: 'previous_period' })).certified).toBe(false);
  });

  it('cannot check a breakdown whose rows were cut', async () => {
    const report = await investigate({ rows: CONCENTRATED, certifiedHeadline: true });
    const entry = report.breakdowns!.find((item) => !item.within)!;
    const cut = { ...report, queries: report.queries.map((query) => (query.purpose === 'contribution' && query.intent.groupBy.some((group) => group.ref === entry.dimension.ref) ? { ...query, result: { ...query.result!, truncated: true } } : query)) };
    expect(breakdownPeriodTotals(cut, entry)).toBeUndefined();
    expect(certifiedBreakdownChecks(cut, breakdownAnswer(cut)!, recipe()).checks[1]!.text).toMatch(/could not be summed exactly/);
  });

  it('describes the recipe as it stands, and offers the analysed dimensions when there is none', async () => {
    const report = await investigate({ rows: CONCENTRATED });
    const analysis = breakdownAnswer(report)!;
    expect(analysis.dimensions?.map((dimension) => dimension.label)).toEqual(expect.arrayContaining(['Category', 'Location']));
    expect(breakdownRecipeStatus(analysis, undefined)).toEqual({ state: 'none', dimensions: analysis.dimensions });
    expect(breakdownRecipeStatus(analysis, recipe({ state: 'changed' }))).toMatchObject({ state: 'changed', by: 'DATA_LEAD' });
  });

  it('shows a signed finding as "Reason added by <name>, <date>", with the reason exactly as written', () => {
    expect(signedFindingLine({ by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z', reason: 'We lost the Acme renewal because of pricing.', figuresMatch: true }))
      .toBe('Reason added by DATA_LEAD, 3 Dec 2026: “We lost the Acme renewal because of pricing.”');
    expect(signedFindingLine({ by: 'DATA_LEAD', byName: 'Dana Lead', at: '2026-12-03T10:00:00.000Z', figuresMatch: true })).toBe('Signed by Dana Lead, 3 Dec 2026.');
    expect(signedFindingLine({ by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z', figuresMatch: false })).toBe('Signed by DATA_LEAD, 3 Dec 2026. The figures have changed since it was signed.');
  });
});
