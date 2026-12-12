import { describe, expect, it } from 'vitest';
import { classifyAnalysisQuestion, classifySeriesQuestion, type ForecastLedgerEntryV1 } from '@zlens/agent';
import { breakdownWordingProblems } from '@zlens/core';
import { benjaminiHochberg, normalQuantile, scoreAgainstRange, twoSidedNormalP, twoSidedZ } from './stats.js';
import { inferGrain, periodEnd, periodWords, dayOf } from './periods.js';
import {
  buildWhatChanged,
  WHAT_CHANGED_FALSE_ALARM_RATE,
  WHAT_CHANGED_WHEN_TEXT,
  type WatchedAlertV1,
  type WatchedSeriesV1,
} from './what-changed.js';

const NOW = new Date('2026-12-03T15:00:00Z');

/** A deterministic normal sample (Box-Muller over a small LCG). */
function noise(seed: number): () => number {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(next())) * Math.cos(2 * Math.PI * next());
}

/** 36 months, December 2023 to November 2026, a season and noise; `last` replaces November 2026. */
function monthly(seed: number, options: { last?: number; partial?: number; level?: number } = {}): Array<{ period: string; value: number | null }> {
  const draw = noise(seed);
  const level = options.level ?? 15_000;
  const rows: Array<{ period: string; value: number | null }> = [];
  for (let index = 0; index < 36; index += 1) {
    const month = (11 + index) % 12;
    const year = 2023 + Math.floor((11 + index) / 12);
    const period = `${year}-${String(month + 1).padStart(2, '0')}-01`;
    rows.push({ period, value: Math.round(level + 1_000 * Math.sin((2 * Math.PI * month) / 12) + 150 * draw()) });
  }
  if (options.last !== undefined) rows[rows.length - 1]!.value = options.last;
  // December 2026 has only started: three days of a month.
  if (options.partial !== undefined) rows.push({ period: '2026-12-01', value: options.partial });
  return rows;
}

const series = (id: string, label: string, rows: WatchedSeriesV1['rows'], extra: Partial<WatchedSeriesV1> = {}): WatchedSeriesV1 => ({
  id, label, source: { kind: 'certified_query', name: id, path: `blocks/${id}.dql` }, grain: 'month', unit: { kind: 'currency', currency: 'USD' }, rows, ...extra,
});

describe('the arithmetic', () => {
  it('turns a range at a level into a score and a two-sided p-value', () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(twoSidedZ(0.99)).toBeCloseTo(2.575829, 5);
    expect(twoSidedZ(0.8)).toBeCloseTo(1.281552, 5);
    expect(twoSidedNormalP(1.959964)).toBeCloseTo(0.05, 5);
    expect(twoSidedNormalP(2.575829)).toBeCloseTo(0.01, 5);
    // A value on the edge of its 99% range scores exactly the range's z.
    expect(scoreAgainstRange(110, { centre: 100, halfWidth: 10, level: 0.99 })).toBeCloseTo(2.575829, 5);
    expect(scoreAgainstRange(100, { centre: 100, halfWidth: 0, level: 0.99 })).toBeUndefined();
  });

  it('corrects with Benjamini-Hochberg, as the pattern scan does', () => {
    const result = benjaminiHochberg([0.001, 0.008, 0.039, 0.041, 0.042, 0.06, 0.074, 0.205], 0.05);
    expect(result.count).toBe(2);
    expect(result.passed).toEqual([true, true, false, false, false, false, false, false]);
    expect(result.qValues[0]).toBeCloseTo(0.008, 6);
  });

  it('reads periods and their grain from the dates themselves', () => {
    expect(inferGrain(['2026-01-01', '2026-02-01', '2026-03-01'].map((day) => dayOf(day)!))).toBe('month');
    expect(inferGrain(['2026-01-01', '2026-04-01', '2026-07-01'].map((day) => dayOf(day)!))).toBe('quarter');
    expect(inferGrain(['2024-01-01', '2025-01-01'].map((day) => dayOf(day)!))).toBe('year');
    expect(inferGrain(['2026-11-02', '2026-11-09'].map((day) => dayOf(day)!))).toBe('week');
    expect(inferGrain(['2026-11-02', '2026-11-03'].map((day) => dayOf(day)!))).toBe('day');
    expect(inferGrain(['2026-11-01', '2026-11-01'].map((day) => dayOf(day)!))).toBeUndefined();
    expect(periodEnd('2026-11-01', 'month')).toBe('2026-12-01');
    expect(periodWords('2026-10-01', 'quarter')).toBe('Q4 2026');
  });
});

