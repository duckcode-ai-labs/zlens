import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_LINES,
  ANALYSIS_LINE_ORDER,
  breakdownWordingAllowed,
  breakdownWordingProblems,
  isAnalysisLineId,
  resolveAnalysisLine,
} from './analysis-lines.js';
import { TRUST_LABELS, TRUST_LABEL_ORDER } from './labels.js';

describe('the second label line (advanced analytics contract, section 2)', () => {
  it('has exactly the five contract ids, with the contract words and sentences', () => {
    expect(ANALYSIS_LINE_ORDER).toEqual(['exact_breakdown', 'pattern_not_cause', 'unusual_vs_history', 'forecast_backtested', 'baseline_forecast']);
    expect(Object.keys(ANALYSIS_LINES).sort()).toEqual([...ANALYSIS_LINE_ORDER].sort());
    expect(ANALYSIS_LINES.exact_breakdown).toMatchObject({ words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' });
    expect(ANALYSIS_LINES.pattern_not_cause).toMatchObject({ words: 'Pattern, not proven cause', sentence: 'This is a pattern in the data, not proof that one causes the other.' });
    expect(ANALYSIS_LINES.unusual_vs_history.words).toBe('Unusual versus history');
    expect(ANALYSIS_LINES.unusual_vs_history.sentence).toBeUndefined();
    expect(ANALYSIS_LINES.forecast_backtested).toMatchObject({
      words: 'Forecast, backtested',
      sentence: 'Assumes recent patterns continue. It does not know about plans, prices or events that are not in the data.',
    });
    expect(ANALYSIS_LINES.baseline_forecast).toMatchObject({ words: 'Baseline forecast only', sentence: 'No model did better than "same period last season" in the test.' });
  });

  it('leaves the trust labels as they are', () => {
    expect(TRUST_LABEL_ORDER).toEqual(['certified', 'governed', 'reviewed', 'ai_generated', 'insufficient_context', 'conflict']);
    expect(Object.keys(TRUST_LABELS)).toHaveLength(6);
  });

  it('lets only a breakdown be certified: a forecast never carries the word Certified', () => {
    expect(ANALYSIS_LINE_ORDER.filter((id) => ANALYSIS_LINES[id].certifiable)).toEqual(['exact_breakdown']);
    for (const id of ANALYSIS_LINE_ORDER) {
      expect(ANALYSIS_LINES[id].words).not.toMatch(/certified/i);
      expect(ANALYSIS_LINES[id].sentence ?? '').not.toMatch(/certified/i);
    }
  });

  it('resolves a known id to its words and fixed sentence, and an unknown id to nothing', () => {
    expect(resolveAnalysisLine('exact_breakdown')).toEqual({ id: 'exact_breakdown', words: 'Exact breakdown', sentence: 'This shows where the change is, not what caused it.' });
    // A caller cannot replace a fixed sentence.
    expect(resolveAnalysisLine('exact_breakdown', 'EMEA caused the fall.')?.sentence).toBe('This shows where the change is, not what caused it.');
    expect(resolveAnalysisLine('certified_breakdown')).toBeUndefined();
    expect(resolveAnalysisLine(undefined)).toBeUndefined();
    expect(isAnalysisLineId('toString')).toBe(false);
  });

  it('gives "Unusual versus history" the computed sentence, and no line without one', () => {
    expect(resolveAnalysisLine('unusual_vs_history')).toBeUndefined();
    expect(resolveAnalysisLine('unusual_vs_history', '  ')).toBeUndefined();
    expect(resolveAnalysisLine('unusual_vs_history', 'Expected 90 to 110; a range this wide held in 22 of the last 24 weeks.')?.sentence)
      .toBe('Expected 90 to 110; a range this wide held in 22 of the last 24 weeks.');
  });
});

describe('the breakdown wording guard', () => {
  it('refuses the three contract phrases', () => {
    expect(breakdownWordingProblems('Revenue fell because of EMEA.')).toContain('because of');
    expect(breakdownWordingProblems('Revenue fell due to EMEA.')).toContain('due to');
    expect(breakdownWordingProblems('The fall was driven by EMEA.')).toContain('driven by');
  });

  it('refuses a sentence that names a cause in other words', () => {
    for (const sentence of [
      'Revenue fell because EMEA lost a customer.',
      'The Acme renewal caused the drop.',
      'EMEA drove the fall.',
      'EMEA is the biggest driver of the fall.',
      'Lower prices led to the fall.',
      'The fall resulted from fewer orders.',
      'As a result of the outage, revenue fell.',
      'Thanks to the promotion, revenue rose.',
      'Revenue fell, owing to the strike.',
      'The fall is attributable to EMEA.',
      'The outage triggered the fall.',
      'The reason for the fall is EMEA.',
      'This explains why revenue fell.',
    ]) {
      expect(breakdownWordingAllowed(sentence), sentence).toBe(false);
    }
  });

  it('allows "accounts for" and "makes up", and the fixed sentence that denies a cause', () => {
    expect(breakdownWordingProblems('Net revenue fell $412K (8.1%) from October to November. EMEA accounts for $298K of the fall (72%); it is 31% of revenue.')).toEqual([]);
    expect(breakdownWordingProblems('Enterprise makes up 61% of the fall.')).toEqual([]);
    expect(breakdownWordingProblems('Region: EMEA accounted for 72.0% of the change. This shows where the change is, not what caused it.')).toEqual([]);
    expect(breakdownWordingProblems('The change is spread out: no segment stands out.')).toEqual([]);
  });

  it('still refuses a cause next to the fixed sentence', () => {
    expect(breakdownWordingProblems('EMEA caused the fall. This shows where the change is, not what caused it.')).toEqual(['caused']);
  });
});

describe('the alternate fixed sentence (contract section 2, settled 2 Dec 2026)', () => {
  it('gives "Baseline forecast only" its second sentence only for the reason the method chose', async () => {
    const { analysisLineSentence } = await import('./analysis-lines.js');
    expect(analysisLineSentence('baseline_forecast')).toBe('No model did better than "same period last season" in the test.');
    expect(analysisLineSentence('baseline_forecast', 'model_range_did_not_hold')).toBe('A model was more accurate in the test, but its range did not hold, so this shows the simple baseline.');
    expect(analysisLineSentence('exact_breakdown', 'model_range_did_not_hold')).toBe('This shows where the change is, not what caused it.');
  });

  it('keeps an alternate sentence the server sent, and nothing else in its place', () => {
    const alternate = 'A model was more accurate in the test, but its range did not hold, so this shows the simple baseline.';
    expect(resolveAnalysisLine('baseline_forecast', alternate)?.sentence).toBe(alternate);
    expect(resolveAnalysisLine('baseline_forecast', 'The model is certified.')?.sentence).toBe('No model did better than "same period last season" in the test.');
    expect(breakdownWordingProblems(`${alternate} Revenue rose.`)).toEqual([]);
  });

  it('has the third sentence settled on 3 Dec 2026: too few tests to check a model\'s range', async () => {
    const { analysisLineSentence } = await import('./analysis-lines.js');
    const sentence = 'A model was more accurate in the test, but there were too few tests to check its range, so this shows the simple baseline.';
    expect(analysisLineSentence('baseline_forecast', 'model_range_not_checked')).toBe(sentence);
    expect(resolveAnalysisLine('baseline_forecast', sentence)).toEqual({ id: 'baseline_forecast', words: 'Baseline forecast only', sentence });
  });
});
