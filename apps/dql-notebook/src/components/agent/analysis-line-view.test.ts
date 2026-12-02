import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { themes } from '../../themes/notebook-theme';
import type * as ViewModule from './investigation-view';
import type * as ReportModule from './InvestigationReport';
import type * as PanelModule from './UnifiedAgentRunPanel';
import { analysisCheckedLine, analysisOf, runAnalysisOf } from './analysis-line-view';
import { isAdvancedAnalytics, setAdvancedAnalytics } from './advanced-analytics-mode';

let view: typeof ViewModule;
let reportModule: typeof ReportModule;
let panel: typeof PanelModule;

beforeAll(async () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost', pathname: '/' } });
  view = await import('./investigation-view');
  reportModule = await import('./InvestigationReport');
  panel = await import('./UnifiedAgentRunPanel');
});

const t = Object.values(themes)[0]!;

const investigation = {
  version: 1,
  question: 'Why did revenue fall in August 2025?',
  status: 'answered',
  frame: {
    reading: 'Revenue in August 2025.', lane: 'governed', windowBasis: 'source_run', metric: { ref: 'metric:orders.revenue', label: 'Revenue' },
    windows: { current: { label: 'August 2025' }, prior: { label: 'July 2025' }, yearAgo: { label: 'August 2024' }, yearAgoPrior: { label: 'July 2024' } },
  },
  headline: {
    text: 'Revenue fell 150.00 (15.0%) in August 2025 compared with July 2025: 850.00 against 1000.00.',
    metric: { ref: 'metric:orders.revenue', label: 'Revenue' },
    current: { value: '850', formatted: '850.00' }, prior: { value: '1000', formatted: '1000.00' }, delta: { value: '-150', formatted: '-150.00' }, pct: '-15.0',
    verdict: 'change', queryIds: ['q1'],
  },
  drivers: [{
    path: [{ dimension: { ref: 'dimension:orders.category', label: 'Category' }, member: { value: 'beverage', label: 'beverage' } }],
    current: { value: '150', formatted: '150.00' }, prior: { value: '300', formatted: '300.00' }, delta: { value: '-150', formatted: '-150.00' },
    share: '1', excess: '0.7', status: 'both', role: 'driver', verdict: 'supported', factIds: ['f-driver-1'], queryIds: ['q2'],
  }],
  ruledOut: [], inconclusive: [], notInvestigated: [], caveats: [],
  confidence: { level: 'high', reasons: [] },
  queries: [{ id: 'q1', purpose: 'headline', label: 'Revenue by month', programId: 'headline', outcome: 'answered', tier: 'semantic', trust: 'governed' }],
  text: 'Revenue fell 150.00 (15.0%) in August 2025 compared with July 2025.',
};

const analysis = {
  version: 1,
  line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' },
  trust: 'governed',
  checks: [
    { id: 'adds_up', passed: true, required: true, text: 'Parts add up to the change exactly (1 breakdown).' },
    { id: 'periods_complete', passed: true, required: true, text: 'August 2025 is complete.' },
    { id: 'year_earlier', passed: true, required: false, text: 'The same periods a year earlier moved +0.0%.' },
  ],
};

