/**
 * The engine-honesty rules settled on 3 Dec 2026 (contract, section 3), each a general rule:
 * - a model earns "Forecast, backtested" only when it also wins at the farthest step the forecast reaches;
 * - too few tests to check a model's range has its own contract sentence;
 * - a change too recent for the shift test (its trimmed tail) is caught by a run of the latest periods all missing
 *   "same period last season" well beyond its past misses on one side;
 * - a level that wanders (neighbouring residuals still move together) has no single shift to claim, and the answer
 *   says what it could not check;
 * - a question about a window corrects for the number of periods it checks (Benjamini-Hochberg).
 */
import { describe, expect, it } from 'vitest';
import { precomputedForecastCandidate } from './backtest.js';
import { forecastSeries, planForecast } from './forecast.js';
import { FORECAST_LINE_SENTENCES } from './label-lines.js';
import { levelWanders, recentRun, sinceWhen } from './level-shift.js';
import { benjaminiHochberg, normalTwoSidedP } from './stats.js';
import type { ForecastAnsweredV1, ForecastResultV1, SeriesInputV1 } from './types.js';
import { scanUnusualWindow } from './unusual.js';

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
function normal(next: () => number): number {
  let u = 0;
  while (u === 0) u = next();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
}
const SEASON = [80, 50, 20, 0, -20, -50, -80, -60, -30, 0, 40, 50];
const monthOf = (index: number) => `${2015 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`;
function monthly(values: number[], label = 'net revenue'): SeriesInputV1 {
  return { grain: 'month', label, points: values.map((value, index) => ({ period: monthOf(index), value })) };
}
function steadySeason(count: number, seed: number): number[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, t) => 1000 + SEASON[t % 12]! + 10 * normal(next));
}
/** A level that takes a fresh step every month, with a little noise on top: a random walk. */
function wanderingLevel(count: number, seed: number): number[] {
  const next = random(seed);
  let level = 1000;
  return Array.from({ length: count }, () => { level += 25 * normal(next); return level + 3 * normal(next); });
}
function answered(result: ForecastResultV1): ForecastAnsweredV1 {
  if (result.status !== 'answered') throw new Error(`expected a forecast, got ${result.reason}: ${result.message}`);
  return result;
}

describe('a model must win at the forecast\'s own horizon (3 Dec 2026)', () => {
  /** An outside model exact at every step but the last, which it misses by `farMiss`. */
  const nearlyExact = (values: number[], input: SeriesInputV1, horizon: number, farMiss: number) => {
    const plan = planForecast({ ...input, horizon });
    if (!plan.ok) throw new Error('expected a plan');
    const runs = new Map(plan.plan.origins.map((origin) => [origin.lastPeriod, values.slice(origin.trainingLength, origin.trainingLength + horizon).map((value, step) => (step === horizon - 1 ? value + farMiss : value))]));
    runs.set(monthOf(values.length - 1), Array.from({ length: horizon }, () => values[values.length - 12]!));
    return precomputedForecastCandidate({ label: 'an outside model', minTraining: 12, runs });
  };

  it('a model that misses less on average but more at the farthest step leaves the baseline, and says why', () => {
    const values = steadySeason(84, 21);
    const input = monthly(values);
    const result = answered(forecastSeries({ ...input, horizon: 6, extraCandidates: [nearlyExact(values, input, 6, 30)] }));
    expect(result).toMatchObject({ labelLine: 'baseline_forecast', baselineReason: 'no_model_better', method: { id: 'seasonal_naive' } });
    expect(result.lineSentence).toBe(FORECAST_LINE_SENTENCES.baseline_no_model_better);
    const check = result.checks.find((entry) => entry.id === 'beats_baseline')!;
    expect(check.status).toBe('failed');
    expect(check.reason).toMatch(/on average .* but not 6 months ahead, the farthest this forecast reaches/);
  });

  it('the same model, close at the farthest step too, earns "Forecast, backtested"', () => {
    const values = steadySeason(84, 21);
    const input = monthly(values);
    const result = answered(forecastSeries({ ...input, horizon: 6, extraCandidates: [nearlyExact(values, input, 6, 2)] }));
    expect(result).toMatchObject({ labelLine: 'forecast_backtested', method: { id: 'outside_model' } });
    expect(result.checks.find((entry) => entry.id === 'beats_baseline')?.reason).toMatch(/and less 6 months ahead too/);
  });
});

