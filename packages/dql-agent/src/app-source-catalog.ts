import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  AppBuildSourceCapabilities,
  AppBuildSourceLifecycle,
  AppBuildSourcePolicy,
  DatasetDescriptor,
  MetricCapabilityContract,
} from '@zlens/core';
import { blockCompanionRelativePath, normalizeDatasetDescriptor, normalizeMetricCapabilityContract } from '@zlens/core';
import { importOriginNamedInRequest, namedInRequest, namedInRequestFirst } from './app-builder-source-match.js';
import {
  acquireActiveKnowledgeSnapshot,
  type MetadataObject,
} from './metadata/catalog.js';

export type AppSourceTrust = 'certified' | 'review_required';

export interface AppSourceEligibility {
  discoverable: boolean;
  localPreview: boolean;
  projectPublish: boolean;
  reasonCodes: string[];
}

/**
 * "Checked · Needs certifying" (design Q1): ZLens checked this Dataset (it
 * compiles and runs, what one row is, number formats) and someone added it,
 * but nobody vouched for it yet. Who checked it and what the check found.
 */
export interface AppSourceCheck {
  by: string;
  name?: string;
  at: string;
  checks?: string[];
  hiddenColumns?: Array<{ column: string; keptColumn: string; reason: string }>;
}

export interface AppSourceCatalogRecord {
  sourceId: string;
  qualifiedIdentity: string;
  sourceRevision: string;
  snapshotId: string;
  kind: 'block' | 'semantic';
  lifecycle: AppBuildSourceLifecycle;
  trust: AppSourceTrust;
  executable: boolean;
  name: string;
  title: string;
  description?: string;
  domain?: string;
  owner?: string;
  sourcePath: string;
  executionRef: string;
  tags: string[];
  capabilities: AppBuildSourceCapabilities;
  eligibility: AppSourceEligibility;
  /** Present while a Dataset is Checked · Needs certifying. */
  check?: AppSourceCheck;
  score?: number;
  reasons: string[];
  /**
   * Where an import read this saved query from, as its companion YAML records it: `powerbi-project` and the
   * `.pbix` path for a Power BI draft, and the import it came from. Absent when it was not imported.
   * `visuals` are the report's visuals that show this query, added by the runtime from that import while it is
   * the reader's (see `ImportedReportVisual`).
   */
  importedFrom?: { kind: string; path?: string; importId?: string; visuals?: ImportedReportVisual[] };
}

/**
 * A visual of an imported report that shows this saved query, as Build this page reads it (Migration v1): its
 * kind, the columns it is drawn by, where it sits in the report, and the report's label units. The bar chart and
 * the table of one report can share one query (M7): each is a visual of its own. Nothing here is a value.
 */
export interface ImportedReportVisual {
  title: string;
  kind: 'bar' | 'column' | 'line' | 'area' | 'pie' | 'donut' | 'table' | 'kpi';
  /** The column a chart is drawn by, as the saved query names it. */
  x?: string;
  /** The number a chart draws or a card shows, as the saved query names it. */
  y?: string;
  /** The report page it sits on: a page's visuals stay together on one App page, as Build this page makes them. */
  page?: string;
  /** Its place in the report: page by page, top to bottom, then left to right. */
  order: number;
  /** The report's label units and decimals, as Build this page keeps them (1,362.1M). */
  style?: { units?: 'none' | 'thousands' | 'millions' | 'billions'; format?: 'compact'; decimals?: number; labels?: 'all' };
}

export interface AppSourceCatalogQuery {
  query?: string;
  cursor?: string;
  limit?: number;
  lifecycles?: AppBuildSourceLifecycle[];
  domains?: string[];
  kinds?: Array<'block' | 'semantic'>;
  sourcePolicy?: AppBuildSourcePolicy;
  includeDeprecated?: boolean;
}

