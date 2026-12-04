import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { AskStoryStepV1, PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { patternAnswerText, runPatternInvestigation } from './pattern-answer.js';
import { patternWordingProblems } from './patterns/wording.js';
import type { InvestigationRuntime } from './types.js';

const CUSTOMERS = 'metric:customers.customers';
const CHURNED = 'dimension:customers.is_churned';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'customers', model: 'customers', label: 'Customers', aggregation: 'count' }],
  dimensions: [
    { name: 'plan', model: 'customers', label: 'Billing plan', dataType: 'string' },
    { name: 'region', model: 'customers', label: 'Region', dataType: 'string' },
    { name: 'channel', model: 'customers', label: 'Channel', dataType: 'string' },
    { name: 'is_churned', model: 'customers', label: 'Is churned', dataType: 'boolean' },
  ],
});

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Row = { plan: string; region: string; channel: string; is_churned: boolean };
/** Customers with a churn chance of `base`, times `monthly` on the monthly plan. */
function customers(count: number, seed: number, base: number, monthly: number): Row[] {
  const next = random(seed);
  const pick = <T,>(values: T[]) => values[Math.floor(next() * values.length)]!;
  return Array.from({ length: count }, () => {
    const plan = pick(['monthly', 'annual']);
    return { plan, region: pick(['EMEA', 'NA', 'APAC']), channel: pick(['web', 'store']), is_churned: next() < base * (plan === 'monthly' ? monthly : 1) };
  });
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);
const field = (ref: string) => ref.split('.').pop() as keyof Row;

