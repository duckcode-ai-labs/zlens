import { describe, expect, it } from 'vitest';
import type { AnalyticalIntentV1 } from '../../ask-pipeline/intent.js';
import type { AskStoryStepV1, PipelineOutcome, PipelineReceipt } from '../../ask-pipeline/outcomes.js';
import { buildVocabularyIndex } from '../../ask-pipeline/vocabulary.js';
import { patternAnswerText, runPatternInvestigation } from './pattern-answer.js';
import { patternWordingProblems } from './patterns/wording.js';
import type { InvestigationRuntime } from './types.js';

const CUSTOMERS = 'metric:customers.customers';
const CHURNED = 'dimension:customers.is_churned';
const vocabulary = buildVocabularyIndex({
  metrics: [{ name: 'customers', model: 'customers', label: 'Customers', aggregation: 'count' }],
  dimensions: [
    { name: 'plan', model: 'customers', label: 'Billing plan', dataType: 'string' },
    { name: 'region', model: 'customers', label: 'Region', dataType: 'string' },
    { name: 'channel', model: 'customers', label: 'Channel', dataType: 'string' },
    { name: 'is_churned', model: 'customers', label: 'Is churned', dataType: 'boolean' },
  ],
});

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
type Row = { plan: string; region: string; channel: string; is_churned: boolean };
/** Customers with a churn chance of `base`, times `monthly` on the monthly plan. */
function customers(count: number, seed: number, base: number, monthly: number): Row[] {
  const next = random(seed);
  const pick = <T,>(values: T[]) => values[Math.floor(next() * values.length)]!;
  return Array.from({ length: count }, () => {
    const plan = pick(['monthly', 'annual']);
    return { plan, region: pick(['EMEA', 'NA', 'APAC']), channel: pick(['web', 'store']), is_churned: next() < base * (plan === 'monthly' ? monthly : 1) };
  });
}

const receipt = (): PipelineReceipt => ({ version: 1, vocabularyFingerprint: 'test', dispatches: [], candidates: [], refusals: [], tiers: [], timings: {}, warehouse: { attempts: 1, failures: 0 } } as PipelineReceipt);
const field = (ref: string) => ref.split('.').pop() as keyof Row;