export interface AppSourceCatalogPage {
  version: 1;
  snapshotId: string;
  items: AppSourceCatalogRecord[];
  nextCursor?: string;
  total: number;
  pageSize: number;
  facets: {
    lifecycles: Record<string, number>;
    domains: Record<string, number>;
    kinds: Record<string, number>;
  };
}

type AppSourceCursor = {
  version: 1;
  snapshotId: string;
  offset: number;
  queryHash: string;
};

const APP_SOURCE_OBJECT_TYPE = 'dql_block_source';

/**
 * A runtime may add what only it knows to each catalog record before any
 * caller reads it: the local runtime adds the fields of related tables a
 * table Dataset can reach through checked many-to-one joins (design D2). It
 * is registered per project root and applied to every record this module
 * returns, so the Data pane, the planner, previews and runs all read one
 * descriptor. A decorator that throws leaves the record as it was.
 */
export type AppSourceRecordDecorator = (record: AppSourceCatalogRecord) => AppSourceCatalogRecord;
const recordDecorators = new Map<string, AppSourceRecordDecorator>();

/** Register the record decorator for one project; returns a function that removes it. */
export function registerAppSourceRecordDecorator(projectRoot: string, decorate: AppSourceRecordDecorator): () => void {
  const key = resolve(projectRoot);
  recordDecorators.set(key, decorate);
  return () => {
    if (recordDecorators.get(key) === decorate) recordDecorators.delete(key);
  };
}

function decorateRecord(projectRoot: string, record: AppSourceCatalogRecord): AppSourceCatalogRecord {
  const imported = withImportOrigin(projectRoot, record);
  const decorate = recordDecorators.get(resolve(projectRoot));
  if (!decorate) return imported;
  try {
    return decorate(imported);
  } catch {
    return imported;
  }
}

const importOriginCache = new Map<string, { mtimeMs: number; origin?: { kind: string; path?: string; importId?: string } }>();

/**
 * A saved query's import origin ("From Power BI · net-revenue-by-nation-1997.pbix"), read from the `import:`
 * record of its companion YAML, so Describe with AI can pick the queries "the Power BI report" names (V18 p8).
 */
function withImportOrigin(projectRoot: string, record: AppSourceCatalogRecord): AppSourceCatalogRecord {
  if (record.kind !== 'block' || record.importedFrom || !record.sourcePath) return record;
  try {
    const companion = blockCompanionRelativePath(projectRoot, record.sourcePath);
    if (!companion) return record;
    const path = join(projectRoot, companion);
    const mtimeMs = statSync(path).mtimeMs;
    let cached = importOriginCache.get(path);
    if (!cached || cached.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, ...(() => {
        const origin = readImportOrigin(readFileSync(path, 'utf-8'));
        return origin ? { origin } : {};
      })() };
      if (importOriginCache.size > 2_000) importOriginCache.clear();
      importOriginCache.set(path, cached);
    }
    return cached.origin ? { ...record, importedFrom: cached.origin } : record;
  } catch {
    return record;
  }
}