describe('what an answer proves, as the page reads it', () => {
  it('reads the server\'s line with the canonical words, and nothing from an answer without one', () => {
    expect(analysisOf({ kind: 'investigation', investigation, analysis })).toMatchObject({
      line: { id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' },
      trust: 'governed',
    });
    expect(analysisOf({ kind: 'investigation', investigation })).toBeUndefined();
    expect(analysisOf({ result: { rows: [] } })).toBeUndefined();
    expect(runAnalysisOf({ artifacts: [{ payload: {} }, { payload: { analysis } }] })?.line?.id).toBe('exact_breakdown');
  });

  it('shows no line for an id outside the contract, and the canonical words whatever the payload says', () => {
    expect(analysisOf({ analysis: { ...analysis, line: { id: 'certified_breakdown', words: 'Certified breakdown', sentence: 'Proven.' } } })?.line).toBeUndefined();
    expect(analysisOf({ analysis: { ...analysis, line: { id: 'exact_breakdown', words: 'Proven cause', sentence: 'EMEA caused it.' } } })?.line)
      .toEqual({ id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' });
  });

  it('lists what was checked in one line', () => {
    expect(analysisCheckedLine(analysisOf({ analysis })!)).toBe('Checked: Parts add up to the change exactly (1 breakdown) · August 2025 is complete · The same periods a year earlier moved +0.0%.');
  });

  it('is off until the launch check says the switch is on', () => {
    expect(isAdvancedAnalytics()).toBe(false);
    setAdvancedAnalytics(true);
    expect(isAdvancedAnalytics()).toBe(true);
    setAdvancedAnalytics(false);
  });
});

describe('the investigation report with and without the second line', () => {
  it('without one (every laptop) renders exactly as before: review required, "where the change came from"', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const before = renderToStaticMarkup(createElement(reportModule.InvestigationReport, { report, t, themeMode: 'light' }));
    const withUndefined = renderToStaticMarkup(createElement(reportModule.InvestigationReport, { report, t, themeMode: 'light', analysis: undefined }));
    expect(withUndefined).toBe(before);
    expect(before).toContain('Review required');
    expect(before).toContain('Where the change came from');
    expect(before).not.toContain('Exact breakdown');
    expect(before).not.toContain('This shows where the change is');
  });

  it('with one shows the line, its fixed sentence and what was checked', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const html = renderToStaticMarkup(createElement(reportModule.InvestigationReport, { report, t, themeMode: 'light', analysis: analysisOf({ analysis }) }));
    expect(html).toContain('Exact breakdown');
    expect(html).toContain('This shows where the change is, not what caused it.');
    expect(html).toContain('Checked: Parts add up to the change exactly');
    expect(html).toContain('Where the change is');
    expect(html).not.toContain('Review required');
    // Under an answer that already ends with the fixed sentence, the report does not repeat it.
    const under = renderToStaticMarkup(createElement(reportModule.InvestigationReport, {
      report, t, themeMode: 'light', analysis: analysisOf({ analysis }), answerText: 'Revenue fell 150.00.\n\nThis shows where the change is, not what caused it.',
    }));
    expect(under).toContain('Exact breakdown');
    expect(under).toContain('Checked: Parts add up to the change exactly');
    expect(under).not.toContain('This shows where the change is');
  });

  it('makes "spread out, no segment stands out" a result of its own', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation: { ...investigation, drivers: [] } })!;
    const html = renderToStaticMarkup(createElement(reportModule.InvestigationReport, {
      report, t, themeMode: 'light',
      analysis: analysisOf({ analysis: { ...analysis, spreadOut: { dimensions: ['Category', 'Location'], text: 'The change is spread out: no segment stands out.' } } }),
    }));
    expect(html).toContain('The change is spread out: no segment stands out.');
    expect(html).toContain('Each part moved in line with its size, by Category, Location.');
  });

  it('keeps a month\'s capital when it says why there is no line', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const html = renderToStaticMarkup(createElement(reportModule.InvestigationReport, {
      report, t, themeMode: 'light',
      analysis: analysisOf({ analysis: { version: 1, trust: 'governed', checks: [], withheld: 'August 2025 and July 2025 cannot be compared exactly.' } }),
    }));
    expect(html).toContain('Not an exact breakdown. August 2025 and July 2025 cannot be compared exactly.');
  });

  it('says why there is no line when a check failed', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const html = renderToStaticMarkup(createElement(reportModule.InvestigationReport, {
      report, t, themeMode: 'light',
      analysis: analysisOf({ analysis: { version: 1, trust: 'governed', checks: [], withheld: 'By Category, the parts do not add up to the change exactly.' } }),
    }));
    expect(html).toContain('Not an exact breakdown. By Category, the parts do not add up to the change exactly.');
    expect(html).not.toContain('This shows where the change is');
  });

  it('describes a governed breakdown as From Metrics, and an investigation without a line as before', () => {
    const governed = { kind: 'investigation', investigation, analysis };
    expect(panel.askArtifactMeta({ id: 'r', kind: 'research_run', title: 'Investigation of revenue', trustState: 'governed', payload: governed } as never, governed)).toBe('Research · From Metrics');
    const aiWritten = { kind: 'investigation', investigation, analysis: { ...analysis, trust: 'ai_generated' } };
    expect(panel.askArtifactMeta({ id: 'r', kind: 'research_run', title: 'Investigation of revenue', trustState: 'review_required', payload: aiWritten } as never, aiWritten)).toBe('Research · AI-generated');
    const plain = { kind: 'investigation', investigation };
    expect(panel.askArtifactMeta({ id: 'r', kind: 'research_run', title: 'Investigation of revenue', trustState: 'review_required', payload: plain } as never, plain)).toBe('Research · review required');
  });
});

