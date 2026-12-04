import { describe, expect, it } from 'vitest';
import { zip } from './demo-pbix.test-helper.js';
import { readBiFile, readBiFileParts } from './index.js';
import { modelBackup, salesModelSqlite } from './powerbi-model.test-helper.js';
import { reportDraftSources, type ReportDatabaseTable } from './report-drafts.js';
import type { BiReport, BiReportQuestion } from './types.js';

/**
 * The whole-report import's join (the `powerBiWholeReport` switch): a
 * report's visuals on measures and related tables drafted through the model's
 * relationships. Our own test model and report, written here: a sales fact
 * table, a customer → geography snowflake, a date table with an active and an
 * inactive relationship, a many-to-many product table, a second fact table,
 * an unrelated table and a calculation group.
 */

const ON = { powerBiWholeReport: true } as const;
const json = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');

const source = (table: string) => ({
  type: 'm',
  expression: [
    'let',
    '    Source = Snowflake.Databases("example.snowflakecomputing.com", "WH"),',
    '    SHOP = Source{[Name="SHOP",Kind="Database"]}[Data],',
    '    PUBLIC = SHOP{[Name="PUBLIC",Kind="Schema"]}[Data],',
    `    T = PUBLIC{[Name="${table}",Kind="Table"]}[Data]`,
    'in',
    '    T',
  ],
});
const column = (name: string, dataType = 'string', sourceColumn = name) => ({ name, dataType, sourceColumn });
const table = (name: string, from: string, columns: unknown[], measures: Array<{ name: string; expression: string }> = []) => ({ name, columns, measures, partitions: [{ name, mode: 'import', source: source(from) }] });

