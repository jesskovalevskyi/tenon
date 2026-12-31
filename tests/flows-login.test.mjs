// flows.tenon.page sign-in: one auth entry host (tasks.tenon.page), absolute
// return targets on tenon.page hosts only, shared session cookie across hosts,
// legacy host-only session cookie still accepted, logout clears both.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import {
  SESSION_COOKIE, SHARED_SESSION_COOKIE, OIDC_COOKIE, validateRedirectTo,
} from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-login-'));
const fake = createFakeOidc();
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'https://tasks.tenon.page';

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

async function req(method, pathname, { cookie, host, headers = {}, form } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (form !== undefined) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  if (host) h.host = host;
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const request = http.request({
      hostname: u.hostname, port: u.port, path: pathname, method, headers: h,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const rawCookies = res.headers['set-cookie'];
        resolve({
          status: res.statusCode,
          headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
          text,
          location: res.headers.location || null,
          setCookies: Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : []),
        });
      });
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function setCookieNamed(res, name) {
  return res.setCookies.find((c) => c.startsWith(`${name}=`)) || null;
}

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com', createdBy: 'cli', now });

test('validateRedirectTo accepts absolute https on tenon.page hosts only', () => {
  assert.equal(validateRedirectTo('https://flows.tenon.page/w/acme/flows?goal=g1'), 'https://flows.tenon.page/w/acme/flows?goal=g1');
  assert.equal(validateRedirectTo('https://tasks.tenon.page/w/acme/'), 'https://tasks.tenon.page/w/acme/');
  assert.equal(validateRedirectTo('https://tenon.page/security'), 'https://tenon.page/security');
  for (const bad of [
    'http://flows.tenon.page/w/acme/flows',
    'https://evil.example/w/acme/flows',
    // Host-suffix safety: neither a prefix nor a suffix trick may pass.
    'https://evil-tenon.page/w/acme/flows',
    'https://tenon.page.evil.com/w/acme/flows',
    'https://flows.tenon.page.evil.example/w/acme/flows',
    'https://nottenon.page/w/acme/flows',
    // https only, no other scheme.
    'ftp://flows.tenon.page/w/acme/flows',
    'ws://flows.tenon.page/w/acme/flows',
    'HTTPS://evil.example/w/acme/flows',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pass@flows.tenon.page/w/acme/flows',
    'https://flows.tenon.page:8443/w/acme/flows',
    '//flows.tenon.page/w/acme/flows',
    'https://flows.tenon.page/../etc/passwd',
  ]) {
    assert.equal(validateRedirectTo(bad), '/', bad);
  }
  // Relative paths keep working as before.
  assert.equal(validateRedirectTo('/w/acme/flows'), '/w/acme/flows');
});

test('flows.tenon.page sign-in hands off to tasks.tenon.page with an absolute flows return URL', async () => {
  const login = await req('GET', `/login?redirect_to=${encodeURIComponent('/w/acme/flows?goal=g1')}`, { host: 'flows.tenon.page' });
  assert.equal(login.status, 303, login.text);
  const expected = `https://tasks.tenon.page/login?redirect_to=${encodeURIComponent('https://flows.tenon.page/w/acme/flows?goal=g1')}`;
  assert.equal(login.location, expected);

  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/w/acme/flows')}`, { host: 'flows.tenon.page' });
  assert.equal(start.status, 303, start.text);
  assert.equal(start.location, `https://tasks.tenon.page/login?redirect_to=${encodeURIComponent('https://flows.tenon.page/w/acme/flows')}`);
  assert.equal(setCookieNamed(start, OIDC_COOKIE), null, 'no host-only OIDC cookie is set on the flows host');

  const bare = await req('GET', '/login', { host: 'flows.tenon.page' });
  assert.equal(bare.status, 303, bare.text);
  assert.equal(bare.location, `https://tasks.tenon.page/login?redirect_to=${encodeURIComponent('https://flows.tenon.page/')}`);

  const offsite = await req('GET', `/login?redirect_to=${encodeURIComponent('https://evil.example/phish')}`, { host: 'flows.tenon.page' });
  assert.equal(offsite.status, 303, offsite.text);
  assert.equal(offsite.location, `https://tasks.tenon.page/login?redirect_to=${encodeURIComponent('https://flows.tenon.page/')}`);
});

