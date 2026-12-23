// Work log + Next work hosted UI against the Firestore emulator (real Admin SDK).
// Skips when FIRESTORE_EMULATOR_HOST is not set.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { clearEmulator } from './helpers/firestore-emulator.mjs';
import { registerWorkLogSuite } from './helpers/work-log-suite.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const skip = emulator ? false : 'FIRESTORE_EMULATOR_HOST not set';

const fake = createFakeOidc();
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'firestore';
process.env.TENON_FIRESTORE_PROJECT = 'tenon-worklog-emulator';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';

let server;
let store;
let base;
let started = false;

async function ensureServer() {
  if (started) return;
  const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
  setOidcProviderFactory(async () => fake.provider);
  const mod = await import('../server.mjs');
  server = mod.server;
  store = mod.store;
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await clearEmulator(store.db);
  started = true;
}

after(async () => {
  if (!started) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
});

async function req(method, pathname, { cookie, headers = {}, form, json } = {}) {
  await ensureServer();
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: parsed,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function loginCookie(email) {
  await ensureServer();
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  const oidcCookie = rawOidc.split(';')[0];
  fake.setClaimsForState(state, {
    sub: `sub_${email}`, email, email_verified: true, name: email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: oidcCookie },
  });
  assert.equal(cb.status, 303, cb.text);
  const rawSession = cb.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(rawSession, 'callback must set the session cookie');
  return rawSession.split(';')[0];
}

// Wrap test so every case ensures the emulator server is booted first.
const wrappedTest = (name, fn) => test(name, { skip }, async () => {
  await ensureServer();
  return fn();
});

if (!skip) await ensureServer();

registerWorkLogSuite({
  test: wrappedTest, assert, req, loginCookie, store, csrfFrom,
});
