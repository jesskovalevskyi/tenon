// Spaces M0.6 keys cutover: tenon's keys page is frozen (303 to Spaces, POST
// 409, no tenon write), Spaces serves /w/:slug/settings/keys for owner/admin
// and proxies list/create/revoke to tenon's sp2 op=keys service endpoints.
// tenon re-checks membership from shared members; purging/archived keep reads and reject writes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';
import {
  signSpacesServiceToken,
  signSpacesToTenonToken,
} from '../lib/spaces-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-keys-cutover-'));
const SSO_KEY = 'test-spaces-m06-keys-cutover-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-m06-keys-cutover-session-secret-0123456789abcdef';
const TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
const SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
const fakeOidc = createFakeOidc();

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

const TENON_PORT = await freePort();
const SPACES_PORT = await freePort();
const TENON_URL = `http://127.0.0.1:${TENON_PORT}`;
const SPACES_URL = `http://127.0.0.1:${SPACES_PORT}`;

process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

// --- tenon.page -------------------------------------------------------------
process.env.PORT = String(TENON_PORT);
process.env.TENON_STORE = 'sqlite';
process.env.TENON_AUTH = 'google';
process.env.TENON_SURFACE = 'ui';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-tenon-keys-cutover-session-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = TENON_URL;
process.env.TENON_SPACES_MEMBERS = 'on';
process.env.SPACES_PUBLIC_URL = SPACES_URL;
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.TASKS_DB = TASKS_DB;
delete process.env.TENON_ALLOWED_EMAILS;

// --- Spaces -----------------------------------------------------------------
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_DB = SPACES_DB;
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_TENON_URL = TENON_URL;
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fakeOidc.provider);
const { server: tenonServer, store: tenonStore } = await import('../server.mjs');
if (!tenonServer.listening) await once(tenonServer, 'listening');

process.env.PORT = String(SPACES_PORT);
const { server: spacesServer, store: spacesStore } = await import('../spaces/server.mjs');
if (!spacesServer.listening) await once(spacesServer, 'listening');

