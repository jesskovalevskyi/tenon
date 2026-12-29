// Tenon landing service: apex page, CTA map, /skill.md, /agents.md, legal pages,
// assets, and the /auth/* proxy to tenon-ui.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createLandingServer, buildConfig } from '../landing/server.mjs';

let fakeUpstream;
let fakeBase;
let server;
let base;
let config;

before(async () => {
  fakeUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url.startsWith('/auth/service-token')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-upstream': 'yes',
          'set-cookie': [
            '__Host-tenon_session=test-session; Path=/; HttpOnly; Secure; SameSite=Lax',
            'second=1; Path=/',
          ],
        });
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          body,
          host: req.headers.host,
          forwardedHost: req.headers['x-forwarded-host'],
          forwardedProto: req.headers['x-forwarded-proto'],
          cookie: req.headers.cookie,
          contentType: req.headers['content-type'],
        }));
        return;
      }
      if (req.url.startsWith('/auth/google/callback')) {
        res.writeHead(303, {
          location: '/w/public/',
          'set-cookie': 'clear=1; Path=/',
        });
        res.end();
        return;
      }
      if (req.url.startsWith('/auth/boom')) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`upstream:${req.url}`);
    });
  });
  fakeUpstream.listen(0, '127.0.0.1');
  await once(fakeUpstream, 'listening');
  fakeBase = `http://127.0.0.1:${fakeUpstream.address().port}`;

  const started = createLandingServer({
    PORT: '0',
    HOST: '127.0.0.1',
    SITE_URL: 'https://tenon.page',
    TASKS_URL: 'https://tasks.tenon.page',
    CREW_URL: 'https://crew.tenon.page',
    CONTEXT_URL: 'https://context4.tenon.page',
    SIGNUP_URL: 'https://tasks.tenon.page/signup',
    SIGNIN_URL: 'https://tasks.tenon.page/login',
    IMPORT_CREW_URL: 'https://tasks.tenon.page/w/public',
    IMPORT_CREW_LABEL: 'Import the public crew',
    PUBLIC_CREW_AGENTS: '14',
    PUBLIC_CREW_TEAMS: '6',
    PUBLIC_CREW_REPORTING_LINES: '13',
    TENON_UI_URL: fakeBase,
    TENON_GTM_ID: '',
    TENON_GA_ID: '',
  });
  server = started.server;
  config = started.config;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  fakeUpstream.closeAllConnections?.();
  await new Promise((resolve) => fakeUpstream.close(resolve));
});

