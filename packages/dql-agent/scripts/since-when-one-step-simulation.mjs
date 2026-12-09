#!/usr/bin/env node

/**
 * How often "since when" names one late step twice, drops a real step, or shows a step in pure noise (B39).
 *
 * A step in the last tenth of the days the test reads cannot be placed there, so the strongest break may land at or
 * just before the last position the search may use, and the search after it finds the real step: the answer then
 * names the step as the latest shift and again as "An earlier shift". The since-when answer joins the two
 * (`joinAtLimit`). This runs seeded daily series through the answer's own test, `sinceWhen` from the built package, on
 * the last 400 days, with the join off (the search as forecast and unusual use it) and on (the since-when answer):
 *
 * - one late drop, three sizes and four places in the last tenth: how often the answer names it twice (the latest
 *   shift is the drop and an earlier shift steps the same way within 30 days before it), how often it names any
 *   earlier shift, and how often the latest shift is read more than a week after the drop (a false latest shift from
 *   the days after it, where the earlier sentence then names the drop);
 * - two real drops the same way, the first on or after the last day the test may place a step: how often both are
 *   named;
 * - pure noise: how often any shift, and how often an earlier shift, is named;
 * - one history through the whole answer (`runSeriesInvestigation`), as Ask reads it: what its earlier sentence names.
 *
 * Noise: value = max(0, round(level + sqrt(level) * normal)), normal draws from a seeded generator (mulberry32,
 * Box-Muller), one series per seed, days 2022-05-30 to 2025-06-29.
 *
 * Not part of CI. Build the package first:
 *
 *   pnpm --filter @zlens/agent build
 *   node packages/dql-agent/scripts/since-when-one-step-simulation.mjs [--seeds 300] [--answers 60]
 */

import { buildVocabularyIndex, runSeriesInvestigation } from '../dist/index.js';
import { sinceWhen } from '../dist/research/investigation/series/level-shift.js';

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? Number(process.argv[index + 1]) : fallback;
};
const SEEDS = argument('seeds', 300);
const ANSWERS = argument('answers', 60);

/** A seeded generator (mulberry32) and normal draws from it (Box-Muller). */
function generator(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u = Math.max(next(), Number.EPSILON);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
}

const DAY = 86_400_000;
const START = '2022-05-30';
const END = '2025-06-29';
/** The days the answer's test reads: the last 400. */
const READ_FROM = '2024-05-26';
const day = (at) => new Date(at).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/** One series per seed: a level by day and noise that grows with it, as counts do. */
function series(seed, level) {
  const normal = generator(seed);
  const values = new Map();
  for (let at = Date.parse(`${START}T00:00:00Z`); at <= Date.parse(`${END}T00:00:00Z`); at += DAY) {
    const mean = level(day(at));
    values.set(day(at), Math.max(0, Math.round(mean + Math.sqrt(mean) * normal())));
  }
  return values;
}

/** The answer's own test on the last 400 days (or from `from`): the latest shift and the one its earlier sentence names. */
function tested(values, joinAtLimit, from = READ_FROM) {
  const points = [...values].filter(([period]) => period >= from).map(([period, value]) => ({ period, value }));
  const result = sinceWhen({ points, grain: 'day', label: 'Orders' }, { joinAtLimit });
  if (result.status !== 'checked') return { refused: true };
  const shifts = result.shifts;
  const latest = shifts[shifts.length - 1];
  const earlier = shifts.length > 1 ? shifts[shifts.length - 2] : undefined;
  return { latest, earlier, text: result.text };
}

const sign = (shift) => Math.sign(shift.size);
const percent = (count, total) => `${((100 * count) / total).toFixed(1)}%`;
const seedsFor = (offset) => Array.from({ length: SEEDS }, (_, index) => 1 + offset + index);

function table(title, header, rows) {
  console.log(`\n### ${title}\n`);
  console.log(`| ${header.join(' | ')} |`);
  console.log(`|${header.map(() => '---').join('|')}|`);
  for (const row of rows) console.log(`| ${row.join(' | ')} |`);
}

