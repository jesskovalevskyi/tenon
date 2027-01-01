// Changelog API: public GET (published only, filter, ETag, cache) and bearer
// POST (dedicated key, schema validation, idempotency).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-changelog-api-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'off';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_CHANGELOG_KEY = 'clk_test_writer_key_0123456789';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const KEY = process.env.TENON_CHANGELOG_KEY;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method, pathname, body, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    if (!h['content-type']) h['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

function entry(overrides = {}) {
  return {
    id: '2026-12-29-d83aede',
    date: '2026-12-29',
    product: 'tasks',
    headline: 'Goal state controls and edit form',
    bullets: ['Mark a goal done, dropped, paused or resumed from the goal page.'],
    published: true,
    ...overrides,
  };
}

test('GET /api/changelog is public, empty at first, cacheable and tagged', async () => {
  const res = await api('GET', '/api/changelog');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { entries: [] });
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
  assert.match(res.headers.get('etag'), /^"[0-9a-f]{64}"$/);
});

test('POST requires the bearer key and a configured key', async () => {
  const anon = await api('POST', '/api/changelog', entry());
  assert.equal(anon.status, 401);
  assert.equal(anon.headers.get('www-authenticate'), 'Bearer');

  const wrong = await api('POST', '/api/changelog', entry(), { authorization: 'Bearer wrong-key' });
  assert.equal(wrong.status, 401);

  delete process.env.TENON_CHANGELOG_KEY;
  try {
    const unconfigured = await api('POST', '/api/changelog', entry(), { authorization: `Bearer ${KEY}` });
    assert.equal(unconfigured.status, 503);
  } finally {
    process.env.TENON_CHANGELOG_KEY = KEY;
  }
});

test('POST creates a published entry: 201, then 200 on identical retry, 409 on different content', async () => {
  const created = await api('POST', '/api/changelog', entry(), { authorization: `Bearer ${KEY}` });
  assert.equal(created.status, 201);
  assert.equal(created.json.deduped, false);
  assert.equal(created.json.entry.id, '2026-12-29-d83aede');
  assert.equal(created.json.entry.published, undefined);

  const again = await api('POST', '/api/changelog', entry(), { authorization: `Bearer ${KEY}` });
  assert.equal(again.status, 200);
  assert.equal(again.json.deduped, true);

  const conflict = await api(
    'POST',
    '/api/changelog',
    entry({ headline: 'Different headline for the same id' }),
    { authorization: `Bearer ${KEY}` },
  );
  assert.equal(conflict.status, 409);

  const list = await api('GET', '/api/changelog');
  assert.equal(list.json.entries.length, 1);
  assert.equal(list.json.entries[0].headline, 'Goal state controls and edit form');
});

test('POST validates the entry schema', async () => {
  const cases = [
    entry({ id: 'not-an-id' }),
    entry({ id: '2026-12-29-d83aede', date: '2026-12-30' }),
    entry({ date: '2026-13-40' }),
    entry({ product: 'unknown' }),
    entry({ headline: 'x'.repeat(81) }),
    entry({ headline: '' }),
    entry({ bullets: [] }),
    entry({ bullets: ['a', 'b', 'c', 'd'] }),
    entry({ bullets: ['x'.repeat(141)] }),
    entry({ link: 'javascript:alert(1)' }),
    entry({ published: 'yes' }),
    entry({ id: '2026-12-30-aaaaaaaa', date: '2026-12-30', sha: 'zzz' }),
  ];
  for (const bad of cases) {
    const res = await api('POST', '/api/changelog', bad, { authorization: `Bearer ${KEY}` });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    assert.equal(res.json.code, 'invalid_entry');
    assert.ok(Array.isArray(res.json.details) && res.json.details.length > 0);
  }
});

test('draft entries (published:false) are accepted but never returned publicly', async () => {
  const draft = entry({
    id: '2026-12-30-deadbee',
    date: '2026-12-30',
    headline: '',
    bullets: [],
    published: false,
  });
  const res = await api('POST', '/api/changelog', draft, { authorization: `Bearer ${KEY}` });
  assert.equal(res.status, 201);
  const list = await api('GET', '/api/changelog');
  assert.ok(list.json.entries.every((e) => e.id !== '2026-12-30-deadbee'));
});

test('GET filters by product, rejects an unknown product and sorts newest first', async () => {
  const second = entry({
    id: '2026-12-27-4f29f20',
    date: '2026-12-27',
    product: 'crew',
    headline: 'Workspace keys and audit',
    bullets: ['Create and revoke workspace keys.'],
    sha: '4f29f20',
  });
  const res = await api('POST', '/api/changelog', second, { authorization: `Bearer ${KEY}` });
  assert.equal(res.status, 201);

  const all = await api('GET', '/api/changelog');
  assert.deepEqual(all.json.entries.map((e) => e.date), ['2026-12-29', '2026-12-27']);

  const tasksOnly = await api('GET', '/api/changelog?product=tasks');
  assert.equal(tasksOnly.status, 200);
  assert.deepEqual(tasksOnly.json.entries.map((e) => e.id), ['2026-12-29-d83aede']);

  const crewOnly = await api('GET', '/api/changelog?product=crew');
  assert.deepEqual(crewOnly.json.entries.map((e) => e.id), ['2026-12-27-4f29f20']);

  const bad = await api('GET', '/api/changelog?product=nope');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'invalid_product');
});

