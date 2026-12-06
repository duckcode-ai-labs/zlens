import { describe, expect, it } from 'vitest';
import { checkCalculatedMetric, checkMetricExpression, calculatedMetricAdditivity, isCalculationColumnName, isDateColumn, metricDateColumns, metricTimeDimension } from './metric-expression.js';
import { SemanticLayer, parseMetricDefinition } from './semantic-layer.js';
import { listDialectDrivers } from './sql-dialect.js';

// The UCI Online Retail II shape: one row per invoice line.
const RETAIL = ['invoice', 'stock_code', 'description', 'quantity', 'invoice_date', 'price', 'customer_id', 'country'];

const ok = (text: string, columns = RETAIL) => {
  const result = checkMetricExpression(text, columns, 'online_retail_lines');
  if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
  return result;
};
const refused = (text: string, columns = RETAIL) => {
  const result = checkMetricExpression(text, columns, 'online_retail_lines');
  if (result.ok) throw new Error(`expected a refusal, got: ${result.sql}`);
  return result.message;
};

describe('a calculation over the columns of one table', () => {
  it('parses plain arithmetic and writes it back from the parse, not as typed', () => {
    expect(ok('quantity*price')).toEqual({ ok: true, sql: 'quantity * price', columns: ['quantity', 'price'], warnings: [] });
    expect(ok('  QUANTITY   *  Price ').sql).toBe('quantity * price');
    expect(ok('(quantity * price) - coalesce(quantity, 0) * 0.5').sql).toBe('(quantity * price) - COALESCE(quantity, 0) * 0.5');
    expect(ok('round(abs(price), 2) + nullif(quantity, 0)').sql).toBe('ROUND(ABS(price), 2) + NULLIF(quantity, 0)');
    expect(ok('-quantity * price').sql).toBe('-quantity * price');
    expect(ok('+price').sql).toBe('price');
    expect(ok('.5 * price').sql).toBe('.5 * price');
    expect(ok('quantity * price').columns).toEqual(['quantity', 'price']);
  });

  it('keeps the table\'s own letter case for a column (Snowflake names columns in capitals)', () => {
    expect(ok('quantity * price', ['QUANTITY', 'PRICE']).sql).toBe('QUANTITY * PRICE');
  });

  it('never writes two minus signs in a row, which SQL reads as a comment', () => {
    expect(ok('quantity - -price').sql).toBe('quantity - -price');
    expect(ok('- -price').sql).toBe('-(-price)');
    expect(ok('- - -price').sql).toBe('-(-(-price))');
    expect(ok('-(-price)').sql).toBe('-(-price)');
    for (const text of ['- -price', 'quantity - -price', '- - -price']) expect(ok(text).sql).not.toContain('--');
  });

  it('refuses statements, subqueries, other tables, text and anything that is not arithmetic, in plain words', () => {
    expect(refused('quantity * price; drop table x')).toBe('A calculation is one expression; it cannot contain ";".');
    expect(refused('(select max(price) from online_retail_lines)')).toMatch(/cannot contain SQL words such as SELECT/);
    expect(refused('quantity * other_table.price')).toMatch(/names another table or schema/);
    expect(refused('quantity * main.online_retail_lines.price')).toMatch(/names another table or schema/);
    expect(refused("quantity * 'x'")).toMatch(/cannot contain text in quotes/);
    expect(refused('quantity * "price"')).toMatch(/cannot contain quoted names/);
    expect(refused('quantity * [price]')).toMatch(/cannot contain quoted names/);
    expect(refused('quantity * `price`')).toMatch(/cannot contain quoted names/);
    expect(refused('quantity--price')).toBe('A calculation cannot contain comments.');
    expect(refused('quantity /* x */ * price')).toBe('A calculation cannot contain comments.');
    expect(refused('quantity % 2')).toMatch(/"%" is not allowed/);
    expect(refused('quantity || price')).toMatch(/"\|" is not allowed/);
    expect(refused('quantity = price')).toMatch(/"=" is not allowed/);
    expect(refused('case when quantity > 0 then price end')).toMatch(/cannot contain SQL words such as CASE/);
    expect(refused('cast(price as int)')).toMatch(/cast\(…\) is not allowed/);
    expect(refused('upper(description)')).toMatch(/upper\(…\) is not allowed\. A calculation can use COALESCE, NULLIF, ABS, ROUND/);
    expect(refused('sum(quantity * price)')).toMatch(/SUM\(…\) cannot be used inside the calculation: choose the aggregation above/);
  });

  it('refuses a name that is not a column of the table, and a calculation with no column', () => {
    expect(refused('quantity * unit_price')).toBe('"unit_price" is not a column of the table online_retail_lines.');
    expect(refused('2 * 3')).toBe('A calculation needs at least one column of the table online_retail_lines.');
    expect(refused('')).toMatch(/Write a calculation/);
    expect(refused('x'.repeat(501))).toMatch(/at most 500 characters/);
  });

  it('refuses broken arithmetic with a message that says what is missing', () => {
    expect(refused('quantity *')).toMatch(/ends too early/);
    expect(refused('(quantity * price')).toMatch(/"\(" is not closed/);
    expect(refused('quantity * price)')).toMatch(/"\)" without its "\("/);
    expect(refused('quantity price')).toMatch(/Something is missing between the parts/);
    expect(refused('quantity * ()')).toMatch(/A column or number is missing before "\)"/);
    expect(refused('2price')).toMatch(/not a number or a column name/);
    expect(refused('1e5 * price')).toMatch(/not a number or a column name/);
  });

  it('checks how many values each allowed function takes; ROUND needs its decimals for SQL Server', () => {
    expect(refused('abs(quantity, price)')).toBe('ABS takes 1 value, for example ABS(quantity).');
    expect(refused('nullif(quantity)')).toBe('NULLIF takes 2 values, for example NULLIF(units, 0).');
    expect(refused('coalesce(price)')).toBe('COALESCE takes 2 to 8 values, for example COALESCE(discount, 0).');
    expect(refused('round(price)')).toBe('ROUND takes 2 values, for example ROUND(price, 2).');
    expect(refused('round(price, quantity)')).toMatch(/whole number of decimals/);
    expect(refused('round(price, 1.5)')).toMatch(/whole number of decimals/);
  });

  it('refuses a column whose name SQL also uses as a word, or two columns that differ only in case', () => {
    expect(isCalculationColumnName('quantity')).toBe(true);
    expect(isCalculationColumnName('year')).toBe(false);
    expect(isCalculationColumnName('Customer ID')).toBe(false);
    expect(refused('quantity * year', [...RETAIL, 'year'])).toMatch(/The column "year" has a name SQL also uses as a word/);
    expect(refused('quantity * price', ['quantity', 'price', 'PRICE'])).toMatch(/two columns named "price"/);
  });

  it('notes, without refusing, that whole-number division drops decimals on some warehouses', () => {
    expect(ok('price / nullif(quantity, 0)').warnings[0]).toMatch(/drops the decimals on PostgreSQL, SQL Server, SQLite, Redshift and Trino/);
  });

  it('does not hang on deep nesting', () => {
    expect(refused(`${'('.repeat(40)}price${')'.repeat(40)}`)).toBe('The calculation is nested too deeply.');
  });
});

