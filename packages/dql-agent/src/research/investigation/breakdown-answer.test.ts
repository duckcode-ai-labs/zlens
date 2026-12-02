import { describe, expect, it } from 'vitest';
import { ANALYSIS_LINES, breakdownWordingProblems } from '@zlens/core';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { verifyAskNarration } from '../../ask-result-narration.js';
import { breakdownAddsUpExactly, breakdownAnswer, breakdownAnswerText, EXACT_BREAKDOWN_LINE, SPREAD_OUT_SENTENCE } from './breakdown-answer.js';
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
  const tier = story.tier ?? 'semantic';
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
    candidate: { tier, trust: tier === 'exploratory' ? 'review_required' : 'governed', sql: 'SELECT 1', proof: [] } as never,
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