test('sign-in on tasks.tenon.page returns to the flows deep link and sets a shared session cookie', async () => {
  const target = 'https://flows.tenon.page/w/acme/flows?goal=g1';
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(target)}`, { host: 'tasks.tenon.page' });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = setCookieNamed(start, OIDC_COOKIE);
  assert.ok(rawOidc, 'binding cookie set on the tasks host');
  assert.match(rawOidc, /__Host-tenon_oidc=/, 'binding cookie stays host-only on tasks.tenon.page');
  fake.setClaimsForState(state, { sub: 'sub_alice', email: 'alice@example.com', email_verified: true, name: 'Alice' });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    host: 'tasks.tenon.page', headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  assert.equal(cb.location, target, 'lands back on the flows deep link');

  const shared = setCookieNamed(cb, SHARED_SESSION_COOKIE);
  assert.ok(shared, 'shared session cookie set');
  assert.match(shared, /^__Secure-tenon_session=/);
  assert.match(shared, /; Path=\//);
  assert.match(shared, /; HttpOnly/);
  assert.match(shared, /; SameSite=Lax/);
  assert.match(shared, /; Secure/);
  assert.match(shared, /; Domain=\.tenon\.page/);
  assert.equal(setCookieNamed(cb, SESSION_COOKIE), null, 'no host-only session cookie is set by the login flow');
  // Jess's review conditions: HttpOnly + Secure + SameSite=Lax + Domain=.tenon.page.
  for (const attr of [/; HttpOnly/, /; Secure/, /; SameSite=Lax/, /; Domain=\.tenon\.page/]) {
    assert.match(shared, attr);
  }

  // The same session is accepted on both hosts.
  const cookie = shared.split(';')[0];
  const onFlows = await req('GET', '/', { cookie, host: 'flows.tenon.page' });
  assert.equal(onFlows.status, 303, onFlows.text);
  assert.equal(onFlows.location, '/w/acme/flows');
  const flowsPage = await req('GET', '/w/acme/flows', { cookie, host: 'flows.tenon.page' });
  assert.equal(flowsPage.status, 200, flowsPage.text);
  assert.match(flowsPage.text, /<h1>Flows<\/h1>/);
  const onTasks = await req('GET', '/w/acme/', { cookie, host: 'tasks.tenon.page' });
  assert.equal(onTasks.status, 200, onTasks.text);
  assert.match(onTasks.text, /<h1>Goals<\/h1>/);
});

test('a legacy __Host-tenon_session cookie still signs the user in; logout clears both cookies', async () => {
  // Sign in normally, then present the same signed value under the legacy cookie name.
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('https://flows.tenon.page/w/acme/flows')}`, { host: 'tasks.tenon.page' });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = setCookieNamed(start, OIDC_COOKIE);
  fake.setClaimsForState(state, { sub: 'sub_alice', email: 'alice@example.com', email_verified: true, name: 'Alice' });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    host: 'tasks.tenon.page', headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const shared = setCookieNamed(cb, SHARED_SESSION_COOKIE);
  const value = shared.split(';')[0].slice(`${SHARED_SESSION_COOKIE}=`.length);
  const legacyCookie = `${SESSION_COOKIE}=${value}`;

  const onTasks = await req('GET', '/w/acme/', { cookie: legacyCookie, host: 'tasks.tenon.page' });
  assert.equal(onTasks.status, 200, 'legacy host-only cookie is still accepted');

  const sharedCookie = shared.split(';')[0];
  const page = await req('GET', '/w/acme/', { cookie: sharedCookie, host: 'tasks.tenon.page' });
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];
  const logout = await req('POST', '/logout', {
    cookie: sharedCookie,
    host: 'tasks.tenon.page',
    headers: { origin: 'https://tasks.tenon.page' },
    form: { _csrf: csrf },
  });
  assert.equal(logout.status, 303, logout.text);
  const clearedLegacy = setCookieNamed(logout, SESSION_COOKIE);
  const clearedShared = setCookieNamed(logout, SHARED_SESSION_COOKIE);
  assert.ok(clearedLegacy, 'legacy cookie cleared');
  assert.match(clearedLegacy, /Max-Age=0/);
  assert.ok(clearedShared, 'shared cookie cleared');
  assert.match(clearedShared, /Max-Age=0/);
  assert.match(clearedShared, /Domain=\.tenon\.page/);
  const after = await req('GET', '/w/acme/', { cookie: sharedCookie, host: 'tasks.tenon.page' });
  assert.equal(after.status, 303, 'revoked session redirects to login');
});

