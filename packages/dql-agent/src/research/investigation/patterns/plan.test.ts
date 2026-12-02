import { describe, expect, it } from 'vitest';
import { eventOutcome, planPatternCombinations, planPatternScan, rateOutcome, resolvePatternLimits } from './plan.js';
import { syntheticData, syntheticReadingRunner } from './synthetic.js';
import { PATTERN_THRESHOLDS } from './thresholds.js';
import type { PatternPlanV1, PatternReadingOutcomeV1, PatternScanInputV1 } from './types.js';

const OUTCOME = eventOutcome({
  label: 'churn', rowsLabel: 'customers',
  unit: { ref: 'column:customers.customer_id', aggregation: 'count_distinct' },
  eventRef: 'column:customers.churned',
});
const ref = (name: string) => `column:customers.${name}`;
const named = (...names: string[]) => names.map((name) => ({ ref: ref(name), label: name.replace(/_/g, ' ') }));
const input = (overrides: Partial<PatternScanInputV1> = {}): PatternScanInputV1 => ({
  outcome: OUTCOME, dimensions: named('plan', 'region', 'channel'), ...overrides,
});

async function outcomesFor(plan: PatternPlanV1, data: ReturnType<typeof syntheticData>): Promise<Record<string, PatternReadingOutcomeV1>> {
  const runner = syntheticReadingRunner(data);
  const outcomes: Record<string, PatternReadingOutcomeV1> = {};
  for (const reading of plan.readings) outcomes[reading.id] = await runner(reading);
  return outcomes;
}

describe('the first stage: the total and one reading per dimension', () => {
  it('asks for rows and events as the investigation programs ask: an intent, never SQL', () => {
    const plan = planPatternScan(input({
      baseFilters: [{ ref: ref('country'), op: 'eq', values: ['US'], source: 'question' }],
      window: { timeRef: ref('signup_date'), start: '2026-01-01', end: '2026-07-01', grain: 'month', label: 'in the first half of 2026' },
    }));
    expect(plan.readings.map((reading) => [reading.id, reading.kind, reading.dimensions])).toEqual([
      ['pattern-total', 'total', []],
      ['pattern-single-1', 'single', [ref('plan')]],
      ['pattern-single-2', 'single', [ref('region')]],
      ['pattern-single-3', 'single', [ref('channel')]],
    ]);
    const single = plan.readings[1]!;
    expect(single.label).toBe('Customers and those with churn by plan in the first half of 2026');
    expect(single.intent).toEqual({
      version: 1, kind: 'analytics', reading: 'Count of customers and those with churn by plan in the first half of 2026.',
      measures: [
        { ref: ref('customer_id'), aggregation: 'count_distinct', alias: 'rows' },
        { ref: ref('customer_id'), aggregation: 'count_distinct', scope: [{ ref: ref('churned'), op: 'is_true', values: [], source: 'inherited' }], alias: 'events' },
      ],
      groupBy: [{ ref: ref('plan'), role: 'categorical' }],
      display: [],
      filters: [{ ref: ref('country'), op: 'eq', values: ['US'], source: 'question' }],
      time: { ref: ref('signup_date'), grain: 'month', window: { start: '2026-01-01', end: '2026-07-01' } },
      expectedShape: 'grouped', unresolved: [], provenance: {},
    });
    expect(plan.readings[0]!.intent.expectedShape).toBe('scalar');
    expect(plan.readings[0]!.intent.groupBy).toEqual([]);
    expect(JSON.stringify(plan.readings)).not.toMatch(/\bselect\b|\bgroup by\b/i);
    expect(plan.falseDiscoveryRate).toBe(PATTERN_THRESHOLDS.falseDiscoveryRate);
    expect(plan.combinations).toEqual({ pairs: true, triples: false });
  });

  it('reads a rate as its numerator over its denominator', () => {
    const outcome = rateOutcome({
      label: 'conversion', rowsLabel: 'sessions', eventsLabel: 'converted',
      numerator: { ref: 'metric:converted_sessions' }, denominator: { ref: 'metric:sessions' },
    });
    const plan = planPatternScan(input({ outcome }));
    expect(plan.readings[1]!.intent.measures).toEqual([{ ref: 'metric:sessions', alias: 'rows' }, { ref: 'metric:converted_sessions', alias: 'events' }]);
  });

  it('keeps the first dimensions up to the cap, and names those left out: past the cap, or recorded after the outcome', () => {
    const plan = planPatternScan(input({
      dimensions: [
        { ref: ref('cancel_reason'), label: 'cancel reason', timing: 'after_outcome' },
        ...named('plan', 'region', 'channel', 'industry', 'size', 'segment', 'plan'),
      ],
    }));
    expect(plan.dimensions.map((dimension) => dimension.label)).toEqual(['plan', 'region', 'channel', 'industry', 'size']);
    expect(plan.leftOut.map((item) => [item.dimensions[0]!.label, item.reason])).toEqual([
      ['cancel reason', 'recorded_after_outcome'],
      ['segment', 'over_dimension_cap'],
    ]);
    expect(plan.leftOut[0]!.detail).toBe('cancel reason is recorded after churn, so it is not scanned');
    expect(plan.leftOut[1]!.detail).toBe('segment is past the 5 dimensions a scan reads');
    expect(plan.readings.some((reading) => reading.dimensions.includes(ref('cancel_reason')))).toBe(false);
  });

  it('never plans more single readings than the reading budget allows', () => {
    const plan = planPatternScan(input({ dimensions: named('a', 'b', 'c', 'd', 'e'), limits: { maxReadings: 4 } }));
    expect(plan.readings).toHaveLength(4);
    expect(plan.leftOut.map((item) => item.dimensions[0]!.label)).toEqual(['d', 'e']);
  });

  it('resolves limits to whole numbers with floors', () => {
    expect(resolvePatternLimits({ maxDimensions: 2.7, maxMembers: 0, maxTripleDimensions: 1 })).toMatchObject({ maxDimensions: 2, maxMembers: 1, maxTripleDimensions: 3 });
    expect(resolvePatternLimits()).toEqual({
      maxDimensions: 5, maxReadings: 16, maxMembers: 25, maxMembersRead: 500, pairMembers: 20, tripleMembers: 7, maxTripleDimensions: 4,
    });
  });
});

