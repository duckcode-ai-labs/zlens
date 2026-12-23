/**
 * Snowflake Semantic Views Provider.
 *
 * Introspects Snowflake's semantic views (CREATE SEMANTIC VIEW) to discover
 * metrics, dimensions, and relationships. Unlike file-based providers (dbt,
 * cubejs), this provider requires a live Snowflake connection.
 *
 * Because dql-core must not depend on dql-connectors, this provider accepts
 * a generic query executor function. The CLI / local-runtime injects the
 * actual Snowflake connector at runtime.
 *
 * Usage:
 *   const provider = new SnowflakeSemanticProvider(async (sql) => {
 *     return connector.execute(sql);
 *   });
 *   const layer = await provider.loadAsync(config, projectRoot);
 *
 * What it reads, per view (all metadata; no table is scanned):
 * - `DESC SEMANTIC VIEW`: tables, relationships, facts, dimensions, metrics.
 * - `SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW`: the view's YAML, a second source.
 *   Read live on 2026-12-02, DESC shows a metric's `NON ADDITIVE BY`
 *   (`NON_ADDITIVE_DIMENSIONS`), though the docs do not say so. The docs show
 *   level-of-detail expressions, `USING` paths and range joins only in the YAML
 *   (`lod_dimension_type`, `using_relationships`, `relationship_columns[].type`).
 * - `SHOW SEMANTIC DIMENSIONS IN <view> FOR METRIC <metric>`: the dimensions
 *   Snowflake allows for each metric, the governed list a breakdown may use.
 *
 * Anything it does not understand is named in `notes` and left out. It never
 * guesses: a metric that does not add up is never imported as a plain sum.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { SemanticLayer } from '../semantic-layer.js';
import type { MetricDefinition, DimensionDefinition, JoinDefinition, TimeDimensionDefinition } from '../semantic-layer.js';
import type { SemanticLayerProviderConfig } from './provider.js';
import { snowflakeSqlName, snowflakeVerifiedQueries, type SnowflakeVerifiedQuery, type VerifiedQueryWrapperTable } from './snowflake-verified-queries.js';

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
/** Version 2 added the view YAML, the dimensions per metric, and which views were chosen. */
const CACHE_VERSION = 2;

interface SnowflakeCacheEntry {
  version?: number;
  /** Which views were asked for (see {@link selectionKey}); a cache of another choice is not used. */
  selection?: string;
  timestamp: number;
  views: SemanticViewInfo[];
  viewDescriptions: Record<string, SnowflakeQueryRow[]>;
  relationships: Record<string, SnowflakeQueryRow[]>;
  describeErrors?: Record<string, string>;
  yaml?: Record<string, string | null>;
  yamlErrors?: Record<string, string>;
  dimensionsForMetric?: Record<string, Record<string, SnowflakeQueryRow[]>>;
  dimensionsErrors?: Record<string, string>;
  /** Views asked for by name that could not be described, with Snowflake's reason. */
  missingViews?: Array<{ database: string; schema: string; name: string; error: string }>;
}

function getCachePath(projectRoot: string): string {
  return join(projectRoot, 'semantic-layer', 'cache', 'snowflake-introspection.json');
}

function readCache(projectRoot: string, selection: string): SnowflakeCacheEntry | null {
  const path = getCachePath(projectRoot);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8')) as SnowflakeCacheEntry;
    if (Date.now() - data.timestamp > CACHE_TTL_MS) return null;
    // An older cache has no YAML and no dimensions per metric: read again rather than import less.
    if (data.version !== CACHE_VERSION || (data.selection ?? '') !== selection) return null;
    return data;
  } catch {
    return null;
  }
}

function writeCache(projectRoot: string, entry: SnowflakeCacheEntry): void {
  const path = getCachePath(projectRoot);
  const dir = join(projectRoot, 'semantic-layer', 'cache');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(entry, null, 2), 'utf-8');
}

type MetricType = MetricDefinition['type'];
type DimensionType = DimensionDefinition['type'];

export interface SnowflakeQueryRow {
  [column: string]: unknown;
}

export interface SnowflakeQueryResult {
  rows: SnowflakeQueryRow[];
}

/** A function that executes a SQL query against Snowflake and returns rows. */
export type SnowflakeQueryExecutor = (sql: string) => Promise<SnowflakeQueryResult>;

/** One semantic view, as `SHOW SEMANTIC VIEWS` lists it. */
export interface SnowflakeSemanticViewRef {
  database: string;
  schema: string;
  name: string;
  comment?: string;
}

export interface SnowflakeSemanticProviderOptions {
  /** Import only these views. Default: every view `SHOW SEMANTIC VIEWS` lists (in the configured database). */
  views?: Array<Pick<SnowflakeSemanticViewRef, 'database' | 'schema' | 'name'>>;
  /** Read Snowflake again even when the one-hour cache holds this choice (an import a person just asked for). */
  fresh?: boolean;
  /** How many `SHOW SEMANTIC DIMENSIONS ... FOR METRIC` run at once. Default 4. */
  concurrency?: number;
  /**
   * The ZLens app for Snowflake only: read each view's verified queries, with the SQL that runs each one as Cortex
   * Analyst does ({@link SnowflakeViewReport.verifiedQueries}). Off by default: the standard import names them and
   * leaves them out, as before.
   */
  verifiedQueries?: boolean;
}

/** What was left out of one view, and why. */
export interface SnowflakeLeftOut {
  kind: 'view' | 'table' | 'relationship' | 'fact' | 'dimension' | 'metric' | 'verified_query' | 'custom_instructions' | 'constraint' | 'other';
  name: string;
  reason: string;
}

/** What one view gave the model, what it left out and why, and which checks ran. */
export interface SnowflakeViewReport {
  /** `DATABASE.SCHEMA.VIEW`, as Snowflake names it. */
  view: string;
  database: string;
  schema: string;
  name: string;
  imported: { tables: number; relationships: number; dimensions: number; metrics: number; nonAdditiveMetrics: number };
  leftOut: SnowflakeLeftOut[];
  /** Plain sentences about the view that are not a left-out object (materializations, a check that could not run). */
  warnings: string[];
  /** Every sentence, left out or warning, in the order found: the provider's `notes` carry these. */
  notes: string[];
  checks: {
    /** Whether the view's YAML was read, so NON ADDITIVE BY, USING, level of detail and range joins were checked. */
    yaml: 'read' | 'not_read' | 'not_asked';
    /** Where each imported metric's valid dimensions came from. */
    validDimensions: 'snowflake' | 'view_structure' | 'mixed' | 'none';
  };
  /**
   * Only when the import asked for them (the ZLens app for Snowflake): the view's verified queries, each with the SQL
   * that runs it as Cortex Analyst does, or why it is left out. Absent otherwise.
   */
  verifiedQueries?: SnowflakeVerifiedQuery[];
}

/** One dimension a metric does not add up across (Snowflake `NON ADDITIVE BY`), in Snowflake's sort order. */
export interface SnowflakeNonAdditiveDimension {
  /** The ZLens dimension reference, `<semantic model>.<dimension>`. */
  dimension: string;
  /** The dimension in the semantic view, `TABLE.DIMENSION`. */
  snowflakeName: string;
  /** `asc` (Snowflake's default): the rows with the last value count, e.g. the latest snapshot. `desc`: the first. */
  sort: 'asc' | 'desc';
  nulls?: 'first' | 'last';
}

/**
 * What an imported Snowflake metric carries for a breakdown. Stored in the
 * metric's `typeParams` (so it survives the YAML round trip):
 * - `non_additive_by`: `[{ dimension, snowflake_name, sort, nulls? }]`
 * - `valid_dimensions`: `string[]` of `<semantic model>.<dimension>`
 * - `required_dimensions`: `string[]`, when Snowflake marks some as required
 * - `valid_dimensions_source`: `show_semantic_dimensions` | `view_structure`
 * Read it with {@link snowflakeMetricFacts}.
 */
export interface SnowflakeMetricFacts {
  nonAdditiveBy?: SnowflakeNonAdditiveDimension[];
  validDimensions?: string[];
  requiredDimensions?: string[];
  validDimensionsSource?: 'show_semantic_dimensions' | 'view_structure';
}

/** The `metricType` of an imported metric that does not add up across some dimensions. The native engine does not compose it. */
export const SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE = 'semi_additive';

