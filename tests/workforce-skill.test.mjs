import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-skill-'));
const SERVICE_TOKEN_KEY = 'test-workforce-skill-service-token-key-0123456789';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://crew.test';
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const SKILL_FILE = fs.readFileSync(new URL('../skills/crew/SKILL.md', import.meta.url), 'utf8');

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

await store.createWorkspace({ id: 'ws_skill', name: 'Skill Crew', slug: 'skill-crew', createdBy: 'test' });
const wf = store.forWorkspace('ws_skill');
await wf.seedDefaultOrg({ reset: true });

const token = signWorkforceServiceToken({
  sub: 'sub_skill_owner',
  email: 'skill.owner@example.com',
  name: 'Skill Owner',
  workspace_id: 'ws_skill',
  workspace_slug: 'skill-crew',
  workspace_name: 'Skill Crew',
  role: 'owner',
}, SERVICE_TOKEN_KEY);
const sso = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
assert.equal(sso.status, 303, sso.text);
const ownerCookie = cookieFrom(sso, '__Host-wf_session');
assert.ok(ownerCookie, 'SSO must set a session cookie');

test('unauthenticated GET/HEAD /skill.md serves the Crew skill as public markdown', async () => {
  const get = await req('GET', '/skill.md');
  assert.equal(get.status, 200, get.text);
  assert.equal(get.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(get.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(get.text, SKILL_FILE);
  assert.match(get.text, /^---\nname: crew\n/);
  assert.match(get.text, /source of truth/);
  assert.ok(get.text.split('\n').length <= 200, 'skill must be <= 200 lines');

  const head = await req('HEAD', '/skill.md');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(head.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(head.text, '');

  const post = await req('POST', '/skill.md');
  assert.equal(post.status, 405);
});

test('served /skill.md walks through key creation with exact URL and fields, no slug placeholder', async () => {
  const res = await req('GET', '/skill.md');
  assert.equal(res.status, 200);
  for (const needle of [
    'https://crew.tenon.page/w/workforce/keys',
    'Tenon Crew',
    'Label',
    'slava-work-agent',
    'workforce:read',
    'workforce:sync',
    'Generate key',
    'tnn_<8>_<32>',
  ]) {
    assert.ok(res.text.includes(needle), `skill.md must include ${needle}`);
  }
  assert.ok(!res.text.includes('<slug>'), 'served skill must not contain a <slug> placeholder');
  const section1 = res.text.split(/^## 1\. /m)[1]?.split(/^## 2\. /m)[0] ?? '';
  assert.ok(section1.length > 0, 'section 1 must be present');
});

test('login page, workspace footer and Keys page link to /skill.md', async () => {
  const login = await req('GET', '/login');
  assert.equal(login.status, 200, login.text);
  assert.match(login.text, /<a href="\/skill\.md">Agent skill<\/a>/);

  const org = await req('GET', '/w/skill-crew/', { cookie: ownerCookie });
  assert.equal(org.status, 200, org.text);
  assert.match(org.text, /<footer>[\s\S]*<a href="\/skill\.md">Agent skill<\/a>[\s\S]*<\/footer>/);

  const keys = await req('GET', '/w/skill-crew/keys', { cookie: ownerCookie });
  assert.equal(keys.status, 200, keys.text);
  assert.match(keys.text, /<a href="\/skill\.md">Crew skill<\/a>/);
});
