// Keys M0.1: unified workspace_keys store + Spaces keys API. Covers mint/list/
// revoke/rotate, owner/admin gate, cross-workspace 404, scope validation,
// idempotent revoke, audit rows (never plaintext/hash), member-removal revoke,
// purge and SQLite parity.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { sha256Hex } from '../lib/core.mjs';
import { normalizeWorkspaceKeyScopes } from '../lib/spaces-core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-keys-m01-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-keys-m01-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-keys-m01-session-secret-0123456789abcdef0123';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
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
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

const KEY_RE = /^tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}$/;
const PREFIX_RE = /^tnn_[A-Za-z0-9]{8}$/;

function authHeaders(csrf) {
  return { 'x-csrf-token': csrf };
}

async function ensureUser(sub, email, name) {
  return store.upsertUser({ googleSub: sub, email, name });
}

async function makeWorkspace({ id, slug, ownerSub, ownerEmail }) {
  const owner = await ensureUser(ownerSub, ownerEmail, 'Owner');
  await store.createWorkspace({
    id, name: slug, slug, actor: ownerEmail, ownerUserId: owner.id, auditId: `aud_${id}`,
  });
  return owner;
}

// --- fixtures ---------------------------------------------------------------

const owner = await makeWorkspace({ id: 'ws_k', slug: 'keys', ownerSub: 'sub_k_owner', ownerEmail: 'k-owner@example.com' });
const admin = await ensureUser('sub_k_admin', 'k-admin@example.com', 'Admin');
const member = await ensureUser('sub_k_member', 'k-member@example.com', 'Member');
const stranger = await ensureUser('sub_k_stranger', 'k-stranger@example.com', 'Stranger');
await store.addMember('ws_k', admin.id, 'admin');
await store.addMember('ws_k', member.id, 'member');

const otherOwner = await makeWorkspace({ id: 'ws_other', slug: 'other', ownerSub: 'sub_k_other', ownerEmail: 'other-owner@example.com' });
await store.addMember('ws_other', owner.id, 'member');

const ownerLogin = await ssoLogin('sub_k_owner', 'k-owner@example.com', 'Owner');
const adminLogin = await ssoLogin('sub_k_admin', 'k-admin@example.com', 'Admin');
const memberLogin = await ssoLogin('sub_k_member', 'k-member@example.com', 'Member');
const strangerLogin = await ssoLogin('sub_k_stranger', 'k-stranger@example.com', 'Stranger');
const otherLogin = await ssoLogin('sub_k_other', 'other-owner@example.com', 'Other');

// --- scope validation (pure) ------------------------------------------------

test('scope rules: defaults, dependency rules, unknown and empty', () => {
  assert.deepEqual(normalizeWorkspaceKeyScopes(undefined), ['tasks:read', 'workforce:read']);
  assert.deepEqual(normalizeWorkspaceKeyScopes(null), ['tasks:read', 'workforce:read']);
  assert.deepEqual(
    normalizeWorkspaceKeyScopes(['workforce:sync', 'tasks:write', 'tasks:read', 'workforce:read']),
    ['tasks:read', 'tasks:write', 'workforce:read', 'workforce:sync'],
  );
  assert.throws(() => normalizeWorkspaceKeyScopes([]), (err) => err.status === 400 && err.code === 'invalid_scopes');
  assert.throws(() => normalizeWorkspaceKeyScopes(['nope:read']), (err) => err.status === 400 && err.code === 'unsupported_scope');
  assert.throws(() => normalizeWorkspaceKeyScopes(['tasks:write']), (err) => err.status === 400 && err.code === 'scope_requires');
  assert.throws(() => normalizeWorkspaceKeyScopes(['workforce:sync']), (err) => err.status === 400 && err.code === 'scope_requires');
  assert.throws(() => normalizeWorkspaceKeyScopes(['spaces:write']), (err) => err.status === 400 && err.code === 'scope_requires');
  assert.deepEqual(normalizeWorkspaceKeyScopes(['spaces:read']), ['spaces:read']);
  assert.deepEqual(normalizeWorkspaceKeyScopes(['spaces:read', 'spaces:write']), ['spaces:read', 'spaces:write']);
  // KEYS-M0-01: Flows and work-log report scope groups, with their dependency rules.
  assert.deepEqual(normalizeWorkspaceKeyScopes(['flows:read']), ['flows:read']);
  assert.deepEqual(normalizeWorkspaceKeyScopes(['flows:read', 'flows:write']), ['flows:read', 'flows:write']);
  assert.deepEqual(normalizeWorkspaceKeyScopes(['reports:read']), ['reports:read']);
  assert.deepEqual(
    normalizeWorkspaceKeyScopes(['reports:write', 'reports:read', 'flows:write', 'flows:read']),
    ['flows:read', 'flows:write', 'reports:read', 'reports:write'],
  );
  assert.throws(() => normalizeWorkspaceKeyScopes(['flows:write']), (err) => err.status === 400 && err.code === 'scope_requires' && err.details?.requires === 'flows:read');
  assert.throws(() => normalizeWorkspaceKeyScopes(['reports:write']), (err) => err.status === 400 && err.code === 'scope_requires' && err.details?.requires === 'reports:read');
});

