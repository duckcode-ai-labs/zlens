import { describe, expect, it } from 'vitest';
import { parse } from '../parser/parser.js';
import { NodeKind, type BlockDeclNode } from '../ast/nodes.js';
import { readBlockVisualization, readBlockVisualizationSource } from './visualization.js';

const BLOCK = `// dql-format: 1
block "Net Revenue By Nation" {
  type = "custom"
  query = """SELECT nation, SUM(net_revenue) AS net_revenue FROM revenue GROUP BY 1"""
  visualization {
    chart = "bar"
    x = nation
    y = net_revenue
    color = "region"
    title = "Net revenue { by nation }"
    y2 = line_items
    rank = 10
  }
}
`;

function firstBlock(source: string): BlockDeclNode {
  const statement = parse(source).statements.find((node) => node.kind === NodeKind.BlockDecl);
  if (!statement || statement.kind !== NodeKind.BlockDecl) throw new Error('no block');
  return statement;
}

describe('readBlockVisualization', () => {
  it('reads every property of the parsed section, strings and names alike', () => {
    const viz = readBlockVisualization(firstBlock(BLOCK).visualization);
    expect(viz).toEqual({
      chart: 'bar',
      x: 'nation',
      y: 'net_revenue',
      y2: 'line_items',
      color: 'region',
      title: 'Net revenue { by nation }',
      properties: {
        chart: 'bar', x: 'nation', y: 'net_revenue', color: 'region', title: 'Net revenue { by nation }', y2: 'line_items', rank: '10',
      },
    });
  });

  it('says nothing for a block without the section', () => {
    expect(readBlockVisualization(firstBlock('block "A" {\n  type = "custom"\n  query = """SELECT 1"""\n}\n').visualization)).toBeUndefined();
    expect(readBlockVisualization(undefined)).toBeUndefined();
  });
});

describe('readBlockVisualizationSource', () => {
  it('reads the same section from source as from the parsed block', () => {
    expect(readBlockVisualizationSource(BLOCK)).toEqual(readBlockVisualization(firstBlock(BLOCK).visualization));
  });

  it('keeps a title with a brace in it, which the old text scan cut at the first }', () => {
    expect(readBlockVisualizationSource(BLOCK)?.title).toBe('Net revenue { by nation }');
  });

  it('still reads the section of a block that does not parse yet', () => {
    const typing = `block "Draft" {
  type = "custom"
  query = """SELECT nation, SUM(x) AS total FROM t GROUP BY 1"""
  owner =
  visualization {
    chart = "line"
    x = nation
    y = total
  }
}
`;
    expect(readBlockVisualizationSource(typing)).toMatchObject({ chart: 'line', x: 'nation', y: 'total' });
  });

  it('says nothing when the source has no section', () => {
    expect(readBlockVisualizationSource('SELECT 1')).toBeUndefined();
    expect(readBlockVisualizationSource('block "A" {\n  type = "custom"\n  query = """SELECT 1"""\n}\n')).toBeUndefined();
  });
});
