import { describe, expect, it } from 'vitest';
import { extractBlockContract } from './block-contract.js';
import { blockColumns, certifiedReadingOf } from './certified-reading.js';
import { parseIntent, type AnalyticalIntentV1 } from './intent.js';
import { runAskPipeline } from './pipeline.js';
import type { PreparedBlock } from './prepare/index.js';
import { buildVocabularyIndex, type VocabularySource } from './vocabulary.js';
import type { AgentMessage, AgentProvider } from '../providers/types.js';

/**
 * Live, 10 Dec 2026, warehouse-first project with AI-written SQL on: every
 * reading of "Which 5 customers placed the most orders in 1995?" named a
 * table column (the order date for the period, or the order key, customer
 * key and name for the whole analysis), and a reading that names a column
 * went to AI-written SQL before any tier was tried, past a certified saved
 * query whose year range and row count are its inputs. These readings are
 * now tried as the saved query's first, under its own exact-fit rules.
 */

const SQL = `SELECT c.CUST_KEY AS CUSTOMER_KEY, c.CUST_NAME AS CUSTOMER, COUNT(o.ORDER_KEY) AS ORDER_COUNT
FROM DEMO_DB.SALES.ORDERS o
JOIN DEMO_DB.SALES.CUSTOMER c ON o.ORDER_CUSTKEY = c.CUST_KEY
WHERE YEAR(o.ORDER_DATE) BETWEEN \${from_year} AND \${to_year}
GROUP BY c.CUST_KEY, c.CUST_NAME
ORDER BY ORDER_COUNT DESC NULLS LAST, c.CUST_KEY
LIMIT \${top_n}`;
const NAME = 'Top customers by number of orders';
const REF = `block:uncategorized.${NAME}`;
const col = (table: string, name: string) => `column:SALES.${table}.${name}`;

function vocabularyWith(blocks: Array<{ name: string; sql: string }> = [{ name: NAME, sql: SQL }]) {
  const source: VocabularySource = {
    relations: [
      { schema: 'SALES', name: 'ORDERS', columns: [{ name: 'ORDER_KEY', dataType: 'INTEGER' }, { name: 'ORDER_CUSTKEY', dataType: 'INTEGER' }, { name: 'ORDER_DATE', dataType: 'DATE' }, { name: 'ORDER_SHIPDATE', dataType: 'DATE' }, { name: 'ORDER_TOTAL', dataType: 'DOUBLE' }] },
      { schema: 'SALES', name: 'CUSTOMER', columns: [{ name: 'CUST_KEY', dataType: 'INTEGER' }, { name: 'CUST_NAME', dataType: 'VARCHAR' }, { name: 'CUST_NATIONKEY', dataType: 'INTEGER' }] },
    ],
    blocks: blocks.map((block) => ({ name: block.name, domain: 'uncategorized', certified: true, sql: block.sql, contract: extractBlockContract({ name: block.name, domain: 'uncategorized', sql: block.sql, parameters: ['from_year', 'to_year', 'top_n'] }) })),
  };
  return buildVocabularyIndex(source);
}

/** The reading over the columns the model wrote live, with fields to vary. */
function columnReading(fields: Record<string, unknown> = {}): AnalyticalIntentV1 {
  const parsed = parseIntent({
    version: 1, kind: 'analytics', reading: 'Top 5 customers by number of orders placed in 1995.', unresolved: [], provenance: {}, expectedShape: 'ranking', filters: [],
    measures: [{ ref: col('ORDERS', 'ORDER_KEY'), aggregation: 'count' }],
    groupBy: [{ ref: col('CUSTOMER', 'CUST_KEY'), role: 'key' }],
    display: [col('CUSTOMER', 'CUST_NAME')],
    ordering: { ref: col('ORDERS', 'ORDER_KEY'), direction: 'desc' },
    limit: 5,
    time: { ref: col('ORDERS', 'ORDER_DATE'), window: { start: '1995-01-01', end: '1996-01-01', expression: 'in 1995' } },
    ...fields,
  });
  if (!parsed.intent) throw new Error(parsed.errors.map((error) => error.message).join('; '));
  return parsed.intent;
}