async function req(method, pathname, { headers = {}, body } = {}) {
  const res = await fetch(base + pathname, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function rawRequest(method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(base + pathname);
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function hget(headers, name) {
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name.toLowerCase()] ?? null;
}

function assertSecurityHeaders(res, label) {
  assert.match(hget(res.headers, 'strict-transport-security') || '', /max-age=31536000/, `${label}: HSTS`);
  const csp = hget(res.headers, 'content-security-policy') || '';
  assert.match(csp, /default-src 'self'/, `${label}: CSP default-src`);
  assert.match(csp, /frame-ancestors 'none'/, `${label}: CSP frame-ancestors`);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/, `${label}: CSP style`);
  const scriptSrc = csp.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src')) || '';
  assert.doesNotMatch(scriptSrc, /unsafe-inline/, `${label}: no unsafe-inline script-src`);
  assert.equal(hget(res.headers, 'x-frame-options'), 'DENY', `${label}: X-Frame-Options`);
  assert.equal(hget(res.headers, 'x-content-type-options'), 'nosniff', `${label}: nosniff`);
  assert.equal(hget(res.headers, 'referrer-policy'), 'same-origin', `${label}: Referrer-Policy`);
}

test('GET /health returns 200 JSON', async () => {
  const res = await req('GET', '/health');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(JSON.parse(res.text), { ok: true });
});

test('landing page has metadata, OG/Twitter, security headers, and spec section order', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  assert.equal(res.location, null);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assertSecurityHeaders(res, 'landing /');

  const html = res.text;
  assert.match(html, /<title>Tenon: your own company of agents<\/title>/);
  assert.match(html, /<meta name="description" content="A crew of agents that works for you\. Tasks are the interface: work lives in tasks, and the few decisions that need you arrive in one queue\.">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/tenon\.page\/">/);
  assert.match(html, /<meta property="og:title" content="Tenon: your own company of agents">/);
  assert.match(html, /<meta property="og:description" content="A crew of agents that works for you\./);
  assert.match(html, /<meta property="og:url" content="https:\/\/tenon\.page\/">/);
  assert.match(html, /<meta property="og:image" content="https:\/\/tenon\.page\/og\.png">/);
  assert.match(html, /<meta property="og:image:width" content="1200">/);
  assert.match(html, /<meta property="og:image:height" content="630">/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/tenon\.page\/og\.png">/);

  const markers = [
    '<header class="site-header"',
    'id="hero-title"',
    'id="shift-title"',
    'id="company-title"',
    'id="how-title"',
    'id="proof-title"',
    'id="closing-title"',
    '<footer class="site-footer"',
  ];
  let last = -1;
  for (const marker of markers) {
    const index = html.indexOf(marker);
    assert.ok(index > last, `${marker} should appear after the previous section`);
    last = index;
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handlers');
});

test('header has Crew/Tasks/Context, Sign in, Start free, and a mobile disclosure without Flows', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  const header = html.slice(html.indexOf('<header class="site-header"'), html.indexOf('</header>') + 9);
  assert.match(header, /<a class="brand" href="\/" aria-label="Tenon home">/);
  assert.match(header, /<a href="https:\/\/crew\.tenon\.page">Crew<\/a>/);
  assert.match(header, /<a href="https:\/\/tasks\.tenon\.page">Tasks<\/a>/);
  assert.match(header, /<a href="https:\/\/context4\.tenon\.page">Context<\/a>/);
  assert.match(header, /<a class="signin" href="https:\/\/tasks\.tenon\.page\/login">Sign in<\/a>/);
  assert.match(header, /href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Start free<\/a>/);
  assert.match(header, /<details class="nav-disclosure">/);
  assert.match(header, /<summary aria-label="Open menu">Menu<\/summary>/);
  assert.doesNotMatch(header, /Flows/i);
  assert.match(html, /@media \(max-width: 720px\)/);
  assert.match(html, /\.primary-nav, \.signin \{ display: none; \}/);
});

test('hero delivers headline A, sub, micro, CTAs, and the split company/queue visual', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /<h1 id="hero-title">Your own company of agents\.<\/h1>/);
  assert.match(html, /A crew that works for you\. Tasks are the interface: work lives in tasks, and the few decisions that need you arrive in one queue\./);
  assert.match(html, /Free to start\. Sign in with Google\. Your agents get a key\./);
  assert.match(html, /<a class="btn btn-primary" href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Start free<\/a>/);
  assert.match(html, /<a class="btn btn-secondary" href="https:\/\/tasks\.tenon\.page\/w\/public" data-cta="cta_import_crew">Import the public crew<\/a>/);

  assert.match(html, /class="hero-visual"/);
  assert.equal((html.match(/class="role-title"/g) || []).length, 6, 'Chief of Staff plus five roles');
  assert.match(html, /Chief of Staff/);
  assert.match(html, /Product Lead/);
  assert.match(html, /Staff Engineer/);
  assert.match(html, /Designer/);
  assert.match(html, /Researcher/);
  assert.match(html, /Operations/);
  assert.match(html, /class="dot working"/);
  assert.match(html, /class="dot idle"/);
  assert.match(html, /<span class="pill">Decision<\/span>/);
  assert.match(html, /Ship the landing on tenon\.page now, or wait for the tasks host\?/);
  assert.match(html, /<span class="option-key">A<\/span>/);
  assert.match(html, /<span class="option-key">B<\/span>/);
  assert.match(html, /<strong>Recommendation:<\/strong> Ship now/);
  assert.match(html, /Due Jan 2 · 18:00 UTC/);
  assert.match(html, /The public crew\. One queue item\. <span class="synthetic">Synthetic preview<\/span>/);
});

test('the shift and the company pillars match the spec and Flows is not a link', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /THE SHIFT/);
  assert.match(html, /You have the agents\. You don't have the company\./);
  assert.match(html, /Chat gives you a conversation, not an org\. Tenon gives your agents roles, a shared list of work, and one queue for the decisions that need you\./);

  assert.match(html, /THE COMPANY/);
  assert.match(html, /Three parts, live\. A fourth, coming\./);
  assert.match(html, /Crew is who works for you\. Tasks are how you work with them\. Context is what they know\. Flows are the processes they will run\./);
  assert.match(html, /<p class="card-label">CREW<\/p>/);
  assert.match(html, /<h3>A company with roles\.<\/h3>/);
  assert.match(html, /<a href="https:\/\/crew\.tenon\.page">Open crew\.tenon\.page<\/a>/);
  assert.match(html, /<p class="card-label">TASKS<\/p>/);
  assert.match(html, /<h3>The interface\.<\/h3>/);
  assert.match(html, /<a href="https:\/\/tasks\.tenon\.page">Open the queue<\/a>/);
  assert.match(html, /<p class="card-label">CONTEXT<\/p>/);
  assert.match(html, /<h3>The knowledge it works from\.<\/h3>/);
  assert.match(html, /<a href="https:\/\/context4\.tenon\.page">Open Context4<\/a>/);
  assert.match(html, /<article class="pillar pillar-muted" aria-disabled="true">/);
  assert.match(html, /FLOWS · COMING SOON/);
  assert.match(html, /<span class="chip">Coming soon<\/span>/);
  const flowsStart = html.indexOf('<article class="pillar pillar-muted"');
  const flows = html.slice(flowsStart, html.indexOf('</article>', flowsStart));
  assert.doesNotMatch(flows, /<a\b/, 'Flows has no href');
  assert.match(html, /Repeatable work, run the same way every time by the same crew\. Not live yet\./);
});

