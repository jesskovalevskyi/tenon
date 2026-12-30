import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-ext-metric-api-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_METRICS_SERVICE_TOKEN = 'test-metrics-service-token';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method, pathname, { body, token } = {}) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

test('external workspaces metric API: service refresh auth and cached read', async () => {
  const now = '2026-12-30T12:00:00.000Z';
  store.db.prepare('INSERT OR REPLACE INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)')
    .run('usr_ext_api', 'api-external@example.com', 'External', now);
  await store.createWorkspace({
    id: 'ws_ext_api', name: 'External API', slug: 'external-api',
    ownerUserId: 'usr_ext_api', now,
  });

  // No token / wrong token -> 401.
  let r = await api('POST', '/api/service/metrics/external-workspaces/refresh');
  assert.equal(r.status, 401, r.text);
  r = await api('POST', '/api/service/metrics/external-workspaces/refresh', { token: 'wrong' });
  assert.equal(r.status, 401, r.text);

  // Correct service token refreshes and returns the summary.
  r = await api('POST', '/api/service/metrics/external-workspaces/refresh', { token: 'test-metrics-service-token' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.count, 1);
  assert.equal(r.json.live_workspaces, 1);
  assert.ok(r.json.computed_at);
  assert.ok(Number.isInteger(r.json.missing_owner));
  assert.ok(Number.isInteger(r.json.internal_excluded));

  // Cached dashboard read returns the same document shape, no analytics fields.
  const read = await api('GET', '/api/metrics/external-workspaces');
  assert.equal(read.status, 200, read.text);
  assert.deepEqual(Object.keys(read.json).sort(), [
    'computed_at', 'count', 'internal_excluded', 'live_workspaces', 'missing_owner',
  ]);
  assert.equal(read.json.count, 1);
  assert.equal(read.json.computed_at, r.json.computed_at);

  // Scheduler runbook path alias works with the same service auth.
  const alias = await api('POST', '/api/metrics/external-workspaces/refresh', { token: 'test-metrics-service-token' });
  assert.equal(alias.status, 200, alias.text);
  assert.equal(alias.json.count, 1);

  // Wrong method is rejected (send JSON content-type so the global 415 guard does not fire first).
  const badMethod = await api('POST', '/api/metrics/external-workspaces', { body: {} });
  assert.equal(badMethod.status, 405, badMethod.text);
});