describe('a calculated metric', () => {
  it('takes its additivity from the aggregation: a sum or count adds up, an average, minimum or maximum does not', () => {
    expect(calculatedMetricAdditivity('sum')).toBe('additive');
    expect(calculatedMetricAdditivity('count')).toBe('additive');
    expect(calculatedMetricAdditivity('avg')).toBe('non_additive');
    expect(calculatedMetricAdditivity('min')).toBe('non_additive');
    expect(calculatedMetricAdditivity('max')).toBe('non_additive');
    expect(checkCalculatedMetric({ aggregation: 'sum', expression: 'quantity * price', columns: RETAIL })).toEqual({
      ok: true, aggregation: 'sum', sql: 'quantity * price', aggregateSql: 'SUM(quantity * price)', additivity: 'additive', columns: ['quantity', 'price'], warnings: [],
    });
    expect(checkCalculatedMetric({ aggregation: 'AVG', expression: 'quantity * price', columns: RETAIL })).toMatchObject({ ok: true, aggregation: 'avg', additivity: 'non_additive' });
    expect(checkCalculatedMetric({ aggregation: 'count_distinct', expression: 'quantity', columns: RETAIL })).toEqual({ ok: false, message: 'A calculation is aggregated with one of: sum, avg, min, max, count.' });
  });

  it('is stored like any metric file (sql + type) and compiles on every dialect the engine supports', () => {
    const checked = checkCalculatedMetric({ aggregation: 'sum', expression: 'quantity * price', columns: RETAIL });
    if (!checked.ok) throw new Error(checked.message);
    // What the server writes to semantic-layer/metrics/revenue.yaml, read back by the loader.
    const revenue = parseMetricDefinition({ name: 'revenue', label: 'Revenue', description: 'Quantity times price, every invoice line.', domain: 'retail', sql: checked.sql, type: checked.aggregation, table: 'online_retail_lines' });
    expect(revenue).toMatchObject({ sql: 'quantity * price', type: 'sum', table: 'online_retail_lines' });
    expect(revenue.metricType).toBeUndefined();
    const layer = new SemanticLayer({
      metrics: [revenue],
      dimensions: [
        { name: 'country', label: 'Country', description: '', sql: 'country', type: 'string', table: 'online_retail_lines' },
        { name: 'invoice_date', label: 'Invoice date', description: '', sql: 'invoice_date', type: 'date', table: 'online_retail_lines' },
      ],
    });
    const drivers = listDialectDrivers();
    expect(drivers.length).toBeGreaterThanOrEqual(10);
    for (const driver of drivers) {
      const composed = layer.composeQuery({ metrics: ['revenue'], dimensions: ['country'], timeDimension: { name: 'invoice_date', granularity: 'month' }, driver });
      expect(composed, driver).not.toBeNull();
      expect(composed!.sql, driver).toContain('SUM(quantity * price) AS revenue');
      expect(composed!.sql, driver).not.toMatch(/;|--/);
    }
  });

  it('every allowed function compiles unchanged on every dialect', () => {
    const checked = checkCalculatedMetric({ aggregation: 'avg', expression: 'round(abs(coalesce(price, 0) * quantity) / nullif(quantity, 0), 2)', columns: RETAIL });
    if (!checked.ok) throw new Error(checked.message);
    const layer = new SemanticLayer({ metrics: [parseMetricDefinition({ name: 'avg_line', sql: checked.sql, type: checked.aggregation, table: 'online_retail_lines' })], dimensions: [] });
    for (const driver of listDialectDrivers()) {
      expect(layer.composeQuery({ metrics: ['avg_line'], dimensions: [], driver })?.sql, driver).toContain('AVG(ROUND(ABS(COALESCE(price, 0) * quantity) / NULLIF(quantity, 0), 2)) AS avg_line');
    }
  });
});

