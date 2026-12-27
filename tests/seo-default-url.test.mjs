// Without TENON_PUBLIC_URL, canonical/robots/sitemap fall back to the production
// origin https://tenon.page. Auth-off local mode (loopback only) keeps the
// bootstrap small while exercising the same public routes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-seo-default-'));

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'off';
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_STORE = 'sqlite';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_PUBLIC_URL;
delete process.env.TENON_ALLOWED_EMAILS;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function get(pathname, headers = {}) {
  const res = await fetch(base + pathname, { headers });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('canonical, robots, and sitemap default to https://tenon.page', async () => {
  const agents = await get('/agents.md', { accept: 'text/html' });
  assert.equal(agents.status, 200);
  assert.match(agents.text, /<link rel="canonical" href="https:\/\/tenon\.page\/agents\.md">/);
  assert.match(agents.text, /<meta property="og:url" content="https:\/\/tenon\.page\/agents\.md">/);

  const robots = await get('/robots.txt');
  assert.match(robots.text, /^Sitemap: https:\/\/tenon\.page\/sitemap\.xml$/m);

  const sitemap = await get('/sitemap.xml');
  const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, [
    'https://tenon.page/',
    'https://tenon.page/signup',
    'https://tenon.page/login',
    'https://tenon.page/agents.md',
    'https://tenon.page/privacy',
    'https://tenon.page/terms',
    'https://tenon.page/support',
  ]);
});


test('local mode first-run card does not link to the hosted-only keys page', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.text, /<section class="setup"/);
  assert.doesNotMatch(res.text, /\/settings\/keys/);
  assert.match(res.text, /No API key needed/);
  assert.match(res.text, new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/agents\\.md`));
});