describe('which column of which table each output of a saved query is', () => {
  it('reads the tables, the aliases and the join equalities', () => {
    const columns = blockColumns(vocabularyWith().get(REF)!)!;
    expect(columns.plain.map((item) => item.output)).toEqual(['CUSTOMER_KEY', 'CUSTOMER']);
    expect(columns.aggregates).toEqual([expect.objectContaining({ output: 'ORDER_COUNT', aggregate: 'count' })]);
    // The order's customer key is the customer's key, by the join.
    expect(columns.classOf('SALES.ORDERS', 'ORDER_CUSTKEY')).toBe(columns.classOf('SALES.CUSTOMER', 'CUST_KEY'));
    expect(columns.classOf('SALES.ORDERS', 'ORDER_KEY')).not.toBe(columns.classOf('SALES.CUSTOMER', 'CUST_KEY'));
    expect(columns.classOfText('o.ORDER_DATE')).toBe(columns.classOf('SALES.ORDERS', 'ORDER_DATE'));
    expect(columns.classOf('SALES.NATION', 'NATION_KEY')).toBeUndefined();
  });

  it.each([
    ['an outer join', SQL.replace('JOIN DEMO_DB', 'LEFT JOIN DEMO_DB')],
    ['a subquery', SQL.replace('FROM DEMO_DB.SALES.ORDERS o', 'FROM (SELECT * FROM DEMO_DB.SALES.ORDERS) o')],
    ['a join on something other than equal columns', SQL.replace('ON o.ORDER_CUSTKEY = c.CUST_KEY', 'ON o.ORDER_CUSTKEY > c.CUST_KEY')],
    ['an output that is an expression', SQL.replace('c.CUST_NAME AS CUSTOMER', 'UPPER(c.CUST_NAME) AS CUSTOMER')],
  ])('reads nothing from %s', (_label, sql) => {
    expect(blockColumns(vocabularyWith([{ name: NAME, sql }]).get(REF)!)).toBeUndefined();
  });
});

describe('a reading over the columns that is what the saved query computes', () => {
  it('is read as the saved query, with its period and row count', () => {
    const vocabulary = vocabularyWith();
    const found = certifiedReadingOf(columnReading(), vocabulary);
    expect(found.reading).toMatchObject({ how: 'columns', entry: { ref: REF } });
    expect(found.reading!.intent).toMatchObject({ measures: [{ ref: REF }], groupBy: [], display: [], ordering: { ref: 'measure:0', direction: 'desc' }, limit: 5, time: { window: { start: '1995-01-01', end: '1996-01-01' } } });
    // Grouped by the order's customer key: the same customers, by the join.
    expect(certifiedReadingOf(columnReading({ groupBy: [{ ref: col('ORDERS', 'ORDER_CUSTKEY'), role: 'key' }] }), vocabulary).reading?.entry.ref).toBe(REF);
    // The row count the question states, when the reading has none.
    expect(certifiedReadingOf(columnReading({ limit: undefined }), vocabulary, { rows: 10 }).reading?.intent.limit).toBeUndefined();
    expect(certifiedReadingOf(columnReading({ limit: undefined }), vocabulary, { rows: 10 }).reading?.entry.ref).toBe(REF);
  });

  it.each([
    ['another aggregate', { measures: [{ ref: col('ORDERS', 'ORDER_KEY'), aggregation: 'count_distinct' }] }],
    ['another column', { measures: [{ ref: col('ORDERS', 'ORDER_TOTAL'), aggregation: 'sum' }], ordering: { ref: col('ORDERS', 'ORDER_TOTAL'), direction: 'desc' } }],
    ['the other direction', { ordering: { ref: col('ORDERS', 'ORDER_KEY'), direction: 'asc' } }],
    ['no ranking', { ordering: undefined }],
    ['the key without the name it returns', { display: [] }],
    ['another grouping', { groupBy: [{ ref: col('CUSTOMER', 'CUST_NATIONKEY'), role: 'key' }], display: [] }],
    ['a filter', { filters: [{ ref: col('CUSTOMER', 'CUST_NATIONKEY'), op: 'eq', values: [7] }] }],
    ['a time grain', { groupBy: [{ ref: col('CUSTOMER', 'CUST_KEY'), role: 'key' }, { ref: col('ORDERS', 'ORDER_DATE'), role: 'time', grain: 'month' }] }],
  ])('is not the saved query with %s', (_label, fields) => {
    expect(certifiedReadingOf(columnReading(fields), vocabularyWith())).toEqual({});
  });

  it('says why the saved query is not used when only the period or the row count do not fit', () => {
    const vocabulary = vocabularyWith();
    expect(certifiedReadingOf(columnReading({ time: undefined }), vocabulary).miss).toMatchObject({ entry: { ref: REF }, reason: 'it counts only the period its inputs from_year and to_year set, and the question asks for no period' });
    expect(certifiedReadingOf(columnReading({ time: { ref: col('ORDERS', 'ORDER_SHIPDATE'), window: { start: '1995-01-01', end: '1996-01-01' } } }), vocabulary).miss?.reason).toBe('its inputs set the period on ORDER_DATE, and the question\'s period is on ORDER_SHIPDATE');
    expect(certifiedReadingOf(columnReading({ limit: undefined }), vocabulary).miss?.reason).toBe('it returns only the first top_n (an input) rows, and the question states no number of rows');
  });

  it('is no saved query when two compute the same thing, or the query also keeps other rows', () => {
    expect(certifiedReadingOf(columnReading(), vocabularyWith([{ name: NAME, sql: SQL }, { name: `${NAME} again`, sql: SQL }]))).toEqual({});
    expect(certifiedReadingOf(columnReading(), vocabularyWith([{ name: NAME, sql: SQL.replace('WHERE ', "WHERE c.CUST_NATIONKEY = 7 AND ") }]))).toEqual({});
  });
});