/** What the pipeline would return for a pattern reading: rows and events by the grouped fields, filters kept. */
function answer(intent: AnalyticalIntentV1, data: Row[], tier: string): PipelineOutcome {
  const kept = data.filter((row) => intent.filters.every((filter) => {
    const value = row[field(filter.ref)];
    if (filter.op === 'in') return filter.values.map(String).includes(String(value));
    if (filter.op === 'eq') return String(filter.values[0]) === String(value);
    if (filter.op === 'is_true') return value === true;
    return true;
  }));
  const groups = new Map<string, { key: Record<string, unknown>; rows: number; events: number }>();
  for (const row of kept) {
    const key = Object.fromEntries(intent.groupBy.map((group) => [field(group.ref), row[field(group.ref)]]));
    const id = JSON.stringify(key);
    const cell = groups.get(id) ?? { key, rows: 0, events: 0 };
    cell.rows += 1;
    const events = intent.measures.find((measure) => measure.alias === 'events');
    if (events?.scope?.every((scope) => scope.op === 'is_true' && row[field(scope.ref)] === true)) cell.events += 1;
    groups.set(id, cell);
  }
  const dims = intent.groupBy.map((group) => field(group.ref) as string);
  const rows = [...groups.values()].map((cell) => ({ ...cell.key, rows: cell.rows, events: cell.events }));
  return {
    kind: 'answered', intent, text: '',
    result: {
      columns: [...dims, 'rows', 'events'], rows, rowCount: rows.length, executionTimeMs: 1,
      columnsMeta: [...intent.groupBy.map((group) => ({ name: field(group.ref) as string, kind: 'text' as const, ref: group.ref })), { name: 'rows', kind: 'number' as const }, { name: 'events', kind: 'number' as const }],
    },
    candidate: { tier, trust: tier === 'exploratory' ? 'review_required' : 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
    receipt: receipt(),
  };
}

const churnReading = {
  version: 1, kind: 'analytics', reading: 'Customers, marked by churn.',
  measures: [{ ref: CUSTOMERS }], groupBy: [], display: [], filters: [{ ref: CHURNED, op: 'is_true', values: [], source: 'question' }],
  expectedShape: 'scalar', unresolved: [], provenance: {},
} as unknown as AnalyticalIntentV1;

async function scan(data: Row[], options: { tier?: string; reading?: AnalyticalIntentV1 } = {}) {
  const steps: AskStoryStepV1[] = [];
  const sent: AnalyticalIntentV1[] = [];
  const runtime: InvestigationRuntime = {
    read: async () => ({ kind: 'reading', intent: options.reading ?? churnReading, lane: 'governed', text: '', receipt: { ...receipt(), dispatches: [{ purpose: 'intent:resolve', ms: 1 }] } as PipelineReceipt }),
    runIntent: async (intent) => { sent.push(intent); return answer(intent, data, options.tier ?? 'semantic'); },
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: (step) => { steps.push(step); },
  };
  const outcome = await runPatternInvestigation({ question: 'What goes with churn?', source: { kind: 'question' }, runtime });
  if (outcome.kind !== 'pattern') throw new Error(`expected a pattern answer, got ${outcome.kind}`);
  return { ...outcome, steps, sent };
}

describe('"what goes with churn", answered by the pattern scan (wave 3)', () => {
  it('finds the planted segment, says how many it tested and how many stand out, as a pattern, never a cause', async () => {
    const { analysis, receipt: investigation, sent } = await scan(customers(6000, 3, 0.05, 2.5));
    expect(analysis.refused).toBeUndefined();
    expect(analysis.line).toEqual({ id: 'pattern_not_cause', words: 'Pattern, not proven cause', sentence: 'This is a pattern in the data, not proof that one causes the other.' });
    expect(analysis.outcome).toMatchObject({ label: 'churned', rowsLabel: 'customers', kind: 'event' });
    expect(analysis.findings[0]?.words).toMatch(/billing plan is monthly/i);
    expect(analysis.scanned?.tested).toBeGreaterThan(5);
    expect(analysis.scanned?.standOut).toBeGreaterThanOrEqual(1);
    const text = patternAnswerText(analysis);
    expect(text).toMatch(/segments of customers tested/);
    expect(text).toMatch(/stands? out after correcting for the number tested/);
    expect(text).toMatch(/2,932 customers, 374 churned\)/);
    expect(text.endsWith('This is a pattern in the data, not proof that one causes the other.')).toBe(true);
    expect(patternWordingProblems(analysis.text)).toEqual([]);
    expect(analysis.trust).toBe('governed');
    // One AI call: the reading. Every count came through the pipeline, as readings.
    expect(investigation.budget.aiCalls).toBe(1);
    // No reading restricts one measure of two (a semantic layer cannot): the yes-or-no field is grouped and folded.
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.every((intent) => intent.measures.length === 1 && !intent.measures[0]!.scope?.length)).toBe(true);
    expect(sent.every((intent) => intent.groupBy.some((group) => group.ref === CHURNED))).toBe(true);
    expect(investigation.queries.length).toBeGreaterThan(3);
  });

  it('on pure noise, "nothing stands out" is the result, shown as Not in this data, with the number tested', async () => {
    const { analysis } = await scan(customers(6000, 4, 0.05, 1));
    expect(analysis.nothingStandsOut).toBe(true);
    expect(analysis.line).toBeUndefined();
    expect(analysis.refused?.reason).toBe('nothing_stands_out');
    expect(patternAnswerText(analysis)).toMatch(/^Nothing stands out: after correcting for the \d+ segments of customers tested/);
  });

  it('counts from AI-written SQL are AI-generated; nothing is ever certified', async () => {
    const { analysis } = await scan(customers(6000, 3, 0.05, 2.5), { tier: 'exploratory' });
    expect(analysis.trust).toBe('ai_generated');
    expect(JSON.stringify(analysis)).not.toMatch(/"certified"/);
  });

  it('a reading with no rate and no yes-or-no field is Not in this data, saying what it needs', async () => {
    const plain = { ...churnReading, filters: [] } as AnalyticalIntentV1;
    const { analysis } = await scan(customers(1000, 5, 0.05, 1), { reading: plain });
    expect(analysis.refused?.reason).toBe('no_outcome');
    expect(analysis.text).toMatch(/needs a rate of one count over another, or a yes-or-no field that marks the outcome/);
  });
});