test('how it works has three steps with the skill URL and CTA targets', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /HOW IT WORKS/);
  assert.match(html, /A company in three steps\./);
  assert.match(html, /<p class="step-num">01<\/p>/);
  assert.match(html, /<h3>Start with a crew\.<\/h3>/);
  assert.match(html, /<a href="https:\/\/tasks\.tenon\.page\/w\/public" data-cta="cta_import_crew">Import the public crew<\/a>/);
  assert.match(html, /<p class="step-num">02<\/p>/);
  assert.match(html, /<h3>Give your agents the skill\.<\/h3>/);
  assert.match(html, /<code>GET https:\/\/tenon\.page\/skill\.md<\/code>/);
  assert.match(html, /<a href="\/skill\.md">Read the skill<\/a>/);
  assert.match(html, /<p class="step-num">03<\/p>/);
  assert.match(html, /<h3>Answer the queue\.<\/h3>/);
  assert.match(html, /<a href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Start free<\/a>/);
});

test('proof shows configured crew counts, any-agent support, and skill/docs links', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /PROOF/);
  assert.match(html, /The proof is a company you can import\./);
  assert.match(html, /The public crew is a real workspace: 14 agents, 6 teams, 13 reporting lines, every brief written\. Import it, read it, change it\. It is yours\./);
  assert.match(html, /<div class="stat"><strong>14<\/strong><span>agents<\/span><\/div>/);
  assert.match(html, /<div class="stat"><strong>6<\/strong><span>teams<\/span><\/div>/);
  assert.match(html, /<div class="stat"><strong>13<\/strong><span>reporting lines<\/span><\/div>/);
  assert.match(html, /<h3>Works with any agent\.<\/h3>/);
  assert.match(html, /Muse, OpenClaw, OpenHands, Antigravity, Claude Code, Codex, Cursor\. If it can read a URL and call an HTTP API, it works here\. No SDK, no plugin, no per-agent integration\./);
  assert.match(html, /<a href="\/skill\.md">Read the skill<\/a>/);
  assert.match(html, /<a href="\/agents\.md">Agent docs<\/a>/);
});

test('closing and footer match the spec copy and routes', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /You have the company\. Now give it work\./);
  assert.match(html, /Free to start\. Sign in with Google, import the public crew, and answer the first decision\./);
  assert.match(html, /<a class="btn btn-primary" href="https:\/\/tasks\.tenon\.page\/signup" data-cta="cta_start_free">Start free<\/a>/);
  assert.match(html, /<a class="btn btn-secondary" href="https:\/\/tasks\.tenon\.page\/w\/public" data-cta="cta_import_crew">Import the public crew<\/a>/);
  assert.match(html, /<a href="\/skill\.md">Read the skill<\/a>/);
  assert.match(html, /<a href="https:\/\/github\.com\/jesskovalevskyi\/tenon">GitHub<\/a>/);
  assert.match(html, /<a href="\/privacy">Privacy<\/a>/);
  assert.match(html, /<a href="\/terms">Terms<\/a>/);
  assert.match(html, /<a href="\/support">Support<\/a>/);
  assert.match(html, /Built by Tenon Crew\. Enterprise: <a href="mailto:viacheslav@kovalevskyi\.com">viacheslav@kovalevskyi\.com<\/a>/);
});