/** The `sourceKind`, `sourcePath` and `importId` under a companion YAML's top-level `import:` key. */
export function readImportOrigin(yaml: string): { kind: string; path?: string; importId?: string } | undefined {
  let inImport = false;
  let kind: string | undefined;
  let path: string | undefined;
  let importId: string | undefined;
  for (const line of yaml.split('\n')) {
    if (!inImport) {
      inImport = /^import:\s*$/.test(line);
      continue;
    }
    if (!/^[ \t]/.test(line)) break;
    const match = line.match(/^\s+(sourceKind|sourcePath|importId):\s*(.*)$/);
    if (!match) continue;
    const value = match[2]!.trim().replace(/^(['"])(.*)\1$/, '$2').replace(/\\(["\\])/g, '$1');
    if (!value) continue;
    if (match[1] === 'sourceKind') kind = value;
    else if (match[1] === 'sourcePath') path = value;
    else importId = value;
  }
  if (!kind && !path) return undefined;
  return { kind: kind ?? 'sql', ...(path ? { path } : {}), ...(importId ? { importId } : {}) };
}

const DEFAULT_LIFECYCLES: AppBuildSourceLifecycle[] = [
  'certified',
  'review',
  'draft',
  'pending_recertification',
  'unknown',
];

/**
 * Query the immutable project snapshot used by the App Builder request. The
 * caller is responsible for preparing/activating the project snapshot once;
 * this function performs no source-artifact reads.
 *
 * Acceptance: PRD-007, AGT-026, API-014, PERF-003.
 */
export function queryAppSourceCatalog(
  projectRoot: string,
  input: AppSourceCatalogQuery = {},
): AppSourceCatalogPage {
  const lease = acquireActiveKnowledgeSnapshot(projectRoot);
  try {
    const query = input.query?.trim() ?? '';
    // A cursor is valid only for the exact result set it was issued for. This
    // prevents a browser from accidentally reusing page two after a trust or
    // domain facet changes and composing sources the user did not review.
    const queryHash = hashText(JSON.stringify({
      query,
      lifecycles: [...(input.lifecycles ?? [])].sort(),
      domains: [...(input.domains ?? [])].sort(),
      kinds: [...(input.kinds ?? [])].sort(),
      sourcePolicy: input.sourcePolicy ?? 'governed_only',
      includeDeprecated: input.includeDeprecated === true,
    }));
    const cursor = decodeCursor(input.cursor);
    if (cursor && (cursor.snapshotId !== lease.snapshotId || cursor.queryHash !== queryHash)) {
      throw new AppSourceCatalogError(
        'APP_SOURCE_CURSOR_STALE',
        'The App source catalog changed. Refresh the source list before continuing.',
      );
    }
    const offset = cursor?.offset ?? 0;
    const pageSize = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50)));
    const lifecycles: AppBuildSourceLifecycle[] = input.lifecycles?.length
      ? input.lifecycles
      : input.includeDeprecated
        ? [...DEFAULT_LIFECYCLES, 'deprecated']
        : DEFAULT_LIFECYCLES;
    const policy = input.sourcePolicy ?? 'governed_only';
    const queryInput: {
      query: string;
      objectTypes: string[];
      domains?: string[];
      statuses: string[];
    } = {
      query,
      objectTypes: [APP_SOURCE_OBJECT_TYPE],
      domains: input.domains,
      statuses: lifecycles,
    };
    // Metadata's page cursor is over all source types. Applying a kind filter
    // after one raw page used to advance by the filtered item count, which
    // duplicated or skipped sources on the next request. A kind-filtered
    // catalog therefore materializes its bounded source inventory first and
    // uses a filtered offset consistently for both the page and cursor.
    const kindFilter = input.kinds?.length ? new Set(input.kinds) : undefined;
    const filteredItems = kindFilter
      ? allCatalogSourcesForKinds(lease.catalog, queryInput, lease.snapshotId, policy, kindFilter)
      : undefined;
    const result = kindFilter
      ? undefined
      : lease.catalog.queryObjectsPage({ ...queryInput, offset, limit: pageSize });
    // Relevance picks the page; trust orders it. Re-ranking stays within the
    // page so the cursor keeps addressing the same relevance-ordered rows.
    const items = rankAppSourcesByTrust(filteredItems
      ? filteredItems.slice(offset, offset + pageSize)
      : result!.items.map((object) => appSourceFromMetadata(object, lease.snapshotId, policy))).map((record) => decorateRecord(projectRoot, record));
    const total = filteredItems?.length ?? result!.total;
    const nextOffset = offset + items.length;
    const inventory = lease.catalog.listAllObjects({ objectTypes: [APP_SOURCE_OBJECT_TYPE] })
      .filter((object) => input.includeDeprecated || object.status !== 'deprecated');
    return {
      version: 1,
      snapshotId: lease.snapshotId,
      items,
      ...(nextOffset < total
        ? { nextCursor: encodeCursor({ version: 1, snapshotId: lease.snapshotId, offset: nextOffset, queryHash }) }
        : {}),
      total,
      pageSize,
      facets: buildFacets(inventory),
    };
  } finally {
    lease.release();
  }
}

