import { describe, expect, it } from 'vitest';
import { extractBlockContract, periodInputValues, type BlockContractPeriodInput } from '../block-contract.js';
import { parseIntent, type AnalyticalIntentV1 } from '../intent.js';
import { runAskPipeline } from '../pipeline.js';
import { buildIntentSystemPrompt } from '../resolve-intent.js';
import { buildVocabularyIndex, renderCard, type VocabularySource } from '../vocabulary.js';
import type { AgentMessage, AgentProvider } from '../../providers/types.js';
import { entails, prepareCertified } from './certified.js';
import type { PrepareDeps, PreparedBlock } from './types.js';

/**
 * A certified saved query whose period is set by its own inputs answers the
 * same question for another year, range of years or dates, and another top N,
 * without the wording being listed in its examples. The inputs it bounds the
 * period with are read from its SQL in three shapes; the question's period
 * is set on them only when they can hold exactly that period, and the answer
 * is never Certified when any stated period or row count is not applied.
 */

const YEARS_SQL = `SELECT c.customer_key AS customer_key, c.customer_name AS customer, COUNT(o.order_key) AS order_count
FROM main.orders o
JOIN main.customers c ON o.customer_key = c.customer_key
WHERE EXTRACT(YEAR FROM o.order_date) BETWEEN \${from_year} AND \${to_year}
GROUP BY c.customer_key, c.customer_name
ORDER BY order_count DESC NULLS LAST, c.customer_key
LIMIT \${top_n}`;
const YEAR_SQL = YEARS_SQL.replace('EXTRACT(YEAR FROM o.order_date) BETWEEN ${from_year} AND ${to_year}', 'YEAR(o.order_date) = ${order_year}');
const DAYS_SQL = YEARS_SQL.replace('EXTRACT(YEAR FROM o.order_date) BETWEEN ${from_year} AND ${to_year}', 'o.order_date >= ${start_date} AND o.order_date < ${end_date}');
const FIVE_SQL = YEARS_SQL.replace('LIMIT ${top_n}', 'LIMIT 5');
const OUTPUTS = ['customer_key', 'customer', 'order_count'];
const NAME = 'Top customers by number of orders';
const REF = `block:sales.${NAME}`;

interface Shape { sql: string; defaults: Record<string, unknown> }
const YEARS: Shape = { sql: YEARS_SQL, defaults: { from_year: 1997, to_year: 1997, top_n: 5 } };
const YEAR: Shape = { sql: YEAR_SQL, defaults: { order_year: 1997, top_n: 5 } };
const DAYS: Shape = { sql: DAYS_SQL, defaults: { start_date: '1997-01-01', end_date: '1998-01-01', top_n: 5 } };
const FIVE: Shape = { sql: FIVE_SQL, defaults: { from_year: 1997, to_year: 1997 } };

const contractOf = (shape: Shape) => extractBlockContract({ name: NAME, domain: 'sales', sql: shape.sql, declaredOutputs: OUTPUTS, parameters: Object.keys(shape.defaults) });

function project(shape: Shape, examples: string[] = []): VocabularySource {
  return {
    dimensions: [
      { name: 'order_date', model: 'orders', dataType: 'date', isTime: true, physical: { relation: 'main.orders', column: 'order_date' } },
      { name: 'ship_date', model: 'orders', dataType: 'date', isTime: true, physical: { relation: 'main.orders', column: 'ship_date' } },
    ],
    blocks: [{ name: NAME, domain: 'sales', certified: true, description: 'Top customers by number of orders placed in a period.', sql: shape.sql, ...(examples.length ? { examples } : {}), contract: contractOf(shape) }],
  };
}

/** Binds the block as the host does: the declared defaults, then the values the reading fixes, in placeholder order. */
function binder(shape: Shape, override: (values: Record<string, unknown>) => Record<string, unknown> = (values) => values) {
  const names = [...shape.sql.matchAll(/\$\{(\w+)\}/g)].map((match) => match[1]!);
  const calls: Array<Record<string, unknown> | undefined> = [];
  const prepareBlock = (_ref: string, context: { question?: string; parameters?: Record<string, unknown> }): PreparedBlock => {
    calls.push(context.parameters);
    const values = override({ ...shape.defaults, ...(context.parameters ?? {}) });
    let position = 0;
    return {
      sql: shape.sql.replace(/\$\{\w+\}/g, () => `$${(position += 1)}`),
      params: names.map((name) => values[name]),
      parameters: names.map((name, index) => ({ name, position: index + 1, value: values[name], source: context.parameters && name in context.parameters ? 'question' : 'default' })),
    };
  };
  return { prepareBlock, calls };
}

