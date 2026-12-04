import { describe, expect, it } from 'vitest';
import { analysisLineSentence } from '@zlens/core';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import { eventOutcome } from './plan.js';
import { runPatternScan } from './run.js';
import { syntheticData, syntheticReadingRunner, type SyntheticDataV1, type SyntheticDimensionV1 } from './synthetic.js';
import type { PatternFindingV1, PatternFoundV1, PatternReadingOutcomeV1, PatternReadingV1, PatternScanInputV1, PatternScanResultV1 } from './types.js';
import { patternWordingProblems } from './wording.js';

const OUTCOME = eventOutcome({
  label: 'churn', rowsLabel: 'customers', eventsLabel: 'churned',
  unit: { ref: 'column:customers.customer_id', aggregation: 'count' },
  eventRef: 'column:customers.churned',
});
const ref = (name: string) => `column:customers.${name}`;
const label = (dimensionRef: string) => dimensionRef.split('.').pop()!.replace(/_/g, ' ');

const PLAN = { ref: ref('plan'), members: ['monthly', 'annual', 'two_year'] };
const REGION = { ref: ref('region'), members: ['NA', 'EMEA', 'APAC', 'LATAM'] };
const CHANNEL = { ref: ref('channel'), members: ['web', 'partner', 'sales'] };
const NOISE_A = { ref: ref('signup_weekday'), members: ['mon', 'tue', 'wed', 'thu', 'fri'] };
const NOISE_B = { ref: ref('newsletter'), members: ['yes', 'no'] };
const NOISE = new Set([NOISE_A.ref, NOISE_B.ref]);

async function scan(data: SyntheticDataV1, input: Partial<PatternScanInputV1> = {}, runner = syntheticReadingRunner(data)): Promise<PatternScanResultV1> {
  return runPatternScan({
    outcome: OUTCOME,
    dimensions: data.dimensions.map((dimension) => ({ ref: dimension.ref, label: label(dimension.ref) })),
    ...input,
  }, runner);
}

function found(result: PatternScanResultV1): PatternFoundV1 {
  if (result.status !== 'found') throw new Error(`expected findings, got ${result.status}: ${'message' in result ? result.message : result.text}`);
  return result;
}

const memberOf = (finding: PatternFindingV1) => finding.conditions.map((condition) => `${label(condition.dimension.ref)}=${condition.member.label}`).join(' & ');

function expectHonestWording(result: PatternScanResultV1) {
  if (result.status === 'refused') return;
  const texts = [result.text, ...result.findings.map((finding) => finding.text)];
  for (const text of texts) {
    const checked = verifyAskNarration({ text, factSet: { factSetId: 'pattern', facts: result.facts } });
    expect(checked, text).toEqual({ ok: true, failures: [], unverified: [] });
    expect(patternWordingProblems(text), text).toEqual([]);
    expect(text).not.toMatch(/\b(because|due to|driven by|causes|leads to)\b/i);
  }
}