test('mobile CSS carries the 390px rules, focus rings, and reduced motion', async () => {
  const res = await req('GET', '/');
  const html = res.text;
  assert.match(html, /font-size: 2\.25rem; line-height: 1\.05;/);
  assert.match(html, /\.cta-row \{ flex-direction: column; gap: 12px; \}/);
  assert.match(html, /\.cta-row \.btn \{ width: 100%; min-height: 48px; \}/);
  assert.match(html, /\.micro \{ font-size: \.8rem; \}/);
  assert.match(html, /overflow-wrap: anywhere/);
  assert.match(html, /:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: 2px; \}/);
  assert.match(html, /\.section-dark :focus-visible, \.hero-visual :focus-visible \{ outline-color: var\(--amber\); \}/);
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(html, /font-variant-numeric: tabular-nums/);
});

test('/skill.md returns 200 text/markdown and survives HEAD', async () => {
  const res = await req('GET', '/skill.md');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/markdown/);
  assert.match(res.headers.get('cache-control'), /public, max-age=300/);
  assert.match(res.text, /name: tenon/);
  assert.match(res.text, /One queue for everything blocked on your human/);
  assertSecurityHeaders(res, '/skill.md');

  const head = await req('HEAD', '/skill.md');
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/markdown/);
  assert.equal(head.text, '');
});

test('/agents.md serves markdown and HTML by Accept', async () => {
  const md = await req('GET', '/agents.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  assert.match(md.headers.get('vary'), /Accept/);
  assert.match(md.text, /Tenon/);

  const html = await req('GET', '/agents.md', { headers: { accept: 'text/html' } });
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /text\/html/);
  assert.match(html.headers.get('vary'), /Accept/);
  assert.match(html.text, /<h1>Tenon — agent onboarding \(hosted\)<\/h1>/);
  assert.match(html.text, /<title>Agent docs — Tenon<\/title>/);

  const head = await req('HEAD', '/agents.md');
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/markdown/);
});

