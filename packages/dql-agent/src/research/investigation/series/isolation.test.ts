/**
 * The series programs change nothing in the standard open-source version.
 * Since Phase 2 they are reached only through the files on
 * SWITCH_GUARDED_IMPORTERS (forecast-in-ask: `research/investigation/series-answer.ts`,
 * reached only through `runSeriesInvestigation`, which the host calls only with its
 * `advancedAnalytics` switch on, the ZLens app for Snowflake). Ask's own
 * refusals of forecast and "why" questions read the same questions the same
 * way, and the pipeline's forecast refusal keeps its words without the switch
 * (ask-pipeline/series-question.test.ts).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { causalOperatorsIn, predictiveOperatorsIn } from '../../../ask-pipeline/resolve-intent.js';

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = join(here, '..', '..', '..');

/**
 * The only files outside the series folder that may import it (paths from packages/dql-agent/src, sorted), each
 * reached only behind the host's `advancedAnalytics` switch. A wave 2 session that adds one adds its line here; whoever
 * merges second keeps every line (forecast-tiles adds `datasets/forecast-tiles.ts`).
 */
const SWITCH_GUARDED_IMPORTERS = [
  // forecast-tiles: forecast tiles and the "unusual" marker in Apps, which the runtime calls only with its switch on.
  'datasets/forecast-tiles.ts',
  'research/investigation/series-answer.ts',
];

const relativePath = (path: string) => relative(sourceRoot, path).split(sep).join('/');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('the series programs are reached only through the switch-guarded series answer (standard OSS unchanged)', () => {
  it('only the switch-guarded files on the allow-list import from the series folder', () => {
    const outside = sourceFiles(sourceRoot).filter((path) => !path.startsWith(here + sep));
    const importers = outside.filter((path) => /from\s+['"][^'"]*\/series\/[^'"]*['"]/.test(readFileSync(path, 'utf8')));
    expect(importers.map(relativePath).sort()).toEqual([...SWITCH_GUARDED_IMPORTERS].sort());
  });

  it('the package entry does not export the series folder itself; the investigation index exports only the series answer and the ledger', () => {
    expect(readFileSync(join(sourceRoot, 'index.ts'), 'utf8')).not.toMatch(/\/series\//);
    const index = readFileSync(join(sourceRoot, 'research', 'investigation', 'index.ts'), 'utf8');
    expect(index).not.toMatch(/\/series\//);
    expect(index).toMatch(/from '\.\/series-answer\.js'/);
  });

  it('only the host (with its switch on) and the allow-listed files call the series answer', () => {
    const callers = sourceFiles(sourceRoot).filter((path) => !path.endsWith(`${sep}series-answer.ts`) && /runSeriesInvestigation\s*\(/.test(readFileSync(path, 'utf8')));
    expect(callers.map(relativePath).filter((path) => !SWITCH_GUARDED_IMPORTERS.includes(path))).toEqual([]);
  });

  it('Ask still reads a forecast question as a forecast and a "why" question as causal, so both keep their refusals', () => {
    expect(predictiveOperatorsIn('What will revenue be next month?').length).toBeGreaterThan(0);
    expect(predictiveOperatorsIn('Which customers are likely to churn next quarter?').length).toBeGreaterThan(0);
    expect(causalOperatorsIn('Why did revenue fall in November?')).toContain('why');
  });
});
