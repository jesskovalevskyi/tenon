// Spaces M0.1 backend tests: SSO handoff (Cipher F1), registry read/create/rename,
// audit rows, legacy role fail-closed, and shared rate limits.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  signSpacesServiceToken,
  verifySpacesServiceToken,
  generateSpacesSsoKey,
} from '../lib/spaces-sso.mjs';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';
import { normalizeMembershipRole } from '../lib/spaces-core.mjs';
import { createSqliteSpacesStore } from '../lib/spaces-store-sqlite.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m01-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-sso-key-0123456789abcdef0123456789abcdef';
const SESSION_SECRET = 'test-spaces-session-secret-0123456789abcdef0123456789abcdef';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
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

async function ssoLogin(sub, email, name = null) {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, loginRes: res };
}

// --- SSO token unit checks --------------------------------------------------

test('sp1 token: aud=spaces, jti present, short TTL, HMAC key; wf1 and tampering fail', () => {
  const token = signSpacesServiceToken({ sub: 'gsub', email: 'a@example.com', name: 'A' }, SSO_KEY);
  const ok = verifySpacesServiceToken(token, SSO_KEY);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.claims.sub, 'gsub');
  assert.equal(ok.claims.email, 'a@example.com');
  assert.match(ok.claims.jti, /^[A-Za-z0-9_-]{8,}$/);
  const [, payloadB64] = token.split('.');
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  assert.equal(payload.aud, 'spaces');
  assert.equal(payload.iss, 'tenon.page');
  assert.ok(payload.exp - payload.iat <= 120);
  assert.equal(verifySpacesServiceToken(token, 'different-key').error, 'bad_signature');

  const wf = signWorkforceServiceToken({
    sub: 'gsub', email: 'a@example.com', name: 'A', workspace_id: 'ws_1',
    workspace_slug: 'ws-1', workspace_name: 'WS', role: 'member',
  }, SSO_KEY);
  assert.equal(verifySpacesServiceToken(wf, SSO_KEY).error, 'malformed_token');
  assert.equal(verifySpacesServiceToken(`${token.slice(0, -1)}x`, SSO_KEY).error, 'bad_signature');

  const expired = signSpacesServiceToken({
    sub: 'gsub', email: 'a@example.com', iat: Math.floor(Date.now() / 1000) - 300,
    exp: Math.floor(Date.now() / 1000) - 1,
  }, SSO_KEY);
  assert.equal(verifySpacesServiceToken(expired, SSO_KEY).error, 'expired');
});