describe('what changed since your last visit', () => {
  it('lists a number whose latest complete month is far outside its range, with both label lines and the two follow-ups', () => {
    const result = buildWhatChanged({ series: [series('query:monthly_revenue:revenue', 'Revenue', monthly(7, { last: 9_000 }))], alerts: [], queries: 1, now: NOW, since: '2026-11-20T10:00:00Z' });
    expect(result.watched).toEqual({ total: 1, checked: 1, standOut: 1 });
    expect(result.correction).toEqual({ checks: 1, rate: WHAT_CHANGED_FALSE_ALARM_RATE });
    expect(result.items).toHaveLength(1);
    const [item] = result.items;
    expect(item).toMatchObject({ kind: 'unusual', label: 'Revenue', period: { period: '2026-11-01', label: 'November 2026' }, trust: 'governed' });
    expect(item!.moved).toMatch(/^Revenue in November 2026 was \$9,000, down \d+% from October 2026 \(\$[\d,]+\)\.$/);
    expect(item!.line).toMatchObject({ id: 'unusual_vs_history', words: 'Unusual versus history' });
    expect(item!.line!.sentence).toMatch(/below the range expected from the last \d+ months .*99% range/);
    // The follow-ups open the existing Ask answers: the breakdown and the check against history.
    expect(item!.followUps.map((followUp) => followUp.label)).toEqual(['Why did it change?', 'Is this unusual?']);
    expect(classifyAnalysisQuestion(item!.followUps[0]!.question).kind).toBe('where_changed');
    expect(classifySeriesQuestion(item!.followUps[1]!.question).kind).toBe('unusual');
    // Never a cause, never Certified.
    for (const text of [item!.moved, item!.line!.sentence, result.text.summary]) expect(breakdownWordingProblems(text)).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/Certified/);
    expect(result.text.when).toBe(WHAT_CHANGED_WHEN_TEXT);
    expect(result.text.summary).toBe('Checked 1 number you watch. 1 stands out.');
  });

  it('says exactly that when nothing stands out', () => {
    const result = buildWhatChanged({ series: [series('query:a:revenue', 'Revenue', monthly(7))], alerts: [], queries: 1, now: NOW, since: '2026-12-02T09:00:00Z' });
    expect(result.items).toEqual([]);
    expect(result.stillStanding).toEqual([]);
    expect(result.text.summary).toBe('Checked 1 number you watch. Nothing stands out.');
    expect(result.text.nothing).toBe('Nothing stands out since your last visit on 2 Dec 2026.');
    // A first visit says it once.
    const first = buildWhatChanged({ series: [series('query:a:revenue', 'Revenue', monthly(7))], alerts: [], queries: 1, now: NOW });
    expect(first.text.summary).toBe('Checked 1 number you watch. Nothing stands out.');
    expect(first.text.nothing).toBeUndefined();
  });

  it('never compares the month still running: a low December so far is not a drop', () => {
    const result = buildWhatChanged({ series: [series('query:a:revenue', 'Revenue', monthly(7, { partial: 1_200 }))], alerts: [], queries: 1, now: NOW });
    expect(result.items).toEqual([]);
    expect(result.belowCorrection).toEqual([]);
    expect(result.watched.checked).toBe(1);
    // The check read November, the last complete month.
    const flagged = buildWhatChanged({ series: [series('query:a:revenue', 'Revenue', monthly(7, { last: 9_000, partial: 1_200 }))], alerts: [], queries: 1, now: NOW });
    expect(flagged.items[0]!.period!.label).toBe('November 2026');
    expect(flagged.items[0]!.notes).toContain('December 2026 is not over yet, so it is not compared.');
  });

  it('corrects for the number checked: a value just outside its own 99% range does not stand out among twenty', () => {
    // Find a small miss: outside the 99% range on its own, not far.
    const probe = buildWhatChanged({ series: [series('query:probe:revenue', 'Revenue', monthly(11))], alerts: [], queries: 1, now: NOW });
    expect(probe.items).toEqual([]);
    const base = monthly(11);
    const target = base[base.length - 1]!.value as number;
    let nudged: number | undefined;
    for (let step = 1; step < 400 && nudged === undefined; step += 1) {
      const value = target - step * 10;
      const one = buildWhatChanged({ series: [series('query:probe:revenue', 'Revenue', monthly(11, { last: value }))], alerts: [], queries: 1, now: NOW });
      if (one.items.length) nudged = value;
    }
    expect(nudged).toBeDefined();
    const watched = [
      series('query:probe:revenue', 'Revenue', monthly(11, { last: nudged })),
      series('query:big:orders', 'Orders', monthly(3, { last: 5_000 })),
      ...Array.from({ length: 18 }, (_, index) => series(`query:clean${index}:value`, `Clean ${index}`, monthly(100 + index))),
    ];
    const result = buildWhatChanged({ series: watched, alerts: [], queries: 20, now: NOW, since: '2026-11-25T00:00:00Z' });
    expect(result.correction.checks).toBe(20);
    expect(result.items.map((item) => item.label)).toEqual(['Orders']);
    // "Clean 6" is pure noise that lands outside its own 99% range by chance: the false alarm a scan of
    // many numbers without a correction would list. Corrected, neither it nor the small miss stands out.
    expect(result.belowCorrection).toEqual([
      { label: 'Revenue', period: 'November 2026', kind: 'unusual' },
      { label: 'Clean 6', period: 'November 2026', kind: 'unusual' },
    ]);
    expect(result.text.summary).toBe('Checked 20 numbers you watch. 1 stands out.');
    expect(result.text.correction).toBe('Corrected for the 20 checks made at once: a number stands out only when it is far enough outside its range that, on average, no more than 1 in 100 numbers listed is a false alarm.');
  });

  it('keeps an item it already listed out of the new ones', () => {
    const watched = [series('query:a:revenue', 'Revenue', monthly(7, { last: 9_000 }))];
    const first = buildWhatChanged({ series: watched, alerts: [], queries: 1, now: NOW });
    const again = buildWhatChanged({ series: watched, alerts: [], queries: 1, now: NOW, since: '2026-12-03T09:00:00Z', seenBefore: new Set(first.items.map((item) => item.id)) });
    expect(again.items).toEqual([]);
    expect(again.stillStanding.map((item) => item.id)).toEqual(first.items.map((item) => item.id));
    expect(again.text.nothing).toBe('Nothing new since your last visit on 3 Dec 2026. 1 number still stands out from before.');
  });

  it('says why a number could not be checked', () => {
    const short = series('query:short:revenue', 'Revenue', monthly(7).slice(-10));
    const result = buildWhatChanged({ series: [short], alerts: [], unreadable: [{ label: 'Orders by region', reason: 'The saved query splits its numbers by region.' }], queries: 2, now: NOW });
    expect(result.watched).toMatchObject({ total: 2, checked: 0 });
    expect(result.notChecked.map((entry) => entry.label)).toEqual(['Orders by region', 'Revenue (from query:short:revenue)']);
    expect(result.notChecked[1]!.reason).toMatch(/months/);
  });
});

