/**
 * The one reader of a block's `visualization { }` section.
 *
 * The manifest, lineage, the notebook runtime, Block Studio and the notebook
 * app each had their own reader. Two of them checked `prop.key` and
 * `'Literal'`, which the parser never produces (it writes `name` and
 * `StringLiteral`), so they always said "no chart". Two more scanned the text
 * with a regex that stopped at the first `}` and dropped dotted names. Every
 * caller now reads the same parsed section.
 *
 * Browser-safe: no Node imports.
 */
import { NodeKind, type BlockVisualizationNode, type ExpressionNode, type ProgramNode } from '../ast/nodes.js';
import { parse } from '../parser/parser.js';

/** A block's `visualization { }` settings, every property as text. */
export interface BlockVisualization {
  chart?: string;
  x?: string;
  y?: string;
  y2?: string;
  color?: string;
  title?: string;
  /** Every property the section sets, by name, including the ones above. */
  properties: Record<string, string>;
}

/** The text of one property value; undefined for an expression that has no single text form. */
function propertyText(value: ExpressionNode | undefined): string | undefined {
  if (!value) return undefined;
  switch (value.kind) {
    case NodeKind.StringLiteral:
      return value.value;
    case NodeKind.Identifier:
      return value.name;
    case NodeKind.NumberLiteral:
    case NodeKind.BooleanLiteral:
      return String(value.value);
    case NodeKind.TemplateString:
      return value.parts.map((part) => (typeof part === 'string' ? part : propertyText(part) ?? '')).join('');
    default:
      return undefined;
  }
}

/** Read a parsed `visualization { }` section. Undefined when there is none, or it sets nothing. */
export function readBlockVisualization(section: BlockVisualizationNode | undefined | null): BlockVisualization | undefined {
  if (!section?.properties?.length) return undefined;
  const properties: Record<string, string> = {};
  for (const property of section.properties) {
    const text = propertyText(property.value);
    // The first setting of a name wins, as the earlier readers did.
    if (text !== undefined && !(property.name in properties)) properties[property.name] = text;
  }
  if (Object.keys(properties).length === 0) return undefined;
  const pick = (name: string) => properties[name];
  const known = ['chart', 'x', 'y', 'y2', 'color', 'title'] as const;
  const out: BlockVisualization = { properties };
  for (const name of known) {
    const value = pick(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

function firstBlockVisualization(source: string): BlockVisualizationNode | undefined {
  let program: ProgramNode;
  try {
    program = parse(source);
  } catch {
    // The parser throws once it has collected its errors; a block that does not parse has no section here.
    return undefined;
  }
  for (const statement of program.statements) {
    if (statement.kind === NodeKind.BlockDecl && statement.visualization) return statement.visualization;
  }
  return undefined;
}

/**
 * The `visualization { }` section of a block's source, brace-aware and
 * skipping strings and comments, so `title = "a } b"` and a `}` in a comment
 * do not end it early.
 */
function visualizationSectionText(source: string): string | undefined {
  const start = /\bvisualization\s*\{/.exec(source);
  if (!start) return undefined;
  let depth = 0;
  for (let index = start.index + start[0].length - 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === '"' || char === "'") {
      const triple = source.startsWith(char.repeat(3), index);
      const close = source.indexOf(triple ? char.repeat(3) : char, index + (triple ? 3 : 1));
      if (close === -1) return undefined;
      index = close + (triple ? 2 : 0);
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index);
      if (end === -1) return undefined;
      index = end;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start.index, index + 1);
    }
  }
  return undefined;
}

/**
 * Read the `visualization { }` section from a block's source. A block that
 * does not parse yet (Block Studio while the author is typing) still has its
 * section read on its own, by the same parser.
 */
export function readBlockVisualizationSource(source: string): BlockVisualization | undefined {
  if (!/\bvisualization\s*\{/.test(source)) return undefined;
  const whole = readBlockVisualization(firstBlockVisualization(source));
  if (whole) return whole;
  const section = visualizationSectionText(source);
  if (!section) return undefined;
  return readBlockVisualization(firstBlockVisualization(`block "visualization" {\n  type = "custom"\n  ${section}\n}\n`));
}
