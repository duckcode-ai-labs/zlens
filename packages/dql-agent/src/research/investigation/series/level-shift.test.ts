import { describe, expect, it } from 'vitest';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import { findLevelShifts, levelShiftCritical, sinceWhen } from './level-shift.js';
import type { SeriesInputV1 } from './types.js';

/** A seeded uniform generator (mulberry32) and standard normal draws: the same series every run. */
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
const SEASON = [8, 5, 2, 0, -2, -5, -8, -6, -3, 0, 4, 5];
function monthly(values: number[]): SeriesInputV1 {
  return {
    grain: 'month', label: 'net revenue',
    points: values.map((value, index) => ({ period: `${2018 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`, value })),
  };
}
function seasonalNoise(count: number, seed: number, sigma = 1): number[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, t) => 100 + SEASON[t % 12]! + sigma * normal(next));
}

describe('since when did the level shift', () => {
  it('finds a planted shift on the month it starts, with its size against the noise', () => {
    const values = seasonalNoise(48, 11).map((value, t) => value + (t >= 30 ? 6 : 0));
    const result = sinceWhen(monthly(values));
    expect(result.status).toBe('checked');
    if (result.status !== 'checked') return;
    expect(result.labelLine).toBe('unusual_vs_history');
    expect(result.shift?.index).toBe(30);
    expect(result.shift?.period).toBe('2020-07-01');
    expect(result.shift!.size).toBeGreaterThan(4.5);
    expect(result.shift!.size).toBeLessThan(7.5);
    expect(result.shift!.sizeInNoise).toBeGreaterThan(3);
    expect(result.text).toContain('shifted up around July 2020');
  });

  it('finds a planted fall in a series without a season', () => {
    const next = random(5);
    const values = Array.from({ length: 40 }, (_, t) => 50 + normal(next) - (t >= 22 ? 5 : 0));
    const result = sinceWhen({ ...monthly(values), seasonLength: 1 });
    expect(result.status === 'checked' && result.shift?.index).toBe(22);
    expect(result.status === 'checked' && result.shift!.size).toBeLessThan(0);
  });

  it('reports no shift in a steady trend: a trend is not a step', () => {
    const next = random(21);
    const values = Array.from({ length: 60 }, (_, t) => 100 + 1.5 * t + SEASON[t % 12]! + normal(next));
    const result = sinceWhen(monthly(values));
    expect(result.status === 'checked' && result.shift).toBeUndefined();
    expect(result.status === 'checked' && result.text).toMatch(/^No level shift stands out/);
  });

  it('reports no shift for one planted spike: a spike is not a new level', () => {
    const values = seasonalNoise(48, 31);
    values[25] = values[25]! + 12;
    const result = sinceWhen(monthly(values));
    expect(result.status === 'checked' && result.shift).toBeUndefined();
  });

  it('raises a false alarm on pure noise about as rarely as its 1% critical value says', () => {
    let alarms = 0;
    const runs = 300;
    for (let seed = 1; seed <= runs; seed += 1) {
      const search = findLevelShifts(seasonalNoise(36, 7000 + seed), 12);
      if (search.tested && search.shifts.length) alarms += 1;
    }
    expect(alarms / runs).toBeLessThanOrEqual(0.03);
  }, 30_000);

  it('finds the latest of two shifts when the later one is the stronger', () => {
    const next = random(77);
    const values = Array.from({ length: 72 }, (_, t) => 100 + 0.5 * normal(next) + (t >= 24 ? 6 : 0) + (t >= 50 ? 6 : 0));
    const result = sinceWhen({ ...monthly(values), seasonLength: 1 });
    expect(result.status === 'checked' && result.shift?.index).toBe(50);
  });

  it('finds the latest of two shifts when the earlier one is the stronger, by searching after it', () => {
    const next = random(78);
    const values = Array.from({ length: 72 }, (_, t) => 100 + 0.5 * normal(next) + (t >= 24 ? 10 : 0) - (t >= 50 ? 5 : 0));
    const result = sinceWhen({ ...monthly(values), seasonLength: 1 });
    expect(result.status === 'checked' && result.shifts.map((shift) => shift.index)).toEqual([24, 50]);
    expect(result.status === 'checked' && result.shift?.index).toBe(50);
    expect(result.status === 'checked' && result.text).toContain('An earlier shift stood out around January 2020.');
  });

  it('refuses a short series', () => {
    const result = sinceWhen(monthly(seasonalNoise(18, 3)));
    expect(result).toMatchObject({ status: 'refused', reason: 'short_history' });
  });

  it('refuses a series too noisy to tell a shift from noise', () => {
    const next = random(9);
    const values = Array.from({ length: 36 }, () => 10 + 12 * normal(next));
    const result = sinceWhen({ ...monthly(values), seasonLength: 1 });
    expect(result).toMatchObject({ status: 'refused', reason: 'noisy' });
  });

  it('its text uses only computed facts and names no cause', () => {
    const values = seasonalNoise(48, 11).map((value, t) => value + (t >= 30 ? 6 : 0));
    const result = sinceWhen(monthly(values));
    if (result.status !== 'checked') throw new Error('expected a result');
    const check = verifyAskNarration({ text: result.text, factSet: { factSetId: 'shift', facts: result.facts } });
    expect(check).toEqual({ ok: true, failures: [], unverified: [] });
  });

  it('gives the same answer every time', () => {
    const input = monthly(seasonalNoise(48, 11).map((value, t) => value + (t >= 30 ? 6 : 0)));
    expect(sinceWhen(input)).toEqual(sinceWhen(input));
  });

  it('its critical value falls as the residual degrees of freedom grow, and never below the long-series value', () => {
    expect(levelShiftCritical(8)).toBeGreaterThan(levelShiftCritical(20));
    expect(levelShiftCritical(20)).toBeGreaterThan(levelShiftCritical(500));
    expect(levelShiftCritical(5000)).toBe(14.7);
  });
});