// 1. One late drop from 60, three sizes, four places in the last tenth (the last day the test may place a step is
// 2025-05-21).
{
  const rows = [];
  for (const to of [45, 40, 31]) {
    for (const drop of ['2025-05-24', '2025-05-29', '2025-06-05', '2025-06-12']) {
      const counts = { off: { named: 0, twice: 0, anyEarlier: 0, lateLatest: 0 }, on: { named: 0, twice: 0, anyEarlier: 0, lateLatest: 0 } };
      for (const seed of seedsFor(0)) {
        const values = series(seed, (at) => (at >= drop ? to : 60));
        for (const option of ['off', 'on']) {
          const { latest, earlier } = tested(values, option === 'on');
          const count = counts[option];
          if (!latest) continue;
          if (sign(latest) < 0 && Math.abs(daysBetween(drop, latest.period)) <= 7) count.named += 1;
          if (daysBetween(drop, latest.period) > 7) count.lateLatest += 1;
          if (!earlier) continue;
          count.anyEarlier += 1;
          // Named twice: the latest shift is the drop (not a shift read from the days after it), and an earlier one
          // steps the same way within 30 days before it.
          if (daysBetween(drop, latest.period) <= 7 && sign(earlier) === sign(latest) && daysBetween(earlier.period, latest.period) <= 30) count.twice += 1;
        }
      }
      rows.push([`60 to ${to} from ${drop}`,
        `${percent(counts.off.twice, SEEDS)} / ${percent(counts.on.twice, SEEDS)}`,
        `${percent(counts.off.anyEarlier, SEEDS)} / ${percent(counts.on.anyEarlier, SEEDS)}`,
        `${percent(counts.off.named, SEEDS)} / ${percent(counts.on.named, SEEDS)}`,
        `${percent(counts.off.lateLatest, SEEDS)} / ${percent(counts.on.lateLatest, SEEDS)}`]);
    }
  }
  table(`One late drop, ${SEEDS} seeds each (join off / on)`, ['History', 'Drop named twice', 'Any earlier shift', 'Latest is the drop (within 7 days)', 'Latest more than 7 days after the drop'], rows);
}

// 2. Two real drops the same way, the first on or after the last day the test may place a step.
{
  const rows = [];
  for (const [first, second, size] of [['2025-05-21', '2025-06-12', 15], ['2025-05-21', '2025-06-12', 10], ['2025-05-24', '2025-06-14', 15], ['2025-05-28', '2025-06-16', 15], ['2025-05-28', '2025-06-16', 10]]) {
    const counts = { off: 0, on: 0 };
    for (const seed of seedsFor(10_000)) {
      const values = series(seed, (at) => (at >= second ? 60 - 2 * size : at >= first ? 60 - size : 60));
      for (const option of ['off', 'on']) {
        const { latest, earlier } = tested(values, option === 'on');
        if (!latest || !earlier || sign(latest) > 0 || sign(earlier) > 0) continue;
        const latestOnSecond = Math.abs(daysBetween(second, latest.period)) <= 5;
        // A first step after the last day the test may place one can be dated on that day: up to 10 days early.
        const earlierOnFirst = daysBetween(earlier.period, first) >= -3 && daysBetween(earlier.period, first) <= 10;
        if (latestOnSecond && earlierOnFirst) counts[option] += 1;
      }
    }
    rows.push([`60, ${60 - size} from ${first}, ${60 - 2 * size} from ${second}`, `${percent(counts.off, SEEDS)} / ${percent(counts.on, SEEDS)}`]);
  }
  table(`Two real drops, ${SEEDS} seeds each (join off / on)`, ['History', 'Both named'], rows);
}

// 3. Pure noise: the last 400 days, and shorter histories, where a step in noise is less rare.
{
  const rows = [];
  for (const [level, from, days] of [[11, READ_FROM, 400], [60, READ_FROM, 400], [60, '2025-03-02', 120], [60, '2025-05-01', 60]]) {
    const counts = { off: { any: 0, earlier: 0 }, on: { any: 0, earlier: 0 } };
    const total = 4 * SEEDS;
    for (const seed of Array.from({ length: total }, (_, index) => 20_001 + index)) {
      const values = series(seed, () => level);
      for (const option of ['off', 'on']) {
        const { latest, earlier } = tested(values, option === 'on', from);
        if (latest) counts[option].any += 1;
        if (earlier) counts[option].earlier += 1;
      }
    }
    rows.push([`flat at ${level}, last ${days} days, ${total} seeds`, `${percent(counts.off.any, total)} / ${percent(counts.on.any, total)}`, `${percent(counts.off.earlier, total)} / ${percent(counts.on.earlier, total)}`]);
  }
  table('Pure noise (join off / on)', ['History', 'Any shift named', 'An earlier shift named'], rows);
}

