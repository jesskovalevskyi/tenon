import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-keyed-mcp-limits-'));
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_STORE = 'sqlite';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function postMcp(authorization, body) {
  const res = await fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      ...(authorization ? { authorization } : {}),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('rate limits: 120 reads/min per key and 20 failed auth/min per IP with Retry-After', async () => {
  await store.createWorkspace({ id: 'ws_limits', name: 'Limits', slug: 'limits', createdBy: 'test' });
  const generated = generateApiKey();
  await store.createApiKey({
    id: 'key_limits',
    workspaceId: 'ws_limits',
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    label: 'limits',
    scopes: ['workforce:read'],
    createdBy: 'test',
    now: new Date().toISOString(),
  });

  const listMsg = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  for (let i = 0; i < 120; i += 1) {
    const res = await postMcp(`Bearer ${generated.key}`, listMsg);
    assert.equal(res.status, 200, `request ${i + 1}: ${res.text}`);
  }
  const limited = await postMcp(`Bearer ${generated.key}`, listMsg);
  assert.equal(limited.status, 429, limited.text);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal(limited.headers.get('set-cookie'), null);

  // Failed auth attempts are counted per IP before lookup.
  for (let i = 0; i < 20; i += 1) {
    const res = await postMcp('Bearer tnn_bad', listMsg);
    assert.equal(res.status, 401, `failed auth ${i + 1}: ${res.text}`);
  }
  const blocked = await postMcp('Bearer tnn_bad', listMsg);
  assert.equal(blocked.status, 429, blocked.text);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
});
