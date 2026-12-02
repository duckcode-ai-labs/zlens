import { describe, expect, it } from 'vitest';
import { benjaminiHochberg, cramersV, fisherExactTwoSided, interactionTest, logChoose, logFactorial, mantelHaenszelRatio, normalTwoSidedP, rateRatio } from './stats.js';
import { seededRandom } from './synthetic.js';

/** n choose k, exactly. */
function choose(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  let result = 1n;
  for (let i = 0n; i < BigInt(k); i += 1n) result = (result * (BigInt(n) - i)) / (i + 1n);
  return result;
}

/** Fisher's two-sided p-value by listing every table, in exact integers. */
function exactFisher(a: number, n1: number, c: number, n0: number): number {
  const total = n1 + n0;
  const events = a + c;
  const low = Math.max(0, n1 - (total - events));
  const high = Math.min(n1, events);
  const all = choose(total, n1);
  const seen = choose(events, a) * choose(total - events, n1 - a);
  let sum = 0n;
  for (let x = low; x <= high; x += 1) {
    const p = choose(events, x) * choose(total - events, n1 - x);
    if (p * 10_000_000n <= seen * 10_000_001n) sum += p;
  }
  const scale = 10n ** 40n;
  return Number((sum * scale) / all) / 1e40;
}

describe('log factorials', () => {
  it('match the exact values below the table edge and Stirling above it', () => {
    expect(logFactorial(0)).toBe(0);
    expect(logFactorial(1)).toBe(0);
    expect(logFactorial(10)).toBeCloseTo(Math.log(3_628_800), 12);
    // Either side of the table edge: ln(1024!) - ln(1023!) = ln(1024).
    expect(logFactorial(1024) - logFactorial(1023)).toBeCloseTo(Math.log(1024), 10);
    expect(logFactorial(5000) - logFactorial(4999)).toBeCloseTo(Math.log(5000), 9);
    expect(logChoose(52, 5)).toBeCloseTo(Math.log(2_598_960), 10);
    expect(() => logFactorial(-1)).toThrow();
  });
});

describe("Fisher's exact test, two-sided", () => {
  it('gives the textbook values: the tea-tasting table and the dieting table', () => {
    // Fisher's lady tasting tea: 3 of 4 cups right each way. p = 34/70.
    expect(fisherExactTwoSided({ events: 3, rows: 4, otherEvents: 1, otherRows: 4 })).toBeCloseTo(34 / 70, 12);
    // 1 of 12 men dieting against 9 of 12 women (the Wikipedia example, p = 0.002759).
    expect(fisherExactTwoSided({ events: 1, rows: 12, otherEvents: 9, otherRows: 12 })).toBeCloseTo(0.002759456185220083, 12);
  });

  it('matches every table listed out exactly, for 300 random small tables', () => {
    const next = seededRandom(7);
    for (let trial = 0; trial < 300; trial += 1) {
      const n1 = 1 + Math.floor(next() * 40);
      const n0 = 1 + Math.floor(next() * 60);
      const a = Math.floor(next() * (n1 + 1));
      const c = Math.floor(next() * (n0 + 1));
      const expected = exactFisher(a, n1, c, n0);
      const actual = fisherExactTwoSided({ events: a, rows: n1, otherEvents: c, otherRows: n0 });
      expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-12 + 1e-9 * expected);
    }
  });

  it('matches the exact listing for larger tables too', () => {
    expect(fisherExactTwoSided({ events: 30, rows: 200, otherEvents: 40, otherRows: 600 })).toBeCloseTo(0.0007364334402926232, 12);
    const big = fisherExactTwoSided({ events: 150, rows: 1000, otherEvents: 400, otherRows: 4000 });
    expect(Math.abs(big - 0.000012694576802479775) / 0.000012694576802479775).toBeLessThan(1e-8);
  });

  it('is 1 for a table exactly at the rate of everyone else, and symmetric between the two groups', () => {
    expect(fisherExactTwoSided({ events: 10, rows: 100, otherEvents: 90, otherRows: 900 })).toBeCloseTo(1, 12);
    const one = fisherExactTwoSided({ events: 25, rows: 150, otherEvents: 60, otherRows: 700 });
    const other = fisherExactTwoSided({ events: 60, rows: 700, otherEvents: 25, otherRows: 150 });
    expect(one).toBeCloseTo(other, 12);
  });

  it('handles millions of rows without losing the answer', () => {
    // 5,000 more events than expected in 1,000,000 rows at 10%: far beyond chance.
    const p = fisherExactTwoSided({ events: 105_000, rows: 1_000_000, otherEvents: 395_000, otherRows: 4_000_000 });
    expect(p).toBeLessThan(1e-20);
    // At the expected count it is 1.
    expect(fisherExactTwoSided({ events: 100_000, rows: 1_000_000, otherEvents: 400_000, otherRows: 4_000_000 })).toBeGreaterThan(0.99);
  });
});