/** Read what an imported Snowflake metric carries for a breakdown (see {@link SnowflakeMetricFacts}). Undefined for any other metric. */
export function snowflakeMetricFacts(metric: Pick<MetricDefinition, 'typeParams'>): SnowflakeMetricFacts | undefined {
  const params = metric.typeParams;
  if (!params) return undefined;
  const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined);
  const nonAdditive = Array.isArray(params.non_additive_by)
    ? params.non_additive_by.flatMap((entry): SnowflakeNonAdditiveDimension[] => {
      if (!entry || typeof entry !== 'object') return [];
      const record = entry as Record<string, unknown>;
      if (typeof record.dimension !== 'string') return [];
      return [{
        dimension: record.dimension,
        snowflakeName: typeof record.snowflake_name === 'string' ? record.snowflake_name : record.dimension,
        sort: record.sort === 'desc' ? 'desc' : 'asc',
        ...(record.nulls === 'first' || record.nulls === 'last' ? { nulls: record.nulls } : {}),
      }];
    })
    : undefined;
  const valid = strings(params.valid_dimensions);
  const required = strings(params.required_dimensions);
  const source = params.valid_dimensions_source === 'show_semantic_dimensions' || params.valid_dimensions_source === 'view_structure'
    ? params.valid_dimensions_source
    : undefined;
  if (!nonAdditive && !valid && !required) return undefined;
  return {
    ...(nonAdditive ? { nonAdditiveBy: nonAdditive } : {}),
    ...(valid ? { validDimensions: valid } : {}),
    ...(required && required.length ? { requiredDimensions: required } : {}),
    ...(source ? { validDimensionsSource: source } : {}),
  };
}

const quoteIdentifier = (name: string) => `"${name.replace(/"/g, '""')}"`;
const quoteLiteral = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const viewFqn = (view: { databaseName: string; schemaName: string; name: string }) =>
  `${quoteIdentifier(view.databaseName)}.${quoteIdentifier(view.schemaName)}.${quoteIdentifier(view.name)}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 240);

/** The cache's name for a choice of views: empty for "every view". */
function selectionKey(views: SnowflakeSemanticProviderOptions['views']): string {
  if (!views || views.length === 0) return '';
  return views.map((view) => `${view.database}.${view.schema}.${view.name}`.toUpperCase()).sort().join('|');
}

/** Run `work` over `items`, at most `limit` at a time. */
async function inTurns<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
    }
  });
  await Promise.all(runners);
}

export class SnowflakeSemanticProvider {
  /** What could not be imported, and why (a metric over two tables, an expression the native engine does not run). */
  readonly notes: string[] = [];

  /** One report per view: what it gave the model, what it left out and why. */
  readonly reports: SnowflakeViewReport[] = [];

  readonly name = 'snowflake';

  constructor(
    private readonly executeQuery: SnowflakeQueryExecutor,
    private readonly options: SnowflakeSemanticProviderOptions = {},
  ) {}

  /**
   * Load semantic layer definitions from Snowflake semantic views.
   * This is async because it needs to query Snowflake metadata.
   * Uses a file cache (1-hour TTL) to avoid repeated introspection.
   */
  async loadAsync(
    config: SemanticLayerProviderConfig,
    _projectRoot: string,
  ): Promise<SemanticLayer> {
    const layer = new SemanticLayer();
    const database = config.projectPath; // Reuse projectPath as database filter
    const selection = selectionKey(this.options.views);

    // Try reading from cache first
    const cached = this.options.fresh ? null : readCache(_projectRoot, selection);
    if (cached) {
      this.populateLayerFromCache(layer, cached);
      return layer;
    }

    // 1. The views: the ones asked for, or every view Snowflake lists.
    const chosen = this.options.views?.length
      ? this.options.views.map((view) => ({ name: view.name, databaseName: view.database, schemaName: view.schema }))
      : await this.discoverSemanticViews(database);

    // 2. For each semantic view, load its metrics and dimensions
    const cacheEntry: SnowflakeCacheEntry = {
      version: CACHE_VERSION,
      selection,
      timestamp: Date.now(),
      views: [],
      viewDescriptions: {},
      relationships: {},
      describeErrors: {},
      yaml: {},
      yamlErrors: {},
      dimensionsForMetric: {},
      dimensionsErrors: {},
      missingViews: [],
    };

    for (const view of chosen) {
      const fqn = viewFqn(view);
      try {
        const desc = await this.executeQuery(`DESC SEMANTIC VIEW ${fqn}`);
        cacheEntry.viewDescriptions[fqn] = desc.rows;
      } catch (error) {
        // A view that was asked for by name and cannot be described is named, not skipped in silence.
        if (this.options.views?.length) {
          cacheEntry.missingViews!.push({ database: view.databaseName, schema: view.schemaName, name: view.name, error: errorText(error) });
          continue;
        }
        cacheEntry.describeErrors![fqn] = errorText(error);
      }
      cacheEntry.views.push(view);
      if (!cacheEntry.viewDescriptions[fqn]) continue;

      // The view's YAML: the only documented place for NON ADDITIVE BY, USING, level of detail and range joins.
      try {
        const result = await this.executeQuery(`SELECT SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW(${quoteLiteral(fqn)}) AS VIEW_YAML`);
        const first = result.rows[0];
        const value = first ? (first['VIEW_YAML'] ?? first['view_yaml'] ?? Object.values(first)[0]) : undefined;
        cacheEntry.yaml![fqn] = typeof value === 'string' && value.trim() ? value : null;
        if (cacheEntry.yaml![fqn] === null) cacheEntry.yamlErrors![fqn] = 'Snowflake returned no YAML';
      } catch (error) {
        cacheEntry.yaml![fqn] = null;
        cacheEntry.yamlErrors![fqn] = errorText(error);
      }

      // The dimensions Snowflake allows for each public metric.
      const { objects } = semanticViewObjects(cacheEntry.viewDescriptions[fqn]!);
      const metricObjects = objects.filter((object) =>
        (object.kind === 'METRIC' || object.kind === 'DERIVED_METRIC') && object.props.ACCESS_MODIFIER?.toUpperCase() !== 'PRIVATE');
      const forMetric: Record<string, SnowflakeQueryRow[]> = {};
      // Which spelling of the metric this view accepts: `TABLE.METRIC` first, then the bare name.
      let spelling: 'qualified' | 'bare' | undefined;
      let lastError: string | undefined;
      await inTurns(metricObjects, this.options.concurrency ?? 4, async (metric) => {
        const forms: Array<'qualified' | 'bare'> = metric.parent ? (spelling ? [spelling] : ['qualified', 'bare']) : ['bare'];
        for (const form of forms) {
          const named = form === 'qualified' && metric.parent ? `${quoteIdentifier(metric.parent)}.${quoteIdentifier(metric.name)}` : quoteIdentifier(metric.name);
          try {
            const result = await this.executeQuery(`SHOW SEMANTIC DIMENSIONS IN ${fqn} FOR METRIC ${named}`);
            forMetric[metricKey(metric.parent, metric.name)] = result.rows;
            if (metric.parent) spelling = form;
            return;
          } catch (error) {
            lastError = errorText(error);
          }
        }
      });
      cacheEntry.dimensionsForMetric![fqn] = forMetric;
      if (metricObjects.length > 0 && Object.keys(forMetric).length < metricObjects.length && lastError) {
        cacheEntry.dimensionsErrors![fqn] = lastError;
      }
    }

    // Populate layer from the fresh data
    this.populateLayerFromCache(layer, cacheEntry);

    // Write cache for next time
    writeCache(_projectRoot, cacheEntry);

    return layer;
  }

  /**
   * The semantic views ZLens can see (any privilege on a view lists it), for a person to choose from.
   * `IN ACCOUNT` unless a database is given.
   */
  async listSemanticViews(database?: string): Promise<SnowflakeSemanticViewRef[]> {
    const result = await this.executeQuery(database ? `SHOW SEMANTIC VIEWS IN DATABASE ${quoteIdentifier(database)}` : 'SHOW SEMANTIC VIEWS IN ACCOUNT');
    return result.rows.map((row) => {
      const comment = row['comment'] ?? row['COMMENT'];
      return {
        name: String(row['name'] ?? row['NAME'] ?? ''),
        database: String(row['database_name'] ?? row['DATABASE_NAME'] ?? ''),
        schema: String(row['schema_name'] ?? row['SCHEMA_NAME'] ?? ''),
        ...(typeof comment === 'string' && comment.trim() ? { comment } : {}),
      };
    }).filter((view) => view.name && view.database && view.schema);
  }

  /**
   * Clear the cached introspection so the next load queries Snowflake fresh.
   */
  static clearCache(projectRoot: string): boolean {
    const path = getCachePath(projectRoot);
    if (existsSync(path)) {
      const { unlinkSync } = require('node:fs');
      unlinkSync(path);
      return true;
    }
    return false;
  }

  /**
   * Check if cache is present and fresh.
   */
  static isCached(projectRoot: string): { cached: boolean; age?: number } {
    const path = getCachePath(projectRoot);
    if (!existsSync(path)) return { cached: false };
    try {
      const data = JSON.parse(readFileSync(path, 'utf-8')) as SnowflakeCacheEntry;
      const age = Date.now() - data.timestamp;
      return { cached: age <= CACHE_TTL_MS, age };
    } catch {
      return { cached: false };
    }
  }

  private populateLayerFromCache(layer: SemanticLayer, cache: SnowflakeCacheEntry): void {
    for (const missing of cache.missingViews ?? []) {
      const view = `${missing.database}.${missing.schema}.${missing.name}`;
      const reason = `ZLens cannot describe it (${missing.error}). Your Snowflake admin grants SELECT on it to this app`;
      const note = `view ${view} left out: ${reason}`;
      this.notes.push(`${missing.name}: ${note}`);
      this.reports.push({
        view, database: missing.database, schema: missing.schema, name: missing.name,
        imported: { tables: 0, relationships: 0, dimensions: 0, metrics: 0, nonAdditiveMetrics: 0 },
        leftOut: [{ kind: 'view', name: view, reason }], warnings: [], notes: [note],
        checks: { yaml: 'not_asked', validDimensions: 'none' },
      });
    }
    for (const view of cache.views) {
      const fqn = viewFqn(view);
      // A cache from before version 2 has none of these: the view imports exactly as it did then.
      const extras: SnowflakeViewExtras | undefined = cache.version === CACHE_VERSION
        ? {
          yaml: cache.yaml?.[fqn] ?? null,
          ...(cache.yamlErrors?.[fqn] ? { yamlError: cache.yamlErrors[fqn] } : {}),
          dimensionsForMetric: cache.dimensionsForMetric?.[fqn] ?? {},
          ...(cache.dimensionsErrors?.[fqn] ? { dimensionsForMetricError: cache.dimensionsErrors[fqn] } : {}),
          ...(cache.describeErrors?.[fqn] ? { describeError: cache.describeErrors[fqn] } : {}),
          ...(this.options.verifiedQueries ? { verifiedQueries: true } : {}),
        }
        : undefined;
      const report = importSnowflakeSemanticView(layer, view, cache.viewDescriptions[fqn] ?? [], extras);
      this.reports.push(report);
      for (const note of report.notes) this.notes.push(`${view.name}: ${note}`);
    }
  }

  /**
   * Discover available semantic views in the Snowflake account.
   */
  private async discoverSemanticViews(database?: string): Promise<SemanticViewInfo[]> {
    // Snowflake exposes semantic views via SHOW SEMANTIC VIEWS or
    // INFORMATION_SCHEMA. We try SHOW first as it's more universally available.
    let sql = 'SHOW SEMANTIC VIEWS';
    if (database) {
      sql += ` IN DATABASE "${database}"`;
    }

    try {
      const result = await this.executeQuery(sql);
      return result.rows.map((row) => ({
        name: String(row['name'] ?? row['NAME'] ?? ''),
        databaseName: String(row['database_name'] ?? row['DATABASE_NAME'] ?? ''),
        schemaName: String(row['schema_name'] ?? row['SCHEMA_NAME'] ?? ''),
      }));
    } catch {
      // SHOW SEMANTIC VIEWS may not be available in older Snowflake versions.
      // Fall back to INFORMATION_SCHEMA query.
      return this.discoverViaInformationSchema(database);
    }
  }

  private async discoverViaInformationSchema(database?: string): Promise<SemanticViewInfo[]> {
    const db = database ? `"${database}".` : '';
    const sql = `
      SELECT TABLE_NAME, TABLE_CATALOG, TABLE_SCHEMA
      FROM ${db}INFORMATION_SCHEMA.TABLES
      WHERE TABLE_TYPE = 'SEMANTIC VIEW'
      ORDER BY TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME
    `;

    try {
      const result = await this.executeQuery(sql);
      return result.rows.map((row) => ({
        name: String(row['TABLE_NAME'] ?? ''),
        databaseName: String(row['TABLE_CATALOG'] ?? ''),
        schemaName: String(row['TABLE_SCHEMA'] ?? ''),
      }));
    } catch (error) {
      throw new Error(`Could not discover Snowflake semantic views: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

}

