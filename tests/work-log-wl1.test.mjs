// WL-1 (S2): report schedule recipient lock (single = workspace owner), report route scope
// gate (reports:read / reports:write or full-access key), and schedule-change audit.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-wl1-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.TENON_SURFACE;
delete process.env.NODE_ENV;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
async function api(method, pathname, body, key) {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

const owner = await store.upsertUser({
  googleSub: 'sub_wl1_owner', email: 'owner@example.com', name: 'Owner',
  now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_wl1', name: 'WL1', slug: 'wl1', ownerUserId: owner.id, createdBy: 'test',
});

async function makeKey(scopes, label = 'key') {
  const generated = generateApiKey();
  const id = `key_wl1_${++seq}`;
  await store.createApiKey({
    id, workspaceId: 'ws_wl1', keyHash: generated.keyHash, prefix: generated.prefix,
    label, scopes, createdBy: 'test', now: new Date().toISOString(),
  });
  return generated.key;
}

const fullKey = await makeKey(null, 'full');
const flowsKey = await makeKey(['flows:read'], 'flows');
const tasksKey = await makeKey(['tasks:read'], 'tasks');
const reportsReadKey = await makeKey(['reports:read'], 'reports-read');
const reportsWriteKey = await makeKey(['reports:write'], 'reports-write');

function scheduleBody(to = ['owner@example.com']) {
  return {
    enabled: true,
    cadence: 'weekly',
    send_time: '09:00',
    timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to }, chat: { enabled: false, target: null } },
  };
}

test('WL-1: schedule accepts exactly the workspace owner as the single mail recipient and is audited', async () => {
  const r = await api('PUT', '/api/report-schedules', scheduleBody(), fullKey);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.schedule.channels.mail.to, ['owner@example.com']);

  const audit = (await store.listAuditEvents('ws_wl1', { limit: 50 }))
    .find((e) => e.action === 'report_schedule.saved');
  assert.ok(audit, 'schedule change is audited');
  assert.deepEqual(audit.metadata.mail_to, ['owner@example.com']);
});

test('WL-1: external or multiple mail recipients are rejected', async () => {
  const external = await api('PUT', '/api/report-schedules', scheduleBody(['attacker@evil.example']), fullKey);
  assert.equal(external.status, 400, external.text);
  assert.equal(external.json.code, 'mail_to_not_owner');

  const multi = await api('PUT', '/api/report-schedules', scheduleBody(['owner@example.com', 'other@example.com']), fullKey);
  assert.equal(multi.status, 400, multi.text);
  assert.equal(multi.json.code, 'mail_to_single_recipient');

  const patch = await api('PATCH', '/api/report-schedules', {
    channels: { mail: { to: ['attacker@evil.example'] } },
  }, fullKey);
  assert.equal(patch.status, 400, patch.text);
  assert.equal(patch.json.code, 'mail_to_not_owner');
});

test('WL-1: scoped keys without reports scope are denied on report routes', async () => {
  for (const key of [flowsKey, tasksKey]) {
    const get = await api('GET', '/api/report-schedules', undefined, key);
    assert.equal(get.status, 403, get.text);
    assert.equal(get.json.code, 'insufficient_scope');
    assert.equal(get.json.details.required_scope, 'reports:read');

    const put = await api('PUT', '/api/report-schedules', scheduleBody(), key);
    assert.equal(put.status, 403, put.text);
    assert.equal(put.json.code, 'insufficient_scope');
    assert.equal(put.json.details.required_scope, 'reports:write');

    const pack = await api('GET', '/api/reports/data-pack', undefined, key);
    assert.equal(pack.status, 403, pack.text);
    assert.equal(pack.json.code, 'insufficient_scope');
  }

  const readGet = await api('GET', '/api/report-schedules', undefined, reportsReadKey);
  assert.equal(readGet.status, 200, readGet.text);
  const readPut = await api('PUT', '/api/report-schedules', scheduleBody(), reportsReadKey);
  assert.equal(readPut.status, 403, readPut.text);
  const writePut = await api('PUT', '/api/report-schedules', scheduleBody(), reportsWriteKey);
  assert.equal(writePut.status, 200, writePut.text);
});
