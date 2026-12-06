import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { dayWords, readerTimeZone, signedFindingLine } from './breakdown-answer.js';
import { runInvestigation } from './loop.js';
import type { InvestigationReportV1, InvestigationRuntime } from './types.js';

/**
 * APPROVALS (Snowflake test 1, B4 and B5).
 * - B4: a recipe approved at 18:03 on 5 Dec in Chicago read "6 Dec 2026": the date was the UTC one.
 * - B5: a breakdown recipe approved for CANCELLED, a column read with SQL the AI wrote, was not used by the next
 *   answer: on that lane the breakdown pooled every column of the table and never asked for the recipe.
 */
const AT = '2026-12-06T00:03:00.000Z'; // 18:03 on 5 Dec 2026 in Chicago, 09:03 on 6 Dec in Tokyo

describe('B4: dates are on the reader\'s calendar', () => {
  it('"5 Dec 2026" in Chicago and "6 Dec 2026" in Tokyo for the same moment', () => {
    expect(dayWords(AT, 'America/Chicago')).toBe('5 Dec 2026');
    expect(dayWords(AT, 'Asia/Tokyo')).toBe('6 Dec 2026');
    expect(signedFindingLine({ by: 'DATA_LEAD', at: AT, reason: 'Storms in the Midwest.', figuresMatch: true }, 'America/Chicago'))
      .toBe('Reason added by DATA_LEAD, 5 Dec 2026: “Storms in the Midwest.”');
  });

  it('a zone is used only when it is a real one; otherwise the host\'s own', () => {
    expect(readerTimeZone('America/Chicago')).toBe('America/Chicago');
    for (const value of ['Mars/Olympus', '', '   ', 42, undefined, 'x'.repeat(80)]) expect(readerTimeZone(value)).toBeUndefined();
    const host = new Date(AT).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    expect(dayWords(AT, 'Mars/Olympus')).toBe(host);
    expect(dayWords(AT)).toBe(host);
  });
});

const RELATION = 'main.flights';
const COLUMN = (name: string) => `column:${RELATION}.${name}`;
const CANCELLED = COLUMN('cancelled');
const DATE = COLUMN('fl_date');
const FIELDS = ['cancellation_code', 'origin_state', 'dest_state'] as const;
type Field = (typeof FIELDS)[number];
const MEMBERS: Record<Field, [string, string]> = { cancellation_code: ['A', 'B'], origin_state: ['TX', 'CA'], dest_state: ['NY', 'FL'] };
const vocabulary = buildVocabularyIndex({
  relations: [{ schema: 'main', name: 'flights', columns: [
    { name: 'fl_date', dataType: 'date' }, { name: 'cancelled', dataType: 'integer' },
    ...FIELDS.map((name) => ({ name, dataType: 'varchar' })),
  ] }],
});
type Row = Record<Field, string> & { month: string; cancelled: number };

/** 10 a cell a month, except December 2022 in code A: 60. */
function flights(): Row[] {
  const out: Row[] = [];
  for (const month of ['2021-11-01', '2021-12-01', '2022-11-01', '2022-12-01']) {
    for (const code of MEMBERS.cancellation_code) for (const origin of MEMBERS.origin_state) for (const dest of MEMBERS.dest_state) {
      out.push({ month, cancellation_code: code, origin_state: origin, dest_state: dest, cancelled: month === '2022-12-01' && code === 'A' ? 60 : 10 });
    }
  }
  return out;
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);
const fieldOf = (ref: string) => FIELDS.find((field) => COLUMN(field) === ref);

/** SQL the AI wrote over the table: the reading's filters, groups and window. */
function aiSql(data: Row[], intent: AnalyticalIntentV1): PipelineOutcome {
  const window = intent.time?.window;
  let kept = data.filter((row) => !window || (row.month >= window.start && row.month < window.end));
  for (const filter of intent.filters) {
    const field = fieldOf(filter.ref);
    if (field && filter.op === 'eq') kept = kept.filter((row) => row[field] === filter.values[0]);
  }
  const columnOf = (group: AnalyticalIntentV1['groupBy'][number]) => (group.role === 'time' ? `fl_date_${group.grain}` : fieldOf(group.ref)!);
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
        ...intent.groupBy.map((group) => (group.role === 'time' ? { name: columnOf(group), kind: 'date' as const, ref: DATE } : { name: columnOf(group), kind: 'text' as const, ref: group.ref })),
        { name: 'value', kind: 'number' as const, ref: CANCELLED },
      ] as never,
    },
    candidate: { tier: 'exploratory', trust: 'review_required', sql: 'SELECT 1', proof: [], relations: [RELATION] } as never,
    receipt: receipt(),
  } as PipelineOutcome;
}

const december = {
  version: 1, kind: 'analytics', reading: 'Cancelled in December 2022.', measures: [{ ref: CANCELLED, aggregation: 'sum' }], groupBy: [], display: [], filters: [], expectedShape: 'scalar', unresolved: [], provenance: {},
  time: { ref: DATE, grain: 'month', window: { start: '2022-12-01', end: '2023-01-01' } },
} as AnalyticalIntentV1;

async function investigate(approved?: string[]): Promise<{ report: InvestigationReportV1; asked: string[] }> {
  const data = flights();
  const asked: string[] = [];
  const runtime: InvestigationRuntime = {
    read: async () => { throw new Error('an investigation started from an answer must not read the question again'); },
    runIntent: async (intent) => aiSql(data, intent),
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: () => undefined,
    advancedAnalytics: true,
    // The host's approved recipe, asked for by the metric's own ref.
    ...(approved ? { approvedDimensionRefs: (metricRef: string) => { asked.push(metricRef); return metricRef === CANCELLED ? approved : undefined; } } : {}),
  };
  const outcome = await runInvestigation({ question: 'Why did cancellations spike in December 2022?', source: { kind: 'run', runId: 'run-1', intent: december }, runtime, now: () => new Date('2023-01-12T12:00:00Z') });
  if (outcome.kind !== 'report') throw new Error(`expected a report, got ${outcome.kind}`);
  return { report: outcome.report, asked };
}

const topLevel = (report: InvestigationReportV1) => [...new Set((report.breakdowns ?? []).filter((entry) => !entry.within).map((entry) => entry.dimension.ref))].sort();

describe('B5: an approved recipe is used on a metric read from the tables', () => {
  it('without a recipe, the change is broken down by the table\'s columns', async () => {
    const { report } = await investigate();
    expect(report.frame.lane).toBe('ai');
    expect(topLevel(report)).toEqual(FIELDS.map(COLUMN).sort());
  });

  it('with a recipe of Cancellation code alone, the next answer breaks the change down by it and nothing else', async () => {
    const { report, asked } = await investigate([COLUMN('cancellation_code')]);
    expect(asked).toContain(CANCELLED);
    expect(topLevel(report)).toEqual([COLUMN('cancellation_code')]);
    // Nor inside its top member: the recipe names no other dimension.
    expect((report.breakdowns ?? []).every((entry) => entry.dimension.ref === COLUMN('cancellation_code'))).toBe(true);
  });
});