const deps = (prepareBlock: PrepareDeps['prepareBlock']): PrepareDeps => ({ joinPath: () => undefined, ...(prepareBlock ? { prepareBlock } : {}) });

function reading(fields: Partial<AnalyticalIntentV1> & { reading: string }): AnalyticalIntentV1 {
  const parsed = parseIntent({ version: 1, kind: 'analytics', measures: [{ ref: REF }], groupBy: [], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'ranking', ...fields });
  if (!parsed.intent) throw new Error(parsed.errors.map((error) => error.message).join('; '));
  return parsed.intent;
}
const inYears = (first: number, last: number, extra: Partial<AnalyticalIntentV1> = {}) => ({ time: { window: { start: `${first}-01-01`, end: `${last + 1}-01-01` } }, ...extra });

describe('the block contract records which inputs set its period', () => {
  it('reads the three shapes, and the ranking a NULLS LAST does not change', () => {
    expect(contractOf(YEARS).periodInputs).toEqual([{ column: 'order_date', unit: 'year', start: 'from_year', end: 'to_year', where: ['EXTRACT(YEAR FROM o.order_date) BETWEEN ${from_year} AND ${to_year}'] }]);
    expect(contractOf(YEAR).periodInputs).toEqual([{ column: 'order_date', unit: 'year', start: 'order_year', end: 'order_year', where: ['YEAR(o.order_date) = ${order_year}'] }]);
    expect(contractOf(DAYS).periodInputs).toEqual([{ column: 'order_date', unit: 'day', start: 'start_date', end: 'end_date', where: ['o.order_date >= ${start_date}', 'o.order_date < ${end_date}'] }]);
    expect(contractOf(YEARS).orderBy?.[0]).toEqual({ column: 'order_count', direction: 'desc' });
    expect(contractOf(YEARS).limitParameter).toBe('top_n');
  });

  it.each([
    ['an inclusive end on a date', DAYS_SQL.replace('o.order_date < ${end_date}', 'o.order_date <= ${end_date}')],
    ['a date BETWEEN', DAYS_SQL.replace('o.order_date >= ${start_date} AND o.order_date < ${end_date}', 'o.order_date BETWEEN ${start_date} AND ${end_date}')],
    ['a year read another way', YEARS_SQL.replace('EXTRACT(YEAR FROM o.order_date)', "CAST(strftime('%Y', o.order_date) AS INTEGER)")],
    ['a literal bound on the same column', YEARS_SQL.replace('WHERE ', "WHERE o.order_date >= '1995-01-01' AND ")],
    ['one input bounding two periods', YEAR_SQL.replace('${order_year}', '${from_year} AND YEAR(o.ship_date) = ${from_year}')],
    ['two periods on one column', DAYS_SQL.replace('WHERE ', 'WHERE YEAR(o.order_date) = ${from_year} AND ')],
  ])('reads nothing from %s', (_label, sql) => {
    expect(extractBlockContract({ name: NAME, sql, declaredOutputs: OUTPUTS, parameters: ['from_year', 'to_year', 'start_date', 'end_date', 'top_n'] }).periodInputs).toBeUndefined();
  });

  it('reads nothing from an input the block does not declare', () => {
    expect(extractBlockContract({ name: NAME, sql: YEARS_SQL, declaredOutputs: OUTPUTS, parameters: ['top_n'] }).periodInputs).toBeUndefined();
  });

  it('shows the inputs on the block card, so a reading can name the block for another period', () => {
    const card = renderCard(buildVocabularyIndex(project(YEARS)).get(REF)!);
    expect(card).toContain(' period set by inputs: year of order_date from from_year to to_year; rows set by input top_n');
    expect(renderCard(buildVocabularyIndex(project(DAYS)).get(REF)!)).toContain(' period set by inputs: order_date from start_date up to end_date (excluded)');
    expect(renderCard(buildVocabularyIndex(project(FIVE)).get(REF)!)).toContain('period set by inputs: year of order_date from from_year to to_year');
    // The reading's rule about such blocks is said only when one is shown: every other project's prompt is unchanged.
    const rule = 'A block whose card says "period set by inputs" also answers its question for another period or number of rows';
    expect(buildIntentSystemPrompt({ cards: card, hasPrior: false, periodInputs: true })).toContain(rule);
    expect(buildIntentSystemPrompt({ cards: '', hasPrior: false })).not.toContain(rule);
    expect(buildIntentSystemPrompt({ cards: '', hasPrior: false })).toContain('If you are not sure the block matches exactly, express the analysis with metric and dimension refs instead.\n4b.');
  });
});

