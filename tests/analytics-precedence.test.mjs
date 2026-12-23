// Precedence: when both TENON_GTM_ID and TENON_GA_ID are set, only the GTM
// container snippet is rendered so GA4 is not double-counted.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startAnalyticsHarness, directive } from './helpers/analytics-harness.mjs';

const GTM_ID = 'GTM-53TVQKXN';
const GA_ID = 'G-KB6HLT4G03';
const { req, close } = await startAnalyticsHarness('precedence', {
  TENON_GTM_ID: GTM_ID,
  TENON_GA_ID: GA_ID,
});
after(close);

test('both ids set: GTM snippet only, no gtag.js, CSP allows GTM', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  const html = res.text;
  assert.match(html, /<script>[\s\S]*gtm\.start[\s\S]*<\/script>/);
  assert.ok(html.includes(`'${GTM_ID}'`), 'GTM container id present');
  assert.match(html, /<noscript><iframe src="https:\/\/www\.googletagmanager\.com\/ns\.html\?id=GTM-53TVQKXN"/);
  assert.doesNotMatch(html, /gtag\/js/, 'no gtag.js loader');
  assert.doesNotMatch(html, new RegExp(GA_ID), 'GA measurement id not rendered');

  const csp = res.headers.get('content-security-policy') || '';
  assert.ok(directive(csp, 'script-src').includes('https://www.googletagmanager.com'));
  assert.equal(directive(csp, 'frame-src'), 'frame-src https://www.googletagmanager.com');
});
