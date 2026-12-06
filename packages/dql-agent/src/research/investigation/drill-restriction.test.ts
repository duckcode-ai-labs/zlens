import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { memberRestriction } from './driver-stage.js';
import { runInvestigation } from './loop.js';
import type { InvestigationReportV1, InvestigationRuntime } from './types.js';

/**
 * A BREAKDOWN INSIDE ONE MEMBER (Snowflake test 1, B1 and B2). "Why did flight cancellations spike in December 2022?"
 * on raw tables: the change sits in cancellation code A, and Research breaks code A down by the other fields.
 * - B1: on AI-written SQL the drill "Broke A down by AIRLINE CODE" ran without `CANCELLATION_CODE = 'A'`, so its
 *   members added up to the whole change, not code A's. The model is told to apply every restriction the question
 *   states, and the drill's question did not state it.
 * - B2: the drills inside code A that failed were written "Not broken down by ORIGIN STATE: the query failed", two
 *   lines after "By ORIGIN STATE, the change was spread …" about the whole change.
 */
const TIME = 'dimension:flights.flight_date';
const CANCELLED = 'metric:flights.cancelled';
const FIELDS = ['cancellation_code', 'airline_code', 'origin_state'] as const;
type Field = (typeof FIELDS)[number];
const REF = (field: Field) => `dimension:flights.${field}`;
const LABEL: Record<Field, string> = { cancellation_code: 'Cancellation code', airline_code: 'Airline code', origin_state: 'Origin state' };
const MEMBERS: Record<Field, [string, string]> = { cancellation_code: ['A', 'B'], airline_code: ['WN', 'AA'], origin_state: ['TX', 'CA'] };
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'cancelled', model: 'flights', label: 'Cancelled', aggregation: 'sum' }],
  dimensions: [
    { name: 'flight_date', model: 'flights', dataType: 'date', isTime: true, timeGrains: ['day', 'month'] },
    ...FIELDS.map((name) => ({ name, model: 'flights', label: LABEL[name], dataType: 'string' })),
  ],
});
type Row = Record<Field, string> & { month: string; cancelled: number };

/** 50 a cell a month, except December 2022: code A on WN 200, code A on AA 75, code B 45. */
function flights(): Row[] {
  const out: Row[] = [];
  for (const month of ['2021-11-01', '2021-12-01', '2022-11-01', '2022-12-01']) {
    for (const code of MEMBERS.cancellation_code) for (const airline of MEMBERS.airline_code) for (const state of MEMBERS.origin_state) {
      const december = month === '2022-12-01';
      const cancelled = !december ? 50 : code === 'A' ? (airline === 'WN' ? 200 : 75) : 45;
      out.push({ month, cancellation_code: code, airline_code: airline, origin_state: state, cancelled });
    }
  }
  return out;
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);
const fieldOf = (ref: string) => FIELDS.find((field) => REF(field) === ref);

/**
 * SQL THE AI WRITES, as its instructions say: it applies every restriction the QUESTION states. Research's question
 * is the intent's reading; a restriction only in the intent's JSON is the one the model dropped in B1.
 */
function aiSql(data: Row[], intent: AnalyticalIntentV1, fail?: (intent: AnalyticalIntentV1) => boolean): PipelineOutcome {
  if (fail?.(intent)) return { kind: 'failed', stage: 'execute', message: 'SQL compilation error: invalid identifier', text: '', receipt: receipt() } as PipelineOutcome;
  const window = intent.time?.window;
  let kept = data.filter((row) => !window || (row.month >= window.start && row.month < window.end));
  for (const filter of intent.filters) {
    const field = fieldOf(filter.ref);
    if (!field || filter.op !== 'eq') continue;
    if (filter.source === 'inherited' && !intent.reading.includes(memberRestriction(LABEL[field], String(filter.values[0])))) continue;
    kept = kept.filter((row) => row[field] === filter.values[0]);
  }
  const columnOf = (group: AnalyticalIntentV1['groupBy'][number]) => (group.role === 'time' ? `flight_date__${group.grain}` : fieldOf(group.ref)!);
  const groups = new Map<string, { key: Record<string, unknown>; value: number }>();
  for (const row of kept) {
    const key = Object.fromEntries(intent.groupBy.map((group) => [columnOf(group), group.role === 'time' ? row.month : row[fieldOf(group.ref)!]]));
    const id = JSON.stringify(key);
    const entry = groups.get(id) ?? { key, value: 0 };
    entry.value += row.cancelled;
    groups.set(id, entry);
  }
  return {
    kind: 'answered', intent, text: '',
    result: {
      columns: [...intent.groupBy.map(columnOf), 'value'],
      rows: [...groups.values()].map((entry) => ({ ...entry.key, value: entry.value })),
      rowCount: groups.size, executionTimeMs: 1,
      columnsMeta: [
        ...intent.groupBy.map((group) => (group.role === 'time' ? { name: columnOf(group), kind: 'date' as const, ref: TIME } : { name: columnOf(group), kind: 'text' as const, ref: group.ref })),
        { name: 'value', kind: 'number' as const, ref: CANCELLED },
      ] as never,
    },
    candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [] } as never,
    receipt: receipt(),
  } as PipelineOutcome;
}

