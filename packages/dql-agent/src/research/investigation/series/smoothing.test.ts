import { describe, expect, it } from 'vitest';
import { fitSmoothing, initialSmoothingState, runSmoothing, seasonalNaiveForecast, seasonalNaiveScale, smoothingForecast } from './smoothing.js';

describe('exponential smoothing, anchored to published worked examples', () => {
  // NIST/SEMATECH e-Handbook of Statistical Methods, section 6.4.3.4
  // ("Forecasting with Double Exponential Smoothing"): data 6.4 ... 22.4,
  // alpha 0.3623 (fitted by NIST), gamma 1.0, S1 = 6.4, b1 = 0.8 (the mean of
  // the first three changes), MSE 3.7024, and forecasts 25.8, 28.7, 31.7,
  // 34.6, 37.6 for periods 11 to 15. Holt's linear method is the
  // damping-free, season-free case of the component form, with NIST's gamma
  // as beta*. NIST's table rounds its intermediate values, so its MSE sits
  // 0.8% above the exact one (its single-smoothing MSE, 8.8867, sits 0.1%
  // above the exact 8.8768 the same way); its fitted alpha is exactly the
  // one that minimizes the exact MSE.
  const nist = [6.4, 5.6, 7.8, 8.8, 11, 11.6, 16.7, 15.3, 21.6, 22.4];
  const nistParameters = { alpha: 0.3623, beta: 1.0, gamma: 0, phi: 1 };
  const nistStart = { level: 6.4, trend: 0.8, season: [], nextSlot: 0 };

  it('reproduces NIST’s double exponential smoothing example: its smoothed values, one-step forecasts and MSE', () => {
    const run = runSmoothing(nist.slice(1), 1, nistParameters, nistStart);
    const forecasts = nist.slice(1).map((value, index) => value - run.errors[index]!);
    expect(forecasts.map((value) => Number(value.toFixed(1)))).toEqual([7.2, 6.8, 7.8, 9.1, 11.4, 13.2, 17.4, 18.9, 23.1]);
    const smoothed = nist.slice(1).map((_, index) => runSmoothing(nist.slice(1, index + 2), 1, nistParameters, nistStart).state.level);
    expect(smoothed.map((value) => Number(value.toFixed(1)))).toEqual([6.6, 7.2, 8.1, 9.8, 11.5, 14.5, 16.7, 19.9, 22.8]);
    const mse = run.sse / run.errors.length;
    expect(Math.abs(mse - 3.7024) / 3.7024).toBeLessThan(0.01);
  });

  it('NIST’s fitted alpha, 0.3623, is the one that minimizes the one-step error of this recursion', () => {
    const mseAt = (alpha: number) => {
      const run = runSmoothing(nist.slice(1), 1, { ...nistParameters, alpha }, nistStart);
      return run.sse / run.errors.length;
    };
    for (const nearby of [0.3593, 0.3613, 0.3633, 0.3653]) expect(mseAt(0.3623)).toBeLessThan(mseAt(nearby));
  });

  it('reproduces NIST’s five forecasts from the last observation', () => {
    const run = runSmoothing(nist.slice(1), 1, nistParameters, nistStart);
    const ahead = smoothingForecast(run.state, 1, nistParameters, 5);
    expect(ahead.map((value) => Number(value.toFixed(1)))).toEqual([25.8, 28.7, 31.7, 34.6, 37.6]);
  });

  // Hyndman and Athanasopoulos, Forecasting: Principles and Practice (3rd
  // ed.), Table 8.3: Holt-Winters additive on Australian domestic tourism,
  // alpha 0.2620, beta* 0.1646, gamma 0.0001, starting states as printed
  // (level 9.8, trend 0.0, seasons 1.5, -0.3, -0.7, -0.5), first year 1998.
  // The book prints one decimal and its starting states are rounded, so the
  // check is to within 0.1.
  it('reproduces the first year of the fpp3 Holt-Winters additive table to its printed precision', () => {
    const parameters = { alpha: 0.262, beta: 0.1646, gamma: 0.0001, phi: 1 };
    const start = { level: 9.8, trend: 0, season: [1.5, -0.3, -0.7, -0.5], nextSlot: 0 };
    const y = [11.8, 9.3, 8.6, 9.3];
    const printed = {
      forecast: [11.3, 9.7, 9.2, 9.2],
      level: [9.9, 9.9, 9.7, 9.8],
      trend: [0, 0, -0, 0],
      season: [1.5, -0.3, -0.7, -0.5],
    };
    y.forEach((_, index) => {
      const run = runSmoothing(y.slice(0, index + 1), 4, parameters, start);
      expect(Math.abs(y[index]! - run.errors[index]! - printed.forecast[index]!)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(run.state.level - printed.level[index]!)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(run.state.trend - printed.trend[index]!)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(run.state.season[index]! - printed.season[index]!)).toBeLessThanOrEqual(0.1);
    });
  });
});

describe('the baseline and the grid', () => {
  it('seasonal naive repeats the same period last season, and drift adds the average change per season', () => {
    const values = [10, 20, 30, 40, 12, 22, 32, 42];
    expect(seasonalNaiveForecast(values, 4, 6, false)).toEqual([12, 22, 32, 42, 12, 22]);
    // Each season rose 2: one season ahead adds 2, two seasons ahead add 4.
    expect(seasonalNaiveForecast(values, 4, 6, true)).toEqual([14, 24, 34, 44, 16, 26]);
    expect(seasonalNaiveScale(values, 4)).toBe(2);
  });

  it('without a season, naive repeats the last value and drift is the textbook (y_T - y_1) / (T - 1) per step', () => {
    const values = [1, 3, 2, 6, 9];
    expect(seasonalNaiveForecast(values, 1, 2, false)).toEqual([9, 9]);
    expect(seasonalNaiveForecast(values, 1, 2, true)).toEqual([11, 13]);
  });

  it('the grid fit is deterministic, and on a straight line it picks a trend and carries the line on', () => {
    const line = Array.from({ length: 30 }, (_, t) => 100 + 5 * t + (t % 3) - 1);
    const first = fitSmoothing(line, 1);
    expect(fitSmoothing(line, 1)).toEqual(first);
    expect(first.parameters.beta).toBeGreaterThan(0);
    const next = smoothingForecast(first.state, 1, first.parameters, 1)[0]!;
    expect(Math.abs(next - (100 + 5 * 30))).toBeLessThan(5);
  });

  it('on a level with no trend, the fitted forecast stays on the level', () => {
    const level = Array.from({ length: 36 }, (_, t) => 200 + [3, -2, 1, -4, 2, 0][t % 6]!);
    const fit = fitSmoothing(level, 1);
    const ahead = smoothingForecast(fit.state, 1, fit.parameters, 6);
    for (const value of ahead) expect(Math.abs(value - 200)).toBeLessThan(5);
  });

  it('starting states come from the first season', () => {
    const state = initialSmoothingState([10, 20, 30, 40, 14, 24, 34, 44], 4, true);
    expect(state.level).toBe(25);
    expect(state.trend).toBe(1);
    expect(state.season).toEqual([-15, -5, 5, 15]);
  });
});
