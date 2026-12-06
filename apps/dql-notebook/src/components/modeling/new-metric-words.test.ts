import { describe, expect, it } from 'vitest';
import { newMetricIntro } from './new-metric-words';

/**
 * B6 (a): the New metric form promised "Its answers are From Metrics" for a calculated metric, but with no date its
 * answers by month came from SQL the AI wrote. With a date column chosen it keeps the promise (the metric is saved with
 * a time dimension); with none, it no longer promises From Metrics for questions by period.
 */
describe('the words at the top of New metric', () => {
  const opening = 'A calculated metric aggregates a value worked out on every row of one table, such as quantity × price. It is saved to semantic-layer/metrics as a reviewable file, and Ask and saved queries can use it as soon as it is saved.';

  it('a calculated metric with a date column: its answers are From Metrics, as before', () => {
    expect(newMetricIntro({ calculated: true, dateColumn: 'invoice_date' })).toBe(`${opening} Its answers are From Metrics; it becomes Certified only through the usual check and sign-off.`);
  });

  it('a calculated metric with no date column: questions by period are not promised From Metrics', () => {
    const words = newMetricIntro({ calculated: true, dateColumn: '' });
    expect(words).toBe(`${opening} Its answers are From Metrics, except questions by or about a period (by month, in December): with no date column chosen, those are answered with SQL the AI writes. It becomes Certified only through the usual check and sign-off.`);
    expect(words).not.toContain('Its answers are From Metrics;');
  });

  it('a one-column metric: the words are unchanged, with or without a date', () => {
    const unchanged = 'A metric aggregates one column of one table. It is saved to semantic-layer/metrics as a reviewable file, and Ask and saved queries can use it as soon as it is saved.';
    expect(newMetricIntro({ calculated: false, dateColumn: 'invoice_date' })).toBe(unchanged);
    expect(newMetricIntro({ calculated: false, dateColumn: '' })).toBe(unchanged);
  });
});