const december = {
  version: 1, kind: 'analytics', reading: 'Cancelled in December 2022.', measures: [{ ref: CANCELLED }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
  time: { ref: TIME, grain: 'month', window: { start: '2022-12-01', end: '2023-01-01' } },
} as AnalyticalIntentV1;

async function investigate(fail?: (intent: AnalyticalIntentV1) => boolean): Promise<{ report: InvestigationReportV1; intents: AnalyticalIntentV1[] }> {
  const intents: AnalyticalIntentV1[] = [];
  const data = flights();
  const runtime: InvestigationRuntime = {
    read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
    runIntent: async (intent) => { intents.push(intent); return aiSql(data, intent, fail); },
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: () => undefined,
    // The why answers are on in both versions since 4 Dec 2026 (`analysisAnswersEnabled`).
    advancedAnalytics: true,
  };
  const outcome = await runInvestigation({ question: 'Why did flight cancellations spike in December 2022?', source: { kind: 'run', runId: 'run-1', intent: december }, runtime, now: () => new Date('2023-01-12T12:00:00Z') });
  if (outcome.kind !== 'report') throw new Error(`expected a report, got ${outcome.kind}`);
  return { report: outcome.report, intents };
}

const insideCodeA = (intent: AnalyticalIntentV1) => intent.filters.some((filter) => filter.ref === REF('cancellation_code') && filter.values[0] === 'A');

describe('B1: a breakdown inside one member keeps that member on AI-written SQL', () => {
  it('every question asked inside code A states the restriction, so the SQL the AI writes keeps it', async () => {
    const { intents } = await investigate();
    const inside = intents.filter(insideCodeA);
    expect(inside.length).toBeGreaterThan(0);
    for (const intent of inside) expect(intent.reading).toContain("only where Cancellation code is 'A'");
    // Questions about the whole change state no restriction.
    for (const intent of intents.filter((item) => !insideCodeA(item))) expect(intent.reading).not.toMatch(/only where/);
  });

  it("the airlines inside code A add up to code A's change, and the answer says which airline it is", async () => {
    const { report } = await investigate();
    const cell = report.drivers.find((driver) => driver.path.length === 2 && driver.path[0]!.member.label === 'A' && driver.path[1]!.dimension.label === 'Airline code' && driver.path[1]!.member.label === 'WN');
    expect(cell, report.text).toBeDefined();
    // Code A rose 350 (200 to 550); WN inside it rose 300.
    expect(Number(cell!.share)).toBeCloseTo(300 / 350, 9);
    expect(report.text).toContain('Within Cancellation code: A, Airline code: WN accounted for 85.7% of its change');
    expect(report.inconclusive.some((entry) => /add up to/.test(entry.reason))).toBe(false);
  });

  it('a restriction is worded as SQL quotes it', () => {
    expect(memberRestriction('Cancellation code', 'A')).toBe("Cancellation code is 'A'");
    expect(memberRestriction('Carrier', "O'Hare Air")).toBe("Carrier is 'O''Hare Air'");
    expect(memberRestriction('Year', 2022)).toBe('Year is 2022');
  });
});

describe('B2: a breakdown inside one member that failed says which member', () => {
  const stateInsideA = (intent: AnalyticalIntentV1) => insideCodeA(intent) && intent.groupBy.some((group) => group.ref === REF('origin_state'));

  it('"Within Cancellation code: A, not broken down by Origin state", never a plain "Not broken down by Origin state"', async () => {
    const { report } = await investigate(stateInsideA);
    // The whole change was broken down by Origin state ...
    expect(report.ruledOut.map((entry) => entry.dimension.label)).toContain('Origin state');
    expect(report.text).toContain("By Origin state, the change was spread in line with each member's size.");
    // ... and only the breakdown inside code A failed.
    expect(report.text).toContain('Within Cancellation code: A, not broken down by Origin state: the query failed.');
    expect(report.text).not.toMatch(/(^|\. )Not broken down by Origin state/);
    expect(report.notInvestigated).toEqual(expect.arrayContaining([expect.objectContaining({ dimension: expect.objectContaining({ label: 'Origin state' }), reason: 'failed', within: 'Cancellation code: A' })]));
  });
});
