import { describe, expect, it } from 'vitest';
import type { AgentProvider } from '../providers/types.js';
import { runAskPipeline } from './pipeline.js';
import { classifySeriesQuestion } from './series-question.js';
import { buildVocabularyIndex } from './vocabulary.js';
import { classifyAnalysisQuestion } from './why-question.js';

describe('which series program a question asks for (advanced analytics Phase 2)', () => {
  it('reads a metric forecast, with the grain and horizon its words name', () => {
    expect(classifySeriesQuestion('What will revenue be next month?')).toMatchObject({ kind: 'forecast', grain: 'month', horizon: 1 });
    expect(classifySeriesQuestion('What does next quarter look like?')).toMatchObject({ kind: 'forecast', grain: 'quarter', horizon: 1 });
    expect(classifySeriesQuestion('What will online retail revenue look like next quarter, and can we trust it?')).toMatchObject({ kind: 'forecast', grain: 'quarter' });
    expect(classifySeriesQuestion('Forecast orders for the next 3 months')).toMatchObject({ kind: 'forecast', grain: 'month', horizon: 3 });
    expect(classifySeriesQuestion('revenue over the next two weeks')).toMatchObject({ kind: 'forecast', grain: 'week', horizon: 2 });
    expect(classifySeriesQuestion("What's next?")).toMatchObject({ kind: 'forecast' });
    expect(classifySeriesQuestion("What's next?").grain).toBeUndefined();
    expect(classifySeriesQuestion('How much revenue will we make next year?')).toMatchObject({ kind: 'forecast', grain: 'year' });
    expect(classifySeriesQuestion('Give me a 95% range for next month revenue')).toMatchObject({ kind: 'forecast', level: 0.95 });
  });

  it('reads "is this unusual" and "since when"', () => {
    expect(classifySeriesQuestion('Is this unusual?')).toMatchObject({ kind: 'unusual' });
    expect(classifySeriesQuestion('Was November revenue out of line?')).toMatchObject({ kind: 'unusual' });
    expect(classifySeriesQuestion('Is this within the normal range?')).toMatchObject({ kind: 'unusual' });
    expect(classifySeriesQuestion('Since when has revenue been lower?')).toMatchObject({ kind: 'since_when' });
    expect(classifySeriesQuestion('When did orders start falling?')).toMatchObject({ kind: 'since_when' });
  });

  it('a prediction about which people or items, a recommendation, and every other question are not a series', () => {
    expect(classifySeriesQuestion('Which customers are most likely to churn next quarter?').kind).toBe('none');
    expect(classifySeriesQuestion('Who will win next season?').kind).toBe('none');
    expect(classifySeriesQuestion('Should we invest more next quarter?').kind).toBe('none');
    expect(classifySeriesQuestion('Why did revenue fall in November?').kind).toBe('none');
    expect(classifySeriesQuestion('revenue by month').kind).toBe('none');
    expect(classifySeriesQuestion('top customers by revenue last month').kind).toBe('none');
    expect(classifySeriesQuestion('').kind).toBe('none');
  });

  it('a "what if" and a question about a cause stay Not in this data (the earlier classifier decides first)', () => {
    expect(classifyAnalysisQuestion('What will revenue be next month if we raise prices?').kind).toBe('what_if');
    expect(classifyAnalysisQuestion('Did the promotion cause revenue to rise?').kind).toBe('cause');
  });
});

describe('the reading of a forecast question', () => {
  const vocabulary = buildVocabularyIndex({
    relations: [{ schema: 'dev', name: 'orders', columnCompleteness: 'complete', columns: [{ name: 'amount', dataType: 'NUMBER' }, { name: 'ordered_at', dataType: 'TIMESTAMP' }] }],
  });
  const provider: AgentProvider = {
    name: 'ollama', available: async () => true,
    generate: async () => JSON.stringify({ version: 1, kind: 'analytics', reading: 'Amount by month.', measures: [{ ref: 'column:dev.orders.amount', aggregation: 'sum' }], groupBy: [], display: [], filters: [], time: { ref: 'column:dev.orders.ordered_at', grain: 'month' }, unresolved: [], provenance: {}, expectedShape: 'scalar' }),
  };
  const read = (extra: Partial<Parameters<typeof runAskPipeline>[0]> = {}) => runAskPipeline({
    question: 'What will the amount be next month?', vocabulary, provider, clauseCoverage: false, explorationAuto: true, stopAfter: 'reading',
    prepareDeps: { draftSql: async () => { throw new Error('nothing is drafted'); } },
    executeDeps: { run: async () => { throw new Error('nothing runs'); } },
    ...extra,
  });

  it('standard (switch off): refused as a prediction, in exactly the words it always had (Standard OSS impact: none)', async () => {
    const outcome = await read();
    expect(outcome.kind).toBe('gap');
    if (outcome.kind === 'gap') {
      expect(outcome.gap).toBe('unsupported');
      expect(outcome.message).toBe('Predicting what will happen (next month) is not something Ask computes from the data; it reports what the data recorded. Research can investigate the history behind it');
    }
  });

  it('switch on: a declined prediction names the metric forecast instead of sending the reader back to Research', async () => {
    const outcome = await read({ advancedAnalytics: true });
    expect(outcome.kind).toBe('gap');
    if (outcome.kind === 'gap') {
      expect(outcome.message).not.toMatch(/Research can investigate/);
      expect(outcome.message).toMatch(/forecast one metric from its own history/);
    }
  });

  it('read for the series programs, it is a reading: the measure and its date field, nothing drafted or run', async () => {
    const outcome = await read({ seriesReading: true });
    expect(outcome.kind).toBe('reading');
    if (outcome.kind === 'reading') expect(outcome.intent.measures[0]?.ref).toBe('column:dev.orders.amount');
  });

  it('the series flag counts only for a reading: a full run still refuses the prediction', async () => {
    const outcome = await read({ seriesReading: true, stopAfter: undefined });
    expect(outcome.kind).toBe('gap');
  });
});
