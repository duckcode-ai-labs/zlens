/**
 * The pattern scan changes nothing that runs today: no product file reaches
 * it, the package does not export it, and Ask reads pattern and "why"
 * questions exactly as before (a "why" keeps its causal reading and its
 * refusal; "which customers cancel more often" stays an ordinary question).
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

describe('the pattern scan is not reachable yet (standard OSS unchanged)', () => {
  it('no file outside the patterns folder imports from it', () => {
    const outside = sourceFiles(sourceRoot).filter((path) => !path.startsWith(here + sep));
    const importers = outside.filter((path) => /from\s+['"][^'"]*\/patterns\/[^'"]*['"]/.test(readFileSync(path, 'utf8')));
    expect(importers.map((path) => relative(sourceRoot, path))).toEqual([]);
  });

  it('neither the package entry nor the investigation index exports it', () => {
    for (const entry of ['index.ts', join('research', 'investigation', 'index.ts')]) {
      expect(readFileSync(join(sourceRoot, entry), 'utf8')).not.toMatch(/patterns/);
    }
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