describe('what the benchmark and Phase 0 found, on the page (the app for Snowflake only)', () => {
  it('shows offsetting movers and a paradox as findings of their own', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const html = renderToStaticMarkup(createElement(reportModule.InvestigationReport, {
      report, t, themeMode: 'light',
      analysis: analysisOf({ analysis: {
        ...analysis,
        offsetting: [{ dimension: 'Channel', rising: 'Online', falling: 'Store', text: 'By Channel, Online rose 200.00 and Store fell 160.00; they offset each other, so Revenue moved 40.00 in all.' }],
        paradox: { dimension: 'Category', text: "By Category, every member's own price per unit rose, yet the total fell: the mix shifted toward members with lower price per unit (Simpson's paradox)." },
      } }),
    }));
    expect(html).toContain('Online rose 200.00 and Store fell 160.00; they offset each other');
    expect(html).toContain('Simpson&#x27;s paradox');
  });

  it('leads with periods that cannot be compared, and lists no segment', () => {
    const report = view.investigationReportOf({ kind: 'investigation', investigation })!;
    const html = renderToStaticMarkup(createElement(reportModule.InvestigationReport, {
      report, t, themeMode: 'light',
      analysis: analysisOf({ analysis: { ...analysis, line: undefined, withheld: 'August 2025 and July 2025 cannot be compared exactly.', periodsIncomplete: { text: 'August 2025 and July 2025 cannot be compared as they are. August 2025 has data on 26% of its days.' } } }),
      runId: 'run-1',
    }));
    expect(html).not.toContain('breakdown-trust-actions');
    expect(html).toContain('August 2025 and July 2025 cannot be compared as they are.');
    // Said once: no "Not an exact breakdown" repeat, and nothing to approve or sign.
    expect(html).not.toContain('Not an exact breakdown');
    expect(html).not.toContain('Where the change is');
    expect(html).not.toContain('beverage');
  });

  it('reads none of it from an answer that carries none', () => {
    expect(analysisOf({ analysis })).toMatchObject({ offsetting: [] });
    expect(analysisOf({ analysis })?.paradox).toBeUndefined();
    expect(analysisOf({ analysis })?.periodsIncomplete).toBeUndefined();
  });
});

describe('a forecast, an "unusual" check and "since when", as the page reads them (Phase 2)', () => {
  const forecast = {
    analysis: {
      version: 1, program: 'forecast', trust: 'governed', grain: 'month', metric: { ref: 'metric:orders.revenue', label: 'Revenue' },
      line: { id: 'forecast_backtested', words: 'anything', sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.' },
      checks: [{ id: 'backtest', passed: true, required: false, text: 'Tested from 10 origins' }],
      forecast: { level: 0.8, horizon: 1, method: { id: 'holt_winters_additive', label: 'Holt-Winters (additive)' }, points: [] },
      trackRecord: { scored: 6, held: 5, text: 'Track record: the actual value fell inside the forecast range in 5 of the last 6 months forecast here.' },
      recipe: { state: 'approved', grain: 'month', horizon: 1, method: 'holt_winters_additive', methodLabel: 'Holt-Winters (additive)', by: 'DATA_LEAD', at: '2026-12-03T10:00:00.000Z' },
    },
  };

  it('reads the program, the forecast a recipe would cover, the track record and the approved recipe', () => {
    const view = analysisOf(forecast)!;
    expect(view.program).toBe('forecast');
    expect(view.line).toMatchObject({ id: 'forecast_backtested', words: 'Forecast, backtested' });
    expect(view.forecast).toEqual({ grain: 'month', horizon: 1, method: 'holt_winters_additive', methodLabel: 'Holt-Winters (additive)', level: 0.8 });
    expect(view.trackRecord).toMatchObject({ scored: 6, held: 5 });
    expect(view.forecastRecipe).toMatchObject({ state: 'approved', by: 'DATA_LEAD' });
    // A forecast recipe is not a breakdown recipe.
    expect(view.recipe).toBeUndefined();
  });

  it('a forecast or a check against history is never Certified, whatever the payload says (D4)', () => {
    expect(analysisOf({ analysis: { ...forecast.analysis, trust: 'certified' } })!.trust).toBe('ai_generated');
    expect(analysisOf({ analysis: { version: 1, program: 'unusual', trust: 'certified', checks: [], line: { id: 'unusual_vs_history', sentence: 'The expected range is 1 to 2 (a 99% range).' } } })!.trust).toBe('ai_generated');
    // A breakdown keeps its own rule (Certified only when the server says so).
    expect(analysisOf({ analysis: { version: 1, trust: 'certified', checks: [] } })!.trust).toBe('certified');
  });

  it('an "unusual" line shows the computed sentence; a refused forecast offers nothing to approve', () => {
    const unusual = analysisOf({ analysis: { version: 1, program: 'unusual', trust: 'governed', checks: [], line: { id: 'unusual_vs_history', sentence: 'The expected range is 1 to 2 (a 99% range); a range built this way held for 40 of 41 earlier periods checked.' } } })!;
    expect(unusual.line).toMatchObject({ words: 'Unusual versus history', sentence: expect.stringMatching(/^The expected range is 1 to 2/) });
    const refused = analysisOf({ analysis: { ...forecast.analysis, refused: { reason: 'short_history', message: 'x' } } })!;
    expect(refused.forecast).toBeUndefined();
  });
});