describe('forecasts whose actual value has arrived', () => {
  const entry = (period: string, low: number, high: number, issuedAt = '2026-10-05T12:00:00Z'): ForecastLedgerEntryV1 => ({
    version: 1, runId: `run-${period}`, step: 1, issuedAt, metric: { ref: 'metric:orders.order_total', label: 'order total' }, grain: 'month', filters: '[]',
    horizon: 1, period, label: periodWords(period, 'month'), lastPeriod: '2026-09-01', value: (low + high) / 2, low, high, rounding: 1_000, level: 0.8, method: 'seasonal_naive', labelLine: 'baseline_forecast',
  });
  const ledgerSeries = (rows: WatchedSeriesV1['rows'], ledger: ForecastLedgerEntryV1[]): WatchedSeriesV1 => ({
    id: 'forecast:metric:orders.order_total|month|[]', label: 'Order total', source: { kind: 'forecast_ledger', metric: 'Order total' }, grain: 'month', rows, ledger,
  });

  it('lists a forecast whose actual landed far outside its stated range, with its own label line and track record', () => {
    const result = buildWhatChanged({ series: [ledgerSeries(monthly(7, { last: 9_000 }), [entry('2026-11-01', 14_000, 16_000)])], alerts: [], queries: 1, now: NOW, since: '2026-11-20T00:00:00Z' });
    const missed = result.items.find((item) => item.kind === 'forecast_missed');
    expect(missed).toBeDefined();
    expect(missed!.moved).toBe('Order total in November 2026 was 9,000, below the range forecast on 5 Oct 2026 (14,000 to 16,000, an 80% range).');
    expect(missed!.line).toMatchObject({ id: 'baseline_forecast', words: 'Baseline forecast only' });
    expect(missed!.notes.join(' ')).toMatch(/Track record: the one month forecast here so far, November 2026, came in outside its range\./);
    expect(JSON.stringify(missed)).not.toMatch(/Certified/);
  });

  it('does not list a forecast that landed inside its range, nor one only just outside it among other checks', () => {
    const inside = buildWhatChanged({ series: [ledgerSeries(monthly(7), [entry('2026-11-01', 10_000, 20_000)])], alerts: [], queries: 1, now: NOW, since: '2026-11-20T00:00:00Z' });
    expect(inside.items.filter((item) => item.kind === 'forecast_missed')).toEqual([]);
    const actual = monthly(7)[35]!.value as number;
    const justOut = buildWhatChanged({ series: [ledgerSeries(monthly(7), [entry('2026-11-01', actual + 10, actual + 2_000)])], alerts: [], queries: 1, now: NOW, since: '2026-11-20T00:00:00Z' });
    expect(justOut.items.filter((item) => item.kind === 'forecast_missed')).toEqual([]);
    expect(justOut.belowCorrection.filter((entry) => entry.kind === 'forecast_missed')).toHaveLength(1);
  });

  it('checks a forecast series only for its forecasts, so a number is never listed twice', () => {
    const result = buildWhatChanged({ series: [ledgerSeries(monthly(7, { last: 9_000 }), [entry('2026-11-01', 14_000, 16_000)])], alerts: [], queries: 1, now: NOW, since: '2026-11-20T00:00:00Z' });
    expect(result.items.map((item) => item.kind)).toEqual(['forecast_missed']);
    expect(result.correction.checks).toBe(1);
  });

  it('scores only the forecasts whose period ended since the last visit', () => {
    const result = buildWhatChanged({ series: [ledgerSeries(monthly(7, { last: 9_000 }), [entry('2026-11-01', 14_000, 16_000)])], alerts: [], queries: 1, now: NOW, since: '2026-12-02T00:00:00Z' });
    expect(result.items.filter((item) => item.kind === 'forecast_missed')).toEqual([]);
  });
});

