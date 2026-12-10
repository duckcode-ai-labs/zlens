import { loadSemanticLayerFromDir, SnowflakeSemanticProvider, type SnowflakeQueryExecutor, type SnowflakeSemanticViewRef, type SnowflakeViewReport } from '@zlens/core';
import { join } from 'node:path';
import { loadSemanticImportManifest, performSemanticImport } from './semantic-import.js';
import { draftVerifiedQueries, type DraftVerifiedQueriesInput, type DraftVerifiedQueriesResult } from './snowflake-verified-queries.js';
import { readSendBackRecord } from './snowflake-verified-query-send.js';
import { isZlensEntryName, recordZlensEntries, summarizeSync, verifiedQuerySync, type SyncAnswerState, type VerifiedQuerySync, type VerifiedQuerySyncSummary } from './snowflake-verified-query-sync.js';

/**
 * IMPORT MY SNOWFLAKE SEMANTIC VIEWS: the ZLens app for Snowflake only
 * (decision D14 of the advanced analytics proposal, 2 Dec 2026).
 *
 * A customer who already defined metrics and dimensions in Snowflake semantic
 * views imports them into the ZLens model from the app's setup, next to "read
 * these tables": list the views the app can see, pick some, import, and see
 * what was imported and what was left out and why. The import is the same
 * `zlens semantic import snowflake` a laptop runs; this module adds the list,
 * the grant line, and the summary the screen shows. The routes that call it
 * answer only inside the Snowflake app.
 *
 * Imported metrics answer as From Metrics. They become Certified only through
 * the usual check against a trusted report and a person's sign-off.
 */

/**
 * The one line the admin runs when the app sees no semantic view. SELECT on a semantic view let an app (owner's
 * rights) list, describe and read it in Phase 0 (2 Dec 2026); the ALL ... IN SCHEMA form is the docs' general syntax.
 */
export function semanticViewGrantLine(appName?: string): string {
  return `GRANT SELECT ON ALL SEMANTIC VIEWS IN SCHEMA MY_DB.MY_SCHEMA TO APPLICATION ${appName || '<this app>'};`;
}

export interface SemanticViewChoice {
  database: string;
  schema: string;
  name: string;
}

export interface SemanticViewsList {
  managed: true;
  views: Array<SnowflakeSemanticViewRef & { imported: boolean }>;
  /** The grant line, always sent: the screen shows it when `views` is empty. */
  grant: string;
  /** Why the list could not be read (the views are then empty). */
  error?: string;
}

const sameView = (a: SemanticViewChoice, b: SemanticViewChoice) =>
  a.database.toUpperCase() === b.database.toUpperCase() && a.schema.toUpperCase() === b.schema.toUpperCase() && a.name.toUpperCase() === b.name.toUpperCase();

/**
 * The views ZLens can see, each marked when the last import took it. `SHOW SEMANTIC VIEWS` with no IN lists nothing
 * from inside the app (Phase 0, 2 Dec 2026), so it asks IN ACCOUNT, and database by database for the databases
 * granted to the app when that lists none.
 */
export async function listSemanticViews(input: { executeQuery: SnowflakeQueryExecutor; projectRoot: string; appName?: string; databases?: string[] }): Promise<SemanticViewsList> {
  const grant = semanticViewGrantLine(input.appName);
  const manifest = loadSemanticImportManifest(input.projectRoot);
  const imported = manifest?.provider === 'snowflake' ? manifest.source.views ?? [] : [];
  try {
    const provider = new SnowflakeSemanticProvider(input.executeQuery);
    let views: SnowflakeSemanticViewRef[] = [];
    let listError: unknown;
    try {
      views = await provider.listSemanticViews();
    } catch (error) {
      listError = error;
    }
    if (views.length === 0 && input.databases?.length) {
      const errors: unknown[] = [];
      for (const database of input.databases.slice(0, 50)) {
        try {
          views.push(...await provider.listSemanticViews(database));
        } catch (error) {
          errors.push(error);
        }
      }
      if (views.length === 0 && listError && errors.length === input.databases.slice(0, 50).length) throw listError;
    } else if (listError) {
      throw listError;
    }
    // The app's own database holds no customer views.
    return {
      managed: true,
      grant,
      views: views
        .filter((view) => !input.appName || view.database.toUpperCase() !== input.appName.toUpperCase())
        .sort((a, b) => `${a.database}.${a.schema}.${a.name}`.localeCompare(`${b.database}.${b.schema}.${b.name}`))
        .map((view) => ({ ...view, imported: imported.some((chosen) => sameView(chosen, view)) })),
    };
  } catch (error) {
    return { managed: true, grant, views: [], error: (error instanceof Error ? error.message : String(error)).split('\n')[0] };
  }
}

/** The views a request chose: `{ views: [{ database, schema, name }] }`, at least one, at most 50. */
export function chosenViews(body: unknown): { views: SemanticViewChoice[] } | { error: string } {
  const raw = body && typeof body === 'object' ? (body as { views?: unknown }).views : undefined;
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'Choose at least one semantic view.' };
  if (raw.length > 50) return { error: 'Choose at most 50 semantic views at a time.' };
  const views: SemanticViewChoice[] = [];
  for (const item of raw) {
    const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const [database, schema, name] = [record.database, record.schema, record.name].map((value) => (typeof value === 'string' ? value.trim() : ''));
    if (!database || !schema || !name || [database, schema, name].some((part) => part.length > 255)) return { error: 'Each view needs its database, schema and name.' };
    if (!views.some((view) => sameView(view, { database, schema, name }))) views.push({ database, schema, name });
  }
  return { views };
}

