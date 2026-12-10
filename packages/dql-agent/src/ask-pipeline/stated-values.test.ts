import { describe, expect, it } from 'vitest';
import { extractBlockContract } from './block-contract.js';
import { runAskPipeline, type PreparationCache } from './pipeline.js';
import type { PreparedBlock, PreparedCandidate } from './prepare/index.js';
import { inputsSentence, questionValuesKey, statedValues, unappliedStatedValues } from './stated-values.js';
import { buildVocabularyIndex, type VocabularySource } from './vocabulary.js';
import type { AgentProvider } from '../providers/types.js';

/**
 * Live, 10 Dec 2026: a certified saved query with inputs (from_year, to_year,
 * top_n) lists "Top 5 customers by number of orders in 1997" and "… in 1996"
 * as its questions. Asked in that order, the second came back Certified with
 * the 1997 rows. Both questions read as "the block, nothing else", so the
 * second run reused the first run's prepared statement and its values.
 */

const RANGE_SQL = `SELECT c.customer_key AS customer_key, c.customer_name AS customer, COUNT(o.order_key) AS order_count
FROM main.orders o
JOIN main.customers c ON o.customer_key = c.customer_key
WHERE EXTRACT(YEAR FROM o.order_date) BETWEEN \${from_year} AND \${to_year}
GROUP BY c.customer_key, c.customer_name
ORDER BY order_count DESC NULLS LAST, c.customer_key
LIMIT \${top_n}`;
const FIXED_SQL = "SELECT customer_key, COUNT(order_key) AS order_count FROM main.orders WHERE order_date >= '1997-01-01' AND order_date < '1998-01-01' GROUP BY customer_key ORDER BY order_count DESC LIMIT 5";
const NATIONS_SQL = "SELECT nation_key, nation_name, SUM(revenue) AS order_revenue FROM main.order_revenue WHERE order_date >= '1997-01-01' AND order_date < '1998-01-01' GROUP BY nation_key, nation_name ORDER BY order_revenue DESC LIMIT 5";
const NATIONS_5 = 'Which 5 nations had the most order revenue in 1997?';
const DEFAULTS = { from_year: 1997, to_year: 1997, top_n: 5 };
const Q1997 = 'Top 5 customers by number of orders in 1997';
const Q1996 = 'Top 5 customers by number of orders in 1996';
const QRANGE = 'Top 10 customers by number of orders from 1995 to 1996';

function project(sql = RANGE_SQL, examples = [Q1997, Q1996, QRANGE], parameters = ['from_year', 'to_year', 'top_n']): VocabularySource {
  const name = 'Top customers by number of orders';
  return {
    metrics: [{ name: 'order_count', model: 'orders', label: 'Orders', aggregation: 'count' }],
    blocks: [{
      name, domain: 'sales', certified: true, description: 'Top customers by number of orders placed in a year or a range of years.', sql, examples,
      contract: extractBlockContract({ name, domain: 'sales', sql, declaredOutputs: ['customer_key', 'customer', 'order_count'], parameters }),
    }],
    relations: [{ schema: 'main', name: 'orders', columns: [{ name: 'order_key', dataType: 'INTEGER' }, { name: 'customer_key', dataType: 'INTEGER' }, { name: 'order_date', dataType: 'DATE' }] }],
  };
}

