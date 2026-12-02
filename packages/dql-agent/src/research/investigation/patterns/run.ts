/**
 * ONE PATTERN SCAN, END TO END: plan the first stage, run it, plan the pair
 * readings from its counts, run those, scan. The host supplies how a reading
 * runs; inside an investigation that is `runInvestigationQuery` (context.ts),
 * whose result already has the shape a reading's outcome needs:
 *
 *   runPatternScan(input, (reading) => runInvestigationQuery(run, {
 *     purpose: 'contribution', programId: reading.id, label: reading.label,
 *     intent: reading.intent, allowAiSql,
 *   }))
 *
 * A reading that throws counts as one that did not answer.
 */
import { planPatternCombinations, planPatternScan } from './plan.js';
import { scanPatterns } from './scan.js';
import type { PatternReadingOutcomeV1, PatternReadingV1, PatternScanInputV1, PatternScanResultV1 } from './types.js';

export type PatternReadingRunnerV1 = (reading: PatternReadingV1) => Promise<PatternReadingOutcomeV1>;

async function runAll(readings: readonly PatternReadingV1[], runReading: PatternReadingRunnerV1, outcomes: Record<string, PatternReadingOutcomeV1>): Promise<void> {
  await Promise.all(readings.map(async (reading) => {
    try {
      outcomes[reading.id] = await runReading(reading);
    } catch (error) {
      outcomes[reading.id] = { status: 'unanswered', message: error instanceof Error ? error.message : String(error) };
    }
  }));
}

export async function runPatternScan(input: PatternScanInputV1, runReading: PatternReadingRunnerV1): Promise<PatternScanResultV1> {
  const plan = planPatternScan(input);
  const outcomes: Record<string, PatternReadingOutcomeV1> = {};
  if (plan.dimensions.length === 0) return scanPatterns({ plan, outcomes });
  await runAll(plan.readings, runReading, outcomes);
  const combinations = planPatternCombinations(plan, outcomes);
  await runAll(combinations.readings, runReading, outcomes);
  return scanPatterns({ plan, combinations, outcomes });
}
