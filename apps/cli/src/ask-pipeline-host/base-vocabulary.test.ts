import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutor } from '@zlens/connectors';
import type { AgentRouteExecutorResult, AgentRunRequest } from '@zlens/agent';
import { createAskPipelineHost, type AskPipelineHostDeps } from './host.js';
import { analysisFollowUpsNotOffered, withAnalysisFollowUps } from '../advanced-analytics-ask.js';

/**
 * B19 (Snowflake re-test 1): Ask offered "Is this unusual?" on a certified saved query's answer, and the follow-up
 * then refused for lack of a date field. The follow-ups an answer offers are checked on the host's whole inventory,
 * here built from a project manifest as the server builds it.
 */
const NAME = 'What was revenue by month from December 2009 to November 201';
const manifest = {
  blocks: {
    revenue: {
      name: NAME, status: 'certified', filePath: 'blocks/revenue.dql', tags: [], declaredOutputs: ['month', 'revenue'],
      sql: "SELECT date_trunc('month', invoice_date) AS month, SUM(quantity * price) AS revenue FROM retail.transactions GROUP BY 1",
    },
  },
};

function host(options: { resolveConnection?: AskPipelineHostDeps['resolveConnection'] } = {}) {
  const executeQuery = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0, executionTimeMs: 1 }));
  const deps: AskPipelineHostDeps = {
    projectRoot: '/tmp/base-vocabulary',
    executor: { executeQuery } as unknown as QueryExecutor,
    resolveConnection: options.resolveConnection ?? (async () => ({ driver: 'duckdb', path: ':memory:' }) as ConnectionConfig),
    getSemanticLayer: () => undefined,
    getManifest: () => ({ snapshotId: 'snapshot:base-vocabulary', manifest: manifest as never }),
    selectProvider: async () => { throw new Error('the check asks no model'); },
    compileSemantic: async () => { throw new Error('no semantic layer'); },
    priorIntent: () => undefined,
    dispatchOptions: () => ({ options: {}, settle: () => undefined }),
  };
  return { host: createAskPipelineHost(deps), executeQuery };
}

const request = { question: 'What was revenue by month from December 2009 to November 2011?', requestedMode: 'ask', audience: 'stakeholder' } as AgentRunRequest;

/** The certified answer: its reading names the saved query and no date field; its 24 rows carry months. */
const certified = (blockRef: string): AgentRouteExecutorResult => ({
  summary: 'x', answer: 'x', status: 'completed', trustState: 'certified', resolvedRoute: 'certified_answer',
  artifacts: [{
    id: 'a', kind: 'answer', title: 'Certified answer', trustState: 'certified',
    payload: { askIntentV1: { version: 1, kind: 'analytics', reading: 'Revenue by month from December 2009 to November 2011.', measures: [{ ref: blockRef }], groupBy: [], filters: [] } },
  }],
  result: { columns: ['month', 'revenue'], rows: [], rowCount: 24, columnsMeta: [{ name: 'month', kind: 'date' }, { name: 'revenue', kind: 'currency' }] },
  nextActions: [{ id: 'create-block', label: 'Save as saved query', route: 'dql_block_draft' }],
} as unknown as AgentRouteExecutorResult);

describe('B19: the follow-ups a certified saved query offers, checked on the host\'s whole inventory', () => {
  it('offers none of the three on a saved query whose number is no one column and whose reading has no date field', async () => {
    const { host: askHost, executeQuery } = host();
    const vocabulary = await askHost.baseVocabulary(request);
    const ref = `block:global.${NAME}`;
    expect(vocabulary.get(ref)?.kind).toBe('block');
    const answer = certified(ref);
    expect(analysisFollowUpsNotOffered(answer, vocabulary)).toEqual(new Set(['why-did-it-change', 'is-this-unusual', 'whats-next']));
    expect(withAnalysisFollowUps(answer, request, vocabulary).nextActions?.map((action) => action.id)).toEqual(['create-block']);
    // The check reads the inventory only: no statement ran.
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('serves the same index again, and still builds it when the connection cannot be resolved', async () => {
    const { host: askHost } = host();
    expect(await askHost.baseVocabulary(request)).toBe(await askHost.baseVocabulary(request));
    const { host: unresolved } = host({ resolveConnection: async () => { throw new Error('no connection'); } });
    expect((await unresolved.baseVocabulary(request)).get(`block:global.${NAME}`)?.kind).toBe('block');
  });

  it('offers all three, as before, on an answer whose reading names a saved query the inventory does not hold', async () => {
    const vocabulary = await host().host.baseVocabulary(request);
    const answer = certified('block:global.a_saved_query_this_project_does_not_list');
    expect(analysisFollowUpsNotOffered(answer, vocabulary)).toBeUndefined();
    expect(withAnalysisFollowUps(answer, request, vocabulary).nextActions?.map((action) => action.id)).toEqual(['why-did-it-change', 'is-this-unusual', 'whats-next', 'create-block']);
  });
});
