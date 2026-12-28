// Spaces M0.6 re-auth: /auth/reauth starts Google OIDC with max_age=0, records
// reauth_at server-side on the bound session, and rejects a different session.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { hashSessionId, verifySessionCookieValue } from '../lib/auth.mjs';
const OIDC_COOKIE = '__Host-spaces_oidc';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-reauth-'));
const SSO_KEY = 'test-spaces-m06-reauth-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-m06-reauth-session-secret-0123456789abcdef';

process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const fake = createFakeOidc();
const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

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
  return {
    status: res.status,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email) {
  const token = signSpacesServiceToken({ sub, email, name: email.split('@')[0] }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie);
  return { cookie };
}

const user = await store.upsertUser({ googleSub: 'sub_reauth', email: 'reauth@example.com', name: 'Reauth' });
await store.createWorkspace({ id: 'ws_r', name: 'Reauth', slug: 'reauth', ownerUserId: user.id });
const sessionA = await ssoLogin('sub_reauth', 'reauth@example.com');
const sessionB = await ssoLogin('sub_reauth', 'reauth@example.com');

function idHash(cookie) {
  return hashSessionId(verifySessionCookieValue(cookie.split('=')[1], SESSION_SECRET));
}

test('reauth uses max_age=0, binds the session, and records reauth_at', async () => {
  const start = await req('GET', '/auth/reauth?redirect_to=%2Fw%2Freauth%2Fsettings', { cookie: sessionA.cookie });
  assert.equal(start.status, 302, start.text);
  assert.match(start.location, /max_age=0/);
  const state = stateFromAuthUrl(start.location);
  const oidcCookie = cookieFrom(start, OIDC_COOKIE);
  assert.ok(oidcCookie);

  fake.setClaimsForState(state, { sub: 'sub_reauth', email: 'reauth@example.com', email_verified: true, name: 'Reauth' });
  const callback = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: `${sessionA.cookie}; ${oidcCookie}`,
  });
  assert.equal(callback.status, 303, callback.text);
  assert.equal(callback.location, '/w/reauth/settings');
  const session = await store.getSession(idHash(sessionA.cookie));
  assert.ok(session.reauth_at, 'reauth_at recorded server-side');
  assert.equal(session.reauth_used_at, null);

  // The other session is not re-authed.
  const other = await store.getSession(idHash(sessionB.cookie));
  assert.equal(other.reauth_at, null);
});

test('reauth state is bound to the session that started it', async () => {
  const start = await req('GET', '/auth/reauth?redirect_to=%2Fw%2Freauth%2Fsettings', { cookie: sessionA.cookie });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const oidcCookie = cookieFrom(start, OIDC_COOKIE);
  fake.setClaimsForState(state, { sub: 'sub_reauth', email: 'reauth@example.com', email_verified: true });
  const callback = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: `${sessionB.cookie}; ${oidcCookie}`,
  });
  assert.equal(callback.status, 403, callback.text);
  const sessionBRow = await store.getSession(idHash(sessionB.cookie));
  assert.equal(sessionBRow.reauth_at, null);
});

test('reauth requires a session', async () => {
  const res = await req('GET', '/auth/reauth?redirect_to=%2Fw%2Freauth%2Fsettings');
  assert.equal(res.status, 303, res.text);
  assert.match(res.location, /^\/login/);
});
