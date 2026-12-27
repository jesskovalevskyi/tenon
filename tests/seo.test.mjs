// SEO suite: public landing page, head metadata, robots.txt, sitemap.xml, and the
// signed-in redirect from /. Hosted SQLite mode with an injected fake OIDC provider.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-seo-'));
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

function assertSecurityHeaders(res, label) {
  assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/, `${label}: HSTS`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/, `${label}: CSP default-src`);
  assert.match(csp, /frame-ancestors 'none'/, `${label}: CSP frame-ancestors`);
  assert.match(csp, /script-src 'self' 'sha256-/, `${label}: CSP hashed refresh script`);
  const scriptSrc = csp.split(';').map((p) => p.trim()).find((p) => p.startsWith('script-src')) || '';
  assert.doesNotMatch(scriptSrc, /unsafe-inline/, `${label}: no unsafe-inline script-src`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff`);
  assert.equal(res.headers.get('referrer-policy'), 'same-origin', `${label}: Referrer-Policy`);
}

function metaContent(html, attr, name) {
  const re = new RegExp(`<meta ${attr}="${name}" content="([^"]*)">`);
  const m = re.exec(html);
  return m ? m[1] : null;
}

test('anonymous GET / serves a public landing page with CTA, links, and JSON-LD', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  assert.equal(res.location, null, 'landing page is not a redirect');
  assert.match(res.headers.get('content-type'), /text\/html/);
  assertSecurityHeaders(res, 'landing /');

  const html = res.text;
  assert.match(html, /<h1>One queue for everything blocked on you\.<\/h1>/);
  assert.match(html, /Your AI agents keep their work in Tenon\. When one needs a decision, it files a single action item with the question, options, and a deadline — and you answer from one queue\./);
  assert.match(html, /<a class="btn" href="\/signup">Sign in with Google<\/a>/);
  assert.match(html, /<a class="quiet" href="\/agents\.md">Read the agent docs<\/a>/);
  assert.match(html, /Free\. Creates your workspace and an API key for your agent\./);
  assert.match(html, /Works with any agent, including Muse, OpenClaw, OpenHands, Antigravity, and Claude Code\. Give your agent the skill\./);
  assert.match(html, /<img src="\/tenon-loop\.svg" alt="Three steps: agents work in Tenon; one action item needs you; you answer once and the task resumes\."/);
  assert.match(html, /<h2>How it works<\/h2>/);
  assert.match(html, /<h2>What lands in your queue<\/h2>/);
  assert.match(html, /<h2>For your agent<\/h2>/);
  assert.match(html, /Any agent works, including Muse, OpenClaw, OpenHands, Antigravity, Claude Code, Codex, and Cursor\. No SDK, no plugin\./);
  assert.match(html, /<a class="cmd" href="\/skill\.md"><span>GET<\/span> http:\/\/tenon\.test\/skill\.md<\/a>/);
  assert.match(html, /<a href="\/agents\.md">Full field reference<\/a>/);
  assert.match(html, /<h2>Stop chasing your agents in chat\.<\/h2>/);
  assert.match(html, /<a href="\/agents\.md">Agent docs<\/a>/);
  assert.match(html, /<a href="\/skill\.md">Agent skill<\/a>/);
  assert.match(html, /<a class="signin" href="\/login">Sign in<\/a>/);
  assert.match(html, /href="https:\/\/github\.com\/jesskovalevskyi\/tenon"/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/terms"/);

  // No executable inline script; only the JSON-LD data block and the
  // same-origin deferred UI script (for the header Products menu).
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
  assert.equal(scripts.length, 2, 'JSON-LD plus the same-origin UI script');
  assert.match(scripts[0][1], /type="application\/ld\+json"/);
  assert.match(scripts[1][1], /src="\/assets\/tenon-ui\.js"/);
  assert.match(scripts[1][1], /\bdefer\b/);
  assert.doesNotMatch(html, /<script(?![^>]*type="application\/ld\+json")(?![^>]*src="\/assets\/tenon-ui\.js")/i);

  const ldMatch = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(ldMatch, 'JSON-LD present');
  const ld = JSON.parse(ldMatch[1]);
  assert.equal(ld['@context'], 'https://schema.org');
  assert.equal(ld['@type'], 'SoftwareApplication');
  assert.equal(ld.name, 'Tenon');
  assert.ok(ld.description && ld.description.length > 20);
  assert.equal(ld.url, 'http://tenon.test/');
  assert.ok(ld.applicationCategory);
  assert.ok(ld.operatingSystem);
  assert.equal(ld.offers.price, 0);

  const head = await req('HEAD', '/');
  assert.equal(head.status, 200);
});