/** What the pipeline would return for a pattern reading: rows and events by the grouped fields, filters kept. */
function answer(intent: AnalyticalIntentV1, data: Row[], tier: string): PipelineOutcome {
  const kept = data.filter((row) => intent.filters.every((filter) => {
    const value = row[field(filter.ref)];
    if (filter.op === 'in') return filter.values.map(String).includes(String(value));
    if (filter.op === 'eq') return String(filter.values[0]) === String(value);
    if (filter.op === 'is_true') return value === true;
    return true;
  }));
  const groups = new Map<string, { key: Record<string, unknown>; rows: number; events: number }>();
  for (const row of kept) {
    const key = Object.fromEntries(intent.groupBy.map((group) => [field(group.ref), row[field(group.ref)]]));
    const id = JSON.stringify(key);
    const cell = groups.get(id) ?? { key, rows: 0, events: 0 };
    cell.rows += 1;
    const events = intent.measures.find((measure) => measure.alias === 'events');
    if (events?.scope?.every((scope) => scope.op === 'is_true' && row[field(scope.ref)] === true)) cell.events += 1;
    groups.set(id, cell);
  }
  const dims = intent.groupBy.map((group) => field(group.ref) as string);
  const rows = [...groups.values()].map((cell) => ({ ...cell.key, rows: cell.rows, events: cell.events }));
  return {
    kind: 'answered', intent, text: '',
    result: {
      columns: [...dims, 'rows', 'events'], rows, rowCount: rows.length, executionTimeMs: 1,
      columnsMeta: [...intent.groupBy.map((group) => ({ name: field(group.ref) as string, kind: 'text' as const, ref: group.ref })), { name: 'rows', kind: 'number' as const }, { name: 'events', kind: 'number' as const }],
    },
    candidate: { tier, trust: tier === 'exploratory' ? 'review_required' : 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
    receipt: receipt(),
  };
}

const churnReading = {
  version: 1, kind: 'analytics', reading: 'Customers, marked by churn.',
  measures: [{ ref: CUSTOMERS }], groupBy: [], display: [], filters: [{ ref: CHURNED, op: 'is_true', values: [], source: 'question' }],
  expectedShape: 'scalar', unresolved: [], provenance: {},
} as unknown as AnalyticalIntentV1;

async function scan(data: Row[], options: { tier?: string; reading?: AnalyticalIntentV1 } = {}) {
  const steps: AskStoryStepV1[] = [];
  const sent: AnalyticalIntentV1[] = [];
  const runtime: InvestigationRuntime = {
    read: async () => ({ kind: 'reading', intent: options.reading ?? churnReading, lane: 'governed', text: '', receipt: { ...receipt(), dispatches: [{ purpose: 'intent:resolve', ms: 1 }] } as PipelineReceipt }),
    runIntent: async (intent) => { sent.push(intent); return answer(intent, data, options.tier ?? 'semantic'); },
    vocabulary: () => vocabulary,
    remainingMs: () => 180_000,
    onStep: (step) => { steps.push(step); },
  };
  const outcome = await runPatternInvestigation({ question: 'What goes with churn?', source: { kind: 'question' }, runtime });
  if (outcome.kind !== 'pattern') throw new Error(`expected a pattern answer, got ${outcome.kind}`);
  return { ...outcome, steps, sent };
}

describe('"what goes with churn", answered by the pattern scan (wave 3)', () => {
  it('finds the planted segment, says how many it tested and how many stand out, as a pattern, never a cause', async () => {
    const { analysis, receipt: investigation, sent } = await scan(customers(6000, 3, 0.05, 2.5));
    expect(analysis.refused).toBeUndefined();
    expect(analysis.line).toEqual({ id: 'pattern_not_cause', words: 'Pattern, not proven cause', sentence: 'This is a pattern in the data, not proof that one causes the other.' });
    expect(analysis.outcome).toMatchObject({ label: 'churned', rowsLabel: 'customers', kind: 'event' });
    expect(analysis.findings[0]?.words).toMatch(/billing plan is monthly/i);
    expect(analysis.scanned?.tested).toBeGreaterThan(5);
    expect(analysis.scanned?.standOut).toBeGreaterThanOrEqual(1);
    const text = patternAnswerText(analysis);
    expect(text).toMatch(/segments of customers tested/);
    expect(text).toMatch(/stands? out after correcting for the number tested/);
    expect(text).toMatch(/2,932 customers, 374 churned\)/);
    expect(text.endsWith('This is a pattern in the data, not proof that one causes the other.')).toBe(true);
    expect(patternWordingProblems(analysis.text)).toEqual([]);
    expect(analysis.trust).toBe('governed');
    // One AI call: the reading. Every count came through the pipeline, as readings.
    expect(investigation.budget.aiCalls).toBe(1);
    // No reading restricts one measure of two (a semantic layer cannot): the yes-or-no field is grouped and folded.
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.every((intent) => intent.measures.length === 1 && !intent.measures[0]!.scope?.length)).toBe(true);
    expect(sent.every((intent) => intent.groupBy.some((group) => group.ref === CHURNED))).toBe(true);
    expect(investigation.queries.length).toBeGreaterThan(3);
  });

  it('on pure noise, "nothing stands out" is the result, shown as Not in this data, with the number tested', async () => {
    const { analysis } = await scan(customers(6000, 4, 0.05, 1));
    expect(analysis.nothingStandsOut).toBe(true);
    expect(analysis.line).toBeUndefined();
    expect(analysis.refused?.reason).toBe('nothing_stands_out');
    expect(patternAnswerText(analysis)).toMatch(/^Nothing stands out: after correcting for the \d+ segments of customers tested/);
  });

  it('counts from AI-written SQL are AI-generated; nothing is ever certified', async () => {
    const { analysis } = await scan(customers(6000, 3, 0.05, 2.5), { tier: 'exploratory' });
    expect(analysis.trust).toBe('ai_generated');
    expect(JSON.stringify(analysis)).not.toMatch(/"certified"/);
  });

  it('a reading with no rate and no yes-or-no field is Not in this data, saying what it needs', async () => {
    const plain = { ...churnReading, filters: [] } as AnalyticalIntentV1;
    const { analysis } = await scan(customers(1000, 5, 0.05, 1), { reading: plain });
    expect(analysis.refused?.reason).toBe('no_outcome');
    expect(analysis.text).toMatch(/needs a rate of one count over another, or a yes-or-no field that marks the outcome/);
  });
});

