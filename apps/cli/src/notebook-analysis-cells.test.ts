import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';
import { ANALYSIS_CELL_FIELDS_PATH, ANALYSIS_CELL_RUN_PATH, describeAnalysisSource, runAnalysisCell, type AnalysisCellDeps } from './notebook-analysis-cells.js';

/**
 * THE NOTEBOOK'S BREAKDOWN AND FORECAST CELLS (advanced analytics, the ZLens
 * app for Snowflake only): who vouches for the numbers, the statements in
 * order exactly as executed, and the standard version with the switch off.
 * The SQL itself runs on a real DuckDB in notebook-analysis-cells.duckdb.test.ts.
 */

type Rows = Array<Record<string, unknown>>;

/** Canned rows for each statement a breakdown or forecast cell runs, by what the statement reads. */
function answerFor(sql: string): { columns: string[]; rows: Rows } {
  if (/LIMIT 50\s*$/.test(sql)) return { columns: ['order_date', 'region', 'amount'], rows: [{ order_date: '2026-11-03', region: 'EMEA', amount: 12.5 }, { order_date: '2026-11-04', region: 'AMER', amount: 20 }] };
  if (sql.includes('MIN(') && sql.includes('AS first_day')) return { columns: ['first_day', 'last_day', 'row_count'], rows: [{ first_day: '2023-12-01', last_day: '2026-12-02', row_count: 4000 }] };
  if (sql.includes('GROUP BY period')) {
    return {
      columns: ['period', 'value', 'row_count', 'days_with_data'],
      rows: [
        { period: 'comparison', value: 1000, row_count: 62, days_with_data: 31 },
        { period: 'current', value: 900, row_count: 60, days_with_data: 30 },
      ],
    };
  }
  if (sql.includes('AS member')) {
    return {
      columns: ['member', 'current_value', 'comparison_value'],
      rows: [{ member: 'EMEA', current_value: 300, comparison_value: 420 }, { member: 'AMER', current_value: 600, comparison_value: 580 }],
    };
  }
  if (sql.includes('AS period')) return { columns: ['period', 'value'], rows: [{ period: '2026-11-01', value: 1 }] };
  return { columns: ['n'], rows: [{ n: 1 }] };
}

function fakeDeps(overrides: Partial<AnalysisCellDeps> = {}): AnalysisCellDeps & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    driver: 'duckdb',
    today: () => new Date('2026-12-03T12:00:00Z'),
    semanticLayer: () => undefined,
    tableMapping: async () => undefined,
    compileCell: async (cell) => {
      const block = /^@block\("([^"]+)"\)$/.exec(cell.content.trim());
      if (block?.[1] === 'Revenue by day') return { sql: 'SELECT order_date, region, amount FROM orders', block: { name: 'Revenue by day', status: 'certified' } };
      if (block?.[1] === 'Draft revenue') return { sql: 'SELECT 1', block: { name: 'Draft revenue', status: 'draft' } };
      if (block) return { refused: `Block reference "${block[1]}" could not be resolved.` };
      return { sql: cell.content };
    },
    runStatement: async (sql) => {
      ran.push(sql);
      const { columns, rows } = answerFor(sql);
      return { executedSql: sql, columns, rows, rowCount: rows.length };
    },
    ...overrides,
  };
}

const breakdownConfig = (source: Record<string, unknown>) => ({
  version: 1, source, measure: { kind: 'sum', column: 'amount' }, timeField: 'order_date', grain: 'month', period: 'latest', comparison: 'previous_period', dimensions: ['region'],
});
const sourceCell = { name: 'orders_q', type: 'sql', content: 'SELECT order_date, region, amount FROM orders' };

