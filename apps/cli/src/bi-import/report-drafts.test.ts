import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readPowerBiReportQuestions } from './powerbi-report.js';
import { LEAVE_OUT, matchReportTables, reportDomain, reportDomainEvidence, reportDraftSources, reportQuestionKey, reportQuestionSql, type ReportDatabaseTable } from './report-drafts.js';
import { existingDomainFor, fittingProjectDomain, type ProjectDomains } from './report-domain.js';
import type { BiReportCondition, BiReportQuestion } from './types.js';

const FIXTURE = join(__dirname, '..', '..', 'test', 'fixtures', 'powerbi-pbix', 'net-revenue-by-nation-1997', 'Report');

/** The demo report's questions, read from the fixture's PBIR files. */
function demoReport() {
  const files: Array<{ path: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push({ path: relative(FIXTURE, path).split('\\').join('/'), text: readFileSync(path, 'utf8') });
    }
  };
  walk(FIXTURE);
  return readPowerBiReportQuestions(files);
}

const table = (schema: string, name: string, columns: string[], relation = `${schema}.${name}`): ReportDatabaseTable => ({
  id: `${schema}.${name}`.toLowerCase(),
  name,
  schema,
  relation,
  kind: 'table',
  columns: columns.map((column) => ({ name: column })),
});
const REVENUE = table('TPCH', 'TPCH_REVENUE', ['NATION', 'REGION', 'ORDER_YEAR', 'SHIP_YEAR', 'LINE_ITEMS', 'NET_REVENUE', 'REVENUE_WITH_TAX'], 'ANALYTICS.TPCH.TPCH_REVENUE');
const NATION = table('TPCH', 'NATION', ['N_NATIONKEY', 'N_NAME', 'N_REGIONKEY']);
const LINEITEM = table('TPCH', 'LINEITEM', ['L_ORDERKEY', 'L_SHIPDATE', 'L_EXTENDEDPRICE']);

describe('matching Power BI tables to the tables ZLens has read', () => {
  it('matches by name and every column the visuals use', () => {
    const [match] = matchReportTables(demoReport(), [NATION, LINEITEM, REVENUE], {}, 'snowflake');
    expect(match).toMatchObject({ entity: 'TPCH revenue', status: 'matched', how: 'name', visuals: 4, table: { id: 'tpch.tpch_revenue', label: 'TPCH.TPCH_REVENUE' } });
    expect(match!.options[0]).toEqual({ id: 'tpch.tpch_revenue', label: 'TPCH.TPCH_REVENUE', missing: [] });
  });

  it('matches the one table with every column when the names differ, and asks when several have them', () => {
    const view = { ...REVENUE, id: 'tpch.v_net_revenue', name: 'V_NET_REVENUE', kind: 'view' };
    expect(matchReportTables(demoReport(), [NATION, view])[0]).toMatchObject({ status: 'matched', how: 'columns', table: { label: 'TPCH.V_NET_REVENUE' } });
    const two = matchReportTables(demoReport(), [view, { ...view, id: 'other.v_net_revenue', schema: 'OTHER' }])[0]!;
    expect(two.status).toBe('not-matched');
    expect(two.reason).toContain('2 tables have every column its visuals use (TPCH.V_NET_REVENUE and OTHER.V_NET_REVENUE)');
  });

  it('says data typed into Power BI is not from Snowflake when nothing matches, and offers the closest tables', () => {
    const [match] = matchReportTables(demoReport(), [NATION, LINEITEM, table('TPCH', 'REVENUE_BY_NATION', ['NATION', 'NET_REVENUE'])], {}, 'snowflake');
    expect(match!.status).toBe('not-matched');
    expect(match!.reason).toBe('No table ZLens has read has NATION, NET_REVENUE, SHIP_YEAR and LINE_ITEMS. If its data was typed into Power BI ("Enter data") or comes from a file, it is not from Snowflake: leave it out. Otherwise pick its table or view.');
    expect(match!.options).toEqual([{ id: 'tpch.revenue_by_nation', label: 'TPCH.REVENUE_BY_NATION', missing: ['SHIP_YEAR', 'LINE_ITEMS'] }]);
  });

  it("takes the person's pick: a table with the columns, one without them, one not read, or leave out", () => {
    const report = demoReport();
    expect(matchReportTables(report, [NATION, REVENUE], { 'tpch REVENUE': 'ANALYTICS.TPCH.TPCH_REVENUE' })[0]).toMatchObject({ status: 'picked', table: { id: 'tpch.tpch_revenue' } });
    expect(matchReportTables(report, [NATION, REVENUE], { 'TPCH revenue': 'tpch.nation' })[0]).toMatchObject({ status: 'not-matched', reason: expect.stringContaining('TPCH.NATION has no column NATION, NET_REVENUE, SHIP_YEAR and LINE_ITEMS') });
    expect(matchReportTables(report, [NATION], { 'TPCH revenue': 'SALES.ORDERS' })[0]!.reason).toBe('SALES.ORDERS is not among the tables ZLens has read.');
    const left = matchReportTables(report, [NATION, REVENUE], { 'TPCH revenue': LEAVE_OUT }, 'snowflake')[0]!;
    expect(left).toMatchObject({ status: 'left-out', reason: expect.stringMatching(/^Left out: not from Snowflake\. You said its data was typed into Power BI or comes from a file/) });
    expect(left.table).toBeUndefined();
  });

  it('says when ZLens has read no tables yet', () => {
    expect(matchReportTables(demoReport(), null, {}, 'snowflake')[0]!.reason).toBe("ZLens has not read Snowflake's tables yet, so 'TPCH revenue' can't be matched. Read them, then import the file again.");
    expect(matchReportTables(demoReport(), null, {}, 'mystery')[0]!.reason).toContain("ZLens has not read the database's tables yet");
  });
});

