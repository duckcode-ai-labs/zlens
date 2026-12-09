/**
 * RE-CHECK A CERTIFIED BLOCK ON A NEW ENGINE (AW2 part F, decision D6). The block runs once on the connection's
 * current engine; its declared tests run on that result where it has them; the result is compared with the block's
 * last recorded result on the engine before, the fingerprint first and then the values. One line per block: it
 * matches, it differs (with the first differing row and column), its tests fail, there was no earlier result to
 * compare (its tests only), or it could not run. The same logic serves "Re-check them" in the app and
 * `zlens certify --recheck-engine`.
 */
import { compareEngineResults, type EngineComparison, type EngineRunResult } from './compare.js';
import { earlierEngineResult, type EngineResultRecord } from './engine-results.js';
import type { RecheckStatus } from './engine-state.js';
import { engineName } from './notice.js';

export interface RecheckRun {
  /** The engine the warehouse said ran the block (Athena reports it with every result). */
  engine?: string;
  result: EngineRunResult;
  tests: { passed: number; failed: number; failures: string[] };
}

export interface RecheckLine {
  block: string;
  path?: string;
  status: RecheckStatus;
  /** The engine the block ran on now, and the one it was compared with. */
  engine?: string;
  comparedWith?: string;
  comparison?: EngineComparison;
  tests?: RecheckRun['tests'];
  text: string;
}

function shown(value: unknown): string {
  if (value === null || value === undefined) return 'empty';
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const short = text.length > 40 ? `${text.slice(0, 39)}…` : text;
  return /^[-+]?\d+(?:\.\d+)?$/.test(short) ? short : `"${short}"`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function differenceText(comparison: Extract<EngineComparison, { status: 'differs' }>, before: string, now: string): string {
  switch (comparison.kind) {
    case 'value':
      return `at row ${comparison.row}, column ${comparison.column}: ${shown(comparison.before)} on ${before}, ${shown(comparison.after)} on ${now}`;
    case 'row_count':
      return `${plural(comparison.beforeRowCount ?? 0, 'row')} on ${before}, ${comparison.afterRowCount} on ${now}`;
    case 'columns':
      return `its columns were ${(comparison.beforeColumns ?? []).join(', ') || 'none'} and are now ${(comparison.afterColumns ?? []).join(', ') || 'none'}`;
    default:
      return 'its result changed, and it had too many rows to keep to name the first difference';
  }
}

/** Re-check one certified block. `records` are its kept results per engine, read before this run. */
export async function recheckCertifiedBlock(input: {
  block: { name: string; path?: string };
  run: () => Promise<RecheckRun>;
  records: Record<string, EngineResultRecord>;
  /** The data it reads (the connection's reference): a result on other data is never compared. */
  target: string;
  /** The engine the workgroup ran before its change, to compare with first. */
  previousEngine?: string;
  /** The engine to assume when the result does not say (the one the workgroup last reported). */
  currentEngine?: string;
}): Promise<RecheckLine> {
  const { block } = input;
  const base = { block: block.name, ...(block.path ? { path: block.path } : {}) };
  let run: RecheckRun;
  try {
    run = await input.run();
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().replace(/\.$/, '');
    const where = input.currentEngine ? ` on ${engineName(input.currentEngine)}` : '';
    return { ...base, status: 'could_not_run', ...(input.currentEngine ? { engine: input.currentEngine } : {}), text: `${block.name}: could not run${where}: ${reason.slice(0, 300)}.` };
  }
  const engine = run.engine ?? input.currentEngine;
  if (!engine) {
    return { ...base, status: 'could_not_run', text: `${block.name}: could not run: the connection did not say which Athena engine ran it.` };
  }
  const now = engineName(engine);
  const tests = run.tests;
  const testWords = tests.failed > 0
    ? `its tests fail on ${now}: ${tests.failures.slice(0, 2).join('; ')}${tests.failures.length > 2 ? ` and ${tests.failures.length - 2} more` : ''}`
    : tests.passed > 0
      ? `${tests.passed === 1 ? 'its test passes' : `its ${tests.passed} tests pass`} on ${now}`
      : 'it declares no tests';
  const before = earlierEngineResult(input.records, engine, input.target, input.previousEngine);
  if (!before) {
    return {
      ...base,
      status: tests.failed > 0 ? 'tests_failed' : 'no_earlier_result',
      engine,
      tests,
      text: `${block.name}: no earlier result to compare; ${testWords}.`,
    };
  }
  const was = engineName(before.engine);
  const comparison = compareEngineResults(before, run.result);
  if (comparison.status === 'differs') {
    return {
      ...base,
      status: 'differs',
      engine,
      comparedWith: before.engine,
      comparison,
      tests,
      text: `${block.name}: differs from ${was}${comparison.kind === 'value' ? ' ' : ': '}${differenceText(comparison, was, now)}.${tests.failed > 0 ? ` Its tests fail too: ${tests.failures.slice(0, 2).join('; ')}.` : ''}`,
    };
  }
  const how = comparison.how === 'values_other_order' ? ' (the same rows, in another order)' : '';
  // Compared by value on the rows kept, when the result had more: say so rather than claim the whole result matches.
  const partial = comparison.how !== 'fingerprint' && comparison.comparedRows < comparison.ofRows;
  const matches = partial
    ? `its first ${comparison.comparedRows} of ${comparison.ofRows} rows match its last result on ${was}${how}`
    : `matches its last result on ${was}${how}`;
  if (tests.failed > 0) {
    return { ...base, status: 'tests_failed', engine, comparedWith: before.engine, comparison, tests, text: `${block.name}: ${matches}, but ${testWords}.` };
  }
  return { ...base, status: 'matches', engine, comparedWith: before.engine, comparison, tests, text: `${block.name}: ${matches}.` };
}

/** "3 match, 1 differs, 1 could not run": the re-check's last line. */
export function recheckSummary(lines: RecheckLine[]): string {
  const count = (status: RecheckStatus) => lines.filter((line) => line.status === status).length;
  const parts = [
    count('matches') ? `${count('matches')} match${count('matches') === 1 ? 'es' : ''}` : '',
    count('differs') ? `${count('differs')} differ${count('differs') === 1 ? 's' : ''}` : '',
    count('tests_failed') ? `${count('tests_failed')} with failing tests` : '',
    count('no_earlier_result') ? `${count('no_earlier_result')} with no earlier result` : '',
    count('could_not_run') ? `${count('could_not_run')} could not run` : '',
  ].filter(Boolean);
  return parts.length ? `${plural(lines.length, 'certified block')} re-checked: ${parts.join(', ')}.` : 'No certified blocks to re-check.';
}