// 4. One history through the whole answer, as Ask reads it (the join as the built package has it).
{
  const vocabulary = buildVocabularyIndex({
    metrics: [{ name: 'orders', model: 'sales_lines', label: 'Orders', aggregation: 'count_distinct' }],
    dimensions: [{ name: 'order_date', model: 'sales_lines', dataType: 'date', isTime: true, timeGrains: ['day', 'week', 'month'] }],
  });
  const ORDERS = 'metric:sales_lines.orders';
  const DATE = 'dimension:sales_lines.order_date';
  const receipt = () => ({ version: 1, vocabularyFingerprint: 'simulation', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } });
  const reading = { version: 1, kind: 'analytics', reading: 'Orders per day.', measures: [{ ref: ORDERS }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day' } };
  const answer = async (values) => {
    const runtime = {
      read: async () => ({ kind: 'reading', intent: reading, lane: 'ai', text: '', receipt: receipt() }),
      runIntent: async (intent) => {
        const grain = intent.groupBy.find((group) => group.role === 'time')?.grain ?? 'day';
        const window = intent.time?.window;
        const totals = new Map();
        for (const [key, value] of values) {
          if (window && (key < window.start || key >= window.end)) continue;
          const bucket = grain === 'day' ? key : `${key.slice(0, 7)}-01`;
          totals.set(bucket, (totals.get(bucket) ?? 0) + value);
        }
        const all = [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ ORDER_DATE: key, VALUE: value }));
        const rows = all.slice(0, 500);
        return {
          kind: 'answered', intent, text: '',
          result: { columns: ['ORDER_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1, ...(all.length > 500 ? { truncated: true } : {}), columnsMeta: [{ name: 'ORDER_DATE', kind: 'date', ref: DATE, grain }, { name: 'VALUE', kind: 'number', ref: ORDERS }] },
          candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] },
          receipt: receipt(),
        };
      },
      vocabulary: () => vocabulary, remainingMs: () => 180_000, onStep: () => {},
    };
    const outcome = await runSeriesInvestigation({ question: 'Since when have orders been lower?', request: { kind: 'since_when' }, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-09T12:00:00Z') });
    if (outcome.kind !== 'series') throw new Error(`expected a series answer, got ${outcome.kind}`);
    return outcome.analysis.text;
  };
  const earlierSaid = new Map();
  const earlierOff = new Map();
  let agrees = 0;
  for (const seed of Array.from({ length: ANSWERS }, (_, index) => 1 + index)) {
    const values = series(seed, (at) => (at >= '2025-05-29' ? 31 : at >= '2024-06-29' ? 60 : 11));
    const text = await answer(values);
    const said = /An earlier shift stood out around (\S+)\./.exec(text)?.[1] ?? 'none';
    earlierSaid.set(said, (earlierSaid.get(said) ?? 0) + 1);
    const off = tested(values, false).earlier?.period ?? 'none';
    earlierOff.set(off, (earlierOff.get(off) ?? 0) + 1);
    if (text === tested(values, true).text) agrees += 1;
  }
  const said = [...new Set([...earlierSaid.keys(), ...earlierOff.keys()])].sort();
  table(`11 a day, 60 from 2024-06-29, 31 from 2025-05-29: the whole answer, ${ANSWERS} seeds (join off / as built)`, ['Earlier sentence names', 'Answers'],
    said.map((day) => [day, `${earlierOff.get(day) ?? 0} / ${earlierSaid.get(day) ?? 0}`]));
  console.log(`\nThe whole answer says what the test on the last 400 days with the join on says in ${agrees} of ${ANSWERS}.`);
}
