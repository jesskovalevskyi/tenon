// Slice 2: Workforce authenticated human writes emit one opaque workforce_write
// activity event; reads/anon/failed writes emit none; emitter failure is
// non-fatal; payload matches the slice-1 six-field contract.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';
import { ACTIVITY_EVENT_FIELDS, validateActivityEvent } from '../lib/activity-events.mjs';
import { startMockIngest, waitFor, sleep } from './helpers/activity-ingest-mock.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-activity-'));
const SERVICE_TOKEN_KEY = 'test-workforce-activity-service-token-key-0123456789';
const ACTIVITY_TOKEN = 'test-activity-ingest-token-0123456789';
const mock = await startMockIngest();

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.TASKS_DB = process.env.WORKFORCE_DB;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://crew.test';
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_ACTIVITY_INGEST_URL = mock.url;
process.env.WORKFORCE_ACTIVITY_SERVICE_TOKEN = ACTIVITY_TOKEN;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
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
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin({ sub, email, workspaceId, workspaceSlug, role = 'owner' }) {
  const token = signWorkforceServiceToken({
    sub,
    email,
    name: 'Activity User',
    workspace_id: workspaceId,
    workspace_slug: workspaceSlug,
    workspace_name: 'Activity Crew',
    role,
  }, SERVICE_TOKEN_KEY);
  const res = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-wf_session');
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

const api = (who, method, pathname, body = undefined) => req(method, pathname, {
  cookie: who.cookie,
  headers: { 'x-csrf-token': who.csrf },
  body: body === undefined && !['GET', 'HEAD'].includes(method) ? {} : body,
});

await store.createWorkspace({ id: 'ws_act', name: 'Activity Crew', slug: 'activity', createdBy: 'test' });
const wf = store.forWorkspace('ws_act');
await wf.seedDefaultOrg({ reset: true });
const ownerUser = await store.upsertUser({ googleSub: 'sub_act_owner', email: 'owner@example.com', name: 'Owner' });
await store.addMember('ws_act', ownerUser.id, 'owner');
const owner = await ssoLogin({ sub: 'sub_act_owner', email: 'owner@example.com', workspaceId: 'ws_act', workspaceSlug: 'activity' });

test('successful authenticated write emits exactly one workforce_write event', async () => {
  const res = await api(owner, 'POST', '/api/teams', { name: 'Activity Team' });
  assert.equal(res.status, 201, res.text);
  assert.equal(await waitFor(() => mock.state.events.length === 1), true);
  const event = mock.state.events[0];
  assert.deepEqual(Object.keys(event).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
  assert.equal(event.user_id, ownerUser.id);
  assert.match(event.user_id, /^usr_/);
  assert.equal(event.workspace_id, 'ws_act');
  assert.equal(event.product, 'workforce');
  assert.equal(event.action, 'workforce_write');
  assert.deepEqual(validateActivityEvent(event), event);
  const sent = mock.state.requests[0];
  assert.equal(sent.headers.authorization, `Bearer ${ACTIVITY_TOKEN}`);
  assert.equal(sent.parsed.event.user_id, ownerUser.id);
  assert.ok(!JSON.stringify(sent.parsed).includes('@'), 'event payload must not contain email');
});

test('read-only and anonymous requests emit nothing', async () => {
  const before = mock.state.requests.length;
  const read = await api(owner, 'GET', '/api/teams');
  assert.equal(read.status, 200, read.text);
  const anon = await req('POST', '/api/teams', {
    headers: { 'content-type': 'application/json' },
    body: { name: 'Anon Team' },
  });
  assert.equal(anon.status, 401, anon.text);
  await sleep(150);
  assert.equal(mock.state.requests.length, before);
});

test('failed write emits nothing', async () => {
  const before = mock.state.requests.length;
  const bad = await api(owner, 'POST', '/api/employees', { display_name: '' });
  assert.equal(bad.status, 400, bad.text);
  await sleep(150);
  assert.equal(mock.state.requests.length, before);
});

test('hosted UI write emits one event', async () => {
  const before = mock.state.events.length;
  const res = await req('POST', '/w/activity/teams', {
    cookie: owner.cookie,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: base,
    },
    body: new URLSearchParams({ _csrf: owner.csrf, name: 'UI Team' }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  assert.equal(await waitFor(() => mock.state.events.length === before + 1), true);
  const event = mock.state.events[mock.state.events.length - 1];
  assert.equal(event.product, 'workforce');
  assert.equal(event.action, 'workforce_write');
  assert.equal(event.user_id, ownerUser.id);
  assert.equal(event.workspace_id, 'ws_act');
});

test('ingest failure is non-fatal for the write', async () => {
  mock.state.fail = true;
  const before = mock.state.requests.length;
  try {
    const res = await api(owner, 'POST', '/api/teams', { name: 'Still Works' });
    assert.equal(res.status, 201, res.text);
    assert.equal(await waitFor(() => mock.state.requests.length > before), true);
    await sleep(100);
  } finally {
    mock.state.fail = false;
  }
});
