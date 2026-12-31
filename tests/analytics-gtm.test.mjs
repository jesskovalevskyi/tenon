// GTM branch: TENON_GTM_ID set renders the container snippet on every HTML page
// and adds the container origins plus the inline script hash to the CSP.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { startAnalyticsHarness, directive } from './helpers/analytics-harness.mjs';

const GTM_ID = 'GTM-53TVQKXN';
const { req, login, close, store } = await startAnalyticsHarness('gtm', { TENON_GTM_ID: GTM_ID });
after(close);

function assertGtmPage(res, label) {
  assert.equal(res.status, 200, `${label}: status`);
  const html = res.text;
  const csp = res.headers.get('content-security-policy') || '';

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((body) => body.includes('gtm.start'));
  assert.equal(scripts.length, 1, `${label}: exactly one GTM inline script`);
  const body = scripts[0];
  assert.match(body, /dataLayer/);
  assert.match(body, /https:\/\/www\.googletagmanager\.com\/gtm\.js\?id=/);
  assert.ok(body.includes(`'${GTM_ID}'`), `${label}: container id in snippet`);
  assert.match(
    body,
    /gtag\('consent', 'default', \{ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'\}\)/,
    `${label}: Consent Mode v2 default`,
  );
  assert.ok(
    body.indexOf("gtag('consent', 'default'") < body.indexOf("'gtm.start'"),
    `${label}: consent default pushed before gtm.js`,
  );
  assert.ok(html.indexOf(`<script>${body}</script>`) < html.indexOf('</head>'), `${label}: script in head`);

  const expectedHash = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const scriptSrc = directive(csp, 'script-src');
  assert.ok(scriptSrc.includes(`'sha256-${expectedHash}'`), `${label}: CSP hashes the GTM inline script`);
  assert.ok(scriptSrc.includes('https://www.googletagmanager.com'), `${label}: script-src allows GTM`);
  assert.doesNotMatch(scriptSrc, /unsafe-inline/, `${label}: no unsafe-inline`);
  assert.match(csp, /script-src 'self' 'sha256-[^']+' 'sha256-[^']+' https:\/\/www\.googletagmanager\.com/, `${label}: refresh + GTM hashes`);

  const connectSrc = directive(csp, 'connect-src');
  assert.ok(connectSrc.includes("'self'"), `${label}: connect-src keeps self (Flows UI fetches)`);
  assert.ok(connectSrc.includes('https://www.googletagmanager.com'), `${label}: connect-src GTM`);
  assert.ok(connectSrc.includes('https://*.google-analytics.com'), `${label}: connect-src GA`);
  assert.ok(connectSrc.includes('https://*.analytics.google.com'), `${label}: connect-src GA analytics`);
  const imgSrc = directive(csp, 'img-src');
  assert.ok(imgSrc.includes('https://www.googletagmanager.com'), `${label}: img-src GTM`);
  assert.ok(imgSrc.includes('https://*.google-analytics.com'), `${label}: img-src GA`);
  assert.ok(imgSrc.includes("'self' data:"), `${label}: img-src keeps existing sources`);
  assert.equal(directive(csp, 'frame-src'), 'frame-src https://www.googletagmanager.com', `${label}: frame-src`);

  assert.match(
    html,
    new RegExp(`<body[^>]*>\\s*<noscript><iframe src="https://www\\.googletagmanager\\.com/ns\\.html\\?id=${GTM_ID}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`),
    `${label}: noscript iframe right after body`,
  );
  assert.doesNotMatch(html, /gtag\/js/, `${label}: GTM branch does not also render gtag.js`);

  assert.match(html, /id="tenon-consent-banner"/, `${label}: consent banner markup`);
  assert.match(
    html,
    /We use Google Analytics to understand how this site is used\. You can accept or keep only the cookies needed to sign in\./,
    `${label}: consent banner text`,
  );
  assert.match(html, />Accept analytics<\/button>/, `${label}: accept button`);
  assert.match(html, />Necessary only<\/button>/, `${label}: necessary button`);
  assert.match(html, /<a href="\/privacy">Privacy<\/a>/, `${label}: privacy link`);
  assert.match(html, /<script src="\/assets\/consent\.js"><\/script>/, `${label}: external consent script`);
  assert.match(html, /data-cookie-settings>Cookie settings<\/a>/, `${label}: cookie settings link`);
}

test('GTM snippet, noscript, and CSP are present on /, /login, /privacy, /terms', async () => {
  for (const [path, label] of [['/', 'landing'], ['/signup', 'signup'], ['/login', 'login'], ['/privacy', 'privacy'], ['/terms', 'terms']]) {
    assertGtmPage(await req('GET', path), label);
  }
});

test('GET /assets/consent.js is served as JavaScript with the consent logic', async () => {
  const res = await req('GET', '/assets/consent.js');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.match(res.text, /tenon_consent/);
  assert.match(res.text, /gtag\('consent', 'update'/);
  assert.match(res.text, /Accept analytics|data-consent/);
  const head = await req('HEAD', '/assets/consent.js');
  assert.equal(head.status, 200);
  const post = await req('POST', '/assets/consent.js');
  assert.equal(post.status, 405);
});

test('GTM snippet, noscript, and CSP are present on a workspace page and error page', async () => {
  const { res } = await login('gtm.user@example.com', { sub: 'sub_gtm', name: 'Gtm User' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/gtm-user/');
  const cookie = res.setCookies.find((c) => c.startsWith('__Host-tenon_session=')).split(';')[0];

  const workspace = await req('GET', '/w/gtm-user/', { cookie });
  assertGtmPage(workspace, 'workspace');

  const missing = await req('GET', '/w/no-such-workspace/', { cookie });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(missing.text, /<h1>Not found<\/h1>/);
  assert.match(missing.text, /<noscript><iframe src="https:\/\/www\.googletagmanager\.com\/ns\.html\?id=GTM-53TVQKXN"/);
  const csp = missing.headers.get('content-security-policy') || '';
  assert.ok(directive(csp, 'script-src').includes('https://www.googletagmanager.com'), 'error page CSP allows GTM');
});

function assertConsentChrome(html, label) {
  assert.match(html, /id="tenon-consent-banner"/, `${label}: consent banner`);
  assert.match(html, /data-cookie-settings>Cookie settings<\/a>/, `${label}: cookie settings link`);
  assert.match(html, /<script src="\/assets\/consent\.js"><\/script>/, `${label}: consent script`);
}

test('consent banner and Cookie settings link appear on agents, message, not-invited, hosted, and chooser pages', async () => {
  const agents = await req('GET', '/agents.md', { headers: { accept: 'text/html' } });
  assert.equal(agents.status, 200);
  assert.match(agents.headers.get('content-type'), /text\/html/);
  assertConsentChrome(agents.text, 'agents page');

  const notInvited = await login('blocked@example.com', {
    sub: 'sub_blocked', name: 'Blocked', email_verified: false,
  });
  assert.equal(notInvited.res.status, 403, notInvited.res.text);
  assert.match(notInvited.res.text, /<h1>Not invited<\/h1>/);
  assertConsentChrome(notInvited.res.text, 'not-invited page');

  const msg = await login('msg.user@example.com', { sub: 'sub_msg', name: 'Msg User' });
  assert.equal(msg.res.status, 303, msg.res.text);
  const missing = await req('GET', '/w/no-such-workspace/', { cookie: msg.cookie });
  assert.equal(missing.status, 404);
  assert.match(missing.text, /That workspace does not exist\./);
  assertConsentChrome(missing.text, 'message page');

  for (const [path, label] of [
    ['/w/msg-user/settings', 'settings'],
    ['/w/msg-user/settings/members', 'members'],
    ['/w/msg-user/invites', 'invites'],
    ['/w/msg-user/settings/keys', 'keys'],
  ]) {
    const page = await req('GET', path, { cookie: msg.cookie });
    assert.equal(page.status, 200, `${label}: status`);
    assertConsentChrome(page.text, label);
  }

  const now = new Date().toISOString();
  await store.createWorkspace({
    id: 'ws_choice_a', name: 'Choice A', slug: 'choice-a',
    ownerEmail: 'chooser@example.com', createdBy: 'cli', now,
  });
  await store.createWorkspace({
    id: 'ws_choice_b', name: 'Choice B', slug: 'choice-b',
    ownerEmail: 'chooser@example.com', createdBy: 'cli', now,
  });
  const chooser = await login('chooser@example.com', { sub: 'sub_chooser', name: 'Chooser' });
  assert.equal(chooser.res.status, 303, chooser.res.text);
  const chooserPage = await req('GET', '/', { cookie: chooser.cookie });
  assert.equal(chooserPage.status, 200, chooserPage.text);
  assert.match(chooserPage.text, /\/w\/choice-a\//);
  assertConsentChrome(chooserPage.text, 'chooser page');
});

function runConsentScript(script, { choice = null, cookies = [], gtag = [] } = {}) {
  const jar = new Map();
  for (const c of cookies) jar.set(c.split('=')[0].trim(), c);
  const assignments = [];
  const localStorageData = new Map();
  if (choice) localStorageData.set('tenon_consent', choice);
  const handlers = {};
  const banner = {
    hidden: false,
    querySelector(sel) {
      if (sel === '[data-consent="granted"]') return { addEventListener: (event, fn) => { handlers.granted = fn; } };
      if (sel === '[data-consent="denied"]') return { addEventListener: (event, fn) => { handlers.denied = fn; } };
      return null;
    },
  };
  const document = {
    readyState: 'complete',
    getElementById: (id) => (id === 'tenon-consent-banner' ? banner : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    get cookie() { return [...jar.values()].join('; '); },
    set cookie(value) {
      assignments.push(value);
      const name = value.split('=')[0].trim();
      if (/Max-Age=0/i.test(value) || /expires=Thu, 01 Jan 1970/i.test(value)) jar.delete(name);
      else jar.set(name, value);
    },
  };
  const localStorage = {
    getItem: (k) => (localStorageData.has(k) ? localStorageData.get(k) : null),
    setItem: (k, v) => localStorageData.set(k, String(v)),
    removeItem: (k) => localStorageData.delete(k),
  };
  const window = {
    localStorage,
    location: { hostname: 'tenon.page' },
    gtag: (...args) => gtag.push(args),
  };
  vm.runInNewContext(script, { window, document, console });
  return { jar, assignments, handlers, banner, gtag, localStorageData };
}

test('choosing Necessary only clears existing _ga and _ga_* cookies for the current host', async () => {
  const res = await req('GET', '/assets/consent.js');
  assert.equal(res.status, 200);
  const gtag = [];
  const ctx = runConsentScript(res.text, {
    choice: 'granted',
    cookies: ['_ga=GA1.1.123', '_ga_ABC123=GS1.1.456', 'tenon_keep=1'],
    gtag,
  });
  assert.equal(gtag.length, 1, 'granted choice replayed on load');
  assert.equal(gtag[0][2].analytics_storage, 'granted');

  ctx.handlers.denied();
  assert.equal(ctx.localStorageData.get('tenon_consent'), 'denied');
  assert.equal(ctx.gtag.length, 2);
  assert.equal(ctx.gtag[1][1], 'update');
  assert.equal(ctx.gtag[1][2].analytics_storage, 'denied');
  assert.ok(!ctx.jar.has('_ga'), '_ga cleared');
  assert.ok(!ctx.jar.has('_ga_ABC123'), '_ga_* cleared');
  assert.ok(ctx.jar.has('tenon_keep'), 'unrelated cookie kept');
  assert.ok(ctx.assignments.some((a) => a.startsWith('_ga=; Max-Age=0')), 'expires _ga');
  assert.ok(ctx.assignments.some((a) => a.startsWith('_ga_ABC123=; Max-Age=0')), 'expires _ga_*');
  assert.ok(ctx.assignments.some((a) => a.includes('domain=.tenon.page')), 'clears host domain cookie');
  assert.equal(ctx.banner.hidden, true);
});
