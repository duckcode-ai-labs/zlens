/**
 * HOW OFTEN THE SCAN REPORTS SOMETHING THAT IS NOT THERE. Without a
 * correction, a scan of about a hundred segments at the usual 5% level would
 * report about five false segments in every run. With Benjamini-Hochberg the
 * expected share of false findings among those reported stays at or under
 * 5%; when nothing is real, any finding is false, so a run should report
 * anything at most about 1 time in 20.
 */
import { describe, expect, it } from 'vitest';
import { eventOutcome } from './plan.js';
import { runPatternScan } from './run.js';
import { syntheticData, syntheticReadingRunner, type SyntheticDimensionV1 } from './synthetic.js';
import { PATTERN_THRESHOLDS } from './thresholds.js';

const OUTCOME = eventOutcome({
  label: 'churn', rowsLabel: 'customers',
  unit: { ref: 'column:customers.customer_id', aggregation: 'count' },
  eventRef: 'column:customers.churned',
});
const ref = (name: string) => `column:customers.${name}`;
const PLAN: SyntheticDimensionV1 = { ref: ref('plan'), members: ['monthly', 'annual', 'two_year'] };
const REGION: SyntheticDimensionV1 = { ref: ref('region'), members: ['NA', 'EMEA', 'APAC', 'LATAM'] };
const CHANNEL: SyntheticDimensionV1 = { ref: ref('channel'), members: ['web', 'partner', 'sales'] };
const WEEKDAY: SyntheticDimensionV1 = { ref: ref('signup_weekday'), members: ['mon', 'tue', 'wed', 'thu', 'fri'] };
const NEWSLETTER: SyntheticDimensionV1 = { ref: ref('newsletter'), members: ['yes', 'no'] };
const NOISE = new Set([WEEKDAY.ref, NEWSLETTER.ref]);

/** Each simulation scans hundreds of data sets: about 1 to 2 s here, several times that on a shared CI runner. */
const SIMULATION_TIMEOUT_MS = 120_000;

async function scanOf(dimensions: SyntheticDimensionV1[], rows: number, seed: number, rate: Parameters<typeof syntheticData>[0]['rate']) {
  const data = syntheticData({ rows, seed, dimensions, rate });
  return runPatternScan({ outcome: OUTCOME, dimensions: dimensions.map((dimension) => ({ ref: dimension.ref, label: dimension.ref.split('.').pop()! })) }, syntheticReadingRunner(data));
}

describe('false findings, simulated', () => {
  it('when nothing is real, at most about 1 run in 20 reports anything (the stated 5% rate)', async () => {
    const runs = 300;
    let withFindings = 0;
    let tested = 0;
    for (let seed = 1; seed <= runs; seed += 1) {
      const result = await scanOf([PLAN, REGION, CHANNEL, WEEKDAY], 10_000, 1000 + seed, 0.08);
      if (result.status === 'refused') throw new Error(result.message);
      if (result.status === 'found') withFindings += 1;
      tested += result.scanned.tested;
    }
    // About 100 segments each run: uncorrected, about 5 false segments a run.
    expect(tested / runs).toBeGreaterThan(80);
    // 5% of 300 is 15; two standard errors of a 5% rate over 300 runs is about 2.5 points.
    expect(withFindings / runs).toBeLessThanOrEqual(PATTERN_THRESHOLDS.falseDiscoveryRate + 0.025);
  }, SIMULATION_TIMEOUT_MS);

  it('with real effects among noise, the share of false findings stays near the stated rate, and the real ones are found', async () => {
    const runs = 120;
    let reported = 0;
    let falseFindings = 0;
    let foundMonthly = 0;
    let foundPair = 0;
    for (let seed = 1; seed <= runs; seed += 1) {
      const result = await scanOf([PLAN, REGION, CHANNEL, WEEKDAY, NEWSLETTER], 15_000, 5000 + seed, (row) => {
        let rate = 0.06;
        if (row[PLAN.ref] === 'monthly') rate += 0.04;
        if (row[REGION.ref] === 'EMEA' && row[CHANNEL.ref] === 'partner') rate += 0.1;
        return rate;
      });
      if (result.status === 'refused') throw new Error(result.message);
      for (const finding of result.findings) {
        reported += 1;
        // Nothing about the weekday or the newsletter is real.
        if (finding.conditions.some((condition) => NOISE.has(condition.dimension.ref))) falseFindings += 1;
        const words = finding.words;
        if (words === 'plan is monthly') foundMonthly += 1;
        if (words === 'region is EMEA and channel is partner') foundPair += 1;
      }
    }
    expect(reported).toBeGreaterThan(runs);
    // Two real patterns: the rest are a few honest extras, not every pair they touch.
    expect(reported / runs).toBeLessThan(3);
    expect(falseFindings / reported).toBeLessThanOrEqual(PATTERN_THRESHOLDS.falseDiscoveryRate + 0.025);
    expect(foundMonthly / runs).toBeGreaterThanOrEqual(0.95);
    expect(foundPair / runs).toBeGreaterThanOrEqual(0.9);
  }, SIMULATION_TIMEOUT_MS);
});
