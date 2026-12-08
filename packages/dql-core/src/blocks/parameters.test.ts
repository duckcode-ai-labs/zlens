import { describe, expect, it } from 'vitest';
import { NodeKind } from '../ast/nodes.js';
import { Parser } from '../parser/parser.js';
import { blockParameterDefinitions, blockSemanticRuntimeBindings, resolveBlockParameterValues } from './parameters.js';

const SOURCE = `block "Regional leaderboard" {
  domain = "sales"
  type = "custom"
  params {
    start_date: date
    end_date: date = "2026-01-31"
    region_set: string[] = ["Central"]
    top_n: number = 10
    include_inactive: boolean = false
  }
  query = """
    SELECT * FROM leaderboard
    WHERE occurred_at >= ${'${start_date}'}
      AND occurred_at <= ${'${end_date}'}
      AND region IN (${ '${region_set}' })
    LIMIT ${'${top_n}'}
  """
}`;

describe('block parameter contract', () => {
  it('parses typed, required, optional, and array parameters', () => {
    const program = new Parser(SOURCE, 'parameters.dql').parse();
    const block = program.statements.find((statement) => statement.kind === NodeKind.BlockDecl);
    expect(block?.kind).toBe(NodeKind.BlockDecl);
    if (!block || block.kind !== NodeKind.BlockDecl) return;

    expect(block.params?.params.map((parameter) => ({
      name: parameter.name,
      type: parameter.paramType,
      required: !parameter.initializer,
    }))).toEqual([
      { name: 'start_date', type: 'date', required: true },
      { name: 'end_date', type: 'date', required: false },
      { name: 'region_set', type: 'string[]', required: false },
      { name: 'top_n', type: 'number', required: false },
      { name: 'include_inactive', type: 'boolean', required: false },
    ]);

    expect(blockParameterDefinitions(block)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'start_date', type: 'date', required: true, binding: { kind: 'sql_value' } }),
      expect.objectContaining({ name: 'region_set', type: 'string[]', default: ['Central'], binding: { kind: 'sql_value' } }),
      expect.objectContaining({ name: 'top_n', type: 'number', default: 10, binding: { kind: 'sql_value' } }),
    ]));
  });

  it('coerces runtime values and reports unresolved required values', () => {
    const block = new Parser(SOURCE, 'parameters.dql').parse().statements[0];
    if (block.kind !== NodeKind.BlockDecl) throw new Error('Expected block');
    const definitions = blockParameterDefinitions(block);

    expect(resolveBlockParameterValues(definitions, { start_date: '2026-01-01', top_n: '25', region_set: 'West, East' }))
      .toMatchObject({
        values: {
          start_date: '2026-01-01',
          end_date: '2026-01-31',
          top_n: 25,
          region_set: ['West', 'East'],
          include_inactive: false,
        },
        unresolved: [],
        errors: [],
      });
    expect(resolveBlockParameterValues(definitions)).toMatchObject({ unresolved: ['start_date'] });
    expect(resolveBlockParameterValues(definitions, { start_date: 'not-a-date' }).errors)
      .toContain('Parameter "start_date" must be date.');
  });

  it('lowers semantic filter and limit values into one shared runtime contract', () => {
    const block = new Parser(`block "Beverage revenue" {
  domain = "commerce"
  type = "semantic"
  metric = "revenue"
  params {
    category_set: string[]
    top_n: number = 10
  }
  filterBindings {
    category_set = "product_category"
    top_n = "limit"
  }
}`, 'semantic-parameters.dql').parse().statements[0];
    if (block.kind !== NodeKind.BlockDecl) throw new Error('Expected block');

    expect(blockSemanticRuntimeBindings(block, { category_set: ['Beverage', 'Coffee'], top_n: '5' })).toEqual({
      filters: [{ dimension: 'product_category', operator: 'in', values: ['Beverage', 'Coffee'] }],
      limit: 5,
    });
  });
});