/**
 * B6 (a), internal test 1: a calculated metric saved from Modeling → New metric had no time dimension, so "revenue by
 * month" read the raw date column and was answered with SQL the AI wrote. The form now saves one for the date column
 * the person picks, or uses the table's own.
 */
describe('the date a new metric is saved with', () => {
  it('offers date and time columns, and text columns whose name says date', () => {
    for (const column of [
      { name: 'invoice_date', type: 'DATE' }, { name: 'loaded', type: 'TIMESTAMP_NTZ' }, { name: 'ts', type: 'timestamp with time zone' },
      { name: 'invoice_date', type: 'TEXT' }, { name: 'created_at' }, { name: 'order_day', type: 'varchar' }, { name: 'date_key', type: 'string' },
    ]) expect(isDateColumn(column), JSON.stringify(column)).toBe(true);
    for (const column of [
      { name: 'quantity', type: 'INTEGER' }, { name: 'price', type: 'REAL' }, { name: 'country', type: 'TEXT' },
      { name: 'date_key', type: 'NUMBER' }, { name: 'update_count' }, { name: 'candidate' },
    ]) expect(isDateColumn(column), JSON.stringify(column)).toBe(false);
  });

  it('offers only date columns whose name SQL reads without quotes, so the first plain one is chosen; a column named date is offered', () => {
    // The dimension file stores the name as it stands, and the semantic layer puts it into SQL unquoted.
    const offered = metricDateColumns([
      { name: 'Order Date', type: 'DATE' }, { name: 'Shipped-At', type: 'TIMESTAMP' }, { name: '2nd_date', type: 'DATE' },
      { name: 'date', type: 'TEXT' }, { name: 'amount', type: 'REAL' }, { name: 'shipped_at', type: 'TIMESTAMP' },
    ]);
    expect(offered.map((column) => column.name)).toEqual(['date', 'shipped_at']);
    expect(metricDateColumns([{ name: 'Order Date', type: 'DATE' }])).toEqual([]);
  });

  it('a new time dimension named after the column, on the metric\'s table', () => {
    expect(metricTimeDimension({ table: 'main.online_retail_lines', column: 'invoice_date', metric: 'revenue', domain: 'retail', dimensions: [] })).toEqual({
      create: {
        name: 'invoice_date', label: 'Invoice date', domain: 'retail', sql: 'invoice_date', type: 'date', table: 'main.online_retail_lines', isTimeDimension: true,
        description: 'The date of each row of main.online_retail_lines, saved with the metric revenue for questions by day, week, month or year.',
      },
    });
  });

  it('the table\'s own dimension on that column, however it is written; never a second one', () => {
    for (const existing of [
      { name: 'order_day', table: 'main.online_retail_lines', sql: 'invoice_date' },
      { name: 'order_day', table: 'online_retail_lines', sql: '"INVOICE_DATE"' },
      { name: 'order_day', table: '"MAIN"."ONLINE_RETAIL_LINES"', expr: 'online_retail_lines.invoice_date', sql: 'ignored' },
      { name: 'invoice_date', table: 'main.online_retail_lines' },
    ]) {
      expect(metricTimeDimension({ table: 'main.online_retail_lines', column: 'INVOICE_DATE', metric: 'revenue', dimensions: [existing] }), JSON.stringify(existing))
        .toEqual({ existing: existing.name });
    }
  });

  it('a name another table\'s dimension or a file already uses gets the table\'s name in front', () => {
    const elsewhere = [{ name: 'invoice_date', table: 'main.invoices', sql: 'invoice_date' }];
    const made = metricTimeDimension({ table: 'main.online_retail_lines', column: 'invoice_date', metric: 'revenue', dimensions: elsewhere });
    expect(made).toMatchObject({ create: { name: 'online_retail_lines_invoice_date', sql: 'invoice_date', table: 'main.online_retail_lines' } });
    const taken = new Set(['invoice_date', 'online_retail_lines_invoice_date']);
    expect(metricTimeDimension({ table: 'main.online_retail_lines', column: 'invoice_date', metric: 'revenue', dimensions: [], nameTaken: (name) => taken.has(name) }))
      .toMatchObject({ create: { name: 'online_retail_lines_invoice_date_2' } });
    // A dimension on another column of the same table is not the date's.
    expect(metricTimeDimension({ table: 'main.online_retail_lines', column: 'invoice_date', metric: 'revenue', dimensions: [{ name: 'country', table: 'main.online_retail_lines', sql: 'country' }] }))
      .toMatchObject({ create: { name: 'invoice_date' } });
  });
});
