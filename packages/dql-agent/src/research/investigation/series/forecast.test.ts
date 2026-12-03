import { describe, expect, it } from 'vitest';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import { forecastSeries, planForecast } from './forecast.js';
import { FORECAST_LINE_SENTENCES } from './label-lines.js';
import { precomputedForecastCandidate } from './backtest.js';
import type { ForecastAnsweredV1, ForecastResultV1, SeriesInputV1 } from './types.js';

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
function monthly(values: number[], label = 'net revenue'): SeriesInputV1 {
  return {
    grain: 'month', label,
    points: values.map((value, index) => ({ period: `${2015 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`, value })),
  };
}
/** Each month repeats the same month last year plus a fresh step: "same month last year" is the best forecast there is. */
function seasonalRandomWalk(count: number, seed: number): number[] {
  const next = random(seed);
  const values: number[] = [];
  for (let t = 0; t < count; t += 1) values.push(t < 12 ? 1000 + 5 * SEASON[t]! : values[t - 12]! + 15 * normal(next));
  return values;
}
function trendingSeason(count: number, seed: number): number[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, t) => 1000 + 8 * t + SEASON[t % 12]! + 10 * normal(next));
}
function steadySeason(count: number, seed: number): number[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, t) => 1000 + SEASON[t % 12]! + 10 * normal(next));
}
/**
 * Tests that forecast tens to hundreds of series: about 1 s here, about four
 * times that on a shared CI runner, well past vitest's 5 s default.
 */
const MANY_SERIES_TIMEOUT_MS = 60_000;

function answered(result: ForecastResultV1): ForecastAnsweredV1 {
  if (result.status !== 'answered') throw new Error(`expected a forecast, got ${result.reason}: ${result.message}`);
  return result;
}

describe('forecast: the label comes from the backtest', () => {
  it('where "same period last season" is the best forecast, no model beats it and the line is baseline_forecast', () => {
    const lines = Array.from({ length: 40 }, (_, seed) => {
      const result = forecastSeries(monthly(seasonalRandomWalk(60, seed + 1)));
      return result.status === 'answered' ? result.labelLine : result.reason;
    });
    expect(lines.filter((line) => line === 'baseline_forecast').length).toBeGreaterThanOrEqual(34);
    expect(lines.filter((line) => line === 'forecast_backtested').length).toBeLessThanOrEqual(3);
    const one = answered(forecastSeries(monthly(seasonalRandomWalk(60, 2))));
    expect(one).toMatchObject({
      labelLine: 'baseline_forecast', method: { id: 'seasonal_naive' }, baseline: { id: 'seasonal_naive' },
      baselineReason: 'no_model_better', lineSentence: FORECAST_LINE_SENTENCES.baseline_no_model_better,
    });
    expect(one.checks.find((check) => check.id === 'beats_baseline')?.status).toBe('failed');
    expect(one.text).toContain('This repeats the same period last season.');
    expect(one.points[0]!.label).toBe('January 2020');
  }, MANY_SERIES_TIMEOUT_MS);

  it('with a trend, Holt-Winters beats the baseline in the backtest and the line is forecast_backtested', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const result = answered(forecastSeries(monthly(trendingSeason(60, seed))));
      expect(result.labelLine).toBe('forecast_backtested');
      expect(result.method.id).toBe('holt_winters_additive');
    }
    const one = answered(forecastSeries(monthly(trendingSeason(60, 1))));
    expect(one.lineSentence).toBe(FORECAST_LINE_SENTENCES.forecast_backtested);
    expect(one.baselineReason).toBeUndefined();
    expect(one.backtest.methodScore.mase!).toBeLessThan(0.95 * one.backtest.baselineScore.mase!);
    expect(one.backtest.methodScore.skill!).toBeGreaterThanOrEqual(0.05);
    expect(one.backtest.coverage!).toBeGreaterThanOrEqual(0.7);
    expect(one.backtest.tested).toBeGreaterThanOrEqual(8);
    expect(one.method.parameters).toMatchObject({ alpha: expect.any(Number), beta: expect.any(Number), gamma: expect.any(Number), phi: expect.any(Number) });
    // A trend of 8 a month: the next January sits near 1000 + 8 * 60 + 80.
    expect(Math.abs(one.points[0]!.value - 1560)).toBeLessThan(40);
    expect(one.text).toMatch(/^Net revenue in January 2020: about [\d,]+ \(most likely between [\d,]+ and [\d,]+, an 80% range\)\. In \d+ of the last \d+ months tested, the actual value fell inside a range this wide\. This method missed by [\d.]+% on average, against [\d.]+% for the same period last season\.$/);
  }, MANY_SERIES_TIMEOUT_MS);

  it('the stated range holds about as often as it says: 80% of next values fall inside it', () => {
    let inside = 0;
    let total = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const series = steadySeason(61, 5000 + seed);
      const result = forecastSeries(monthly(series.slice(0, 60)));
      if (result.status !== 'answered') continue;
      total += 1;
      const actual = series[60]!;
      if (actual >= result.points[0]!.low && actual <= result.points[0]!.high) inside += 1;
    }
    expect(total).toBeGreaterThanOrEqual(190);
    expect(inside / total).toBeGreaterThanOrEqual(0.74);
    expect(inside / total).toBeLessThanOrEqual(0.9);
  }, MANY_SERIES_TIMEOUT_MS);

  it('a 95% range holds about 95% of the time', () => {
    let inside = 0;
    let total = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const series = seasonalRandomWalk(73, 9000 + seed);
      const result = forecastSeries({ ...monthly(series.slice(0, 72)), level: 0.95 });
      if (result.status !== 'answered') continue;
      total += 1;
      if (series[72]! >= result.points[0]!.low && series[72]! <= result.points[0]!.high) inside += 1;
    }
    expect(total).toBeGreaterThanOrEqual(130);
    expect(inside / total).toBeGreaterThanOrEqual(0.89);
  }, MANY_SERIES_TIMEOUT_MS);
});

