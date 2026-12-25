// No analytics env: no snippet anywhere and the CSP is byte-for-byte what it was
// before GTM/GA support (only the refresh-script hash).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startAnalyticsHarness } from './helpers/analytics-harness.mjs';

const { req, login, close } = await startAnalyticsHarness('unset');
after(close);

function expectedCspFromWorkspace(html) {
  const refresh = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .find((body) => body.includes('setInterval'));
  assert.ok(refresh, 'refresh script present on workspace page');
  const hash = crypto.createHash('sha256').update(refresh, 'utf8').digest('base64');
  return `default-src 'self'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

test('unset: no analytics snippet, no noscript, CSP exactly unchanged', async () => {
  const { res } = await login('plain.user@example.com', { sub: 'sub_plain', name: 'Plain User' });
  assert.equal(res.status, 303, res.text);
  const cookie = res.setCookies.find((c) => c.startsWith('__Host-tenon_session=')).split(';')[0];
  const workspace = await req('GET', '/w/plain-user/', { cookie });
  assert.equal(workspace.status, 200);
  const expectedCsp = expectedCspFromWorkspace(workspace.text);

  for (const [path, label] of [['/', 'landing'], ['/login', 'login'], ['/privacy', 'privacy']]) {
    const page = await req('GET', path);
    assert.equal(page.status, 200, `${label}: status`);
    assert.doesNotMatch(page.text, /googletagmanager/, `${label}: no GTM`);
    assert.doesNotMatch(page.text, /google-analytics/, `${label}: no GA`);
    assert.doesNotMatch(page.text, /<noscript><iframe/, `${label}: no noscript iframe`);
    assert.doesNotMatch(page.text, /tenon-consent-banner/, `${label}: no consent banner`);
    assert.doesNotMatch(page.text, /\/assets\/consent\.js/, `${label}: no consent script`);
    assert.doesNotMatch(page.text, /data-cookie-settings/, `${label}: no cookie settings link`);
    assert.equal(page.headers.get('content-security-policy'), expectedCsp, `${label}: CSP unchanged`);
  }
  assert.equal(workspace.headers.get('content-security-policy'), expectedCsp, 'workspace: CSP unchanged');
  assert.doesNotMatch(workspace.text, /googletagmanager/, 'workspace: no GTM');
  assert.doesNotMatch(workspace.text, /<noscript><iframe/, 'workspace: no noscript iframe');
  assert.doesNotMatch(workspace.text, /tenon-consent-banner/, 'workspace: no consent banner');
  assert.doesNotMatch(workspace.text, /\/assets\/consent\.js/, 'workspace: no consent script');
  assert.doesNotMatch(workspace.text, /data-cookie-settings/, 'workspace: no cookie settings link');
});