function shopModel(options: { ambiguous?: boolean } = {}) {
  return {
    name: 'Shop',
    compatibilityLevel: 1567,
    model: {
      tables: [
        table('Sales', 'SALES', [
          column('ORDER_ID'),
          column('CUSTOMER_KEY', 'int64'),
          column('PRODUCT_KEY', 'int64'),
          column('ORDER_DATE_KEY', 'int64'),
          column('SHIP_DATE_KEY', 'int64'),
          column('PROMO_KEY', 'int64'),
          column('STORE_KEY', 'int64'),
          // Renamed in the model: the database calls it AMOUNT.
          column('Sales amount', 'double', 'AMOUNT'),
          column('QTY', 'int64'),
          column('CHANNEL'),
          { name: 'Big sale', dataType: 'boolean', type: 'calculated', expression: '[Sales amount] > 1000' },
        ], [
          { name: 'Total sales', expression: 'SUM(Sales[Sales amount])' },
          { name: 'Orders', expression: 'DISTINCTCOUNT(Sales[ORDER_ID])' },
          { name: 'Average price', expression: 'DIVIDE([Total sales], SUM(Sales[QTY]))' },
          { name: 'Web sales', expression: 'CALCULATE([Total sales], Sales[CHANNEL] = "Web")' },
          { name: 'Sales rank', expression: 'RANKX(ALL(Customer), [Total sales])' },
        ]),
        table('Customer', 'CUSTOMER', [column('CUSTOMER_KEY', 'int64'), column('Country', 'string', 'COUNTRY'), column('GEO_KEY', 'int64')]),
        table('Geography', 'GEOGRAPHY', [column('GEO_KEY', 'int64'), column('Region', 'string', 'REGION')]),
        table('Date', 'DATES', [column('DATE_KEY', 'int64'), column('Year', 'int64', 'YEAR')]),
        table('Promotion', 'PROMOTION', [column('PROMO_KEY', 'int64'), column('Promo', 'string', 'PROMO_NAME')]),
        table('Product', 'PRODUCT', [column('PRODUCT_KEY', 'int64'), column('Category', 'string', 'CATEGORY')]),
        table('Budget', 'BUDGET', [column('DATE_KEY', 'int64'), column('BUDGET', 'double')], [{ name: 'Budget amount', expression: 'SUM(Budget[BUDGET])' }]),
        table('Scenario', 'SCENARIO', [column('Name', 'string', 'NAME')]),
        ...(options.ambiguous ? [table('Store', 'STORE', [column('STORE_KEY', 'int64'), column('GEO_KEY', 'int64')])] : []),
        {
          name: 'Time calc',
          calculationGroup: { calculationItems: [{ name: 'Current', expression: 'SELECTEDMEASURE()' }] },
          columns: [{ name: 'Period', dataType: 'string', sourceColumn: 'Name' }],
          partitions: [{ name: 'Time calc', source: { type: 'calculationGroup' } }],
        },
      ],
      relationships: [
        { name: 'r1', fromTable: 'Sales', fromColumn: 'CUSTOMER_KEY', toTable: 'Customer', toColumn: 'CUSTOMER_KEY' },
        { name: 'r2', fromTable: 'Customer', fromColumn: 'GEO_KEY', toTable: 'Geography', toColumn: 'GEO_KEY' },
        { name: 'r3', fromTable: 'Sales', fromColumn: 'ORDER_DATE_KEY', toTable: 'Date', toColumn: 'DATE_KEY' },
        { name: 'r4', fromTable: 'Sales', fromColumn: 'SHIP_DATE_KEY', toTable: 'Date', toColumn: 'DATE_KEY', isActive: false },
        { name: 'r5', fromTable: 'Sales', fromColumn: 'PROMO_KEY', toTable: 'Promotion', toColumn: 'PROMO_KEY', isActive: false },
        { name: 'r6', fromTable: 'Sales', fromColumn: 'PRODUCT_KEY', toTable: 'Product', toColumn: 'PRODUCT_KEY', fromCardinality: 'many', toCardinality: 'many', crossFilteringBehavior: 'bothDirections' },
        { name: 'r7', fromTable: 'Budget', fromColumn: 'DATE_KEY', toTable: 'Date', toColumn: 'DATE_KEY' },
        ...(options.ambiguous
          ? [
              { name: 'r8', fromTable: 'Sales', fromColumn: 'STORE_KEY', toTable: 'Store', toColumn: 'STORE_KEY' },
              { name: 'r9', fromTable: 'Store', fromColumn: 'GEO_KEY', toTable: 'Geography', toColumn: 'GEO_KEY' },
            ]
          : []),
      ],
      roles: [{ name: 'Europe', modelPermission: 'read', tablePermissions: [{ name: 'Geography', filterExpression: '[Region] = "Europe"' }] }],
    },
  };
}

type Projection = { measure: string } | { column: string; of: string } | { sum: string; of: string };

const fieldOf = (projection: Projection) => {
  if ('measure' in projection) {
    const home = projection.measure === 'Budget amount' ? 'Budget' : 'Sales';
    return { Measure: { Expression: { SourceRef: { Entity: home } }, Property: projection.measure } };
  }
  if ('sum' in projection) return { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Entity: projection.of } }, Property: projection.sum } }, Function: 0 } };
  return { Column: { Expression: { SourceRef: { Entity: projection.of } }, Property: projection.column } };
};

/** A PBIR visual: a table of its projections, titled. */
function visual(id: string, title: string, projections: Projection[]) {
  return {
    name: `Report/definition/pages/p/visuals/${id}/visual.json`,
    data: json({
      name: id,
      visual: {
        visualType: 'tableEx',
        query: { queryState: { Values: { projections: projections.map((projection, index) => ({ field: fieldOf(projection), queryRef: `${id}.${index}` })) } } },
        visualContainerObjects: { title: [{ properties: { text: { expr: { Literal: { Value: `'${title}'` } } } } }] },
      },
    }),
  };
}