const question = (filters: BiReportCondition[], extra: Partial<BiReportQuestion> = {}): BiReportQuestion => ({
  id: 'p/v',
  page: 'Page 1',
  visualType: 'tableEx',
  title: 'Sales by region',
  entity: 'Sales',
  groupBy: [{ column: 'region', label: 'Region' }],
  values: [{ column: 'amount', aggregate: 'sum', label: 'Sum of amount' }],
  filters: filters.map((condition) => ({ level: 'page', entity: 'Sales', column: 'x', words: 'x', condition })),
  orderBy: [],
  ...extra,
});
const SALES = table('main', 'sales', ['region', 'amount', 'channel', 'customer', 'ordered_on', 'Year', 'Order ID']);
const whereOf = (sql: string) => /WHERE ([\s\S]*?)\nGROUP BY/.exec(sql)?.[1];

describe('a visual as SQL', () => {
  it('writes the demo table visual as its export names it, with the page filter', () => {
    const report = demoReport();
    const visual = report.questions.find((item) => item.visualType === 'tableEx')!;
    expect(reportQuestionSql(visual, REVENUE, 'snowflake').sql).toBe([
      'SELECT',
      '  NATION AS "Nation",',
      '  SUM(NET_REVENUE) AS "Net revenue"',
      'FROM ANALYTICS.TPCH.TPCH_REVENUE',
      'WHERE SHIP_YEAR = 1997',
      'GROUP BY NATION',
      'ORDER BY "Net revenue" DESC',
    ].join('\n'));
    const card = report.questions.find((item) => item.title === 'Total net revenue, 1997')!;
    expect(reportQuestionSql(card, REVENUE, 'snowflake').sql).toBe('SELECT\n  SUM(NET_REVENUE) AS "Total net revenue, 1997"\nFROM ANALYTICS.TPCH.TPCH_REVENUE\nWHERE SHIP_YEAR = 1997');
  });

  it("names columns as the database spells them, quoting where its dialect needs to", () => {
    const fields = { groupBy: [{ column: 'ORDER ID', label: 'Order' }], values: [{ column: 'YEAR', aggregate: 'max' as const, label: 'Latest year' }] };
    const postgres = reportQuestionSql(question([], fields), SALES, 'postgres').sql;
    expect(postgres).toContain('"Order ID" AS "Order"');
    expect(postgres).toContain('MAX("Year") AS "Latest year"');
    // DuckDB matches names ignoring case: only a name with a space is quoted.
    expect(reportQuestionSql(question([], fields), SALES, 'duckdb').sql).toContain('"Order ID" AS "Order",\n  MAX(Year) AS "Latest year"');
  });

  it('compares text ignoring case, keeps blank rows when excluding values, and escapes a pattern', () => {
    const inList: BiReportCondition = { kind: 'in', column: 'channel', values: [{ kind: 'string', value: 'Web' }, { kind: 'string', value: "O'Hara" }] };
    const { sql, notes } = reportQuestionSql(question([inList]), SALES, 'postgres');
    expect(whereOf(sql)).toBe("lower(channel) IN ('web', 'o''hara')");
    expect(notes).toEqual(['Power BI compares text ignoring case in an imported table, so the text filters here do too.']);
    expect(whereOf(reportQuestionSql(question([{ kind: 'not', part: inList }]), SALES, 'postgres').sql)).toBe("(NOT (lower(channel) IN ('web', 'o''hara')) OR channel IS NULL)");
    expect(whereOf(reportQuestionSql(question([{ kind: 'contains', column: 'customer', value: '50%_Off!' }]), SALES, 'postgres').sql)).toBe("lower(customer) LIKE '%50!%!_off!!%' ESCAPE '!'");
    expect(whereOf(reportQuestionSql(question([{ kind: 'starts-with', column: 'customer', value: 'Acme' }]), SALES, 'postgres').sql)).toBe("lower(customer) LIKE 'acme%' ESCAPE '!'");
  });

  it('writes blanks, ranges, dates, numbers with blanks, and "is not blank"', () => {
    const blank: BiReportCondition = { kind: 'compare', column: 'channel', operator: '=', value: { kind: 'null' } };
    expect(whereOf(reportQuestionSql(question([blank]), SALES, 'postgres').sql)).toBe('channel IS NULL');
    expect(whereOf(reportQuestionSql(question([{ kind: 'not', part: blank }]), SALES, 'postgres').sql)).toBe('NOT (channel IS NULL)');
    const range: BiReportCondition = { kind: 'and', parts: [
      { kind: 'compare', column: 'ordered_on', operator: '>=', value: { kind: 'date', value: '2024-01-01' } },
      { kind: 'compare', column: 'ordered_on', operator: '<', value: { kind: 'date', value: '2025-01-01 08:00:00' } },
    ] };
    expect(whereOf(reportQuestionSql(question([range]), SALES, 'postgres').sql)).toBe("(ordered_on >= DATE '2024-01-01' AND ordered_on < TIMESTAMP '2025-01-01 08:00:00')");
    const years: BiReportCondition = { kind: 'in', column: 'Year', values: [{ kind: 'number', value: 2024 }, { kind: 'null' }] };
    expect(whereOf(reportQuestionSql(question([years]), SALES, 'postgres').sql)).toBe('("Year" IN (2024) OR "Year" IS NULL)');
    expect(whereOf(reportQuestionSql(question([range, years]), SALES, 'postgres').sql)).toContain('\n  AND ');
  });

  it("notes Power BI's distinct count, and groups without a value when a visual only lists rows", () => {
    expect(reportQuestionSql(question([], { values: [{ column: 'customer', aggregate: 'count_distinct', label: 'Customers' }] }), SALES, 'postgres')).toMatchObject({
      sql: expect.stringContaining('COUNT(DISTINCT customer) AS "Customers"'),
      notes: [expect.stringContaining("Count (Distinct) counts a blank as one more value")],
    });
    expect(reportQuestionSql(question([], { values: [] }), SALES, 'postgres').sql).toBe('SELECT\n  region AS "Region"\nFROM main.sales\nGROUP BY region');
  });
});

