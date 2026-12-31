// tsk_a17a65e91b62 loop guard: when the shared cookie cannot be set (PUBLIC_URL is
// not a tenon.page host, e.g. staging on run.app), tasks /login must not bounce to
// another host it cannot hand the session to. It stays on this host instead.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, SHARED_SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-login-nodomain-'));
const fake = createFakeOidc();
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://localhost:3000';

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

function req(method, pathname, { cookie, host, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (host) h.host = host;
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const request = http.request({
      hostname: u.hostname, port: u.port, path: pathname, method, headers: h,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawCookies = res.headers['set-cookie'];
        resolve({
          status: res.statusCode,
          text: Buffer.concat(chunks).toString('utf8'),
          location: res.headers.location || null,
          setCookies: Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : []),
        });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

function setCookieNamed(res, name) {
  return res.setCookies.find((c) => c.startsWith(`${name}=`)) || null;
}

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com', createdBy: 'cli', now });

test('without a shared-cookie domain, tasks /login does not bounce to another host (no redirect loop)', async () => {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/w/acme/')}`, { host: 'localhost:3000' });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = setCookieNamed(start, OIDC_COOKIE);
  fake.setClaimsForState(state, { sub: 'sub_alice', email: 'alice@example.com', email_verified: true, name: 'Alice' });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    host: 'localhost:3000', headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  // No tenon.page PUBLIC_URL: the session cookie is host-only, no shared cookie.
  assert.equal(setCookieNamed(cb, SHARED_SESSION_COOKIE), null);
  const legacy = setCookieNamed(cb, SESSION_COOKIE);
  assert.ok(legacy, 'host-only session cookie set');

  const deepLink = 'https://flows.tenon.page/w/acme/flows';
  const cross = await req('GET', `/login?redirect_to=${encodeURIComponent(deepLink)}`, {
    host: 'tasks.tenon.page', cookie: legacy.split(';')[0],
  });
  assert.equal(cross.status, 303, cross.text);
  assert.equal(cross.location, '/', 'stays on this host instead of bouncing to flows without the cookie');
  assert.equal(setCookieNamed(cross, SHARED_SESSION_COOKIE), null, 'no shared cookie can be set without a domain');

  // A same-host relative target still redirects normally.
  const local = await req('GET', `/login?redirect_to=${encodeURIComponent('/w/acme/')}`, {
    host: 'tasks.tenon.page', cookie: legacy.split(';')[0],
  });
  assert.equal(local.status, 303, local.text);
  assert.equal(local.location, '/w/acme/');
});