function allCatalogSourcesForKinds(
  catalog: ReturnType<typeof acquireActiveKnowledgeSnapshot>['catalog'],
  input: {
    query: string;
    objectTypes: string[];
    domains?: string[];
    statuses: string[];
  },
  snapshotId: string,
  policy: AppBuildSourcePolicy,
  kinds: ReadonlySet<'block' | 'semantic'>,
): AppSourceCatalogRecord[] {
  const items: AppSourceCatalogRecord[] = [];
  let offset = 0;
  let total = 0;
  do {
    const page = catalog.queryObjectsPage({ ...input, offset, limit: 250 });
    total = page.total;
    for (const object of page.items) {
      const source = appSourceFromMetadata(object, snapshotId, policy);
      if (kinds.has(source.kind)) items.push(source);
    }
    offset += page.items.length;
  } while (offset < total);
  return items;
}

/** Exact, snapshot-bound batch resolution used before server composition. */
export function resolveAppSourceCatalogRecords(
  projectRoot: string,
  sourceIds: string[],
  sourcePolicy: AppBuildSourcePolicy = 'governed_only',
): { snapshotId: string; items: AppSourceCatalogRecord[]; missingSourceIds: string[] } {
  const uniqueIds = Array.from(new Set(sourceIds.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length > 100) {
    throw new AppSourceCatalogError('APP_SOURCE_RESOLVE_LIMIT', 'At most 100 App sources can be resolved at once.');
  }
  const lease = acquireActiveKnowledgeSnapshot(projectRoot);
  try {
    const objects = lease.catalog.getObjectsByKeys(uniqueIds)
      .filter((object) => object.objectType === APP_SOURCE_OBJECT_TYPE);
    const byId = new Map(objects.map((object) => [object.objectKey, object]));
    return {
      snapshotId: lease.snapshotId,
      items: uniqueIds.flatMap((id) => {
        const object = byId.get(id);
        return object ? [decorateRecord(projectRoot, appSourceFromMetadata(object, lease.snapshotId, sourcePolicy))] : [];
      }),
      missingSourceIds: uniqueIds.filter((id) => !byId.has(id)),
    };
  } finally {
    lease.release();
  }
}

/**
 * Catalog records for the blocks and Metrics an AI build named outside App
 * Studio (an Ask `app_build` proposal or the MCP `build_dql_app` tool), so the
 * App Studio draft can carry them as the App's data. A block is matched by its
 * exact name; Metrics by semantic model or metric name. Certified records win
 * when a name is declared more than once. Names that match nothing are
 * returned in `unmatched` rather than guessed.
 */
export function matchAppSourceCatalogRecords(
  projectRoot: string,
  refs: { blockNames?: string[]; semanticModels?: string[]; metrics?: string[] },
  sourcePolicy: AppBuildSourcePolicy = 'governed_only',
): { snapshotId: string; items: AppSourceCatalogRecord[]; unmatched: string[] } {
  const clean = (values: string[] | undefined) => Array.from(new Set((values ?? []).map((value) => value.trim()).filter(Boolean)));
  const blockNames = clean(refs.blockNames);
  const models = new Set(clean(refs.semanticModels).map((value) => value.toLowerCase()));
  const metrics = clean(refs.metrics);
  const lease = acquireActiveKnowledgeSnapshot(projectRoot);
  try {
    const inventory = lease.catalog.listAllObjects({ objectTypes: [APP_SOURCE_OBJECT_TYPE] })
      .filter((object) => object.status !== 'deprecated')
      .map((object) => decorateRecord(projectRoot, appSourceFromMetadata(object, lease.snapshotId, sourcePolicy)));
    const preferCertified = (candidates: AppSourceCatalogRecord[]) => rankAppSourcesByTrust(candidates)[0];
    const items: AppSourceCatalogRecord[] = [];
    const unmatched: string[] = [];
    const add = (record: AppSourceCatalogRecord | undefined, ref: string) => {
      if (!record) unmatched.push(ref);
      else if (!items.some((item) => item.sourceId === record.sourceId)) items.push(record);
    };
    for (const name of blockNames) {
      add(preferCertified(inventory.filter((record) => record.kind === 'block' && record.name.toLowerCase() === name.toLowerCase())), name);
    }
    const semantic = inventory.filter((record) => record.kind === 'semantic' || Boolean(record.capabilities.semanticModelId));
    const modelOf = (record: AppSourceCatalogRecord) => record.capabilities.semanticModelId?.toLowerCase() ?? '';
    const lastSegment = (value: string) => value.toLowerCase().split(/[:./]/).filter(Boolean).pop() ?? value.toLowerCase();
    for (const model of models) {
      const byModel = semantic.filter((record) => modelOf(record) === model || lastSegment(modelOf(record)) === lastSegment(model));
      if (byModel.length) add(preferCertified(byModel), model);
    }
    for (const metric of metrics) {
      const wanted = lastSegment(metric);
      const byMetric = semantic.filter((record) => (
        record.capabilities.measures.some((measure) => measure.toLowerCase() === wanted)
        || Object.entries(record.capabilities.metricCapabilities ?? {}).some(([key, capability]) => (
          lastSegment(key) === wanted || lastSegment(capability.metricId) === wanted
        ))
      ));
      // A metric already covered by a matched model adds nothing new.
      if (byMetric.some((record) => items.some((item) => item.sourceId === record.sourceId))) continue;
      add(preferCertified(byMetric), metric);
    }
    // An unmatched model name is not reported on its own: its metrics are.
    return { snapshotId: lease.snapshotId, items, unmatched };
  } finally {
    lease.release();
  }
}

/**
 * The current catalog record behind each saved-query reference a published
 * App page holds, so editing the App reads trust from the project as it is
 * now (F07). A reference is a catalog source id, a block name (`blockId`) or
 * a block file path (`ref`). Certified records win when a name is declared
 * more than once. References that match nothing are left out.
 */
export function matchAppBlockSourceRefs(
  projectRoot: string,
  refs: string[],
  sourcePolicy: AppBuildSourcePolicy = 'governed_only',
): Map<string, AppSourceCatalogRecord> {
  const wanted = Array.from(new Set(refs.map((ref) => ref.trim()).filter(Boolean)));
  const matched = new Map<string, AppSourceCatalogRecord>();
  if (!wanted.length) return matched;
  const lease = acquireActiveKnowledgeSnapshot(projectRoot);
  try {
    const inventory = rankAppSourcesByTrust(lease.catalog.listAllObjects({ objectTypes: [APP_SOURCE_OBJECT_TYPE] })
      .filter((object) => object.status !== 'deprecated')
      .map((object) => appSourceFromMetadata(object, lease.snapshotId, sourcePolicy))
      .filter((record) => record.kind === 'block'));
    const path = (value: string) => value.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    for (const ref of wanted) {
      const lower = ref.toLowerCase();
      const record = inventory.find((candidate) => candidate.sourceId === ref)
        ?? inventory.find((candidate) => candidate.name.toLowerCase() === lower)
        ?? inventory.find((candidate) => Boolean(candidate.sourcePath) && path(candidate.sourcePath) === path(ref))
        ?? inventory.find((candidate) => Boolean(candidate.executionRef) && path(candidate.executionRef) === path(ref));
      if (record) matched.set(ref, decorateRecord(projectRoot, record));
    }
    return matched;
  } finally {
    lease.release();
  }
}

/**
 * Return a bounded candidate-card set for one App-specific planning call.
 *
 * Certified data comes first, but data nobody certified is never excluded
 * (T3: there is no per-App data rule; readers see "Not certified yet" on its
 * tiles). A legacy `governed_only` caller still gets certified and checked
 * data only. Within the prompt matches, and then within the fill-up rows,
 * sources are trust-ordered (see `rankAppSourcesByTrust`).
 */
export function shortlistAppSources(
  projectRoot: string,
  prompt: string,
  options: { sourcePolicy?: AppBuildSourcePolicy; limit?: number; domains?: string[] } = {},
): AppSourceCatalogPage {
  const limit = Math.min(12, Math.max(8, Math.floor(options.limit ?? 12)));
  const certifiedOnly = options.sourcePolicy === 'governed_only';
  // Over-fetch when review-required rows are dropped so the shortlist still fills.
  const fetchLimit = certifiedOnly ? 100 : limit;
  // Checked data (design Q1: checked, not certified yet) is usable while an App is built; it blocks publishing until certified.
  const allowed = (item: AppSourceCatalogRecord) => !certifiedOnly || item.trust === 'certified' || Boolean(item.check);
  const primary = queryAppSourceCatalog(projectRoot, {
    query: prompt,
    limit: fetchLimit,
    domains: options.domains,
    sourcePolicy: options.sourcePolicy,
  });
  // A certified source whose own name names part of the request ("Warriors Ppg Regular Vs Playoffs 2016" for
  // the Warriors' 2016 points per game) reaches the planner first, however many tables match the words better
  // (V13 retest: an exact certified match was listed below the plan and called a gap).
  const named = prompt.trim()
    ? namedInRequestFirst(prompt, queryAppSourceCatalog(projectRoot, {
      query: prompt,
      limit: 50,
      lifecycles: ['certified'],
      domains: options.domains,
      sourcePolicy: options.sourcePolicy,
    }).items.filter((item) => allowed(item) && item.trust === 'certified')).filter((item) => namedInRequest(prompt, item)).slice(0, 4)
    : [];
  // Certified saved queries drafted from the report a request names ("the same numbers as the Power BI report")
  // come before anything else: their own names rarely share a word with such a request (V18 p8: 0 picked).
  const imported = prompt.trim()
    ? queryAppSourceCatalog(projectRoot, {
      limit: 100,
      lifecycles: ['certified'],
      domains: options.domains,
      sourcePolicy: options.sourcePolicy,
    }).items.filter((item) => allowed(item) && item.trust === 'certified' && importOriginNamedInRequest(prompt, item)).slice(0, 6)
    : [];
  const importedIds = new Set(imported.map((item) => item.sourceId));
  const namedFirst = [...imported, ...named.filter((item) => !importedIds.has(item.sourceId))];
  const namedIds = new Set(namedFirst.map((item) => item.sourceId));
  const matched = [...namedFirst, ...rankAppSourcesByTrust(primary.items.filter((item) => allowed(item) && !namedIds.has(item.sourceId)).slice(0, limit))].slice(0, limit);
  if (matched.length >= limit) return { ...primary, items: matched, nextCursor: undefined };
  const fallback = queryAppSourceCatalog(projectRoot, {
    limit: fetchLimit,
    domains: options.domains,
    sourcePolicy: options.sourcePolicy,
  });
  const seen = new Set(matched.map((item) => item.sourceId));
  const fill = rankAppSourcesByTrust(fallback.items.filter((item) => allowed(item) && !seen.has(item.sourceId)));
  const items = [...matched, ...fill].slice(0, limit);
  return { ...primary, items, nextCursor: undefined };
}

/**
 * Trust tier of an App source, lower first: certified Dataset (a block with
 * fields), certified Metrics (a semantic model), certified saved query (a
 * plain block), then anything that needs review.
 */
export function appSourceTrustTier(source: Pick<AppSourceCatalogRecord, 'kind' | 'trust' | 'capabilities'>): number {
  if (source.trust !== 'certified') return 3;
  const dataset = source.capabilities.dataset;
  const semantic = source.kind === 'semantic' || dataset?.kind === 'semantic' || Boolean(source.capabilities.semanticModelId);
  // A saved query's result fields (design D1) keep it a saved query here.
  if (dataset && !semantic && !dataset.result) return 0;
  if (semantic) return 1;
  return 2;
}

/** Stable trust re-rank: the incoming (relevance) order is kept within each tier. */
export function rankAppSourcesByTrust<T extends Pick<AppSourceCatalogRecord, 'kind' | 'trust' | 'capabilities'>>(sources: readonly T[]): T[] {
  return sources
    .map((source, index) => ({ source, index, tier: appSourceTrustTier(source) }))
    .sort((left, right) => left.tier - right.tier || left.index - right.index)
    .map((entry) => entry.source);
}

export class AppSourceCatalogError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'AppSourceCatalogError';
  }
}