describe('forecast: Not in this data', () => {
  it('refuses fewer than 2 full seasons or 12 points', () => {
    expect(forecastSeries(monthly(steadySeason(20, 1)))).toMatchObject({ status: 'refused', reason: 'short_history' });
    const yearly = Array.from({ length: 10 }, (_, t) => ({ period: `${2010 + t}-01-01`, value: 100 + t }));
    expect(forecastSeries({ grain: 'year', points: yearly })).toMatchObject({ status: 'refused', reason: 'short_history' });
  });

  it('refuses an intermittent series', () => {
    const values = Array.from({ length: 48 }, (_, t) => (t % 4 === 0 ? 3 : 0));
    const result = forecastSeries(monthly(values));
    expect(result).toMatchObject({ status: 'refused', reason: 'intermittent' });
    expect(result.status === 'refused' && result.message).toContain('36 of 48 months are zero');
  });

  it('refuses when a recent level shift leaves too little history, and forecasts from the history since an older one', () => {
    const next = random(3);
    const recent = Array.from({ length: 48 }, (_, t) => 500 + 3 * normal(next) + (t >= 40 ? 60 : 0));
    const refusedResult = forecastSeries({ ...monthly(recent), seasonLength: 1 });
    expect(refusedResult).toMatchObject({ status: 'refused', reason: 'recent_level_shift' });
    expect(refusedResult.status === 'refused' && refusedResult.message).toContain('May 2018');
    const older = Array.from({ length: 48 }, (_, t) => 500 + 3 * normal(next) + (t >= 12 ? 60 : 0));
    const result = answered(forecastSeries({ ...monthly(older), seasonLength: 1 }));
    expect(result.history).toMatchObject({ startsAfterShift: '2016-01-01', points: 36, from: '2016-01-01' });
    expect(Math.abs(result.points[0]!.value - 560)).toBeLessThan(10);
  });

  it('refuses a horizon longer than a third of the history', () => {
    expect(forecastSeries({ ...monthly(steadySeason(36, 2)), horizon: 13 })).toMatchObject({ status: 'refused', reason: 'horizon_too_long' });
  });

  it('refuses a 95% range when too few past periods could be tested to cut one', () => {
    expect(forecastSeries({ ...monthly(steadySeason(24, 3)), level: 0.95 })).toMatchObject({ status: 'refused', reason: 'too_few_tests' });
  });

  it('refuses a gap unless the metric adds up, and then counts it as zero', () => {
    const input = monthly(steadySeason(48, 4));
    const withGap = { ...input, points: input.points.filter((_, index) => index !== 20) };
    expect(forecastSeries(withGap)).toMatchObject({ status: 'refused', reason: 'invalid_series' });
    const zeroFilled = forecastSeries({ ...withGap, gaps: 'zero' });
    expect(zeroFilled.status).not.toBe('refused');
  });
});

