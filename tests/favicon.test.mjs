// Brand assets: favicon SVG/ICO, apple-touch-icon, service logo, their routes and
// the pages that reference them (landing, /login, docs). Hosted SQLite mode with
// an injected fake OIDC provider, so the public pages render as in production.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc } from './helpers/fake-oidc.mjs';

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

async function req(method, pathname, { headers = {} } = {}) {
  const res = await fetch(base + pathname, { method, headers, redirect: 'manual' });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, text: buf.toString('utf8'), buf };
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
  assert.match(landing.text, /<a href="\/" aria-current="page">Home<\/a>/);
  assert.match(landing.text, /<a href="\/agents\.md">Agent docs<\/a>/);
  assert.match(landing.text, /<a href="\/skill\.md">Skill<\/a>/);
  assert.doesNotMatch(landing.text, /class="overflow-menu"/);
  assert.match(landing.text, /<footer>[\s\S]*<a href="\/privacy">Privacy<\/a>/);

  const agents = await req('GET', '/agents.md', { headers: { accept: 'text/html' } });
  assert.match(agents.text, /<a href="\/agents\.md" aria-current="page">Agent docs<\/a>/);
  assert.doesNotMatch(agents.text, /<a href="\/" aria-current="page">Home<\/a>/);
});