function appSourceFromMetadata(
  object: MetadataObject,
  snapshotId: string,
  sourcePolicy: AppBuildSourcePolicy,
): AppSourceCatalogRecord {
  const payload = object.payload ?? {};
  const kind = payload.kind === 'semantic' ? 'semantic' : 'block';
  const lifecycle = appSourceLifecycle(object.status);
  const dataset = normalizeDatasetDescriptor(payload.dataset);
  const certified = dataset ? dataset.trust === 'certified' : lifecycle === 'certified';
  const deprecated = lifecycle === 'deprecated';
  const check = !certified && !deprecated && dataset ? sourceCheckFromPayload(payload.check) : undefined;
  // Checked data works in tiles while an App is edited under any data rule;
  // publishing still needs it certified (design Q1).
  const policyAllowsPreview = certified || Boolean(check) || sourcePolicy === 'include_review_required';
  const bindingRequired = dataset?.binding.state === 'target_required';
  const reasonCodes = deprecated
    ? ['SOURCE_DEPRECATED']
    : certified
      ? []
      : check
        ? ['CHECKED_NEEDS_CERTIFYING']
        : sourcePolicy === 'governed_only'
          ? ['ENABLE_REVIEW_REQUIRED_SOURCES']
          : ['REVIEW_REQUIRED_SOURCE'];
  if (bindingRequired) reasonCodes.push('CONNECT_SOURCE_TO_VERIFY');
  const sourcePath = stringValue(object.sourcePath) ?? stringValue(payload.executionRef) ?? '';
  const metricCapabilities = metricCapabilitiesFromPayload(payload.metricCapabilitiesById ?? payload.metricCapabilities);
  const capabilities: AppBuildSourceCapabilities = {
    measures: stringArray(payload.measures),
    dimensions: stringArray(payload.dimensions),
    outputs: stringArray(payload.declaredOutputs),
    filters: stringArray(payload.allowedFilters),
    ...(stringValue(payload.grain) ? { grain: stringValue(payload.grain) } : {}),
    ...(stringValue(payload.chartType) ? { chartType: stringValue(payload.chartType) } : {}),
    allowedVisualizations: stringArray(payload.allowedVisualizations),
    ...(dataset ? { dataset } : {}),
    ...(Object.keys(metricCapabilities).length > 0 ? { metricCapabilities } : {}),
    ...(stringValue(payload.semanticModelId) ? { semanticModelId: stringValue(payload.semanticModelId) } : {}),
    ...(payload.semanticSavedQuery === true ? { builtFromMetrics: true } : {}),
    parameters: Array.isArray(payload.parameters)
      ? payload.parameters.flatMap((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
        const parameter = value as Record<string, unknown>;
        const name = stringValue(parameter.name);
        if (!name) return [];
        return [{
          name,
          ...(stringValue(parameter.type) ? { type: stringValue(parameter.type) } : {}),
          required: parameter.required === true,
          hasDefault: parameter.hasDefault === true,
        }];
      })
      : [],
  };
  return {
    sourceId: object.objectKey,
    qualifiedIdentity: stringValue(payload.qualifiedId) ?? object.fullName ?? object.objectKey,
    sourceRevision: stringValue(payload.sourceRevision) ?? stringValue(payload.fingerprint) ?? 'unknown',
    snapshotId,
    kind,
    lifecycle,
    trust: certified ? 'certified' : 'review_required',
    executable: Boolean(sourcePath),
    name: object.name,
    title: object.name,
    description: object.description,
    domain: object.domain,
    owner: object.owner,
    sourcePath,
    executionRef: stringValue(payload.executionRef) ?? sourcePath,
    tags: stringArray(payload.tags),
    capabilities,
    eligibility: {
      discoverable: !deprecated,
      localPreview: !deprecated && policyAllowsPreview,
      // The target-bound preflight performs the final proof check. Discovery
      // may show a declared certified source without falsely claiming the
      // target has already been verified.
      projectPublish: !deprecated && certified,
      reasonCodes,
    },
    ...(check ? { check } : {}),
    score: object.score,
    reasons: object.snippet ? [object.snippet] : [],
  };
}

