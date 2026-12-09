import { NodeKind, type BlockDeclNode, type BlockParamEntry, type BlockParamType, type ExpressionNode } from '../ast/index.js';

export type BlockParameterPolicy = 'dynamic' | 'static' | 'business' | 'derived' | 'optional' | 'ambiguous_review_required';

export type BlockParameterBinding =
  | { kind: 'sql_value' }
  | { kind: 'semantic_filter'; field: string; operator: 'equals' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' }
  | { kind: 'limit' };

export interface BlockParameterDefinition {
  name: string;
  type: BlockParamType;
  required: boolean;
  default?: unknown;
  policy: BlockParameterPolicy;
  binding?: BlockParameterBinding;
}

export interface ResolvedBlockParameter {
  name: string;
  value: unknown;
  source: 'explicit' | 'default';
}

export interface BlockParameterResolution {
  values: Record<string, unknown>;
  resolved: ResolvedBlockParameter[];
  unresolved: string[];
  errors: string[];
}

export interface SemanticRuntimeParameterBindings {
  filters: Array<{ dimension: string; operator: string; values: string[] }>;
  limit?: number;
}

/**
 * Converts the compact AST parameter shape into a durable runtime contract.
 * Legacy parameters continue to work: their type is inferred from the default
 * and their policy comes from the existing parameterPolicy section.
 */
export function blockParameterDefinitions(block: BlockDeclNode): BlockParameterDefinition[] {
  const policies = new Map((block.parameterPolicy ?? []).map((entry) => [entry.name, normalizePolicy(entry.policy)]));
  const interpolationNames = new Set(block.query?.interpolations.map((entry) => entry.variableName) ?? []);
  const bindings = new Map((block.filterBindings ?? []).map((entry) => [entry.filter, entry.binding]));
  const seen = new Set<string>();

  return (block.params?.params ?? []).flatMap((entry) => {
    if (seen.has(entry.name)) return [];
    seen.add(entry.name);
    const defaultValue = entry.initializer ? evaluateBlockParameterExpression(entry.initializer) : undefined;
    const type = entry.paramType ?? inferBlockParameterType(defaultValue);
    const policy = policies.get(entry.name) ?? (entry.initializer ? 'dynamic' : 'dynamic');
    const binding = inferBinding({ entry, interpolationNames, filterBinding: bindings.get(entry.name), blockType: block.blockType, requestedFilters: block.requestedFilters, defaultValue });
    return [{
      name: entry.name,
      type,
      required: !entry.initializer,
      ...(entry.initializer ? { default: defaultValue } : {}),
      policy,
      ...(binding ? { binding } : {}),
    }];
  });
}

/** Resolve UI/API overrides without permitting SQL fragments or structural changes. */
export function resolveBlockParameterValues(
  definitions: BlockParameterDefinition[],
  overrides: Record<string, unknown> = {},
): BlockParameterResolution {
  const values: Record<string, unknown> = {};
  const resolved: ResolvedBlockParameter[] = [];
  const unresolved: string[] = [];
  const errors: string[] = [];

  for (const definition of definitions) {
    const hasOverride = Object.prototype.hasOwnProperty.call(overrides, definition.name);
    const raw = hasOverride ? overrides[definition.name] : definition.default;
    if (raw === undefined || raw === null || raw === '') {
      if (definition.required) unresolved.push(definition.name);
      continue;
    }
    const coerced = coerceParameterValue(raw, definition.type);
    if (!coerced.ok) {
      errors.push(`Parameter "${definition.name}" must be ${definition.type}.`);
      continue;
    }
    values[definition.name] = coerced.value;
    resolved.push({ name: definition.name, value: coerced.value, source: hasOverride ? 'explicit' : 'default' });
  }

  return { values, resolved, unresolved, errors };
}

/**
 * Lowers a semantic block's typed runtime values into the semantic-layer query
 * contract. Keeping this in core gives Notebook, Ask, Apps, CLI, and MCP the
 * same filter/limit behavior instead of maintaining surface-specific rules.
 */
export function blockSemanticRuntimeBindings(
  block: BlockDeclNode,
  values: Record<string, unknown> = {},
): SemanticRuntimeParameterBindings {
  if (block.blockType !== 'semantic') return { filters: [] };

  const filters: SemanticRuntimeParameterBindings['filters'] = [];
  let limit: number | undefined;
  for (const definition of blockParameterDefinitions(block)) {
    const value = values[definition.name];
    if (value === undefined || value === null || value === '') continue;
    if (definition.binding?.kind === 'semantic_filter') {
      const rawValues = Array.isArray(value) ? value : [value];
      // Nothing selected in a multi-select means no filter, like an empty value above.
      if (rawValues.length === 0) continue;
      filters.push({
        dimension: definition.binding.field,
        operator: definition.binding.operator,
        values: rawValues.map((item) => String(item)),
      });
    } else if (definition.binding?.kind === 'limit') {
      const parsed = typeof value === 'number' ? value : Number(value);
      if (Number.isFinite(parsed) && parsed > 0) limit = Math.floor(parsed);
    }
  }
  return { filters, ...(limit !== undefined ? { limit } : {}) };
}

export function evaluateBlockParameterExpression(node: ExpressionNode): unknown {
  switch (node.kind) {
    case NodeKind.StringLiteral:
    case NodeKind.NumberLiteral:
    case NodeKind.BooleanLiteral:
      return node.value;
    case NodeKind.ArrayLiteral:
      return node.elements.map(evaluateBlockParameterExpression);
    case NodeKind.Identifier:
      return node.name;
    default:
      return undefined;
  }
}

export function inferBlockParameterType(value: unknown): BlockParamType {
  if (Array.isArray(value)) {
    const types = new Set(value.map((item) => typeof item));
    if (types.size === 1 && types.has('number')) return 'number[]';
    if (value.every((item) => isDateString(item))) return 'date[]';
    return 'string[]';
  }
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (isDateString(value)) return 'date';
  return 'string';
}

function inferBinding(input: {
  entry: BlockParamEntry;
  interpolationNames: Set<string>;
  filterBinding?: string;
  blockType: BlockDeclNode['blockType'];
  requestedFilters?: string[];
  defaultValue?: unknown;
}): BlockParameterBinding | undefined {
  if (input.interpolationNames.has(input.entry.name)) return { kind: 'sql_value' };
  if (input.entry.name === 'top_n' || input.filterBinding?.toLowerCase() === 'limit') return { kind: 'limit' };
  if (input.blockType === 'semantic' && input.filterBinding) {
    const operator = input.entry.name.endsWith('_set')
      ? 'in'
      : nameComparison(input.entry.name)
        ?? requestedComparison(input.requestedFilters, input.filterBinding, input.defaultValue)
        ?? 'equals';
    return { kind: 'semantic_filter', field: input.filterBinding, operator };
  }
  return undefined;
}

/**
 * The comparison a parameter's name carries, as `_set` carries `in`. A From
 * Metrics answer for a period is saved with one parameter per bound, named for
 * its comparison (`order_date_gte`, `order_date_lt`), so each bound keeps its
 * comparison when a person changes its value on the page, or when the block's
 * source is written again from its parameters.
 */
function nameComparison(name: string): 'gt' | 'gte' | 'lt' | 'lte' | undefined {
  const suffix = /_(gte|gt|lte|lt)$/i.exec(name)?.[1]?.toLowerCase();
  return suffix === 'gt' || suffix === 'gte' || suffix === 'lt' || suffix === 'lte' ? suffix : undefined;
}

/**
 * Queries saved before their parameters were named for their comparison
 * (`order_date`, `order_date_2`): the comparison a semantic block's own
 * requested filter declares for a parameter. A saved From Metrics answer for "the first quarter of 2025"
 * declares `order_date gte 2025-01-01` and `order_date lt 2025-04-01`, with one
 * parameter for each bound whose default is that bound. Read as `equals`, the
 * two bounds ask for a day that is both dates, and the block returns nothing.
 * Only a filter on the same field with the parameter's own default value is
 * read, and only when it names exactly one comparison.
 */
function requestedComparison(requestedFilters: string[] | undefined, field: string, defaultValue: unknown): 'gt' | 'gte' | 'lt' | 'lte' | undefined {
  if (defaultValue === undefined || defaultValue === null || Array.isArray(defaultValue)) return undefined;
  const value = String(defaultValue).trim();
  const found = new Set<'gt' | 'gte' | 'lt' | 'lte'>();
  for (const filter of requestedFilters ?? []) {
    const parsed = comparisonFilter(filter.trim());
    if (!parsed || parsed.field.trim().toLowerCase() !== field.trim().toLowerCase()) continue;
    if (parsed.value.trim().replace(/^(['"])(.*)\1$/, '$2') !== value) continue;
    found.add(parsed.operator);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/**
 * `<field> <gte|gt|lte|lt> <value>`, read in one pass. It reads what
 * `/^(.+?)\s+(gte|gt|lte|lt)\s+(.+)$/i` reads, without that expression's
 * backtracking on a long run of spaces: the first comparison word with
 * whitespace on both sides, a field before it and a value after it, neither
 * of which crosses a line end.
 */
function comparisonFilter(text: string): { field: string; operator: 'gt' | 'gte' | 'lt' | 'lte'; value: string } | undefined {
  const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/.test(char);
  const isLineEnd = (char: string): boolean => char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
  let firstLineEnd = text.length;
  let lastLineEnd = -1;
  for (let index = 0; index < text.length; index += 1) {
    if (!isLineEnd(text[index]!)) continue;
    if (firstLineEnd === text.length) firstLineEnd = index;
    lastLineEnd = index;
  }
  let runStart = 0;
  for (let at = 1; at < text.length; at += 1) {
    if (isSpace(text[at])) {
      if (!isSpace(text[at - 1])) runStart = at;
      continue;
    }
    // A word that follows whitespace, and a field before that whitespace with no line end in it.
    if (!isSpace(text[at - 1]) || runStart < 1 || firstLineEnd < runStart) continue;
    const word = text.slice(at, at + 3).toLowerCase();
    const operator = word === 'gte' && isSpace(text[at + 3]) ? 'gte'
      : word.startsWith('gt') && isSpace(text[at + 2]) ? 'gt'
        : word === 'lte' && isSpace(text[at + 3]) ? 'lte'
          : word.startsWith('lt') && isSpace(text[at + 2]) ? 'lt'
            : undefined;
    if (!operator) continue;
    let valueStart = at + operator.length;
    while (valueStart < text.length && isSpace(text[valueStart])) valueStart += 1;
    if (valueStart >= text.length || valueStart <= lastLineEnd) continue;
    return { field: text.slice(0, runStart), operator, value: text.slice(valueStart) };
  }
  return undefined;
}

function normalizePolicy(value: string): BlockParameterPolicy {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === 'static' || normalized === 'business' || normalized === 'derived' || normalized === 'optional' || normalized === 'ambiguous_review_required'
    ? normalized
    : 'dynamic';
}

function coerceParameterValue(value: unknown, type: BlockParamType): { ok: true; value: unknown } | { ok: false } {
  if (type.endsWith('[]')) {
    const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : null;
    if (!values) return { ok: false };
    const itemType = type.slice(0, -2) as Exclude<BlockParamType, `${string}[]`>;
    const coerced = values.map((item) => coerceParameterValue(item, itemType));
    return coerced.every((item) => item.ok) ? { ok: true, value: coerced.map((item) => item.value) } : { ok: false };
  }
  if (type === 'number') {
    const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(number) ? { ok: true, value: number } : { ok: false };
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return { ok: true, value };
    if (value === 'true') return { ok: true, value: true };
    if (value === 'false') return { ok: true, value: false };
    return { ok: false };
  }
  if (type === 'date') return isDateString(value) ? { ok: true, value } : { ok: false };
  return typeof value === 'string' || typeof value === 'number' ? { ok: true, value: String(value) } : { ok: false };
}

function isDateString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}
