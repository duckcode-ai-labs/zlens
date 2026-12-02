import { describe, expect, it } from 'vitest';
import { CAUSE_NEED, PRICE_WHAT_IF_NEED, WHAT_IF_NEED, classifyAnalysisQuestion, notInThisDataText } from './why-question.js';

const kind = (question: string) => classifyAnalysisQuestion(question).kind;

describe('which analysis a question asks for (advanced analytics, the app for Snowflake only)', () => {
  it('reads "why did it change" questions as where the change is', () => {
    for (const question of [
      'Why did revenue fall in November?',
      'Why did it change?',
      'why is revenue down this month',
      'What drove the drop in orders last month?',
      "What's behind the dip in signups?",
      'Where did the revenue drop come from?',
      'What explains the increase in returns?',
      'What changed in net revenue between October and November?',
      'Explain the decline in margin',
      'Reasons for the fall in bookings in Q3',
      'What caused the drop in revenue?',
    ]) {
      expect(kind(question), question).toBe('where_changed');
    }
  });

  it('reads a named candidate cause as a cause question: Not in this data', () => {
    for (const question of [
      'Did the price increase cause churn to go up?',
      'Did the outage affect sales in March?',
      'Is the new onboarding flow responsible for the higher conversion?',
      'What is the impact of the promotion on sales?',
      'What was the effect of free shipping on order size?',
      'Was it because of the marketing campaign?',
      'Did revenue fall because of the new pricing?',
      'How much did the discount boost orders?',
      'Is the drop attributable to EMEA?',
    ]) {
      const classified = classifyAnalysisQuestion(question);
      expect(classified.kind, question).toBe('cause');
      expect(classified.need).toBe(CAUSE_NEED);
    }
  });

  it('reads "what if" as Not in this data, naming a price test for a price change', () => {
    expect(classifyAnalysisQuestion('What happens to churn if we raise prices 10%?')).toMatchObject({ kind: 'what_if', need: PRICE_WHAT_IF_NEED });
    expect(classifyAnalysisQuestion('What if we cut the price of the basic plan?')).toMatchObject({ kind: 'what_if', need: PRICE_WHAT_IF_NEED });
    expect(classifyAnalysisQuestion('If we doubled the sales team, would revenue go up?')).toMatchObject({ kind: 'what_if', need: WHAT_IF_NEED });
    expect(classifyAnalysisQuestion('What would happen to signups if we removed the free trial?')).toMatchObject({ kind: 'what_if', need: WHAT_IF_NEED });
  });

  it('leaves every other question, forecasts and recommendations alone', () => {
    for (const question of [
      'Total revenue by month in 2025',
      'Which customers ordered the most last quarter?',
      'How did revenue change from October to November?',
      'Who is most likely to churn next month?',
      'Why should we invest in EMEA?',
      'Which region should we focus on, and why?',
      '',
    ]) {
      expect(kind(question), question).toBe('none');
    }
  });

  it('says in one line what the data would need, and what ZLens can show instead', () => {
    expect(notInThisDataText(classifyAnalysisQuestion('Did the price increase cause churn?'))).toBe(
      'This asks whether one thing caused another. To show a cause, the data would need a controlled test, such as an experiment where only some customers got the change. ZLens can show where a change is instead: ask why the number changed.',
    );
    expect(notInThisDataText(classifyAnalysisQuestion('What happens if we raise prices?'))).toMatch(/price test/);
    expect(notInThisDataText(classifyAnalysisQuestion('Why did revenue fall?'))).toBeUndefined();
  });
});
