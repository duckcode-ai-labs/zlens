import { join } from 'node:path';
import {
  findAppDocuments,
  findDashboardsForApp,
  loadAppDocument,
  loadDashboardDocument,
  type DashboardFilter,
} from '@zlens/core';
import type { AgentRunRequest } from '@zlens/agent';
import { routeAskPatternQuestion, routeAskSeriesQuestion, routeAskWhyToBreakdown } from './advanced-analytics-ask.js';
import { resolveAppTileScope, type AppTileScopeV1 } from './app-tile-scope.js';

/**
 * What an App's copilot question is scoped to. Resolved on the server from
 * the App's own files: the browser names the App, the page and the reader's
 * current filter values, but never the domain or the filter definitions.
 */
export interface AppCopilotScope {
  appId: string;
  /** The App's owner domain, applied only when the project declares it. */
  domain?: string;
  pageId?: string;
  pageTitle?: string;
  /** Filters with a value the reader currently sees, in page order. */
  filters: Array<{ id: string; label: string; value: string }>;
  /** The tile the question was asked from, read from the page file (the App's "Ask AI" panel). */
  tile?: AppTileScopeV1;
  /** The question as the reader typed it, before the view clause. */
  originalQuestion: string;
}

export interface AppCopilotScopeOptions {
  /** True when the project's manifest declares this domain. */
  knownDomain: (domain: string) => boolean;
}

type ScopableRequest = { question: string; workspaceContext?: Record<string, unknown> };

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * Scope an App copilot run to its App: the owner domain becomes the Ask
 * domain unless the reader chose one, and the filters on screen become an
 * explicit clause of the question. Ask applies each stated restriction or says
 * it could not, so an answer is never silently wider than the view it was
 * asked from. Requests from other surfaces are returned unchanged.
 */
export function scopeAppCopilotRequest(
  projectRoot: string,
  request: ScopableRequest,
  options: AppCopilotScopeOptions,
): AppCopilotScope | undefined {
  const workspace = request.workspaceContext;
  if (!workspace || workspace.surface !== 'apps') return undefined;
  const appId = text(workspace.appId);
  if (!appId) return undefined;
  const appPath = findAppDocuments(projectRoot).find((path) => path.endsWith(join(appId, 'dql.app.json')));
  const app = appPath ? loadAppDocument(appPath).document : null;
  if (!app || app.id !== appId) return undefined;

  const domain = text(app.domain) && options.knownDomain(app.domain) ? app.domain : undefined;
  const pageId = text(workspace.dashboardId);
  const page = pageId
    ? findDashboardsForApp(join(appPath!, '..'))
      .map((path) => loadDashboardDocument(path).document)
      .find((document) => document?.id === pageId) ?? null
    : null;
  const values = workspace.dashboardFilters && typeof workspace.dashboardFilters === 'object'
    ? workspace.dashboardFilters as Record<string, unknown>
    : {};
  const filters = (page?.filters ?? []).flatMap((filter) => {
    const value = describeFilterValue(filter, values[filter.id]);
    return value ? [{ id: filter.id, label: filter.label?.trim() || humanize(filter.id), value }] : [];
  });

  const tile = resolveAppTileScope(page, workspace.tileId);
  const scope: AppCopilotScope = {
    appId,
    ...(domain ? { domain } : {}),
    ...(page ? { pageId: page.id, pageTitle: page.metadata.title } : {}),
    filters,
    ...(tile ? { tile } : {}),
    originalQuestion: request.question,
  };
  if (domain && !text(workspace.domain)) workspace.domain = domain;
  const clause = appViewClause(scope);
  if (clause) request.question = `${request.question.trim()}\n\n${clause}`;
  workspace.appScope = scope;
  return scope;
}

/**
 * Whether an App question must keep Ask's ordinary path because of the filters on screen: the whole page is in focus
 * (no tile, block or tile question) and at least one filter is set. The filters reach a question only as the view
 * clause, and the ordinary path checks that every clause of a question was used; the breakdown, series and pattern
 * programs run as Research, which does not. Until those programs apply the filters themselves, such a question stays
 * ordinary, so its answer is never silently wider than the view. A tile in focus is unchanged: its own questions run
 * the tile's probe, which applies the page's filters.
 */
export function appViewFiltersKeepOrdinaryAsk(request: ScopableRequest): boolean {
  const workspace = request.workspaceContext;
  if (!workspace || workspace.surface !== 'apps') return false;
  if (typeof workspace.tileId === 'string' || typeof workspace.blockId === 'string' || workspace.tileQuestion !== undefined) return false;
  const filters = (workspace.appScope as Partial<AppCopilotScope> | undefined)?.filters;
  return Array.isArray(filters) && filters.length > 0;
}

/**
 * The new answers' routing for one request, called with the gate on (both versions): a why question goes to the
 * breakdown, a forecast, "is this unusual" or "since when" question to the series programs, a pattern question to the
 * pattern scan, as on the Ask page. An App's own question (`appOwnQuestion`: about a tile, a tile question, or about
 * what the page shows) and a whole-page App question with a filter on screen (`appViewFiltersKeepOrdinaryAsk`) stay
 * where they are. Returns the program's kind, or undefined when the request was not changed.
 */
export function routeAnalysisQuestionInView(request: AgentRunRequest, appOwnQuestion: boolean): string | undefined {
  if (appOwnQuestion || appViewFiltersKeepOrdinaryAsk(request)) return undefined;
  return (routeAskWhyToBreakdown(request) ?? routeAskSeriesQuestion(request) ?? routeAskPatternQuestion(request))?.kind;
}

/** The sentence added to a question so Ask answers within the reader's view. */
export function appViewClause(scope: Pick<AppCopilotScope, 'filters'>): string | undefined {
  if (scope.filters.length === 0) return undefined;
  return `Answer for this app's current view only: ${scope.filters.map((filter) => `${filter.label} is ${filter.value}`).join('; ')}.`;
}

/** A filter value as words, or undefined when the filter restricts nothing. */
export function describeFilterValue(filter: DashboardFilter, value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) {
    const items = value.map((item) => (typeof item === 'string' || typeof item === 'number' ? String(item).trim() : '')).filter(Boolean);
    if (items.length === 0) return undefined;
    return items.length === 1 ? items[0] : `one of ${items.join(', ')}`;
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === 'object') {
    const range = value as Record<string, unknown>;
    const from = text(range.from) ?? text(range.start) ?? (typeof range.min === 'number' ? String(range.min) : undefined);
    const to = text(range.to) ?? text(range.end) ?? (typeof range.max === 'number' ? String(range.max) : undefined);
    if (from && to) return `from ${from} to ${to}`;
    if (from) return `from ${from}`;
    if (to) return `up to ${to}`;
    const preset = text(range.preset) ?? text(range.value);
    return preset ? humanize(preset) : undefined;
  }
  const raw = String(value).trim();
  if (!raw) return undefined;
  return filter.type === 'relative_date' ? humanize(raw) : raw;
}

function humanize(value: string): string {
  return value.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}