describe('"what goes with orders that have a discount": an outcome marked by a condition on a number (D5)', () => {
  const ORDERS = 'metric:sales.orders';
  const DISCOUNT = 'dimension:sales.discount_amount';
  const sales = buildVocabularyIndex({
    metrics: [{ name: 'orders', model: 'sales', label: 'Sales orders', aggregation: 'count' }],
    dimensions: [
      { name: 'territory', model: 'sales', label: 'Territory', dataType: 'string' },
      { name: 'channel', model: 'sales', label: 'Channel', dataType: 'string' },
      { name: 'discount_amount', model: 'sales', label: 'Discount amount', dataType: 'number' },
    ],
  });
  type Order = { territory: string; channel: string; discount_amount: number };
  /** Orders with a discount chance of 10%, five times that in the reseller channel. */
  function orders(count: number, seed: number): Order[] {
    const next = random(seed);
    return Array.from({ length: count }, () => {
      const channel = next() < 0.5 ? 'reseller' : 'online';
      return { territory: ['NA', 'EU', 'APAC'][Math.floor(next() * 3)]!, channel, discount_amount: next() < (channel === 'reseller' ? 0.5 : 0.1) ? 25 : 0 };
    });
  }
  const leaf = (ref: string) => ref.split('.').pop() as keyof Order;
  /** The pipeline: one count by the grouped fields, every filter kept; a measure with a scope is refused, as a semantic layer would. */
  function counted(intent: AnalyticalIntentV1, data: Order[]): PipelineOutcome {
    if (intent.measures.some((measure) => measure.scope?.length)) throw new Error('measure_scope_not_expressible');
    const kept = data.filter((row) => intent.filters.every((filter) => {
      const value = row[leaf(filter.ref)];
      if (filter.op === 'in') return filter.values.map(String).includes(String(value));
      if (filter.op === 'eq') return String(filter.values[0]) === String(value);
      if (filter.op === 'gt') return Number(value) > Number(filter.values[0]);
      return true;
    }));
    const groups = new Map<string, Record<string, unknown>>();
    for (const row of kept) {
      const key = Object.fromEntries(intent.groupBy.map((group) => [leaf(group.ref), row[leaf(group.ref)]]));
      const cell = groups.get(JSON.stringify(key)) ?? { ...key, rows: 0 };
      cell.rows = (cell.rows as number) + 1;
      groups.set(JSON.stringify(key), cell);
    }
    const dims = intent.groupBy.map((group) => leaf(group.ref) as string);
    const rows = [...groups.values()];
    return {
      kind: 'answered', intent, text: '',
      result: { columns: [...dims, 'rows'], rows, rowCount: rows.length, executionTimeMs: 1, columnsMeta: [...intent.groupBy.map((group) => ({ name: leaf(group.ref) as string, kind: 'text' as const, ref: group.ref })), { name: 'rows', kind: 'number' as const }] },
      candidate: { tier: 'semantic', trust: 'governed', sql: 'SELECT 1', proof: [] } as unknown as Extract<PipelineOutcome, { kind: 'answered' }>['candidate'],
      receipt: receipt(),
    };
  }
  const discountReading = {
    version: 1, kind: 'analytics', reading: 'Which segments of sales orders have a different rate of having a discount, counting orders whose lines carry a discount amount above zero.',
    measures: [{ ref: ORDERS }], groupBy: [], display: [], filters: [{ ref: DISCOUNT, op: 'gt', values: [0], source: 'question' }],
    expectedShape: 'scalar', unresolved: [], provenance: {},
  } as unknown as AnalyticalIntentV1;

  it('reads every segment twice, all orders and those that meet the condition, on governed definitions, and finds the planted one', async () => {
    const sent: AnalyticalIntentV1[] = [];
    const data = orders(6000, 11);
    const runtime: InvestigationRuntime = {
      read: async () => ({ kind: 'reading', intent: discountReading, lane: 'governed', text: '', receipt: { ...receipt(), dispatches: [{ purpose: 'intent:resolve', ms: 1 }] } as PipelineReceipt }),
      runIntent: async (intent) => { sent.push(intent); return counted(intent, data); },
      vocabulary: () => sales,
      remainingMs: () => 180_000,
      onStep: () => undefined,
    };
    const outcome = await runPatternInvestigation({ question: 'What goes with orders that have a discount?', source: { kind: 'question' }, runtime });
    if (outcome.kind !== 'pattern') throw new Error(`expected a pattern answer, got ${outcome.kind}`);
    const { analysis } = outcome;
    expect(analysis.refused).toBeUndefined();
    expect(analysis.trust).toBe('governed');
    expect(analysis.outcome).toMatchObject({ label: 'discount amount above 0', rowsLabel: 'sales orders', kind: 'event' });
    expect(analysis.findings[0]?.words).toMatch(/channel is reseller/i);
    expect(patternWordingProblems(analysis.text)).toEqual([]);
    // The discount amount is the outcome, never a segment; no reading restricts one measure of two.
    expect(sent.every((intent) => !intent.groupBy.some((group) => group.ref === DISCOUNT))).toBe(true);
    expect(sent.every((intent) => intent.measures.length === 1 && !intent.measures[0]!.scope?.length)).toBe(true);
    expect(sent.filter((intent) => intent.filters.some((filter) => filter.ref === DISCOUNT)).length).toBe(sent.length / 2);
    expect(outcome.receipt.budget.statementsUsed).toBeLessThanOrEqual(20);
  });

  /** Most orders have no discount: 3% online, 20% through resellers. */
  function mostlyZero(count: number, seed: number): Order[] {
    const next = random(seed);
    return Array.from({ length: count }, () => {
      const channel = next() < 0.5 ? 'reseller' : 'online';
      return { territory: ['NA', 'EU', 'APAC'][Math.floor(next() * 3)]!, channel, discount_amount: next() < (channel === 'reseller' ? 0.2 : 0.03) ? 25 : 0 };
    });
  }
  /**
   * The AI lane, as the live re-test ran it: SQL drafted from the reading's words. Words that ask for "orders and those
   * with a discount" get both counts in one statement and no WHERE (the condition read as a second count, so the filter
   * column is read and the filter check passes); words that ask for one count get the reading's filters as a WHERE.
   * `twoCounts` drafts both counts whatever the words say.
   */
  function drafted(intent: AnalyticalIntentV1, data: Order[], twoCounts = false): PipelineOutcome {
    const both = twoCounts || / and those with /.test(intent.reading);
    const filtered = both ? { ...intent, filters: intent.filters.filter((filter) => leaf(filter.ref) !== 'discount_amount') } : intent;
    const all = counted({ ...filtered, filters: filtered.filters }, data);
    if (all.kind !== 'answered' || !both) return all.kind === 'answered' ? { ...all, result: { ...all.result, columns: all.result.columns.map((column) => (column === 'rows' ? 'orders' : column)), rows: all.result.rows.map(({ rows, ...rest }) => ({ ...rest, orders: rows })), columnsMeta: undefined }, candidate: { ...all.candidate, tier: 'exploratory', trust: 'ai_generated' } as typeof all.candidate } : all;
    const some = counted({ ...filtered, filters: [...filtered.filters, { ref: COLUMN_DISCOUNT, op: 'gt', values: [0], source: 'inherited' }] }, data);
    const withDiscount = new Map((some.kind === 'answered' ? some.result.rows : []).map((row) => [JSON.stringify(intent.groupBy.map((group) => row[leaf(group.ref)])), row.rows]));
    const rows = all.result.rows.map(({ rows: total, ...rest }) => ({ ...rest, orders: total, orders_with_discount: withDiscount.get(JSON.stringify(intent.groupBy.map((group) => rest[leaf(group.ref)]))) ?? 0 }));
    return { ...all, result: { columns: [...intent.groupBy.map((group) => leaf(group.ref) as string), 'orders', 'orders_with_discount'], rows, rowCount: rows.length, executionTimeMs: 1 }, candidate: { ...all.candidate, tier: 'exploratory', trust: 'ai_generated' } as typeof all.candidate };
  }
  /** The AI lane reads the metric's table: its columns are the segments, and the discount is a column too (a fact, live). */
  const COLUMN_DISCOUNT = 'column:erp.sales.discount_amount';
  const onTables = buildVocabularyIndex({
    metrics: [{ name: 'orders', model: 'sales', label: 'Sales orders', aggregation: 'count_distinct', physical: { relation: 'erp.sales', column: 'sales_order_id' } }],
    relations: [{ schema: 'erp', name: 'sales', columns: [
      { name: 'sales_order_id', dataType: 'number' }, { name: 'channel', dataType: 'varchar' }, { name: 'territory', dataType: 'varchar' }, { name: 'discount_amount', dataType: 'number' },
    ] }],
  });
  const aiReading = { ...discountReading, filters: [{ ref: COLUMN_DISCOUNT, op: 'gt', values: [0], source: 'question' }] } as unknown as AnalyticalIntentV1;
  const aiRuntime = (data: Order[], sent: AnalyticalIntentV1[], twoCounts = false): InvestigationRuntime => ({
    read: async () => ({ kind: 'reading', intent: aiReading, lane: 'ai', text: '', receipt: { ...receipt(), dispatches: [{ purpose: 'intent:resolve', ms: 1 }] } as PipelineReceipt }),
    runIntent: async (intent) => { sent.push(intent); return drafted(intent, data, twoCounts); },
    vocabulary: () => onTables,
    remainingMs: () => 180_000,
    onStep: () => undefined,
  });

  it('most orders have no discount: each reading says only what it counts, so the AI\'s SQL applies the condition and the answer never says every order had one', async () => {
    const sent: AnalyticalIntentV1[] = [];
    const data = mostlyZero(6000, 21);
    const discounted = data.filter((row) => row.discount_amount > 0).length;
    const outcome = await runPatternInvestigation({ question: 'What goes with orders that have a discount?', source: { kind: 'question' }, runtime: aiRuntime(data, sent) });
    if (outcome.kind !== 'pattern') throw new Error(`expected a pattern answer, got ${outcome.kind}`);
    const { analysis } = outcome;
    expect(analysis.refused).toBeUndefined();
    expect(analysis.text).not.toMatch(/\(100\.0%\)/);
    expect(analysis.overall).toMatchObject({ rows: 6000, events: discounted });
    expect(analysis.findings[0]?.words).toMatch(/channel is reseller/i);
    // The words each reading is drafted from: all orders, or only the orders that meet the condition.
    const total = sent.filter((intent) => !intent.filters.some((filter) => filter.ref === COLUMN_DISCOUNT));
    const meeting = sent.filter((intent) => intent.filters.some((filter) => filter.ref === COLUMN_DISCOUNT));
    expect(total.length).toBe(meeting.length);
    for (const intent of total) expect(intent.reading).toMatch(/^Count of sales orders( by [^.]+)?\.$/);
    for (const intent of meeting) expect(intent.reading).toMatch(/^Count of sales orders with discount amount above 0( by [^.]+)?\.$/);
  });

  it('a statement that returns a second count is not read as the condition\'s count: no reading, never a figure for every order', async () => {
    const sent: AnalyticalIntentV1[] = [];
    const outcome = await runPatternInvestigation({ question: 'What goes with orders that have a discount?', source: { kind: 'question' }, runtime: aiRuntime(mostlyZero(6000, 21), sent, true) });
    if (outcome.kind !== 'pattern') throw new Error(`expected a pattern answer, got ${outcome.kind}`);
    expect(outcome.analysis.refused).toBeDefined();
    expect(outcome.analysis.text).not.toMatch(/6,000 of 6,000|\(100\.0%\)/);
    expect(outcome.analysis.findings).toEqual([]);
    expect(outcome.analysis.text).toContain('returned more than one count, so it is not known which one is the count asked for');
  });
});
