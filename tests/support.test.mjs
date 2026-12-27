// Public /support page: unauthenticated HTML, sitemap entry, footer link, and
// the iOS app mention in the privacy policy. Hosted SQLite mode with a fake OIDC provider.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-support-'));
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
delete process.env.TENON_ALLOWED_EMAILS;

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

async function req(method, pathname, { cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers: h, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

async function login(email, claims) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, { email, email_verified: true, ...claims });
  return req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
}

test('public /support page is unauthenticated and carries the support content', async () => {
  const res = await req('GET', '/support');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');

  const html = res.text;
  assert.match(html, /<title>Support — Tenon<\/title>/);
  assert.match(html, /<link rel="canonical" href="http:\/\/tenon\.test\/support">/);
  assert.match(html, /<meta property="og:url" content="http:\/\/tenon\.test\/support">/);
  assert.match(html, /<h1>Support<\/h1>/);
  assert.match(html, /viacheslav@kovalevskyi\.com/);
  assert.match(html, /<a href="https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues">https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues<\/a>/);
  assert.match(html, /<a href="https:\/\/tenon\.page">https:\/\/tenon\.page<\/a>/);
  assert.match(html, /Settings &gt; API keys/);
  assert.match(html, /<a href="https:\/\/tenon\.page\/agents\.md">https:\/\/tenon\.page\/agents\.md<\/a>/);
  assert.match(html, /within 30 days/);
  assert.match(html, /Is there a free tier\?/);
  assert.match(html, /How do I connect my agent\?/);
  assert.match(html, /What happens to my data if I stop using it\?/);

  const head = await req('HEAD', '/support');
  assert.equal(head.status, 200);
  const post = await req('POST', '/support', { json: {} });
  assert.equal(post.status, 405);
});

test('sitemap includes /support', async () => {
  const sitemap = await req('GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.text, /<loc>http:\/\/tenon\.test\/support<\/loc>/);
});

test('every public footer and the workspace footer link /support', async () => {
  for (const pathname of ['/', '/signup', '/login', '/privacy', '/terms', '/support', '/agents.md']) {
    const headers = pathname === '/agents.md' ? { accept: 'text/html' } : {};
    const page = await req('GET', pathname, { headers });
    assert.equal(page.status, 200, `${pathname}: status`);
    assert.match(page.text, /<a href="\/support">Support<\/a>/, `${pathname}: support link`);
  }

  const res = await login('support.user@example.com', { sub: 'sub_support', name: 'Support User' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  const workspacePage = await req('GET', '/w/support-user/', { cookie });
  assert.equal(workspacePage.status, 200);
  assert.match(workspacePage.text, /<a href="\/support">Support<\/a>/);
});

test('privacy policy covers the iOS app and its key handling', async () => {
  const page = await req('GET', '/privacy');
  assert.equal(page.status, 200);
  assert.match(page.text, /It covers https:\/\/tenon\.page, the Tenon API and the Tenon iOS app\./);
  assert.match(
    page.text,
    /The Tenon iOS app stores the API key in the iOS Keychain \(AfterFirstUnlockThisDeviceOnly\), sends it as a bearer token to the Tenon API, has no analytics or telemetry SDK, and reads no advertising or device identifier\./,
  );

  const md = await req('GET', '/privacy.md');
  assert.equal(md.status, 200);
  assert.match(md.text, /It covers https:\/\/tenon\.page, the Tenon API and the Tenon iOS\napp\./);
  assert.match(
    md.text,
    /The Tenon iOS app stores the API key in the iOS Keychain\n\(AfterFirstUnlockThisDeviceOnly\), sends it as a bearer token to the Tenon API, has no analytics or\ntelemetry SDK, and reads no advertising or device identifier\./,
  );
});
