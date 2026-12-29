// Cipher FIX FIRST regressions: SEC-04 HTML mutation rate limits and SEC-05
// POST-only, Origin-checked /auth/sso handoff.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-sec-fixes-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-sec-fixes-sso-key-0123456789abcdef012345';
const SESSION_SECRET = 'test-spaces-sec-fixes-session-secret-0123456789abcdef012345';
const WRITE_LIMIT = 50;

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = String(WRITE_LIMIT);
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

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
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email) {
  const token = signSpacesServiceToken({ sub, email, name: 'Test' }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  return { cookie, csrf: session.json.csrf_token, userId: session.json.user.id };
}

function postForm(pathname, { cookie, csrf, form = {}, origin = base }) {
  return req('POST', pathname, {
    cookie,
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, ...form }).toString(),
  });
}

function writeCounter(userId) {
  const db = new DatabaseSync(DB_PATH);
  const row = db.prepare('SELECT count FROM spaces_rate_limits WHERE key = ?')
    .get(`api-write:user:${userId}`);
  db.close();
  return row ? Number(row.count) : 0;
}

// --- SEC-05: POST-only / Origin-checked /auth/sso ---------------------------

test('SEC-05: /auth/sso rejects GET, missing/null/foreign Origin, accepts tenon.page POST', async () => {
  const token = signSpacesServiceToken({ sub: 'sub_sso', email: 'sso@example.com' }, SSO_KEY);
  const get = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
  assert.equal(get.status, 405);
  assert.equal(cookieFrom(get, '__Host-spaces_session'), null);

  const noOrigin = await req('POST', '/auth/sso', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(noOrigin.status, 403);
  assert.equal(noOrigin.json.code, 'cross_origin');

  // Old handoff Referrer-Policy: no-referrer made the browser send Origin: null.
  const nullOrigin = await req('POST', '/auth/sso', {
    headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(nullOrigin.status, 403);
  assert.equal(nullOrigin.json.code, 'cross_origin');

  const evil = await req('POST', '/auth/sso', {
    headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(evil.status, 403);
  assert.equal(evil.json.code, 'cross_origin');

  // None of the rejected attempts consumed the single-use jti.
  const ok = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, redirect_to: '/w/members/settings' }).toString(),
  });
  assert.equal(ok.status, 303, ok.text);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(ok.location, '/w/members/settings');
  assert.ok(cookieFrom(ok, '__Host-spaces_session'));

  const replay = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(replay.status, 401);
  assert.equal(replay.json.reason, 'token_replayed');
});

// --- SEC-04: HTML mutations consume the shared api-write:user counter -------

test('SEC-04: every HTML mutation handler consumes the shared api-write:user budget', async () => {
  const owner = await store.upsertUser({ googleSub: 'sub_html_owner', email: 'html-owner@example.com', name: 'Owner' });
  await store.createWorkspace({
    id: 'ws_html', name: 'HTML', slug: 'html', actor: owner.email, ownerUserId: owner.id, auditId: 'aud_html_1',
  });
  await store.createWorkspace({
    id: 'ws_html_target', name: 'HTML Target', slug: 'html-target',
    actor: owner.email, ownerUserId: owner.id, auditId: 'aud_html_2',
  });
  const targetMember = await store.upsertUser({ googleSub: 'sub_html_member', email: 'html-member@example.com', name: 'Member' });
  await store.addMember('ws_html', targetMember.id, 'member');
  await store.createInvite({
    workspaceId: 'ws_html', id: 'inv_html', email: 'invitee@example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email, auditId: 'aud_inv_html',
  });
  const login = await ssoLogin('sub_html_owner', 'html-owner@example.com');

  const cases = [
    ['settings rename', '/w/html/settings', { name: 'HTML', slug: 'html' }],
    ['crew copy', '/w/html/crew/copy', { target_workspace_id: 'ws_html_target', dry_run: '1' }],
    ['crew move', '/w/html/crew/move', { target_workspace_id: 'ws_html_target', confirm_slug: 'html', dry_run: '1' }],
    ['member role', `/w/html/members/${targetMember.id}/role`, { role: 'admin' }],
    ['invite revoke', '/w/html/members/invites/inv_html/revoke', {}],
    ['member remove', `/w/html/members/${targetMember.id}/remove`, {}],
    ['archive', '/w/html/archive', { confirm_slug: 'html' }],
    ['restore', '/w/html/restore', {}],
  ];
  for (const [label, pathname, form] of cases) {
    const before = writeCounter(login.userId);
    const res = await postForm(pathname, { cookie: login.cookie, csrf: login.csrf, form });
    assert.notEqual(res.status, 429, `${label}: unexpected 429`);
    assert.equal(
      writeCounter(login.userId),
      before + 1,
      `${label}: must consume one api-write:user token`,
    );
  }

  // Workspace create on the HTML route also uses the same counter.
  const beforeNew = writeCounter(login.userId);
  const created = await postForm('/new', {
    cookie: login.cookie, csrf: login.csrf, form: { name: 'Second', slug: 'second' },
  });
  assert.equal(created.status, 303, created.text);
  assert.equal(writeCounter(login.userId), beforeNew + 1, 'workspace create must consume one token');

  // Exhaust the shared counter: both HTML and API writes get 429.
  const db = new DatabaseSync(DB_PATH);
  db.prepare('UPDATE spaces_rate_limits SET count = ? WHERE key = ?').run(WRITE_LIMIT, `api-write:user:${login.userId}`);
  db.close();
  const limitedHtml = await postForm('/w/html/settings', {
    cookie: login.cookie, csrf: login.csrf, form: { name: 'HTML', slug: 'html' },
  });
  assert.equal(limitedHtml.status, 429);
  assert.ok(Number(limitedHtml.headers.get('retry-after')) >= 1);
  const limitedApi = await req('POST', '/api/workspaces', {
    cookie: login.cookie,
    headers: { origin: base, 'x-csrf-token': login.csrf },
    body: { name: 'Third', slug: 'third' },
  });
  assert.equal(limitedApi.status, 429);
  assert.equal(limitedApi.json.code, 'rate_limited');
});