test('flows is a valid product and filters like the others', async () => {
  const flows = entry({
    id: '2026-12-31-6ca3245',
    date: '2026-12-31',
    product: 'flows',
    headline: 'Inbox, Only mine filter, and Flows as its own product',
    bullets: ['Flows now lives at flows.tenon.page and appears under Products.'],
    link: 'https://flows.tenon.page',
    sha: '6ca3245',
  });
  const created = await api('POST', '/api/changelog', flows, { authorization: `Bearer ${KEY}` });
  assert.equal(created.status, 201);
  assert.equal(created.json.entry.product, 'flows');

  const onlyFlows = await api('GET', '/api/changelog?product=flows');
  assert.equal(onlyFlows.status, 200);
  assert.deepEqual(onlyFlows.json.entries.map((e) => e.id), ['2026-12-31-6ca3245']);
});

test('an existing entry can be retagged tasks -> flows without breaking idempotency', async () => {
  const legacy = entry({
    id: '2026-12-31-942d06f',
    date: '2026-12-31',
    product: 'tasks',
    headline: 'Sign in from flows.tenon.page works',
    bullets: ['Opening flows.tenon.page and signing in with Google now lands you back in Flows, signed in.'],
    link: 'https://flows.tenon.page',
    sha: '942d06f',
  });
  const created = await api('POST', '/api/changelog', legacy, { authorization: `Bearer ${KEY}` });
  assert.equal(created.status, 201);

  const retagged = await api('PATCH', `/api/changelog/${legacy.id}`, { product: 'flows' }, {
    authorization: `Bearer ${KEY}`,
  });
  assert.equal(retagged.status, 200);
  assert.equal(retagged.json.changed, true);
  assert.equal(retagged.json.entry.product, 'flows');

  const again = await api('PATCH', `/api/changelog/${legacy.id}`, { product: 'flows' }, {
    authorization: `Bearer ${KEY}`,
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.changed, false);
  assert.equal(again.json.deduped, true);

  const flowsList = await api('GET', '/api/changelog?product=flows');
  assert.ok(flowsList.json.entries.some((e) => e.id === legacy.id));

  const repost = await api('POST', '/api/changelog', { ...legacy, product: 'flows' }, {
    authorization: `Bearer ${KEY}`,
  });
  assert.equal(repost.status, 200);
  assert.equal(repost.json.deduped, true);

  const stale = await api('POST', '/api/changelog', legacy, { authorization: `Bearer ${KEY}` });
  assert.equal(stale.status, 409);

  const anon = await api('PATCH', `/api/changelog/${legacy.id}`, { product: 'flows' });
  assert.equal(anon.status, 401);
  const badProduct = await api('PATCH', `/api/changelog/${legacy.id}`, { product: 'nope' }, {
    authorization: `Bearer ${KEY}`,
  });
  assert.equal(badProduct.status, 400);
  const missing = await api('PATCH', '/api/changelog/2026-12-30-ffffff0', { product: 'flows' }, {
    authorization: `Bearer ${KEY}`,
  });
  assert.equal(missing.status, 404);
  const put = await api('PUT', `/api/changelog/${legacy.id}`, { product: 'flows' }, {
    authorization: `Bearer ${KEY}`,
  });
  assert.equal(put.status, 405);
});

test('ETag/If-None-Match returns 304 and HEAD returns headers without a body', async () => {
  const first = await api('GET', '/api/changelog');
  const etag = first.headers.get('etag');
  assert.ok(etag);

  const cached = await api('GET', '/api/changelog', undefined, { 'if-none-match': etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.text, '');
  assert.equal(cached.headers.get('etag'), etag);
  assert.equal(cached.headers.get('cache-control'), 'public, max-age=60');

  const weak = await api('GET', '/api/changelog', undefined, { 'if-none-match': `W/${etag}` });
  assert.equal(weak.status, 304);

  const head = await api('HEAD', '/api/changelog');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal(head.headers.get('etag'), etag);

  const filtered = await api('GET', '/api/changelog?product=tasks', undefined, { 'if-none-match': etag });
  assert.equal(filtered.status, 200, 'a different filter has a different body/etag');
});

test('method and content-type guards', async () => {
  const put = await api('PUT', '/api/changelog', entry(), { authorization: `Bearer ${KEY}` });
  assert.equal(put.status, 405);
  const noJson = await api('POST', '/api/changelog', '{}', {
    authorization: `Bearer ${KEY}`,
    'content-type': 'text/plain',
  });
  assert.equal(noJson.status, 415);
});