describe('who vouches for a cell\'s numbers (never Certified in a notebook cell)', () => {
  it('a person\'s own SQL cell: "From your SQL", and the statements run in order, exactly as executed', async () => {
    const deps = fakeDeps();
    const answer = await runAnalysisCell(deps, { kind: 'breakdown', sourceCell, config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) });
    expect(answer.status).toBe(200);
    const run = (answer.body as { run: any }).run;
    expect(run.trust).toEqual({ id: 'own_sql', words: 'From your SQL' });
    expect(run.source).toEqual({ kind: 'cell', label: 'the cell orders_q' });
    expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'totals', 'segments-1']);
    expect(run.statements.map((statement: { sql: string }) => statement.sql)).toEqual(deps.ran);
    for (const sql of deps.ran) expect(sql.startsWith('WITH source AS (\n  SELECT order_date, region, amount FROM orders\n)')).toBe(true);
    expect(run.result.status).toBe('answered');
    expect(run.result.line).toMatchObject({ id: 'exact_breakdown' });
    expect(run.result.periods.current.label).toBe('November 2026');
    expect(JSON.stringify(run)).not.toMatch(/"Certified"|Certified ·/);
  });

  it('SQL the AI wrote: AI-generated', async () => {
    const answer = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', sourceCell: { ...sourceCell, aiWritten: true }, config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) });
    expect((answer.body as { run: any }).run.trust).toEqual({ id: 'ai_generated', words: 'AI-generated' });
  });

  it('a certified saved query: From Metrics, with why a notebook breakdown is not Certified', async () => {
    const answer = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', config: breakdownConfig({ kind: 'saved_query', name: 'Revenue by day' }) });
    const run = (answer.body as { run: any }).run;
    expect(run.trust).toEqual({ id: 'governed', words: 'From Metrics' });
    expect(run.source.label).toBe('the saved query Revenue by day');
    expect(run.notes.join(' ')).toContain('A breakdown in a notebook is not Certified');
  });

  it('a cell above that reads a certified saved query is From Metrics too', async () => {
    const answer = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', sourceCell: { name: 'rev', type: 'dql', content: '@block("Revenue by day")' }, config: breakdownConfig({ kind: 'cell', cellName: 'rev' }) });
    expect((answer.body as { run: any }).run.trust.words).toBe('From Metrics');
  });

  it('refuses a saved query that is not certified, a cell that reads another cell, and a cell that is gone', async () => {
    const draft = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', config: breakdownConfig({ kind: 'saved_query', name: 'Draft revenue' }) });
    expect(draft).toMatchObject({ status: 422, body: { code: 'ANALYSIS_SOURCE_REFUSED', error: 'Draft revenue is not certified (it is draft), so it cannot be a source here. Run it in a cell and choose that cell instead.' } });
    const reads = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', sourceCell: { ...sourceCell, content: 'SELECT * FROM {{other}}' }, config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) });
    expect((reads.body as { error: string }).error).toContain('reads another cell');
    const gone = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) });
    expect((gone.body as { error: string }).error).toContain('is not above this one any more');
  });

  it('a forecast is never Certified; a refused one is Not in this data', async () => {
    const config = { version: 1, source: { kind: 'saved_query', name: 'Revenue by day' }, measure: { kind: 'sum', column: 'amount' }, timeField: 'order_date', grain: 'month', horizon: 1, level: 0.8 };
    const answer = await runAnalysisCell(fakeDeps(), { kind: 'forecast', config });
    const run = (answer.body as { run: any }).run;
    expect(run.result.status).toBe('refused');
    expect(run.trust).toEqual({ id: 'not_in_this_data', words: 'Not in this data' });
    // Where the data ends first, then the series read back from there (G2).
    expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'series']);
    expect(run.notes.join(' ')).toBe('A forecast has no report to check against, so its range is checked against past periods instead.');
    expect(JSON.stringify(run)).not.toMatch(/certified/i);
  });
});