after(async () => {
  for (const s of [spacesServer, tenonServer]) {
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  }
  try { await spacesStore.close(); } catch { /* ignore */ }
  try { await tenonStore.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, {
  base = SPACES_URL, cookie = null, headers = {}, body = undefined,
} = {}) {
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
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function spacesLogin(sub, email, name) {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: TENON_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

async function tenonLogin(email, claims) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`, { base: TENON_URL });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fakeOidc.setClaimsForState(state, { email, email_verified: true, ...claims });
  const callback = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    base: TENON_URL,
    cookie: rawOidc.split(';')[0],
  });
  assert.equal(callback.status, 303, callback.text);
  const cookie = cookieFrom(callback, SESSION_COOKIE);
  assert.ok(cookie);
  return cookie;
}

function serviceToken({ op = 'keys', actorUserId, actorEmail, workspaceId = 'ws_keys', extra = {} }) {
  return signSpacesToTenonToken({
    op,
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    workspace_id: workspaceId,
    ...extra,
  }, SSO_KEY);
}

// Seed the same workspace and members in both SQLite stores (the shared
// `members` collection in production).
const tenonOwner = await tenonStore.upsertUser({
  googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner',
});
await tenonStore.createWorkspace({
  id: 'ws_keys', name: 'Keys Cutover', slug: 'keys-cutover', ownerUserId: tenonOwner.id,
});
const owner = await spacesStore.upsertUser({
  googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner',
});
await spacesStore.createWorkspace({
  id: 'ws_keys', name: 'Keys Cutover', slug: 'keys-cutover', ownerUserId: owner.id,
});
const now = new Date().toISOString();
const insertTenonMember = tenonStore.db.prepare(
  'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
);
insertTenonMember.run('ws_keys', owner.id, 'owner', now);

const admin = await spacesStore.upsertUser({
  googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin',
});
await spacesStore.addMember('ws_keys', admin.id, 'admin');
insertTenonMember.run('ws_keys', admin.id, 'admin', now);

const member = await spacesStore.upsertUser({
  googleSub: 'sub_member', email: 'member@example.com', name: 'Member',
});
await spacesStore.addMember('ws_keys', member.id, 'member');
insertTenonMember.run('ws_keys', member.id, 'member', now);

const stranger = await spacesStore.upsertUser({
  googleSub: 'sub_stranger', email: 'stranger@example.com', name: 'Stranger',
});

const ownerTenonCookie = await tenonLogin('owner@example.com', { sub: 'sub_owner', name: 'Owner' });
const ownerSpaces = await spacesLogin('sub_owner', 'owner@example.com', 'Owner');
const adminSpaces = await spacesLogin('sub_admin', 'admin@example.com', 'Admin');
const memberSpaces = await spacesLogin('sub_member', 'member@example.com', 'Member');
const strangerSpaces = await spacesLogin('sub_stranger', 'stranger@example.com', 'Stranger');

const spacesDb = new DatabaseSync(SPACES_DB);
const tasksDb = new DatabaseSync(TASKS_DB);

test('tenon GET /w/:slug/settings/keys renders the read-only Legacy keys page with a Spaces link', async () => {
  // Keys M0: the tenon keys page is a read-only legacy list (mint form removed);
  // the unified key is minted in Spaces at /w/:slug/keys.
  const get = await req('GET', '/w/keys-cutover/settings/keys', {
    base: TENON_URL, cookie: ownerTenonCookie,
  });
  assert.equal(get.status, 200, get.text);
  assert.match(get.text, /<h1>Legacy keys<\/h1>/);
  assert.match(get.text, /class="banner" role="status"><strong>Legacy keys\.<\/strong> New workspace keys are created in Spaces and work in tenon and Crew\./);
  assert.match(get.text, new RegExp(`<a href="${SPACES_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/w/keys-cutover/keys">Open workspace keys in Spaces</a>`));
  assert.doesNotMatch(get.text, /<input[^>]+name="label"/, 'mint form removed');
  assert.doesNotMatch(get.text, /Create key/);

  const head = await req('HEAD', '/w/keys-cutover/settings/keys', {
    base: TENON_URL, cookie: ownerTenonCookie,
  });
  assert.equal(head.status, 200, head.text);

  // Keys M0: the old Spaces /w/:slug/settings/keys page redirects to the unified Keys page.
  const page = await req('GET', '/w/keys-cutover/settings/keys', {
    cookie: ownerSpaces.cookie, headers: { accept: 'text/html' },
  });
  assert.equal(page.status, 303, page.text);
  assert.equal(page.location, '/w/keys-cutover/keys');
  const keysPage = await req('GET', page.location, { cookie: ownerSpaces.cookie });
  assert.equal(keysPage.status, 200, keysPage.text);
  assert.match(keysPage.text, /<h1>Keys<\/h1>/);
  const anon = await req('GET', '/w/keys-cutover/settings/keys');
  assert.equal(anon.status, 303, anon.text);
  assert.equal(anon.location, '/login?redirect_to=%2Fw%2Fkeys-cutover%2Fkeys');
  const oldPost = await req('POST', '/w/keys-cutover/settings/keys', {
    cookie: ownerSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: ownerSpaces.csrf, label: 'old-page' }).toString(),
  });
  assert.equal(oldPost.status, 409, oldPost.text);
  assert.equal(oldPost.location, '/w/keys-cutover/keys');
  assert.equal((await tenonStore.listApiKeys('ws_keys')).length, 0, 'old page POST wrote no legacy key');
});

test('tenon keys create stays frozen (409, no write); legacy revoke still works', async () => {
  const post = await req('POST', '/w/keys-cutover/settings/keys', {
    base: TENON_URL,
    cookie: ownerTenonCookie,
    headers: { origin: TENON_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: 'ignored', label: 'should-not-create' }).toString(),
  });
  assert.equal(post.status, 409, post.text);
  assert.equal(post.location, `${SPACES_URL}/w/keys-cutover/keys`);
  assert.equal((await tenonStore.listApiKeys('ws_keys')).length, 0, 'tenon wrote no key');

  // Revoke for legacy keys stays: seed one legacy key, read the page CSRF, revoke it.
  const page = await req('GET', '/w/keys-cutover/settings/keys', {
    base: TENON_URL, cookie: ownerTenonCookie,
  });
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const generated = generateApiKey();
  const legacy = await tenonStore.createApiKey({
    id: 'key_legacy_cutover',
    workspaceId: 'ws_keys',
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    label: 'Legacy one',
    scopes: null,
    createdBy: 'owner@example.com',
    now: new Date().toISOString(),
  });
  assert.ok(legacy);

  const revoke = await req('POST', '/w/keys-cutover/settings/keys/key_legacy_cutover/revoke', {
    base: TENON_URL,
    cookie: ownerTenonCookie,
    headers: { origin: TENON_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf }).toString(),
  });
  assert.equal(revoke.status, 303, revoke.text);
  assert.equal(revoke.location, '/w/keys-cutover/settings/keys');
  const rows = await tenonStore.listApiKeys('ws_keys');
  assert.ok(rows.find((k) => k.id === 'key_legacy_cutover').revoked_at, 'legacy key revoked');
  // Remove the seeded legacy key so the next test starts from an empty list.
  tenonStore.db.prepare('DELETE FROM api_keys WHERE id = ?').run('key_legacy_cutover');
});

test('tenon service keys endpoints list/revoke but legacy mint is closed; Spaces owns no api_keys table', async () => {
  const ownerHeaders = { authorization: `Bearer ${serviceToken({ actorUserId: owner.id, actorEmail: owner.email })}` };
  const before = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL, headers: ownerHeaders,
  });
  assert.equal(before.status, 200, before.text);
  assert.deepEqual(before.json.keys, []);

  const create = await req('POST', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: { label: 'agent-1' },
  });
  assert.equal(create.status, 410, create.text);
  assert.equal(create.json.code, 'legacy_mint_disabled');

  // Legacy minting is closed with the Spaces cutover on; seed a pre-existing
  // legacy row directly to verify list and revoke still work.
  const legacyGen = generateApiKey();
  const seeded = await tenonStore.createApiKey({
    id: 'key_legacy_service',
    workspaceId: 'ws_keys',
    keyHash: legacyGen.keyHash,
    prefix: legacyGen.prefix,
    label: 'agent-1',
    scopes: null,
    createdBy: 'owner@example.com',
    now,
  });
  const keys = await tenonStore.listApiKeys('ws_keys');
  assert.equal(keys.length, 1);
  assert.equal(keys[0].label, 'agent-1');
  assert.equal(keys[0].prefix, legacyGen.prefix);
  assert.equal(keys[0].revoked_at ?? null, null);

  // Service list never returns hashes.
  const svc = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL, headers: ownerHeaders,
  });
  assert.equal(svc.status, 200, svc.text);
  assert.equal(svc.json.keys.length, 1);
  assert.equal(svc.json.keys[0].key_hash, undefined);
  assert.deepEqual(
    Object.keys(svc.json.keys[0]).sort(),
    ['created_at', 'created_by', 'id', 'label', 'last_used_at', 'prefix', 'revoked_at'],
  );

  const revoke = await req('POST', `/api/service/workspaces/ws_keys/keys/${encodeURIComponent(keys[0].id)}/revoke`, {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: {},
  });
  assert.equal(revoke.status, 200, revoke.text);
  const afterRevoke = await tenonStore.listApiKeys('ws_keys');
  assert.ok(afterRevoke[0].revoked_at, 'key revoked in tenon');

  const audit = await tenonStore.listAuditEvents('ws_keys', { limit: 100 });
  assert.ok(audit.some((row) => row.action === 'key.revoke'));

  // Spaces owns no api_keys table: legacy keys live only in tenon.
  const spacesTables = spacesDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map((r) => r.name);
  assert.ok(!spacesTables.includes('api_keys'));

  // Legacy service mint stays closed (410) regardless of label validation.
  const missing = await req('POST', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: { label: '   ' },
  });
  assert.equal(missing.status, 410, missing.text);
  const long = await req('POST', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: { label: 'x'.repeat(101) },
  });
  assert.equal(long.status, 410, long.text);
});

test('admin can view keys; member gets 403 and non-member 404 (Spaces and tenon service)', async () => {
  const adminPage = await req('GET', '/w/keys-cutover/keys', { cookie: adminSpaces.cookie });
  assert.equal(adminPage.status, 200, adminPage.text);

  const memberPage = await req('GET', '/w/keys-cutover/keys', { cookie: memberSpaces.cookie });
  assert.equal(memberPage.status, 403, memberPage.text);
  const memberPost = await req('POST', '/w/keys-cutover/keys', {
    cookie: memberSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: memberSpaces.csrf, label: 'nope', scopes: 'tasks:read' }).toString(),
  });
  assert.equal(memberPost.status, 403, memberPost.text);

  const strangerPage = await req('GET', '/w/keys-cutover/keys', { cookie: strangerSpaces.cookie });
  assert.equal(strangerPage.status, 404, strangerPage.text);
  const strangerPost = await req('POST', '/w/keys-cutover/keys', {
    cookie: strangerSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: strangerSpaces.csrf, label: 'nope', scopes: 'tasks:read' }).toString(),
  });
  assert.equal(strangerPost.status, 404, strangerPost.text);

  const memberSvc = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { authorization: `Bearer ${serviceToken({ actorUserId: member.id, actorEmail: member.email })}` },
  });
  assert.equal(memberSvc.status, 403, memberSvc.text);
  assert.equal(memberSvc.json.code, 'forbidden');

  const strangerSvc = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { authorization: `Bearer ${serviceToken({ actorUserId: stranger.id, actorEmail: stranger.email })}` },
  });
  assert.equal(strangerSvc.status, 404, strangerSvc.text);
  assert.equal(strangerSvc.json.code, 'not_found');

  // CSRF and same-origin are required on Spaces POSTs.
  const noCsrf = await req('POST', '/w/keys-cutover/keys', {
    cookie: ownerSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ label: 'no-csrf', scopes: 'tasks:read' }).toString(),
  });
  assert.equal(noCsrf.status, 403, noCsrf.text);
  const crossOrigin = await req('POST', '/w/keys-cutover/keys', {
    cookie: ownerSpaces.cookie,
    headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: ownerSpaces.csrf, label: 'cross', scopes: 'tasks:read' }).toString(),
  });
  assert.equal(crossOrigin.status, 403, crossOrigin.text);
});

test('purging and archived workspaces keep key reads working and reject writes', async () => {
  const existing = await tenonStore.listApiKeys('ws_keys');
  assert.ok(existing.length >= 1, 'need an existing key for revoke checks');
  // The new Keys page revokes unified workspace_keys; seed one for the revoke check.
  const unified = await spacesStore.createWorkspaceKey({
    id: 'key_purging_test',
    workspaceId: 'ws_keys',
    keyHash: 'a'.repeat(64),
    prefix: 'tnn_purging',
    label: 'Purging check',
    scopes: ['tasks:read'],
    createdBy: 'owner@example.com',
    now,
  });
  const keyId = unified.id;
  const ownerHeaders = { authorization: `Bearer ${serviceToken({ actorUserId: owner.id, actorEmail: owner.email })}` };

  spacesDb.prepare('UPDATE workspaces SET purging_at = ? WHERE id = ?').run(now, 'ws_keys');
  tasksDb.prepare('UPDATE workspaces SET purging_at = ? WHERE id = ?').run(now, 'ws_keys');
  const purgingPage = await req('GET', '/w/keys-cutover/keys', { cookie: ownerSpaces.cookie });
  assert.equal(purgingPage.status, 200, purgingPage.text);
  assert.match(purgingPage.text, /keys-purging-notice/);
  assert.doesNotMatch(purgingPage.text, /id="create-key-form"/);
  const purgingPost = await req('POST', '/w/keys-cutover/keys', {
    cookie: ownerSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: ownerSpaces.csrf, label: 'purging', scopes: 'tasks:read' }).toString(),
  });
  assert.equal(purgingPost.status, 409, purgingPost.text);
  const purgingRevoke = await req('POST', `/w/keys-cutover/keys/${encodeURIComponent(keyId)}/revoke`, {
    cookie: ownerSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: ownerSpaces.csrf }).toString(),
  });
  assert.equal(purgingRevoke.status, 409, purgingRevoke.text);
  const purgingSvc = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: ownerHeaders,
  });
  assert.equal(purgingSvc.status, 200, purgingSvc.text);
  assert.ok(Array.isArray(purgingSvc.json.keys));
  const purgingSvcCreate = await req('POST', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: { label: 'purging-svc' },
  });
  assert.equal(purgingSvcCreate.status, 409, purgingSvcCreate.text);
  assert.equal(purgingSvcCreate.json.code, 'workspace_purging');
  const purgingSvcRevoke = await req('POST', `/api/service/workspaces/ws_keys/keys/${encodeURIComponent(keyId)}/revoke`, {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: {},
  });
  assert.equal(purgingSvcRevoke.status, 409, purgingSvcRevoke.text);
  assert.equal(purgingSvcRevoke.json.code, 'workspace_purging');

  spacesDb.prepare('UPDATE workspaces SET purging_at = NULL WHERE id = ?').run('ws_keys');
  tasksDb.prepare('UPDATE workspaces SET purging_at = NULL WHERE id = ?').run('ws_keys');

  spacesDb.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(now, 'ws_keys');
  tasksDb.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(now, 'ws_keys');
  const archivedPage = await req('GET', '/w/keys-cutover/keys', { cookie: ownerSpaces.cookie });
  assert.equal(archivedPage.status, 200, archivedPage.text);
  assert.match(archivedPage.text, /This workspace is archived/);
  assert.doesNotMatch(archivedPage.text, /id="create-key-form"/);
  const archivedPost = await req('POST', '/w/keys-cutover/keys', {
    cookie: ownerSpaces.cookie,
    headers: { origin: SPACES_URL, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: ownerSpaces.csrf, label: 'archived', scopes: 'tasks:read' }).toString(),
  });
  assert.equal(archivedPost.status, 409, archivedPost.text);
  const archivedSvc = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: ownerHeaders,
  });
  assert.equal(archivedSvc.status, 200, archivedSvc.text);
  assert.ok(Array.isArray(archivedSvc.json.keys));
  const archivedSvcCreate = await req('POST', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: { label: 'archived-svc' },
  });
  assert.equal(archivedSvcCreate.status, 409, archivedSvcCreate.text);
  assert.equal(archivedSvcCreate.json.code, 'workspace_archived');

  spacesDb.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?').run('ws_keys');
  tasksDb.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?').run('ws_keys');
});

test('tenon service endpoints reject missing/bad tokens, wrong op, and extra claims', async () => {
  const missing = await req('GET', '/api/service/workspaces/ws_keys/keys', { base: TENON_URL });
  assert.equal(missing.status, 401, missing.text);
  assert.equal(missing.json.code, 'service_auth_failed');

  const bad = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL, headers: { authorization: 'Bearer not-a-token' },
  });
  assert.equal(bad.status, 401, bad.text);

  const sp1 = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { authorization: `Bearer ${signSpacesServiceToken({ sub: 'sub_owner', email: 'owner@example.com' }, SSO_KEY)}` },
  });
  assert.equal(sp1.status, 401, sp1.text);

  const wrongOp = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: { authorization: `Bearer ${serviceToken({ op: 'export', actorUserId: owner.id, actorEmail: owner.email })}` },
  });
  assert.equal(wrongOp.status, 400, wrongOp.text);
  assert.equal(wrongOp.json.code, 'token_mismatch');

  const keysOnExport = await req('GET', '/api/service/workspaces/ws_keys/export', {
    base: TENON_URL,
    headers: { authorization: `Bearer ${serviceToken({ actorUserId: owner.id, actorEmail: owner.email })}` },
  });
  assert.equal(keysOnExport.status, 400, keysOnExport.text);
  assert.equal(keysOnExport.json.code, 'token_mismatch');

  const extra = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: {
      authorization: `Bearer ${serviceToken({
        actorUserId: owner.id, actorEmail: owner.email, extra: { role: 'owner' },
      })}`,
    },
  });
  assert.equal(extra.status, 401, extra.text);
  assert.equal(extra.json.details && extra.json.details.reason, 'unexpected_claims');

  const tooLong = await req('GET', '/api/service/workspaces/ws_keys/keys', {
    base: TENON_URL,
    headers: {
      authorization: `Bearer ${signSpacesToTenonToken({
        op: 'keys',
        actor_user_id: owner.id,
        actor_email: owner.email,
        workspace_id: 'ws_keys',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 121,
      }, SSO_KEY)}`,
    },
  });
  assert.equal(tooLong.status, 401, tooLong.text);
  assert.equal(tooLong.json.details && tooLong.json.details.reason, 'token_lifetime_too_long');
});