// --- mint / list / revoke / rotate -----------------------------------------

test('mint returns plaintext once with no-store, stores only sha256, defaults scopes, audits key.create', async () => {
  const res = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { label: '  Agent one  ' },
  });
  assert.equal(res.status, 201, res.text);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  assert.match(res.json.key, KEY_RE);
  const meta = res.json.workspace_key;
  assert.match(meta.prefix, PREFIX_RE);
  assert.equal(res.json.key.startsWith(`${meta.prefix}_`), true);
  assert.equal(meta.label, 'Agent one');
  assert.deepEqual(meta.scopes, ['tasks:read', 'workforce:read']);
  assert.equal(meta.status, 'active');
  assert.equal(meta.created_by, 'k-owner@example.com');
  assert.equal(meta.revoked_at, null);
  assert.equal(meta.rotated_from, null);
  assert.equal(Object.hasOwn(meta, 'key_hash'), false);
  assert.equal(Object.hasOwn(meta, 'key'), false);

  const rows = await store.listWorkspaceKeys('ws_k');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.key_hash, sha256Hex(res.json.key));
  assert.equal(row.prefix, meta.prefix);
  assert.equal(JSON.stringify(row).includes(res.json.key), false, 'plaintext never stored');
  assert.equal(JSON.stringify(row).includes('key_hash":"' + res.json.key), false);

  const audit = await store.listAuditEvents('ws_k');
  const createRow = audit.find((r) => r.action === 'key.create' && r.target === meta.id);
  assert.ok(createRow);
  assert.equal(createRow.actor, 'k-owner@example.com');
  assert.deepEqual(createRow.metadata, {
    prefix: meta.prefix, label: 'Agent one', scopes: ['tasks:read', 'workforce:read'],
  });
  assert.equal(JSON.stringify(audit).includes(res.json.key), false, 'plaintext never audited');
  assert.equal(JSON.stringify(audit).includes(row.key_hash), false, 'hash never audited');

  const list = await req('GET', '/api/workspaces/ws_k/keys', { cookie: ownerLogin.cookie });
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.count, 1);
  assert.equal(list.json.keys[0].id, meta.id);
  assert.equal(JSON.stringify(list.json).includes(res.json.key), false);
  assert.equal(JSON.stringify(list.json).includes(row.key_hash), false);
  assert.equal(JSON.stringify(list.json).includes('key_hash'), false);
});