describe('alerts the person set on App pages', () => {
  const alert = (extra: Partial<WatchedAlertV1>): WatchedAlertV1 => ({
    id: 'alert:commerce:alerts:revenue_low', label: 'Revenue below plan',
    source: { kind: 'app_monitor', appId: 'commerce', appName: 'Commerce', pageId: 'overview', pageTitle: 'Overview', scheduleId: 'alerts', monitorId: 'revenue_low' },
    condition: { kind: 'threshold', op: '<', value: 10_000 }, ...extra,
  });

  it('lists an alert that fired on its scheduled run, first, as the person\'s own rule', () => {
    const result = buildWhatChanged({
      series: [series('query:a:revenue', 'Revenue', monthly(7, { last: 9_000 }))],
      alerts: [alert({ lastRunAt: '2026-12-01T08:00:00Z', firingSince: '2026-12-01T08:00:00Z', message: 'Revenue is $9,186, below $10,000.' })],
      queries: 1, now: NOW, since: '2026-11-30T00:00:00Z',
    });
    expect(result.items.map((item) => item.kind)).toEqual(['alert', 'unusual']);
    expect(result.items[0]).toMatchObject({ trust: 'alert', moved: 'Revenue is $9,186, below $10,000.' });
    expect(result.items[0]!.notes).toEqual(['Alert you set on Commerce · Overview, checked on its scheduled run of 1 Dec 2026.']);
    expect(result.items[0]!.qValue).toBeUndefined();
    expect(result.watched).toMatchObject({ total: 2, checked: 2, standOut: 2 });
    // An alert is a rule, not a test: it is not part of the correction.
    expect(result.correction.checks).toBe(1);
  });

  it('says an alert whose schedule never ran was not checked', () => {
    const result = buildWhatChanged({ series: [], alerts: [alert({})], queries: 0, now: NOW });
    expect(result.watched).toMatchObject({ total: 1, checked: 0, standOut: 0 });
    expect(result.notChecked).toEqual([{ label: 'Revenue below plan', reason: 'Its schedule has not run yet, so the alert has not been checked.' }]);
  });

  it('with nothing watched, says how to watch something', () => {
    const result = buildWhatChanged({ series: [], alerts: [], queries: 0, now: NOW });
    expect(result.text.summary).toMatch(/^Nothing is watched yet\./);
    expect(result.text.nothing).toBeUndefined();
  });
});

