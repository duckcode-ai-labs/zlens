import { describe, expect, it } from 'vitest';
import { extractBlockContract, semanticEquality, semanticOrderItem, type SemanticBlockDeclarationLike } from '../block-contract.js';
import { parseIntent, type AnalyticalIntentV1 } from '../intent.js';
import { buildVocabularyIndex, renderCard } from '../vocabulary.js';
import { entails, prepareCertified } from './certified.js';
import type { PrepareDeps, PreparedBlock } from './types.js';

/**
 * A certified saved query made from a From Metrics answer (a semantic block) has no SQL: its contract is its
 * declaration. Its `dynamic` date inputs set the period a question asks for (C3 of the run on V18 p25), and its
 * `dynamic` row-count input sets a top N (C4). Text inputs keep their saved value, and anything the declaration does
 * not take is a reason it is not the answer.
 */

const dynamic = (name: string, field: string, operator: string, value: unknown) => ({ name, policy: 'dynamic', default: value, binding: { kind: 'semantic_filter', field, operator } });
const QUARTER: SemanticBlockDeclarationLike = {
  metrics: ['total_net_sales'],
  dimensions: [],
  parameters: [dynamic('order_date_gte', 'sales.order_date', 'gte', '2025-01-01'), dynamic('order_date_lt', 'sales.order_date', 'lt', '2025-04-01')],
};
const TOP_STORES: SemanticBlockDeclarationLike = {
  metrics: ['total_net_sales'],
  dimensions: ['sales.store_name'],
  orderBy: ['total_net_sales desc'],
  limit: 5,
  parameters: [
    dynamic('channel', 'sales.channel', 'equals', 'Reseller'),
    dynamic('order_date_gte', 'sales.order_date', 'gte', '2024-01-01'),
    dynamic('order_date_lt', 'sales.order_date', 'lt', '2025-01-01'),
    { name: 'top_n', policy: 'dynamic', default: 5, binding: { kind: 'limit' } },
  ],
};
const asStatic = (declaration: SemanticBlockDeclarationLike): SemanticBlockDeclarationLike => ({ ...declaration, parameters: declaration.parameters!.map((parameter) => ({ ...parameter, policy: 'static' })) });

const QUARTER_REF = 'block:sales.Total net sales';
const STORES_REF = 'block:sales.Top stores';
const NET_SALES = 'metric:sales.total_net_sales';
const MARGIN = 'metric:sales.gross_margin';
const ORDER_DATE = 'dimension:sales.order_date';
const STORE = 'dimension:sales.store_name';
const CHANNEL = 'dimension:sales.channel';

function vocabularyWith(quarter: SemanticBlockDeclarationLike = QUARTER, stores: SemanticBlockDeclarationLike = TOP_STORES) {
  return buildVocabularyIndex({
    metrics: [
      { name: 'total_net_sales', model: 'sales', aggregation: 'sum', sourceId: 'total_net_sales', aggTimeDimension: 'order_date', physical: { relation: 'erp.sales_lines', expr: '(ERP.SALES_LINES.NET_SALES)', aggregate: 'sum' } },
      { name: 'gross_margin', model: 'sales', aggregation: 'sum', sourceId: 'gross_margin', aggTimeDimension: 'order_date' },
    ],
    dimensions: [
      { name: 'order_date', model: 'sales', dataType: 'timestamp', isTime: true, sourceId: 'sales.order_date', physical: { relation: 'erp.sales_lines', column: 'order_date' } },
      { name: 'ship_date', model: 'sales', dataType: 'timestamp', isTime: true, sourceId: 'sales.ship_date', physical: { relation: 'erp.sales_lines', column: 'ship_date' } },
      { name: 'store_name', model: 'sales', dataType: 'string', sourceId: 'sales.store_name', physical: { relation: 'erp.sales_lines', column: 'store_name' } },
      { name: 'channel', model: 'sales', dataType: 'string', sourceId: 'sales.channel', physical: { relation: 'erp.sales_lines', column: 'channel' } },
    ],
    relations: [{ schema: 'erp', name: 'sales_lines', columns: ['net_sales', 'order_date', 'ship_date', 'store_name', 'channel'].map((name) => ({ name })) }],
    blocks: [
      { name: 'Total net sales', domain: 'sales', certified: true, description: 'Total net sales for the first quarter of 2025.', contract: extractBlockContract({ name: 'Total net sales', domain: 'sales', sql: '', semantic: quarter }) },
      { name: 'Top stores', domain: 'sales', certified: true, description: 'Top 5 stores in the Reseller channel by total net sales in 2024.', contract: extractBlockContract({ name: 'Top stores', domain: 'sales', sql: '', semantic: stores }) },
    ],
  });
}