interface SemanticViewInfo {
  name: string;
  databaseName: string;
  schemaName: string;
}



/**
 * Infer the dimension type from the column SQL type.
 */
function inferDimensionType(colType: string): DimensionType {
  const typeLower = colType.toLowerCase();
  if (typeLower.includes('date') || typeLower.includes('time') || typeLower.includes('timestamp')) {
    return 'date';
  }
  if (typeLower.includes('number') || typeLower.includes('float') || typeLower.includes('decimal') || typeLower.includes('int')) {
    return 'number';
  }
  if (typeLower.includes('bool')) {
    return 'boolean';
  }
  return 'string';
}

type DescRow = Record<string, unknown>;
interface SemanticViewObject {
  kind: string;
  name: string;
  parent?: string;
  props: Record<string, string>;
}

const field = (row: DescRow, name: string): string | undefined => {
  const value = row[name] ?? row[name.toUpperCase()];
  return value === null || value === undefined || value === '' ? undefined : String(value);
};

/**
 * `DESC SEMANTIC VIEW` as Snowflake returns it: one row per property of each
 * object (`object_kind`, `object_name`, `parent_entity`, `property`,
 * `property_value`), grouped back into objects: logical tables, relationships,
 * facts, dimensions and metrics. Read live, 2026-11-07.
 */
export function semanticViewObjects(rows: DescRow[]): { comment?: string; objects: SemanticViewObject[] } {
  const objects = new Map<string, SemanticViewObject>();
  let comment: string | undefined;
  for (const row of rows) {
    const kind = field(row, 'object_kind')?.toUpperCase();
    const name = field(row, 'object_name');
    const property = field(row, 'property')?.toUpperCase();
    const value = field(row, 'property_value');
    if (!property || value === undefined) continue;
    if (!kind || !name) {
      if (property === 'COMMENT') comment = value;
      continue;
    }
    const parent = field(row, 'parent_entity');
    const key = `${kind}|${parent ?? ''}|${name}`;
    const object = objects.get(key) ?? { kind, name, ...(parent ? { parent } : {}), props: {} };
    object.props[property] = value;
    objects.set(key, object);
  }
  return { ...(comment ? { comment } : {}), objects: [...objects.values()] };
}

const AGGREGATES: Record<string, MetricType> = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count' };
const lower = (value: string) => value.toLowerCase();
/** The key of a fact, dimension or metric: `<table>.<name>` in lower case (`.<name>` for a view-level derived metric). */
const metricKey = (table: string | undefined, name: string) => `${lower(table ?? '')}.${lower(name)}`;

/** The text inside the outer parentheses of `FN( … )`, when they close at the very end. */
function outerCall(expression: string): { fn: string; inner: string } | undefined {
  const match = /^\s*([A-Za-z_]+)\s*\(([\s\S]*)\)\s*$/.exec(expression);
  if (!match) return undefined;
  let depth = 0;
  for (const char of match[2]!) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0) return undefined;
  }
  return depth === 0 ? { fn: match[1]!.toUpperCase(), inner: match[2]!.trim() } : undefined;
}

/** What `DESC SEMANTIC VIEW` shows that this importer reads, per object kind (docs and the live read of 2026-11-07). */
const ROW_PROPERTIES = ['TABLE', 'EXPRESSION', 'DATA_TYPE', 'ACCESS_MODIFIER', 'SYNONYMS', 'COMMENT'];
const KNOWN_PROPERTIES: Record<string, ReadonlySet<string>> = {
  TABLE: new Set(['BASE_TABLE_DATABASE_NAME', 'BASE_TABLE_SCHEMA_NAME', 'BASE_TABLE_NAME', 'PRIMARY_KEY', 'UNIQUE_KEY', 'UNIQUE_KEYS', 'SYNONYMS', 'COMMENT']),
  RELATIONSHIP: new Set(['TABLE', 'REF_TABLE', 'FOREIGN_KEY', 'REF_KEY', 'COMMENT']),
  FACT: new Set(ROW_PROPERTIES),
  // A dimension may also name sample values, an enum flag, a filter label, or a Cortex Search service: none changes its value.
  DIMENSION: new Set([...ROW_PROPERTIES, 'SAMPLE_VALUES', 'IS_ENUM', 'LABELS', 'CORTEX_SEARCH_SERVICE_COLUMN_NAME', 'CORTEX_SEARCH_SERVICE_DATABASE_NAME', 'CORTEX_SEARCH_SERVICE_SCHEMA_NAME', 'CORTEX_SEARCH_SERVICE_NAME']),
  // Read live 2026-12-02: DESC shows NON ADDITIVE BY as NON_ADDITIVE_DIMENSIONS, a JSON array of
  // { table, dimension, order: ASCENDING | DESCENDING, null_order: FIRST | LAST }. A USING path is named, then left out.
  METRIC: new Set([...ROW_PROPERTIES, 'NON_ADDITIVE_DIMENSIONS', 'USING_RELATIONSHIPS']),
  DERIVED_METRIC: new Set(ROW_PROPERTIES),
};
/** Kinds that are not part of the model: named, never imported (live DESC says CUSTOM_INSTRUCTION; the docs, CUSTOM_INSTRUCTIONS). */
const NOT_MODEL_KINDS = new Set(['CUSTOM_INSTRUCTION', 'CUSTOM_INSTRUCTIONS', 'AI_VERIFIED_QUERY', 'CONSTRAINT']);