describe('the ratio of rates and its range', () => {
  it("is the segment's rate over everyone else's, with Katz's 95% range, as computed by hand", () => {
    // 104 of 1,240 against 480 of 12,000: 8.387% against 4.000%.
    // ratio = 0.0838710 / 0.04 = 2.0968; SE(ln ratio) = sqrt(1/104 - 1/1240 + 1/480 - 1/12000) = 0.103966;
    // range = exp(ln 2.0968 -/+ 1.96 x 0.103966) = 1.7102 to 2.5707.
    const ratio = rateRatio({ events: 104, rows: 1240, otherEvents: 480, otherRows: 12_000 })!;
    expect(ratio.rate).toBeCloseTo(0.08387096774, 10);
    expect(ratio.otherRate).toBeCloseTo(0.04, 12);
    expect(ratio.ratio).toBeCloseTo(2.096774193548387, 12);
    expect(ratio.logStandardError).toBeCloseTo(0.10396601849874501, 12);
    expect(ratio.low).toBeCloseTo(1.7102343596265397, 10);
    expect(ratio.high).toBeCloseTo(2.570678102672744, 10);
    expect(ratio.difference).toBeCloseTo(0.04387096774193549, 12);
    // Events beyond everyone else's rate: 104 - 1,240 x 0.04 = 54.4.
    expect(ratio.excessEvents).toBeCloseTo(54.4, 10);
  });

  it('has no value when either side has no events', () => {
    expect(rateRatio({ events: 0, rows: 100, otherEvents: 10, otherRows: 100 })).toBeUndefined();
    expect(rateRatio({ events: 10, rows: 100, otherEvents: 0, otherRows: 100 })).toBeUndefined();
  });
});

describe('Benjamini-Hochberg', () => {
  it("passes the 4 smallest of Benjamini and Hochberg's own 15 p-values at 5%", () => {
    const pValues = [0.0001, 0.0004, 0.0019, 0.0095, 0.0201, 0.0278, 0.0298, 0.0344, 0.0459, 0.324, 0.4262, 0.5719, 0.6528, 0.759, 1];
    const result = benjaminiHochberg(pValues, 0.05);
    expect(result.count).toBe(4);
    expect(result.passed.slice(0, 5)).toEqual([true, true, true, true, false]);
    // q(4) = 0.0095 x 15 / 4 = 0.035625; q(5) = min over the rest = 0.0603 (0.0201 x 15 / 5).
    expect(result.qValues[3]).toBeCloseTo(0.035625, 12);
    expect(result.qValues[4]).toBeCloseTo(0.0603, 12);
    expect(result.qValues[6]).toBeCloseTo(0.06385714285714286, 12);
    expect(result.qValues[14]).toBe(1);
  });

  it('keeps the input order and treats ties alike', () => {
    // Sorted: 0.001, 0.04, 0.04, 0.9. q = 0.004, then min(0.04 x 4 / 2, 0.04 x 4 / 3) = 0.0533 for both ties.
    const result = benjaminiHochberg([0.04, 0.001, 0.04, 0.9], 0.06);
    expect(result.passed).toEqual([true, true, true, false]);
    expect(result.qValues[0]).toBeCloseTo(0.04 * 4 / 3, 12);
    expect(result.qValues[1]).toBeCloseTo(0.004, 12);
    expect(result.qValues[2]).toBe(result.qValues[0]);
    expect(benjaminiHochberg([0.04, 0.001, 0.04, 0.9], 0.05).passed).toEqual([false, true, false, false]);
  });

  it('passes nothing when nothing is small', () => {
    expect(benjaminiHochberg([0.2, 0.5, 0.03, 0.04], 0.01).count).toBe(0);
    expect(benjaminiHochberg([], 0.05).count).toBe(0);
  });
});