function reading(fields: Partial<AnalyticalIntentV1> & { reading?: string }): AnalyticalIntentV1 {
  const parsed = parseIntent({ version: 1, kind: 'analytics', reading: 'reading', measures: [{ ref: NET_SALES }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'scalar', ...fields });
  if (!parsed.intent) throw new Error(parsed.errors.map((error) => error.message).join('; '));
  return parsed.intent;
}
const window = (start: string, end: string, ref: string | undefined = ORDER_DATE) => ({ time: { ...(ref ? { ref } : {}), window: { start, end } } });
const q1 = (year: number) => window(`${year}-01-01`, `${year}-04-01`);
const reseller = { ref: CHANNEL, op: 'eq' as const, values: ['Reseller'] };
const topStores = (rows: number | undefined, extra: Partial<AnalyticalIntentV1> = {}) => reading({
  expectedShape: 'ranking', groupBy: [{ ref: STORE, role: 'categorical' }], filters: [reseller as AnalyticalIntentV1['filters'][number]],
  ordering: { ref: NET_SALES, direction: 'desc' }, ...(rows !== undefined ? { limit: rows } : {}), ...window('2024-01-01', '2025-01-01'), ...extra,
});

describe('the contract of a semantic block is its declaration', () => {
  it('dynamic date inputs are its period inputs, not a fixed period (C3)', () => {
    const contract = extractBlockContract({ name: 'Total net sales', sql: '', semantic: QUARTER });
    expect(contract.periodInputs).toEqual([{ column: 'order_date', unit: 'day', start: 'order_date_gte', end: 'order_date_lt', where: [], field: 'sales.order_date' }]);
    expect(contract.periods).toBeUndefined();
    expect(contract.measures).toEqual([{ output: 'total_net_sales', declaredMetric: { metric: 'total_net_sales', filter: [] } }]);
    expect(contract.outputs).toEqual(['total_net_sales']);
  });

  it('date inputs with any other policy fix its period', () => {
    const contract = extractBlockContract({ name: 'Total net sales', sql: '', semantic: asStatic(QUARTER) });
    expect(contract.periods).toEqual([{ column: 'order_date', start: '2025-01-01', end: '2025-04-01' }]);
    expect(contract.periodInputs).toBeUndefined();
  });

  it('a dynamic row-count input is its row count; its order, grouping and fixed values are read (C4)', () => {
    const contract = extractBlockContract({ name: 'Top stores', sql: '', semantic: TOP_STORES });
    expect(contract).toMatchObject({ limitParameter: 'top_n', orderBy: [{ column: 'total_net_sales', direction: 'desc' }], groupBy: ['store_name'], outputs: ['store_name', 'total_net_sales'] });
    expect(contract.limit).toBeUndefined();
    expect(contract.staticScope).toEqual([{ column: 'channel', op: 'eq', values: ['Reseller'] }]);
    const fixed = extractBlockContract({ name: 'Top stores', sql: '', semantic: asStatic(TOP_STORES) });
    expect(fixed.limit).toBe(5);
    expect(fixed.limitParameter).toBeUndefined();
  });

  it('a requested field=value is a fixed filter unless an input filters the same field', () => {
    const contract = extractBlockContract({ name: 'q', sql: '', semantic: { ...QUARTER, requestedFilters: ['sales.channel=Online', 'sales.order_date gte 2020-01-01', 'sales.order_date=2020-01-01'] } });
    expect(contract.semantic?.filters.filter((filter) => !filter.period)).toEqual([{ field: 'sales.channel', operator: 'equals', values: ['Online'] }]);
  });

  it('reads a requested filter and an order item as before: field=value, name [asc|desc]', () => {
    expect(semanticEquality(' sales.channel = Reseller ')).toEqual({ field: 'sales.channel', value: 'Reseller' });
    expect(semanticEquality('sales.region=North=East')).toEqual({ field: 'sales.region', value: 'North=East' });
    for (const text of ['sales.amount>=10', 'sales.amount!=10', 'sales.amount<=10', '=Reseller', 'sales.channel=', 'sales.channel=a\nb', 'no equality']) expect(semanticEquality(text)).toBeUndefined();
    expect(semanticOrderItem('total_net_sales desc')).toEqual({ name: 'total_net_sales', direction: 'desc' });
    expect(semanticOrderItem(' total_net_sales  ASC ')).toEqual({ name: 'total_net_sales', direction: 'asc' });
    expect(semanticOrderItem('total_net_sales')).toEqual({ name: 'total_net_sales', direction: 'asc' });
    expect(semanticOrderItem('a desc desc')).toEqual({ name: 'a desc', direction: 'desc' });
    expect(semanticOrderItem('total\tdesc')).toEqual({ name: 'total', direction: 'desc' });
    expect(semanticOrderItem('desc')).toEqual({ name: 'desc', direction: 'asc' });
    expect(semanticOrderItem('namedesc')).toEqual({ name: 'namedesc', direction: 'asc' });
    expect(semanticOrderItem('a\nb desc')).toBeUndefined();
    expect(semanticOrderItem('   ')).toBeUndefined();
  });

  // The two regular expressions these replace took seconds on such texts (code scanning: polynomial backtracking).
  it('reads a long adversarial declaration in one pass', () => {
    const spaces = ' \t'.repeat(100_000);
    const started = performance.now();
    expect(semanticEquality(`a${spaces}x`)).toBeUndefined();
    expect(semanticEquality(`a${spaces}!${spaces}x`)).toBeUndefined();
    expect(semanticEquality(`a${spaces}=${spaces}b${spaces}!`)).toEqual({ field: 'a', value: `b${spaces}!` });
    expect(semanticOrderItem(`a${spaces}b${spaces}\u2028${spaces}c`)).toBeUndefined();
    expect(semanticOrderItem(`a${spaces}desc`)).toEqual({ name: 'a', direction: 'desc' });
    const contract = extractBlockContract({ name: 'long', sql: '', semantic: { metrics: ['m'], orderBy: [`m${spaces}x`, `m${spaces}desc`], requestedFilters: [`f${spaces}x`, `f${spaces}=${spaces}v`] } });
    expect(contract.semantic?.orderBy).toHaveLength(2);
    expect(contract.semantic?.filters).toEqual([{ field: 'f', operator: 'equals', values: ['v'] }]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('its card says its period and rows are set by inputs, so a reading may name it for another period', () => {
    const vocabulary = vocabularyWith();
    expect(renderCard(vocabulary.get(STORES_REF)!)).toMatch(/period set by inputs: order_date from order_date_gte up to order_date_lt \(excluded\); rows set by input top_n/);
  });
});

describe('a reading is matched with a semantic block by what it declares', () => {
  const vocabulary = vocabularyWith();
  const quarter = vocabulary.get(QUARTER_REF)!;
  const stores = vocabulary.get(STORES_REF)!;

  it('C3: net sales for the first quarter of 2024 sets its two date inputs', () => {
    const verdict = entails(quarter, reading(q1(2024)), vocabulary);
    expect(verdict).toMatchObject({ ok: true, missing: [], inputWindow: { column: 'order_date', values: { order_date_gte: '2024-01-01', order_date_lt: '2024-04-01' } } });
  });

  it('a reading with no time axis of its own is on the metric\'s time dimension; a reading on another date is not', () => {
    expect(entails(quarter, reading(window('2024-01-01', '2025-01-01', undefined)), vocabulary).ok).toBe(true);
    const shipped = entails(quarter, reading(window('2024-01-01', '2025-01-01', 'dimension:sales.ship_date')), vocabulary);
    expect(shipped.ok).toBe(false);
    expect(shipped.missing.join(' ')).toMatch(/no period on ship_date/);
  });

  it('a reading over the table column its time dimension reads is the same period field', () => {
    expect(entails(quarter, reading(window('2024-01-01', '2024-04-01', 'column:erp.sales_lines.order_date')), vocabulary).ok).toBe(true);
  });

  it('C4: a top 3 of its stores sets its row count; its own top 5 too', () => {
    const three = entails(stores, topStores(3), vocabulary);
    expect(three.ok, three.missing.join('; ')).toBe(true);
    expect(three.caveats.join(' ')).toMatch(/row count is its top_n input, set to 3/);
    expect(entails(stores, topStores(5), vocabulary).ok).toBe(true);
  });

  it('the reading that names it may ask for another period and row count', () => {
    const named = reading({ measures: [{ ref: STORES_REF }], limit: 3, expectedShape: 'ranking', ...window('2024-01-01', '2025-01-01') });
    expect(entails(stores, named, vocabulary)).toMatchObject({ ok: true, inputWindow: { values: { order_date_gte: '2024-01-01', order_date_lt: '2025-01-01' } } });
  });

  const refused: Array<[string, () => { block: typeof quarter; intent: AnalyticalIntentV1 }, RegExp]> = [
    ['another metric', () => ({ block: quarter, intent: reading({ measures: [{ ref: MARGIN }], ...q1(2024) }) }), /gross_margin is not what the saved query computes/],
    ['a breakdown it does not return', () => ({ block: quarter, intent: reading({ groupBy: [{ ref: STORE, role: 'categorical' }], ...q1(2024) }) }), /does not break its answer down by store_name/],
    ['a filter it does not take', () => ({ block: quarter, intent: reading({ filters: [{ ref: STORE, op: 'eq', values: ['Westside Plaza'], source: 'question' } as AnalyticalIntentV1['filters'][number]], ...q1(2024) }) }), /does not filter on store_name/],
    ['no period, when its own is a period', () => ({ block: quarter, intent: reading({}) }), /counts only the period order_date from order_date_gte up to order_date_lt, and the question asks for no period/],
    ['a period that is not whole days', () => ({ block: quarter, intent: reading(window('2024-01-01T08:00:00', '2024-04-01')) }), /cannot hold 2024-01-01T08:00:00 up to 2024-04-01 exactly/],
    ['another channel: a text input keeps its saved value', () => ({ block: stores, intent: topStores(3, { filters: [{ ref: CHANNEL, op: 'eq', values: ['Online'], source: 'question' } as AnalyticalIntentV1['filters'][number]] }) }), /runs with channel = 'Reseller' \(its channel input\) and the question asks for 'Online'/],
    ['no channel asked for', () => ({ block: stores, intent: topStores(3, { filters: [] }) }), /only counts rows where channel = 'Reseller', which the question did not ask for/],
    ['another order', () => ({ block: stores, intent: topStores(3, { ordering: { ref: NET_SALES, direction: 'asc' } }) }), /does not order the way the question asks/],
    ['no number of rows, when it returns its top N', () => ({ block: stores, intent: topStores(undefined) }), /returns only the number of rows its top_n input sets, and the question asks for no number of rows/],
    ['no grouping by store, when it returns stores', () => ({ block: stores, intent: topStores(3, { groupBy: [] }) }), /breaks the answer down by store_name, which the question did not ask for/],
  ];
  for (const [label, make, reason] of refused) {
    it(`is refused for ${label}`, () => {
      const { block, intent } = make();
      const verdict = entails(block, intent, vocabulary);
      expect(verdict.ok).toBe(false);
      expect(verdict.missing.join('; ')).toMatch(reason);
    });
  }

  it('a query fixed to its quarter answers that quarter only', () => {
    const fixed = vocabularyWith(asStatic(QUARTER));
    const block = fixed.get(QUARTER_REF)!;
    expect(entails(block, reading(q1(2025)), fixed)).toMatchObject({ ok: true, fixedWindow: { column: 'order_date', start: '2025-01-01', end: '2025-04-01' } });
    expect(entails(block, reading(q1(2024)), fixed).missing.join(' ')).toMatch(/fixed to order_date from 2025-01-01 up to 2025-04-01 and has no input for another period/);
  });

  it('a query fixed to 5 rows never answers a top 3', () => {
    const fixed = vocabularyWith(QUARTER, { ...TOP_STORES, parameters: TOP_STORES.parameters!.filter((parameter) => parameter.name !== 'top_n') });
    expect(entails(fixed.get(STORES_REF)!, topStores(3), fixed).missing.join(' ')).toMatch(/returns 5 rows; the question asks for 3/);
  });
});

describe('the certified tier runs a semantic block with the values the question sets', () => {
  const vocabulary = vocabularyWith();
  /** The host composes a semantic block with its inputs as values; the inputs it ran with come back as parameters. */
  const host = (ignoreQuestion = false) => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const prepareBlock = (ref: string, context: { parameters?: Record<string, unknown> }): PreparedBlock => {
      calls.push(context.parameters);
      const declaration = ref === QUARTER_REF ? QUARTER : TOP_STORES;
      const given = ignoreQuestion ? {} : context.parameters ?? {};
      const values = Object.fromEntries((declaration.parameters ?? []).map((parameter) => [parameter.name, parameter.name in given ? given[parameter.name] : parameter.default]));
      const sql = ref === QUARTER_REF
        ? `SELECT SUM(net_sales) AS total_net_sales FROM erp.sales_lines WHERE order_date >= '${values.order_date_gte}' AND order_date < '${values.order_date_lt}'`
        : `SELECT store_name, SUM(net_sales) AS total_net_sales FROM erp.sales_lines WHERE channel = '${values.channel}' AND order_date >= '${values.order_date_gte}' AND order_date < '${values.order_date_lt}' GROUP BY 1 ORDER BY 2 DESC LIMIT ${values.top_n}`;
      return { sql, params: [], parameters: Object.entries(values).map(([name, value]) => ({ name, position: 0, value, source: name in given ? 'question' : 'default' })) };
    };
    return { calls, deps: { joinPath: () => undefined, prepareBlock } as PrepareDeps };
  };

  it('C3: binds the 2024 quarter to its date inputs, and the candidate says so', () => {
    const { calls, deps } = host();
    const prepared = prepareCertified(reading(q1(2024)), vocabulary, deps, 'net sales in the first quarter of 2024');
    expect(calls[0]).toEqual({ order_date_gte: '2024-01-01', order_date_lt: '2024-04-01' });
    expect(prepared.candidates).toHaveLength(1);
    expect(prepared.candidates[0]).toMatchObject({ trust: 'certified', sourceRef: QUARTER_REF, inputWindow: { start: '2024-01-01', end: '2024-04-01' } });
    expect(prepared.candidates[0]!.sql).toMatch(/'2024-01-01'[\s\S]*'2024-04-01'/);
    expect(prepared.candidates[0]!.inputs).toEqual(expect.arrayContaining([{ name: 'order_date_gte', value: '2024-01-01', source: 'question' }]));
  });

  it('C4: binds 3 to its row-count input', () => {
    const { calls, deps } = host();
    const prepared = prepareCertified(topStores(3), vocabulary, deps, 'top 3 reseller stores in 2024');
    expect(calls.find((call) => call && 'top_n' in call)).toEqual({ order_date_gte: '2024-01-01', order_date_lt: '2025-01-01', top_n: 3 });
    expect(prepared.candidates.map((candidate) => candidate.sourceRef)).toEqual([STORES_REF]);
    expect(prepared.candidates[0]!.sql).toMatch(/LIMIT 3$/);
  });

  it('a run that did not apply the question\'s period or row count is never Certified', () => {
    const { deps } = host(true);
    const quarter = prepareCertified(reading(q1(2024)), vocabulary, deps, 'net sales in the first quarter of 2024');
    expect(quarter.candidates).toEqual([]);
    expect(quarter.refusals.map((refusal) => refusal.message).join(' ')).toMatch(/the question's period sets order_date_gte = 2024-01-01, but the saved query ran with order_date_gte = 2025-01-01/);
    const stores = prepareCertified(topStores(3), vocabulary, deps, 'top 3 reseller stores in 2024');
    expect(stores.candidates).toEqual([]);
    expect(stores.refusals.map((refusal) => refusal.message).join(' ')).toMatch(/asks for 3 rows, but the saved query ran with top_n = 5/);
  });
});