describe('a forecast cell reads its history back from where the data ends (G2)', () => {
  /** Daily orders from 1 May 2024 to 29 Jun 2025, newest first, with a weekly pattern. */
  const dailyRows = (from: string): Rows => {
    const rows: Rows = [];
    for (let at = Date.parse('2025-06-29T00:00:00Z'); at >= Math.max(Date.parse('2024-05-01T00:00:00Z'), Date.parse(`${from}T00:00:00Z`)); at -= 86_400_000) {
      const date = new Date(at);
      rows.push({ period: date.toISOString().slice(0, 10), value: 30 + 3 * date.getUTCDay() + ((date.getUTCDate() * 7) % 5) });
    }
    return rows;
  };
  const endedDeps = (lastDay: string | null) => fakeDeps({
    today: () => new Date('2026-12-12T12:00:00Z'),
    runStatement: async (sql) => {
      if (sql.includes('AS first_day')) {
        const rows = [{ first_day: lastDay ? '2024-05-01' : null, last_day: lastDay, row_count: lastDay ? 425 : 0 }];
        return { executedSql: sql, columns: ['first_day', 'last_day', 'row_count'], rows, rowCount: 1 };
      }
      const from = /CAST\('(\d{4}-\d{2}-\d{2})' AS DATE\)/.exec(sql)?.[1] ?? '2026-12-12';
      const rows = dailyRows(from);
      return { executedSql: sql, columns: ['period', 'value'], rows, rowCount: rows.length };
    },
  });
  const forecastConfig = { version: 1, source: { kind: 'cell', cellName: 'orders_q' }, measure: { kind: 'count' }, timeField: 'order_date', grain: 'day', horizon: 7, level: 0.8 };

  it('data that ended on 29 Jun 2025 is forecast from 30 Jun 2025, a year and a half before today', async () => {
    const deps = endedDeps('2025-06-29');
    const answer = await runAnalysisCell(deps, { kind: 'forecast', sourceCell, config: forecastConfig });
    expect(answer.status).toBe(200);
    const run = (answer.body as { run: any }).run;
    expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'series']);
    // 400 days back from 30 Jun 2025, never from today (it was `>= 2025-11-07` counted back from today).
    expect(run.statements[1].sql).toContain(`WHERE CAST("order_date" AS DATE) >= CAST('2024-05-26' AS DATE)`);
    expect(run.result.status).toBe('answered');
    expect(run.result.history.at(-1).period).toBe('2025-06-29');
    expect(run.result.points[0].period).toBe('2025-06-30');
    expect(run.result.points).toHaveLength(7);
    expect(run.result.droppedPartial).toBeUndefined();
    expect(run.notes[0]).toBe('The data runs through 29 Jun 2025, so the history ends there and the forecast starts after it.');
    expect(run.trust.words).toBe('From your SQL');
  });

  it('a source with no dated rows says so, with no figure', async () => {
    const answer = await runAnalysisCell(endedDeps(null), { kind: 'forecast', sourceCell, config: { ...forecastConfig, filters: [{ field: 'channel', op: 'eq', values: ['online'] }] } });
    const run = (answer.body as { run: any }).run;
    expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage']);
    expect(run.trust).toEqual({ id: 'not_in_this_data', words: 'Not in this data' });
    expect(run.result).toMatchObject({ status: 'refused', reason: 'no_history' });
    expect(run.result.message).toBe('The source has no rows with a order date where channel is online (values are matched exactly, capitals included), so there is no history to forecast from.');
  });

  it('a metric that does not add up (a distinct count) forecasts from its one value column, not from parts it never returned', async () => {
    const composed: Array<Record<string, unknown>> = [];
    const layer = {
      getMetric: (name: string) => (name === 'orders' ? { name: 'orders', label: 'Orders', type: 'count_distinct' } : undefined),
      composeQuery: (input: Record<string, unknown>) => {
        composed.push(input);
        return { sql: 'SELECT order_date_day, orders FROM sales_orders', joins: [], strategy: 'single_model' };
      },
    };
    const deps = { ...endedDeps('2025-06-29'), semanticLayer: () => layer as never };
    const answer = await runAnalysisCell(deps, {
      kind: 'forecast',
      config: { version: 1, source: { kind: 'metric', name: 'orders' }, timeField: 'order_date', grain: 'day', horizon: 7, level: 0.8, filters: [{ field: 'channel', op: 'eq', values: ['Online'] }] },
    });
    expect(answer.status).toBe(200);
    const run = (answer.body as { run: any }).run;
    expect(composed[0]).toMatchObject({ metrics: ['orders'], filters: [{ dimension: 'channel', operator: 'eq', values: ['Online'] }] });
    expect(run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'series']);
    expect(run.statements[1].rowCount).toBe(400);
    expect(run.result.status).toBe('answered');
    expect(run.result.history).toHaveLength(400);
    expect(run.result.points).toHaveLength(7);
    expect(run.trust.words).toBe('From Metrics');
    // Not additive: a day the metric has no row for is refused, never read as zero.
    const gapDeps = fakeDeps({
      ...deps,
      runStatement: async (sql) => {
        const full = await deps.runStatement(sql);
        if (sql.includes('AS first_day')) return full;
        const rows = full.rows.filter((row) => row.period !== '2025-06-10');
        return { ...full, rows, rowCount: rows.length };
      },
    });
    const gap = await runAnalysisCell(gapDeps, { kind: 'forecast', config: { version: 1, source: { kind: 'metric', name: 'orders' }, timeField: 'order_date', grain: 'day', horizon: 7, level: 0.8 } });
    const gapRun = (gap.body as { run: any }).run;
    expect(gapRun.result.status).toBe('refused');
    expect(gapRun.result.message).not.toContain('no values');
  });

  it('takes a filter: every statement keeps only those rows, and the result says so', async () => {
    const deps = endedDeps('2025-06-29');
    const answer = await runAnalysisCell(deps, { kind: 'forecast', sourceCell, config: { ...forecastConfig, filters: [{ field: 'channel', op: 'eq', values: ['Online'] }] } });
    const run = (answer.body as { run: any }).run;
    expect(run.statements).toHaveLength(2);
    for (const statement of run.statements) expect(statement.sql).toContain(`"channel" = 'Online'`);
    expect(run.notes).toContain('Only the rows where channel is Online.');
    expect(run.result.status).toBe('answered');
  });
});

