import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { QueryExecutor } from '@zlens/connectors';
import { startLocalServer } from './local-runtime.js';

/**
 * VALIDATOR CACHING (local-runtime.ts): a GET answered 200 carries a weak ETag,
 * the SHA-256 of the response body, and a repeat that sends it back gets 304
 * with no body. Nothing else reads or stores the value: the browser sends it
 * back as If-None-Match and the server compares it with the one it computes.
 */
const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start() {
  const root = mkdtempSync(join(tmpdir(), 'zlens-etag-'));
  roots.push(root);
  writeFileSync(join(root, 'dql.config.json'), '{}\n');
  mkdirSync(join(root, 'notebooks'), { recursive: true });
  writeFileSync(join(root, 'notebooks', 'a.dqlnb'), '{"cells":[]}\n');
  const port = await startLocalServer({
    rootDir: root, projectRoot: root, executor: {} as QueryExecutor, preferredPort: 0,
    captureServer: (created) => { servers.push(created); },
  });
  const read = (headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/api/notebook-content?path=notebooks/a.dqlnb`, { headers });
  return { root, read };
}

describe('API responses: the ETag', () => {
  it('is the SHA-256 of the body; a repeat with it gets 304 and no body; a changed body gets a new one', async () => {
    const app = await start();
    const first = await app.read();
    expect(first.status).toBe(200);
    const body = await first.text();
    const etag = first.headers.get('etag');
    expect(etag).toBe(`W/"${createHash('sha256').update(body).digest('base64url')}"`);
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]{43}"$/);
    expect(first.headers.get('cache-control')).toBe('no-cache');

    // The same body, the same ETag.
    const again = await app.read();
    expect(again.headers.get('etag')).toBe(etag);
    await again.text();

    // Sent back unchanged: 304, nothing re-sent.
    const unchanged = await app.read({ 'If-None-Match': etag! });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get('etag')).toBe(etag);
    expect(await unchanged.text()).toBe('');

    // The file changed: the full body again, under a new ETag.
    writeFileSync(join(app.root, 'notebooks', 'a.dqlnb'), '{"cells":[{"type":"markdown"}]}\n');
    const changed = await app.read({ 'If-None-Match': etag! });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toContain('markdown');
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect(changed.headers.get('etag')).toMatch(/^W\/"[A-Za-z0-9_-]{43}"$/);
  });

  it('an ETag from before the upgrade (SHA-1) no longer matches: the page is fetched in full once', async () => {
    const app = await start();
    const body = await (await app.read()).text();
    const oldEtag = `W/"${createHash('sha1').update(body).digest('base64url')}"`;
    const response = await app.read({ 'If-None-Match': oldEtag });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
  });
});