describe('whether a pair holds more than its two members apart', () => {
  it('tests the ratio of ratios on the log scale, as computed by hand', () => {
    // Inside a: 30 of 100 against 20 of 200, a ratio of 3; outside a: 10 of 100 against 40 of 400, a ratio of 1.
    // var = (1/30 - 1/100) + (1/20 - 1/200) + (1/10 - 1/100) + (1/40 - 1/400) = 0.180833; z = ln 3 / sqrt(var) = 2.58348.
    const test = interactionTest({ both: { rows: 100, events: 30 }, onlyFirst: { rows: 200, events: 20 }, onlySecond: { rows: 100, events: 10 }, neither: { rows: 400, events: 40 } })!;
    expect(test.ratioInside).toBeCloseTo(3, 12);
    expect(test.ratioOutside).toBeCloseTo(1, 12);
    expect(test.ratioOfRatios).toBeCloseTo(3, 12);
    expect(test.z).toBeCloseTo(2.583480623795309, 10);
    // 2 x (1 - Phi(2.58348)) = 0.009781.
    expect(test.pValue).toBeCloseTo(0.009781, 5);
  });

  it('is 1 when the two members simply multiply, and has no value for an empty cell', () => {
    // b doubles the rate inside a and outside it alike.
    const none = interactionTest({ both: { rows: 100, events: 40 }, onlyFirst: { rows: 100, events: 20 }, onlySecond: { rows: 100, events: 20 }, neither: { rows: 100, events: 10 } })!;
    expect(none.ratioOfRatios).toBeCloseTo(1, 12);
    expect(none.pValue).toBeCloseTo(1, 6);
    expect(interactionTest({ both: { rows: 100, events: 40 }, onlyFirst: { rows: 0, events: 0 }, onlySecond: { rows: 100, events: 20 }, neither: { rows: 100, events: 10 } })).toBeUndefined();
  });

  it('gives normal p-values to about seven digits', () => {
    expect(normalTwoSidedP(0)).toBe(1);
    expect(normalTwoSidedP(1.959963984540054)).toBeCloseTo(0.05, 6);
    expect(normalTwoSidedP(-1.959963984540054)).toBeCloseTo(0.05, 6);
    expect(normalTwoSidedP(3.2905267314919255)).toBeCloseTo(0.001, 7);
  });
});

describe("Cramer's V and the Mantel-Haenszel ratio", () => {
  it("gives Cramer's V by hand: 0.0891 for [[10, 20], [30, 40]], 1 for a perfect match and 0 for independence", () => {
    // chi-square = 4/12 + 4/18 + 4/28 + 4/42 = 0.793651; V = sqrt(0.793651 / 100).
    expect(cramersV([[10, 20], [30, 40]])).toBeCloseTo(0.0890870806, 9);
    expect(cramersV([[50, 0, 0], [0, 30, 0], [0, 0, 20]])).toBeCloseTo(1, 12);
    expect(cramersV([[10, 20], [20, 40]])).toBeCloseTo(0, 12);
    expect(cramersV([[10, 20]])).toBe(0);
  });

  it('gives the Mantel-Haenszel ratio by hand', () => {
    // (20 x 400 / 500 + 5 x 200 / 500) / (50 x 100 / 500 + 2 x 300 / 500) = 18 / 11.2.
    const strata = [{ events: 20, rows: 100, otherEvents: 50, otherRows: 400 }, { events: 5, rows: 300, otherEvents: 2, otherRows: 200 }];
    expect(mantelHaenszelRatio(strata)).toBeCloseTo(18 / 11.2, 12);
    expect(mantelHaenszelRatio([{ events: 0, rows: 100, otherEvents: 0, otherRows: 100 }])).toBeUndefined();
  });
});