describe('a change too recent for the shift test (3 Dec 2026)', () => {
  it('the latest months all far below "same month last year", on one side, refuse as a recent change', () => {
    // 72 months: the shift test cannot place a step in the last 8, so the latest 4 are the run's to catch.
    const values = steadySeason(72, 3).map((value, t) => (t >= 68 ? value * 0.7 : value));
    const result = forecastSeries(monthly(values));
    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    // Refused as a recent change, by the shift test where it can place the step or by the run where it cannot.
    expect(result.reason).toBe('recent_level_shift');
    expect(recentRun(values, 12, 0.8)).toEqual({ length: 4, direction: 'below' });
  });

  it('a drop inside the tail the shift test cannot see is still refused, with the run in plain words', () => {
    // 120 months: the shift test cannot place a step in the last 12; three low months at the very end are the run's.
    const values = steadySeason(120, 5).map((value, t) => (t >= 117 ? value * 0.7 : value));
    const result = forecastSeries(monthly(values));
    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    expect(result.reason).toBe('recent_level_shift');
    expect(result.message).toMatch(/^(The latest 3 months of net revenue all fell below the range expected from the same period a season earlier, so the level may have moved too recently to measure or forecast from\.|The level of net revenue shifted around)/);
  });

  it('the same series without the drop is forecast, and one low month is not a run', () => {
    expect(forecastSeries(monthly(steadySeason(72, 3))).status).toBe('answered');
    const one = steadySeason(72, 3).map((value, t) => (t === 71 ? value * 0.7 : value));
    expect(recentRun(one, 12, 0.8)).toBeUndefined();
  });
});

describe('a level that wanders has no single shift to claim (3 Dec 2026)', () => {
  it('a random walk is not refused as a level shift; the forecast says what it could not check', () => {
    const values = wanderingLevel(72, 8);
    const plan = planForecast(monthly(values));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.plan.levelWanders).toBeDefined();
    expect(plan.plan.checks.find((check) => check.id === 'level_shift')).toMatchObject({ status: 'not_run' });
    const result = forecastSeries(monthly(values));
    if (result.status === 'answered') expect(result.text).toContain('The level of net revenue wanders from one month to the next, so this could not check for one clear change in level.');
    else expect(['recent_level_shift', 'level_shift_in_history']).not.toContain(result.reason);
  });

  it('"since when" places no shift in a wandering level, and says so', () => {
    const result = sinceWhen(monthly(wanderingLevel(72, 8)));
    expect(result.status).toBe('checked');
    if (result.status !== 'checked') return;
    expect(result.shift).toBeUndefined();
    expect(result.text).toMatch(/wanders from one month to the next .* so no single change in level can be placed/);
  });

  it('a real step with steady noise around it is still a step, not wandering', () => {
    const values = steadySeason(60, 4).map((value, t) => (t >= 36 ? value + 120 : value));
    expect(levelWanders(values, 12, [36]).wanders).toBe(false);
    const result = sinceWhen(monthly(values));
    expect(result.status === 'checked' && result.shift?.index).toBe(36);
  });
});

describe('a question about a window corrects for the periods it checks (3 Dec 2026)', () => {
  const window = (values: number[], from: number, to: number) => scanUnusualWindow({ ...monthly(values), from: monthOf(from), to: monthOf(to) });

  it('says how many periods it scanned, and that nothing stands out on a steady series', () => {
    const result = window(steadySeason(72, 11), 46, 72);
    expect(result.status).toBe('checked');
    if (result.status !== 'checked') return;
    expect(result.scanned).toBe(26);
    expect(result.standOut).toEqual([]);
    expect(result.falseFindingRate).toBe(0.01);
    expect(result.text).toMatch(/^Checked 26 months of net revenue, .* each against the 99% range its own history expects, correcting for the 26 checks\. Nothing stands out\./);
  });

  it('a clear spike still stands out after the correction', () => {
    const values = steadySeason(72, 11).map((value, t) => (t === 60 ? value + 150 : value));
    const result = window(values, 46, 72);
    expect(result.status === 'checked' && result.standOut.map((point) => point.period)).toEqual([monthOf(60)]);
  });

  it('on steady series, a window of 26 checks rarely raises a false alarm', () => {
    let alarms = 0;
    for (let seed = 100; seed < 140; seed += 1) {
      const result = window(steadySeason(72, seed), 46, 72);
      if (result.status === 'checked' && result.standOut.length) alarms += 1;
    }
    expect(alarms).toBeLessThanOrEqual(2);
  }, 60_000);

  it('a shift inside the window is reported once, not as a run of spikes', () => {
    const values = steadySeason(72, 12).map((value, t) => (t >= 58 ? value + 120 : value));
    const result = window(values, 46, 72);
    expect(result.status).toBe('checked');
    if (result.status !== 'checked') return;
    expect(result.shift?.period).toBe(monthOf(58));
    expect(result.standOut.filter((point) => point.period >= monthOf(56) && point.period <= monthOf(60))).toEqual([]);
    expect(result.text).toContain('The level shifted up around');
  });
});

describe('the correction itself', () => {
  it('Benjamini-Hochberg keeps the smallest p-values up to the last that passes its rank', () => {
    expect(benjaminiHochberg([0.001, 0.02, 0.03, 0.5], 0.05)).toEqual([true, true, true, false]);
    expect(benjaminiHochberg([0.04, 0.04, 0.04], 0.01)).toEqual([false, false, false]);
    expect(benjaminiHochberg([], 0.01)).toEqual([]);
  });

  it('two-sided normal p-values match the table', () => {
    expect(normalTwoSidedP(1.96)).toBeCloseTo(0.05, 3);
    expect(normalTwoSidedP(2.5758)).toBeCloseTo(0.01, 4);
    expect(normalTwoSidedP(0)).toBeCloseTo(1, 6);
  });
});