describe('a period maps onto the inputs only exactly', () => {
  const years = contractOf(YEARS).periodInputs![0]!;
  const year = contractOf(YEAR).periodInputs![0]!;
  const days = contractOf(DAYS).periodInputs![0]!;
  const map = (period: BlockContractPeriodInput, start: string, end: string) => periodInputValues(period, { start, end });

  it('a year onto a year input or a year pair; a range onto a pair; any whole days onto a date pair, the end excluded', () => {
    expect(map(year, '1994-01-01', '1995-01-01')).toEqual({ values: { order_year: 1994 } });
    expect(map(years, '1994-01-01', '1995-01-01')).toEqual({ values: { from_year: 1994, to_year: 1994 } });
    expect(map(years, '1995-01-01', '1997-01-01')).toEqual({ values: { from_year: 1995, to_year: 1996 } });
    expect(map(days, '1996-01-01', '1997-01-01')).toEqual({ values: { start_date: '1996-01-01', end_date: '1997-01-01' } });
    expect(map(days, '1996-04-01 00:00:00', '1996-07-01')).toEqual({ values: { start_date: '1996-04-01', end_date: '1996-07-01' } });
  });

  it('refuses what the inputs cannot hold', () => {
    expect(map(years, '1996-04-01', '1996-07-01')).toEqual({ reason: 'from_year and to_year hold whole years, and 1996-04-01 up to 1996-07-01 is not whole years' });
    expect(map(year, '1995-01-01', '1997-01-01')).toEqual({ reason: 'order_year holds one year, and the question asks for 1995 to 1996' });
    expect(map(days, '1996-01-01 08:00:00', '1997-01-01')).toHaveProperty('reason');
    expect(map(years, '1997-01-01', '1996-01-01')).toEqual({ reason: '1997-01-01 up to 1996-01-01 ends before it starts' });
  });
});

