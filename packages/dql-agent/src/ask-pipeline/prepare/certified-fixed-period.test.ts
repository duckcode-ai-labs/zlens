import { describe, expect, it } from 'vitest';
import { extractBlockContract } from '../block-contract.js';
import { parseIntent, type AnalyticalIntentV1 } from '../intent.js';
import { buildVocabularyIndex, type VocabularySource } from '../vocabulary.js';
import { entails, prepareCertified } from './certified.js';
import type { PrepareDeps } from './types.js';

/**
 * B26, on a public ERP sample: a certified query fixed to the first quarter of 2025 was never used for "net sales in
 * the first quarter of 2025". Read by its metric and period, the question's window was not counted as asking for the
 * query's two date bounds; and the certified query the reading named could not be prepared, which ended the
 * certified tier without a re-read.
 */

const Q1 = "SELECT SUM(net_sales) AS net_sales FROM erp.sales_lines WHERE order_date >= '2025-01-01' AND order_date < '2025-04-01'";
const block = (name: string, sql: string) => ({ name, certified: true, sql, contract: extractBlockContract({ name, sql }) });
const vocabularyWith = (blocks: VocabularySource['blocks'], axisRelation = 'erp.sales_lines') => buildVocabularyIndex({
  metrics: [{ name: 'net_sales', model: 'sales_lines', aggregation: 'sum', physical: { relation: 'erp.sales_lines', expr: '"sales_lines"."net_sales"', aggregate: 'sum' } }],
  dimensions: [{ name: 'order_date', model: 'sales_lines', dataType: 'date', isTime: true, physical: { relation: axisRelation, column: 'order_date' } }],
  blocks,
});
const netSalesIn = (start: string, end: string, measure = 'metric:sales_lines.net_sales'): AnalyticalIntentV1 => {
  const parsed = parseIntent({
    version: 1, kind: 'analytics', reading: 'Net sales in the period', display: [], unresolved: [], provenance: {}, expectedShape: 'scalar',
    measures: [{ ref: measure }], groupBy: [], filters: [],
    time: { ref: 'dimension:sales_lines.order_date', window: { start, end } },
  });
  if (!parsed.intent) throw new Error(parsed.errors.map((error) => error.message).join('; '));
  return parsed.intent;
};
const SQL_REF = 'block:global.Net sales Q1 2025 (SQL)';

describe('a certified query fixed to exactly the period the question asks for', () => {
  it('answers the metric read over that window: its two date bounds are the window', () => {
    const vocabulary = vocabularyWith([block('Net sales Q1 2025 (SQL)', Q1)]);
    const verdict = entails(vocabulary.get(SQL_REF)!, netSalesIn('2025-01-01', '2025-04-01'), vocabulary);
    expect(verdict).toMatchObject({ ok: true, missing: [], fixedWindow: { column: 'order_date', start: '2025-01-01', end: '2025-04-01' } });
    expect(verdict.caveats).toContain('the block is fixed to order_date from 2025-01-01 up to 2025-04-01, the period the question asks for');
  });

  it('is refused for any other window, a time axis on another table, or a bound that is not the start of the day', () => {
    const vocabulary = vocabularyWith([block('Net sales Q1 2025 (SQL)', Q1)]);
    const second = entails(vocabulary.get(SQL_REF)!, netSalesIn('2025-04-01', '2025-07-01'), vocabulary);
    expect(second.ok).toBe(false);
    expect(second.missing.join(' ')).toMatch(/only counts rows where order_date >= '2025-01-01', which the question did not ask for/);

    const elsewhere = vocabularyWith([block('Net sales Q1 2025 (SQL)', Q1)], 'erp.sales_orders');
    expect(entails(elsewhere.get(SQL_REF)!, netSalesIn('2025-01-01', '2025-04-01'), elsewhere).ok).toBe(false);

    const morning = vocabularyWith([block('Net sales Q1 2025 (SQL)', Q1.replace("'2025-01-01'", "'2025-01-01 08:00:00'"))]);
    expect(entails(morning.get(SQL_REF)!, netSalesIn('2025-01-01', '2025-04-01'), morning).ok).toBe(false);
  });
});

describe('a certified query the reading names that cannot be prepared', () => {
  const NAMED = 'block:global.Net sales, first quarter of 2025';
  const unpreparable: PrepareDeps = {
    joinPath: () => undefined,
    prepareBlock: (ref) => (ref === NAMED ? { error: 'Unknown semantic reference: net_sales_retired' } : undefined),
  };
  const naming = (vocabulary: ReturnType<typeof vocabularyWith>) => {
    const parsed = parseIntent({ version: 1, kind: 'analytics', reading: 'Net sales in the first quarter of 2025', display: [], unresolved: [], provenance: {}, expectedShape: 'scalar', measures: [{ ref: NAMED }], groupBy: [], filters: [] });
    if (!parsed.intent || !vocabulary.get(NAMED)) throw new Error('the reading should name the query');
    return parsed.intent;
  };
  const semantic = { name: 'Net sales, first quarter of 2025', certified: true, contract: extractBlockContract({ name: 'Net sales, first quarter of 2025', declaredOutputs: ['net_sales'] }) };

  it('goes back to the one re-read when other certified queries could answer it', () => {
    const vocabulary = vocabularyWith([semantic, block('Net sales Q1 2025 (SQL)', Q1)]);
    const prepared = prepareCertified(naming(vocabulary), vocabulary, unpreparable);
    expect(prepared.candidates).toEqual([]);
    expect(prepared.refusals).toEqual([expect.objectContaining({ tier: 'certified', code: 'block_not_applicable', repairable: true, message: expect.stringMatching(/^block:global\.Net sales, first quarter of 2025: its parameters could not be bound: Unknown semantic reference/) })]);
    // The re-read's metric and period are answered by the other certified query.
    const reread = prepareCertified(netSalesIn('2025-01-01', '2025-04-01'), vocabulary, unpreparable);
    expect(reread.candidates.map((candidate) => candidate.sourceRef)).toEqual([SQL_REF]);
  });

  it('stays the final word when it is the only certified query', () => {
    const vocabulary = vocabularyWith([semantic]);
    const prepared = prepareCertified(naming(vocabulary), vocabulary, unpreparable);
    expect(prepared.refusals).toEqual([expect.objectContaining({ code: 'block_not_applicable', repairable: false })]);
  });
});
