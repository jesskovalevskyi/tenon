// /agents.md HTML view: fenced code blocks, tables, autolinks, and content
// negotiation back to markdown. Canonical/sitemap URLs follow TENON_PUBLIC_URL.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc } from './helpers/fake-oidc.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-agents-html-'));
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

async function req(pathname, headers = {}) {
  const res = await fetch(base + pathname, { headers, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

test('HTML view of /agents.md renders fenced code, tables, and autolinks', async () => {
  const res = await req('/agents.md', { accept: 'text/html' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);

  const html = res.text;
  // Fenced code blocks become <pre><code>, with content escaped and fences gone.
  assert.match(html, /<pre><code>export TENON_API_URL=&quot;https:\/\/api\.tenon\.page&quot;[\s\S]*?<\/code><\/pre>/);
  assert.match(html, /<pre><code>curl -s &quot;\$TENON_API_URL\/api\/queue&quot; \\/);
  assert.doesNotMatch(html, /```/);
  assert.ok((html.match(/<pre><code>/g) || []).length >= 10, 'all fenced blocks rendered');

  // Tables become real <table> elements with header and body rows.
  assert.match(html, /<table><thead><tr><th>State<\/th><th>Meaning<\/th><\/tr><\/thead><tbody>/);
  assert.match(html, /<tr><td><code>scheduled<\/code><\/td><td>/);
  assert.match(html, /<tr><td><code>blocked_on_owner<\/code><\/td><td>/);
  assert.ok((html.match(/<table>/g) || []).length >= 3, 'all tables rendered');
  assert.doesNotMatch(html, /<p>\| State \| Meaning \|/);

  // Autolinks are clickable anchors, not escaped text.
  assert.match(
    html,
    /<a href="https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues">https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues<\/a>/
  );
  assert.match(
    html,
    /<a href="https:\/\/tenon\.page\/skill\.md">https:\/\/tenon\.page\/skill\.md<\/a>/
  );
  assert.doesNotMatch(html, /&lt;https:\/\//);

  // Inline code stays literal (e.g. placeholders are not turned into tags/links).
  assert.match(html, /<code>&lt;slug&gt;<\/code>/);
});

test('markdown content negotiation for /agents.md is unchanged', async () => {
  const plain = await req('/agents.md');
  assert.equal(plain.status, 200);
  assert.match(plain.headers.get('content-type'), /text\/markdown/);
  assert.match(plain.headers.get('vary') || '', /Accept/i);
  assert.match(plain.text, /^# Tenon — agent onboarding/);
  assert.match(plain.text, /```bash/);
  assert.match(plain.text, /\| State \| Meaning \|/);
  assert.doesNotMatch(plain.text, /<pre><code>/);
  assert.doesNotMatch(plain.text, /<title>/);

  const explicit = await req('/agents.md', { accept: 'text/markdown' });
  assert.equal(explicit.status, 200);
  assert.match(explicit.headers.get('content-type'), /text\/markdown/);
  assert.equal(explicit.text, plain.text);

  const head = await fetch(base + '/agents.md', { method: 'HEAD', headers: { accept: 'text/html' } });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/html/);
  assert.equal(await head.text(), '');
});

test('canonical, og:url, robots, and sitemap follow TENON_PUBLIC_URL', async () => {
  const res = await req('/agents.md', { accept: 'text/html' });
  assert.match(res.text, /<link rel="canonical" href="http:\/\/tenon\.test\/agents\.md">/);
  assert.match(res.text, /<meta property="og:url" content="http:\/\/tenon\.test\/agents\.md">/);

  const robots = await req('/robots.txt');
  assert.match(robots.text, /^Sitemap: http:\/\/tenon\.test\/sitemap\.xml$/m);

  const sitemap = await req('/sitemap.xml');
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
  assert.doesNotMatch(sitemap.text, /https:\/\/tenon\.page/);
});