describe('a cell that cannot run says why', () => {
  it('names what it still needs', async () => {
    const answer = await runAnalysisCell(fakeDeps(), { kind: 'breakdown', config: { version: 1, grain: 'month' } });
    expect(answer).toMatchObject({ status: 422, body: { code: 'ANALYSIS_CELL_INCOMPLETE', error: 'Choose where the numbers come from. Choose the date field. Choose at least one field to split the change by.' } });
  });

  it('a statement that fails stops the cell and keeps every statement so far, as executed', async () => {
    const deps = fakeDeps();
    const failing = fakeDeps({
      runStatement: async (sql) => {
        if (sql.includes('GROUP BY period')) throw new Error('Binder Error: column "amount" not found');
        return deps.runStatement(sql);
      },
    });
    const answer = await runAnalysisCell(failing, { kind: 'breakdown', sourceCell, config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) });
    expect(answer.status).toBe(422);
    const body = answer.body as { code: string; error: string; details: { statements: Array<{ id: string; sql: string; error?: string }> } };
    expect(body.code).toBe('ANALYSIS_STATEMENT_FAILED');
    expect(body.error).toBe('The two period totals, and the same periods a year earlier did not run: Binder Error: column "amount" not found');
    expect(body.details.statements.map((statement) => statement.id)).toEqual(['coverage', 'totals']);
    expect(body.details.statements[1]!.sql).toContain('GROUP BY period');
  });

  it('names a source\'s fields: dates, numbers and the rest', async () => {
    const answer = await describeAnalysisSource(fakeDeps(), { source: { kind: 'cell', cellName: 'orders_q' }, sourceCell });
    expect(answer.body).toMatchObject({
      ok: true,
      trust: { words: 'From your SQL' },
      fields: [{ name: 'order_date', kind: 'time' }, { name: 'region', kind: 'text' }, { name: 'amount', kind: 'number' }],
    });
  });
});