test('sp1 token rejects a wrong audience and missing jti', () => {
  const now = Math.floor(Date.now() / 1000);
  const wrongAud = signSpacesServiceToken({ sub: 'gsub', email: 'a@example.com', aud: 'workforce', exp: now + 60 }, SSO_KEY);
  assert.equal(verifySpacesServiceToken(wrongAud, SSO_KEY).error, 'bad_audience');

  const noJti = signSpacesServiceToken({ sub: 'gsub', email: 'a@example.com', jti: '', exp: now + 60 }, SSO_KEY);
  // sign() fills a missing jti; strip it by re-signing a payload without the claim.
  const payload = Buffer.from(JSON.stringify({
    iss: 'tenon.page', aud: 'spaces', sub: 'gsub', email: 'a@example.com', iat: now, exp: now + 60,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', SSO_KEY).update(`sp1.${payload}`).digest('base64url');
  assert.equal(verifySpacesServiceToken(`sp1.${payload}.${sig}`, SSO_KEY).error, 'missing_jti');
  assert.ok(noJti);
});

// --- Store checks -----------------------------------------------------------

test('store: create workspace unique slug, owner membership, users.workspace_ids, audit', async () => {
  const s = createSqliteSpacesStore({ dbPath: ':memory:' });
  await s.init();
  const user = await s.upsertUser({ googleSub: 'gsub_owner', email: 'owner@example.com', name: 'Owner' });
  const created = await s.createWorkspace({
    id: 'ws_one', name: 'One', slug: 'one', actor: user.email, ownerUserId: user.id, auditId: 'aud_1',
  });
  assert.equal(created.workspace.slug, 'one');
  assert.equal(created.workspace.role, 'owner');
  const member = await s.getMembership('ws_one', user.id);
  assert.equal(member.role, 'owner');
  const storedUser = await s.getUser(user.id);
  assert.deepEqual(storedUser.workspace_ids, ['ws_one']);
  const audit = await s.listAuditEvents('ws_one');
  assert.equal(audit[0].action, 'workspace.create');
  assert.equal(audit[0].id, 'aud_1');

  await assert.rejects(
    async () => s.createWorkspace({ id: 'ws_two', name: 'Two', slug: 'one', ownerUserId: user.id }),
    (err) => err.status === 409 && err.code === 'slug_taken',
  );
  const listed = await s.listUserWorkspaces(user.id);
  assert.equal(listed.length, 1);
  s.close();
});

test('store: rename updates slug, keeps old-slug redirect row, writes audit', async () => {
  const s = createSqliteSpacesStore({ dbPath: ':memory:' });
  await s.init();
  const user = await s.upsertUser({ googleSub: 'gsub_r', email: 'r@example.com' });
  await s.createWorkspace({ id: 'ws_r', name: 'R', slug: 'r-old', ownerUserId: user.id });
  const renamed = await s.renameWorkspace('ws_r', { name: 'R2', slug: 'r-new', actor: user.email });
  assert.equal(renamed.workspace.slug, 'r-new');
  const oldSlug = await s.getSlug('r-old');
  assert.equal(oldSlug.redirect_to, 'r-new');
  assert.equal((await s.getSlug('r-new')).workspace_id, 'ws_r');
  const audit = await s.listAuditEvents('ws_r');
  assert.equal(audit[0].action, 'workspace.rename');
  assert.equal(audit[0].metadata.old_slug, 'r-old');
  assert.equal(audit[0].metadata.new_slug, 'r-new');
  s.close();
});

test('store: sp1 jti is single-use and shared across store instances', async () => {
  const dbPath = path.join(tmpDir, 'jti.sqlite');
  const a = createSqliteSpacesStore({ dbPath });
  const b = createSqliteSpacesStore({ dbPath });
  await a.init();
  await b.init();
  const exp = new Date(Date.now() + 120_000).toISOString();
  assert.equal(await a.consumeSsoJti('jti-one', { expiresAt: exp }), true);
  assert.equal(await b.consumeSsoJti('jti-one', { expiresAt: exp }), false);
  assert.equal(await b.consumeSsoJti('jti-two', { expiresAt: exp }), true);
  a.close();
  b.close();
});

test('store: rate-limit counters are shared across instances and reset after the window', async () => {
  const dbPath = path.join(tmpDir, 'limits.sqlite');
  const a = createSqliteSpacesStore({ dbPath });
  const b = createSqliteSpacesStore({ dbPath });
  await a.init();
  await b.init();
  const t0 = '2026-12-27T21:00:00.000Z';
  assert.equal((await a.hitRateLimit({ key: 'k', windowMs: 60_000, max: 2, now: t0 })).allowed, true);
  assert.equal((await b.hitRateLimit({ key: 'k', windowMs: 60_000, max: 2, now: t0 })).allowed, true);
  const denied = await a.hitRateLimit({ key: 'k', windowMs: 60_000, max: 2, now: t0 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 60);
  const later = '2026-12-27T21:01:01.000Z';
  assert.equal((await b.hitRateLimit({ key: 'k', windowMs: 60_000, max: 2, now: later })).allowed, true);
  a.close();
  b.close();
});

test('legacy roles: manager/viewer read as member, unknown roles grant no access', () => {
  assert.equal(normalizeMembershipRole('owner'), 'owner');
  assert.equal(normalizeMembershipRole('admin'), 'admin');
  assert.equal(normalizeMembershipRole('member'), 'member');
  assert.equal(normalizeMembershipRole('manager'), 'member');
  assert.equal(normalizeMembershipRole('viewer'), 'member');
  assert.equal(normalizeMembershipRole('superadmin'), null);
  assert.equal(normalizeMembershipRole(''), null);
  assert.equal(normalizeMembershipRole(null), null);
});

// --- HTTP checks ------------------------------------------------------------

test('HTTP: /health and unauthenticated API 401', async () => {
  const health = await req('GET', '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });
  const api = await req('GET', '/api/workspaces');
  assert.equal(api.status, 401);
  assert.equal(api.json.code, 'unauthorized');
});

test('HTTP: /auth/sso sets no-store/no-referrer, host-only __Host- cookie, and rejects replay', async () => {
  const token = signSpacesServiceToken({ sub: 'gsub_http', email: 'http@example.com', name: 'HTTP' }, SSO_KEY);
  const first = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(first.status, 303, first.text);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(first.headers.get('referrer-policy'), 'no-referrer');
  const setCookie = first.setCookies.find((c) => c.startsWith('__Host-spaces_session='));
  assert.ok(setCookie, 'must set __Host-spaces_session');
  assert.match(setCookie, /; Path=\//);
  assert.match(setCookie, /; HttpOnly/);
  assert.match(setCookie, /; SameSite=Lax/);
  assert.match(setCookie, /; Secure/);
  assert.doesNotMatch(setCookie, /Domain=/i);

  const replay = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(replay.status, 401);
  assert.equal(replay.json.reason, 'token_replayed');
  assert.equal(replay.headers.get('referrer-policy'), 'no-referrer');
});

test('HTTP: registry list/create/rename, slug conflict, CSRF + Origin, audit', async () => {
  const { cookie, csrf } = await ssoLogin('gsub_reg', 'reg@example.com', 'Reg');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.json.auth, 'session');
  assert.equal(session.json.user.email, 'reg@example.com');
  assert.equal(session.json.csrf_token, csrf);

  const empty = await req('GET', '/api/workspaces', { cookie });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.workspaces, []);

  // Missing CSRF -> 403; wrong Origin -> 403.
  const noCsrf = await req('POST', '/api/workspaces', { cookie, body: { name: 'Alpha', slug: 'alpha' } });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.code, 'csrf');
  const badOrigin = await req('POST', '/api/workspaces', {
    cookie,
    headers: { 'x-csrf-token': csrf, origin: 'https://evil.example' },
    body: { name: 'Alpha', slug: 'alpha' },
  });
  assert.equal(badOrigin.status, 403);

  const created = await req('POST', '/api/workspaces', {
    cookie,
    headers: { 'x-csrf-token': csrf },
    body: { name: '  Alpha Workspace ', slug: ' ALPHA ' },
  });
  assert.equal(created.status, 201, created.text);
  const ws = created.json.workspace;
  assert.equal(ws.name, 'Alpha Workspace');
  assert.equal(ws.slug, 'alpha');
  assert.equal(ws.role, 'owner');

  const duplicate = await req('POST', '/api/workspaces', {
    cookie,
    headers: { 'x-csrf-token': csrf },
    body: { name: 'Other', slug: 'alpha' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.code, 'slug_taken');

  const listed = await req('GET', '/api/workspaces', { cookie });
  assert.equal(listed.json.workspaces.length, 1);
  assert.equal(listed.json.workspaces[0].id, ws.id);
  assert.equal(listed.json.workspaces[0].role, 'owner');

  const got = await req('GET', `/api/workspaces/${ws.id}`, { cookie });
  assert.equal(got.status, 200);
  assert.equal(got.json.workspace.role, 'owner');

  const renamed = await req('PATCH', `/api/workspaces/${ws.id}`, {
    cookie,
    headers: { 'x-csrf-token': csrf },
    body: { name: 'Alpha Two', slug: 'alpha-two' },
  });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.workspace.slug, 'alpha-two');
  assert.equal(renamed.json.workspace.role, 'owner');

  const oldPath = await req('GET', '/w/alpha/settings', { cookie });
  assert.equal(oldPath.status, 303);
  assert.equal(oldPath.location, '/w/alpha-two/settings');

  // A new workspace cannot silently take the old slug.
  const takeover = await req('POST', '/api/workspaces', {
    cookie,
    headers: { 'x-csrf-token': csrf },
    body: { name: 'Takeover', slug: 'alpha' },
  });
  assert.equal(takeover.status, 409);

  const audit = await store.listAuditEvents(ws.id);
  assert.equal(audit[0].action, 'workspace.rename');
  assert.equal(audit[1].action, 'workspace.create');
  const owner = await store.getUserByGoogleSub('gsub_reg');
  assert.ok(owner.workspace_ids.includes(ws.id));
});

test('HTTP: legacy manager/viewer cannot rename; unknown role gets 404', async () => {
  const owner = await ssoLogin('gsub_legacy_owner', 'legacy-owner@example.com');
  const created = await req('POST', '/api/workspaces', {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
    body: { name: 'Legacy', slug: 'legacy' },
  });
  assert.equal(created.status, 201, created.text);
  const wid = created.json.workspace.id;

  const memberUser = await store.upsertUser({
    googleSub: 'gsub_legacy_member', email: 'legacy-member@example.com', name: 'Legacy Member',
  });
  await store.addMember(wid, memberUser.id, 'member');
  const db = new DatabaseSync(DB_PATH);
  db.prepare("UPDATE workspace_members SET role = 'manager' WHERE workspace_id = ? AND user_id = ?").run(wid, memberUser.id);
  db.close();

  const member = await ssoLogin('gsub_legacy_member', 'legacy-member@example.com', 'Legacy Member');
  const list = await req('GET', '/api/workspaces', { cookie: member.cookie });
  assert.equal(list.status, 200);
  assert.equal(list.json.workspaces.length, 1);
  assert.equal(list.json.workspaces[0].role, 'member');

  const denied = await req('PATCH', `/api/workspaces/${wid}`, {
    cookie: member.cookie,
    headers: { 'x-csrf-token': member.csrf },
    body: { name: 'Hijacked' },
  });
  assert.equal(denied.status, 403);

  const db2 = new DatabaseSync(DB_PATH);
  db2.prepare("UPDATE workspace_members SET role = 'superadmin' WHERE workspace_id = ? AND user_id = ?").run(wid, memberUser.id);
  db2.close();

  const list2 = await req('GET', '/api/workspaces', { cookie: member.cookie });
  assert.equal(list2.json.workspaces.length, 0);
  const got = await req('GET', `/api/workspaces/${wid}`, { cookie: member.cookie });
  assert.equal(got.status, 404);
});

test('HTTP: login/sso rate limit returns 429 with Retry-After', async () => {
  // Default login limit is 20/min; send malformed tokens to burn it, then expect 429.
  let last = null;
  for (let i = 0; i < 25; i += 1) {
    last = await req('POST', '/auth/sso', {
      headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: `bad-${i}` }).toString(),
    });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429, last.text);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
  assert.equal(last.json.code, 'rate_limited');
});