export interface SemanticViewsImport {
  /** Objects in the model now, by kind (metrics, dimensions, ...). */
  counts: Record<string, number>;
  /** Per view: imported counts, what was left out and why, and the checks that ran. */
  views: SnowflakeViewReport[];
  /** Views not written because a file of the same name already exists in the project. */
  skippedViews: Array<{ view: string; filePath: string }>;
  /** Base tables in databases ZLens does not read: their metrics fail until the admin grants them. */
  unreadableBaseTables: Array<{ view: string; table: string }>;
  /** Views the last import had that this one does not: their objects are gone from the model. */
  removedViews: string[];
  /** Only when the import asked for them: the views' verified queries, drafted, each with its check-up. */
  verifiedQueries?: DraftVerifiedQueriesResult;
  /**
   * Only when the import asked for verified queries and named the sent answers: whether each certified answer ZLens
   * sent to these views is in them (snowflake-verified-query-sync.ts).
   */
  sync?: { rows: VerifiedQuerySync[]; summary: VerifiedQuerySyncSummary };
}

/**
 * Import the chosen views, reading Snowflake fresh. A view whose files would replace files no import wrote is left
 * out whole and named. Importing replaces the last import: a view not chosen again leaves the model.
 */
export async function importSemanticViews(input: {
  executeQuery: SnowflakeQueryExecutor;
  projectRoot: string;
  views: SemanticViewChoice[];
  /** The databases granted to the app, to name base tables it cannot read. */
  grantedDatabases?: string[];
  /**
   * Draft each view's verified queries and give them their check-up (snowflake-verified-queries.ts). Off unless
   * given: the views' verified queries are then listed as left out, as the standard import lists them.
   */
  verifiedQueries?: Omit<DraftVerifiedQueriesInput, 'projectRoot' | 'queries' | 'views'> & {
    /** The certified answers ZLens sent, as they stand now: with it, the import also gives their sync status. */
    sentAnswers?: (path: string) => SyncAnswerState;
  };
}): Promise<SemanticViewsImport> {
  const before = loadSemanticImportManifest(input.projectRoot);
  const previous = before?.provider === 'snowflake' ? before.source.views ?? [] : [];
  const result = await performSemanticImport({
    targetProjectRoot: input.projectRoot,
    provider: 'snowflake',
    sourceConfig: { provider: 'snowflake' },
    executeQuery: input.executeQuery,
    snowflake: { views: input.views, fresh: true, ...(input.verifiedQueries ? { verifiedQueries: true } : {}) },
    onConflict: 'skip_view',
  });
  const reports = result.manifest.snowflake?.views ?? [];
  const skipped = new Set((result.skippedViews ?? []).map((item) => item.view));
  let verifiedQueries: DraftVerifiedQueriesResult | undefined;
  let sync: SemanticViewsImport['sync'];
  if (input.verifiedQueries) {
    const { sentAnswers, ...checkUp } = input.verifiedQueries;
    const all = result.verifiedQueries ?? [];
    // The views read: a view whose files were not written, or that could not be described, gave no verified queries,
    // so its drafts and the ZLens entries found there before stay as they were.
    const read = reports.filter((report) => !skipped.has(report.view) && !report.leftOut.some((item) => item.kind === 'view')).map((report) => report.view);
    // A ZLENS_ entry is a certified answer ZLens sent: its own, never drafted as theirs. It gives the sync status.
    verifiedQueries = await draftVerifiedQueries({
      ...checkUp,
      projectRoot: input.projectRoot,
      queries: all.filter((query) => !isZlensEntryName(query.name)),
      views: read,
    });
    const chosen = input.views.map((view) => `${view.database}.${view.schema}.${view.name}`);
    const entries = recordZlensEntries(input.projectRoot, { read, chosen, queries: all, now: checkUp.now ?? new Date() });
    if (sentAnswers) {
      const rows = verifiedQuerySync({ entries, sends: readSendBackRecord(input.projectRoot), answer: sentAnswers, views: chosen });
      sync = { rows, summary: summarizeSync(rows) };
    }
  }
  const unreadableBaseTables: SemanticViewsImport['unreadableBaseTables'] = [];
  if (input.grantedDatabases) {
    const granted = new Set(input.grantedDatabases.map((database) => database.toUpperCase()));
    const layer = loadSemanticLayerFromDir(join(input.projectRoot, 'semantic-layer'));
    for (const cube of layer.listCubes()) {
      if (cube.source?.provider !== 'snowflake') continue;
      const database = cube.table.split('.')[0]?.replace(/"/g, '').toUpperCase();
      const view = /^"((?:[^"]|"")*)"\."((?:[^"]|"")*)"\."((?:[^"]|"")*)"/.exec(cube.source.objectId);
      if (database && !granted.has(database) && view) unreadableBaseTables.push({ view: `${view[1]}.${view[2]}.${view[3]}`, table: cube.table });
    }
  }
  return {
    counts: result.counts,
    views: reports,
    skippedViews: result.skippedViews ?? [],
    unreadableBaseTables,
    removedViews: previous.filter((view) => !input.views.some((chosen) => sameView(chosen, view))).map((view) => `${view.database}.${view.schema}.${view.name}`),
    ...(verifiedQueries ? { verifiedQueries } : {}),
    ...(sync ? { sync } : {}),
  };
}