/** Fills the block's inputs from the words the way the host does: the first year starts the range, the last ends it. */
function filling(question = ''): Record<string, unknown> {
  const years = [...question.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((match) => Number(match[1]));
  const top = /\b(?:top|bottom|first|last)\s+(\d+)\b/i.exec(question)?.[1];
  return { ...(years.length ? { from_year: years[0], to_year: years.at(-1) } : {}), ...(top ? { top_n: Number(top) } : {}) };
}

function preparer(fill: (question?: string) => Record<string, unknown> = filling) {
  return (_ref: string, context: { question?: string; parameters?: Record<string, unknown> }): PreparedBlock => {
    const filled = { ...fill(context.question), ...(context.parameters ?? {}) };
    const values = { ...DEFAULTS, ...filled };
    const names = ['from_year', 'to_year', 'top_n'] as const;
    return {
      sql: RANGE_SQL.replace('${from_year}', '$1').replace('${to_year}', '$2').replace('${top_n}', '$3'),
      params: names.map((name) => values[name]),
      parameters: names.map((name, index) => ({ name, position: index + 1, value: values[name], source: name in filled ? 'question' : 'default' })),
    };
  };
}

const provider: AgentProvider = { name: 'ollama', available: async () => true, generate: async () => 'NO_SQL' };

function asker(options: { vocabulary?: ReturnType<typeof buildVocabularyIndex>; prepareBlock?: ReturnType<typeof preparer>; cache?: PreparationCache } = {}) {
  const vocabulary = options.vocabulary ?? buildVocabularyIndex(project());
  const ran: Array<{ sql: string; params: unknown[] }> = [];
  const cache = options.cache ?? (() => { const map = new Map<string, PreparedCandidate>(); return { get: (key: string) => map.get(key), set: (key: string, value: PreparedCandidate) => { map.set(key, value); } }; })();
  const ask = (question: string) => runAskPipeline({
    question, vocabulary, provider, explorationAuto: true, clauseCoverage: false,
    preparationCache: cache, cacheScope: 'snapshot:one',
    prepareDeps: {
      compileSemantic: async () => { throw new Error('no semantic layer'); },
      prepareBlock: options.prepareBlock ?? preparer(),
      draftSql: async () => ({ sql: 'SELECT customer_key, COUNT(*) AS order_count FROM main.orders GROUP BY customer_key ORDER BY order_count DESC LIMIT 5', relations: ['main.orders'], proof: ['drafted'] }),
    },
    executeDeps: {
      run: async (sql, params) => {
        ran.push({ sql, params: params ?? [] });
        const [from, to] = (params ?? []) as number[];
        return { columns: ['customer_key', 'customer', 'order_count'], rows: [{ customer_key: 1, customer: `customer ${from ?? 'any'}-${to ?? 'any'}`, order_count: 9 }], rowCount: 1, executionTimeMs: 1 };
      },
    },
  });
  return { ask, ran };
}

describe('what a question states outright', () => {
  it.each([
    [Q1997, { years: [1997], dates: [], limit: 5 }],
    [QRANGE, { years: [1995, 1996], dates: [], limit: 10 }],
    ['Orders by customer between 2024-01-01 and 2024-03-31', { years: [], dates: ['2024-01-01', '2024-03-31'] }],
    ['Top 3 months by revenue', { years: [], dates: [], limit: 3 }],
    ['Revenue for the last 3 months', { years: [], dates: [] }],
    ['Top 2000 customers by orders', { years: [], dates: [], limit: 2000 }],
    ['Customers with more than 2000 orders', { years: [], dates: [] }],
    ['Revenue for customer id 1997 and order #2001', { years: [], dates: [] }],
    ['Revenue in the 5 nations, 1997.5 average, 1998% growth', { years: [], dates: [] }],
    ['Which adjusters handle the most open claims?', { years: [], dates: [] }],
    // A bare count before the things ranked is a row count.
    ['Which 10 customers placed the most orders in 1996?', { years: [1996], dates: [], limit: 10 }],
    ['What were the 3 nations with the most order revenue?', { years: [], dates: [], limit: 3 }],
    ['Show me 20 customers by revenue', { years: [], dates: [], limit: 20 }],
    ['Give me the 3 largest customers by revenue', { years: [], dates: [], limit: 3 }],
    // A count of periods may be either: never filled, and checked against the rows returned.
    ['Which 3 months had the most revenue in 1997?', { years: [1997], dates: [], possibleLimit: 3 }],
    // Ordinary numbers are not row counts.
    ['Which 10 percent of customers spend the most?', { years: [], dates: [] }],
    ['Which 2019 orders were the largest?', { years: [2019], dates: [] }],
    ['Which customers placed more than 10 orders in 1996?', { years: [1996], dates: [] }],
    ['Orders for the 5 nations in 1997', { years: [1997], dates: [] }],
  ])('%s', (question, expected) => {
    expect(statedValues(question)).toEqual(expected);
  });

  it('keys a question by the values a block can be filled from, and nothing else', () => {
    expect(questionValuesKey(Q1997)).not.toBe(questionValuesKey(Q1996));
    expect(questionValuesKey(Q1997)).toBe(questionValuesKey('top 5   customers by NUMBER of orders in 1997?'));
    expect(questionValuesKey('Which adjusters handle the most open claims?')).toBe('');
    // Wider than what is stated: an amount the filling could still read as a year changes the key.
    expect(questionValuesKey('Customers with more than 2000 orders')).not.toBe(questionValuesKey('Customers with more than 1999 orders'));
  });
});

describe('the values a certified run did not apply', () => {
  const contract = extractBlockContract({ name: 'range', sql: RANGE_SQL, declaredOutputs: ['customer_key', 'customer', 'order_count'], parameters: ['from_year', 'to_year', 'top_n'] });
  const run = (values: Record<string, unknown>, source: Record<string, string> = {}) => ({
    inputs: Object.entries({ ...DEFAULTS, ...values }).map(([name, value]) => ({ name, value, source: source[name] ?? (name in values ? 'question' : 'default') })),
    sql: RANGE_SQL, contract,
  });

  it('none when every stated year and row count is bound to an input', () => {
    expect(unappliedStatedValues(Q1996, run({ from_year: 1996, to_year: 1996, top_n: 5 }))).toEqual([]);
    expect(unappliedStatedValues(QRANGE, run({ from_year: 1995, to_year: 1996, top_n: 10 }))).toEqual([]);
  });

  it('names a stated year the inputs did not take (the live case: 1996 asked, the 1997 defaults ran)', () => {
    expect(unappliedStatedValues(Q1996, run({}, { from_year: 'default', to_year: 'default', top_n: 'default' }))).toEqual([
      'the question asks for 1996, but the saved query ran with from_year = 1997, to_year = 1997, top_n = 5',
    ]);
  });

  it('names a stated row count the inputs did not take', () => {
    expect(unappliedStatedValues('Top 3 customers by number of orders in 1997', run({ from_year: 1997, to_year: 1997 }))).toEqual([
      'the question asks for 3 rows, but the saved query ran with top_n = 5',
    ]);
  });

  it('a bare count ("Which 10 customers …") is a row count the run must return', () => {
    expect(unappliedStatedValues('Which 10 customers placed the most orders in 1996?', run({ from_year: 1996, to_year: 1996 }))).toEqual([
      'the question asks for 10 rows, but the saved query ran with top_n = 5',
    ]);
    expect(unappliedStatedValues('Which 10 customers placed the most orders in 1996?', run({ from_year: 1996, to_year: 1996, top_n: 10 }))).toEqual([]);
    // A count of periods is not filled, and the rows the query returns must be that many.
    expect(unappliedStatedValues('Which 3 months had the most orders in 1997?', run({}, { from_year: 'default', to_year: 'default', top_n: 'default' }))).toEqual([
      'the question may ask for 3 rows, but the saved query returns 5',
    ]);
    expect(unappliedStatedValues('Which 5 months had the most orders in 1997?', run({}, { from_year: 'default', to_year: 'default', top_n: 'default' }))).toEqual([]);
  });

  it('a literal LIMIT 5 with a literal 1997 answers "Which 5 nations … in 1997?", never "Which 10 nations …"', () => {
    const fixed = { inputs: [], sql: NATIONS_SQL, contract: extractBlockContract({ name: 'nations', sql: NATIONS_SQL }) };
    expect(unappliedStatedValues(NATIONS_5, fixed)).toEqual([]);
    expect(unappliedStatedValues('Which 10 nations had the most order revenue in 1997?', fixed)).toEqual(['the question asks for 10 rows, but the saved query returns 5']);
  });

  it('a range left half at its default is another period', () => {
    const halfSql = RANGE_SQL.replace('${from_year}', '${year_from}').replace('${to_year}', '${year_to}');
    const half = { inputs: [{ name: 'year_from', value: 1996, source: 'question' }, { name: 'year_to', value: 1997, source: 'default' }, { name: 'top_n', value: 5, source: 'question' }], sql: halfSql };
    expect(unappliedStatedValues(Q1996, half)).toEqual(['the question asks for 1996, but the saved query ran with year_from = 1996, year_to = 1997, top_n = 5']);
  });

  it('a row-count input filled with a year, or a year read from an amount, is not a stated value', () => {
    expect(unappliedStatedValues('Customers by number of orders from 1995 to 1996', run({ from_year: 1995, to_year: 1996, top_n: 1996 }))).toContain(
      'top_n was filled with 1996 from the question, which does not ask for that many rows',
    );
    expect(unappliedStatedValues('Top 5 customers with more than 2000 orders', run({ from_year: 2000, to_year: 2000, top_n: 5 }))).toEqual([
      'from_year was filled with 2000 from the question, where 2000 is not a year',
      'to_year was filled with 2000 from the question, where 2000 is not a year',
    ]);
  });

  it('a query fixed to the period and row count asked for applies them: a literal period, a literal LIMIT', () => {
    const fixed = { inputs: [], sql: FIXED_SQL, contract: extractBlockContract({ name: 'fixed', sql: FIXED_SQL }) };
    expect(fixed.contract.periods).toEqual([{ column: 'order_date', start: '1997-01-01', end: '1998-01-01' }]);
    expect(unappliedStatedValues(Q1997, fixed)).toEqual([]);
    expect(unappliedStatedValues(Q1996, fixed)).toEqual(['the question asks for 1996, but the saved query has no input for it']);
    expect(unappliedStatedValues('Top 3 customers by number of orders in 1997', fixed)).toEqual(['the question asks for 3 rows, but the saved query returns 5']);
    // A query the contract cannot read (a join) is still fixed to the years written into it.
    const joined = { inputs: [], sql: `${FIXED_SQL.replace('FROM main.orders', 'FROM main.orders o JOIN main.customers c ON o.customer_key = c.customer_key')}` };
    expect(unappliedStatedValues(Q1997, joined)).toEqual([]);
    expect(unappliedStatedValues(Q1996, joined)).toHaveLength(1);
  });

  it('a period applied over the block\'s output, or a filter, is applied', () => {
    expect(unappliedStatedValues('Orders by customer in 1996', { inputs: [], window: { start: '1996-01-01', end: '1997-01-01' } })).toEqual([]);
    expect(unappliedStatedValues('Orders by customer in season 2016', { inputs: [], applied: [2016] })).toEqual([]);
    expect(unappliedStatedValues('Orders between 2024-01-01 and 2024-03-31', { inputs: [], window: { start: '2024-01-01', end: '2024-04-01' } })).toEqual([]);
    expect(unappliedStatedValues('Orders between 2024-01-01 and 2024-03-31', { inputs: [], window: { start: '2024-01-01', end: '2024-07-01' } })).toEqual([
      'the question asks for 2024-03-31, but the saved query has no input for it',
    ]);
  });

  it('a question that states no year, date or row count, or only other numbers, asks nothing of the inputs', () => {
    expect(unappliedStatedValues('Top customers by number of orders', run({}, { from_year: 'default', to_year: 'default', top_n: 'default' }))).toEqual([]);
    expect(unappliedStatedValues('Orders for the 5 nations', run({}, { from_year: 'default', to_year: 'default', top_n: 'default' }))).toEqual([]);
    expect(unappliedStatedValues('Orders above 2500 for customer id 1998', run({}, { from_year: 'default', to_year: 'default', top_n: 'default' }))).toEqual([]);
  });

  it('says the values a certified answer ran with', () => {
    expect(inputsSentence([{ name: 'from_year', value: 1996, source: 'question' }, { name: 'to_year', value: 1996, source: 'question' }, { name: 'top_n', value: 5, source: 'question' }]))
      .toBe('the saved query ran with from_year = 1996, to_year = 1996 and top_n = 5 (from the question)');
    expect(inputsSentence([{ name: 'from_year', value: 1997, source: 'default' }, { name: 'top_n', value: 3, source: 'question' }]))
      .toBe('the saved query ran with from_year = 1997 (its default) and top_n = 3 (from the question)');
    expect(inputsSentence([{ name: 'region', value: 'West', source: 'policy' }, { name: 'top_n', value: 5, source: 'default' }]))
      .toBe('the saved query ran with top_n = 5 (its default)');
    expect(inputsSentence([])).toBeUndefined();
  });
});

describe('a certified saved query answers each listed question with the values it states', () => {
  it('"in 1996" asked after "in 1997" runs with 1996, not the earlier run\'s statement (the live case)', async () => {
    const { ask, ran } = asker();
    const first = await ask(Q1997);
    expect(first.kind === 'answered' && first.candidate.trust).toBe('certified');
    expect(ran.at(-1)?.params).toEqual([1997, 1997, 5]);

    const second = await ask(Q1996);
    expect(second.kind === 'answered' && second.candidate.trust).toBe('certified');
    expect(second.receipt.reuse).toBe('none');
    expect(ran.at(-1)?.params).toEqual([1996, 1996, 5]);
    expect(second.kind === 'answered' && second.text).toContain('The saved query ran with from_year = 1996, to_year = 1996 and top_n = 5 (from the question).');

    const third = await ask(QRANGE);
    expect(third.kind === 'answered' && third.candidate.trust).toBe('certified');
    expect(ran.at(-1)?.params).toEqual([1995, 1996, 10]);

    // The same question again reuses its own statement.
    const again = await ask(Q1996);
    expect(again.receipt.reuse).toBe('preparation');
    expect(ran.at(-1)?.params).toEqual([1996, 1996, 5]);
  });

  it('a reused statement that would not apply the stated year is prepared again, whatever the cache key', async () => {
    // A cache that hands back the last statement for any key: the guard, not the key, keeps 1997 out.
    let last: PreparedCandidate | undefined;
    const careless: PreparationCache = { get: () => last, set: (_key, value) => { last = value; } };
    const { ask, ran } = asker({ cache: careless });
    await ask(Q1997);
    const second = await ask(Q1996);
    expect(second.kind === 'answered' && second.candidate.trust).toBe('certified');
    expect(second.receipt.reuse).toBe('none');
    expect(ran.at(-1)?.params).toEqual([1996, 1996, 5]);
  });

  it('a certified run whose inputs did not take the stated year is not Certified: it falls through with the reason', async () => {
    // A host that never fills inputs from the words: only the defaults run.
    const { ask, ran } = asker({ prepareBlock: preparer(() => ({})) });
    const asked1997 = await ask(Q1997);
    expect(asked1997.kind === 'answered' && asked1997.candidate.trust).toBe('certified');

    const asked1996 = await ask(Q1996);
    expect(asked1996.kind).toBe('answered');
    if (asked1996.kind !== 'answered') return;
    expect(asked1996.candidate.trust).not.toBe('certified');
    expect(asked1996.candidate.tier).toBe('exploratory');
    expect(ran.at(-1)?.params ?? []).not.toEqual([1997, 1997, 5]);
    const refused = asked1996.receipt.tiers.find((attempt) => attempt.tier === 'certified');
    expect(refused).toMatchObject({ outcome: 'refused' });
    expect(refused?.detail).toContain('the question asks for 1996, but the saved query ran with from_year = 1997, to_year = 1997, top_n = 5');
    expect(asked1996.receipt.story?.some((entry) => entry.phase === 'tier' && /Certified/.test(entry.title) && /asks for 1996/.test(entry.detail ?? ''))).toBe(true);
  });

  it('a query fixed to 1997 still answers its own "in 1997" question Certified, and not "in 1996"', async () => {
    const vocabulary = buildVocabularyIndex(project(FIXED_SQL, [Q1997, Q1996], []));
    const { ask } = asker({ vocabulary, prepareBlock: () => ({ sql: FIXED_SQL, params: [], parameters: [] }) });
    const own = await ask(Q1997);
    expect(own.kind === 'answered' && own.candidate.trust).toBe('certified');
    const other = await ask(Q1996);
    expect(other.kind === 'answered' && other.candidate.trust).not.toBe('certified');
  });

  it('a listed "Which 10 customers …" runs with top_n = 10; a statement prepared for 5 rows is never reused for it', async () => {
    const Q5 = 'Which 5 customers placed the most orders in 1996?';
    const Q10 = 'Which 10 customers placed the most orders in 1996?';
    let last: PreparedCandidate | undefined;
    const careless: PreparationCache = { get: () => last, set: (_key, value) => { last = value; } };
    const { ask, ran } = asker({ vocabulary: buildVocabularyIndex(project(RANGE_SQL, [Q5, Q10])), cache: careless });
    const five = await ask(Q5);
    expect(five.kind === 'answered' && five.candidate.trust).toBe('certified');
    expect(ran.at(-1)?.params).toEqual([1996, 1996, 5]);
    const ten = await ask(Q10);
    expect(ten.kind === 'answered' && ten.candidate.trust).toBe('certified');
    expect(ten.receipt.reuse).toBe('none');
    expect(ran.at(-1)?.params).toEqual([1996, 1996, 10]);
  });

  it('a query fixed to 1997 and LIMIT 5 answers "Which 5 nations … in 1997?" Certified, and not "Which 10 nations …"', async () => {
    const name = 'Top nations by order revenue in 1997';
    const NATIONS_10 = 'Which 10 nations had the most order revenue in 1997?';
    const vocabulary = buildVocabularyIndex({
      blocks: [{ name, domain: 'sales', certified: true, sql: NATIONS_SQL, examples: [NATIONS_5, NATIONS_10], contract: extractBlockContract({ name, domain: 'sales', sql: NATIONS_SQL, declaredOutputs: ['nation_key', 'nation_name', 'order_revenue'] }) }],
      relations: [{ schema: 'main', name: 'order_revenue', columns: [{ name: 'nation_key', dataType: 'INTEGER' }, { name: 'revenue', dataType: 'DOUBLE' }, { name: 'order_date', dataType: 'DATE' }] }],
    });
    const { ask } = asker({ vocabulary, prepareBlock: () => ({ sql: NATIONS_SQL, params: [], parameters: [] }) });
    const five = await ask(NATIONS_5);
    expect(five.kind === 'answered' && five.candidate.trust).toBe('certified');
    const ten = await ask(NATIONS_10);
    expect(ten.kind === 'answered' && ten.candidate.trust).not.toBe('certified');
    expect(ten.receipt.tiers.find((attempt) => attempt.tier === 'certified')?.detail).toContain('the question asks for 10 rows, but the saved query returns 5');
  });

  it('a listed question that states no year or row count runs with the defaults, Certified as before', async () => {
    const vocabulary = buildVocabularyIndex(project(RANGE_SQL, ['Top customers by number of orders']));
    const { ask, ran } = asker({ vocabulary });
    const outcome = await ask('Top customers by number of orders');
    expect(outcome.kind === 'answered' && outcome.candidate.trust).toBe('certified');
    expect(ran.at(-1)?.params).toEqual([1997, 1997, 5]);
    expect(outcome.kind === 'answered' && outcome.text).toContain('The saved query ran with from_year = 1997, to_year = 1997 and top_n = 5 (its default).');
  });
});