describe("a report's visuals as query drafts", () => {
  it('makes one SQL source per question on a matched table, saying where it came from and its filters', () => {
    const drafted = reportDraftSources({ report: demoReport(), displayPath: 'reports/net-revenue-by-nation-1997.pbix', tables: [NATION, REVENUE], driver: 'snowflake' });
    // The bar chart and the table ask the same (M7): one draft, named by the bar chart's title, its columns by the table's.
    expect(drafted.sources.map((source) => source.path)).toEqual([
      'reports/net-revenue-by-nation-1997.pbix#Page 1/Net revenue by nation, 1997',
      'reports/net-revenue-by-nation-1997.pbix#Page 1/Line items shipped, 1997',
      'reports/net-revenue-by-nation-1997.pbix#Page 1/Total net revenue, 1997',
    ]);
    const content = drafted.sources[0]!.content;
    expect(content).toMatch(/^-- name: Net revenue by nation, 1997\n-- description: Sum of NET_REVENUE by NATION from 'TPCH revenue', where SHIP_YEAR is 1997\. The clusteredBarChart "Net revenue by nation, 1997" and the tableEx "Net revenue by Nation" on page Page 1 of the Power BI report net-revenue-by-nation-1997\.pbix, with 'TPCH revenue' read from TPCH\.TPCH_REVENUE\.\n/);
    expect(content).toContain('-- zlens-note: "Net revenue by nation, 1997" asks the same as "Net revenue by Nation", so they share this draft: one query to check and certify, 2 tiles.');
    expect(content).toContain("-- zlens-note: The visual's filters, kept in the SQL: SHIP_YEAR is 1997. Compared with the visual's export, they count as stated filters.");
    expect(content).toContain('NATION AS "Nation"');
    expect(content.endsWith('ORDER BY "Net revenue" DESC\n')).toBe(true);
    expect(drafted.sources.every((source) => source.sourceKind === 'powerbi-project')).toBe(true);
    expect(drafted.skipped).toEqual([]);
    expect(drafted.drafts[0]).toEqual({
      fingerprints: ['select nation as "Nation",sum(net_revenue)as "Net revenue" from analytics.tpch.tpch_revenue where ship_year=1997 group by nation order by "Net revenue" desc'],
      name: 'Net revenue by nation, 1997',
      sourcePath: 'reports/net-revenue-by-nation-1997.pbix#Page 1/Net revenue by nation, 1997',
      report: 'net-revenue-by-nation-1997.pbix',
      visual: 'Net revenue by Nation',
      visuals: ['Net revenue by nation, 1997', 'Net revenue by Nation'],
      filters: [{ column: 'SHIP_YEAR', words: 'SHIP_YEAR is 1997', level: 'page' }],
    });
    expect(drafted.drafts[1]).not.toHaveProperty('visuals');
    // Both visuals' tiles read the one draft, by the draft's column names.
    const visuals = drafted.pages[0]!.visuals;
    expect(visuals.map((visual) => [visual.visualType, visual.draft, visual.groupBy, visual.values])).toEqual([
      ['clusteredBarChart', 'reports/net-revenue-by-nation-1997.pbix#Page 1/Net revenue by nation, 1997', ['Nation'], ['Net revenue']],
      ['cardVisual', 'reports/net-revenue-by-nation-1997.pbix#Page 1/Line items shipped, 1997', [], ['Line items shipped, 1997']],
      ['cardVisual', 'reports/net-revenue-by-nation-1997.pbix#Page 1/Total net revenue, 1997', [], ['Total net revenue, 1997']],
      ['tableEx', 'reports/net-revenue-by-nation-1997.pbix#Page 1/Net revenue by nation, 1997', ['Nation'], ['Net revenue']],
    ]);
  });

  it("names each draft and gives it entities from the report, the same on every import, with one domain for the report (M9)", () => {
    const drafted = reportDraftSources({ report: demoReport(), displayPath: 'reports/net-revenue-by-nation-1997.pbix', tables: [NATION, REVENUE], driver: 'snowflake' });
    // The visual's own title as the report writes it; what each visual groups by. With no domain chosen yet, the
    // report's name stands in until the AI's domain for its first draft replaces it.
    const report = 'net-revenue-by-nation-1997.pbix';
    const standIn = { report, domain: 'net-revenue-by-nation-1997', domainFrom: 'report-name' };
    expect(drafted.sources.map((source) => source.fromReport)).toEqual([
      { ...standIn, name: 'Net revenue by nation, 1997', entities: ['Nation'] },
      { ...standIn, name: 'Line items shipped, 1997', entities: [] },
      { ...standIn, name: 'Total net revenue, 1997', entities: [] },
    ]);
    // Again: nothing changes.
    const again = reportDraftSources({ report: demoReport(), displayPath: 'reports/net-revenue-by-nation-1997.pbix', tables: [NATION, REVENUE], driver: 'snowflake' });
    expect(again.sources.map((source) => source.fromReport)).toEqual(drafted.sources.map((source) => source.fromReport));
    // A domain chosen for the report (the Import screen's) is every draft's.
    const finance = reportDraftSources({ report: demoReport(), displayPath: 'r.pbix', tables: [REVENUE], driver: 'snowflake', domain: { name: 'finance', from: 'import' } });
    expect(new Set(finance.sources.map((source) => `${source.fromReport?.domain}/${source.fromReport?.domainFrom}`))).toEqual(new Set(['finance/import']));
  });

  it("fits a report to the project domain whose saved queries or source systems read its tables, then whose terms its titles use", () => {
    const evidence = reportDomainEvidence(reportDraftSources({ report: demoReport(), displayPath: 'r.pbix', tables: [REVENUE], driver: 'snowflake' }));
    expect(evidence.tables).toEqual(['TPCH.TPCH_REVENUE']);
    expect(evidence.words).toEqual(expect.arrayContaining(['Net revenue by nation, 1997', 'Nation', 'Net revenue', 'Total net revenue, 1997']));
    const project = (extra: Partial<ProjectDomains>): ProjectDomains => ({
      domains: [{ id: 'finance', name: 'Finance' }, { id: 'marketing', name: 'Marketing' }, { id: 'sales', name: 'Sales' }],
      blocks: [],
      terms: [],
      ...extra,
    });
    // Nothing fits: no project domain.
    expect(fittingProjectDomain(project({}), evidence)).toBeUndefined();
    // A saved query in the domain reads the table, wherever its database is.
    expect(fittingProjectDomain(project({ blocks: [{ domain: 'sales', tables: ['analytics.tpch.tpch_revenue'] }, { domain: 'marketing', tables: ['tpch.campaigns'] }] }), evidence)).toBe('sales');
    // The domain declares the table's schema as a source system.
    expect(fittingProjectDomain(project({ domains: [{ id: 'finance', name: 'Finance', sourceSystems: ['snowflake:tpch'] }, { id: 'sales' }] }), evidence)).toBe('finance');
    // A glossary term of the domain is said in the drafts' titles or columns, by name or synonym.
    expect(fittingProjectDomain(project({ terms: [{ domain: 'finance', name: 'Net revenue' }, { domain: 'marketing', name: 'Campaign', synonyms: ['nation'] }] }), evidence)).toBe('finance');
    // Tables count before terms; a tie goes to the first by id.
    expect(fittingProjectDomain(project({ blocks: [{ domain: 'sales', tables: ['TPCH_REVENUE'] }], terms: [{ domain: 'finance', name: 'Net revenue' }] }), evidence)).toBe('sales');
    expect(fittingProjectDomain(project({ terms: [{ domain: 'sales', name: 'Nation' }, { domain: 'finance', name: 'Net revenue' }] }), evidence)).toBe('finance');
  });

  it("keeps the AI's domain to the project's own domain of that name", () => {
    const project: ProjectDomains = { domains: [{ id: 'finance', name: 'Finance & Accounting' }, { id: 'sales_ops', name: 'Sales' }], blocks: [], terms: [] };
    expect(existingDomainFor(project, 'Finance')).toBe('finance');
    expect(existingDomainFor(project, 'sales')).toBe('sales_ops');
    expect(existingDomainFor(project, 'Revenue')).toBeUndefined();
  });

  it('names a shared draft by the first visual in the report with a title of its own', () => {
    const report = demoReport();
    // The table comes first and has its own title: the shared draft takes it, whatever the bar chart is called.
    const table = report.questions.find((item) => item.visualType === 'tableEx')!;
    const reordered = { ...report, questions: [{ ...table, title: 'Revenue table', titled: true }, ...report.questions.filter((item) => item !== table)] };
    const drafted = reportDraftSources({ report: reordered, displayPath: 'r.pbix', tables: [REVENUE], driver: 'snowflake' });
    expect(drafted.sources[0]!.fromReport!.name).toBe('Revenue table');
    // With no title of its own, it is passed over for the bar chart's.
    const untitled = { ...report, questions: [{ ...table, titled: false }, ...report.questions.filter((item) => item !== table)] };
    expect(reportDraftSources({ report: untitled, displayPath: 'r.pbix', tables: [REVENUE], driver: 'snowflake' }).sources[0]!.fromReport!.name).toBe('Net revenue by nation, 1997');
  });

  it("writes a report's name as a domain", () => {
    expect(reportDomain('net-revenue-by-nation-1997.pbix')).toBe('net-revenue-by-nation-1997');
    expect(reportDomain('reports/Sales Dashboard FY24 (final).pbix')).toBe('sales-dashboard-fy24-final');
    expect(reportDomain('???.pbix')).toBe('imported');
  });

  it('shares a draft only between visuals that ask the same: same table, groups, sums and filters', () => {
    const base: Pick<BiReportQuestion, 'entity' | 'groupBy' | 'values' | 'filters'> = {
      entity: 'TPCH revenue',
      groupBy: [{ column: 'NATION', label: 'Nation' }],
      values: [{ column: 'NET_REVENUE', aggregate: 'sum', label: 'Net revenue' }],
      filters: [{ level: 'page', entity: 'TPCH revenue', column: 'SHIP_YEAR', words: 'SHIP_YEAR is 1997', condition: { kind: 'compare', column: 'SHIP_YEAR', operator: '=', value: { kind: 'number', value: 1997 } } }],
    };
    const key = reportQuestionKey(base);
    // Names and case do not matter.
    expect(reportQuestionKey({ ...base, groupBy: [{ column: 'nation', label: 'NATION' }], values: [{ column: 'net_revenue', aggregate: 'sum', label: 'Sum of NET_REVENUE' }] })).toBe(key);
    // What it asks does.
    expect(reportQuestionKey({ ...base, values: [{ column: 'NET_REVENUE', aggregate: 'avg', label: 'Net revenue' }] })).not.toBe(key);
    expect(reportQuestionKey({ ...base, groupBy: [{ column: 'REGION', label: 'Region' }] })).not.toBe(key);
    expect(reportQuestionKey({ ...base, filters: [] })).not.toBe(key);
    expect(reportQuestionKey({ ...base, filters: [{ ...base.filters[0]!, condition: { kind: 'compare', column: 'SHIP_YEAR', operator: '=', value: { kind: 'number', value: 1996 } } }] })).not.toBe(key);
    expect(reportQuestionKey({ ...base, entity: 'Other' })).not.toBe(key);
  });

  it('lists each visual of a table not matched, or left out, with why', () => {
    const unmatched = reportDraftSources({ report: demoReport(), displayPath: 'r.pbix', tables: [NATION], driver: 'snowflake' });
    expect(unmatched.sources).toEqual([]);
    expect(unmatched.skipped).toHaveLength(4);
    expect(unmatched.skipped[3]).toEqual({
      sourcePath: 'r.pbix#Page 1/Net revenue by Nation',
      kind: 'visual',
      reason: "'TPCH revenue' is not matched to a table yet. No table ZLens has read has NATION, NET_REVENUE, SHIP_YEAR and LINE_ITEMS. If its data was typed into Power BI (\"Enter data\") or comes from a file, it is not from Snowflake: leave it out. Otherwise pick its table or view.",
      sql: "sum of NET_REVENUE by NATION from 'TPCH revenue', where SHIP_YEAR is 1997",
    });
    const left = reportDraftSources({ report: demoReport(), displayPath: 'r.pbix', tables: [NATION], picks: { 'TPCH revenue': 'Leave out' }, driver: 'snowflake' });
    expect(left.skipped[0]!.reason).toMatch(/^Left out: not from Snowflake\./);
    expect(left.tables[0]!.status).toBe('left-out');
  });
});