describe('the keep-right check (the ZLens app for Snowflake)', () => {
  const held = { name: 'net_sales_by_channel', path: 'blocks/net_sales_by_channel.dql', version: 2, outcome: 'held' as const, detail: 'Column NET_SALES in SALES_LINES is now text', foundAt: '2026-12-02T06:00:00.000Z' };
  const note = { name: 'q3_total', version: 1, outcome: 'note' as const, detail: 'A past period changed since it was approved.', foundAt: '2026-12-02T06:00:00.000Z', oldTotals: { rows: 1204, NET_SALES: 1204330 }, newTotals: { rows: 1230, NET_SALES: 1229880 } };

  it('lists a held answer first, as not certified now, and a past-period note last, as a note; neither asks Ask why', () => {
    const alert: WatchedAlertV1 = { id: 'alert:a', label: 'Revenue below plan', source: { kind: 'app_monitor', appId: 'c', appName: 'Commerce', pageId: 'o', pageTitle: 'Overview', scheduleId: 's', monitorId: 'm' }, condition: { kind: 'threshold', op: '<', value: 10 }, lastRunAt: '2026-12-01T06:00:00.000Z', firingSince: '2026-12-01T06:00:00.000Z', message: 'Revenue below plan is 9, below 10.' };
    const result = buildWhatChanged({ series: [], alerts: [alert], keepRight: [note, held], queries: 0, now: NOW });
    expect(result.items.map((item) => item.kind)).toEqual(['held', 'alert', 'past_changed']);
    expect(result.items[0]).toMatchObject({
      label: 'net_sales_by_channel',
      moved: 'Held: Column NET_SALES in SALES_LINES is now text. Found 2 Dec 2026.',
      trust: 'held',
      source: { kind: 'keep_right', name: 'net_sales_by_channel', path: 'blocks/net_sales_by_channel.dql' },
      followUps: [],
    });
    expect(result.items[2]).toMatchObject({
      moved: 'A past period it reports changed since it was approved: NET_SALES 1,204,330 to 1,229,880; rows 1,204 to 1,230. Found 2 Dec 2026.',
      trust: 'note',
      notes: ['A note for its approver. It is still certified: its logic did not change.'],
      followUps: [],
    });
    expect(result.text.summary).toBe('Checked 1 number you watch. 1 stands out. 1 certified answer is held: its logic broke.');
    // Not numbers watched: the counts are the series and alerts only.
    expect(result.watched).toMatchObject({ total: 1, checked: 1, standOut: 1 });
  });

  it('lists the same hold as still there at the next visit, not as new', () => {
    const first = buildWhatChanged({ series: [], alerts: [], keepRight: [held], queries: 0, now: NOW });
    const next = buildWhatChanged({ series: [], alerts: [], keepRight: [held], seenBefore: new Set(first.items.map((item) => item.id)), since: NOW.toISOString(), queries: 0, now: NOW });
    expect(next.items).toEqual([]);
    expect(next.stillStanding.map((item) => item.kind)).toEqual(['held']);
  });

  it('without the check (every other install) the list is exactly as before', () => {
    const without = buildWhatChanged({ series: [], alerts: [], queries: 0, now: NOW });
    const empty = buildWhatChanged({ series: [], alerts: [], keepRight: [], queries: 0, now: NOW });
    expect(empty).toEqual(without);
    expect(without.text.summary).not.toContain('held');
  });
});
