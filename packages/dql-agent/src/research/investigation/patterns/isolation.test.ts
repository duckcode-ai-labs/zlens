/**
 * The pattern scan changes nothing in the standard open-source version. Since
 * wave 3 (forecast-in-ask) it is reached only through the files on
 * SWITCH_GUARDED_IMPORTERS (`research/investigation/pattern-answer.ts`, reached
 * only through `runPatternInvestigation`, which the host calls only with its
 * `advancedAnalytics` switch on). The package entry does not export the folder,
 * and Ask's own operators read pattern and "why" questions exactly as before.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { causalOperatorsIn, predictiveOperatorsIn } from '../../../ask-pipeline/resolve-intent.js';

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = join(here, '..', '..', '..');

/**
 * The only files outside the patterns folder that may import it (paths from packages/dql-agent/src, sorted), each
 * reached only behind the host's `advancedAnalytics` switch. A session that adds one adds its line here.
 */
const SWITCH_GUARDED_IMPORTERS = [
  'research/investigation/pattern-answer.ts',
];
const relativePath = (path: string) => relative(sourceRoot, path).split(sep).join('/');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('the pattern scan is reached only through the switch-guarded pattern answer (standard OSS unchanged)', () => {
  it('only the switch-guarded files on the allow-list import from the patterns folder', () => {
    const outside = sourceFiles(sourceRoot).filter((path) => !path.startsWith(here + sep));
    const importers = outside.filter((path) => /from\s+['"][^'"]*\/patterns\/[^'"]*['"]/.test(readFileSync(path, 'utf8')));
    expect(importers.map(relativePath).sort()).toEqual([...SWITCH_GUARDED_IMPORTERS].sort());
  });

  it('the package entry does not export the patterns folder; the investigation index exports only the pattern answer', () => {
    expect(readFileSync(join(sourceRoot, 'index.ts'), 'utf8')).not.toMatch(/\/patterns\//);
    const index = readFileSync(join(sourceRoot, 'research', 'investigation', 'index.ts'), 'utf8');
    expect(index).not.toMatch(/\/patterns\//);
    expect(index).toMatch(/from '\.\/pattern-answer\.js'/);
  });

  it('nothing in the agent package calls the pattern answer: only the host does, with its switch on', () => {
    const callers = sourceFiles(sourceRoot).filter((path) => !path.endsWith(`${sep}pattern-answer.ts`) && /runPatternInvestigation\s*\(/.test(readFileSync(path, 'utf8')));
    expect(callers.map(relativePath).filter((path) => !SWITCH_GUARDED_IMPORTERS.includes(path))).toEqual([]);
  });

  it('the patterns folder reads no other new analytics folder and imports nothing that runs a query', () => {
    const inside = sourceFiles(here).filter((path) => !path.endsWith('.test.ts'));
    for (const path of inside) {
      const text = readFileSync(path, 'utf8');
      expect(text, relative(sourceRoot, path)).not.toMatch(/from\s+['"][^'"]*\/series\//);
      expect(text, relative(sourceRoot, path)).not.toMatch(/from\s+['"][^'"]*\/(context|loop|programs|drivers|driver-stage)\.js['"]/);
    }
  });

  it('Ask still reads a "why" question as causal and a pattern question as an ordinary one', () => {
    expect(causalOperatorsIn('Why do customers churn?')).toContain('why');
    expect(causalOperatorsIn('Which customers cancel more often?')).toEqual([]);
    expect(predictiveOperatorsIn('Which customers cancel more often?')).toEqual([]);
    expect(predictiveOperatorsIn('Which customers are likely to churn next quarter?').length).toBeGreaterThan(0);
  });
});
