// Flows product host + Products menu: no Flows tab in tasks nav, Flows entry in
// Products menu, flows.tenon.page serves the Flows shell with Flows + Runs nav,
// tasks-host deep links redirect to flows host preserving slug.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-product-host-'));
const fake = createFakeOidc();
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';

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
  if (host) {
    h.host = host;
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
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, location: res.headers.get('location'), setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [] };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

async function login(email) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc);
  fake.setClaimsForState(state, { sub: 'sub_alice', email, email_verified: true, name: 'Alice' });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, { headers: { cookie: rawOidc.split(';')[0] } });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie);
  return cookie;
}

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com', createdBy: 'cli', now });
const cookie = await login('alice@example.com');

test('tasks pages drop the Flows tab and Products menu lists Tasks/Crew/Spaces/Context/Flows', async () => {
  const page = await req('GET', '/w/acme/', { cookie, host: 'tasks.tenon.page' });
  assert.equal(page.status, 200, page.text);
  const navStart = page.text.indexOf('<nav class="site-tabs"');
  const nav = page.text.slice(navStart, page.text.indexOf('</nav>', navStart));
  assert.doesNotMatch(nav, />Flows</, 'Flows tab is gone from tasks nav');
  assert.match(nav, />Goals</);
  assert.match(nav, />Inbox</);
  assert.match(nav, /href="\/w\/acme\/decisions">Inbox</);
  assert.match(nav, />Work log</);
  assert.match(nav, />Next work</);
  const menuStart = page.text.indexOf('<div class="product-panel">');
  const menu = page.text.slice(menuStart, page.text.indexOf('</div>', menuStart));
  const labels = [...menu.matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1].trim());
  assert.deepEqual(labels, ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.match(menu, /href="https:\/\/tasks\.tenon\.page" aria-current="page">Tasks</);
  assert.match(menu, /href="https:\/\/flows\.tenon\.page">Flows</);
  assert.match(menu, /href="https:\/\/crew\.tenon\.page">Crew</);
  assert.match(menu, /href="https:\/\/spaces\.tenon\.page">Spaces</);
  assert.match(menu, /href="https:\/\/context4\.tenon\.page">Context</);
});

test('tasks-host deep link redirects to flows.tenon.page with slug preserved', async () => {
  const res = await req('GET', '/w/acme/flows?x=1', { cookie, host: 'tasks.tenon.page' });
  assert.equal(res.status, 302, res.text);
  assert.equal(res.location, 'https://flows.tenon.page/w/acme/flows?x=1');
});

test('flows.tenon.page serves the Flows product shell with Flows + Runs nav', async () => {
  const page = await req('GET', '/w/acme/flows', { cookie, host: 'flows.tenon.page' });
  assert.equal(page.status, 200, page.text);
  const navStart = page.text.indexOf('<nav class="site-tabs"');
  const nav = page.text.slice(navStart, page.text.indexOf('</nav>', navStart));
  const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ['/w/acme/flows', '/w/acme/flows/runs']);
  assert.match(nav, />Flows</);
  assert.match(nav, />Runs</);
  assert.doesNotMatch(nav, />Goals</);
  assert.doesNotMatch(nav, />Decisions</);
  assert.doesNotMatch(nav, />Inbox</);
  assert.doesNotMatch(nav, />Work log</);
  assert.doesNotMatch(nav, />Next work</);
  const menuStart = page.text.indexOf('<div class="product-panel">');
  const menu = page.text.slice(menuStart, page.text.indexOf('</div>', menuStart));
  assert.match(menu, /href="https:\/\/flows\.tenon\.page" aria-current="page">Flows</);
  assert.match(page.text, /<h1>Flows<\/h1>/);

  const runs = await req('GET', '/w/acme/flows/runs', { cookie, host: 'flows.tenon.page' });
  assert.equal(runs.status, 200, runs.text);
  assert.match(runs.text, /<h1>Runs<\/h1>/);
  assert.match(runs.text, /href="\/w\/acme\/flows\/runs" aria-current="page">Runs<\/a>/);
});

test('flows.tenon.page root sends a signed-in user to their workspace Flows list', async () => {
  const root = await req('GET', '/', { cookie, host: 'flows.tenon.page' });
  assert.equal(root.status, 303, root.text);
  assert.equal(root.location, '/w/acme/flows');
});
