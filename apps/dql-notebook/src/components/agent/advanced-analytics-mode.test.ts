import { afterEach, describe, expect, it } from 'vitest';
import { isAdvancedAnalytics, isAnalysisAnswers, setAdvancedAnalytics, setAnalysisAnswers } from './advanced-analytics-mode';

/**
 * The page's two flags from the launch check (contract section 5, wave 4): the new answers in Ask, Research and the
 * App's AI panel (`analysisAnswers`, both versions) and what stays in the app for Snowflake only (`advancedAnalytics`).
 */
describe('the page knows the new answers apart from the Snowflake-only switch', () => {
  afterEach(() => {
    setAnalysisAnswers(false);
    setAdvancedAnalytics(false);
  });

  it('starts with both off until the launch check says otherwise', () => {
    expect(isAnalysisAnswers()).toBe(false);
    expect(isAdvancedAnalytics()).toBe(false);
  });

  it('the standard version turns the new answers on and leaves the Snowflake-only switch off', () => {
    setAnalysisAnswers(true);
    expect(isAnalysisAnswers()).toBe(true);
    expect(isAdvancedAnalytics()).toBe(false);
  });
});
