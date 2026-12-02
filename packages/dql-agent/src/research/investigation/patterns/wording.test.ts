import { describe, expect, it } from 'vitest';
import { analysisLineSentence } from '@zlens/core';
import { verifyAskNarration } from '../../../ask-result-narration.js';
import { eventOutcome } from './plan.js';
import { runPatternScan } from './run.js';
import { syntheticData, syntheticReadingRunner } from './synthetic.js';
import { formatStated, patternWordingProblems, statedPercent, statedRatio } from './wording.js';

describe('the words of a pattern', () => {
  it('turn away every cause word, and the words that read as an effect', () => {
    const fine = 'Customers where plan is monthly had a churn rate of 8.4%, at 2.1 times the rate of others (4.0%).';
    expect(patternWordingProblems(fine)).toEqual([]);
    expect(patternWordingProblems(analysisLineSentence('pattern_not_cause')!)).toEqual([]);
    for (const [text, phrase] of [
      ['Monthly billing causes churn.', 'caused'],
      ['Churn is driven by monthly billing.', 'driven by'],
      ['Customers churn because of monthly billing.', 'because of'],
      ['Monthly billing leads to churn.', 'led to'],
      ['Churn is higher due to monthly billing.', 'due to'],
      ['Monthly billing is the top churn driver.', 'driver'],
      ['Monthly billing influences churn.', 'influence'],
      ['Monthly billing has a large impact on churn.', 'impact'],
      ['The effect of monthly billing is 2.1 times.', 'effect of'],
      ['Monthly billing makes churn more likely.', 'makes more likely'],
      ['Monthly billing predicts churn.', 'predicts'],
    ] as const) {
      expect(patternWordingProblems(text), text).toContain(phrase);
    }
  });

  it('state figures no more precisely than they deserve', () => {
    expect(formatStated(statedPercent(0.0838709))).toBe('8.4');
    expect(formatStated(statedPercent(0.04))).toBe('4.0');
    expect(formatStated(statedPercent(0.00123))).toBe('0.12');
    expect(formatStated(statedRatio(2.0967))).toBe('2.1');
    expect(formatStated(statedRatio(12.34))).toBe('12');
    expect(formatStated(statedRatio(0.4567))).toBe('0.46');
    // Two digits would read as 1: a third is kept.
    expect(formatStated(statedRatio(1.04))).toBe('1.04');
    expect(formatStated(statedRatio(0.996))).toBe('0.996');
  });

  it('say a lower rate the same way: "at N times the rate of others"', async () => {
    const PLAN = { ref: 'column:accounts.plan', members: ['monthly', 'annual', 'two_year'] };
    const data = syntheticData({ rows: 20_000, seed: 41, dimensions: [PLAN], rate: (row) => (row[PLAN.ref] === 'two_year' ? 0.02 : 0.08) });
    const result = await runPatternScan({
      outcome: eventOutcome({ label: 'late payment', rowsLabel: 'accounts', unit: { ref: 'column:accounts.account_id', aggregation: 'count' }, eventRef: 'column:accounts.paid_late' }),
      dimensions: [{ ref: PLAN.ref, label: 'plan' }],
    }, syntheticReadingRunner(data));
    if (result.status !== 'found') throw new Error(result.status);
    expect(result.findings).toHaveLength(1);
    const lower = result.findings[0]!;
    expect(lower.direction).toBe('lower');
    expect(lower.words).toBe('plan is two_year');
    expect(lower.text).toMatch(/^Accounts where plan is two_year had a late payment rate of \d\.\d%, at 0\.\d\d times the rate of others \(\d\.\d%; 95% range 0\.\d\d? to 0\.\d\d? times; [\d,]+ accounts, [\d,]+ with late payment\)\.$/);
    expect(result.text).toMatch(/^Overall, [\d,]+ of 20,000 accounts had late payment \(\d\.\d%\)\. Of 3 segments of accounts tested by plan, 1 stands out after correcting for the number tested \(a 5% false discovery rate\)\. Accounts where plan is two_year/);
    expect(verifyAskNarration({ text: result.text, factSet: { factSetId: 'pattern', facts: result.facts } })).toMatchObject({ ok: true });
  });
});
