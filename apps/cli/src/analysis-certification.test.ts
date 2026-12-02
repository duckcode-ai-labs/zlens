import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InvestigationReportV1 } from '@zlens/agent';
import {
  BREAKDOWN_COMPARE, cleanReason, certifyRecipe, findingPath, isCertifiedRecipeText, readRecipe, recipePath, signFinding, signedFindingFor,
} from './analysis-certification.js';
import { HistoryService } from './history/history-service.js';

const roots: string[] = [];
const services: HistoryService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-analysis-certification-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'aa', connections: { app: { driver: 'snowflake' } } }));
  return root;
}

const REVENUE = { ref: 'metric:orders.revenue', label: 'Revenue' };
const CATEGORY = { ref: 'dimension:orders.category', label: 'Category' };
const LOCATION = { ref: 'dimension:orders.location', label: 'Location' };
const NOW = new Date('2026-12-03T10:00:00.000Z');

function report(over: { status?: InvestigationReportV1['status']; baseFilters?: InvestigationReportV1['frame']['baseFilters']; current?: string } = {}): InvestigationReportV1 {
  return {
    version: 1, question: 'Why did revenue fall in August 2025?', status: over.status ?? 'answered',
    frame: {
      version: 1, question: '', reading: '', source: { kind: 'question' }, metric: { ...REVENUE, additivity: 'additive' }, timeRef: 'dimension:orders.ordered_at', grain: 'month',
      windows: {
        current: { start: '2025-08-01', end: '2025-09-01', label: 'August 2025' }, prior: { start: '2025-07-01', end: '2025-08-01', label: 'July 2025' },
        yearAgo: { start: '2024-08-01', end: '2024-09-01', label: 'August 2024' }, yearAgoPrior: { start: '2024-07-01', end: '2024-08-01', label: 'July 2024' },
      },
      windowBasis: 'stated', baseFilters: over.baseFilters ?? [], shape: 'change', lane: 'governed', notes: [],
    },
    headline: {
      text: 'Revenue fell 150.00 (15.0%) in August 2025 compared with July 2025: 850.00 against 1000.00.', metric: REVENUE,
      current: { value: over.current ?? '850', formatted: '850.00' }, prior: { value: '1000', formatted: '1000.00' }, delta: { value: '-150', formatted: '-150.00' },
      verdict: 'change', factIds: [], queryIds: [],
    },
    drivers: [], ruledOut: [], inconclusive: [], notInvestigated: [], caveats: [], confidence: { level: 'high', reasons: [] }, context: [], queries: [],
    facts: { factSetId: 'x', facts: [] }, text: '',
  } as unknown as InvestigationReportV1;
}

describe('a breakdown recipe a person approves', () => {
  it('is written with the certification receipt, and reads back as certified', () => {
    const root = project();
    const written = certifyRecipe(root, { recipe: { metric: REVENUE, dimensions: [CATEGORY, LOCATION] }, certifiedBy: 'DATA_LEAD', certifiedByName: 'Dana Lead', now: NOW });
    expect(written.path).toBe('semantic-layer/analysis/breakdowns/orders-revenue.yaml');
    expect(recipePath(REVENUE.ref)).toBe(written.path);
    const text = readFileSync(join(root, written.path), 'utf-8');
    expect(text).toContain('title: \'Breakdown recipe: Revenue\'');
    expect(text).toContain('certifiedBy: DATA_LEAD');
    expect(text).toContain('via: ask');
    expect(isCertifiedRecipeText(text)).toBe(true);
    expect(readRecipe(root, REVENUE.ref)).toMatchObject({
      state: 'certified',
      recipe: { metric: REVENUE, dimensions: [CATEGORY, LOCATION], compare: BREAKDOWN_COMPARE },
      certification: { certifiedBy: 'DATA_LEAD', certifiedByName: 'Dana Lead', certifiedAt: NOW.toISOString(), via: 'ask' },
    });
  });

  it('shows "Changed since certified" after an edit to what was approved, and not after a label is reworded', () => {
    const root = project();
    const { path } = certifyRecipe(root, { recipe: { metric: REVENUE, dimensions: [CATEGORY] }, certifiedBy: 'DATA_LEAD', now: NOW });
    const absolute = join(root, path);
    const original = readFileSync(absolute, 'utf-8');
    writeFileSync(absolute, original.replace("label: Category", "label: Product category"));
    expect(readRecipe(root, REVENUE.ref)?.state).toBe('certified');
    writeFileSync(absolute, original.replace('ref: dimension:orders.category', 'ref: dimension:orders.location'));
    expect(readRecipe(root, REVENUE.ref)?.state).toBe('changed');
    writeFileSync(absolute, original.replace(`compare: ${BREAKDOWN_COMPARE}`, 'compare: previous_period'));
    expect(readRecipe(root, REVENUE.ref)?.state).toBe('changed');
    expect(isCertifiedRecipeText(readFileSync(absolute, 'utf-8'))).toBe(false);
  });

  it('reads nothing for another metric, a missing file or a file that is not a recipe', () => {
    const root = project();
    expect(readRecipe(root, REVENUE.ref)).toBeUndefined();
    certifyRecipe(root, { recipe: { metric: REVENUE, dimensions: [CATEGORY] }, certifiedBy: 'DATA_LEAD', now: NOW });
    expect(readRecipe(root, 'metric:orders.orders')).toBeUndefined();
    expect(isCertifiedRecipeText('kind: something_else\n')).toBe(false);
    expect(isCertifiedRecipeText(null)).toBe(false);
  });
});

