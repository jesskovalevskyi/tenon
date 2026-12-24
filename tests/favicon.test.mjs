// Brand assets: favicon SVG/ICO, apple-touch-icon, service logo, their routes and
// the pages that reference them (landing, /login, docs). Hosted SQLite mode with
// an injected fake OIDC provider, so the public pages render as in production.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-favicon-'));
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
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    text: buf.toString('utf8'),
    buf,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

// Two workspaces owned by the same person so `/` renders the chooser, plus a
// goal and a task to reach the workspace detail pages.
await store.createWorkspace({
  id: 'ws_fav', name: 'Favicon Co', slug: 'fav', ownerEmail: 'fav@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_fav_two', name: 'Second Co', slug: 'fav-two', ownerEmail: 'fav@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
const favWs = store.forWorkspace('ws_fav');
await favWs.createGoal({
  id: 'goal_fav', title: 'Favicon goal', outcome: 'Every page has icons', status_note: null,
  next_steps: null, state: 'active', owner_agent: 'agent-fav', target_date: null,
  actor: 'seed', now: new Date().toISOString(),
});

async function loginCookie(email) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/w/fav/')}`);
  assert.equal(start.status, 302, 'login start redirects');
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'login start sets OIDC cookie');
  fake.setClaimsForState(state, {
    sub: `sub_${email}`, email, email_verified: true, name: 'Favicon Tester',
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, 'login callback redirects');
  const rawSession = cb.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(rawSession, 'login callback sets session cookie');
  return rawSession.split(';')[0];
}

const ASSETS = [
  { path: '/favicon.svg', type: 'image/svg+xml', magic: '<svg', name: 'favicon.svg' },
  { path: '/favicon.ico', type: 'image/x-icon', magic: null, name: 'favicon.ico' },
  { path: '/apple-touch-icon.png', type: 'image/png', magic: null, name: 'apple-touch-icon.png' },
  { path: '/logo.svg', type: 'image/svg+xml', magic: '<svg', name: 'logo.svg' },
];

test('brand assets are public, typed correctly, cacheable, and support HEAD', async () => {
  for (const asset of ASSETS) {
    const res = await req('GET', asset.path);
    assert.equal(res.status, 200, `${asset.path}: status`);
    assert.ok(
      (res.headers.get('content-type') || '').startsWith(asset.type),
      `${asset.path}: content-type (got ${res.headers.get('content-type')})`
    );
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${asset.path}: nosniff`);
    assert.match(res.headers.get('cache-control') || '', /public, max-age=86400/, `${asset.path}: cache-control`);
    assert.ok(res.buf.length > 100, `${asset.path}: non-trivial body`);
    if (asset.magic) {
      assert.ok(res.text.startsWith(asset.magic), `${asset.path}: body starts with ${asset.magic}`);
    }

    const head = await req('HEAD', asset.path);
    assert.equal(head.status, 200, `${asset.path}: HEAD`);
    assert.equal(head.buf.length, 0, `${asset.path}: HEAD has no body`);
    assert.equal(head.headers.get('content-length'), String(res.buf.length), `${asset.path}: HEAD content-length`);

    const post = await req('POST', asset.path);
    assert.equal(post.status, 405, `${asset.path}: POST not allowed`);
  }
});

test('favicon.ico is a real multi-size ICO and apple-touch-icon is a 180px PNG', async () => {
  const ico = await req('GET', '/favicon.ico');
  // ICO header: reserved=0, type=1 (icon), count=3 (16/32/48).
  assert.equal(ico.buf.readUInt16LE(0), 0, 'ICO reserved');
  assert.equal(ico.buf.readUInt16LE(2), 1, 'ICO type');
  assert.equal(ico.buf.readUInt16LE(4), 3, 'ICO image count');
  const sizes = [];
  for (let i = 0; i < 3; i++) {
    const off = 6 + i * 16;
    sizes.push(ico.buf[off] || 256);
  }
  assert.deepEqual(sizes.sort((a, b) => a - b), [16, 32, 48]);

  const png = await req('GET', '/apple-touch-icon.png');
  assert.deepEqual([...png.buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  // IHDR width/height are big-endian at bytes 16..24.
  assert.equal(png.buf.readUInt32BE(16), 180, 'apple-touch-icon width');
  assert.equal(png.buf.readUInt32BE(20), 180, 'apple-touch-icon height');
});

test('favicon.svg is a self-contained geometric mark with no text and no gradients', async () => {
  const res = await req('GET', '/favicon.svg');
  assert.match(res.text, /viewBox="0 0 64 64"/);
  assert.doesNotMatch(res.text, /<text\b/i, 'no text inside the favicon');
  assert.doesNotMatch(res.text, /gradient/i, 'no gradients');
  assert.match(res.text, /#0F172A/, 'ink tile');
  assert.match(res.text, /#F5A524/, 'single accent color');
  assert.match(res.text, /<title>Tenon<\/title>/);
});

test('logo.svg carries the mark and the Tenon wordmark', async () => {
  const res = await req('GET', '/logo.svg');
  assert.match(res.text, /aria-label="Tenon"/);
  assert.match(res.text, /<text[^>]*>Tenon<\/text>/, 'wordmark');
  assert.match(res.text, /#F5A524/, 'same accent as the favicon');
});

const PAGES = [
  { path: '/', label: 'landing' },
  { path: '/signup', label: '/signup' },
  { path: '/login', label: '/login' },
  { path: '/privacy', label: '/privacy' },
  { path: '/terms', label: '/terms' },
  { path: '/agents.md', label: '/agents.md (HTML)', headers: { accept: 'text/html' } },
];

test('landing, /login and docs pages link the favicons in <head> and the logo in the header', async () => {
  for (const page of PAGES) {
    const res = await req('GET', page.path, { headers: page.headers || {} });
    assert.equal(res.status, 200, `${page.label}: status`);
    assert.match(res.headers.get('content-type'), /text\/html/, `${page.label}: html`);
    const html = res.text;

    assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/, `${page.label}: svg icon link`);
    assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="any">/, `${page.label}: ico icon link`);
    assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/, `${page.label}: apple-touch-icon link`);
    assert.match(html, /<meta name="theme-color" content="#0F172A">/, `${page.label}: theme-color`);

    assert.match(html, /<header class="site-header">/, `${page.label}: site header`);
    assert.match(
      html,
      /<a class="site-brand" href="\/" aria-label="Tenon home"><img src="\/logo\.svg" alt="" width="240" height="64"><\/a>/,
      `${page.label}: brand link with logo.svg`
    );
    assert.match(html, /<nav class="site-tabs" aria-label="Primary">/, `${page.label}: primary tabs`);

    // Every icon/logo href in the page resolves to a served asset.
    const hrefs = [...html.matchAll(/<(?:link|img)[^>]+(?:href|src)="(\/[^"]+\.(?:svg|ico|png))"/g)].map((m) => m[1]);
    assert.ok(hrefs.length >= 4, `${page.label}: icon/logo references`);
    for (const href of new Set(hrefs)) {
      const asset = await req('GET', href);
      assert.equal(asset.status, 200, `${page.label}: ${href} resolves`);
    }
  }
});

test('docs markdown is unchanged and does not get HTML asset markup', async () => {
  const md = await req('GET', '/agents.md');
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  assert.doesNotMatch(md.text, /favicon\.svg/, 'markdown stays clean');
});

test('public header marks the current tab and keeps secondary links in the footer', async () => {
  const landing = await req('GET', '/');
  assert.match(landing.text, /<a href="\/agents\.md">Agent docs<\/a>/);
  assert.match(landing.text, /<a href="\/skill\.md">Agent skill<\/a>/);
  assert.match(landing.text, /<a class="signin" href="\/login">Sign in<\/a>/);
  assert.doesNotMatch(landing.text, /class="overflow-menu"/);
  assert.match(landing.text, /<footer>[\s\S]*<a href="\/privacy">Privacy<\/a>/);

  const agents = await req('GET', '/agents.md', { headers: { accept: 'text/html' } });
  assert.match(agents.text, /<a href="\/agents\.md" aria-current="page">Agent docs<\/a>/);
  assert.doesNotMatch(agents.text, /<a href="\/" aria-current="page">Home<\/a>/);
});

test('every HTML route links the favicon and apple-touch-icon', async () => {
  const cookie = await loginCookie('fav@example.com');

  const routes = [
    // public pages
    { path: '/', label: 'landing' },
    { path: '/signup', label: '/signup' },
    { path: '/login', label: '/login' },
    { path: '/privacy', label: '/privacy' },
    { path: '/terms', label: '/terms' },
    { path: '/agents.md', label: '/agents.md (HTML)', headers: { accept: 'text/html' } },
    // chooser
    { path: '/', label: 'workspace chooser', cookie },
    // workspace pages
    { path: '/w/fav/', label: 'workspace goals', cookie },
    { path: '/w/fav/decisions', label: 'workspace decisions', cookie },
    { path: '/w/fav/work-log', label: 'workspace work log', cookie },
    { path: '/w/fav/next-work', label: 'workspace next work', cookie },
    { path: '/w/fav/goals/goal_fav', label: 'workspace goal detail', cookie },
    { path: '/w/fav/settings', label: 'workspace settings', cookie },
    { path: '/w/fav/settings/keys', label: 'workspace API keys', cookie },
    { path: '/w/fav/settings/members', label: 'workspace members', cookie },
    { path: '/w/fav/invites', label: 'workspace invites', cookie },
    // error pages
    { path: '/w/fav/goals/goal_missing', label: 'missing goal 404', cookie, status: 404 },
    { path: '/w/no-such-workspace/', label: 'missing workspace 404', cookie, status: 404 },
    {
      path: '/w/fav/ui/action-items/act_missing/answer',
      label: 'session expired 401',
      method: 'POST',
      status: 401,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    },
  ];

  for (const route of routes) {
    const res = await req(route.method || 'GET', route.path, {
      cookie: route.cookie,
      headers: route.headers || {},
    });
    assert.equal(res.status, route.status || 200, `${route.label}: status`);
    assert.match(res.headers.get('content-type') || '', /text\/html/, `${route.label}: html`);
    assert.match(res.text, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/, `${route.label}: svg icon`);
    assert.match(res.text, /<link rel="icon" href="\/favicon\.ico" sizes="any">/, `${route.label}: ico icon`);
    assert.match(res.text, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/, `${route.label}: apple-touch-icon`);
  }
});