test('create accepts explicit scopes and validates label/scopes/workspace mismatch', async () => {
  const ok = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
    body: { label: 'Admin key', scopes: ['tasks:read', 'tasks:write', 'workforce:read', 'workforce:sync'] },
  });
  assert.equal(ok.status, 201, ok.text);
  assert.deepEqual(ok.json.workspace_key.scopes, ['tasks:read', 'tasks:write', 'workforce:read', 'workforce:sync']);

  for (const body of [
    { label: '' },
    { label: 'x'.repeat(101) },
    { label: 'x', scopes: [] },
    { label: 'x', scopes: ['bogus:read'] },
    { label: 'x', scopes: ['tasks:write'] },
    { label: 'x', scopes: ['workforce:sync'] },
    { label: 'x', scopes: ['spaces:write'] },
    { label: 'x', workspace_id: 'ws_other' },
  ]) {
    const res = await req('POST', '/api/workspaces/ws_k/keys', {
      cookie: ownerLogin.cookie,
      headers: authHeaders(ownerLogin.csrf),
      body,
    });
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.text}`);
  }
  const badScope = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { label: 'x', scopes: ['bogus:read'] },
  });
  assert.equal(badScope.json.code, 'unsupported_scope');
});

test('owner/admin gate, CSRF, cross-workspace and non-member 404', async () => {
  const body = { label: 'gate test' };
  // member -> 403; stranger -> 404; other workspace -> 404
  for (const [login, expected] of [[memberLogin, 403], [strangerLogin, 404]]) {
    const res = await req('POST', '/api/workspaces/ws_k/keys', {
      cookie: login.cookie,
      headers: authHeaders(login.csrf),
      body,
    });
    assert.equal(res.status, expected, res.text);
  }
  const listMember = await req('GET', '/api/workspaces/ws_k/keys', { cookie: memberLogin.cookie });
  assert.equal(listMember.status, 403);
  const listStranger = await req('GET', '/api/workspaces/ws_k/keys', { cookie: strangerLogin.cookie });
  assert.equal(listStranger.status, 404);
  const listOther = await req('GET', '/api/workspaces/ws_k/keys', { cookie: otherLogin.cookie });
  assert.equal(listOther.status, 404);
  // missing CSRF -> 403
  const noCsrf = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    body,
  });
  assert.equal(noCsrf.status, 403);
  // unauthenticated -> 401
  const anon = await req('GET', '/api/workspaces/ws_k/keys');
  assert.equal(anon.status, 401);
  // admin can mint and list
  const adminMint = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
    body: { label: 'admin gate ok' },
  });
  assert.equal(adminMint.status, 201, adminMint.text);
  const adminList = await req('GET', '/api/workspaces/ws_k/keys', { cookie: adminLogin.cookie });
  assert.equal(adminList.status, 200);
});

test('revoke is idempotent, 404 for unknown/other workspace, audits key.revoke', async () => {
  const mint = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { label: 'to revoke' },
  });
  assert.equal(mint.status, 201);
  const keyId = mint.json.workspace_key.id;

  // other workspace's member (owner is a member there) cannot revoke ws_k key through ws_other
  const cross = await req('DELETE', `/api/workspaces/ws_other/keys/${keyId}`, {
    cookie: otherLogin.cookie,
    headers: authHeaders(otherLogin.csrf),
  });
  assert.equal(cross.status, 404, cross.text);

  const first = await req('DELETE', `/api/workspaces/ws_k/keys/${keyId}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.already_revoked, false);
  assert.equal(first.json.workspace_key.status, 'revoked');
  assert.ok(first.json.workspace_key.revoked_at);
  const revokedAt = first.json.workspace_key.revoked_at;

  const second = await req('DELETE', `/api/workspaces/ws_k/keys/${keyId}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.already_revoked, true);
  assert.equal(second.json.workspace_key.revoked_at, revokedAt);

  const unknown = await req('DELETE', '/api/workspaces/ws_k/keys/key_missing', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(unknown.status, 404);

  const audit = await store.listAuditEvents('ws_k');
  const revokeRows = audit.filter((r) => r.action === 'key.revoke' && r.target === keyId);
  assert.ok(revokeRows.length >= 1);
  assert.equal(revokeRows[0].actor, 'k-owner@example.com');
  assert.deepEqual(revokeRows[0].metadata, {
    prefix: mint.json.workspace_key.prefix, label: 'to revoke', scopes: ['tasks:read', 'workforce:read'],
  });
  assert.equal(JSON.stringify(audit).includes(mint.json.key), false);
});

test('rotate revokes old and mints replacement atomically with rotated_from, same label/scopes', async () => {
  const mint = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
    body: { label: 'rotate me', scopes: ['tasks:read', 'tasks:write'] },
  });
  assert.equal(mint.status, 201);
  const oldId = mint.json.workspace_key.id;

  const cross = await req('POST', `/api/workspaces/ws_other/keys/${oldId}/rotate`, {
    cookie: otherLogin.cookie,
    headers: authHeaders(otherLogin.csrf),
  });
  assert.equal(cross.status, 404);

  const rotated = await req('POST', `/api/workspaces/ws_k/keys/${oldId}/rotate`, {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
  });
  assert.equal(rotated.status, 201, rotated.text);
  assert.match(rotated.headers.get('cache-control') || '', /no-store/);
  assert.match(rotated.json.key, KEY_RE);
  assert.notEqual(rotated.json.key, mint.json.key);
  assert.equal(rotated.json.rotated_from, oldId);
  assert.equal(rotated.json.workspace_key.rotated_from, oldId);
  assert.equal(rotated.json.workspace_key.label, 'rotate me');
  assert.deepEqual(rotated.json.workspace_key.scopes, ['tasks:read', 'tasks:write']);
  assert.equal(rotated.json.workspace_key.status, 'active');
  assert.equal(rotated.json.previous_workspace_key.id, oldId);
  assert.equal(rotated.json.previous_workspace_key.status, 'revoked');
  assert.ok(rotated.json.previous_workspace_key.revoked_at);

  const rows = await store.listWorkspaceKeys('ws_k');
  const oldRow = rows.find((r) => r.id === oldId);
  const newRow = rows.find((r) => r.id === rotated.json.workspace_key.id);
  assert.ok(oldRow.revoked_at);
  assert.equal(newRow.revoked_at, null);
  assert.equal(newRow.rotated_from, oldId);
  assert.equal(newRow.key_hash, sha256Hex(rotated.json.key));

  const audit = await store.listAuditEvents('ws_k');
  const rotateRow = audit.find((r) => r.action === 'key.rotate' && r.target === oldId);
  assert.ok(rotateRow);
  assert.equal(rotateRow.actor, 'k-admin@example.com');
  assert.deepEqual(rotateRow.metadata, {
    prefix: rotated.json.workspace_key.prefix,
    label: 'rotate me',
    scopes: ['tasks:read', 'tasks:write'],
  });
  assert.equal(JSON.stringify(audit).includes(rotated.json.key), false);
});

// --- offboarding ------------------------------------------------------------

test('removing a member revokes unified keys they created; other creators keep theirs; last owner guard', async () => {
  // Admin creates a key (admin will be removed below).
  const adminKey = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
    body: { label: 'admin offboard key' },
  });
  assert.equal(adminKey.status, 201, adminKey.text);
  const adminKeyId = adminKey.json.workspace_key.id;

  // Owner creates a key that must survive.
  const ownerKey = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { label: 'owner keep key' },
  });
  assert.equal(ownerKey.status, 201, ownerKey.text);
  const ownerKeyId = ownerKey.json.workspace_key.id;

  // Last-owner guard unchanged: removing the only owner is 409.
  const lastOwner = await req('DELETE', `/api/workspaces/ws_k/members/${owner.id}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(lastOwner.status, 409, lastOwner.text);
  assert.equal(lastOwner.json.code, 'last_owner');

  // Remove the admin: their unified key is revoked.
  const removed = await req('DELETE', `/api/workspaces/ws_k/members/${admin.id}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(removed.status, 200, removed.text);
  assert.ok(removed.json.workspace_keys_revoked >= 1);

  const rows = await store.listWorkspaceKeys('ws_k');
  const adminRow = rows.find((r) => r.id === adminKeyId);
  const ownerRow = rows.find((r) => r.id === ownerKeyId);
  assert.ok(adminRow.revoked_at, 'removed admin key revoked');
  assert.equal(ownerRow.revoked_at, null, 'other creator key stays active');

  const audit = await store.listAuditEvents('ws_k');
  const removeRow = audit.find((r) => r.action === 'member.remove' && r.target === admin.id);
  assert.ok(removeRow);
  assert.ok(removeRow.metadata.workspace_keys_revoked >= 1);

  // Owner/admin removal included: add a second owner, have them mint, remove them.
  const secondOwner = await ensureUser('sub_k_owner2', 'k-owner2@example.com', 'Owner2');
  await store.addMember('ws_k', secondOwner.id, 'owner');
  const owner2Login = await ssoLogin('sub_k_owner2', 'k-owner2@example.com', 'Owner2');
  const owner2Key = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: owner2Login.cookie,
    headers: authHeaders(owner2Login.csrf),
    body: { label: 'second owner key' },
  });
  assert.equal(owner2Key.status, 201, owner2Key.text);
  const owner2KeyId = owner2Key.json.workspace_key.id;

  const removeOwner2 = await req('DELETE', `/api/workspaces/ws_k/members/${secondOwner.id}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(removeOwner2.status, 200, removeOwner2.text);
  assert.ok(removeOwner2.json.workspace_keys_revoked >= 1);
  const after = await store.listWorkspaceKeys('ws_k');
  assert.ok(after.find((r) => r.id === owner2KeyId).revoked_at, 'removed owner key revoked');
  assert.equal(after.find((r) => r.id === ownerKeyId).revoked_at, null);
});

