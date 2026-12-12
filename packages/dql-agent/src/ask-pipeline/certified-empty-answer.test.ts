import { describe, expect, it } from 'vitest';
import { extractBlockContract } from './block-contract.js';
import { runAskPipeline } from './pipeline.js';
import { buildVocabularyIndex, type VocabularySource } from './vocabulary.js';
import type { ExecutedRows } from './execute.js';
import type { AgentProvider } from '../providers/types.js';

/**
 * A certified answer that returned nothing (new-user test, run 25, I11). "Reseller net sales in 2024" was certified;
 * then the data changed ('Reseller' became 'RESELLER'), and the same question was answered "Certified answer ...
 * Sv total net sales: null." with an empty table. A certified answer is approved logic, not a frozen number, but an
 * empty or null result is never shown under the Certified label: Ask says the saved query returned nothing for this
 * question and shows no number. And a metric a semantic view import named with the view in front (sv_total_net_sales,
 * because another metric had the plain name) is shown by its own name, "total net sales".
 */
const QUESTION = 'Reseller net sales in 2024';
const BLOCK_SQL = "SELECT SUM(net_sales) AS sv_total_net_sales FROM erp.sales_lines WHERE channel = 'Reseller' AND order_date >= '2024-01-01' AND order_date < '2025-01-01'";

function erp(): VocabularySource {
  return {
    metrics: [
      { name: 'total_net_sales', model: 'sales_lines', label: 'Total net sales', aggregation: 'sum' },
      // The same metric from the semantic view, named with the view in front because the plain name was taken.
      { name: 'sv_total_net_sales', model: 'sales_lines', label: 'total net sales', aggregation: 'sum' },
    ],
    blocks: [{
      name: QUESTION, domain: 'sales', certified: true, description: 'Net sales through the Reseller channel in 2024.',
      sql: BLOCK_SQL, examples: [QUESTION],
      contract: extractBlockContract({ name: QUESTION, domain: 'sales', sql: BLOCK_SQL, declaredOutputs: ['sv_total_net_sales'] }),
    }],
    relations: [{ schema: 'erp', name: 'sales_lines', columns: [{ name: 'net_sales', dataType: 'NUMBER' }, { name: 'channel', dataType: 'VARCHAR' }, { name: 'order_date', dataType: 'DATE' }] }],
  };
}

const noModel: AgentProvider = { name: 'ollama', available: async () => true, generate: async () => { throw new Error('the model is not asked for a recorded question'); } };

const ask = (rows: ExecutedRows) => {
  const vocabulary = buildVocabularyIndex(erp());
  return runAskPipeline({
    question: QUESTION, vocabulary, provider: noModel, clauseCoverage: false,
    prepareDeps: { compileSemantic: async () => { throw new Error('no semantic layer'); } },
    executeDeps: { run: async () => rows },
  });
};

describe('a certified answer that returned nothing', () => {
  it.each([
    ['only nulls', { columns: ['SV_TOTAL_NET_SALES'], rows: [{ SV_TOTAL_NET_SALES: null }], rowCount: 1, executionTimeMs: 1 }],
    ['no rows', { columns: ['SV_TOTAL_NET_SALES'], rows: [], rowCount: 0, executionTimeMs: 1 }],
    ['several rows of nulls', { columns: ['CHANNEL', 'SV_TOTAL_NET_SALES'], rows: [{ CHANNEL: null, SV_TOTAL_NET_SALES: null }, { CHANNEL: null, SV_TOTAL_NET_SALES: null }], rowCount: 2, executionTimeMs: 1 }],
  ])('(%s) is not served as a certified answer: Ask says it returned nothing for this question and shows no number', async (_shape, rows) => {
    const outcome = await ask(rows);
    expect(outcome.kind).toBe('gap');
    if (outcome.kind !== 'gap') return;
    expect(outcome.gap).toBe('not_retrieved');
    expect(outcome.text).toContain(`The certified saved query "${QUESTION}" ran, but it returned nothing for this question`);
    expect(outcome.text).toContain('No number is shown, and it is not labelled Certified.');
    expect(outcome.text).not.toMatch(/null|Sv total/i);
    // The statement ran: it is kept for the audit, as on any refused answer that ran.
    expect(outcome.executedSql).toContain('sv_total_net_sales');
  });

  it('a certified answer with a value is served certified, its metric named without the view in front', async () => {
    const outcome = await ask({ columns: ['SV_TOTAL_NET_SALES'], rows: [{ SV_TOTAL_NET_SALES: 12_830_208.58 }], rowCount: 1, executionTimeMs: 1 });
    expect(outcome.kind).toBe('answered');
    if (outcome.kind !== 'answered') return;
    expect(outcome.candidate.trust).toBe('certified');
    expect(outcome.text).toMatch(/^Total net sales: \$?12,830,208\.58\./);
    expect(outcome.text).not.toMatch(/Sv total/i);
    expect(outcome.result.columnsMeta?.find((meta) => meta.name === 'SV_TOTAL_NET_SALES')).toMatchObject({ label: 'total net sales' });
  });

  it('a zero is a value, and is served', async () => {
    const outcome = await ask({ columns: ['SV_TOTAL_NET_SALES'], rows: [{ SV_TOTAL_NET_SALES: 0 }], rowCount: 1, executionTimeMs: 1 });
    expect(outcome.kind).toBe('answered');
  });
});
