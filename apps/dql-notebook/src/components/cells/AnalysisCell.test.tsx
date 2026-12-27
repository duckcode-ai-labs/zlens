import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { diffNotebook } from '@zlens/core/format';
import type { ForecastTileAnswered } from '@zlens/core/apps/forecast-tile';
import { themes } from '../../themes/notebook-theme';
import type { AnalysisCellRun, Cell } from '../../store/types';
import { makeCell } from '../../store/NotebookStore';
import { parseDqlNotebook, serializeDqlNotebook } from '../../utils/parse-workbook';
import { setAdvancedAnalytics } from '../agent/advanced-analytics-mode';
import { addCellPalette } from '../notebook/AddCellBar';
import { AnalysisCell, AnalysisRunView } from './AnalysisCell';
import { analysisCellProblems, analysisFilter, filterValuesFromText, metricChoiceLabels, sourceCellPayload, sourceCellsAbove, sourceFromKey, sourceKey } from './analysis-cell-view';

const text = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const t = themes.obsidian ?? Object.values(themes)[0]!;

afterEach(() => setAdvancedAnalytics(false));

const statements: AnalysisCellRun['statements'] = [
  { id: 'coverage', purpose: 'coverage', title: 'The days the source covers', sql: 'WITH source AS (\n  SELECT * FROM orders\n)\nSELECT MIN(CAST("order_date" AS DATE)) AS first_day', columns: ['first_day', 'last_day', 'row_count'], rows: [{ first_day: '2023-12-01', last_day: '2026-12-02', row_count: 6600 }], rowCount: 1, cut: false, durationMs: 4 },
  { id: 'totals', purpose: 'totals', title: 'The two period totals', sql: 'WITH source AS (\n  SELECT * FROM orders\n),\nperiods AS (...)\nSELECT period, SUM(measure_value) AS value', columns: ['period', 'value'], rows: [{ period: 'comparison', value: 1000 }, { period: 'current', value: 900 }], rowCount: 2, cut: false, durationMs: 5 },
  { id: 'segments-1', purpose: 'segments', title: 'Each region in the two periods', dimension: 'region', sql: 'WITH source AS (...) SELECT * FROM segments LIMIT 501', columns: ['member', 'current_value', 'comparison_value'], rows: [{ member: 'EMEA', current_value: 300, comparison_value: 420 }], rowCount: 1, cut: false, durationMs: 6 },
];

const breakdownRun: AnalysisCellRun = {
  version: 1,
  kind: 'breakdown',
  trust: { id: 'own_sql', words: 'From your SQL' },
  source: { kind: 'cell', label: 'the cell orders_q' },
  result: {
    version: 1, kind: 'breakdown', status: 'answered',
    measure: { label: 'Amount', kind: 'sum' },
    periods: { grain: 'month', comparisonKind: 'previous_period', current: { start: '2026-11-01', end: '2026-12-01', label: 'November 2026' }, comparison: { start: '2026-10-01', end: '2026-11-01', label: 'October 2026' } },
    headline: { current: '900', prior: '1000', delta: '-100', percentDelta: '-10' },
    dimensions: [{ field: 'region', label: 'Region', statementId: 'segments-1', cut: false, addsUp: true, segments: [{ label: 'EMEA', current: '300', prior: '420', delta: '-120', share: '1.2', role: 'driver', status: 'both' }] }],
    line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' },
    checks: [{ id: 'adds_up', passed: true, required: true, text: 'Parts add up to both period totals exactly (1 breakdown).' }],
    summary: ['Amount fell 100 (10%) from October 2026 to November 2026, from 1,000 to 900.', 'By region, EMEA accounts for 120 of the fall (120%).'],
  },
  statements,
  notes: [],
  ranAt: '2026-12-03T18:00:00.000Z',
};