/** A page filter `Entity[Property] is value`. */
const pageFilter = (entity: string, property: string, value: string) => ({
  name: `f-${entity}`,
  field: { Column: { Expression: { SourceRef: { Entity: entity } }, Property: property } },
  type: 'Categorical',
  filter: {
    Version: 2,
    From: [{ Name: 'f', Entity: entity, Type: 0 }],
    Where: [{ Condition: { In: { Expressions: [{ Column: { Expression: { SourceRef: { Source: 'f' } }, Property: property } }], Values: [[{ Literal: { Value: `'${value}'` } }]] } } }],
  },
});

const VISUALS = [
  visual('a', 'Sales by region', [{ column: 'Region', of: 'Geography' }, { measure: 'Total sales' }]),
  visual('b', 'Average price', [{ measure: 'Average price' }]),
  visual('c', 'Quantity by country', [{ column: 'Country', of: 'Customer' }, { sum: 'QTY', of: 'Sales' }, { measure: 'Orders' }]),
  visual('d', 'Web sales by country', [{ column: 'Country', of: 'Customer' }, { measure: 'Web sales' }]),
  visual('e', 'Web sales by channel', [{ column: 'CHANNEL', of: 'Sales' }, { measure: 'Web sales' }]),
  visual('f', 'Sales and budget', [{ column: 'Year', of: 'Date' }, { measure: 'Total sales' }, { measure: 'Budget amount' }]),
  visual('g', 'Sales by promotion', [{ column: 'Promo', of: 'Promotion' }, { measure: 'Total sales' }]),
  visual('h', 'Sales by category', [{ column: 'Category', of: 'Product' }, { measure: 'Total sales' }]),
  visual('i', 'Budget by country', [{ column: 'Country', of: 'Customer' }, { measure: 'Budget amount' }]),
  visual('j', 'Sales by period', [{ column: 'Period', of: 'Time calc' }, { measure: 'Total sales' }]),
  visual('k', 'Big sales', [{ column: 'Big sale', of: 'Sales' }, { measure: 'Total sales' }]),
  visual('l', 'Sales rank', [{ column: 'Country', of: 'Customer' }, { measure: 'Sales rank' }]),
  visual('m', 'Sales by year', [{ column: 'Year', of: 'Date' }, { measure: 'Total sales' }]),
];

/** A repository download: the model, and a report on it whose page is filtered to Europe, and to the scenario Actual. */
function shopProject(options: { ambiguous?: boolean } = {}): Buffer {
  return zip([
    { name: 'Shop.SemanticModel/model.bim', data: json(shopModel(options)) },
    { name: 'Shop.Report/definition.pbir', data: json({ version: '4.0', datasetReference: { byPath: { path: '../Shop.SemanticModel' } } }) },
    { name: 'Shop.Report/definition/report.json', data: json({}) },
    { name: 'Shop.Report/definition/pages/p/page.json', data: json({ name: 'p', displayName: 'Sales', filterConfig: { filters: [pageFilter('Geography', 'Region', 'Europe'), pageFilter('Scenario', 'Name', 'Actual')] } }) },
    ...VISUALS.map((file) => ({ name: `Shop.Report/${file.name.slice('Report/'.length)}`, data: file.data })),
  ]);
}

function shopReport(options: { ambiguous?: boolean } = {}): BiReport {
  const parts = readBiFileParts(shopProject(options), 'shop.zip', ON);
  return parts.find((part) => part.extracted.report)!.extracted.report!;
}

const byTitle = (report: BiReport, title: string): BiReportQuestion => report.questions.find((question) => question.title === title)!;

