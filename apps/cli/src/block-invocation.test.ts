import { describe, expect, it } from 'vitest';
import { prepareBlockInvocation } from './block-invocation.js';

const SOURCE = `block "Top revenue" {
  domain = "sales"
  type = "custom"
  params {
    start_date: date
    top_n: number = 10
    region_set: string[] = ["Central"]
  }
  query = """
    SELECT region, revenue FROM revenue
    WHERE occurred_at >= ${'${start_date}'}
      AND region IN (${ '${region_set}' })
    LIMIT ${'${top_n}'}
  """
}`;

describe('prepareBlockInvocation', () => {
  it('uses explicit values over defaults and records their source', () => {
    const invocation = prepareBlockInvocation({
      source: SOURCE,
      parameters: { start_date: '2026-01-01', top_n: '25', region_set: 'East, West' },
      surface: 'mcp',
    });

    expect(invocation).toMatchObject({
      values: { start_date: '2026-01-01', top_n: 25, region_set: ['East', 'West'] },
      unresolvedParameters: [],
      errors: [],
    });
    expect(invocation.resolvedParameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'top_n', value: 25, source: 'explicit' }),
    ]));
  });

  it('uses high-confidence question values but asks for missing required values', () => {
    const invocation = prepareBlockInvocation({
      source: SOURCE,
      question: 'Show the top 3 revenue regions',
      surface: 'ask_ai',
    });

    expect(invocation.values.top_n).toBe(3);
    expect(invocation.resolvedParameters).toContainEqual(
      expect.objectContaining({ name: 'top_n', source: 'question' }),
    );
    expect(invocation.unresolvedParameters).toEqual(['start_date']);
  });

  describe('a range of years and a row count from the question', () => {
    const RANGE = `block "Top customers by number of orders" {
  type = "custom"
  params {
    from_year = 1997
    to_year = 1997
    top_n = 5
    customer_tier = "gold"
  }
  query = """
    SELECT customer_key, COUNT(*) AS order_count FROM orders
    WHERE EXTRACT(YEAR FROM order_date) BETWEEN ${'${from_year}'} AND ${'${to_year}'} AND tier = ${'${customer_tier}'}
    GROUP BY customer_key ORDER BY order_count DESC LIMIT ${'${top_n}'}
  """
}`;
    const values = (question: string, source = RANGE) => prepareBlockInvocation({ source, question, surface: 'ask_ai' }).values;

    it('one year fills both ends of the range', () => {
      expect(values('Top 5 customers by number of orders in 1996')).toEqual({ from_year: 1996, to_year: 1996, top_n: 5, customer_tier: 'gold' });
    });

    it('two years fill the range and leave the row count alone: top_n holds "to", but a row count is never a year', () => {
      expect(values('Customers by number of orders from 1995 to 1996')).toEqual({ from_year: 1995, to_year: 1996, top_n: 5, customer_tier: 'gold' });
      expect(values('Top 10 customers by number of orders from 1995 to 1996')).toEqual({ from_year: 1995, to_year: 1996, top_n: 10, customer_tier: 'gold' });
    });

    it('the later year stated first still starts the range at the earlier one: never BETWEEN 1997 AND 1996', () => {
      expect(values('Top 10 customers by number of orders from 1997 to 1996')).toEqual({ from_year: 1996, to_year: 1997, top_n: 10, customer_tier: 'gold' });
    });

    it('a bare count before the things ranked fills the row count; a count of months or a period never does', () => {
      expect(values('Which 10 customers placed the most orders from 1995 to 1996')).toEqual({ from_year: 1995, to_year: 1996, top_n: 10, customer_tier: 'gold' });
      expect(values('Which 3 months had the most orders in 1996')).toMatchObject({ top_n: 5 });
      expect(values('Customers by number of orders over the last 3 months')).toMatchObject({ top_n: 5 });
    });

    it('an input with "to" or "end" inside a word is not the end of a range', () => {
      const source = RANGE.replace(/customer_tier/g, 'vendor_total');
      expect(values('Customers by number of orders from 1995 to 1996', source)).toMatchObject({ vendor_total: 'gold' });
    });

    it('the input a LIMIT is bound to takes the question\'s row count, whatever it is called', () => {
      const source = RANGE.replace(/top_n/g, 'row_count');
      expect(values('Top 3 customers by number of orders from 1995 to 1996', source)).toMatchObject({ row_count: 3, from_year: 1995, to_year: 1996 });
      expect(values('Customers by number of orders from 1995 to 1996', source)).toMatchObject({ row_count: 5 });
    });
  });

  it('AGT-012 preserves prior-result provenance supplied by the governed planner', () => {
    const invocation = prepareBlockInvocation({
      source: SOURCE,
      parameters: { start_date: '2026-01-01', region_set: ['East'] },
      parameterSources: { start_date: 'question', region_set: 'prior_result' },
      question: 'Use this region from the previous result',
      surface: 'ask_ai',
    });

    expect(invocation.resolvedParameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'start_date', value: '2026-01-01', source: 'question' }),
      expect.objectContaining({ name: 'region_set', value: ['East'], source: 'prior_result' }),
    ]));
  });
});