describe('a reading that names the saved query', () => {
  it('takes the query\'s ordering, and drops a grouping or label only when it is one of the query\'s outputs', () => {
    const vocabulary = vocabularyWith();
    const named = columnReading({ measures: [{ ref: REF }], ordering: { ref: REF, direction: 'desc' }, groupBy: [{ ref: col('ORDERS', 'ORDER_CUSTKEY'), role: 'key' }], limit: 3 });
    expect(certifiedReadingOf(named, vocabulary).reading).toMatchObject({ how: 'named', intent: { measures: [{ ref: REF }], groupBy: [], display: [], ordering: { ref: 'measure:0' }, limit: 3 } });
    const other = columnReading({ measures: [{ ref: REF }], groupBy: [{ ref: col('CUSTOMER', 'CUST_NATIONKEY'), role: 'key' }] });
    expect(certifiedReadingOf(other, vocabulary).reading!.intent.groupBy).toEqual([{ ref: col('CUSTOMER', 'CUST_NATIONKEY'), role: 'key' }]);
    // A saved query whose period its inputs do not set keeps the route it has today.
    const fixed = vocabularyWith([{ name: NAME, sql: SQL.replace('BETWEEN ${from_year} AND ${to_year}', '= 1997') }]);
    expect(certifiedReadingOf(named, fixed)).toEqual({});
  });
});

describe('Ask with AI-written SQL on: the reading over the columns reaches the certified tier first', () => {
  const values = { from_year: 1997, to_year: 1997, top_n: 5 };
  const prepareBlock = (_ref: string, context: { parameters?: Record<string, unknown> }): PreparedBlock => {
    const bound = { ...values, ...(context.parameters ?? {}) };
    const names = ['from_year', 'to_year', 'top_n'] as const;
    let position = 0;
    return { sql: SQL.replace(/\$\{\w+\}/g, () => `$${(position += 1)}`), params: names.map((name) => bound[name]), parameters: names.map((name, index) => ({ name, position: index + 1, value: bound[name], source: context.parameters && name in context.parameters ? 'question' : 'default' })) };
  };
  const ask = (question: string, reading: AnalyticalIntentV1) => {
    const ran: unknown[][] = [];
    const provider: AgentProvider = { name: 'ollama', available: async () => true, generate: async (_messages: AgentMessage[]) => JSON.stringify(reading) };
    const run = runAskPipeline({
      question, vocabulary: vocabularyWith(), provider, explorationAuto: true, clauseCoverage: false,
      prepareDeps: {
        compileSemantic: async () => { throw new Error('no semantic layer'); },
        prepareBlock,
        draftSql: async () => ({ sql: 'SELECT c.CUST_KEY, COUNT(o.ORDER_KEY) AS ORDER_COUNT FROM SALES.ORDERS o JOIN SALES.CUSTOMER c ON o.ORDER_CUSTKEY = c.CUST_KEY GROUP BY 1 ORDER BY 2 DESC LIMIT 5', relations: ['SALES.ORDERS', 'SALES.CUSTOMER'], proof: ['drafted'] }),
      },
      executeDeps: { run: async (_sql, params) => { ran.push(params ?? []); return { columns: ['CUSTOMER_KEY', 'CUSTOMER', 'ORDER_COUNT'], rows: [{ CUSTOMER_KEY: 1, CUSTOMER: 'one', ORDER_COUNT: 9 }], rowCount: 1, executionTimeMs: 1 }; } },
    });
    return run.then((outcome) => ({ outcome, ran }));
  };

  it('"Which 5 customers placed the most orders in 1995?" is Certified with 1995 and 5', async () => {
    const { outcome, ran } = await ask('Which 5 customers placed the most orders in 1995?', columnReading());
    expect(outcome.kind === 'answered' && outcome.candidate.trust).toBe('certified');
    expect(ran.at(-1)).toEqual([1995, 1995, 5]);
    expect(outcome.receipt.story?.some((entry) => entry.title === `Read as the certified saved query ${NAME}`)).toBe(true);
  });

  it('a quarter goes to AI-written SQL, and the run says which saved query was not used and why', async () => {
    const quarter = columnReading({ reading: 'Top 5 customers by orders in Q1 1996.', time: { ref: col('ORDERS', 'ORDER_DATE'), window: { start: '1996-01-01', end: '1996-04-01' } } });
    const { outcome } = await ask('Which 5 customers placed the most orders in the first quarter of 1996?', quarter);
    expect(outcome.kind === 'answered' && outcome.candidate.trust).not.toBe('certified');
    expect(outcome.receipt.tiers).toContainEqual(expect.objectContaining({ round: 0, tier: 'certified', outcome: 'refused', detail: expect.stringMatching(new RegExp(`^${NAME}: .*from_year and to_year hold whole years, and 1996-01-01 up to 1996-04-01 is not whole years`)) }));
    expect(outcome.receipt.refusals).toContainEqual(expect.objectContaining({ tier: 'certified', code: 'block_not_applicable', message: expect.stringContaining(`${REF}: `) }));
  });
});
