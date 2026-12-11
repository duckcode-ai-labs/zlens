import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildManifest } from '../manifest/builder.js';
import { certifiedSourceSha256 } from './certification-source.js';
import { certifiedAnswerHold, certifiedAnswerHolds, certifiedAnswerHoldsGeneration, setCertifiedAnswerHolds } from './certification-holds.js';

/**
 * Held certified answers (the ZLens app for Snowflake only): a certified saved query the keep-right check holds is
 * served the way one edited after its certification is: not certified, waiting to be certified again, with the reason.
 * With no holds set, which is everywhere but the app, the manifest is as before.
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    setCertifiedAnswerHolds(root, {});
    rmSync(root, { recursive: true, force: true });
  }
});

const source = 'block "Revenue" {\n  domain = "sales"\n  type = "custom"\n  status = "certified"\n  owner = "analytics"\n  query = """SELECT 1 AS revenue"""\n}\n';
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'zlens-holds-'));
  roots.push(root);
  mkdirSync(join(root, 'blocks'), { recursive: true });
  mkdirSync(join(root, 'semantic-layer', 'blocks'), { recursive: true });
  writeFileSync(join(root, 'blocks', 'revenue.dql'), source);
  writeFileSync(join(root, 'semantic-layer', 'blocks', 'revenue.yaml'), `name: Revenue\nreviewStatus: certified\ncertification:\n  certifiedBy: analytics\n  sourceSha256: ${certifiedSourceSha256(source)}\n`);
  writeFileSync(join(root, 'dql.config.json'), JSON.stringify({ project: 'holds' }));
  return root;
}

describe('held certified answers', () => {
  it('keeps the manifest as it was when nothing is held', () => {
    const root = project();
    const block = buildManifest({ projectRoot: root }).blocks.Revenue!;
    expect(block.status).toBe('certified');
    expect(block.keepRightHold).toBeUndefined();
  });

  it('serves a held answer as waiting to be certified again, with the reason, and as certified once released', () => {
    const root = project();
    const before = certifiedAnswerHoldsGeneration();
    expect(setCertifiedAnswerHolds(root, { Revenue: { reason: 'Column AMOUNT in SALES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 2 } })).toBe(true);
    expect(certifiedAnswerHoldsGeneration()).toBe(before + 1);
    // The same list again changes nothing.
    expect(setCertifiedAnswerHolds(root, { Revenue: { reason: 'Column AMOUNT in SALES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 2 } })).toBe(false);
    const held = buildManifest({ projectRoot: root }).blocks.Revenue!;
    expect(held.status).toBe('pending_recertification');
    expect(held.keepRightHold).toEqual({ reason: 'Column AMOUNT in SALES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 2 });
    expect(held.certificationSourceChanged).toBeUndefined();
    expect(certifiedAnswerHold(root, 'Revenue')?.reason).toBe('Column AMOUNT in SALES is now text.');
    expect(certifiedAnswerHold(root, 'Other')).toBeNull();
    expect(certifiedAnswerHolds(root)).toEqual({ Revenue: { reason: 'Column AMOUNT in SALES is now text.', foundAt: '2026-12-14T06:00:00.000Z', version: 2 } });
    // Another project is not held.
    expect(certifiedAnswerHold(join(root, 'other'), 'Revenue')).toBeNull();
    expect(setCertifiedAnswerHolds(root, {})).toBe(true);
    expect(certifiedAnswerHolds(root)).toEqual({});
    expect(buildManifest({ projectRoot: root }).blocks.Revenue!.status).toBe('certified');
  });
});
