import { describe, expect, it } from 'vitest';
import { keepRightChecks } from './snowflake-keep-right-checks.js';

/**
 * What the keep-right check watches in a certified answer's SQL (the ZLens app for Snowflake): the columns it
 * references per table, its equality joins per side, whether it uses a relative date, and the latest date it filters
 * up to with its inputs at their defaults. Made-up names.
 */
describe('keepRightChecks', () => {
  it('lists the columns it references per table, with aliases resolved and names as Snowflake stores them', () => {
    const checks = keepRightChecks(`SELECT c.region, SUM(s.net_sales) AS total
FROM sales.retail.sales_lines s
JOIN SALES.RETAIL."Customers" c ON s.customer_id = c.customer_id
WHERE c."Flag" = 'Y'
GROUP BY c.region
ORDER BY total`);
    expect(checks.parsed).toBe(true);
    // TOTAL is only an output alias: listed for both tables, found absent at the baseline, and never judged.
    expect(checks.tables).toEqual({
      'SALES.RETAIL."Customers"': ['CUSTOMER_ID', 'Flag', 'REGION', 'TOTAL'],
      'SALES.RETAIL.SALES_LINES': ['CUSTOMER_ID', 'NET_SALES', 'TOTAL'],
    });
  });

  it('gives an unqualified column to each table of its own query, never a date part', () => {
    const checks = keepRightChecks(`SELECT region, SUM(amount) AS total, DATEADD(day, -1, MAX(sold_at)) AS last_day
FROM db.s.sales JOIN db.s.stores ON sales.store_id = stores.id
GROUP BY region ORDER BY total`);
    // The check compares each table with what it had at approval, so a table that never had REGION (or TOTAL, an
    // output alias only) is not judged on it.
    expect(checks.tables!['DB.S.SALES']).toEqual(['AMOUNT', 'REGION', 'SOLD_AT', 'STORE_ID', 'TOTAL']);
    expect(checks.tables!['DB.S.STORES']).toEqual(['AMOUNT', 'ID', 'REGION', 'SOLD_AT', 'TOTAL']);
    expect(checks.tables!['DB.S.SALES']).not.toContain('DAY');
  });

  it('keeps a column an output alias shares its name with (live, V18 p23: a column turned to text was not held)', () => {
    expect(keepRightChecks('SELECT ROUND(SUM(SALES_QUOTA), 2) AS SALES_QUOTA FROM ERP.SALES.QUOTA').tables).toEqual({ 'ERP.SALES.QUOTA': ['SALES_QUOTA'] });
    expect(keepRightChecks('SELECT ROUND(SUM(SALES_QUOTA), 2) AS TOTAL_QUOTA FROM ERP.SALES.QUOTA').tables).toEqual({ 'ERP.SALES.QUOTA': ['SALES_QUOTA'] });
    expect(keepRightChecks(`SELECT ROUND(SUM(NET_SALES), 2) AS NET_SALES FROM ERP.SALES.ORDERS
WHERE ORDER_DATE >= '2025-01-01' AND ORDER_DATE < '2026-01-01'`).tables).toEqual({ 'ERP.SALES.ORDERS': ['NET_SALES', 'ORDER_DATE'] });
    // A qualified name and a lateral alias reference keep the column too.
    expect(keepRightChecks('SELECT SUM(q.SALES_QUOTA) AS SALES_QUOTA FROM ERP.SALES.QUOTA q ORDER BY SALES_QUOTA').tables).toEqual({ 'ERP.SALES.QUOTA': ['SALES_QUOTA'] });
  });

  it('reads tables inside CTEs and subqueries, and never counts a CTE or a subquery as a table', () => {
    const checks = keepRightChecks(`WITH recent AS (SELECT order_id, amount FROM db.s.orders WHERE status = 'OPEN')
SELECT q.n, r.amount FROM recent r JOIN (SELECT order_id, COUNT(*) AS n FROM db.s.lines GROUP BY order_id) q ON q.order_id = r.order_id`);
    expect(Object.keys(checks.tables!).sort()).toEqual(['DB.S.LINES', 'DB.S.ORDERS']);
    expect(checks.tables!['DB.S.ORDERS']).toEqual(['AMOUNT', 'ORDER_ID', 'STATUS']);
    // The join is between a CTE and a subquery, not two tables: nothing to count.
    expect(checks.joins).toEqual([]);
  });

  it('lists equality joins per side, composite keys in order, and marks a side the answer also filters', () => {
    const checks = keepRightChecks(`SELECT c.region, SUM(s.amount) FROM db.s.sales s
JOIN db.s.customers c ON s.customer_id = c.customer_id AND c.tenant = s.tenant
WHERE c.active = TRUE
GROUP BY c.region`);
    expect(checks.joins).toEqual([{
      sides: [
        { table: 'DB.S.SALES', columns: ['CUSTOMER_ID', 'TENANT'], filtered: false },
        { table: 'DB.S.CUSTOMERS', columns: ['CUSTOMER_ID', 'TENANT'], filtered: true },
      ],
    }]);
  });

  it('reads USING with one table before it, and leaves out joins it cannot be sure of', () => {
    expect(keepRightChecks('SELECT a.x FROM db.s.a JOIN db.s.b USING (id)').joins).toEqual([{
      sides: [{ table: 'DB.S.A', columns: ['ID'], filtered: false }, { table: 'DB.S.B', columns: ['ID'], filtered: false }],
    }]);
    // A range or a filter in ON (a dated version of a customer, say) keeps the join one to one: not a key join.
    expect(keepRightChecks('SELECT 1 FROM db.s.sales s JOIN db.s.customers c ON s.cid = c.cid AND s.sold_at BETWEEN c.valid_from AND c.valid_to').joins).toEqual([]);
    expect(keepRightChecks('SELECT 1 FROM db.s.sales s JOIN db.s.customers c ON s.cid = c.cid OR s.alt = c.cid').joins).toEqual([]);
    // An unqualified name in ON could be either table's.
    expect(keepRightChecks('SELECT 1 FROM db.s.sales s JOIN db.s.customers c ON cid = c.id').joins).toEqual([]);
  });

  it('says whether it uses a relative date, and not for the word inside a string or a comment', () => {
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE d >= DATEADD(day, -30, CURRENT_DATE())").relative).toBe(true);
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t WHERE d >= DATEADD(month, -1, GETDATE())').relative).toBe(true);
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE note <> 'CURRENT_DATE' -- not SYSDATE()\n").relative).toBe(false);
  });

  it('finds the latest date it filters up to, from years, dates, ranges and lists', () => {
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t WHERE YEAR(d) = 2024').latestDate).toBe('2024-12-31');
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE d >= '2024-01-01' AND d < '2025-01-01'").latestDate).toBe('2024-12-31');
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE d BETWEEN '2024-01-01' AND '2024-06-30'").latestDate).toBe('2024-06-30');
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE d <= '2024-03-01'::DATE").latestDate).toBe('2024-03-01');
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE TO_DATE('2023-07-01') > d").latestDate).toBe('2023-06-30');
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t WHERE fiscal_year IN (2022, 2023)').latestDate).toBe('2023-12-31');
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t WHERE EXTRACT(YEAR FROM d) < 2020').latestDate).toBe('2019-12-31');
  });

  it('has no latest date for an open start, no date at all, or a number that is not a year', () => {
    // Since a day: it keeps reading new days, so it is not about a past period.
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE d >= '2024-01-01'").latestDate).toBeNull();
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t').latestDate).toBeNull();
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t WHERE amount < 2024').latestDate).toBeNull();
  });

  it('counts default inputs once they are written in (a default year 2024 means up to 2024-12-31)', () => {
    // The caller writes each input's default in its place before reading: a year as a number, a date as a string.
    expect(keepRightChecks('SELECT SUM(a) FROM db.s.t WHERE YEAR(d) = 2024 LIMIT 10').latestDate).toBe('2024-12-31');
    expect(keepRightChecks("SELECT SUM(a) FROM db.s.t WHERE d >= '2024-01-01' AND d < NULL").latestDate).toBeNull();
  });

  it('gives { parsed: false } for SQL it cannot read, or that is not one SELECT', () => {
    expect(keepRightChecks('SELECT FROM WHERE ((')).toEqual({ parsed: false });
    expect(keepRightChecks('SELECT 1; SELECT 2')).toEqual({ parsed: false });
    expect(keepRightChecks('DELETE FROM db.s.t')).toEqual({ parsed: false });
    expect(keepRightChecks('')).toEqual({ parsed: false });
  });

  it('keeps a trailing semicolon and comment out of the way', () => {
    const checks = keepRightChecks('SELECT SUM(a) AS total FROM db.s.t WHERE YEAR(d) = 2023; -- done');
    expect(checks).toMatchObject({ parsed: true, tables: { 'DB.S.T': ['A', 'D'] }, latestDate: '2023-12-31', relative: false });
  });
});