describe('a certified block answers another period or top N through its inputs', () => {
  const certifiedFor = (shape: Shape, intent: AnalyticalIntentV1, question: string, override?: Parameters<typeof binder>[1]) => {
    const vocabulary = buildVocabularyIndex(project(shape));
    const bound = binder(shape, override);
    return { prepared: prepareCertified(intent, vocabulary, deps(bound.prepareBlock), question), calls: bound.calls, vocabulary };
  };

  it('YEAR(d) = ${a}: "in 1994" runs with 1994', () => {
    const question = 'Which 5 customers placed the most orders in 1994?';
    const { prepared, calls } = certifiedFor(YEAR, reading({ reading: question, limit: 5, ...inYears(1994, 1994) }), question);
    expect(calls[0]).toEqual({ order_year: 1994, top_n: 5 });
    expect(prepared.candidates).toHaveLength(1);
    expect(prepared.candidates[0]!.params).toEqual([1994, 5]);
    expect(prepared.candidates[0]!.sql).not.toMatch(/AS block\s+WHERE/);
    expect(prepared.candidates[0]!.inputs).toEqual([{ name: 'order_year', value: 1994, source: 'question' }, { name: 'top_n', value: 5, source: 'question' }]);
    expect(prepared.candidates[0]!.proof).toContain('the block\'s order_year set order_date to the period the question asks for (order_year = 1994)');
  });

  it('YEAR(d) BETWEEN ${a} AND ${b}: "top 10 from 1995 to 1996" runs with 1995, 1996 and 10', () => {
    const question = 'Top 10 customers by number of orders from 1995 to 1996';
    const { prepared } = certifiedFor(YEARS, reading({ reading: question, limit: 10, ...inYears(1995, 1996) }), question);
    expect(prepared.candidates.map((candidate) => candidate.params)).toEqual([[1995, 1996, 10]]);
    expect(prepared.candidates[0]!.sql).toMatch(/BETWEEN \$1 AND \$2/);
  });

  it('d >= ${a} AND d < ${b}: "in 1996" runs from 1996-01-01 up to 1997-01-01, and the run is Certified', () => {
    const question = 'Top 5 customers by number of orders in 1996';
    const { prepared } = certifiedFor(DAYS, reading({ reading: question, limit: 5, ...inYears(1996, 1996) }), question);
    expect(prepared.candidates.map((candidate) => candidate.params)).toEqual([['1996-01-01', '1997-01-01', 5]]);
    expect(prepared.candidates[0]!.sql).toMatch(/o\.order_date >= \$1 AND o\.order_date < \$2/);
  });

  it('"Which 10 customers …" runs with top_n = 10, and "Which 5 … in 1994" with 5 and 1994, when the reading has no limit of its own', () => {
    const ten = 'Which 10 customers placed the most orders in 1996?';
    expect(certifiedFor(YEARS, reading({ reading: 'Customers with the most orders in 1996', ...inYears(1996, 1996) }), ten).prepared.candidates.map((candidate) => candidate.params)).toEqual([[1996, 1996, 10]]);
    const five = 'Which 5 customers placed the most orders in 1994?';
    const { prepared } = certifiedFor(YEARS, reading({ reading: 'Customers with the most orders in 1994', ...inYears(1994, 1994) }), five);
    expect(prepared.candidates.map((candidate) => candidate.params)).toEqual([[1994, 1994, 5]]);
    expect(prepared.candidates[0]!.inputs).toContainEqual({ name: 'top_n', value: 5, source: 'question' });
  });

  it('a quarter onto date inputs runs that quarter', () => {
    const question = 'Top 5 customers by number of orders from 1996-04-01 to 1996-06-30';
    const { prepared } = certifiedFor(DAYS, reading({ reading: question, limit: 5, time: { window: { start: '1996-04-01', end: '1996-07-01' } } }), question);
    expect(prepared.candidates.map((candidate) => candidate.params)).toEqual([['1996-04-01', '1996-07-01', 5]]);
  });

  it('a block matched by its measure over its own table takes the period too, and is not used without one', () => {
    const sql = 'SELECT customer_key, COUNT(order_key) AS order_count FROM main.orders WHERE YEAR(order_date) = ${order_year} GROUP BY customer_key ORDER BY order_count DESC LIMIT ${top_n}';
    const shape: Shape = { sql, defaults: { order_year: 1997, top_n: 5 } };
    const source: VocabularySource = {
      ...project(shape),
      metrics: [{ name: 'order_count', model: 'orders', aggregation: 'count', physical: { relation: 'main.orders', column: 'order_key', aggregate: 'count' } }],
      entities: [{ name: 'customer', model: 'orders', type: 'foreign', physical: { relation: 'main.orders', column: 'customer_key' } }],
    };
    source.blocks![0]!.contract = extractBlockContract({ name: NAME, domain: 'sales', sql, parameters: ['order_year', 'top_n'] });
    const vocabulary = buildVocabularyIndex(source);
    const byMetric = (time: AnalyticalIntentV1['time']) => {
      const parsed = parseIntent({ version: 1, kind: 'analytics', reading: 'Top 5 customers by orders in 1994', measures: [{ ref: 'metric:orders.order_count' }], groupBy: [{ ref: 'entity:orders.customer', role: 'key' }], display: [], filters: [], unresolved: [], provenance: {}, expectedShape: 'ranking', ordering: { ref: 'metric:orders.order_count', direction: 'desc' }, limit: 5, ...(time ? { time } : {}) });
      if (!parsed.intent) throw new Error(parsed.errors.map((error) => error.message).join('; '));
      return parsed.intent;
    };
    const asked = byMetric({ ref: 'dimension:orders.order_date', window: { start: '1994-01-01', end: '1995-01-01' } });
    expect(entails(vocabulary.get(REF)!, asked, vocabulary)).toMatchObject({ ok: true, inputWindow: { column: 'order_date', values: { order_year: 1994 } } });
    expect(prepareCertified(asked, vocabulary, deps(binder(shape).prepareBlock), 'Top 5 customers by orders in 1994').candidates.map((candidate) => candidate.params)).toEqual([[1994, 5]]);
    // With no period asked, the block's default year is a restriction the question did not ask for.
    expect(entails(vocabulary.get(REF)!, byMetric(undefined), vocabulary).missing.join(' ')).toMatch(/also filters rows by YEAR\(order_date\) = \$\{order_year\}/);
    // Another time axis is not the period the inputs set.
    expect(entails(vocabulary.get(REF)!, byMetric({ ref: 'dimension:orders.ship_date', window: { start: '1994-01-01', end: '1995-01-01' } }), vocabulary).ok).toBe(false);
  });

  describe('is not Certified when the period or N cannot be applied exactly', () => {
    const refusedFor = (shape: Shape, intent: AnalyticalIntentV1, question: string, override?: Parameters<typeof binder>[1]) => {
      const { prepared } = certifiedFor(shape, intent, question, override);
      expect(prepared.candidates).toEqual([]);
      return prepared.refusals.map((refusal) => refusal.message).join(' | ');
    };

    it('a quarter onto year inputs', () => {
      const question = 'Top 5 customers by number of orders in the second quarter of 1996';
      expect(refusedFor(YEARS, reading({ reading: question, limit: 5, time: { window: { start: '1996-04-01', end: '1996-07-01' } } }), question))
        .toContain('cannot hold 1996-04-01 up to 1996-07-01 exactly: from_year and to_year hold whole years');
    });

    it('a range of years onto one year input', () => {
      const question = 'Top 5 customers by number of orders from 1995 to 1996';
      expect(refusedFor(YEAR, reading({ reading: question, limit: 5, ...inYears(1995, 1996) }), question)).toContain('order_year holds one year, and the question asks for 1995 to 1996');
    });

    it('a relative year onto year inputs', () => {
      const question = 'Top 5 customers by number of orders last year';
      expect(refusedFor(YEARS, reading({ reading: question, limit: 5, ...inYears(2025, 2025) }), question)).toContain('the question does not state 2025 as a year');
    });

    it('a time axis that is not the column the inputs bound', () => {
      const question = 'Top 5 customers by number of orders shipped in 1996';
      expect(refusedFor(YEARS, reading({ reading: question, limit: 5, time: { ref: 'dimension:orders.ship_date', window: { start: '1996-01-01', end: '1997-01-01' } } }), question))
        .toContain('the block has no output for the time window');
    });

    it('a literal LIMIT 5 asked for the top 10', () => {
      const question = 'Top 10 customers by number of orders in 1996';
      expect(refusedFor(FIVE, reading({ reading: question, limit: 10, ...inYears(1996, 1996) }), question)).toContain('the block returns 5 rows; the question asks for 10');
    });

    it('"Which 10 customers …" on a literal LIMIT 5, the reading with or without a limit', () => {
      const question = 'Which 10 customers placed the most orders in 1996?';
      expect(refusedFor(FIVE, reading({ reading: 'Customers with the most orders in 1996', ...inYears(1996, 1996) }), question)).toContain('the question asks for 10 rows, but the saved query returns 5');
      expect(refusedFor(FIVE, reading({ reading: question, limit: 10, ...inYears(1996, 1996) }), question)).toContain('the block returns 5 rows; the question asks for 10');
    });

    it('a host that did not bind the values the period set', () => {
      const question = 'Top 5 customers by number of orders in 1994';
      expect(refusedFor(YEARS, reading({ reading: question, limit: 5, ...inYears(1994, 1994) }), question, (values) => ({ ...values, from_year: 1997, to_year: 1997 })))
        .toContain('the question\'s period sets from_year = 1994, but the saved query ran with from_year = 1997');
    });

    it('a pair bound backwards ("from 1997 to 1996")', () => {
      const question = 'Top 5 customers by number of orders from 1997 to 1996';
      expect(refusedFor(YEARS, reading({ reading: question }), question, (values) => ({ ...values, from_year: 1997, to_year: 1996 })))
        .toContain('the saved query would run from_year = 1997 to to_year = 1996, which ends before it starts');
    });
  });

  it('a question with no period runs the defaults; a block fixed to a literal year still answers that year', () => {
    const question = 'Top customers by number of orders';
    const { prepared } = certifiedFor(YEARS, reading({ reading: question }), question);
    expect(prepared.candidates.map((candidate) => candidate.params)).toEqual([[1997, 1997, 5]]);

    const literal: Shape = { sql: YEARS_SQL.replace('BETWEEN ${from_year} AND ${to_year}', '= 1997'), defaults: { top_n: 5 } };
    expect(contractOf(literal).periods).toEqual([{ column: 'order_date', start: '1997-01-01', end: '1998-01-01' }]);
    const own = certifiedFor(literal, reading({ reading: 'Top 5 customers by number of orders in 1997', limit: 5, ...inYears(1997, 1997) }), 'Top 5 customers by number of orders in 1997');
    expect(own.prepared.candidates.map((candidate) => candidate.params)).toEqual([[5]]);
    const other = certifiedFor(literal, reading({ reading: 'Top 5 customers by number of orders in 1996', limit: 5, ...inYears(1996, 1996) }), 'Top 5 customers by number of orders in 1996');
    expect(other.prepared.candidates).toEqual([]);
  });
});

