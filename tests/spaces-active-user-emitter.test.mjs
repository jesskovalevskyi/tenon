// Slice 2: Spaces authenticated human writes emit one opaque spaces_write event;
// reads/anon/failed writes emit none; emitter failure is non-fatal; payload
// matches the slice-1 six-field contract and never contains invite email.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { ACTIVITY_EVENT_FIELDS, validateActivityEvent } from '../lib/activity-events.mjs';
import { startMockIngest, waitFor, sleep } from './helpers/activity-ingest-mock.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-activity-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-activity-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-activity-session-secret-0123456789abcdef0123456789';
const ACTIVITY_TOKEN = 'test-spaces-activity-token-0123456789';
const mock = await startMockIngest();

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
process.env.SPACES_ACTIVITY_INGEST_URL = mock.url;
process.env.SPACES_ACTIVITY_SERVICE_TOKEN = ACTIVITY_TOKEN;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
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

async function ssoLogin(sub, email, name = 'Activity User') {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, userId: session.json.user.id };
}

const api = (who, method, pathname, body = undefined) => req(method, pathname, {
  cookie: who.cookie,
  headers: { 'x-csrf-token': who.csrf },
  body: body === undefined && !['GET', 'HEAD'].includes(method) ? {} : body,
});

const alice = await ssoLogin('gsub_activity_alice', 'alice@example.com');

test('successful authenticated workspace create emits one spaces_write event', async () => {
  const res = await api(alice, 'POST', '/api/workspaces', { name: 'Activity Space', slug: 'activity-space' });
  assert.equal(res.status, 201, res.text);
  assert.equal(await waitFor(() => mock.state.events.length === 1), true);
  const event = mock.state.events[0];
  assert.deepEqual(Object.keys(event).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
  assert.equal(event.user_id, alice.userId);
  assert.match(event.user_id, /^usr_/);
  assert.equal(event.workspace_id, res.json.workspace.id);
  assert.equal(event.product, 'spaces');
  assert.equal(event.action, 'spaces_write');
  assert.deepEqual(validateActivityEvent(event), event);
  const sent = mock.state.requests[0];
  assert.equal(sent.headers.authorization, `Bearer ${ACTIVITY_TOKEN}`);
  assert.ok(!JSON.stringify(sent.parsed).includes('@'), 'event payload must not contain email');
});

test('invite write emits one event with no invite email in the payload', async () => {
  const created = await api(alice, 'POST', '/api/workspaces', { name: 'Invite Space', slug: 'invite-space' });
  assert.equal(created.status, 201, created.text);
  const wsId = created.json.workspace.id;
  assert.equal(await waitFor(() => mock.state.events.some((e) => e.workspace_id === wsId)), true);
  const before = mock.state.events.length;
  const invite = await api(alice, 'POST', `/api/workspaces/${wsId}/invites`, {
    email: 'invitee@example.com', role: 'member',
  });
  assert.equal(invite.status, 201, invite.text);
  assert.equal(await waitFor(() => mock.state.events.length === before + 1), true);
  const event = mock.state.events[mock.state.events.length - 1];
  assert.equal(event.product, 'spaces');
  assert.equal(event.action, 'spaces_write');
  assert.equal(event.user_id, alice.userId);
  assert.equal(event.workspace_id, wsId);
  assert.equal(JSON.stringify(event).includes('invitee'), false);
});

test('read-only and anonymous requests emit nothing', async () => {
  await sleep(100);
  const before = mock.state.requests.length;
  const read = await api(alice, 'GET', '/api/workspaces');
  assert.equal(read.status, 200, read.text);
  const anon = await req('POST', '/api/workspaces', {
    headers: { 'content-type': 'application/json' },
    body: { name: 'Anon Space', slug: 'anon-space' },
  });
  assert.equal(anon.status, 401, anon.text);
  await sleep(150);
  assert.equal(mock.state.requests.length, before);
});

test('failed write emits nothing', async () => {
  const before = mock.state.requests.length;
  const bad = await api(alice, 'POST', '/api/workspaces', { name: '', slug: 'Bad Slug!' });
  assert.equal(bad.status, 400, bad.text);
  await sleep(150);
  assert.equal(mock.state.requests.length, before);
});

test('hosted UI write emits one event', async () => {
  const before = mock.state.events.length;
  const res = await req('POST', '/new', {
    cookie: alice.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ _csrf: alice.csrf, name: 'UI Space', slug: 'ui-space' }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  assert.equal(await waitFor(() => mock.state.events.length === before + 1), true);
  const event = mock.state.events[mock.state.events.length - 1];
  assert.equal(event.product, 'spaces');
  assert.equal(event.action, 'spaces_write');
  assert.equal(event.user_id, alice.userId);
  assert.match(event.workspace_id, /^ws_/);
});

test('ingest failure is non-fatal for the write', async () => {
  mock.state.fail = true;
  const before = mock.state.requests.length;
  try {
    const res = await api(alice, 'POST', '/api/workspaces', { name: 'Still Works', slug: 'still-works' });
    assert.equal(res.status, 201, res.text);
    assert.equal(await waitFor(() => mock.state.requests.length > before), true);
    await sleep(100);
  } finally {
    mock.state.fail = false;
  }
});