test('legal pages render HTML and markdown', async () => {
  for (const path of ['/privacy', '/terms', '/support']) {
    const res = await req('GET', path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/, path);
    assert.match(res.text, /<h1/, path);
    assertSecurityHeaders(res, path);
  }
  const privacyMd = await req('GET', '/privacy.md');
  assert.equal(privacyMd.status, 200);
  assert.match(privacyMd.headers.get('content-type'), /text\/markdown/);
  assert.match(privacyMd.text, /# Privacy Policy/);
});

test('/signup and /login 301 to the tasks host and preserve query params', async () => {
  const signup = await req('GET', '/signup');
  assert.equal(signup.status, 301);
  assert.equal(signup.location, 'https://tasks.tenon.page/signup');

  const signupQuery = await req('GET', '/signup?redirect_to=%2Fw%2Fpublic');
  assert.equal(signupQuery.status, 301);
  assert.equal(signupQuery.location, 'https://tasks.tenon.page/signup?redirect_to=%2Fw%2Fpublic');

  const login = await req('GET', '/login');
  assert.equal(login.status, 301);
  assert.equal(login.location, 'https://tasks.tenon.page/login');
});

test('/auth/google/start redirects to tenon-ui so the OIDC cookie lands on its host', async () => {
  const res = await req('GET', '/auth/google/start?redirect_to=%2F&entry=signup');
  assert.equal(res.status, 302);
  assert.equal(res.location, `${fakeBase}/auth/google/start?redirect_to=%2F&entry=signup`);
  assertSecurityHeaders(res, '/auth/google/start');
});

test('/auth/service-token is proxied with method, body, query, cookies, Host, and Set-Cookie intact', async () => {
  const res = await rawRequest('POST', '/auth/service-token?workspace=wf_default', {
    headers: {
      host: 'tenon.page',
      'content-type': 'application/json',
      cookie: 'a=b',
      origin: 'https://tenon.page',
    },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(res.headers['x-upstream'], 'yes');
  assert.match(String(res.headers['set-cookie']), /__Host-tenon_session=test-session/);
  assert.match(String(res.headers['set-cookie']), /second=1/);

  const payload = JSON.parse(res.text);
  assert.equal(payload.method, 'POST');
  assert.equal(payload.url, '/auth/service-token?workspace=wf_default');
  assert.equal(payload.body, JSON.stringify({ hello: 'world' }));
  assert.equal(payload.host, new URL(fakeBase).host);
  assert.equal(payload.forwardedHost, 'tenon.page');
  assert.equal(payload.forwardedProto, 'http');
  assert.equal(payload.cookie, 'a=b');
  assert.equal(payload.contentType, 'application/json');
  assertSecurityHeaders(res, '/auth/service-token');
});

test('/auth/google/callback and unknown /auth/* paths are proxied', async () => {
  const callback = await req('GET', '/auth/google/callback?code=abc&state=xyz');
  assert.equal(callback.status, 303);
  assert.equal(callback.location, '/w/public/');
  assert.match(callback.setCookies.join(';'), /clear=1/);

  const other = await req('GET', '/auth/unknown');
  assert.equal(other.status, 200);
  assert.equal(other.text, 'upstream:/auth/unknown');
});

test('/auth/* returns 502 when tenon-ui is unavailable', async () => {
  const res = await req('GET', '/auth/boom');
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.text), { error: 'auth_upstream_unavailable' });
});

test('assets, robots, sitemap, and 404 work', async () => {
  const og = await fetch(`${base}/og.png`);
  assert.equal(og.status, 200);
  assert.equal(og.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await og.arrayBuffer());
  assert.equal(bytes.slice(1, 4).toString('ascii'), 'PNG');
  assert.equal(bytes.readUInt32BE(16), 1200);
  assert.equal(bytes.readUInt32BE(20), 630);

  for (const [path, type] of [
    ['/logo.svg', /image\/svg\+xml/],
    ['/favicon.svg', /image\/svg\+xml/],
    ['/favicon.ico', /image\/x-icon/],
    ['/apple-touch-icon.png', /image\/png/],
  ]) {
    const res = await req('GET', path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), type, path);
  }

  const js = await req('GET', '/assets/landing.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(js.text, /data-cta/);
  assert.match(js.text, /tenon_consent/);

  const robots = await req('GET', '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.text, /Disallow: \/auth\//);
  assert.match(robots.text, /Sitemap: https:\/\/tenon\.page\/sitemap\.xml/);

  const sitemap = await req('GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /application\/xml/);
  assert.match(sitemap.text, /<loc>https:\/\/tenon\.page\/<\/loc>/);
  assert.match(sitemap.text, /<loc>https:\/\/tenon\.page\/skill\.md<\/loc>/);

  const missing = await req('GET', '/nope');
  assert.equal(missing.status, 404);
  assert.match(missing.text, /Back to Tenon/);
});

test('www.tenon.page redirects to the apex', async () => {
  const res = await rawRequest('GET', '/privacy?x=1', { headers: { host: 'www.tenon.page' } });
  assert.equal(res.status, 301);
  assert.equal(res.headers.location, 'https://tenon.page/privacy?x=1');
});

test('buildConfig defaults are safe while import/counts are unconfirmed', () => {
  const cfg = buildConfig({});
  assert.equal(cfg.siteUrl, 'https://tenon.page');
  assert.equal(cfg.signupUrl, 'https://tasks.tenon.page/signup');
  assert.equal(cfg.signinUrl, 'https://tasks.tenon.page/login');
  assert.equal(cfg.importCrewUrl, 'https://tasks.tenon.page/w/public');
  assert.equal(cfg.importCrewLabel, 'See the public crew');
  assert.equal(cfg.stats.agents, '—');
  assert.equal(cfg.stats.teams, '—');
  assert.equal(cfg.stats.reportingLines, '—');
  assert.equal(cfg.tenonUiUrl, 'https://tasks.tenon.page');
  assert.equal(cfg.gtmId, null);
  assert.equal(cfg.gaId, null);
});

test('analytics is optional and the CTA events are wired when GA is configured', async () => {
  const started = createLandingServer({
    PORT: '0',
    HOST: '127.0.0.1',
    TENON_GA_ID: 'G-TEST1234',
    TENON_GTM_ID: '',
  });
  const gaServer = started.server;
  gaServer.listen(0, '127.0.0.1');
  await once(gaServer, 'listening');
  try {
    const gaBase = `http://127.0.0.1:${gaServer.address().port}`;
    const res = await fetch(`${gaBase}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /googletagmanager\.com\/gtag\/js\?id=G-TEST1234/);
    assert.match(html, /id="tenon-consent-banner"/);
    assert.match(html, /data-consent="granted"/);
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self' 'sha256-[^']+' https:\/\/www\.googletagmanager\.com/);
    assert.match(csp, /connect-src https:\/\/www\.googletagmanager\.com/);
  } finally {
    gaServer.closeAllConnections?.();
    await new Promise((resolve) => gaServer.close(resolve));
  }
});