// ---------------------------------------------------------------------------
// The server: with the switch off nothing changes; with it on, start and poll.

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function serve(advancedAnalytics: boolean, delayMs = 0): Promise<{ base: string; ran: string[] }> {
  const projectRoot = mkdtempSync(join(tmpdir(), `zlens-analysis-cells-${advancedAnalytics ? 'on' : 'off'}-`));
  roots.push(projectRoot);
  writeFileSync(join(projectRoot, 'dql.config.json'), JSON.stringify({ project: 'ac', connections: { default: { driver: 'sqlite', filepath: 'main.sqlite' } } }));
  const ran: string[] = [];
  const executor = {
    executeQuery: async (sql: string) => {
      ran.push(sql);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const { columns, rows } = answerFor(sql);
      return { columns: columns.map((name) => ({ name, type: 'VARCHAR' })), rows, rowCount: rows.length, executionTime: 1 };
    },
  } as unknown as QueryExecutor;
  const port = await startLocalServer({
    rootDir: projectRoot, projectRoot, executor, preferredPort: 0, host: '127.0.0.1',
    advancedAnalytics,
    captureServer: (created) => { servers.push(created); },
  });
  return { base: `http://127.0.0.1:${port}`, ran };
}

const post = async (base: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, body: json, text };
};

describe('with the switch off (every laptop) the notebook works exactly as before', () => {
  it('the two routes do not exist, and no statement runs', async () => {
    const off = await serve(false);
    const run = await post(off.base, ANALYSIS_CELL_RUN_PATH, { kind: 'breakdown', sourceCell, config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) });
    const fields = await post(off.base, ANALYSIS_CELL_FIELDS_PATH, { source: { kind: 'cell', cellName: 'orders_q' }, sourceCell });
    for (const answer of [run, fields]) {
      expect(answer.status).not.toBe(200);
      expect(answer.body?.run).toBeUndefined();
      expect(answer.body?.fields).toBeUndefined();
    }
    expect(off.ran.some((sql) => sql.includes('WITH source AS ('))).toBe(false);
    const launch = await (await fetch(`${off.base}/api/onboarding/launch`)).json() as Record<string, unknown>;
    expect(launch).not.toHaveProperty('advancedAnalytics');
  });

  it('a SQL cell runs the same with the switch off and on', async () => {
    const off = await serve(false);
    const on = await serve(true);
    const cell = { id: 'c1', type: 'sql', source: 'SELECT 1 AS n' };
    const [a, b] = await Promise.all([post(off.base, '/api/notebook/execute', { cell }), post(on.base, '/api/notebook/execute', { cell })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(a.status);
    expect(b.body.result.rows).toEqual(a.body.result.rows);
    expect(b.body.result.columns).toEqual(a.body.result.columns);
    expect(b.body.compiledSql).toBe(a.body.compiledSql);
    expect(Object.keys(b.body).sort()).toEqual(Object.keys(a.body).sort());
  });
});

describe('with the switch on (the app for Snowflake), a cell runs through start and poll', () => {
  it('answers a slow run as a long request the page polls, then the run itself', async () => {
    const on = await serve(true, 150);
    const first = await post(on.base, ANALYSIS_CELL_RUN_PATH, { kind: 'breakdown', sourceCell, config: breakdownConfig({ kind: 'cell', cellName: 'orders_q' }) }, { Prefer: 'respond-async, wait=0' });
    expect(first.status).toBe(202);
    const id = first.body.longRequest.id as string;
    let answer: { status: number; body: any } = { status: 202, body: undefined };
    for (let attempt = 0; attempt < 20 && answer.status === 202; attempt += 1) {
      const response = await fetch(`${on.base}/api/long-requests/${encodeURIComponent(id)}`, { headers: { Prefer: 'wait=5' } });
      answer = { status: response.status, body: await response.json() };
    }
    expect(answer.status).toBe(200);
    expect(answer.body.run.trust.words).toBe('From your SQL');
    expect(answer.body.run.statements.map((statement: { id: string }) => statement.id)).toEqual(['coverage', 'totals', 'segments-1']);
    // Each statement as the connector received it.
    for (const statement of answer.body.run.statements) expect(on.ran).toContain(statement.sql);
  });
});