test('head metadata is present and unique across /, /login, /privacy, /terms, /agents.md', async () => {
  const pages = [
    { path: '/', title: null },
    { path: '/signup', title: 'Create your workspace — Tenon' },
    { path: '/login', title: 'Sign in — Tenon' },
    { path: '/privacy', title: 'Privacy Policy — Tenon' },
    { path: '/terms', title: 'Terms of Service — Tenon' },
    { path: '/agents.md', title: 'Agent onboarding — Tenon', headers: { accept: 'text/html' } },
  ];
  const titles = new Set();
  const descriptions = new Set();
  for (const page of pages) {
    const res = await req('GET', page.path, { headers: page.headers || {} });
    assert.equal(res.status, 200, `${page.path} status`);
    assert.match(res.headers.get('content-type'), /text\/html/, `${page.path} html`);
    assertSecurityHeaders(res, page.path);
    const html = res.text;
    const title = (/<title>([^<]+)<\/title>/.exec(html) || [])[1];
    assert.ok(title, `${page.path}: title`);
    if (page.title) assert.equal(title, page.title, `${page.path}: expected title`);
    assert.ok(!titles.has(title), `${page.path}: title must be unique`);
    titles.add(title);

    const description = metaContent(html, 'name', 'description');
    assert.ok(description && description.length > 30, `${page.path}: description`);
    assert.ok(!descriptions.has(description), `${page.path}: description must be unique`);
    descriptions.add(description);

    const canonical = (/<link rel="canonical" href="([^"]+)">/.exec(html) || [])[1];
    const expectedCanonical = `http://tenon.test${page.path}`;
    assert.equal(canonical, expectedCanonical, `${page.path}: canonical`);
    assert.equal(metaContent(html, 'property', 'og:title'), title, `${page.path}: og:title`);
    assert.equal(metaContent(html, 'property', 'og:description'), description, `${page.path}: og:description`);
    assert.equal(metaContent(html, 'property', 'og:url'), expectedCanonical, `${page.path}: og:url`);
    assert.equal(metaContent(html, 'property', 'og:type'), 'website', `${page.path}: og:type`);
    assert.equal(metaContent(html, 'property', 'og:site_name'), 'Tenon', `${page.path}: og:site_name`);
    assert.equal(metaContent(html, 'name', 'twitter:card'), 'summary', `${page.path}: twitter:card`);
    assert.equal(metaContent(html, 'name', 'robots'), 'index,follow', `${page.path}: robots`);
  }
  assert.equal(titles.size, 6);
  assert.equal(descriptions.size, 6);

  // /agents.md keeps serving markdown to agents that do not ask for HTML.
  const md = await req('GET', '/agents.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  assert.match(md.headers.get('vary') || '', /Accept/i);
  assert.match(md.text, /^# Tenon — agent onboarding/);
  assert.doesNotMatch(md.text, /<title>/);
});

test('robots.txt and sitemap.xml are public with the expected content', async () => {
  const robots = await req('GET', '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type'), /text\/plain/);
  assertSecurityHeaders(robots, '/robots.txt');
  assert.match(robots.text, /^User-agent: \*$/m);
  assert.match(robots.text, /^Allow: \/$/m);
  assert.match(robots.text, /^Disallow: \/w\/$/m);
  assert.match(robots.text, /^Disallow: \/api\/$/m);
  assert.match(robots.text, /^Disallow: \/auth\/$/m);
  assert.match(robots.text, /^Sitemap: http:\/\/tenon\.test\/sitemap\.xml$/m);
  assert.equal((await req('HEAD', '/robots.txt')).status, 200);
  assert.equal((await req('POST', '/robots.txt')).status, 405);

  const sitemap = await req('GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type'), /application\/xml/);
  assertSecurityHeaders(sitemap, '/sitemap.xml');
  assert.match(sitemap.text, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemap.text, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, [
    'http://tenon.test/',
    'http://tenon.test/signup',
    'http://tenon.test/login',
    'http://tenon.test/agents.md',
    'http://tenon.test/privacy',
    'http://tenon.test/terms',
    'http://tenon.test/support',
  ]);
  const lastmods = [...sitemap.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
  assert.equal(lastmods.length, 7);
  assert.ok(lastmods.every((d) => d === '2026-12-27'));
  assert.equal((await req('HEAD', '/sitemap.xml')).status, 200);
  assert.equal((await req('POST', '/sitemap.xml')).status, 405);
});

test('signed-in GET / still redirects to the user workspace; landing stays public', async () => {
  const res = await login('seo.user@example.com', { sub: 'sub_seo', name: 'Seo User' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/seo-user/');
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);

  const root = await req('GET', '/', { cookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/seo-user/');

  const anon = await req('GET', '/');
  assert.equal(anon.status, 200);
  assert.match(anon.text, /<h1>One queue for everything blocked on you\.<\/h1>/);
});