describe('a finding a person signs', () => {
  it('keeps the reason exactly as the person wrote it, and a later question about the same periods finds it', () => {
    const root = project();
    const signed = signFinding(root, { report: report(), runId: 'run-1', reason: '  We lost the Acme renewal\u0007 because of pricing.  ', signedBy: 'DATA_LEAD', now: NOW });
    expect(signed.path).toBe('semantic-layer/analysis/findings/orders-revenue-2025-08-01-vs-2025-07-01.yaml');
    expect(signed.finding).toMatchObject({
      reason: 'We lost the Acme renewal because of pricing.', signedBy: 'DATA_LEAD', signedAt: NOW.toISOString(), via: 'ask', runId: 'run-1',
      figures: { current: '850', prior: '1000', delta: '-150' },
    });
    const found = signedFindingFor(root, report().frame);
    expect(found).toMatchObject({ changed: false, finding: { reason: 'We lost the Acme renewal because of pricing.' } });
  });

  it('keeps findings under other restrictions apart, and shows an edited finding as changed', () => {
    const root = project();
    signFinding(root, { report: report(), runId: 'run-1', signedBy: 'DATA_LEAD', now: NOW });
    const emea = report({ baseFilters: [{ ref: 'dimension:orders.region', op: 'eq', values: ['EMEA'] }] as never });
    expect(findingPath(emea.frame)).not.toBe(findingPath(report().frame));
    expect(signedFindingFor(root, emea.frame)).toBeUndefined();
    const path = join(root, findingPath(report().frame));
    writeFileSync(path, readFileSync(path, 'utf-8').replace("current: '850'", "current: '900'"));
    expect(signedFindingFor(root, report().frame)?.changed).toBe(true);
  });

  it('signs only a finding that measured both periods', () => {
    expect(() => signFinding(project(), { report: report({ status: 'no_data' }), runId: 'run-1', signedBy: 'DATA_LEAD' })).toThrow(/measured both periods/);
  });

  it('cleans a reason without rewording it', () => {
    expect(cleanReason('  Two  spaces\tand a tab  ')).toBe('Two spaces and a tab');
    expect(cleanReason('   ')).toBeUndefined();
    expect(cleanReason(42)).toBeUndefined();
    expect(cleanReason('x'.repeat(700))).toHaveLength(600);
  });
});

describe('History keeps every approval and signature', () => {
  it('marks an approved recipe a certified version, an edit to it not, and names both in words', async () => {
    const root = project();
    const history = new HistoryService({ projectRoot: root, sweepDelayMs: 0, log: { info: () => undefined, warn: () => undefined } });
    services.push(history);
    await history.start();

    certifyRecipe(root, { recipe: { metric: REVENUE, dimensions: [CATEGORY] }, certifiedBy: 'DATA_LEAD', now: NOW });
    const approved = (await history.afterRequest({ user: 'DATA_LEAD', method: 'POST', path: '/api/analysis/recipes/certify', status: 200 })) ?? [];
    expect(approved).toHaveLength(1);
    expect(approved[0]!.changes[0]).toMatchObject({ change: 'certified', certified: true, name: 'Breakdown recipe: Revenue' });

    const path = join(root, recipePath(REVENUE.ref));
    writeFileSync(path, readFileSync(path, 'utf-8').replace('ref: dimension:orders.category', 'ref: dimension:orders.location'));
    const edited = (await history.afterRequest({ user: 'DATA_LEAD', method: 'POST', path: '/api/files/save', status: 200 })) ?? [];
    expect(edited[0]!.changes[0]).toMatchObject({ change: 'edited', certified: false });

    signFinding(root, { report: report(), runId: 'run-1', reason: 'We lost the Acme renewal.', signedBy: 'DATA_LEAD', now: NOW });
    const signed = (await history.afterRequest({ user: 'DATA_LEAD', method: 'POST', path: '/api/analysis/findings/sign', status: 200 })) ?? [];
    expect(signed[0]!.changes[0]).toMatchObject({ change: 'created', certified: false, name: 'Signed finding: Revenue, August 2025' });
  });
});
