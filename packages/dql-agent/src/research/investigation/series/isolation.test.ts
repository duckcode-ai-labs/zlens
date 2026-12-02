/**
 * The series programs change nothing that runs today: no product file
 * reaches them, the package does not export them, and Ask's own refusals of
 * forecast and "why" questions read the same questions the same way.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { causalOperatorsIn, predictiveOperatorsIn } from '../../../ask-pipeline/resolve-intent.js';

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = join(here, '..', '..', '..');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

describe('the series programs are not reachable yet (standard OSS unchanged)', () => {
  it('no file outside the series folder imports from it, except the switch-guarded App tiles', () => {
    const outside = sourceFiles(sourceRoot).filter((path) => !path.startsWith(here + sep) && !path.endsWith('.test.ts'));
    const importers = outside.filter((path) => /from\s+['"][^'"]*\/series\/[^'"]*['"]/.test(readFileSync(path, 'utf8')));
    // forecast-tiles: forecast tiles and the "unusual" marker in Apps, which the
    // runtime calls only with its `advancedAnalytics` switch on.
    expect(importers.map((path) => relative(sourceRoot, path).split(sep).join('/')).sort()).toEqual([
      'datasets/forecast-tiles.ts',
    ]);
  });

  it('neither the package entry nor the investigation index exports it', () => {
    for (const entry of ['index.ts', join('research', 'investigation', 'index.ts')]) {
      expect(readFileSync(join(sourceRoot, entry), 'utf8')).not.toMatch(/series/);
    }
  });

  it('Ask still reads a forecast question as a forecast and a "why" question as causal, so both keep their refusals', () => {
    expect(predictiveOperatorsIn('What will revenue be next month?').length).toBeGreaterThan(0);
    expect(predictiveOperatorsIn('Which customers are likely to churn next quarter?').length).toBeGreaterThan(0);
    expect(causalOperatorsIn('Why did revenue fall in November?')).toContain('why');
  });
});
