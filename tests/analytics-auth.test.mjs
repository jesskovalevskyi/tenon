// Auth analytics: the status HTML page gets the shared GTM container + consent
// treatment; health/JSON responses never render analytics.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';

const GTM_ID = 'GTM-53TVQKXN';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_GTM_ID = GTM_ID;
delete process.env.TENON_GA_ID;

const { server } = await import('../auth/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

async function req(method, pathname) {
  const res = await fetch(base + pathname, { method, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function directive(csp, name) {
  return csp.split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name} `)) || '';
}

test('Auth status page carries the shared GTM snippet, consent banner and CSP hashes', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  const html = res.text;
  const csp = res.headers.get('content-security-policy') || '';

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((body) => body.includes('gtm.start'));
  assert.equal(scripts.length, 1, 'exactly one GTM inline script');
  const body = scripts[0];
  assert.ok(body.includes(`'${GTM_ID}'`), 'shared container id');
  assert.match(body, /gtag\('consent', 'default', \{ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'\}\)/);
  assert.match(html, new RegExp(`<noscript><iframe src="https://www\\.googletagmanager\\.com/ns\\.html\\?id=${GTM_ID}"`));
  assert.match(html, /id="tenon-consent-banner"/);
  assert.match(html, /<script src="\/assets\/consent\.js"><\/script>/);
  assert.match(html, /data-cookie-settings>Cookie settings<\/a>/);

  const hash = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const scriptSrc = directive(csp, 'script-src');
  assert.ok(scriptSrc.includes(`'sha256-${hash}'`), 'CSP hashes the GTM snippet');
  assert.ok(scriptSrc.includes('https://www.googletagmanager.com'), 'CSP allows GTM script');
  assert.equal(directive(csp, 'frame-src'), 'frame-src https://www.googletagmanager.com');
});

test('Auth health JSON has no analytics and consent.js is served', async () => {
  const js = await req('GET', '/assets/consent.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') || '', /application\/javascript/);
  assert.match(js.text, /tenon_consent/);

  const health = await req('GET', '/health');
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type') || '', /application\/json/);
  assert.doesNotMatch(health.text, /googletagmanager|tenon-consent-banner|GTM-53TVQKXN/);
});
