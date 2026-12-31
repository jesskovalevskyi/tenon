// GA4 branch: TENON_GA_ID set (and TENON_GTM_ID unset) renders gtag.js plus an
// inline config snippet and allows the GA origins in the CSP.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startAnalyticsHarness, directive } from './helpers/analytics-harness.mjs';

const GA_ID = 'G-KB6HLT4G03';
const { req, login, close } = await startAnalyticsHarness('ga', { TENON_GA_ID: GA_ID });
after(close);

function assertGaPage(res, label) {
  assert.equal(res.status, 200, `${label}: status`);
  const html = res.text;
  const csp = res.headers.get('content-security-policy') || '';

  const head = html.slice(0, html.indexOf('</head>'));
  assert.ok(
    head.includes(`<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}"></script>`),
    `${label}: gtag.js loader in head`,
  );
  const inline = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((body) => body.includes('gtag('));
  assert.equal(inline.length, 1, `${label}: one inline gtag config script`);
  const body = inline[0];
  assert.match(body, /window\.dataLayer = window\.dataLayer \|\| \[\]/);
  assert.match(
    body,
    /gtag\('consent', 'default', \{ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'\}\)/,
    `${label}: Consent Mode v2 default`,
  );
  assert.ok(body.includes(`gtag('config', '${GA_ID}')`), `${label}: measurement id configured`);
  assert.ok(
    html.indexOf(`<script>${body}</script>`) < html.indexOf(`<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}">`),
    `${label}: consent default before gtag.js loader`,
  );

  const expectedHash = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const scriptSrc = directive(csp, 'script-src');
  assert.ok(scriptSrc.includes(`'sha256-${expectedHash}'`), `${label}: CSP hashes the gtag inline script`);
  assert.ok(scriptSrc.includes('https://www.googletagmanager.com'), `${label}: script-src allows gtag.js`);
  assert.doesNotMatch(scriptSrc, /unsafe-inline/, `${label}: no unsafe-inline`);

  const connectSrc = directive(csp, 'connect-src');
  assert.ok(connectSrc.includes("'self'"), `${label}: connect-src keeps self (Flows UI fetches)`);
  assert.ok(connectSrc.includes('https://*.google-analytics.com'), `${label}: connect-src GA`);
  assert.ok(connectSrc.includes('https://*.analytics.google.com'), `${label}: connect-src GA analytics`);
  const imgSrc = directive(csp, 'img-src');
  assert.ok(imgSrc.includes('https://*.google-analytics.com'), `${label}: img-src GA`);
  assert.ok(imgSrc.includes('https://www.googletagmanager.com'), `${label}: img-src gtag`);
  assert.ok(imgSrc.includes("'self' data:"), `${label}: img-src keeps existing sources`);

  assert.doesNotMatch(html, /<noscript><iframe/, `${label}: no GTM noscript iframe`);
  assert.doesNotMatch(html, /gtm\.js\?id=/, `${label}: no GTM snippet`);

  assert.match(html, /id="tenon-consent-banner"/, `${label}: consent banner markup`);
  assert.match(html, /<script src="\/assets\/consent\.js"><\/script>/, `${label}: external consent script`);
  assert.match(html, /data-cookie-settings>Cookie settings<\/a>/, `${label}: cookie settings link`);
}

test('GA4 gtag snippet and CSP are present on /, /login, /privacy, /terms', async () => {
  for (const [path, label] of [['/', 'landing'], ['/signup', 'signup'], ['/login', 'login'], ['/privacy', 'privacy'], ['/terms', 'terms']]) {
    assertGaPage(await req('GET', path), label);
  }
});

test('GA4 gtag snippet and CSP are present on a workspace page', async () => {
  const { res } = await login('ga.user@example.com', { sub: 'sub_ga', name: 'Ga User' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/ga-user/');
  const cookie = res.setCookies.find((c) => c.startsWith('__Host-tenon_session=')).split(';')[0];

  const workspace = await req('GET', '/w/ga-user/', { cookie });
  assertGaPage(workspace, 'workspace');
});