const forecastResult: ForecastTileAnswered = {
  version: 1, status: 'answered',
  measure: { field: 'amount', label: 'Amount' },
  grain: 'month',
  history: [
    { period: '2026-09-01', label: 'September 2026', value: 12829 },
    { period: '2026-10-01', label: 'October 2026', value: 13245 },
    { period: '2026-11-01', label: 'November 2026', value: 9186 },
  ],
  checks: [{ id: 'backtest', status: 'passed', reason: '21 origins tested' }],
  line: { id: 'forecast_backtested', words: 'Forecast, backtested', sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.' },
  level: 0.8, horizon: 1,
  points: [{ period: '2026-12-01', label: 'December 2026', step: 1, value: 12749.87, low: 11306.47, high: 14193.27, rounded: { value: 13000, low: 11000, high: 14000, step: 1000 } }],
  method: { id: 'holt_winters_additive', label: 'Holt-Winters smoothing (additive season)' },
  baseline: { id: 'seasonal_naive', label: 'the same period last season' },
  backtest: { origins: 21, tested: 45, held: 38, methodErrorPct: 7.8, baselineErrorPct: 11.1 },
};

describe('breakdown and forecast cells with the switch off (every laptop): nothing changes', () => {
  it('the add-cell bar offers exactly the cells it offered before', () => {
    expect(addCellPalette(false).map((entry) => entry.type)).toEqual(['block', 'ai_sql', 'dql', 'sql', 'import_data', 'markdown', 'param']);
    expect(addCellPalette(true).map((entry) => entry.type)).toEqual(['block', 'ai_sql', 'dql', 'sql', 'import_data', 'markdown', 'param', 'breakdown', 'forecast']);
  });

  it('a notebook that already holds one shows a plain "not available here" card and runs nothing', () => {
    const cell: Cell = { ...makeCell('breakdown'), name: 'where_revenue_fell' };
    const html = renderToStaticMarkup(<AnalysisCell cell={cell} cells={[cell]} index={0} themeMode="obsidian" onUpdate={() => undefined} />);
    expect(text(html)).toContain('Breakdown and forecast cells are not available here, so this cell does not run.');
    expect(html).toContain('data-testid="analysis-cell-unavailable"');
    expect(html).not.toContain('analysis-cell-run');
  });

  it('a notebook file keeps the cell\'s settings through a load and a save, and never stores its result', () => {
    const breakdown: Cell = {
      ...makeCell('breakdown'),
      id: 'b1',
      name: 'where',
      analysisConfig: { version: 1, source: { kind: 'cell', cellName: 'orders_q' }, measure: { kind: 'sum', column: 'amount' }, timeField: 'order_date', grain: 'month', period: 'latest', comparison: 'previous_period', dimensions: ['region'] },
      analysisRun: breakdownRun,
      status: 'success',
    };
    const sql: Cell = { ...makeCell('sql', 'SELECT * FROM orders'), id: 's1', name: 'orders_q' };
    const saved = serializeDqlNotebook('Revenue', [sql, breakdown]);
    expect(saved).toContain('"analysisConfig"');
    expect(saved).not.toContain('analysisRun');
    expect(saved).not.toContain('Exact breakdown');
    const loaded = parseDqlNotebook(saved);
    expect(loaded.cells[1]).toMatchObject({ id: 'b1', type: 'breakdown', analysisConfig: breakdown.analysisConfig });
    expect(loaded.cells[1]!.preservedFields).toBeUndefined();
    // A notebook with no analysis cell reads and writes exactly as before: no new key.
    const plain = serializeDqlNotebook('Plain', [sql]);
    expect(plain).not.toContain('analysisConfig');
    expect(parseDqlNotebook(plain).cells[0]).not.toHaveProperty('analysisConfig');
  });

  it('a forecast cell keeps its filter in the notebook file: "only the rows where channel is Online" (G2)', () => {
    expect(filterValuesFromText(' Online ')).toEqual(['Online']);
    expect(filterValuesFromText('EMEA, APAC,, EMEA ')).toEqual(['EMEA', 'APAC']);
    expect(analysisFilter('channel', false, ['Online'])).toEqual({ field: 'channel', op: 'eq', values: ['Online'] });
    expect(analysisFilter('region', true, ['EMEA', 'APAC'])).toEqual({ field: 'region', op: 'not_in', values: ['EMEA', 'APAC'] });
    const forecast: Cell = {
      ...makeCell('forecast'),
      id: 'f1',
      name: 'next',
      analysisConfig: { version: 1, source: { kind: 'metric', name: 'orders' }, timeField: 'order_date', grain: 'day', horizon: 7, level: 0.8, filters: [{ field: 'channel', op: 'eq', values: ['Online'] }] },
    };
    const loaded = parseDqlNotebook(serializeDqlNotebook('Orders', [forecast]));
    expect(loaded.cells[0]!.analysisConfig).toEqual(forecast.analysisConfig);
  });

  it('a change to the settings shows in version history like any other cell change', () => {
    const before = serializeDqlNotebook('Revenue', [{ ...makeCell('forecast'), id: 'f1', analysisConfig: { version: 1, grain: 'month', horizon: 1, level: 0.8 } }]);
    const after = serializeDqlNotebook('Revenue', [{ ...makeCell('forecast'), id: 'f1', analysisConfig: { version: 1, grain: 'month', horizon: 3, level: 0.8 } }]);
    const report = diffNotebook(before, after);
    expect(report.identical).toBe(false);
    expect(JSON.stringify(report.changes)).toContain('analysisConfig');
  });
});

describe('breakdown and forecast cells with the switch on (the app for Snowflake)', () => {
  it('offers the cells above, by name, and says what the cell still needs', () => {
    setAdvancedAnalytics(true);
    const sql: Cell = { ...makeCell('sql', 'SELECT * FROM orders'), id: 's1', name: 'orders_q' };
    const unnamed: Cell = { ...makeCell('sql', 'SELECT 1'), id: 's2' };
    const cell: Cell = { ...makeCell('breakdown'), id: 'b1' };
    const cells = [sql, unnamed, cell];
    expect(sourceCellsAbove(cells, 2).map((entry) => entry.name)).toEqual(['orders_q']);
    const html = renderToStaticMarkup(<AnalysisCell cell={cell} cells={cells} index={2} themeMode="obsidian" onUpdate={() => undefined} />);
    expect(html).toContain('data-testid="analysis-cell-settings"');
    expect(html).toContain('value="cell:orders_q"');
    expect(text(html)).toContain('Choose where the numbers come from.');
    expect(analysisCellProblems('forecast', cell.analysisConfig)).toEqual(['Choose where the numbers come from.', 'Choose the date field.']);
  });

  it('marks a cell the AI wrote, so its numbers read AI-generated', () => {
    const ai: Cell = { ...makeCell('sql', 'SELECT 1'), name: 'q', correctionProvenance: { version: 1, source: 'agent_run', question: 'revenue by month' } };
    expect(sourceCellPayload(ai)).toEqual({ name: 'q', type: 'sql', content: 'SELECT 1', aiWritten: true });
    expect(sourceCellPayload({ ...ai, correctionProvenance: undefined })).toEqual({ name: 'q', type: 'sql', content: 'SELECT 1' });
    expect(sourceFromKey(sourceKey({ kind: 'saved_query', name: 'Revenue: by day' }))).toEqual({ kind: 'saved_query', name: 'Revenue: by day' });
  });

  it('a breakdown shows both label lines, the sentences, the checks, the segments and every statement as it ran', () => {
    const html = renderToStaticMarkup(<AnalysisRunView run={breakdownRun} t={t} onCopyToCell={() => undefined} />);
    const words = text(html);
    expect(words).toContain('From your SQL · Exact breakdown');
    expect(words).toContain('By region, EMEA accounts for 120 of the fall (120%).');
    expect(words).toContain('This shows where the change is, not what caused it.');
    expect(words).toContain('SQL this ran (3 statements, in order)');
    expect(words).toContain('Copy to a new SQL cell');
    expect(html).toContain('data-testid="analysis-statement-totals"');
    expect(words).toContain('SELECT period, SUM(measure_value) AS value');
    expect(words).toContain('−120');
    expect(words).toContain('120%');
    expect(words).toContain('From the cell orders_q.');
  });

  it('a breakdown without the line says why, and names no cause', () => {
    const withheld = { ...breakdownRun, result: { ...breakdownRun.result, line: undefined, withheld: 'November 2026 and October 2026 cannot be compared exactly. November 2026 is still running (today is 20 Nov 2026).' } };
    const words = text(renderToStaticMarkup(<AnalysisRunView run={withheld} t={t} />));
    expect(words).toContain('No “Exact breakdown” line: November 2026 and October 2026 cannot be compared exactly.');
    expect(words).not.toContain('From your SQL · Exact breakdown');
    expect(words).not.toMatch(/because|due to|driven by/i);
  });

  it('a forecast shows its range in the sentence with the number, how often it held, and is never Certified', () => {
    const run: AnalysisCellRun = { ...breakdownRun, kind: 'forecast', trust: { id: 'governed', words: 'From Metrics' }, result: forecastResult as never, statements: [statements[0]!], notes: ['A forecast has no report to check against, so its range is checked against past periods instead.'] };
    const html = renderToStaticMarkup(<AnalysisRunView run={run} t={t} />);
    const words = text(html);
    expect(words).toContain('From Metrics · Forecast, backtested');
    expect(words).toContain('Amount in December 2026: about 13,000, most likely between 11,000 and 14,000 (an 80% range).');
    expect(words).toContain('In 38 of the last 45 forecasts tested, the actual value fell inside a range this wide.');
    expect(words).not.toMatch(/\bcertified\b/i);
    expect(html).toContain('<svg');
  });

  it('a refused forecast is Not in this data with the engine\'s reason, and no line', () => {
    const refused = { ...forecastResult, status: 'refused', reason: 'short_history', message: 'The history holds 10 months; this needs at least 12 points and 2 full seasons, 24 months.' };
    const run: AnalysisCellRun = { ...breakdownRun, kind: 'forecast', trust: { id: 'not_in_this_data', words: 'Not in this data' }, result: refused as never };
    const words = text(renderToStaticMarkup(<AnalysisRunView run={run} t={t} />));
    expect(words).toContain('Not in this data');
    expect(words).toContain('this needs at least 12 points');
    expect(words).not.toContain('Forecast, backtested');
  });
});

describe('the Metrics list names every metric apart (run 27, gap 5)', () => {
  // Two semantic views over copies of one model: "total net sales" was listed twice with no view name.
  const fromView = (view: string, name: string, label: string, cube: string) => ({
    name, label, cube, source: { provider: 'snowflake', objectType: 'metric', objectId: `"SAMPLE_DB"."ERP"."${view}".${name.toUpperCase()}`, objectName: name.toUpperCase() },
  });
  const metrics = [
    fromView('ERP_VIEW', 'total_net_sales', 'total net sales', 'erp_view_sales'),
    fromView('ERP_VIEW', 'orders', 'orders', 'erp_view_sales'),
    fromView('COPY_VIEW', 'copy_view_total_net_sales', 'total net sales', 'copy_view_sales'),
    fromView('COPY_VIEW', 'total_quota', 'total quota', 'copy_view_quota'),
  ];

  it('adds the semantic view to a label two metrics share, and keeps every metric', () => {
    const labels = metricChoiceLabels(metrics);
    expect([...labels.values()]).toEqual(['total net sales (ERP_VIEW)', 'orders', 'total net sales (COPY_VIEW)', 'total quota']);
    expect(labels.size).toBe(metrics.length);
    expect(new Set(labels.values()).size).toBe(metrics.length);
  });

  it('uses the model when no view is known, and the name when even that is shared', () => {
    const plain = [
      { name: 'revenue', label: 'Revenue', cube: 'orders' },
      { name: 'store_revenue', label: 'Revenue', cube: 'stores' },
      { name: 'margin', label: 'Margin', cube: 'orders' },
    ];
    expect([...metricChoiceLabels(plain).values()]).toEqual(['Revenue (orders)', 'Revenue (stores)', 'Margin']);
    const same = [{ name: 'net_a', label: 'Net', cube: 'sales' }, { name: 'net_b', label: 'Net', cube: 'sales' }];
    expect([...metricChoiceLabels(same).values()]).toEqual(['Net (sales) · net_a', 'Net (sales) · net_b']);
  });
});
