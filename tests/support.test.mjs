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
  assert.match(html, /Tenon is a small,\s+independently run service operated by Viacheslav Kovalevskyi\./);
  assert.match(html, /<a href="mailto:viacheslav@kovalevskyi\.com">viacheslav@kovalevskyi\.com<\/a>/);
  assert.match(html, /<a href="https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues">https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues<\/a>/);
  assert.match(html, /Do not include API keys, workspace content or\s+personal data in a public issue; email us instead\./);
  assert.match(html, /<a href="https:\/\/tasks\.tenon\.page">https:\/\/tasks\.tenon\.page<\/a>/);
  assert.match(html, /Settings &gt; API keys/);
  assert.match(html, /<a href="https:\/\/tenon\.page\/agents\.md">https:\/\/tenon\.page\/agents\.md<\/a>/);
  assert.match(html, /<h3>Delete a workspace<\/h3>/);
  assert.match(html, /from the workspace owner&#39;s\s+Google account address and ask us to delete the workspace\./);
  assert.match(html, /within 30\s+days, apart from records we must keep for security or legal reasons/);
  assert.match(html, /<h3>Delete your account<\/h3>/);
  assert.match(html, /from your account&#39;s Google\s+address and ask us to delete your account\. If a workspace you own has other members and no other\s+owner, we will first offer to transfer ownership to one of them\. We will delete your account and\s+any workspaces you still own, including data other members stored in them, within 30 days, apart\s+from records we must keep for security or legal reasons\./);
  assert.match(html, /<h3>Tenon for iOS<\/h3>/);
  assert.match(html, /The Tenon iOS app is a client for the same API\. Install it, then paste an API key created on the\s+website into the onboarding screen, and remove the key any time under Settings &gt; Remove API key\.\s+It requires iOS 17 or later and has no push notifications\./);
  assert.match(html, /<strong>Is Tenon free\?<\/strong> Yes\. Signing in with Google creates a free workspace; create an API key for you\s+and your agents under Settings &gt; API keys\./);
  assert.match(html, /How do I connect my agent\?/);
  assert.match(html, /What happens to my data if I stop using it\?/);
  assert.match(html, /You can export your workspace data at any time, and deletion requests\s+are completed within 30 days\./);
  assert.doesNotMatch(html, /Is there a free tier\?/);
  assert.doesNotMatch(html, /from an address with access to the workspace/);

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
  assert.match(page.text, /Effective date: 27 December 2026/);
  assert.match(page.text, /It covers https:\/\/tenon\.page, the Tenon API and the Tenon iOS\s+app\./);
  assert.match(
    page.text,
    /<strong>Tenon iOS app\.<\/strong> The Tenon iOS app has no sign-in of its own: you connect it with an API key\s+you create on the website\. It keeps that key on your device in the iOS Keychain, accessible\s+after first unlock on this device only, and sends it as a bearer token to the Tenon API\. The\s+app collects no analytics or telemetry and reads no advertising or device identifier\. Requests\s+from the app are logged as described under Technical data\./,
  );
  assert.match(page.text, /On the website, we set the cookies needed to keep you signed in:/);
  assert.match(page.text, /You can correct workspace settings on the website,\s+correct task and goal data through the API/);
  assert.doesNotMatch(page.text, /AfterFirstUnlockThisDeviceOnly/);
  assert.doesNotMatch(page.text, /We set the cookies needed to keep you signed in:/);

  const md = await req('GET', '/privacy.md');
  assert.equal(md.status, 200);
  assert.match(md.text, /Effective date: 27 December 2026/);
  assert.match(md.text, /It covers https:\/\/tenon\.page, the Tenon API and the Tenon iOS\napp\./);
  assert.match(
    md.text,
    /\*\*Tenon iOS app\.\*\* The Tenon iOS app has no sign-in of its own: you connect it with an API key\nyou create on the website\. It keeps that key on your device in the iOS Keychain, accessible\nafter first unlock on this device only, and sends it as a bearer token to the Tenon API\. The\napp collects no analytics or telemetry and reads no advertising or device identifier\. Requests\nfrom the app are logged as described under Technical data\./,
  );
});