describe('a semantic block saved from a From Metrics answer for a period (B26)', () => {
  const saved = (requested: string[], params = ['order_date: string = "2025-01-01"', 'order_date_2: string = "2025-04-01"']) => {
    const program = new Parser(`block "Net sales, first quarter of 2025" {
  type = "semantic"
  filterBindings {
    order_date = "sales_lines.order_date"
    order_date_2 = "sales_lines.order_date"
  }
  metrics = ["net_sales"]
  requested_filters = [${requested.map((filter) => `"${filter}"`).join(', ')}]
  params {
    ${params.join('\n    ')}
  }
}`, 'saved.dql').parse();
    const block = program.statements.find((statement) => statement.kind === NodeKind.BlockDecl);
    if (!block || block.kind !== NodeKind.BlockDecl) throw new Error('no block');
    return block;
  };

  it('reads each date parameter with the comparison its own requested filter declares', () => {
    const block = saved(['sales_lines.order_date gte 2025-01-01', 'sales_lines.order_date lt 2025-04-01']);
    expect(blockParameterDefinitions(block).map((definition) => definition.binding)).toEqual([
      { kind: 'semantic_filter', field: 'sales_lines.order_date', operator: 'gte' },
      { kind: 'semantic_filter', field: 'sales_lines.order_date', operator: 'lt' },
    ]);
    expect(blockSemanticRuntimeBindings(block, { order_date: '2025-01-01', order_date_2: '2025-04-01' }).filters).toEqual([
      { dimension: 'sales_lines.order_date', operator: 'gte', values: ['2025-01-01'] },
      { dimension: 'sales_lines.order_date', operator: 'lt', values: ['2025-04-01'] },
    ]);
  });

  it('keeps equals where no requested filter on that field and value declares one comparison', () => {
    // Another field, another value, and one value declared two ways are all read as before.
    expect(blockParameterDefinitions(saved(['sales_lines.ship_date gte 2025-01-01', 'sales_lines.order_date lt 2025-05-01'])).map((definition) => definition.binding?.kind === 'semantic_filter' && definition.binding.operator)).toEqual(['equals', 'equals']);
    expect(blockParameterDefinitions(saved(['sales_lines.order_date gte 2025-01-01', 'sales_lines.order_date lte 2025-01-01'], ['order_date: string = "2025-01-01"'])).map((definition) => definition.binding?.kind === 'semantic_filter' && definition.binding.operator)).toEqual(['equals']);
    expect(blockParameterDefinitions(saved(['sales_lines.order_date=2025-01-01'], ['order_date: string = "2025-01-01"'])).map((definition) => definition.binding?.kind === 'semantic_filter' && definition.binding.operator)).toEqual(['equals']);
  });

  it('reads a bound named for its comparison with that comparison, also after its value is changed on the page', () => {
    // Saved after the fix: each bound is named for its comparison. A person then moved the period to February.
    const program = new Parser(`block "Net sales, first quarter of 2025" {
  type = "semantic"
  filterBindings {
    order_date_gte = "sales_lines.order_date"
    order_date_lt = "sales_lines.order_date"
    region_set = "sales_lines.region"
    amount_gt = "sales_lines.amount"
    amount_lte = "sales_lines.amount"
  }
  metrics = ["net_sales"]
  requested_filters = ["sales_lines.order_date gte 2025-01-01", "sales_lines.order_date lt 2025-04-01"]
  params {
    order_date_gte: string = "2025-02-01"
    order_date_lt: string = "2025-03-01"
    region_set: string[] = ["West"]
    amount_gt: number = 10
    amount_lte: number = 99
  }
}`, 'saved.dql').parse();
    const block = program.statements.find((statement) => statement.kind === NodeKind.BlockDecl);
    if (!block || block.kind !== NodeKind.BlockDecl) throw new Error('no block');
    expect(blockParameterDefinitions(block).map((definition) => definition.binding?.kind === 'semantic_filter' && definition.binding.operator)).toEqual(['gte', 'lt', 'in', 'gt', 'lte']);
    expect(blockSemanticRuntimeBindings(block, { order_date_gte: '2025-02-01', order_date_lt: '2025-03-01' }).filters).toEqual([
      { dimension: 'sales_lines.order_date', operator: 'gte', values: ['2025-02-01'] },
      { dimension: 'sales_lines.order_date', operator: 'lt', values: ['2025-03-01'] },
    ]);
  });
});
