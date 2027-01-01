// Keys M0.2: tenon dual-accept for unified workspace_keys, fail-closed lookup,
// archived workspace 403, route->scope allowlist, MCP scope tags, legacy mint
// closed under the Spaces cutover, and the owner/admin legacy keys list gate.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SESSION_COOKIE,
  buildSessionCookieValue,
  generateApiKey,
  hashSessionId,
} from '../lib/auth.mjs';
import { signSpacesToTenonToken } from '../lib/spaces-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-m02-tenon-'));
const SSO_KEY = 'test-keys-m02-tenon-sso-key-0123456789abcdef0123456789';

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-keys-m02-tenon-session-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://127.0.0.1';
process.env.TENON_SPACES_MEMBERS = 'on';
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_SSO_KEY = SSO_KEY;
delete process.env.TENON_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const now = new Date().toISOString();

const owner = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await store.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
const member = await store.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
await store.createWorkspace({
  id: 'ws_a', name: 'Alpha', slug: 'alpha', ownerUserId: owner.id, createdBy: 'seed', now,
});
const addMember = store.db.prepare(
  'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
);
addMember.run('ws_a', admin.id, 'admin', now);
addMember.run('ws_a', member.id, 'member', now);
await store.createWorkspace({
  id: 'ws_b', name: 'Beta', slug: 'beta', ownerUserId: owner.id, createdBy: 'seed', now,
});
const wsB = store.forWorkspace('ws_b');
await wsB.createTask({
  id: 'tsk_b',
  fields: {
    title: 'Beta task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: now, condition: null, timeout_at: null,
    needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed', now,
});

function seedUnified(workspaceId, { scopes = ['tasks:read'], revokedAt = null, label = 'unified' } = {}) {
  const gen = generateApiKey();
  const id = `key_${gen.prefix}`;
  store.db.prepare(
    `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`
  ).run(id, workspaceId, gen.keyHash, gen.prefix, label, JSON.stringify(scopes), 'owner@example.com', now, revokedAt);
  return { id, key: gen.key, prefix: gen.prefix };
}

async function seedLegacy(workspaceId, { scopes = null, label = 'legacy' } = {}) {
  const gen = generateApiKey();
  const id = `key_legacy_${gen.prefix}`;
  await store.createApiKey({
    id, workspaceId, keyHash: gen.keyHash, prefix: gen.prefix, label,
    scopes, createdBy: 'owner@example.com', now,
  });
  return { id, key: gen.key, prefix: gen.prefix };
}

async function http(method, pathname, { key = null, cookie = null, headers = {}, json } = {}) {
  const h = { ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html or empty */ }
  return { status: res.status, headers: res.headers, text, json: parsed };
}

function rpc(key, id, method, params = {}) {
  return http('POST', '/mcp', {
    key,
    headers: { accept: 'application/json, text/event-stream' },
    json: { jsonrpc: '2.0', id, method, params },
  });
}

async function cookieFor(userId, sessionId) {
  await store.createSession({
    idHash: hashSessionId(sessionId),
    userId,
    csrfToken: `csrf_${sessionId}`,
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  return `${SESSION_COOKIE}=${buildSessionCookieValue(sessionId, process.env.TENON_SESSION_SECRET)}`;
}

test('F1: unified key authenticates, revoked/wrong-hash reject, store error fails closed', async () => {
  const ok = seedUnified('ws_a', { scopes: ['tasks:read'] });
  const res = await http('GET', '/api/tasks', { key: ok.key });
  assert.equal(res.status, 200, res.text);
  const row = store.db.prepare('SELECT last_used_at FROM workspace_keys WHERE id = ?').get(ok.id);
  assert.ok(row.last_used_at, 'unified key last_used_at touched');

  const revoked = seedUnified('ws_a', { revokedAt: now });
  const revokedRes = await http('GET', '/api/tasks', { key: revoked.key });
  assert.equal(revokedRes.status, 401, revokedRes.text);

  // Prefix matches a unified row with a different hash; the matching legacy row
  // must not be accepted (no fallback on hash mismatch).
  const legacy = await seedLegacy('ws_a');
  store.db.prepare(
    `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
  ).run(`key_collide_${legacy.prefix}`, 'ws_a', 'f'.repeat(64), legacy.prefix, 'collision', '["tasks:read"]', 'owner@example.com', now);
  const mismatch = await http('GET', '/api/tasks', { key: legacy.key });
  assert.equal(mismatch.status, 401, mismatch.text);

  // Store read error fails closed with 503 and never falls through.
  const original = store.findWorkspaceKeysByPrefix;
  store.findWorkspaceKeysByPrefix = async () => { throw new Error('boom'); };
  try {
    const errRes = await http('GET', '/api/tasks', { key: ok.key });
    assert.equal(errRes.status, 503, errRes.text);
    assert.equal(errRes.json.code, 'key_store_unavailable');
  } finally {
    store.findWorkspaceKeysByPrefix = original;
  }

  // Cross-workspace resource read is 404 (workspace comes only from the key).
  const cross = await http('GET', '/api/tasks/tsk_b', { key: ok.key });
  assert.equal(cross.status, 404, cross.text);
});

test('F3: archived workspace rejects unified and legacy keys with 403 workspace_archived', async () => {
  const unified = seedUnified('ws_a', { scopes: ['tasks:read'] });
  const legacy = await seedLegacy('ws_a');
  store.db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(now, 'ws_a');
  try {
    for (const key of [unified.key, legacy.key]) {
      const res = await http('GET', '/api/tasks', { key });
      assert.equal(res.status, 403, res.text);
      assert.equal(res.json.code, 'workspace_archived');
    }
  } finally {
    store.db.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?').run('ws_a');
  }
});

test('F2: route->scope matrix (tasks/flows/reports/workforce/legacy/default-deny)', async () => {
  const tasksRead = seedUnified('ws_a', { scopes: ['tasks:read'] });
  const tasksWrite = seedUnified('ws_a', { scopes: ['tasks:read', 'tasks:write'] });
  const flowsRead = seedUnified('ws_a', { scopes: ['flows:read'] });
  const reportsRead = seedUnified('ws_a', { scopes: ['reports:read'] });
  const workforceRead = seedUnified('ws_a', { scopes: ['workforce:read'] });
  const legacy = await seedLegacy('ws_a', { scopes: null });

  assert.equal((await http('GET', '/api/tasks', { key: tasksRead.key })).status, 200);
  assert.equal((await http('GET', '/api/goals', { key: tasksRead.key })).status, 200);
  assert.equal((await http('GET', '/api/members', { key: tasksRead.key })).status, 200);
  const deniedPost = await http('POST', '/api/tasks', { key: tasksRead.key, json: { title: 'no' } });
  assert.equal(deniedPost.status, 403, deniedPost.text);
  assert.equal(deniedPost.json.code, 'insufficient_scope');
  assert.equal(deniedPost.json.details.required_scope, 'tasks:write');
  const deniedGoal = await http('POST', '/api/goals', { key: tasksRead.key, json: { title: 'x', outcome: 'y' } });
  assert.equal(deniedGoal.status, 403, deniedGoal.text);

  const writeRes = await http('POST', '/api/tasks', { key: tasksWrite.key, json: { title: 'ok write' } });
  assert.equal(writeRes.status, 201, writeRes.text);
  assert.equal((await http('GET', '/api/tasks', { key: tasksWrite.key })).status, 200);

  assert.equal((await http('GET', '/api/flows', { key: flowsRead.key })).status, 200);
  assert.equal((await http('POST', '/api/flows', { key: flowsRead.key, json: { name: 'x' } })).status, 403);
  assert.equal((await http('GET', '/api/tasks', { key: flowsRead.key })).status, 403);

  assert.equal((await http('GET', '/api/reports/runs', { key: reportsRead.key })).status, 200);
  const reportWrite = await http('POST', '/api/reports/send-now', { key: reportsRead.key, json: {} });
  assert.equal(reportWrite.status, 403, reportWrite.text);

  const wfDenied = await http('GET', '/api/tasks', { key: workforceRead.key });
  assert.equal(wfDenied.status, 403, wfDenied.text);
  assert.equal(wfDenied.json.code, 'insufficient_scope');

  // Legacy unscoped keys keep full access during the dual-accept window (Q6).
  const legacyWrite = await http('POST', '/api/tasks', { key: legacy.key, json: { title: 'legacy write' } });
  assert.equal(legacyWrite.status, 201, legacyWrite.text);

  // Unmapped /api route is default-denied for keys.
  const unmapped = await http('GET', '/api/not-a-route', { key: tasksRead.key });
  assert.equal(unmapped.status, 403, unmapped.text);
  assert.equal(unmapped.json.code, 'insufficient_scope');
});

test('F2: MCP rejects keys with no tenon scope and enforces tool scope tags', async () => {
  const workforceRead = seedUnified('ws_a', { scopes: ['workforce:read'] });
  const noTenon = await rpc(workforceRead.key, 1, 'tools/list');
  assert.equal(noTenon.status, 403, noTenon.text);
  assert.equal(noTenon.json.code, 'insufficient_scope');

  const tasksRead = seedUnified('ws_a', { scopes: ['tasks:read'] });
  const list = await rpc(tasksRead.key, 2, 'tools/list');
  assert.equal(list.status, 200, list.text);
  const names = list.json.result.tools.map((t) => t.name);
  assert.ok(names.includes('list_tasks'));
  assert.ok(!names.includes('create_task'));

  const readCall = await rpc(tasksRead.key, 3, 'tools/call', { name: 'list_tasks', arguments: {} });
  assert.equal(readCall.status, 200, readCall.text);

  const writeDenied = await rpc(tasksRead.key, 4, 'tools/call', {
    name: 'create_task', arguments: { title: 'nope' },
  });
  assert.equal(writeDenied.status, 403, writeDenied.text);
  assert.equal(writeDenied.json.code, 'insufficient_scope');

  const tasksWrite = seedUnified('ws_a', { scopes: ['tasks:read', 'tasks:write'] });
  const writeCall = await rpc(tasksWrite.key, 5, 'tools/call', {
    name: 'create_task', arguments: { title: 'mcp write' },
  });
  assert.equal(writeCall.status, 200, writeCall.text);
});

test('F4: legacy keys page is owner/admin only; service op=keys mint is closed', async () => {
  const ownerCookie = await cookieFor(owner.id, 'keys-owner-session');
  const adminCookie = await cookieFor(admin.id, 'keys-admin-session');
  const memberCookie = await cookieFor(member.id, 'keys-member-session');

  const ownerPage = await http('GET', '/w/alpha/settings/keys', { cookie: ownerCookie });
  assert.equal(ownerPage.status, 200, ownerPage.text);
  const adminPage = await http('GET', '/w/alpha/settings/keys', { cookie: adminCookie });
  assert.equal(adminPage.status, 200, adminPage.text);
  const memberPage = await http('GET', '/w/alpha/settings/keys', { cookie: memberCookie });
  assert.equal(memberPage.status, 403, memberPage.text);

  const svcToken = signSpacesToTenonToken({
    op: 'keys',
    actor_user_id: owner.id,
    actor_email: owner.email,
    workspace_id: 'ws_a',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 60,
  }, SSO_KEY);
  const svcHeaders = { authorization: `Bearer ${svcToken}`, 'content-type': 'application/json' };
  const svcCreate = await http('POST', '/api/service/workspaces/ws_a/keys', {
    headers: svcHeaders, json: { label: 'legacy-mint' },
  });
  assert.equal(svcCreate.status, 410, svcCreate.text);
  assert.equal(svcCreate.json.code, 'legacy_mint_disabled');
  const svcList = await http('GET', '/api/service/workspaces/ws_a/keys', { headers: svcHeaders });
  assert.equal(svcList.status, 200, svcList.text);
});