// --- purge ------------------------------------------------------------------

test('completePurge deletes the workspace workspace_keys rows and reports the count', async () => {
  const ws = await store.createWorkspace({
    id: 'ws_purgekeys', name: 'Purge Keys', slug: 'purge-keys', actor: 'k-owner@example.com',
    ownerUserId: owner.id, auditId: 'aud_purgekeys',
  });
  assert.ok(ws.workspace);
  const now = new Date().toISOString();
  await store.createWorkspaceKey({
    id: 'key_purge_1', workspaceId: 'ws_purgekeys', keyHash: sha256Hex('x'), prefix: 'tnn_aaaa1111',
    label: 'one', scopes: ['tasks:read'], createdBy: 'k-owner@example.com', now,
  });
  await store.createWorkspaceKey({
    id: 'key_purge_2', workspaceId: 'ws_purgekeys', keyHash: sha256Hex('y'), prefix: 'tnn_bbbb2222',
    label: 'two', scopes: ['tasks:read'], createdBy: 'k-owner@example.com', now,
  });
  // Another workspace's key must survive.
  await store.createWorkspaceKey({
    id: 'key_keep', workspaceId: 'ws_k', keyHash: sha256Hex('z'), prefix: 'tnn_cccc3333',
    label: 'keep', scopes: ['tasks:read'], createdBy: 'k-owner@example.com', now,
  });
  const result = await store.completePurge('ws_purgekeys', { now });
  assert.equal(result.deleted.workspace_keys, 2);
  assert.equal((await store.listWorkspaceKeys('ws_purgekeys')).length, 0);
  assert.ok((await store.listWorkspaceKeys('ws_k')).some((r) => r.id === 'key_keep'));
});

test('KEYS-M0-01: a key can be minted with flows:read + reports:read and the API rejects writes without reads', async () => {
  const ok = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { label: 'Flows agent', scopes: ['flows:read', 'flows:write', 'reports:read'] },
  });
  assert.equal(ok.status, 201, ok.text);
  assert.deepEqual(ok.json.workspace_key.scopes, ['flows:read', 'flows:write', 'reports:read']);
  const denied = await req('POST', '/api/workspaces/ws_k/keys', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { label: 'Bad', scopes: ['reports:write'] },
  });
  assert.equal(denied.status, 400, denied.text);
  assert.equal(denied.json.code, 'scope_requires');
});
