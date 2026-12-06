/** The opening words of Modeling → New metric. */

const CALCULATED = 'A calculated metric aggregates a value worked out on every row of one table, such as quantity × price. It is saved to semantic-layer/metrics as a reviewable file, and Ask and saved queries can use it as soon as it is saved.';
const ONE_COLUMN = 'A metric aggregates one column of one table. It is saved to semantic-layer/metrics as a reviewable file, and Ask and saved queries can use it as soon as it is saved.';

/**
 * A calculated metric promises From Metrics answers. Questions by or about a period read a date: with a date column
 * chosen, the metric is saved with a time dimension and those answers are From Metrics too; with none, they come from
 * SQL the AI writes, so the form says so instead of promising them.
 */
export function newMetricIntro(input: { calculated: boolean; dateColumn: string }): string {
  if (!input.calculated) return ONE_COLUMN;
  return input.dateColumn
    ? `${CALCULATED} Its answers are From Metrics; it becomes Certified only through the usual check and sign-off.`
    : `${CALCULATED} Its answers are From Metrics, except questions by or about a period (by month, in December): with no date column chosen, those are answered with SQL the AI writes. It becomes Certified only through the usual check and sign-off.`;
}
