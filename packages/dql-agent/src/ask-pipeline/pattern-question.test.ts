import { describe, expect, it } from 'vitest';
import { classifyPatternQuestion } from './pattern-question.js';
import { classifyAnalysisQuestion } from './why-question.js';
import { classifySeriesQuestion } from './series-question.js';

describe('whether a question asks for a pattern (advanced analytics, wave 3)', () => {
  it('reads "what goes with", "more often", "in common" and segment questions as a pattern', () => {
    for (const question of [
      'What goes with churn?',
      'Which customers cancel more often?',
      'Who churns more often?',
      'What do churned customers have in common?',
      'Which segments have a higher churn rate?',
      'Is churn associated with the billing plan?',
      'Which customers are more likely to cancel?',
    ]) expect(classifySeriesQuestion(question).kind === 'none' && classifyPatternQuestion(question).kind, question).toBe('pattern');
  });

  it('a prediction about the future, a recommendation, a cause and a plain question are not', () => {
    for (const question of [
      'Which customers will churn next quarter?',
      'Which customers are likely to churn next month?',
      'Which segment should we invest in?',
      'revenue by month',
      'top customers by revenue',
    ]) expect(classifyPatternQuestion(question).kind, question).toBe('none');
    // A cause is decided first by the earlier classifier and stays Not in this data.
    expect(classifyAnalysisQuestion('Does the monthly plan cause churn?').kind).toBe('cause');
    expect(classifyAnalysisQuestion('Why do customers churn?').kind).toBe('where_changed');
  });
});
