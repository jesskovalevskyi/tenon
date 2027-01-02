// Public Products menu JSON endpoint: the canonical lib/products.mjs list is
// served unauthenticated and cross-origin for Context4, with the same order,
// labels and hrefs every other surface renders.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc } from './helpers/fake-oidc.mjs';
import { PRODUCT_MENU } from '../lib/products.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-products-menu-endpoint-'));
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, headers = {}) {
  const res = await fetch(base + pathname, { method, headers, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

test('GET /products-menu.json serves the canonical list unauthenticated in fixed order', async () => {
  const res = await req('GET', '/products-menu.json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.match(res.headers.get('cache-control'), /public, max-age=300/);
  const body = JSON.parse(res.text);
  assert.deepEqual(body, PRODUCT_MENU);
  assert.deepEqual(body.map((item) => item.id), ['tasks', 'flows', 'crew', 'spaces', 'context']);
  assert.deepEqual(body.map((item) => item.label), ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.deepEqual(body.map((item) => item.href), [
    'https://tasks.tenon.page',
    'https://flows.tenon.page',
    'https://crew.tenon.page',
    'https://spaces.tenon.page',
    'https://context4.tenon.page',
  ]);
});

test('CORS allows Context4 production and local dev origins only', async () => {
  for (const origin of ['https://context4.tenon.page', 'http://localhost:3000', 'http://127.0.0.1:5173']) {
    const res = await req('GET', '/products-menu.json', { origin });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('vary'), 'Origin');
  }
  const other = await req('GET', '/products-menu.json', { origin: 'https://evil.example' });
  assert.equal(other.status, 200);
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('OPTIONS preflight returns 204 with CORS methods for allowed origin', async () => {
  const res = await req('OPTIONS', '/products-menu.json', {
    origin: 'https://context4.tenon.page',
    'access-control-request-method': 'GET',
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://context4.tenon.page');
  assert.match(res.headers.get('access-control-allow-methods'), /GET/);
  assert.equal(res.text, '');
});

test('HEAD returns headers without a body and POST is rejected', async () => {
  const head = await req('HEAD', '/products-menu.json');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.ok(Number(head.headers.get('content-length')) > 0);

  const post = await req('POST', '/products-menu.json');
  assert.equal(post.status, 405);
});
