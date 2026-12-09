#!/usr/bin/env node

/**
 * How often "since when" shows a step in pure noise on a long daily history (B35).
 *
 * A daily history longer than one read is tested on its last 400 days; when they show no shift and the data runs on
 * before them, the whole history is tested again by week. Two looks at one series show a step in pure noise more often
 * than one. This runs seeded series of pure noise (a level, optionally a weekday season, and normal noise; no step)
 * through the whole answer, `runSeriesInvestigation` from the built package with a warehouse that reads the series as
 * a query would (bounded as its reading says, at most 500 rows), and counts how many answers name a step:
 *
 * - "days": the test on the days read found one (the answer main gave, with one test);
 * - "two tests": any answer that names a step, after the days and, when they ran, the weeks.
 *
 * Not part of CI: it runs thousands of answers. Build the package first:
 *
 *   pnpm --filter @zlens/agent build
 *   node packages/dql-agent/scripts/since-when-noise-simulation.mjs [--series 2000] [--seed 1] [--days 1127]
 */

import { buildVocabularyIndex, runSeriesInvestigation } from '../dist/index.js';

const argument = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? Number(process.argv[index + 1]) : fallback;
};
const SERIES = argument('series', 2000);
const SEED = argument('seed', 1);
const DAYS = argument('days', 1127);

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

const END = '2025-06-30';
const day = (at) => new Date(at).toISOString().slice(0, 10);
const START_AT = Date.parse(`${END}T00:00:00Z`) - DAYS * 86_400_000;
const WEEKDAY = [12, -8, 4, 10, -6, 0, -12];
const weekOf = (text) => {
  const date = new Date(`${text}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return day(date.getTime());
};

const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'orders', model: 'sales_lines', label: 'Orders', aggregation: 'sum' }],
  dimensions: [{ name: 'order_date', model: 'sales_lines', dataType: 'date', isTime: true, timeGrains: ['day', 'week', 'month'] }],
});
const ORDERS = 'metric:sales_lines.orders';
const DATE = 'dimension:sales_lines.order_date';
const receipt = () => ({ version: 1, vocabularyFingerprint: 'simulation', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } });
const reading = { version: 1, kind: 'analytics', reading: 'Orders per day.', measures: [{ ref: ORDERS }], groupBy: [{ ref: DATE, role: 'time', grain: 'day' }], display: [], filters: [], expectedShape: 'trend', unresolved: [], provenance: {}, time: { ref: DATE, grain: 'day' } };

/** One series of pure noise through the whole answer. */
async function answer(values) {
  const runtime = {
    read: async () => ({ kind: 'reading', intent: reading, lane: 'governed', text: '', receipt: receipt() }),
    runIntent: async (intent) => {
      const grain = intent.groupBy.find((group) => group.role === 'time')?.grain ?? 'day';
      const window = intent.time?.window;
      const totals = new Map();
      for (const [key, value] of values) {
        if (window && (key < window.start || key >= window.end)) continue;
        const bucket = grain === 'day' ? key : grain === 'week' ? weekOf(key) : `${key.slice(0, 7)}-01`;
        totals.set(bucket, (totals.get(bucket) ?? 0) + value);
      }
      const all = [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ ORDER_DATE: key, VALUE: value }));
      const rows = all.slice(0, 500);
      return {
        kind: 'answered', intent, text: '',
        result: { columns: ['ORDER_DATE', 'VALUE'], rows, rowCount: rows.length, executionTimeMs: 1, ...(all.length > 500 ? { truncated: true } : {}), columnsMeta: [{ name: 'ORDER_DATE', kind: 'date', ref: DATE, grain }, { name: 'VALUE', kind: 'number', ref: ORDERS }] },
        candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] },
        receipt: receipt(),
      };
    },
    vocabulary: () => vocabulary, remainingMs: () => 180_000, onStep: () => {},
  };
  const outcome = await runSeriesInvestigation({ question: 'Since when has the level of orders changed?', request: { kind: 'since_when' }, source: { kind: 'question' }, runtime, now: () => new Date('2026-12-09T12:00:00Z') });
  if (outcome.kind !== 'series') throw new Error(`expected a series answer, got ${outcome.kind}`);
  return outcome.analysis;
}

const per100 = (count) => ((100 * count) / SERIES).toFixed(2);
for (const season of [false, true]) {
  const normal = generator(SEED + (season ? 1_000_003 : 0));
  const counts = { days: 0, weeksRan: 0, weeksFound: 0, twoTests: 0, refused: 0 };
  for (let series = 0; series < SERIES; series += 1) {
    const values = new Map();
    for (let at = START_AT; at < Date.parse(`${END}T00:00:00Z`); at += 86_400_000) {
      const weekday = (new Date(at).getUTCDay() + 6) % 7;
      values.set(day(at), 100 + (season ? WEEKDAY[weekday] : 0) + 10 * normal());
    }
    const analysis = await answer(values);
    if (analysis.refused) counts.refused += 1;
    const step = Boolean(analysis.shift);
    if (step) counts.twoTests += 1;
    if (step && !analysis.longerHistory) counts.days += 1;
    if (analysis.longerHistory?.tested) counts.weeksRan += 1;
    if (step && analysis.longerHistory?.tested) counts.weeksFound += 1;
  }
  console.log(JSON.stringify({
    weekdaySeason: season, series: SERIES, days: DAYS, seed: SEED,
    refused: counts.refused,
    daysTestShowsStepPer100: per100(counts.days),
    weeksTestRan: counts.weeksRan,
    weeksTestShowsStepPer100: per100(counts.weeksFound),
    twoTestsShowStepPer100: per100(counts.twoTests),
  }));
}