function sourceCheckFromPayload(value: unknown): AppSourceCheck | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const by = stringValue(record.by);
  const at = stringValue(record.at);
  if (!by || !at) return undefined;
  const hidden = Array.isArray(record.hiddenColumns)
    ? record.hiddenColumns.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const item = entry as Record<string, unknown>;
      const column = stringValue(item.column);
      const keptColumn = stringValue(item.keptColumn);
      return column && keptColumn ? [{ column, keptColumn, reason: stringValue(item.reason) ?? '' }] : [];
    })
    : [];
  return {
    by,
    ...(stringValue(record.name) ? { name: stringValue(record.name) } : {}),
    at,
    ...(stringArray(record.checks).length ? { checks: stringArray(record.checks) } : {}),
    ...(hidden.length ? { hiddenColumns: hidden } : {}),
  };
}

function metricCapabilitiesFromPayload(value: unknown): Record<string, MetricCapabilityContract> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const capabilities: Record<string, MetricCapabilityContract> = {};
  for (const [metricId, candidate] of Object.entries(value as Record<string, unknown>)) {
    const capability = normalizeMetricCapabilityContract(candidate);
    if (!capability || capability.metricId !== metricId) continue;
    capabilities[metricId] = capability;
  }
  return capabilities;
}

function buildFacets(objects: MetadataObject[]): AppSourceCatalogPage['facets'] {
  const facets: AppSourceCatalogPage['facets'] = { lifecycles: {}, domains: {}, kinds: {} };
  for (const object of objects) {
    const lifecycle = appSourceLifecycle(object.status);
    facets.lifecycles[lifecycle] = (facets.lifecycles[lifecycle] ?? 0) + 1;
    const domain = object.domain ?? 'Unassigned';
    facets.domains[domain] = (facets.domains[domain] ?? 0) + 1;
    const kind = object.payload?.kind === 'semantic' ? 'semantic' : 'block';
    facets.kinds[kind] = (facets.kinds[kind] ?? 0) + 1;
  }
  return facets;
}

function appSourceLifecycle(value: string | undefined): AppBuildSourceLifecycle {
  if (value === 'certified' || value === 'review' || value === 'draft'
    || value === 'pending_recertification' || value === 'deprecated') return value;
  return 'unknown';
}

function encodeCursor(cursor: AppSourceCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(value: string | undefined): AppSourceCursor | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<AppSourceCursor>;
    if (parsed.version !== 1 || typeof parsed.snapshotId !== 'string'
      || typeof parsed.offset !== 'number' || typeof parsed.queryHash !== 'string') throw new Error('invalid');
    return parsed as AppSourceCursor;
  } catch {
    throw new AppSourceCatalogError('APP_SOURCE_CURSOR_INVALID', 'The App source cursor is invalid. Refresh the source list.');
  }
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? Array.from(new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => item.trim()))).sort()
    : [];
}
