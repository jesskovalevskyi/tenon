// PC-LIVE-03: /auth/reauth must not 500 in tenon-sso mode without Google OIDC.
// It uses the tenon.page SSO handoff, passes the reauth marker through
// /auth/sso, and records reauth_at on the new Spaces session.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { hashSessionId, verifySessionCookieValue } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-reauth-sso-'));
const SSO_KEY = 'test-spaces-reauth-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-reauth-sso-session-secret-0123456789abcdef';

process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
delete process.env.SPACES_GOOGLE_CLIENT_ID;
delete process.env.SPACES_GOOGLE_CLIENT_SECRET;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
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
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email, extra = {}) {
  const token = signSpacesServiceToken({ sub, email, name: email.split('@')[0] }, SSO_KEY);
  const params = new URLSearchParams({ token, ...extra });
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie);
  return { cookie };
}

const user = await store.upsertUser({
  googleSub: 'sub_reauth_sso', email: 'reauth-sso@example.com', name: 'Reauth SSO',
});
await store.createWorkspace({
  id: 'ws_reauth_sso', name: 'Reauth SSO', slug: 'reauth-sso', ownerUserId: user.id,
});
const session = await ssoLogin('sub_reauth_sso', 'reauth-sso@example.com');

function sessionRow(cookie) {
  const raw = cookie.split('=')[1];
  return store.getSession(hashSessionId(verifySessionCookieValue(raw, SESSION_SECRET)));
}

test('PC-LIVE-03: /auth/reauth in tenon-sso mode redirects to the tenon.page SSO handoff (not 500)', async () => {
  const res = await req('GET', '/auth/reauth?redirect_to=%2Fw%2Freauth-sso%2Fsettings', {
    cookie: session.cookie,
  });
  assert.equal(res.status, 303, res.text);
  const target = new URL(res.location);
  assert.equal(target.origin, 'https://tenon.page');
  assert.equal(target.pathname, '/auth/spaces');
  assert.equal(target.searchParams.get('redirect_to'), '/w/reauth-sso/settings');
  assert.equal(target.searchParams.get('reauth'), '1');
});

test('PC-LIVE-03: /auth/reauth without a session redirects to login (not 500)', async () => {
  const res = await req('GET', '/auth/reauth?redirect_to=%2Fw%2Freauth-sso%2Fsettings');
  assert.equal(res.status, 303, res.text);
  assert.match(res.location, /^\/login\?redirect_to=/);
});

test('PC-LIVE-03: SSO reauth marker records reauth_at and satisfies the purge reauth guard', async () => {
  const before = await sessionRow(session.cookie);
  assert.equal(before.reauth_at, null);

  const reauthed = await ssoLogin('sub_reauth_sso', 'reauth-sso@example.com', {
    redirect_to: '/w/reauth-sso/settings',
    reauth: '1',
  });
  const row = await sessionRow(reauthed.cookie);
  assert.ok(row.reauth_at, 'reauth_at recorded on the new session');
  assert.equal(row.reauth_used_at, null);

  const apiSession = await req('GET', '/api/session', { cookie: reauthed.cookie });
  assert.equal(apiSession.status, 200, apiSession.text);
  const del = await req('DELETE', '/api/workspaces/ws_reauth_sso?confirm=reauth-sso', {
    cookie: reauthed.cookie,
    headers: { 'x-csrf-token': apiSession.json.csrf_token },
    body: { delete_now: true },
  });
  // Passed the re-auth guard; blocked by the next guard (no fresh export).
  assert.equal(del.status, 409, del.text);
  assert.equal(del.json.code, 'export_required');
});

test('PC-LIVE-03: /auth/sso without reauth marker does not set reauth_at', async () => {
  const plain = await ssoLogin('sub_reauth_sso', 'reauth-sso@example.com');
  const row = await sessionRow(plain.cookie);
  assert.equal(row.reauth_at, null);
});
