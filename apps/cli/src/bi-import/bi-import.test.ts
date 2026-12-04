import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlockStudioImportSession } from '../block-studio-import.js';
import { readBiFile } from './index.js';
import { convertCalculationsToMetricDrafts } from './metric-drafts.js';
import { readPowerQuery, readPowerQueryParameter } from './power-query.js';
import { readPowerBiReportLayout } from './powerbi.js';
import { listZipEntries, readZipFile } from './zip.js';

/**
 * Fixtures copy the structure of public samples (Tableau Server Insights
 * workbooks; Databricks' Power BI migration samples: .pbit and PBIP/TMDL),
 * written small by hand against the jaffle-shop tables.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A zip with stored and deflated entries, like Tableau and Power BI write. */
function zip(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const body = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(entry.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(entry.data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(entry.deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc32(entry.data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const CUSTOM_SQL = 'SELECT l.location_name, SUM(o.order_total) AS revenue&#13;&#10;FROM dev.orders o&#13;&#10;JOIN dev.locations l ON l.location_id = o.location_id&#13;&#10;WHERE o.ordered_at &gt;= &lt;[Parameters].[Parameter 1]&gt;&#13;&#10;  AND l.location_name = &lt;[Parameters].[Parameter 2]&gt;&#13;&#10;GROUP BY 1';
const WORKBOOK = `<?xml version='1.0' encoding='utf-8' ?>
<!-- build 20242.24.0807.0327 -->
<workbook source-build='2024.2.0' version='18.1'>
  <datasources>
    <datasource hasconnection='false' inline='true' name='Parameters' version='18.1'>
      <aliases enabled='yes' />
      <column caption='Start Date' datatype='date' name='[Parameter 1]' param-domain-type='any' role='measure' type='quantitative' value='#2024-01-01#'>
        <calculation class='tableau' formula='#2024-01-01#' />
      </column>
      <column caption='Store' datatype='string' name='[Parameter 2]' param-domain-type='list' role='measure' type='nominal' value='&quot;Philadelphia&quot;'>
        <calculation class='tableau' formula='&quot;Philadelphia&quot;' />
      </column>
    </datasource>
    <datasource caption='Orders' inline='true' name='federated.0abc123' version='18.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection caption='warehouse' name='postgres.1xyz'>
            <connection class='postgres' dbname='jaffle_shop' one-time-sql='' port='5432' server='warehouse.internal' username='tableau' />
          </named-connection>
        </named-connections>
        <relation connection='postgres.1xyz' name='Revenue by store (Custom SQL)' type='text'>${CUSTOM_SQL}</relation>
      </connection>
      <column caption='Revenue per Store' datatype='real' name='[Calculation_1]' role='measure' type='quantitative'>
        <calculation class='tableau' formula='SUM([revenue]) / COUNTD([location_name])' />
      </column>
      <object-graph>
        <objects>
          <object caption='Revenue by store (Custom SQL)' id='Custom SQL Query_1'>
            <properties context=''>
              <relation connection='postgres.1xyz' name='Revenue by store (Custom SQL)' type='text'>${CUSTOM_SQL}</relation>
            </properties>
          </object>
        </objects>
      </object-graph>
    </datasource>
    <datasource caption='Customers' inline='true' name='federated.9def' version='18.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection caption='warehouse' name='sqlserver.2'>
            <connection class='sqlserver' dbname='jaffle' server='mssql.internal' />
          </named-connection>
        </named-connections>
        <relation connection='sqlserver.2' name='customers' table='[dev].[customers]' type='table' />
      </connection>
      <column caption='Number of Records' datatype='integer' name='[Number of Records]' role='measure' type='quantitative' user:auto-column='numrec'>
        <calculation class='tableau' formula='1' />
      </column>
    </datasource>
  </datasources>
  <worksheets>
    <worksheet name='Revenue by store'>
      <table><view><datasources><datasource caption='Orders' name='federated.0abc123' /><datasource name='Parameters' /></datasources></view></table>
    </worksheet>
  </worksheets>
</workbook>
`;

const mString = (text: string) => `"${text.replace(/"/g, '""')}"`;
const MODEL = {
  name: 'SemanticModel',
  compatibilityLevel: 1567,
  model: {
    expressions: [
      { name: 'StartDate', kind: 'm', expression: '#date(2024, 1, 1) meta [IsParameterQuery=true, Type="Date", IsParameterQueryRequired=true]' },
      { name: 'Region', kind: 'm', expression: '"Philadelphia" meta [IsParameterQuery=true, Type="Text", IsParameterQueryRequired=true]' },
      { name: 'SalesSql', kind: 'm', expression: mString('select location_id, sum(order_total) as revenue from dev.orders group by 1') },
    ],
    tables: [
      {
        name: 'Store revenue',
        partitions: [{
          name: 'Store revenue',
          mode: 'import',
          source: {
            type: 'm',
            expression: [
              'let',
              '    Source = PostgreSQL.Database("warehouse.internal", "jaffle_shop"),',
              `    Query = Value.NativeQuery(Source, "select l.location_name, sum(o.order_total) as revenue#(lf)from dev.orders o#(lf)join dev.locations l on l.location_id = o.location_id#(lf)where o.ordered_at >= '" & Date.ToText(StartDate, "yyyy-MM-dd") & "' and l.location_name = '" & Region & "'#(lf)group by 1", null, [EnableFolding=true])`,
              'in',
              '    Query',
            ],
          },
        }],
        measures: [{ name: 'Total Revenue', expression: "SUM('Store revenue'[revenue])" }],
      },
      {
        name: 'Orders by month',
        partitions: [{ name: 'Orders by month', mode: 'import', source: { type: 'm', expression: `let\n    Source = Sql.Database("mssql.internal", "jaffle", [Query=${mString("select date_trunc('month', ordered_at) as order_month, count(*) as orders from dev.orders group by 1")}])\nin\n    Source` } }],
      },
      {
        name: 'Location revenue',
        partitions: [{ name: 'Location revenue', mode: 'import', source: { type: 'm', expression: 'let\n    Source = Odbc.Query("dsn=warehouse", SalesSql)\nin\n    Source' } }],
      },
      {
        name: 'customers',
        partitions: [{ name: 'customers', mode: 'import', source: { type: 'm', expression: 'let\n    Source = Sql.Database("mssql.internal", "jaffle"),\n    dev_customers = Source{[Schema="dev",Item="customers"]}[Data]\nin\n    dev_customers' } }],
      },
      {
        name: 'Targets',
        partitions: [{ name: 'Targets', mode: 'import', source: { type: 'm', expression: 'let\n    Source = Csv.Document(File.Contents("C:\\\\targets.csv"),[Delimiter=","])\nin\n    Source' } }],
      },
      { name: '_Measures', partitions: [{ name: '_Measures', source: { type: 'calculated', expression: '{BLANK()}' } }] },
    ],
  },
};
const utf16 = (text: string) => Buffer.from(text, 'utf16le');

describe('Tableau workbooks', () => {
  it('reads each Custom SQL query once, with its parameters, connection and worksheets', () => {
    const extracted = readBiFile(Buffer.from(WORKBOOK), 'reports/revenue.twb');
    expect(extracted.sources).toHaveLength(1);
    const source = extracted.sources[0];
    expect(source.path).toBe('reports/revenue.twb#Orders/Revenue by store');
    expect(source.sourceKind).toBe('tableau-workbook');
    expect(source.content).toBe(`-- name: Revenue by store
-- zlens-note: From Tableau workbook revenue.twb, data source Orders on PostgreSQL.
-- zlens-note: Used by worksheet Revenue by store.
SELECT l.location_name, SUM(o.order_total) AS revenue
FROM dev.orders o
JOIN dev.locations l ON l.location_id = o.location_id
WHERE o.ordered_at >= \${start_date}
  AND l.location_name = \${store}
GROUP BY 1
`);
    expect(source.parameters).toEqual([
      { name: 'start_date', written: '<Parameters.Start Date>', valueType: 'date', default: '2024-01-01' },
      { name: 'store', written: '<Parameters.Store>', valueType: 'string', default: 'Philadelphia' },
    ]);
    expect(extracted.skipped.map((item) => [item.kind, item.reason, item.sql])).toEqual([
      ['calculations', '1 calculated field from data source Orders has no SQL to import. Simple, filtered and ratio calculations become metric drafts; the rest are listed with why.', 'Revenue per Store: SUM([revenue]) / COUNTD([location_name])'],
      ['no-sql', 'Tableau data source Customers reads a table directly, with no Custom SQL to import. ZLens reads those tables from the database itself.', 'dev.customers'],
    ]);
  });

  it('reads the workbook inside a packaged workbook (.twbx)', () => {
    const twbx = zip([
      { name: 'revenue.twb', data: Buffer.from(WORKBOOK), deflate: true },
      { name: 'Data/Extracts/orders.hyper', data: Buffer.alloc(64) },
    ]);
    expect(listZipEntries(twbx).map((entry) => entry.name)).toEqual(['revenue.twb', 'Data/Extracts/orders.hyper']);
    const extracted = readBiFile(twbx, 'reports/revenue.twbx');
    expect(extracted.sources.map((source) => source.path)).toEqual(['reports/revenue.twbx#Orders/Revenue by store']);
  });
});

/**
 * Tableau 2020.2 to 2024 write the newer data model under feature-flag names
 * (`_.fcp.ObjectModelEncapsulateLegacy.true...relation`) next to a `false`
 * copy for older versions, with the plain `<relation>` only in the object
 * graph; 2025.1 and later write the same workbook with plain names. Written by
 * hand after that structure.
 */
describe('a workbook saved by Tableau 2020.2 to 2024 (feature-flag element names)', () => {
  const FLAG = '_.fcp.ObjectModelEncapsulateLegacy';
  const ORDERS = `<relation connection='postgres.1' name='ORDERS' table='[public].[orders]' type='table' />`;
  const CUSTOMERS = `<relation connection='postgres.1' name='CUSTOMERS' table='[public].[customers]' type='table' />`;
  const JOIN = `<relation join='inner' type='join'><clause type='join'><expression op='='><expression op='[ORDERS].[customer_id]' /><expression op='[CUSTOMERS].[id]' /></expression></clause>${ORDERS}${CUSTOMERS}</relation>`;
  const QUERY = `<relation connection='postgres.1' name='Custom SQL Query' type='text'>SELECT * FROM public.orders WHERE amount &gt; 0</relation>`;
  /** For each shape: what the copy for older versions holds, and what the current one holds; then the object graph's objects. */
  const SHAPES = {
    table: { legacy: ORDERS, current: ORDERS, objects: [ORDERS] },
    join: { legacy: JOIN, current: JOIN, objects: [JOIN] },
    relationships: { legacy: ORDERS, current: `<relation type='collection'>${ORDERS}${CUSTOMERS}</relation>`, objects: [ORDERS, CUSTOMERS] },
    'custom SQL': { legacy: QUERY, current: QUERY, objects: [QUERY] },
  };
  /** `<relation …>` as `<prefix…relation …>`: only the outer element carries the flag. */
  const renamed = (relation: string, prefix: string) => relation
    .replace(/^<relation/, `<${prefix}relation`)
    .replace(/<\/relation>$/, `</${prefix}relation>`);

  function recentWorkbook(shape: keyof typeof SHAPES, flagged: boolean): string {
    const { legacy, current, objects } = SHAPES[shape];
    const tag = (name: string) => (flagged ? `${FLAG}.true...${name}` : name);
    const table = shape === 'custom SQL' ? 'Custom SQL Query' : 'ORDERS';
    const records = [['Sales', 'amount', 'real', table], ['Region', 'region', 'string', table], ['Segment', 'segment', 'string', 'CUSTOMERS']]
      .map(([local, remote, type, parent]) => `<metadata-record class='column'><remote-name>${remote}</remote-name><local-name>[${local}]</local-name><parent-name>[${parent}]</parent-name><local-type>${type}</local-type><${tag('object-id')}>[${parent}_1]</${tag('object-id')}></metadata-record>`)
      .join('\n');
    return `<?xml version='1.0' encoding='utf-8' ?>
<workbook source-build='2023.1.0' version='18.1'>
  <document-format-change-manifest>${flagged ? `<${FLAG}.true...ObjectModelEncapsulateLegacy /><_.fcp.ObjectModelTableType.true...ObjectModelTableType />` : '<ObjectModelEncapsulateLegacy /><ObjectModelTableType />'}</document-format-change-manifest>
  <datasources>
    <datasource caption='Orders' inline='true' name='federated.recent' version='18.1'>
      <connection class='federated'>
        <named-connections><named-connection caption='warehouse' name='postgres.1'><connection class='postgres' dbname='analytics' /></named-connection></named-connections>
        ${flagged ? renamed(legacy, `${FLAG}.false...`) + renamed(current, `${FLAG}.true...`) : current}
        <metadata-records>${records}</metadata-records>
      </connection>
      <column caption='Total Sales' datatype='real' name='[Calculation_1]' role='measure' type='quantitative'><calculation class='tableau' formula='SUM([Sales])' /></column>
      <${flagged ? '_.fcp.ObjectModelTableType.true...column' : 'column'} caption='Orders' datatype='table' name='[__tableau_internal_object_id__].[ORDERS_1]' role='measure' type='quantitative' />
      <${tag('object-graph')}>
        <objects>${objects.map((relation, index) => `<object caption='Object ${index + 1}' id='Object_${index + 1}'><properties context=''>${relation}</properties></object>`).join('')}</objects>
        ${shape === 'relationships' ? `<relationships><relationship><expression op='='><expression op='[customer_id]' /><expression op='[id]' /></expression><first-end-point object-id='Object_1' /><second-end-point object-id='Object_2' /></relationship></relationships>` : ''}
      </${tag('object-graph')}>
    </datasource>
  </datasources>
  <worksheets><worksheet name='Sales'><table><view><datasources><datasource caption='Orders' name='federated.recent' /></datasources></view></table></worksheet></worksheets>
</workbook>`;
  }
  const read = (shape: keyof typeof SHAPES, flagged = true) => readBiFile(Buffer.from(recentWorkbook(shape, flagged)), 'reports/recent.twb');
  const ordersTable = { name: 'ORDERS', source: { schema: 'public', table: 'orders', database: 'analytics', connector: 'PostgreSQL' } };

  it('reads it as the same workbook saved with plain names', () => {
    for (const shape of Object.keys(SHAPES) as Array<keyof typeof SHAPES>) expect(read(shape), shape).toEqual(read(shape, false));
  });

  it('finds the table of a single-table data source once, so its calculations become metric drafts', () => {
    const extracted = read('table');
    expect(extracted.models![0]!.tables).toEqual([ordersTable]);
    expect(extracted.models![0]!.noTables).toBeUndefined();
    expect(extracted.models![0]!.joins).toBeUndefined();
    expect(extracted.inventory!.tablesWithoutSql).toBe(1);
    expect(extracted.skipped.find((item) => item.kind === 'no-sql')?.sql).toBe('public.orders');
    const converted = convertCalculationsToMetricDrafts(extracted.inventory!.calculations, extracted.models!, { domain: 'imported', importedAt: '2026-12-04T00:00:00Z' });
    expect(converted.conversions[0]).toMatchObject({ outcome: 'drafted', metric: 'total_sales' });
    expect(converted.drafts[0]!.definition).toMatchObject({ type: 'sum', sql: 'amount', table: 'public.orders' });
  });

  it('reads a join once, the outer join included', () => {
    expect(read('join').models![0]).toMatchObject({
      tables: [ordersTable, { name: 'CUSTOMERS' }],
      joins: { tables: 2, inner: ['ORDERS with CUSTOMERS'] },
    });
  });

  it('reads every table of relationships, each once', () => {
    expect(read('relationships').models![0]!.tables.map((table) => table.name)).toEqual(['ORDERS', 'CUSTOMERS']);
    expect(read('relationships').models![0]!.joins).toBeUndefined();
  });

  it('keeps one Custom SQL query, and names it as what the calculations read', () => {
    const extracted = read('custom SQL');
    expect(extracted.sources.map((source) => source.path)).toEqual(['reports/recent.twb#Orders/Orders']);
    expect(extracted.models![0]!.tables).toEqual([{ name: 'Custom SQL Query', noTable: 'It reads Custom SQL, a query rather than a table.' }]);
    expect(extracted.models![0]!.noTables).toBeUndefined();
  });
});

describe('Power BI templates and projects', () => {
  const pbit = () => zip([
    { name: 'Version', data: utf16('1.28') },
    { name: 'DataModelSchema', data: utf16(JSON.stringify(MODEL)), deflate: true },
    { name: 'Report/Layout', data: utf16('{}'), deflate: true },
  ]);

  it('reads native SQL from Value.NativeQuery, a connector Query option and Odbc.Query, with parameters', () => {
    const extracted = readBiFile(pbit(), 'reports/Sales.pbit');
    expect(extracted.sources.map((source) => [source.path, source.content])).toEqual([
      ['reports/Sales.pbit#Store revenue', `-- name: Store revenue
-- zlens-note: From Power BI Sales.pbit, table Store revenue on PostgreSQL.
select l.location_name, sum(o.order_total) as revenue
from dev.orders o
join dev.locations l on l.location_id = o.location_id
where o.ordered_at >= \${start_date} and l.location_name = \${region}
group by 1
`],
      ['reports/Sales.pbit#Orders by month', `-- name: Orders by month
-- zlens-note: From Power BI Sales.pbit, table Orders by month on SQL Server.
select date_trunc('month', ordered_at) as order_month, count(*) as orders from dev.orders group by 1
`],
      ['reports/Sales.pbit#Location revenue', `-- name: Location revenue
-- zlens-note: From Power BI Sales.pbit, table Location revenue on ODBC.
select location_id, sum(order_total) as revenue from dev.orders group by 1
`],
    ]);
    expect(extracted.sources[0].parameters).toEqual([
      { name: 'start_date', written: 'StartDate', valueType: 'date', default: '2024-01-01' },
      { name: 'region', written: 'Region', valueType: 'string', default: 'Philadelphia' },
    ]);
    expect(extracted.skipped.map((item) => [item.kind, item.sql])).toEqual([
      ['no-sql', 'customers (dev.customers)'],
      ['no-sql', 'Targets (Csv.Document, File.Contents)'],
      ['calculations', "Total Revenue = SUM('Store revenue'[revenue])"],
    ]);
    expect(extracted.skipped[2].reason).toBe('1 DAX measure has no SQL to import. Simple, filtered and ratio measures become metric drafts; the rest are listed with why.');
  });

  it('marks Power Query code it cannot read as a parameter to check', () => {
    const reading = readPowerQuery('let Source = Sql.Database("s", "d", [Query="select * from dev.orders where region = \'" & Text.Upper(Region) & "\'"]) in Source', { parameters: new Map(), shared: new Map() });
    expect(reading.queries[0].sql).toBe('select * from dev.orders where region = ${power_query_value_1}');
    expect(reading.queries[0].notes[0]).toMatch(/Power Query code ZLens cannot read \(Text\.Upper \( Region \)\)/);
    expect(readPowerQuery('let Source = Web.Contents("https://x", [Query=[a="b"]]) in Source', { parameters: new Map(), shared: new Map() }).queries).toEqual([]);
    expect(readPowerQueryParameter('RangeStart', '#datetime(1990, 1, 1, 0, 0, 0) meta [IsParameterQuery=true, Type="DateTime", IsParameterQueryRequired=true]'))
      .toEqual({ name: 'range_start', valueType: 'date', default: '1990-01-01' });
  });

  it('says how to get a template from a .pbix, and lists a damaged file instead of failing', () => {
    expect(readBiFile(Buffer.from('PK'), 'reports/Sales.pbix').skipped[0]).toMatchObject({ kind: 'unreadable', reason: expect.stringContaining('File → Export → Power BI template') });
    expect(readZipFile(pbit(), (name) => name === 'Version')?.data.toString('utf16le')).toBe('1.28');
  });

  it('reads uploaded files: a .pbit sent base64-encoded and a .twb as text', () => {
    const root = mkdtempSync(join(tmpdir(), 'dql-bi-upload-'));
    roots.push(root);
    const session = createBlockStudioImportSession(root, {
      inputMode: 'upload',
      sources: [
        { path: 'Sales.pbit', content: pbit().toString('base64'), encoding: 'base64' },
        { path: 'revenue.twb', content: WORKBOOK },
      ],
      domain: 'finance',
    });
    // A reopened import says which files it read, not how many.
    expect(session.inputPath).toBe('Sales.pbit, revenue.twb');
    expect(session.candidates.map((candidate) => candidate.sourcePath)).toEqual([
      'Sales.pbit#Store revenue',
      'Sales.pbit#Orders by month',
      'Sales.pbit#Location revenue',
      'revenue.twb#Orders/Revenue by store',
    ]);
  });

  it('imports a folder of SQL, Tableau and Power BI files into drafts, with defaults for their parameters', () => {
    const root = mkdtempSync(join(tmpdir(), 'dql-bi-import-'));
    roots.push(root);
    const legacy = join(root, 'legacy');
    const definition = join(legacy, 'Sales.SemanticModel', 'definition');
    mkdirSync(join(definition, 'tables'), { recursive: true });
    mkdirSync(join(legacy, 'Sales.SemanticModel', '.pbi'), { recursive: true });
    writeFileSync(join(legacy, 'revenue.twb'), WORKBOOK);
    writeFileSync(join(legacy, 'Sales.pbit'), pbit());
    writeFileSync(join(legacy, 'Old.pbix'), Buffer.from('PK not really'));
    writeFileSync(join(legacy, 'broken.twbx'), Buffer.from('not a zip'));
    writeFileSync(join(legacy, 'Sales.pbip'), '{"version":"1.0","artifacts":[{"report":{"path":"Sales.Report"}}]}');
    writeFileSync(join(definition, 'model.tmdl'), 'model Model\n\tculture: en-US\n');
    writeFileSync(join(definition, 'expressions.tmdl'), 'expression Since = "2024-06-01" meta [IsParameterQuery=true, Type="Text", IsParameterQueryRequired=true]\n\tlineageTag: 1\n\n\tannotation PBI_ResultType = Text\n');
    writeFileSync(join(definition, 'tables', 'recent_orders.tmdl'), `table recent_orders
\tlineageTag: 2

\tmeasure 'Order Count' = COUNTROWS(recent_orders)
\t\tformatString: 0
\t\tlineageTag: 3

\tcolumn order_id
\t\tdataType: int64
\t\tsourceColumn: order_id

\tpartition recent_orders = m
\t\tmode: directQuery
\t\tsource =
\t\t\t\tlet
\t\t\t\t    Source = Value.NativeQuery(PostgreSQL.Database("warehouse.internal", "jaffle_shop"), "select order_id, ordered_at from dev.orders where ordered_at >= '" & Since & "'", null, [EnableFolding=true])
\t\t\t\tin
\t\t\t\t    Source

\tannotation PBI_ResultType = Table
`);
    writeFileSync(join(legacy, 'Sales.SemanticModel', '.pbi', 'cache.tmdl'), 'table ignored\n');

    const session = createBlockStudioImportSession(root, { inputPath: 'legacy', domain: 'finance', owner: 'analytics@jaffle.shop' });
    expect(session.candidates.map((candidate) => [candidate.name, candidate.sourceKind, candidate.sourcePath])).toEqual([
      ['Store Revenue', 'powerbi-project', 'legacy/Sales.pbit#Store revenue'],
      ['Orders By Month', 'powerbi-project', 'legacy/Sales.pbit#Orders by month'],
      ['Location Revenue', 'powerbi-project', 'legacy/Sales.pbit#Location revenue'],
      ['Revenue By Store', 'tableau-workbook', 'legacy/revenue.twb#Orders/Revenue by store'],
      ['Recent Orders', 'powerbi-project', 'legacy/Sales.SemanticModel/definition#recent_orders'],
    ]);
    const tableau = session.candidates[3];
    expect(tableau.dqlSource).toContain('start_date = "2024-01-01"');
    expect(tableau.dqlSource).toContain('store = "Philadelphia"');
    expect(tableau.warnings.join(' ')).toContain('From Tableau workbook revenue.twb, data source Orders on PostgreSQL.');
    const tmdl = session.candidates[4];
    expect(tmdl.sql).toContain("where ordered_at >= ${since}");
    expect(tmdl.dqlSource).toContain('since = "2024-06-01"');
    expect(session.skippedStatements?.map((item) => [item.kind, item.sourcePath])).toEqual([
      ['unreadable', 'legacy/Old.pbix'],
      ['no-sql', 'legacy/Sales.pbit'],
      ['no-sql', 'legacy/Sales.pbit'],
      ['calculations', 'legacy/Sales.pbit'],
      ['unreadable', 'legacy/broken.twbx'],
      ['calculations', 'legacy/revenue.twb#Orders'],
      ['no-sql', 'legacy/revenue.twb#Customers'],
      ['calculations', 'legacy/Sales.SemanticModel/definition'],
    ]);
  });
});

describe('a Power BI report, counted', () => {
  it('reads pages and visual types from a template layout (Report/Layout) or an older report.json', () => {
    const layout = JSON.stringify({
      sections: [
        { displayName: 'Overview', visualContainers: [{ config: JSON.stringify({ singleVisual: { visualType: 'card' } }) }, { config: JSON.stringify({ singleVisual: { visualType: 'lineChart' } }) }] },
        { name: 'ReportSection2', visualContainers: [{ config: '{not json' }, { config: JSON.stringify({ singleVisualGroup: {} }) }] },
      ],
    });
    expect(readPowerBiReportLayout(layout)).toEqual([
      { name: 'Overview', kind: 'page', visuals: ['card', 'lineChart'] },
      { name: 'ReportSection2', kind: 'page', visuals: [] },
    ]);
  });
});

describe('a TMDL calculated column, read', () => {
  it('keeps its formula and leaves out the properties written under it', () => {
    const text = [
      'table Sales',
      '\tcolumn Weekday = FORMAT(Sales[Date], "dddd")',
      '\t\tdataType: string',
      '\t\tsummarizeBy: none',
      '\t\tlineageTag: 1234',
      '',
      '\tcolumn Amount',
      '\t\tdataType: double',
      '\t\tsourceColumn: amount',
    ].join('\n');
    const read = readBiFile(Buffer.from(text), 'Sales.SemanticModel/definition/tables/Sales.tmdl');
    expect(read.inventory!.calculations.map((calculation) => [calculation.name, calculation.role, calculation.formula])).toEqual([
      ['Weekday', 'column', 'FORMAT(Sales[Date], "dddd")'],
    ]);
  });
});