/** An expression that aggregates (a level-of-detail fact or dimension), not a value per row. */
const AGGREGATE_CALL = /\b(SUM|AVG|MIN|MAX|COUNT|COUNT_IF|MEDIAN|MODE|STDDEV|STDDEV_POP|STDDEV_SAMP|VARIANCE|VAR_POP|VAR_SAMP|LISTAGG|ARRAY_AGG|APPROX_COUNT_DISTINCT|ANY_VALUE)\s*\(/i;
const WINDOW_CALL = /\bOVER\s*\(/i;
const LEVEL_OF_DETAIL = /\b(FIXED|INCLUDE|EXCLUDE)\b/i;

/** The view's YAML (`SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW`), reduced to what DESC does not show. */
interface SemanticViewYamlFacts {
  /** By metric key: the NON ADDITIVE BY dimensions, in order. */
  nonAdditive: Map<string, Array<{ table: string; dimension: string; sort: 'asc' | 'desc'; nulls?: 'first' | 'last' }>>;
  /** Metric keys with a USING relationship path. */
  usingRelationships: Map<string, string[]>;
  /** Fact and dimension keys with a level-of-detail expression. */
  levelOfDetail: Map<string, string>;
  /** Relationship names (lower case) that are range or ASOF joins. */
  specialJoins: Map<string, string>;
  /** Unique keys per table (lower case). */
  uniqueKeys: Map<string, string[][]>;
  materialized: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function asList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
}
const text = (value: unknown) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

/** Parse the YAML of `SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW`. Throws on YAML that cannot be read. */
export function semanticViewYamlFacts(source: string): SemanticViewYamlFacts {
  const raw = asRecord(yaml.load(source));
  if (!raw) throw new Error('the YAML is not a mapping');
  const facts: SemanticViewYamlFacts = {
    nonAdditive: new Map(), usingRelationships: new Map(), levelOfDetail: new Map(), specialJoins: new Map(), uniqueKeys: new Map(),
    materialized: raw.max_staleness !== undefined && raw.max_staleness !== null,
  };
  const readMetric = (table: string, metric: Record<string, unknown>) => {
    const key = metricKey(table, text(metric.name));
    const nonAdditive = asList(metric.non_additive_dimensions).map((entry) => ({
      table: text(entry.table) || table,
      dimension: text(entry.dimension),
      sort: (/^desc/i.test(text(entry.sort_direction)) ? 'desc' : 'asc') as 'asc' | 'desc',
      ...(/^(first|last)$/i.test(text(entry.null_order)) ? { nulls: text(entry.null_order).toLowerCase() as 'first' | 'last' } : {}),
    })).filter((entry) => entry.dimension);
    if (nonAdditive.length) facts.nonAdditive.set(key, nonAdditive);
    const using = Array.isArray(metric.using_relationships) ? metric.using_relationships.map((entry) => text(asRecord(entry)?.name ?? entry)).filter(Boolean) : [];
    if (using.length) facts.usingRelationships.set(key, using);
  };
  for (const table of asList(raw.tables)) {
    const tableName = text(table.name);
    for (const metric of asList(table.metrics)) readMetric(tableName, metric);
    for (const item of [...asList(table.facts), ...asList(table.dimensions), ...asList(table.time_dimensions)]) {
      const lod = text(item.lod_dimension_type);
      if (lod) facts.levelOfDetail.set(metricKey(tableName, text(item.name)), lod.toUpperCase());
    }
    const unique = Array.isArray(table.unique_keys) ? table.unique_keys : [];
    const keys = unique.map((entry) => {
      const columns = Array.isArray(entry) ? entry : asRecord(entry)?.columns;
      return Array.isArray(columns) ? columns.map((column) => lower(text(column))) : [];
    }).filter((columns) => columns.length > 0);
    if (keys.length) facts.uniqueKeys.set(lower(tableName), keys);
  }
  for (const metric of asList(raw.metrics)) readMetric('', metric);
  for (const relationship of asList(raw.relationships)) {
    const types = asList(relationship.relationship_columns).map((column) => text(column.type).toLowerCase()).filter((type) => type && type !== 'equality' && type !== 'equal');
    if (types.length) facts.specialJoins.set(lower(text(relationship.name)), types[0]!);
  }
  return facts;
}

/** Extra reads for one view (all optional): without them the view imports exactly as from DESC alone. */
export interface SnowflakeViewExtras {
  /** `SYSTEM$READ_YAML_FROM_SEMANTIC_VIEW`'s text; null when it could not be read. */
  yaml?: string | null;
  yamlError?: string;
  /** `SHOW SEMANTIC DIMENSIONS ... FOR METRIC` rows by metric key (`<table>.<metric>` in lower case, `.<metric>` for a view-level metric). */
  dimensionsForMetric?: Record<string, DescRow[]>;
  dimensionsForMetricError?: string;
  describeError?: string;
  /** The ZLens app for Snowflake only: read the verified queries into {@link SnowflakeViewReport.verifiedQueries}. */
  verifiedQueries?: boolean;
}

/**
 * Keys from DESC: a JSON array of column names, or one bare column name. A
 * range or ASOF join lists objects (`{"column": …, "type": "ASOF"}`), which are
 * not plain keys: `special` says so.
 */
function readKeys(value: string | undefined): { columns: string[]; special?: string } | undefined {
  if (value === undefined) return { columns: [] };
  const trimmed = value.trim();
  if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(trimmed)) return { columns: [trimmed] };
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return undefined; }
  const columns: string[] = [];
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    if (typeof item === 'string') {
      // A JSON object written as a string inside the array (the range form).
      if (/^\s*\{/.test(item)) {
        try { return { columns, special: String((JSON.parse(item) as Record<string, unknown>).type ?? 'RANGE').toUpperCase() }; } catch { return undefined; }
      }
      columns.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') return undefined;
    const record = item as Record<string, unknown>;
    if (typeof record.type === 'string') return { columns, special: record.type.toUpperCase() };
    if (typeof record.start_column === 'string' || typeof record.end_column === 'string') return { columns, special: 'RANGE' };
    return undefined;
  }
  return { columns };
}

const article = (word: string) => (/^[AEIOU]/i.test(word) ? 'an' : 'a');
const REFERENCE = /\b([A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*([A-Za-z_][A-Za-z0-9_$]*)\b/g;

/**
 * Add one Snowflake semantic view to the layer: a cube and semantic model per
 * logical table (over its base table, keyed on its primary key), a join per
 * relationship, each dimension, and each metric the native engine can run: an
 * aggregate of one table's columns and facts (`SUM(WINS)`,
 * `SUM(seasons.points_scored)` with the fact expanded), or arithmetic over
 * other metrics (`seasons.total_wins / NULLIF(seasons.games_played, 0)` is a
 * ratio). Returns what it left out, and why. Compiled SQL reads the base tables.
 */
export function addSnowflakeSemanticView(layer: SemanticLayer, view: { name: string; databaseName: string; schemaName: string }, rows: DescRow[], extras?: SnowflakeViewExtras): string[] {
  return importSnowflakeSemanticView(layer, view, rows, extras).notes;
}

/**
 * {@link addSnowflakeSemanticView}, with the full report: counts, what was left
 * out and why, and which checks ran.
 *
 * A metric with `NON ADDITIVE BY` (from the view's YAML) is imported with
 * `metricType: 'semi_additive'`, `type: 'custom'` and no table, so the native
 * engine never composes it as a plain sum; `typeParams.non_additive_by` names
 * the dimensions it does not add up across. Every imported metric records the
 * dimensions it may be broken down by in `typeParams.valid_dimensions`.
 */
export function importSnowflakeSemanticView(layer: SemanticLayer, view: { name: string; databaseName: string; schemaName: string }, rows: DescRow[], extras?: SnowflakeViewExtras): SnowflakeViewReport {
  const report: SnowflakeViewReport = {
    view: `${view.databaseName}.${view.schemaName}.${view.name}`,
    database: view.databaseName,
    schema: view.schemaName,
    name: view.name,
    imported: { tables: 0, relationships: 0, dimensions: 0, metrics: 0, nonAdditiveMetrics: 0 },
    leftOut: [],
    warnings: [],
    notes: [],
    checks: { yaml: extras ? 'not_read' : 'not_asked', validDimensions: 'none' },
  };
  const notes = report.notes;
  /** Leave something out: `sentence` is the note (kept word for word where the importer said it before). */
  const leave = (kind: SnowflakeLeftOut['kind'], name: string, reason: string, sentence = `${kind} ${name} left out: ${reason}`) => {
    report.leftOut.push({ kind, name, reason });
    notes.push(sentence);
  };
  const warn = (sentence: string) => {
    report.warnings.push(sentence);
    notes.push(sentence);
  };

  if (extras?.describeError && rows.length === 0) {
    leave('view', report.view, `ZLens could not describe it (${extras.describeError})`);
    return report;
  }

  let yamlFacts: SemanticViewYamlFacts | undefined;
  if (extras?.yaml) {
    try {
      yamlFacts = semanticViewYamlFacts(extras.yaml);
      report.checks.yaml = 'read';
    } catch (error) {
      warn(`the view's YAML could not be read (${errorText(error)}), so level-of-detail expressions, USING paths and range joins were checked from DESC alone`);
    }
  } else if (extras) {
    warn(`the view's YAML could not be read (${extras.yamlError ?? 'no YAML'}), so level-of-detail expressions, USING paths and range joins were checked from DESC alone`);
  }
  if (yamlFacts?.materialized) warn('the view has materializations: ZLens reads the base tables, so its answers do not use them');

  const { comment, objects } = semanticViewObjects(rows);
  const viewKey = lower(view.name);
  const fqn = `"${view.databaseName}"."${view.schemaName}"."${view.name}"`;

  // Kinds that are not model objects, and kinds this importer does not know: named, never imported.
  const kindsSeen = new Map<string, Set<string>>();
  for (const row of rows) {
    const kind = field(row, 'object_kind')?.toUpperCase();
    if (!kind || KNOWN_PROPERTIES[kind]) continue;
    const names = kindsSeen.get(kind) ?? new Set<string>();
    const name = field(row, 'object_name');
    if (name) names.add(name);
    kindsSeen.set(kind, names);
  }
  for (const [kind, names] of kindsSeen) {
    if (kind === 'AI_VERIFIED_QUERY') {
      // Read one by one further down when the app asked for them.
      if (extras?.verifiedQueries) continue;
      const count = Math.max(1, names.size);
      const label = `${count} verified quer${count === 1 ? 'y' : 'ies'}`;
      leave('verified_query', label, 'verified queries are not imported yet', `${label} not imported: verified queries are not imported yet`);
    } else if (kind === 'CUSTOM_INSTRUCTION' || kind === 'CUSTOM_INSTRUCTIONS') {
      leave('custom_instructions', 'custom instructions', 'instructions for Cortex are not part of the model', 'custom instructions left out: instructions for Cortex are not part of the model');
    } else if (kind === 'CONSTRAINT') {
      for (const name of names.size ? names : new Set(['(unnamed)'])) leave('constraint', name, 'range constraints serve range joins, which ZLens leaves out');
    } else if (kind === 'EXTENSION' && extras?.verifiedQueries && names.size > 0 && [...names].every((name) => name.toUpperCase() === 'CA')) {
      // The ZLens app for Snowflake: the CA extension is Snowflake's own marker, added the first time a view is applied
      // from YAML (as a ZLens send-back script does). It lists the view's names and holds nothing to import.
    } else if (!NOT_MODEL_KINDS.has(kind)) {
      for (const name of names.size ? names : new Set(['(unnamed)'])) leave('other', `${kind} ${name}`, `ZLens does not read ${kind} objects yet`, `${kind} ${name} left out: ZLens does not read ${kind} objects yet`);
    }
  }

  // A property this importer does not read may change what an object means (a filter, a level of detail): left out.
  const unknownProperty = (object: SemanticViewObject) => Object.keys(object.props).find((property) => !KNOWN_PROPERTIES[object.kind]?.has(property));
  const cubeOf = (table: string) => `${viewKey}_${lower(table)}`;
  const baseOf = (table: SemanticViewObject) => [table.props.BASE_TABLE_DATABASE_NAME, table.props.BASE_TABLE_SCHEMA_NAME, table.props.BASE_TABLE_NAME].filter(Boolean).join('.');
  const ofKind = (kind: string) => objects.filter((object) => object.kind === kind && object.props.ACCESS_MODIFIER?.toUpperCase() !== 'PRIVATE');
  const source = (objectType: 'semantic_view' | 'metric' | 'dimension', id: string, name: string) => ({ provider: 'snowflake' as const, objectType, objectId: id, objectName: name });

  // Logical tables: those over a base table become models; a SQL query, a property not read, or no base table is left out.
  const tables = new Map<string, SemanticViewObject>();
  const leftOutTables = new Set<string>();
  for (const table of objects.filter((object) => object.kind === 'TABLE')) {
    const unknown = table.props.DEFINITION === undefined ? unknownProperty(table) : undefined;
    if (table.props.DEFINITION !== undefined) leave('table', table.name, 'it is a SQL query, not a table', `logical table ${table.name} left out: it is a SQL query, not a table`);
    else if (unknown) leave('table', table.name, `it has ${unknown}, which ZLens does not read yet`, `logical table ${table.name} left out: it has ${unknown}, which ZLens does not read yet`);
    else if (!baseOf(table)) leave('table', table.name, 'it has no base table', `logical table ${table.name} has no base table`);
    else {
      tables.set(lower(table.name), table);
      continue;
    }
    leftOutTables.add(lower(table.name));
  }

  const factsByKey = new Map(objects.filter((object) => object.kind === 'FACT').map((object) => [metricKey(object.parent, object.name), object]));
  const dimensionsByKey = new Map(objects.filter((object) => object.kind === 'DIMENSION').map((object) => [metricKey(object.parent, object.name), object]));
  const metrics = new Map(objects.filter((object) => object.kind === 'METRIC').map((object) => [metricKey(object.parent, object.name), object]));
  /** NON ADDITIVE BY as DESC shows it (live, 2026-12-02), by metric key; null when it is there but cannot be read. */
  const descNonAdditive = new Map<string, Array<{ table: string; dimension: string; sort: 'asc' | 'desc'; nulls?: 'first' | 'last' }> | null>();
  for (const [key, metric] of metrics) {
    const raw = metric.props.NON_ADDITIVE_DIMENSIONS;
    if (raw === undefined) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const entries = (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => {
        const record = asRecord(entry) ?? {};
        const order = text(record.order ?? record.sort_direction);
        const nulls = text(record.null_order ?? record.nulls).toLowerCase();
        return {
          table: text(record.table), dimension: text(record.dimension),
          sort: (/^desc/i.test(order) ? 'desc' : 'asc') as 'asc' | 'desc',
          ...(nulls === 'first' || nulls === 'last' ? { nulls: nulls as 'first' | 'last' } : {}),
        };
      });
      descNonAdditive.set(key, entries.length && entries.every((entry) => entry.dimension) ? entries : null);
    } catch {
      descNonAdditive.set(key, null);
    }
  }

  // Facts and dimensions that are not a plain value per row, or that this importer cannot read: anything built on them is left out too.
  const blocked = new Map<string, string>();
  const blockedReasons = new Map<string, string>();
  for (const object of [...factsByKey.values(), ...dimensionsByKey.values()]) {
    const key = metricKey(object.parent, object.name);
    const kind = object.kind === 'FACT' ? 'fact' : 'dimension';
    const expression = object.props.EXPRESSION ?? '';
    const unknown = unknownProperty(object);
    const lod = yamlFacts?.levelOfDetail.get(key);
    const reason = unknown
      ? `it has ${unknown}, which ZLens does not read yet`
      : lod
        ? `it is a level-of-detail expression (${lod}), not a value per row`
        : WINDOW_CALL.test(expression)
          ? 'it is a window function, not a value per row'
          : AGGREGATE_CALL.test(expression)
            ? `its expression aggregates (${expression}), so it is not a value per row`
            : undefined;
    if (!reason) continue;
    blocked.set(key, `${kind} ${object.name}`);
    blockedReasons.set(key, reason);
    // A private fact is still a building block: it is named only through what uses it.
    if (object.props.ACCESS_MODIFIER?.toUpperCase() !== 'PRIVATE') leave(kind, object.name, reason);
  }

  // `table.name` references in an expression: a fact (or a dimension that is not simply its column) is expanded,
  // the owning table's column loses its prefix.
  const resolve = (expression: string, owner: string, depth = 0): { sql: string; otherTable?: string; metricRefs: string[]; blockedBy?: string } => {
    const metricRefs: string[] = [];
    let otherTable: string | undefined;
    let blockedBy: string | undefined;
    const sql = expression.replace(REFERENCE, (whole, table: string, name: string) => {
      const key = `${lower(table)}.${lower(name)}`;
      if (!tables.has(lower(table))) {
        if (leftOutTables.has(lower(table))) blockedBy ??= `table ${table}`;
        return whole;
      }
      if (blocked.has(key)) blockedBy ??= blocked.get(key);
      if (metrics.has(key)) {
        metricRefs.push(key);
        return whole;
      }
      const fact = factsByKey.get(key);
      if (fact && depth < 5) {
        const inner = resolve(fact.props.EXPRESSION ?? name, lower(table), depth + 1);
        if (inner.otherTable) otherTable = inner.otherTable;
        if (inner.blockedBy) blockedBy ??= inner.blockedBy;
        if (lower(table) !== owner) otherTable = lower(table);
        return `(${inner.sql})`;
      }
      const dimensionSql = dimensionsByKey.get(key)?.props.EXPRESSION?.trim();
      if (dimensionSql && lower(dimensionSql) !== lower(name) && depth < 5) {
        const inner = resolve(dimensionSql, lower(table), depth + 1);
        if (inner.otherTable) otherTable = inner.otherTable;
        if (inner.blockedBy) blockedBy ??= inner.blockedBy;
        if (lower(table) !== owner) otherTable = lower(table);
        return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(inner.sql) ? inner.sql : `(${inner.sql})`;
      }
      if (lower(table) !== owner) otherTable = lower(table);
      return name;
    });
    return { sql, ...(otherTable ? { otherTable } : {}), metricRefs, ...(blockedBy ? { blockedBy } : {}) };
  };

  /**
   * One logical table as the verified-query wrapper defines it (the ZLens app for Snowflake): each public fact and
   * dimension under its logical name, then its key and relationship columns under their own names.
   */
  const wrapperTableOf = (table: SemanticViewObject): VerifiedQueryWrapperTable => {
    const owner = lower(table.name);
    const columns: VerifiedQueryWrapperTable['columns'] = [];
    const undefinable: VerifiedQueryWrapperTable['undefinable'] = [];
    const taken = new Set<string>();
    for (const object of objects) {
      if (lower(object.parent ?? '') !== owner) continue;
      if (object.kind !== 'FACT' && object.kind !== 'DIMENSION') {
        if (!KNOWN_PROPERTIES[object.kind] && !NOT_MODEL_KINDS.has(object.kind)) undefinable.push({ name: object.name, reason: `ZLens does not read ${object.kind} objects yet` });
        continue;
      }
      const key = metricKey(object.parent, object.name);
      const resolved = resolve(object.props.EXPRESSION ?? object.name, owner);
      const reason = object.props.ACCESS_MODIFIER?.toUpperCase() === 'PRIVATE'
        ? 'it is private in the semantic view'
        : blockedReasons.get(key)
          ?? (resolved.otherTable ? `it reads another table (${resolved.otherTable})`
            : resolved.blockedBy ? `it uses ${resolved.blockedBy}, which was left out`
              : resolved.metricRefs.length ? 'it uses a metric, not a value per row' : undefined);
      if (reason) {
        undefinable.push({ name: object.name, reason });
      } else {
        columns.push({ name: object.name, sql: resolved.sql });
        taken.add(object.name.toUpperCase());
      }
    }
    const keyColumns: string[] = [];
    for (const property of ['PRIMARY_KEY', 'UNIQUE_KEY', 'UNIQUE_KEYS']) {
      const value = table.props[property];
      if (value === undefined) continue;
      try {
        const parsed = JSON.parse(value) as unknown;
        for (const item of Array.isArray(parsed) ? parsed.flat() : [parsed]) if (typeof item === 'string') keyColumns.push(item);
      } catch {
        if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value.trim())) keyColumns.push(value.trim());
      }
    }
    for (const relationship of objects.filter((object) => object.kind === 'RELATIONSHIP')) {
      if (lower(relationship.props.TABLE ?? relationship.parent ?? '') === owner) keyColumns.push(...(readKeys(relationship.props.FOREIGN_KEY)?.columns ?? []));
      if (lower(relationship.props.REF_TABLE ?? '') === owner) keyColumns.push(...(readKeys(relationship.props.REF_KEY)?.columns ?? []));
    }
    for (const column of keyColumns) {
      if (taken.has(column.toUpperCase())) continue;
      taken.add(column.toUpperCase());
      columns.push({ name: column, sql: snowflakeSqlName(column) });
    }
    // A key column is defined under its own name even when a private fact has that name.
    const definable = undefinable.filter((item) => !taken.has(item.name.toUpperCase()));
    const base = [table.props.BASE_TABLE_DATABASE_NAME, table.props.BASE_TABLE_SCHEMA_NAME, table.props.BASE_TABLE_NAME].filter((part): part is string => Boolean(part));
    return { name: table.name, base, columns, undefinable: definable };
  };

  // Primary and unique keys per table, to tell a many-to-one relationship from a possible many-to-many.
  const keysOf = (table: SemanticViewObject): string[][] => {
    const keys: string[][] = [];
    for (const property of ['PRIMARY_KEY', 'UNIQUE_KEY', 'UNIQUE_KEYS']) {
      const value = table.props[property];
      if (value === undefined) continue;
      try {
        const parsed = JSON.parse(value) as unknown;
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) keys.push((parsed as string[]).map(lower));
        else if (Array.isArray(parsed)) for (const item of parsed) if (Array.isArray(item)) keys.push(item.map((column) => lower(String(column))));
      } catch { /* unreadable keys */ }
    }
    return [...keys, ...(yamlFacts?.uniqueKeys.get(lower(table.name)) ?? [])];
  };
  const sameColumns = (a: string[], b: string[]) => a.length === b.length && a.every((column) => b.includes(column));

  // Relationships first: the layer indexes a cube's joins when the cube is added.
  const joinsOf = new Map<string, JoinDefinition[]>();
  /** Which tables a table reaches through a many-to-one join (for the dimensions a metric may use). */
  const reaches = new Map<string, Set<string>>();
  for (const relationship of objects.filter((object) => object.kind === 'RELATIONSHIP')) {
    const left = lower(relationship.props.TABLE ?? relationship.parent ?? '');
    const right = lower(relationship.props.REF_TABLE ?? '');
    const unknown = unknownProperty(relationship);
    const foreignKeys = readKeys(relationship.props.FOREIGN_KEY);
    const referencedKeys = readKeys(relationship.props.REF_KEY);
    const special = foreignKeys?.special ?? referencedKeys?.special ?? yamlFacts?.specialJoins.get(lower(relationship.name))?.toUpperCase();
    const foreign = foreignKeys?.columns ?? [];
    const referenced = referencedKeys?.columns ?? [];
    let reason: string | undefined;
    if (unknown) reason = `it has ${unknown}, which ZLens does not read yet`;
    else if (special) reason = `it is ${article(special)} ${special} join, which ZLens does not run yet`;
    else if (leftOutTables.has(left) || leftOutTables.has(right)) reason = 'it joins a table that was left out';
    if (reason) {
      leave('relationship', relationship.name, reason);
      continue;
    }
    if (!tables.has(left) || !tables.has(right) || foreign.length === 0 || foreign.length !== referenced.length) {
      leave('relationship', relationship.name, 'its tables or keys could not be read', `relationship ${relationship.name} left out: its tables or keys could not be read`);
      continue;
    }
    // Snowflake infers a many-to-many relationship when the referenced columns are not unique: that join would count rows twice.
    if (!keysOf(tables.get(right)!).some((key) => sameColumns(key, referenced.map(lower)))) {
      leave('relationship', relationship.name, `it joins on ${referenced.join(', ')}, which is not a primary or unique key of ${tables.get(right)!.name}, so it may be many-to-many and could count rows twice`);
      continue;
    }
    joinsOf.set(cubeOf(left), [...(joinsOf.get(cubeOf(left)) ?? []), {
      name: `${cubeOf(left)}_to_${cubeOf(right)}`, left: cubeOf(left), right: cubeOf(right), type: 'left',
      sql: foreign.map((column, index) => `\${left}.${column} = \${right}.${referenced[index]}`).join(' AND '),
    }]);
    reaches.set(left, new Set([...(reaches.get(left) ?? []), right]));
    report.imported.relationships += 1;
  }

  for (const table of tables.values()) {
    const cube = cubeOf(table.name);
    const base = baseOf(table);
    report.imported.tables += 1;
    const description = table.props.COMMENT ?? `Table ${table.name} of Snowflake semantic view ${fqn}`;
    if (!layer.getCube(cube)) {
      layer.addCube({
        name: cube, label: `${view.name} ${table.name}`.replace(/_/g, ' '), description, sql: `SELECT * FROM ${base}`, table: base,
        domain: view.schemaName || 'snowflake', measures: [], dimensions: [], timeDimensions: [], joins: joinsOf.get(cube) ?? [], segments: [], preAggregations: [],
        source: source('semantic_view', `${fqn}.${table.name}`, table.name),
      });
      let primaryKey: string[] = [];
      try { primaryKey = JSON.parse(table.props.PRIMARY_KEY ?? '[]') as string[]; } catch { /* no key */ }
      layer.addSemanticModel({
        name: cube, label: `${view.name} ${table.name}`.replace(/_/g, ' '), description, domain: view.schemaName || 'snowflake', table: base,
        entities: primaryKey.map((column) => `${cube}.${lower(column)}`), measures: [], dimensions: [], timeDimensions: [],
        source: source('semantic_view', `${fqn}.${table.name}`, table.name),
      });
    }
  }

  /** Snowflake's `table.dimension` key → the ZLens dimension reference (`<semantic model>.<dimension>`). */
  const dimensionRefs = new Map<string, string>();
  for (const dimension of ofKind('DIMENSION')) {
    const owner = lower(dimension.parent ?? '');
    const table = tables.get(owner);
    const key = metricKey(owner, dimension.name);
    if (blocked.has(key)) continue;
    if (!table) {
      if (leftOutTables.has(owner)) leave('dimension', dimension.name, `its table ${dimension.parent} was left out`);
      continue;
    }
    const resolved = resolve(dimension.props.EXPRESSION ?? dimension.name, owner);
    if (resolved.otherTable) {
      leave('dimension', dimension.name, `it reads another table (${resolved.otherTable})`, `dimension ${dimension.name} reads another table (${resolved.otherTable}): left out`);
      continue;
    }
    if (resolved.blockedBy) {
      leave('dimension', dimension.name, `it uses ${resolved.blockedBy}, which was left out`);
      continue;
    }
    const cube = cubeOf(owner);
    const plain = lower(dimension.name);
    const taken = layer.getDimension(plain);
    const definition: DimensionDefinition = {
      name: taken && taken.cube !== cube ? `${viewKey}_${plain}` : plain,
      label: dimension.name.replace(/_/g, ' ').toLowerCase(),
      description: dimension.props.COMMENT ?? `Dimension of ${view.name}`,
      sql: resolved.sql,
      type: inferDimensionType(dimension.props.DATA_TYPE ?? ''),
      table: baseOf(table),
      domain: view.schemaName,
      cube,
      source: source('dimension', `${fqn}.${dimension.name}`, dimension.name),
    };
    // A date is a time dimension everywhere the layer keeps it, with its grains. It was added as a plain dimension
    // and only the cube's copy had grains: the plain one shadowed it, so no metric of that table could be broken
    // down by time and Add data left its Metrics out (run 27, gap 5: Metrics offered 1 of 10).
    const time: TimeDimensionDefinition | undefined = definition.type === 'date' ? { ...definition, isTimeDimension: true, granularities: ['day', 'week', 'month', 'quarter', 'year'] } : undefined;
    layer.addDimension(time ?? definition);
    dimensionRefs.set(key, `${cube}.${definition.name}`);
    report.imported.dimensions += 1;
    const model = layer.getSemanticModel(cube);
    if (time) {
      layer.getCube(cube)?.timeDimensions.push(time);
      model?.timeDimensions.push(definition.name);
    } else {
      layer.getCube(cube)?.dimensions.push(definition);
      model?.dimensions.push(definition.name);
    }
  }

  // Plain names, as the layer names metrics; the view's name in front only when another model has the name.
  const metricNames = new Map<string, string>();
  for (const [key] of metrics) {
    const plain = key.split('.').pop()!;
    metricNames.set(key, layer.getMetric(plain) ? `${viewKey}_${plain}` : plain);
  }
  const metricName = (key: string) => metricNames.get(key) ?? key.split('.').pop()!;

  // What a breakdown needs, per metric: the dimensions it does not add up across (NON ADDITIVE BY) ...
  const nonAdditiveOf = (key: string, owner: string): { mapped?: Array<Record<string, unknown>>; missing?: string; unreadable?: boolean } => {
    const fromDesc = descNonAdditive.get(key);
    if (fromDesc === null) return { unreadable: true };
    const entries = fromDesc ?? yamlFacts?.nonAdditive.get(key);
    if (!entries) return {};
    const mapped: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const table = entry.table || owner;
      const ref = dimensionRefs.get(metricKey(table, entry.dimension));
      if (!ref) return { missing: `${table}.${entry.dimension}` };
      mapped.push({ dimension: ref, snowflake_name: `${table.toUpperCase()}.${entry.dimension.toUpperCase()}`, sort: entry.sort, ...(entry.nulls ? { nulls: entry.nulls } : {}) });
    }
    return { mapped };
  };
  /**
   * Whether a metric with a table can be imported, decided for every metric before anything is added, so that
   * arithmetic over a metric that is left out is left out too. `sentence` keeps a note's earlier wording.
   */
  type Verdict = { reason: string; sentence?: string } | null;
  const verdicts = new Map<string, Verdict>();
  const verdictOf = (key: string, seen = new Set<string>()): Verdict => {
    if (verdicts.has(key)) return verdicts.get(key)!;
    const metric = metrics.get(key);
    if (!metric || seen.has(key)) return null;
    seen.add(key);
    const expression = metric.props.EXPRESSION ?? '';
    const unknown = unknownProperty(metric);
    const because = (reason: string, sentence?: string): Verdict => ({ reason, ...(sentence ? { sentence } : {}) });
    let verdict: Verdict = null;
    if (metric.props.ACCESS_MODIFIER?.toUpperCase() === 'PRIVATE') verdict = because('it is private');
    else if (unknown) verdict = because(`it has ${unknown}, which ZLens does not read yet`);
    else if (WINDOW_CALL.test(expression)) verdict = because('it is a window function metric, which ZLens does not run yet');
    else if (metric.props.USING_RELATIONSHIPS !== undefined || yamlFacts?.usingRelationships.has(key)) verdict = because(`it names a relationship path (USING ${yamlFacts?.usingRelationships.get(key)?.join(', ') ?? metric.props.USING_RELATIONSHIPS!.replace(/[[\]"]/g, '')}), which ZLens does not follow yet`);
    else if (LEVEL_OF_DETAIL.test(expression.replace(/'[^']*'/g, ''))) verdict = because('it is a level-of-detail metric, which ZLens does not run yet');
    else if (metric.parent) {
      const owner = lower(metric.parent);
      const call = outerCall(expression);
      const aggregate = call ? AGGREGATES[call.fn] : undefined;
      const resolved = resolve(call && aggregate ? call.inner : expression, owner);
      if (resolved.blockedBy) verdict = because(`it uses ${resolved.blockedBy}, which was left out`);
      else if (call && aggregate && resolved.metricRefs.length === 0) {
        const { missing, unreadable } = nonAdditiveOf(key, owner);
        if (unreadable) verdict = because(`its NON ADDITIVE BY could not be read (${metric.props.NON_ADDITIVE_DIMENSIONS}), so ZLens cannot keep it from being summed`);
        else if (resolved.otherTable) verdict = because(`it aggregates another table (${resolved.otherTable})`, `metric ${metric.name} aggregates another table (${resolved.otherTable}): left out`);
        else if (missing) verdict = because(`it does not add up across ${missing} (NON ADDITIVE BY), which ZLens did not import`);
      } else if (metric.props.NON_ADDITIVE_DIMENSIONS !== undefined || yamlFacts?.nonAdditive.has(key)) {
        verdict = because('it does not add up (NON ADDITIVE BY) and is not a single aggregate, which ZLens does not run yet');
      } else {
        const refs = [...new Set(resolved.metricRefs)];
        const residue = expression.replace(REFERENCE, (whole, t: string, n: string) => (metrics.has(`${lower(t)}.${lower(n)}`) ? 'M' : whole));
        if (refs.length === 0 || /[A-Za-z_]\w*\s*\.\s*[A-Za-z_]/.test(residue) || !/^[\sM0-9.+\-*/(),]*$/i.test(residue.replace(/\bNULLIF\b|\bCOALESCE\b|\bROUND\b|\bABS\b/gi, ''))) {
          verdict = because(`${expression} is not an aggregate of one table or arithmetic over metrics`, `metric ${metric.name} (${expression}) is not an aggregate of one table or arithmetic over metrics: left out`);
        } else {
          const failed = refs.find((ref) => verdictOf(ref, seen));
          if (failed) verdict = because(`it uses metric ${metrics.get(failed)?.name ?? failed}, which was left out`);
        }
      }
    }
    verdicts.set(key, verdict);
    return verdict;
  };
  for (const key of metrics.keys()) verdictOf(key);

  // ... and the dimensions it may be broken down by: Snowflake's own list when it answered, else the view's structure
  // (the metric's table and every table it reaches through many-to-one joins).
  const structural = (owner: string): string[] => {
    const owners = [owner];
    for (let index = 0; index < owners.length; index += 1) {
      for (const next of reaches.get(owners[index]!) ?? []) if (!owners.includes(next)) owners.push(next);
    }
    return [...dimensionRefs.entries()].filter(([key]) => owners.includes(key.split('.')[0]!)).map(([, ref]) => ref);
  };
  const sourcesUsed = new Set<'snowflake' | 'view_structure'>();
  const validOf = (key: string, owner: string, inputs: string[] = []): Record<string, unknown> => {
    const shown = extras?.dimensionsForMetric?.[key];
    if (shown) {
      const valid: string[] = [];
      const required: string[] = [];
      for (const row of shown) {
        const ref = dimensionRefs.get(metricKey(field(row, 'table_name'), field(row, 'name') ?? ''));
        if (!ref) continue;
        if (!valid.includes(ref)) valid.push(ref);
        if (/^true$/i.test(field(row, 'required') ?? '') && !required.includes(ref)) required.push(ref);
      }
      sourcesUsed.add('snowflake');
      return { valid_dimensions: valid, ...(required.length ? { required_dimensions: required } : {}), valid_dimensions_source: 'show_semantic_dimensions' };
    }
    sourcesUsed.add('view_structure');
    // A ratio or derived metric may use only the dimensions every input allows.
    const lists = inputs.map((input) => {
      const inputOwner = lower(metrics.get(input)?.parent ?? owner);
      return extras?.dimensionsForMetric?.[input]
        ? (validOf(input, inputOwner).valid_dimensions as string[])
        : structural(inputOwner);
    });
    const valid = lists.length ? lists.reduce((all, list) => all.filter((ref) => list.includes(ref))) : structural(owner);
    return { valid_dimensions: valid, valid_dimensions_source: 'view_structure' };
  };

  const viewLevel = (metric: SemanticViewObject) => metric.kind === 'DERIVED_METRIC' || !metric.parent;
  /** A view-level metric (no table) belongs to the one table whose metrics it uses. */
  const ownerOf = (metric: SemanticViewObject): string | undefined => {
    if (!viewLevel(metric)) return lower(metric.parent!);
    const owners = new Set<string>();
    for (const match of (metric.props.EXPRESSION ?? '').matchAll(REFERENCE)) {
      if (metrics.has(`${lower(match[1]!)}.${lower(match[2]!)}`)) owners.add(lower(match[1]!));
    }
    return owners.size === 1 ? [...owners][0] : undefined;
  };

  for (const metric of [...ofKind('METRIC'), ...ofKind('DERIVED_METRIC')]) {
    const key = metricKey(metric.parent, metric.name);
    const expression = metric.props.EXPRESSION ?? '';
    const atViewLevel = viewLevel(metric);
    const owner = ownerOf(metric);
    if (atViewLevel) {
      const unknown = unknownProperty(metric);
      const reason = unknown
        ? `it has ${unknown}, which ZLens does not read yet`
        : WINDOW_CALL.test(expression)
          ? 'it is a window function metric, which ZLens does not run yet'
          : !owner
            ? 'it is a view-level metric that is not arithmetic over the metrics of one table, which ZLens does not run yet'
            : undefined;
      if (reason) {
        leave('metric', metric.name, reason);
        continue;
      }
    }
    const table = owner ? tables.get(owner) : undefined;
    if (!table) {
      if (owner && leftOutTables.has(owner)) leave('metric', metric.name, `its table ${metric.parent ?? owner} was left out`);
      continue;
    }
    const verdict = atViewLevel ? null : verdicts.get(key);
    if (verdict) {
      leave('metric', metric.name, verdict.reason, verdict.sentence);
      continue;
    }
    const name = atViewLevel ? (layer.getMetric(lower(metric.name)) ? `${viewKey}_${lower(metric.name)}` : lower(metric.name)) : metricName(key);
    const cube = cubeOf(owner!);
    const common = {
      name, label: metric.name.replace(/_/g, ' ').toLowerCase(), description: metric.props.COMMENT ?? `Metric of ${view.name}`,
      domain: view.schemaName, cube, source: source('metric', `${fqn}.${metric.name}`, metric.name),
    };
    const call = outerCall(expression);
    const aggregate = call ? AGGREGATES[call.fn] : undefined;
    const resolved = resolve(call && aggregate ? call.inner : expression, owner!);
    if (call && aggregate && resolved.metricRefs.length === 0 && !atViewLevel) {
      const distinct = /^distinct\s+/i.test(resolved.sql);
      const type: MetricType = aggregate === 'count' && distinct ? 'count_distinct' : aggregate;
      const sql = distinct ? resolved.sql.replace(/^distinct\s+/i, '') : resolved.sql;
      const nonAdditive = nonAdditiveOf(key, owner!);
      if (nonAdditive.mapped) {
        // NON ADDITIVE BY: never a plain sum. No table and a type of its own, so the native engine does not compose it.
        layer.addMetric({
          ...common,
          sql: `${call.fn}(${distinct ? 'DISTINCT ' : ''}${sql})`,
          type: 'custom',
          table: '',
          metricType: SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE,
          typeParams: { aggregation: type, expression: sql, base_table: baseOf(table), non_additive_by: nonAdditive.mapped, ...validOf(key, owner!) },
        });
        layer.getSemanticModel(cube)?.measures.push(name);
        report.imported.metrics += 1;
        report.imported.nonAdditiveMetrics += 1;
        continue;
      }
      const definition: MetricDefinition = {
        ...common, sql, type, table: baseOf(table), aggregation: type, metricType: 'simple', typeParams: validOf(key, owner!),
      };
      layer.addMetric(definition);
      layer.getCube(cube)?.measures.push(definition);
      layer.getSemanticModel(cube)?.measures.push(name);
      report.imported.metrics += 1;
      continue;
    }
    // Arithmetic over other metrics: a ratio when it is `a / b` or `a / NULLIF(b, 0)`, else derived.
    const refs = [...new Set(resolved.metricRefs)];
    const residue = expression.replace(REFERENCE, (whole, t: string, n: string) => (metrics.has(`${lower(t)}.${lower(n)}`) ? 'M' : whole));
    if (refs.length === 0 || /[A-Za-z_]\w*\s*\.\s*[A-Za-z_]/.test(residue) || !/^[\sM0-9.+\-*/(),]*$/i.test(residue.replace(/\bNULLIF\b|\bCOALESCE\b|\bROUND\b|\bABS\b/gi, ''))) {
      // A metric with a table that gets here was refused by its verdict: only a view-level metric remains.
      leave('metric', metric.name, `${expression} is not arithmetic over the metrics of one table`);
      continue;
    }
    const failed = atViewLevel ? refs.find((ref) => verdictOf(ref)) : undefined;
    if (failed) {
      leave('metric', metric.name, `it uses metric ${metrics.get(failed)?.name ?? failed}, which was left out`);
      continue;
    }
    // An input that does not add up makes the result not add up across the same dimensions.
    const inputsNonAdditive = refs.flatMap((ref) => nonAdditiveOf(ref, lower(metrics.get(ref)?.parent ?? '')).mapped ?? []);
    const breakdown = { ...(inputsNonAdditive.length ? { non_additive_by: inputsNonAdditive } : {}), ...validOf(key, owner!, refs) };
    const ratio = /^\s*([A-Za-z_]\w*\s*\.\s*[A-Za-z_]\w*)\s*\/\s*(?:NULLIF\s*\(\s*([A-Za-z_]\w*\s*\.\s*[A-Za-z_]\w*)\s*,\s*0\s*\)|([A-Za-z_]\w*\s*\.\s*[A-Za-z_]\w*))\s*$/i.exec(expression);
    const refKey = (ref: string) => lower(ref.replace(/\s+/g, ''));
    const definition: MetricDefinition = ratio
      ? { ...common, sql: expression, type: 'custom', table: '', metricType: 'ratio', typeParams: { numerator: { name: metricName(refKey(ratio[1]!)) }, denominator: { name: metricName(refKey(ratio[2] ?? ratio[3]!)) }, ...breakdown } }
      : {
        ...common, sql: expression, type: 'custom', table: '', metricType: 'derived',
        typeParams: {
          expr: expression.replace(REFERENCE, (whole, t: string, n: string) => (metrics.has(`${lower(t)}.${lower(n)}`) ? lower(n) : whole)),
          metrics: refs.map((ref) => ({ name: metricName(ref), alias: ref.split('.').pop()! })),
          ...breakdown,
        },
      };
    layer.addMetric(definition);
    layer.getSemanticModel(cube)?.measures.push(name);
    report.imported.metrics += 1;
  }

  // Private in the semantic view: a building block of other metrics, never answered on its own.
  for (const object of objects) {
    if (object.props.ACCESS_MODIFIER?.toUpperCase() !== 'PRIVATE') continue;
    if (object.kind === 'METRIC' || object.kind === 'DERIVED_METRIC') leave('metric', object.name, 'it is private in the semantic view');
    else if (object.kind === 'DIMENSION') leave('dimension', object.name, 'it is private in the semantic view');
  }

  report.checks.validDimensions = sourcesUsed.size === 0 ? 'none' : sourcesUsed.size === 2 ? 'mixed' : sourcesUsed.has('snowflake') ? 'snowflake' : 'view_structure';
  if (extras?.dimensionsForMetricError && sourcesUsed.has('view_structure')) {
    warn(`SHOW SEMANTIC DIMENSIONS FOR METRIC did not answer (${extras.dimensionsForMetricError}), so some metrics take their dimensions from the view's structure`);
  }

  if (extras?.verifiedQueries) {
    // The ZLens app for Snowflake: each verified query, with the wrapper that runs it as Cortex Analyst does.
    const entries = objects.filter((object) => object.kind === 'AI_VERIFIED_QUERY');
    const leftOutTableReasons = new Map(report.leftOut.filter((item) => item.kind === 'table').map((item) => [item.name, item.reason]));
    const wrapperTables = new Map<string, VerifiedQueryWrapperTable>();
    for (const table of tables.values()) wrapperTables.set(table.name, wrapperTableOf(table));
    report.verifiedQueries = snowflakeVerifiedQueries(view, entries, { tables: wrapperTables, leftOutTables: leftOutTableReasons });
    for (const query of report.verifiedQueries) if (query.leftOut) leave('verified_query', query.name, query.leftOut, `verified query ${query.name} left out: ${query.leftOut}`);
  }

  if (comment && !layer.getSemanticModel(viewKey)) {
    // The view's own description, for search: its tables carry their own.
    for (const table of tables.values()) {
      const model = layer.getSemanticModel(cubeOf(table.name));
      if (model && !model.description.includes(comment)) model.description = `${model.description} (${view.name}: ${comment})`;
    }
  }
  return report;
}
