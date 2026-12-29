// Spaces analytics: the shared GTM container snippet, Consent Mode v2 defaults,
// consent banner/script and CSP treatment on HTML pages; JSON routes stay clean.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const GTM_ID = 'GTM-53TVQKXN';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-analytics-'));

process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = 'test-spaces-analytics-sso-key-0123456789abcdef0123456789';
process.env.SPACES_SESSION_SECRET = 'test-spaces-analytics-session-secret-0123456789abcdef0123456789';
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
process.env.TENON_GTM_ID = GTM_ID;
delete process.env.TENON_GA_ID;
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

async function req(method, pathname, headers = {}) {
  const res = await fetch(base + pathname, { method, headers, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function directive(csp, name) {
  return csp.split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name} `)) || '';
}

test('Spaces HTML carries the shared GTM snippet, consent banner and CSP hashes', async () => {
  const res = await req('GET', '/not-a-route', { accept: 'text/html' });
  assert.equal(res.status, 404, res.text.slice(0, 200));
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = res.text;
  const csp = res.headers.get('content-security-policy') || '';

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((body) => body.includes('gtm.start'));
  assert.equal(scripts.length, 1, 'exactly one GTM inline script');
  const body = scripts[0];
  assert.ok(body.includes(`'${GTM_ID}'`), 'shared container id');
  assert.match(body, /gtag\('consent', 'default', \{ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'\}\)/);
  assert.ok(body.indexOf("gtag('consent', 'default'") < body.indexOf("'gtm.start'"), 'consent default before gtm.js');
  assert.match(html, new RegExp(`<noscript><iframe src="https://www\\.googletagmanager\\.com/ns\\.html\\?id=${GTM_ID}"`));
  assert.match(html, /id="tenon-consent-banner"/);
  assert.match(html, /<script src="\/assets\/consent\.js"><\/script>/);
  assert.match(html, /data-cookie-settings>Cookie settings<\/a>/);
  assert.doesNotMatch(html, /gtag\/js/);

  const hash = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const scriptSrc = directive(csp, 'script-src');
  assert.ok(scriptSrc.includes(`'sha256-${hash}'`), 'CSP hashes the GTM snippet');
  assert.ok(scriptSrc.includes('https://www.googletagmanager.com'), 'CSP allows GTM script');
  assert.ok(directive(csp, 'img-src').includes('https://www.googletagmanager.com'));
  assert.ok(directive(csp, 'connect-src').includes('https://*.analytics.google.com'));
  assert.equal(directive(csp, 'frame-src'), 'frame-src https://www.googletagmanager.com');
});

test('Spaces consent script is served and JSON responses have no analytics', async () => {
  const js = await req('GET', '/assets/consent.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') || '', /application\/javascript/);
  assert.match(js.text, /tenon_consent/);

  const login = await req('GET', '/login');
  assert.equal(login.status, 303);
  assert.doesNotMatch(login.text, /googletagmanager|tenon-consent-banner|GTM-53TVQKXN/);

  const health = await req('GET', '/health');
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type') || '', /application\/json/);
  assert.doesNotMatch(health.text, /googletagmanager|tenon-consent-banner|GTM-53TVQKXN/);
});