describe('forecast: what it says', () => {
  it('states no more precision than the range supports, and the range in the same sentence as the number', () => {
    const result = answered(forecastSeries(monthly(trendingSeason(60, 4))));
    const point = result.points[0]!;
    const halfWidth = point.high - point.value;
    expect(point.rounded.step).toBeLessThanOrEqual(halfWidth);
    expect(point.rounded.step * 10).toBeGreaterThan(halfWidth);
    expect(Number.isInteger(Math.round(point.rounded.value / point.rounded.step * 1e6) / 1e6)).toBe(true);
    expect(result.text).not.toContain(String(point.value));
    const first = result.text.split('. ')[0]!;
    expect(first).toMatch(/about [\d,]+ \(most likely between [\d,]+ and [\d,]+, an 80% range\)/);
  });

  it('every number in its text is a computed fact, it names no cause, and it never says Certified', () => {
    for (const result of [
      answered(forecastSeries(monthly(trendingSeason(60, 5)))),
      answered(forecastSeries(monthly(seasonalRandomWalk(60, 2)))),
      answered(forecastSeries({ ...monthly(trendingSeason(60, 6)), horizon: 3 })),
    ]) {
      const check = verifyAskNarration({ text: result.text, factSet: { factSetId: 'forecast', facts: result.facts } });
      expect(check).toEqual({ ok: true, failures: [], unverified: [] });
      expect(result.text).not.toMatch(/certified/i);
      expect(JSON.stringify(result.facts)).not.toMatch(/certified/i);
    }
  });

  it('forecasts several periods ahead, each with its own range', () => {
    const result = answered(forecastSeries({ ...monthly(trendingSeason(60, 7)), horizon: 3 }));
    expect(result.points.map((point) => point.period)).toEqual(['2020-01-01', '2020-02-01', '2020-03-01']);
    expect(result.text).toMatch(/In \d+ of \d+ past forecasts tested/);
    expect(result.facts.filter((fact) => fact.kind === 'forecast_point')).toHaveLength(3);
  });

  it('gives the same answer every time', () => {
    const input = monthly(trendingSeason(60, 8));
    expect(forecastSeries(input)).toEqual(forecastSeries(input));
  });

  it('the baseline may add the average change per season (drift)', () => {
    const result = answered(forecastSeries({ ...monthly(seasonalRandomWalk(60, 2)), baselineDrift: true }));
    expect(result.baseline).toEqual({ id: 'seasonal_naive_drift', label: 'the same period last season, adjusted for trend' });
  });

  it('a series without a season uses the last value as its baseline and damped trend smoothing as its model', () => {
    const next = random(12);
    const values = Array.from({ length: 30 }, (_, t) => 50 + 2 * t + normal(next));
    const points = values.map((value, t) => ({ period: `${1990 + t}-01-01`, value }));
    const result = answered(forecastSeries({ grain: 'year', points, label: 'members' }));
    expect(result.baseline.label).toBe('the last period');
    expect(result.backtest.candidates.map((candidate) => candidate.id)).toEqual(['seasonal_naive', 'damped_trend_smoothing']);
    expect(result.labelLine).toBe('forecast_backtested');
    expect(result.points[0]!.label).toBe('2020');
  });
});

