import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBuild } from './build.js';

describe('runBuild', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes an HTML bundle and metadata for a standalone block', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'dql-build-'));
    const sourcePath = join(projectDir, 'sample.dql');
    const outDir = join(projectDir, 'out');

    writeFileSync(sourcePath, `block "Revenue Preview" {
  domain = "revenue"
  type = "custom"
  query = """
    SELECT 'Enterprise' AS segment, 100 AS revenue
  """
  visualization {
    chart = "bar"
    x = segment
    y = revenue
  }
}`);

    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { stdout.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { stderr.push(String(line)); });

    await runBuild(sourcePath, {
      check: false,
      chart: '',
      domain: '',
      format: 'json',
      help: false,
      open: null,
      input: '',
      outDir,
      owner: '',
      port: null,
      queryOnly: false,
      template: 'starter',
      connection: '',
      verbose: false,
      skipTests: false, version: false,
    });

    // Deprecated (R4a): it still builds, says so on stderr, and keeps stdout one JSON document.
    expect(stderr.join('\n')).toContain('Deprecated: zlens build is for static DQL dashboards');
    expect(JSON.parse(stdout.join('\n'))).toMatchObject({ built: true, outDir });
    expect(readFileSync(join(outDir, 'index.html'), 'utf-8')).toContain('Revenue Preview');
    expect(readFileSync(join(outDir, 'dql-metadata.json'), 'utf-8')).toContain('Revenue Preview');
  });
});