async function freshSessionCookies() {
  const target = 'https://flows.tenon.page/w/acme/flows?goal=g1';
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(target)}`, { host: 'tasks.tenon.page' });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = setCookieNamed(start, OIDC_COOKIE);
  fake.setClaimsForState(state, { sub: 'sub_alice', email: 'alice@example.com', email_verified: true, name: 'Alice' });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    host: 'tasks.tenon.page', headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const shared = setCookieNamed(cb, SHARED_SESSION_COOKIE);
  assert.ok(shared);
  const value = shared.split(';')[0].slice(`${SHARED_SESSION_COOKIE}=`.length);
  return { sharedPair: shared.split(';')[0], legacyPair: `${SESSION_COOKIE}=${value}` };
}

test('tsk_a17a65e91b62: legacy host-only session on tasks /login migrates to the shared cookie before the cross-host redirect', async () => {
  const { legacyPair } = await freshSessionCookies();
  const deepLink = 'https://flows.tenon.page/w/acme/flows?goal=g1';
  const login = await req('GET', `/login?redirect_to=${encodeURIComponent(deepLink)}`, {
    host: 'tasks.tenon.page', cookie: legacyPair,
  });
  assert.equal(login.status, 303, login.text);
  assert.equal(login.location, deepLink, 'redirects to the flows deep link');

  // Migration on read: the same session id is written as the shared cookie.
  const migrated = setCookieNamed(login, SHARED_SESSION_COOKIE);
  assert.ok(migrated, 'shared cookie set when the session came from the legacy cookie');
  assert.match(migrated, /; Domain=\.tenon\.page/);
  assert.match(migrated, /; HttpOnly/);
  assert.match(migrated, /; Secure/);
  assert.match(migrated, /; SameSite=Lax/);
  assert.equal(migrated.split(';')[0].slice(`${SHARED_SESSION_COOKIE}=`.length),
    legacyPair.slice(`${SESSION_COOKIE}=`.length), 'same signed session id');

  // The browser now has the shared cookie on flows.tenon.page: no loop.
  const flowsPage = await req('GET', '/w/acme/flows', {
    host: 'flows.tenon.page', cookie: migrated.split(';')[0],
  });
  assert.equal(flowsPage.status, 200, flowsPage.text);
  assert.match(flowsPage.text, /<h1>Flows<\/h1>/);
});

test('shared session on tasks /login redirects cross-host without re-setting the cookie', async () => {
  const { sharedPair } = await freshSessionCookies();
  const deepLink = 'https://flows.tenon.page/w/acme/flows?goal=g1';
  const login = await req('GET', `/login?redirect_to=${encodeURIComponent(deepLink)}`, {
    host: 'tasks.tenon.page', cookie: sharedPair,
  });
  assert.equal(login.status, 303, login.text);
  assert.equal(login.location, deepLink);
  assert.equal(setCookieNamed(login, SHARED_SESSION_COOKIE), null, 'no re-set needed for a shared session');
  assert.equal(setCookieNamed(login, SESSION_COOKIE), null);
});

test('flows /login with a shared session goes straight to the flows target', async () => {
  const { sharedPair } = await freshSessionCookies();
  const res = await req('GET', `/login?redirect_to=${encodeURIComponent('/w/acme/flows?goal=g1')}`, {
    host: 'flows.tenon.page', cookie: sharedPair,
  });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, 'https://flows.tenon.page/w/acme/flows?goal=g1');
});