describe('forecast: outside candidates go through the same backtest', () => {
  const outside = (runs: ReadonlyMap<string, readonly number[]>) => precomputedForecastCandidate({ label: 'an outside model', minTraining: 12, runs });

  it('a candidate that forecasts every origin is scored like the built-ins and can win', () => {
    const values = trendingSeason(60, 9);
    const input = monthly(values);
    const plan = planForecast(input);
    if (!plan.ok) throw new Error('expected a plan');
    // A stand-in for an outside model (a Snowpark procedure, say) that happens to know the next value.
    const runs = new Map(plan.plan.origins.map((origin) => [origin.lastPeriod, [values[origin.trainingLength]!]]));
    runs.set('2019-12-01', [1555]);
    const result = answered(forecastSeries({ ...input, extraCandidates: [outside(runs)] }));
    expect(result).toMatchObject({ labelLine: 'forecast_backtested', method: { id: 'outside_model', label: 'an outside model' } });
    expect(result.points[0]!.value).toBe(1555);
  });

  it('a model more accurate in the test whose own range did not hold leaves the baseline, said with the contract’s sentence for that case', () => {
    const values = seasonalRandomWalk(60, 2);
    const input = monthly(values);
    const plan = planForecast(input);
    if (!plan.ok) throw new Error('expected a plan');
    // Misses that are small but each larger than every one before: the least
    // error of all, yet a range cut from earlier misses never holds.
    const runs = new Map(plan.plan.origins.map((origin, index) => [origin.lastPeriod, [values[origin.trainingLength]! - 0.1 * (index + 1)]]));
    const result = answered(forecastSeries({ ...input, extraCandidates: [outside(runs)] }));
    expect(result).toMatchObject({
      labelLine: 'baseline_forecast', method: { id: 'seasonal_naive' },
      baselineReason: 'model_range_did_not_hold', lineSentence: FORECAST_LINE_SENTENCES.baseline_model_range_did_not_hold,
    });
    const scored = result.backtest.candidates.find((candidate) => candidate.id === 'outside_model')!;
    expect(scored.skill!).toBeGreaterThan(0.5);
    expect(scored.held).toBe(0);
    expect(result.checks.filter((check) => check.id === 'beats_baseline').map((check) => check.status)).toEqual(['passed']);
    expect(result.checks.find((check) => check.id === 'range_held' && check.status === 'failed')?.reason).toMatch(/under the 70% an 80% range needs, so the baseline is shown/);
    expect(result.facts.find((fact) => fact.kind === 'forecast_backtest')?.details).toMatchObject({ baselineReason: 'model_range_did_not_hold' });
  });

  it('a model more accurate in a test too short to check its range leaves the baseline, with the contract sentence for it (3 Dec 2026)', () => {
    const values = steadySeason(24, 13);
    const input = monthly(values);
    const plan = planForecast(input);
    if (!plan.ok) throw new Error('expected a plan');
    const runs = new Map(plan.plan.origins.map((origin) => [origin.lastPeriod, [values[origin.trainingLength]!]]));
    const result = answered(forecastSeries({ ...input, extraCandidates: [outside(runs)] }));
    expect(result.backtest.tested).toBeLessThan(8);
    expect(result).toMatchObject({ labelLine: 'baseline_forecast', baselineReason: 'model_range_not_checked' });
    expect(result.lineSentence).toBe('A model was more accurate in the test, but there were too few tests to check its range, so this shows the simple baseline.');
  });

  it('a candidate missing an origin is left out, with the reason', () => {
    const input = monthly(trendingSeason(60, 10));
    const result = answered(forecastSeries({ ...input, extraCandidates: [outside(new Map([['2019-12-01', [1]]]))] }));
    const scored = result.backtest.candidates.find((candidate) => candidate.id === 'outside_model');
    expect(scored?.skipped).toMatch(/gave no forecast from the history up to/);
    expect(result.method.id).not.toBe('outside_model');
  });

  it('the plan names the origins an outside model must run from: the latest 36, each with its whole horizon known', () => {
    const plan = planForecast({ ...monthly(steadySeason(60, 11)), horizon: 2 });
    if (!plan.ok) throw new Error('expected a plan');
    expect(plan.plan.origins).toHaveLength(36);
    expect(plan.plan.origins[plan.plan.origins.length - 1]).toEqual({ trainingLength: 58, lastPeriod: '2019-10-01' });
    const fewer = planForecast({ ...monthly(steadySeason(60, 11)), maxOrigins: 10 });
    expect(fewer.ok && fewer.plan.origins.map((origin) => origin.trainingLength)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59]);
  });
});