describe('planted effects', () => {
  it('finds one strong single-dimension effect, reports it as a pattern, and leaves the noise alone', async () => {
    const data = syntheticData({
      rows: 20_000, seed: 11, dimensions: [PLAN, REGION, NOISE_A, NOISE_B],
      rate: (row) => (row[PLAN.ref] === 'monthly' ? 0.12 : 0.05),
    });
    const result = found(await scan(data));
    const top = result.findings[0]!;
    expect(memberOf(top)).toBe('plan=monthly');
    expect(top.direction).toBe('higher');
    // Monthly churns at 12% against 5% for everyone else: a ratio near 2.4.
    expect(top.ratio).toBeGreaterThan(2.1);
    expect(top.ratio).toBeLessThan(2.8);
    expect(top.low).toBeLessThan(top.ratio);
    expect(top.high).toBeGreaterThan(top.ratio);
    expect(top.qValue).toBeLessThanOrEqual(0.05);
    // One finding. Annual and two-year are lower than everyone else only as the other side of monthly: with monthly
    // set aside they churn alike. The pairs of monthly with a region stood out against everyone, but monthly alone
    // describes them as well. The noise stood out nowhere.
    expect(result.findings.map(memberOf)).toEqual(['plan=monthly']);
    expect(result.scanned.standOut).toBeGreaterThan(result.scanned.reported);
    expect(result.checks.find((check) => check.id === 'simplest_segment')!.reason).toMatch(/^\d+ combinations that stood out were left out, as their members describe them as well; 0 members stand out only through a combination and are reported through it; 2 segments differ from others only as the other side of a stronger finding and are left out; 0 more stood out only with those segments counted, and are left out$/);
    expect(result.findings.some((finding) => finding.conditions.some((condition) => NOISE.has(condition.dimension.ref)))).toBe(false);
    expect(result.labelLine).toBe('pattern_not_cause');
    expect(result.lineSentence).toBe('This is a pattern in the data, not proof that one causes the other.');
    expect(result.lineSentence).toBe(analysisLineSentence('pattern_not_cause'));
    expect(top.text).toMatch(/^Customers where plan is monthly had a churn rate of \d+\.\d%, at \d\.\d times the rate of others \(\d\.\d%; 95% range \d\.\d to \d\.\d times; [\d,]+ customers, [\d,]+ churned\)\.$/);
    expect(result.text).toContain(`Of ${result.scanned.tested.toLocaleString('en-US')} segments of customers tested by plan, region, signup weekday and newsletter, alone and together`);
    expectHonestWording(result);
  });

  it('finds an effect that exists only for a pair, and reports the pair, not its two members', async () => {
    const data = syntheticData({
      rows: 20_000, seed: 12, dimensions: [REGION, CHANNEL, NOISE_A],
      rate: (row) => (row[REGION.ref] === 'EMEA' && row[CHANNEL.ref] === 'partner' ? 0.2 : 0.05),
    });
    const result = found(await scan(data));
    expect(result.findings).toHaveLength(1);
    const pair = result.findings[0]!;
    expect(pair.order).toBe(2);
    expect(memberOf(pair)).toBe('region=EMEA & channel=partner');
    expect(pair.ratio).toBeGreaterThan(3.2);
    expect(pair.ratio).toBeLessThan(4.8);
    // EMEA and partner stood out on their own only through the pair.
    expect(pair.standsInFor.map((parent) => parent.words).sort()).toEqual(['channel is partner', 'region is EMEA']);
    expect(pair.text).toContain('Customers where region is EMEA, and those where channel is partner, also stand out, but only through this segment.');
    expect(result.checks.find((check) => check.id === 'simplest_segment')!.reason).toContain('2 members stand out only through a combination');
    expectHonestWording(result);
  });

  it('reports nothing when nothing is real: "nothing stands out" is a result of its own, with no second line', async () => {
    const data = syntheticData({ rows: 20_000, seed: 13, dimensions: [PLAN, REGION, CHANNEL, NOISE_A], rate: 0.06 });
    const result = await scan(data);
    expect(result.status).toBe('nothing_stands_out');
    if (result.status !== 'nothing_stands_out') return;
    expect(result.findings).toEqual([]);
    expect('labelLine' in result).toBe(false);
    expect(result.scanned.tested).toBeGreaterThan(50);
    expect(result.scanned.standOut).toBe(0);
    expect(result.text).toMatch(/^Nothing stands out: after correcting for the [\d,]+ segments of customers tested by plan, region, channel and signup weekday, alone and together, no segment's churn rate is clearly different from the rate of others\. Overall, [\d,]+ of 20,000 customers had churn \(\d\.\d%\)\./);
    expect(result.checks.find((check) => check.id === 'multiple_comparisons')!.reason).toMatch(/^[\d,]+ segments tested; 0 stand out at a 5% false discovery rate \(Benjamini-Hochberg\)$/);
    expectHonestWording(result);
  });

  it('says plainly when no segment was large enough to test, never "after correcting for the 0 segments"', async () => {
    const data = syntheticData({ rows: 240, seed: 21, dimensions: [NOISE_A], rate: 0.2 });
    const result = await scan(data);
    expect(result.status).toBe('nothing_stands_out');
    if (result.status !== 'nothing_stands_out') return;
    expect(result.scanned.tested).toBe(0);
    expect(result.text).toMatch(/^Nothing stands out: no segment of customers by signup weekday had enough customers to test \(a segment and everyone else each need at least 100 customers and 10 with churn\)\. Overall, /);
    expect(result.text).not.toMatch(/0 segments/);
    expectHonestWording(result);
  });

  it('never tests a segment below 100 rows, and never reports one below 10 events, however different its rate', async () => {
    const TIER = { ref: ref('tier'), members: ['standard', 'gold', 'platinum'], weights: [0.965, 0.03, 0.005] };
    const data = syntheticData({
      rows: 20_000, seed: 14, dimensions: [TIER, NOISE_B],
      // Platinum (about 100 rows) churns at 60%; gold (about 600 rows) at 0.5%, a handful of events: both far from the 10% base.
      rate: (row) => (row[TIER.ref] === 'platinum' ? 0.6 : row[TIER.ref] === 'gold' ? 0.005 : 0.1),
    });
    const counts = (member: string) => {
      let rows = 0;
      let events = 0;
      for (let r = 0; r < data.rows; r += 1) if (data.dimensions[0]!.members[data.index[0]![r]!] === member) { rows += 1; events += data.events[r]!; }
      return { rows, events };
    };
    expect(counts('platinum').rows).toBeLessThan(100);
    expect(counts('gold').rows).toBeGreaterThanOrEqual(100);
    expect(counts('gold').events).toBeLessThan(10);
    const result = await scan(data);
    expect(result.status).not.toBe('refused');
    if (result.status === 'refused') return;
    const named = result.findings.flatMap((finding) => finding.conditions.map((condition) => condition.member.label));
    expect(named).not.toContain('platinum');
    expect(named).not.toContain('gold');
    expect(result.scanned.belowFloor).toBeGreaterThanOrEqual(1);
    expect(result.scanned.belowEventFloor).toBeGreaterThanOrEqual(1);
    expectHonestWording(result);
  });

  it("flags Simpson's paradox: higher overall, lower inside every region", async () => {
    const BILLING = { ref: ref('billing'), members: ['monthly', 'annual'] };
    const AREA: SyntheticDimensionV1 = {
      ref: ref('area'), members: ['north', 'south'],
      // Monthly customers are mostly in the north, where everyone churns more.
      draw: (row, next) => (next() < (row[BILLING.ref] === 'monthly' ? 0.8 : 0.2) ? 'north' : 'south'),
    };
    const rates: Record<string, number> = { 'north|monthly': 0.18, 'north|annual': 0.24, 'south|monthly': 0.03, 'south|annual': 0.06 };
    const data = syntheticData({
      rows: 20_000, seed: 15, dimensions: [BILLING, AREA],
      rate: (row) => rates[`${row[AREA.ref]}|${row[BILLING.ref]}`]!,
    });
    const result = found(await scan(data));
    const monthly = result.findings.find((finding) => memberOf(finding) === 'billing=monthly')!;
    expect(monthly.direction).toBe('higher');
    expect(monthly.simpson).toBeDefined();
    expect(monthly.simpson!.within.label).toBe('area');
    expect(monthly.simpson!.ratioWithin).toBeLessThan(1);
    expect(monthly.simpson!.levelsReversed).toBe(2);
    expect(monthly.simpson!.levels).toBe(2);
    expect(monthly.text).toMatch(/Within each value of area the pattern reverses: 0\.\d+ times the rate of others, lower in 2 of 2 values\./);
    const check = result.checks.find((item) => item.id === 'simpsons_paradox')!;
    expect(check.status).toBe('failed');
    expect(check.reason).toContain('billing is monthly: within each value of area the ratio points the other way');
    expectHonestWording(result);
  });

  it('gives the same answer for the same data, every time', async () => {
    const data = syntheticData({ rows: 8_000, seed: 16, dimensions: [PLAN, REGION, CHANNEL], rate: (row) => (row[CHANNEL.ref] === 'sales' ? 0.04 : 0.09) });
    const first = await scan(data);
    const second = await scan(data);
    expect(second).toEqual(first);
  });
});

describe('leakage, look-alikes and what was left out', () => {
  const REASON: SyntheticDimensionV1 = { ref: ref('cancel_reason'), members: [null, 'price', 'service'], weights: [0.9, 0.05, 0.05] };
  const leaky = () => syntheticData({
    rows: 10_000, seed: 21, dimensions: [REASON, PLAN, REGION],
    // The reason exists only for customers who churned: it is written after the outcome.
    rate: (row) => (row[REASON.ref] === null ? 0 : 1),
  });

  it('leaves out and names a dimension the caller marks as recorded after the outcome, without reading it', async () => {
    const data = leaky();
    const readings: PatternReadingV1[] = [];
    const runner = syntheticReadingRunner(data);
    const result = await scan(data, {
      dimensions: [{ ref: REASON.ref, label: 'cancel reason', timing: 'after_outcome' }, { ref: PLAN.ref, label: 'plan' }, { ref: REGION.ref, label: 'region' }],
    }, async (reading) => { readings.push(reading); return runner(reading); });
    expect(readings.some((reading) => reading.dimensions.includes(REASON.ref))).toBe(false);
    if (result.status === 'refused') throw new Error(result.message);
    expect(result.leftOut).toContainEqual(expect.objectContaining({ reason: 'recorded_after_outcome', dimensions: [{ ref: REASON.ref, label: 'cancel reason' }] }));
    expect(result.checks.find((check) => check.id === 'recorded_after_outcome')!.reason).toBe('left out as recorded after the outcome: cancel reason');
    expect(result.text).toContain('Not scanned: cancel reason (recorded after the outcome).');
  });

  it('leaves out a dimension that splits the outcome almost perfectly, unless the caller vouches for it', async () => {
    const data = leaky();
    const unknown = await scan(data);
    if (unknown.status === 'refused') throw new Error(unknown.message);
    expect(unknown.leftOut).toContainEqual(expect.objectContaining({ reason: 'separates_outcome', dimensions: [{ ref: REASON.ref, label: 'cancel reason' }] }));
    expect(unknown.findings.some((finding) => finding.conditions.some((condition) => condition.dimension.ref === REASON.ref))).toBe(false);
    expect(unknown.checks.find((check) => check.id === 'separation')).toMatchObject({ status: 'failed' });

    const vouched = found(await scan(data, {
      dimensions: [{ ref: REASON.ref, label: 'cancel reason', timing: 'before_outcome' }, { ref: PLAN.ref, label: 'plan' }],
    }));
    expect(vouched.findings[0]!.conditions[0]!.dimension.ref).toBe(REASON.ref);
    expect(vouched.checks.find((check) => check.id === 'separation')!.reason).toContain('kept because the caller says it is recorded before the outcome');
  });

  it('reports two dimensions too alike to tell apart as one group', async () => {
    const BILLING: SyntheticDimensionV1 = {
      ref: ref('billing_cycle'), members: ['monthly', 'annual', 'two_year'],
      draw: (row, next) => (next() < 0.97 ? row[PLAN.ref]! : ['monthly', 'annual', 'two_year'][Math.floor(next() * 3)]!),
    };
    const data = syntheticData({
      rows: 20_000, seed: 22, dimensions: [PLAN, BILLING, NOISE_B],
      rate: (row) => (row[PLAN.ref] === 'monthly' ? 0.12 : 0.05),
    });
    const result = found(await scan(data));
    expect(result.correlated).toHaveLength(1);
    expect(result.correlated[0]!.dimensions.map((dimension) => dimension.ref)).toEqual([PLAN.ref, BILLING.ref]);
    expect(result.correlated[0]!.association).toBeGreaterThan(0.9);
    const top = result.findings[0]!;
    expect(memberOf(top)).toBe('plan=monthly');
    expect(top.alike.map((item) => item.words)).toEqual(['billing cycle is monthly']);
    expect(top.text).toContain('Billing cycle is monthly goes with it so closely that the scan cannot tell the two apart.');
    expect(result.findings.some((finding) => memberOf(finding) === 'billing cycle=monthly')).toBe(false);
    expect(result.checks.find((check) => check.id === 'correlated_dimensions')).toMatchObject({ status: 'failed' });
    expectHonestWording(result);
  });

  it('caps the members tested, counts the rest together, and keeps pair readings to the largest members', async () => {
    const CITY = { ref: ref('city'), members: Array.from({ length: 40 }, (_, index) => `city ${String(index + 1).padStart(2, '0')}`), weights: Array.from({ length: 40 }, (_, index) => 40 - index) };
    const data = syntheticData({ rows: 30_000, seed: 23, dimensions: [CITY, PLAN], rate: (row) => (row[CITY.ref] === 'city 01' ? 0.15 : 0.06) });
    const readings: PatternReadingV1[] = [];
    const runner = syntheticReadingRunner(data);
    const result = found(await scan(data, {}, async (reading) => { readings.push(reading); return runner(reading); }));
    const capped = result.leftOut.find((item) => item.reason === 'members_over_cap')!;
    expect(capped.members).toBe(15);
    expect(capped.detail).toMatch(/^15 smaller members of city \([\d,]+ customers\) were counted together and not tested$/);
    const pair = readings.find((reading) => reading.kind === 'pair')!;
    expect(pair.members?.[CITY.ref]).toHaveLength(20);
    expect(pair.members?.[PLAN.ref]).toBeUndefined();
    expect(pair.intent.filters).toContainEqual({ ref: CITY.ref, op: 'in', values: pair.members![CITY.ref], source: 'inherited' });
    expect(memberOf(result.findings[0]!)).toBe('city=city 01');
    expect(result.findings[0]!.words).toBe('city is city 01');
    expectHonestWording(result);
  });
});

describe('when the counts cannot be trusted', () => {
  const data = () => syntheticData({ rows: 6_000, seed: 31, dimensions: [PLAN, REGION], rate: (row) => (row[PLAN.ref] === 'monthly' ? 0.12 : 0.05) });

  it('leaves out a dimension whose counts do not add up to the total (a join that repeats rows)', async () => {
    const source = data();
    const runner = syntheticReadingRunner(source);
    const result = await scan(source, {}, async (reading) => {
      const outcome = await runner(reading);
      if (reading.kind !== 'single' || reading.dimensions[0] !== REGION.ref || outcome.status !== 'answered') return outcome;
      return { ...outcome, rows: { ...outcome.rows, rows: outcome.rows.rows.map((row) => ({ ...row, rows: Number(row.rows) * 2, events: Number(row.events) * 2 })) } };
    });
    if (result.status === 'refused') throw new Error(result.message);
    expect(result.leftOut).toContainEqual(expect.objectContaining({ reason: 'does_not_add_up', dimensions: [{ ref: REGION.ref, label: 'region' }] }));
    expect(result.checks.find((check) => check.id === 'adds_up')).toMatchObject({ status: 'failed' });
    expect(result.findings.every((finding) => finding.conditions.every((condition) => condition.dimension.ref === PLAN.ref))).toBe(true);
  });

  it('leaves out a pair whose cells do not add up to its two dimensions, and keeps the single findings', async () => {
    const source = data();
    const runner = syntheticReadingRunner(source);
    const result = await scan(source, {}, async (reading) => {
      const outcome = await runner(reading);
      if (reading.kind !== 'pair' || outcome.status !== 'answered') return outcome;
      return { ...outcome, rows: { ...outcome.rows, rows: outcome.rows.rows.map((row, index) => (index === 0 ? { ...row, rows: Number(row.rows) + 5 } : row)) } };
    });
    const found = result.status === 'found' ? result : undefined;
    expect(found).toBeDefined();
    expect(found!.leftOut).toContainEqual(expect.objectContaining({ kind: 'pair', reason: 'does_not_add_up', dimensions: [{ ref: PLAN.ref, label: 'plan' }, { ref: REGION.ref, label: 'region' }] }));
    expect(found!.scanned.testedByOrder.pair).toBe(0);
    expect(found!.findings.every((finding) => finding.order === 1)).toBe(true);
    expect(memberOf(found!.findings[0]!)).toBe('plan=monthly');
    expect(found!.checks.find((check) => check.id === 'simpsons_paradox')).toMatchObject({ status: 'not_run' });
  });

  it('reads counts the way a warehouse returns them: numbers as text, decimals with zero fractions, upper-case names', async () => {
    const source = data();
    const runner = syntheticReadingRunner(source);
    const result = await scan(source, { combinations: { pairs: false } }, async (reading) => {
      const outcome = await runner(reading);
      if (outcome.status !== 'answered') return outcome;
      const upper = (name: string) => name.toUpperCase();
      return {
        ...outcome,
        rows: {
          columns: outcome.rows.columns.map(upper), rowCount: outcome.rows.rowCount,
          rows: outcome.rows.rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [upper(key), key === 'rows' ? String(value) : key === 'events' ? `${String(value)}.000` : value]))),
        },
      };
    });
    const found = result.status === 'found' ? result : undefined;
    expect(memberOf(found!.findings[0]!)).toBe('plan=monthly');
    expect(found!.findings[0]!.rows + found!.findings[0]!.others.rows).toBe(6_000);
    expect(found?.overall.rows).toBe(6_000);
  });

  it('leaves out a dimension whose result columns cannot be recognised, never guessing', async () => {
    const source = data();
    const runner = syntheticReadingRunner(source);
    const result = await scan(source, { combinations: { pairs: false } }, async (reading) => {
      const outcome = await runner(reading);
      if (outcome.status !== 'answered' || reading.dimensions[0] !== REGION.ref) return outcome;
      return { ...outcome, rows: { columns: ['col_1', 'rows', 'events'], rowCount: outcome.rows.rowCount, rows: outcome.rows.rows.map((row) => ({ col_1: row.region, rows: row.rows, events: row.events })) } };
    });
    if (result.status === 'refused') throw new Error(result.message);
    expect(result.leftOut).toContainEqual(expect.objectContaining({ reason: 'reading_failed', detail: 'region could not be read: the result does not show which column holds region' }));
  });

  it('refuses an outcome that is not a count of rows with an event', async () => {
    const source = data();
    const runner = syntheticReadingRunner(source);
    const result = await scan(source, {}, async (reading): Promise<PatternReadingOutcomeV1> => {
      const outcome = await runner(reading);
      if (reading.kind !== 'total' || outcome.status !== 'answered') return outcome;
      return { ...outcome, rows: { ...outcome.rows, rows: [{ rows: 6000, events: 7200.5 }] } };
    });
    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    expect(result.reason).toBe('not_a_share');
    expect(result.message).toContain('not counts of customers with and without the outcome');
  });

  it('refuses too little data, and a scan with no dimension left', async () => {
    const small = syntheticData({ rows: 150, seed: 32, dimensions: [PLAN], rate: 0.2 });
    const tooSmall = await scan(small);
    expect(tooSmall).toMatchObject({ status: 'refused', reason: 'too_little_data' });
    const none = await scan(data(), { dimensions: [{ ref: PLAN.ref, label: 'plan', timing: 'after_outcome' }] });
    expect(none).toMatchObject({ status: 'refused', reason: 'no_dimensions', message: 'No dimension is left to scan: plan (recorded after the outcome).' });
  });

  it('leaves out a dimension whose reading comes back cut short, and one whose reading fails', async () => {
    const source = data();
    const runner = syntheticReadingRunner(source, { maxRows: 3 });
    const result = await scan(source, { combinations: { pairs: false } }, async (reading) => {
      if (reading.kind === 'single' && reading.dimensions[0] === PLAN.ref) throw new Error('warehouse timeout');
      return runner(reading);
    });
    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    expect(result.reason).toBe('no_dimensions');
    expect(result.leftOut.map((item) => item.reason).sort()).toEqual(['reading_failed', 'too_many_members']);
    expect(result.checks.find((check) => check.id === 'readings')).toMatchObject({ status: 'failed' });
  });
});
