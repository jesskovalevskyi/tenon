// Invalid TENON_GTM_ID / TENON_GA_ID values are ignored: no snippet and the CSP
// stays exactly as it is with analytics unset.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startAnalyticsHarness } from './helpers/analytics-harness.mjs';

const { req, login, close } = await startAnalyticsHarness('invalid', {
  TENON_GTM_ID: 'GTM-bad id!',
  TENON_GA_ID: 'not-a-ga-id',
});
after(close);

test('invalid ids are ignored: no snippet and CSP unchanged', async () => {
  const { res } = await login('invalid.user@example.com', { sub: 'sub_invalid', name: 'Invalid User' });
  assert.equal(res.status, 303, res.text);
  const cookie = res.setCookies.find((c) => c.startsWith('__Host-tenon_session=')).split(';')[0];
  const workspace = await req('GET', '/w/invalid-user/', { cookie });
  assert.equal(workspace.status, 200);
  const refresh = [...workspace.text.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .find((body) => body.includes('setInterval'));
  const hash = crypto.createHash('sha256').update(refresh, 'utf8').digest('base64');
  const expectedCsp = `default-src 'self'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;

  for (const [path, label] of [['/', 'landing'], ['/login', 'login'], ['/privacy', 'privacy']]) {
    const page = await req('GET', path);
    assert.equal(page.status, 200, `${label}: status`);
    assert.doesNotMatch(page.text, /googletagmanager/, `${label}: no GTM`);
    assert.doesNotMatch(page.text, /google-analytics/, `${label}: no GA`);
    assert.doesNotMatch(page.text, /<noscript><iframe/, `${label}: no noscript iframe`);
    assert.equal(page.headers.get('content-security-policy'), expectedCsp, `${label}: CSP unchanged`);
  }
  assert.equal(workspace.headers.get('content-security-policy'), expectedCsp, 'workspace: CSP unchanged');
});