const TABLES: ReportDatabaseTable[] = [
  { id: 'sales', name: 'SALES', schema: 'PUBLIC', relation: 'SHOP.PUBLIC.SALES', columns: ['ORDER_ID', 'CUSTOMER_KEY', 'PRODUCT_KEY', 'ORDER_DATE_KEY', 'SHIP_DATE_KEY', 'PROMO_KEY', 'STORE_KEY', 'AMOUNT', 'QTY', 'CHANNEL'].map((name) => ({ name })) },
  { id: 'customer', name: 'CUSTOMER', schema: 'PUBLIC', relation: 'SHOP.PUBLIC.CUSTOMER', columns: ['CUSTOMER_KEY', 'COUNTRY', 'GEO_KEY'].map((name) => ({ name })) },
  { id: 'geography', name: 'GEOGRAPHY', schema: 'PUBLIC', relation: 'SHOP.PUBLIC.GEOGRAPHY', columns: ['GEO_KEY', 'REGION'].map((name) => ({ name })) },
  { id: 'dates', name: 'DATES', schema: 'PUBLIC', relation: 'SHOP.PUBLIC.DATES', columns: ['DATE_KEY', 'YEAR'].map((name) => ({ name })) },
];

describe('joining a report to its model (whole-report import)', () => {
  it('drafts a visual on a measure grouped by a table two relationships away, with columns as the database names them', () => {
    const report = shopReport();
    const question = byTitle(report, 'Sales by region');
    expect(question.leftOut).toBeUndefined();
    expect(question.entity).toBe('Sales');
    expect(question.join).toEqual({
      base: 'Sales',
      joins: [
        { from: 'Sales', fromColumn: 'CUSTOMER_KEY', to: 'Customer', toColumn: 'CUSTOMER_KEY' },
        { from: 'Customer', fromColumn: 'GEO_KEY', to: 'Geography', toColumn: 'GEO_KEY' },
      ],
      columns: [
        { kind: 'column', entity: 'Geography', name: 'REGION', label: 'Region' },
        { kind: 'measure', entity: 'Sales', name: 'Total sales', label: 'Total sales' },
      ],
      measureColumns: ['amount'],
      unrelatedFilters: ['Name is Actual'],
    });
    // The page filter on Geography is kept, as the database names its column.
    expect(question.filters.map((filter) => [filter.entity, filter.column])).toEqual([['Geography', 'REGION'], ['Scenario', 'NAME']]);
  });

  it('drafts measures alone, a ratio, a distinct count, an implicit sum, and a CALCULATE filter on a column the visual does not use', () => {
    const report = shopReport();
    expect(byTitle(report, 'Average price').join).toEqual(expect.objectContaining({ base: 'Sales', measureColumns: expect.arrayContaining(['amount', 'qty']) }));
    expect(byTitle(report, 'Quantity by country').join?.columns.map((field) => field.kind)).toEqual(['column', 'aggregate', 'measure']);
    expect(byTitle(report, 'Web sales by country').leftOut).toBeUndefined();
    // The page's filter on Geography narrows every visual on it: each joins Geography too.
    expect(byTitle(report, 'Sales by year').join?.joins.map((step) => step.to)).toEqual(['Date', 'Customer', 'Geography']);
  });

  it('leaves out what it cannot join without guessing, each with the reason', () => {
    const report = shopReport();
    const reason = (title: string) => byTitle(report, title).leftOut;
    expect(reason('Web sales by channel')).toBe("Its measure Web sales sets its own filter on channel, which in Power BI replaces the visual's grouping or filter on it; ZLens does not draft that.");
    expect(reason('Sales and budget')).toBe("What it adds up is on 'Sales' and 'Budget': more than one table, which ZLens does not join in one draft.");
    expect(reason('Sales by promotion')).toContain("It groups by 'Promotion', which is joined to 'Sales' only through an inactive relationship");
    expect(reason('Sales by category')).toContain("It groups by 'Product', which is joined to 'Sales' only from its one side or through a many-to-many relationship");
    expect(reason('Budget by country')).toContain("It groups by 'Customer', which is joined to 'Budget' only from its one side or through a many-to-many relationship");
    expect(reason('Sales by period')).toBe("It uses the calculation group 'Time calc', which rewrites the measures it shows; ZLens does not draft that.");
    expect(reason('Big sales')).toBe("It reads 'Sales'[Big sale], a DAX calculated column: no database column holds it, so ZLens does not draft it into SQL.");
    expect(reason('Sales rank')).toMatch(/^It shows the measure Sales rank, which ZLens does not draft: /);
    // No reason blames a model ZLens did not read.
    for (const question of report.questions) expect(question.leftOut ?? '').not.toMatch(/compressed|does not read yet|not in this zip/);
  });

  it('leaves out a table two shortest paths reach', () => {
    const report = shopReport({ ambiguous: true });
    expect(byTitle(report, 'Sales by region').leftOut).toBe("It groups by 'Geography': 'Geography' is reached from 'Sales' by more than one path of relationships, so ZLens does not pick one.");
    // The page's filter on Geography reaches it the same two ways.
    expect(byTitle(report, 'Sales by year').leftOut).toBe("Its page filter Region is Europe is on 'Geography': 'Geography' is reached from 'Sales' by more than one path of relationships, so ZLens does not pick one.");
  });

  it('lists each table the drafted visuals read, with their join keys and the columns their measures read', () => {
    const tables = new Map(shopReport().tables.map((entry) => [entry.entity, [...entry.columns].sort()]));
    expect(tables.get('Sales')).toEqual(expect.arrayContaining(['CUSTOMER_KEY', 'ORDER_DATE_KEY', 'QTY', 'amount', 'order_id']));
    expect(tables.get('Customer')).toEqual(['COUNTRY', 'CUSTOMER_KEY', 'GEO_KEY']);
    expect(tables.get('Geography')).toEqual(['GEO_KEY', 'REGION']);
    // A filter Power BI does not apply to the visuals is not a column they need.
    expect(tables.has('Scenario')).toBe(false);
  });

  it('writes the SQL: LEFT JOINs by the relationships, measures as their metric drafts, notes on keys, blanks, dropped filters and roles', () => {
    const drafted = reportDraftSources({ report: shopReport(), displayPath: 'shop.zip/Shop.Report', tables: TABLES, driver: 'snowflake' });
    const content = (title: string) => drafted.sources.find((item) => item.path === `shop.zip/Shop.Report#Sales/${title}`)?.content ?? '';
    const region = content('Sales by region');
    expect(region).toContain([
      'SELECT',
      '  t2.REGION AS "Region",',
      '  sum(t0.AMOUNT) AS "Total sales"',
      'FROM SHOP.PUBLIC.SALES AS t0',
      'LEFT JOIN SHOP.PUBLIC.CUSTOMER AS t1 ON t0.CUSTOMER_KEY = t1.CUSTOMER_KEY',
      'LEFT JOIN SHOP.PUBLIC.GEOGRAPHY AS t2 ON t1.GEO_KEY = t2.GEO_KEY',
      "WHERE lower(t2.REGION) IN ('europe')",
      'GROUP BY t2.REGION',
    ].join('\n'));
    expect(region).toContain("-- zlens-note: It joins 'Sales'.CUSTOMER_KEY to 'Customer'.CUSTOMER_KEY and 'Customer'.GEO_KEY to 'Geography'.GEO_KEY by the model's active relationships: a draft join.");
    expect(region).toContain("A LEFT JOIN keeps the rows of 'Sales' with no match, under an empty value, as Power BI shows them under (Blank).");
    expect(region).toContain("-- zlens-note: Name is Actual is on a table no active relationship joins to 'Sales': in Power BI it does not narrow this visual, so the SQL leaves it out.");
    expect(region).toContain('-- zlens-note: The model has a role (Europe) that limits who sees which rows; ZLens does not apply it: the draft reads every row.');
    expect(region).not.toContain('SCENARIO');
    expect(content('Average price')).toContain('sum(t0.AMOUNT) / NULLIF(sum(t0.QTY), 0)');
    // DAX compares text ignoring case.
    expect(content('Web sales by country')).toContain("sum(case when lower(t0.CHANNEL) = 'web' then t0.AMOUNT end)");
    expect(content('Web sales by country')).toContain("-- description: The measure Web sales by 'Customer'[COUNTRY] from 'Sales', where Region is Europe. ");
    expect(content('Quantity by country')).toMatch(/SUM\(t0\.QTY\) AS "Sum of QTY",\n {2}count\(distinct t0\.ORDER_ID\) AS "Orders"/);
    expect(content('Quantity by country')).toContain('DISTINCTCOUNT counts an empty value as one more');
    // The comparison's stated filters are the ones the SQL keeps.
    expect(drafted.drafts.find((draft) => draft.visual === 'Sales by region')?.filters).toEqual([{ column: 'REGION', words: 'Region is Europe', level: 'page' }]);
    // The page shows each tile's measures among its values.
    const tile = drafted.pages[0]!.visuals.find((item) => item.title === 'Sales by region');
    expect(tile).toEqual(expect.objectContaining({ draft: 'shop.zip/Shop.Report#Sales/Sales by region', groupBy: ['Region'], values: ['Total sales'] }));
    // Five drafted visuals read Customer: two group by it, and the page's filter on Geography joins it for three more.
    expect(drafted.tables.find((match) => match.entity === 'Customer')).toEqual(expect.objectContaining({ status: 'matched', visuals: 5 }));
  });

  it('leaves a joined visual out until every table it reads is matched', () => {
    const drafted = reportDraftSources({ report: shopReport(), displayPath: 'shop.zip/Shop.Report', tables: TABLES.filter((entry) => entry.id !== 'dates'), driver: 'snowflake' });
    const skipped = drafted.skipped.find((item) => item.sourcePath === 'shop.zip/Shop.Report#Sales/Sales by year');
    expect(skipped?.reason).toMatch(/^'Date' is not matched to a table yet\./);
    expect(drafted.pages[0]!.visuals.find((item) => item.title === 'Sales by year')?.leftOut).toBe(skipped?.reason);
    expect(drafted.sources.some((item) => item.path.endsWith('#Sales/Sales by region'))).toBe(true);
  });

  it('a .pbix: drafts through its own model with the switch on; off, reads exactly as the standard version does', () => {
    const files = [
      { name: 'DataModel', data: modelBackup(salesModelSqlite()) },
      { name: 'Report/definition/pages/p/page.json', data: json({ name: 'p', displayName: 'Sales' }) },
      {
        name: 'Report/definition/pages/p/visuals/v/visual.json',
        data: json({
          name: 'v',
          visual: {
            visualType: 'tableEx',
            query: { queryState: { Values: { projections: [
              { field: { Column: { Expression: { SourceRef: { Entity: 'Nation' } }, Property: 'N_REGION' } }, queryRef: 'Nation.N_REGION' },
              { field: { Measure: { Expression: { SourceRef: { Entity: 'TPCH revenue' } }, Property: 'Revenue per item' } }, queryRef: 'TPCH revenue.Revenue per item' },
            ] } } },
          },
        }),
      },
    ];
    const on = readBiFile(zip(files), 'sales.pbix', ON).report!.questions[0]!;
    expect(on.leftOut).toBeUndefined();
    expect(on.join).toEqual(expect.objectContaining({ base: 'TPCH revenue', joins: [{ from: 'TPCH revenue', fromColumn: 'NATION', to: 'Nation', toColumn: 'N_NAME' }] }));
    const off = readBiFile(zip(files), 'sales.pbix').report!.questions[0]!;
    expect(off.join).toBeUndefined();
    expect(off.reading).toBeUndefined();
    expect(off.leftOut).toBe("It shows the DAX measure Revenue per item. A .pbix keeps its measures in its compressed model, which ZLens does not read yet. It reads 'Nation' and 'TPCH revenue'. Joining them needs the report's relationships, which are in its compressed model.");
  });
});
