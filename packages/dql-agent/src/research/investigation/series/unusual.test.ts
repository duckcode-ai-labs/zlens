import { describe, expect, it } from 'vitest';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import type { SeriesInputV1 } from './types.js';
import { checkUnusual, scanUnusualWindow } from './unusual.js';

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
function monthly(values: number[], label = 'orders'): SeriesInputV1 {
  return {
    grain: 'month', label,
    points: values.map((value, index) => ({ period: `${2019 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`, value })),
  };
}
/** Monthly orders around 1,000 with a season and noise of 10: the expected value of month t is 1000 + SEASON[t % 12]. */
function orders(count: number, seed: number): number[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, t) => 1000 + SEASON[t % 12]! + 10 * normal(next));
}

describe('is this unusual', () => {
  it('flags a planted spike above the range expected from the season', () => {
    const values = orders(49, 1);
    values[48] = 1000 + SEASON[0]! + 90;
    const result = checkUnusual(monthly(values));
    expect(result.status).toBe('checked');
    if (result.status !== 'checked') return;
    expect(result).toMatchObject({ labelLine: 'unusual_vs_history', unusual: true, direction: 'above' });
    expect(result.target.label).toBe('January 2023');
    expect(Math.abs(result.expected - 1080)).toBeLessThan(15);
    expect(result.range.level).toBe(0.99);
    expect(result.score).toBeGreaterThan(5);
    expect(result.history).toMatchObject({ points: 48, seasonLength: 12 });
    expect(result.history.tested).toBeGreaterThan(20);
    expect(result.text).toMatch(/^Orders in January 2023 was 1,170, above the range expected from the last 48 months \(\d[\d,]* to \d[\d,]*, a 99% range\)\./);
  });

  it('finds an ordinary month inside its range, and the range held for almost every earlier month', () => {
    const result = checkUnusual(monthly(orders(49, 2)));
    expect(result.status === 'checked' && result.direction).toBe('inside');
    if (result.status !== 'checked') return;
    expect(result.history.held / result.history.tested).toBeGreaterThanOrEqual(0.9);
  });

  it('flags a fall below the range', () => {
    const values = orders(49, 3);
    values[48] = values[48]! - 100;
    expect(checkUnusual(monthly(values))).toMatchObject({ status: 'checked', unusual: true, direction: 'below' });
  });

  it('checks a stated period against the history before it', () => {
    const values = orders(49, 4);
    values[40] = values[40]! + 120;
    const result = checkUnusual({ ...monthly(values), target: '2022-05-01' });
    expect(result).toMatchObject({ status: 'checked', unusual: true, target: { period: '2022-05-01' }, history: { points: 40 } });
  });

  it('past spikes do not move the baseline: the second fit leaves them out', () => {
    const values = orders(49, 5);
    values[10] = values[10]! + 400;
    values[30] = values[30]! - 400;
    const result = checkUnusual(monthly(values));
    expect(result.status === 'checked' && Math.abs(result.expected - 1080)).toBeLessThan(15);
    expect(result.status === 'checked' && result.direction).toBe('inside');
  });

  it('refuses a short history: fewer than 2 full seasons', () => {
    const result = checkUnusual(monthly(orders(20, 6)));
    expect(result).toMatchObject({ status: 'refused', reason: 'short_history' });
  });

  it('refuses a history with a level shift nobody labelled, and checks against the history since it once labelled', () => {
    const values = orders(61, 7).map((value, t) => value + (t >= 30 ? 150 : 0));
    const refusedResult = checkUnusual(monthly(values));
    expect(refusedResult).toMatchObject({ status: 'refused', reason: 'level_shift_in_history' });
    expect(refusedResult.status === 'refused' && refusedResult.message).toContain('July 2021');
    const labelled = checkUnusual({ ...monthly(values), historyFrom: '2021-07-01' });
    expect(labelled).toMatchObject({ status: 'checked', direction: 'inside', history: { points: 30, from: '2021-07-01' } });
  });

  it('refuses a series of mostly zeros', () => {
    const values = Array.from({ length: 37 }, (_, t) => (t % 3 === 0 ? 5 : 0));
    expect(checkUnusual(monthly(values))).toMatchObject({ status: 'refused', reason: 'intermittent' });
  });

  it('refuses a history with no spread to measure', () => {
    const values = Array.from({ length: 37 }, (_, t) => 500 + SEASON[t % 12]!);
    expect(checkUnusual(monthly(values))).toMatchObject({ status: 'refused', reason: 'flat_history' });
  });

  it('refuses a range level it does not offer', () => {
    expect(checkUnusual({ ...monthly(orders(49, 8)), level: 0.97 })).toMatchObject({ status: 'refused', reason: 'invalid_series' });
  });

  it('works without a season, on days of the week, and on a wider stated level', () => {
    const next = random(9);
    const daily = Array.from({ length: 70 }, (_, t) => 200 + [30, 10, 0, 0, 10, -20, -30][t % 7]! + 5 * normal(next));
    daily[69] = daily[69]! + 60;
    const points = daily.map((value, t) => ({ period: new Date(Date.UTC(2026, 0, 5 + t)).toISOString().slice(0, 10), value }));
    expect(checkUnusual({ grain: 'day', points, label: 'sessions', level: 0.999 })).toMatchObject({ status: 'checked', unusual: true, direction: 'above', range: { level: 0.999 } });
    const yearly = Array.from({ length: 15 }, (_, t) => ({ period: `${2010 + t}-01-01`, value: 50 + (t % 2 ? 1 : -1) }));
    expect(checkUnusual({ grain: 'year', points: yearly })).toMatchObject({ status: 'checked', history: { seasonLength: 1 } });
  });

  it('its text uses only computed facts and names no cause', () => {
    const values = orders(49, 1);
    values[48] = 1000 + SEASON[0]! + 90;
    const result = checkUnusual(monthly(values));
    if (result.status !== 'checked') throw new Error('expected a result');
    const check = verifyAskNarration({ text: result.text, factSet: { factSetId: 'unusual', facts: result.facts } });
    expect(check).toEqual({ ok: true, failures: [], unverified: [] });
  });

  it('B7: a window where no period can be checked gives the latest period\'s reason, not the first\'s', () => {
    // 23 months, January 2019 to November 2020: even the last has only 22 months before it.
    const result = scanUnusualWindow({ ...monthly(orders(23, 4)), from: '2019-01-01', to: '2020-12-01' });
    expect(result.status).toBe('refused');
    // Before: "The history starts on or after January 2019, so there is nothing to compare it with."
    expect(result.status === 'refused' && result.message).toBe('The history holds 22 months (1 full season of 12); this needs at least 12 points and 2 full seasons, 24 months.');
  });

  it('gives the same answer every time', () => {
    const input = monthly(orders(49, 10));
    expect(checkUnusual(input)).toEqual(checkUnusual(input));
  });
});