describe('the second stage: pairs (and three-way only when asked), from the first stage counts', () => {
  const dimensions = ['plan', 'region', 'channel', 'industry', 'size'].map((name, index) => ({ ref: ref(name), members: Array.from({ length: index + 2 }, (_, member) => `${name} ${member + 1}`) }));
  const data = syntheticData({ rows: 5_000, seed: 3, dimensions, rate: 0.1 });

  it('reads every pair of usable dimensions in the caller order while the budget lasts', async () => {
    const plan = planPatternScan(input({ dimensions: named('plan', 'region', 'channel', 'industry', 'size') }));
    const combinations = planPatternCombinations(plan, await outcomesFor(plan, data));
    expect(combinations.readings.map((reading) => reading.id)).toEqual([
      'pattern-pair-1-2', 'pattern-pair-1-3', 'pattern-pair-1-4', 'pattern-pair-1-5', 'pattern-pair-2-3',
      'pattern-pair-2-4', 'pattern-pair-2-5', 'pattern-pair-3-4', 'pattern-pair-3-5', 'pattern-pair-4-5',
    ]);
    expect(combinations.leftOut).toEqual([]);
    expect(plan.readings.length + combinations.readings.length).toBe(PATTERN_THRESHOLDS.maxReadings);
    expect(combinations.readings[0]!.intent.groupBy).toEqual([{ ref: ref('plan'), role: 'categorical' }, { ref: ref('region'), role: 'categorical' }]);
    expect(combinations.readings[0]!.members).toBeUndefined();
  });

  it('leaves out the pairs past the budget, and plans three-way readings only when asked', async () => {
    const small = planPatternScan(input({ dimensions: named('plan', 'region', 'channel', 'industry', 'size'), limits: { maxReadings: 10 } }));
    const pairs = planPatternCombinations(small, await outcomesFor(small, data));
    expect(pairs.readings).toHaveLength(4);
    expect(pairs.leftOut).toHaveLength(6);
    expect(pairs.leftOut[0]).toMatchObject({ kind: 'pair', reason: 'over_reading_cap', detail: 'region and channel together were not read: the scan reads at most 10 times' });

    const triples = planPatternScan(input({ dimensions: named('plan', 'region', 'channel', 'industry'), combinations: { pairs: false, triples: true }, limits: { tripleMembers: 3 } }));
    const three = planPatternCombinations(triples, await outcomesFor(triples, data));
    expect(three.readings.map((reading) => reading.id)).toEqual(['pattern-triple-1-2-3', 'pattern-triple-1-2-4', 'pattern-triple-1-3-4', 'pattern-triple-2-3-4']);
    // Industry has 5 members, more than the 3 a three-way reading keeps: a filter keeps the largest 3.
    const withIndustry = three.readings.find((reading) => reading.id === 'pattern-triple-1-2-4')!;
    expect(withIndustry.members?.[ref('industry')]).toHaveLength(3);
    expect(withIndustry.members?.[ref('plan')]).toBeUndefined();
    expect(withIndustry.label).toBe('Customers and those with churn by plan, region and industry (the largest 3 members of each)');
  });

  it('plans nothing when the total did not answer', () => {
    const plan = planPatternScan(input());
    expect(planPatternCombinations(plan, {})).toEqual({ readings: [], leftOut: [] });
  });
});
