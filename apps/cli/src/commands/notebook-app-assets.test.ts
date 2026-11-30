import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertNotebookAppBundled, hasNotebookApp, notebookAppMissingMessage } from './notebook-app-assets.js';

describe('the notebook app bundle (no legacy fallback)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('a built CLI without the app stops with how to get it', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'zlens-no-app-'));
    dirs.push(appDir);
    expect(hasNotebookApp(appDir)).toBe(false);
    expect(() => assertNotebookAppBundled(appDir, false)).toThrow(notebookAppMissingMessage(appDir));
    const message = notebookAppMissingMessage(appDir);
    expect(message).toContain('The ZLens notebook app is missing from this install');
    expect(message).toContain('npm i -g @zlens/cli');
    expect(message).toContain('pnpm -r --filter "@zlens/cli..." --filter "@zlens/notebook-app..." run build');
  });

  it('starts when the app is there, and from source (the Vite dev server serves the page)', () => {
    const appDir = mkdtempSync(join(tmpdir(), 'zlens-app-'));
    dirs.push(appDir);
    expect(() => assertNotebookAppBundled(appDir, true)).not.toThrow();
    writeFileSync(join(appDir, 'index.html'), '<!doctype html>');
    expect(hasNotebookApp(appDir)).toBe(true);
    expect(() => assertNotebookAppBundled(appDir, false)).not.toThrow();
  });
});