describe('Ask, reading an unlisted wording with the AI', () => {
  const LISTED = 'Top 5 customers by number of orders in 1997';
  /** A recorded reading per question: the model names the block, with the period and the row count. */
  const READINGS: Record<string, object> = {
    'Which 5 customers placed the most orders in 1994?': { reading: 'The 5 customers with the most orders in 1994', limit: 5, time: { window: { start: '1994-01-01', end: '1995-01-01', expression: 'in 1994' } } },
    'Which 5 customers placed the most orders in the second quarter of 1996?': { reading: 'The 5 customers with the most orders in Q2 1996', limit: 5, time: { window: { start: '1996-04-01', end: '1996-07-01', expression: 'second quarter of 1996' } } },
  };
  const provider = (prompts: string[]): AgentProvider => ({
    name: 'ollama', available: async () => true,
    generate: async (messages: AgentMessage[]) => {
      prompts.push(messages[0]?.content ?? '');
      const question = messages.find((message) => message.content.startsWith('QUESTION: '))?.content.slice('QUESTION: '.length) ?? '';
      const read = READINGS[question];
      if (!read) return 'NO_SQL';
      return JSON.stringify({ version: 1, kind: 'analytics', measures: [{ ref: REF }], groupBy: [], display: [], filters: [], unresolved: [], provenance: { [REF]: 'q:customers placed the most orders' }, expectedShape: 'ranking', ...read });
    },
  });
  const asker = () => {
    const prompts: string[] = [];
    const ran: Array<{ sql: string; params: unknown[] }> = [];
    const vocabulary = buildVocabularyIndex(project(YEARS, [LISTED]));
    const ask = (question: string) => runAskPipeline({
      question, vocabulary, provider: provider(prompts), explorationAuto: true, clauseCoverage: false,
      prepareDeps: {
        compileSemantic: async () => { throw new Error('no semantic layer'); },
        prepareBlock: binder(YEARS).prepareBlock,
        draftSql: async () => ({ sql: 'SELECT customer_key, COUNT(*) AS order_count FROM main.orders GROUP BY customer_key ORDER BY order_count DESC LIMIT 5', relations: ['main.orders'], proof: ['drafted'] }),
      },
      executeDeps: {
        run: async (sql, params) => {
          ran.push({ sql, params: params ?? [] });
          return { columns: OUTPUTS, rows: [{ customer_key: 1, customer: 'customer one', order_count: 9 }], rowCount: 1, executionTimeMs: 1 };
        },
      },
    });
    return { ask, ran, prompts };
  };

  it('names the block for another year and runs it Certified with that year; the prompt says the inputs set the period', async () => {
    const { ask, ran, prompts } = asker();
    const answered = await ask('Which 5 customers placed the most orders in 1994?');
    expect(answered.kind === 'answered' && answered.candidate.trust).toBe('certified');
    expect(ran.at(-1)?.params).toEqual([1994, 1994, 5]);
    expect(answered.kind === 'answered' && answered.text).toContain('The saved query ran with from_year = 1994, to_year = 1994 and top_n = 5 (from the question).');
    expect(prompts[0]).toContain('A block whose card says "period set by inputs" also answers its question for another period or number of rows');
    expect(prompts[0]).toContain('period set by inputs: year of order_date from from_year to to_year; rows set by input top_n');
  });

  it('a quarter on year inputs is not Certified', async () => {
    const { ask } = asker();
    const answered = await ask('Which 5 customers placed the most orders in the second quarter of 1996?');
    expect(answered.kind === 'answered' && answered.candidate.trust).not.toBe('certified');
  });

  it('the listed question still runs its own values without the model', async () => {
    const { ask, ran, prompts } = asker();
    const answered = await ask(LISTED);
    expect(answered.kind === 'answered' && answered.candidate.trust).toBe('certified');
    expect(ran.at(-1)?.params).toEqual([1997, 1997, 5]);
    expect(prompts).toEqual([]);
  });
});
