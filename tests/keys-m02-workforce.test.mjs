// Keys M0.2: Workforce dual-accept for unified workspace_keys, fail-closed
// lookup, archived workspace 403, and legacy JSON mint/rotate closed under the
// Spaces cutover.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-m02-workforce-'));
const SERVICE_TOKEN_KEY = 'test-keys-m02-workforce-service-token-key-0123456789';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-keys-m02-workforce-session-secret-0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://127.0.0.1';
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
process.env.WORKFORCE_SPACES_MEMBERS = 'on';
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_wf', name: 'Keyed Crew', slug: 'workforce', createdBy: 'seed' });
await store.forWorkspace('ws_wf').seedDefaultOrg({ reset: true });

async function req(method, pathname, { key = null, cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (key) h.authorization = `Bearer ${key}`;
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
  return { status: res.status, headers: res.headers, text, json };
}

function seedUnified(workspaceId, { scopes = ['workforce:read'], revokedAt = null, label = 'unified' } = {}) {
  const gen = generateApiKey();
  const id = `key_${gen.prefix}`;
  store.db.prepare(
    `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`
  ).run(id, workspaceId, gen.keyHash, gen.prefix, label, JSON.stringify(scopes), 'owner@example.com', now, revokedAt);
  return { id, key: gen.key, prefix: gen.prefix };
}

async function seedLegacy(workspaceId, { scopes = ['workforce:read'], label = 'legacy' } = {}) {
  const gen = generateApiKey();
  const id = `key_legacy_${gen.prefix}`;
  await store.createApiKey({
    id, workspaceId, keyHash: gen.keyHash, prefix: gen.prefix, label, scopes,
    createdBy: 'owner@example.com', now,
  });
  return { id, key: gen.key, prefix: gen.prefix };
}

async function ssoLogin(role, { sub, email, workspaceId = 'ws_wf', workspaceSlug = 'workforce' }) {
  const token = signWorkforceServiceToken({
    sub, email, name: `${role} user`,
    workspace_id: workspaceId, workspace_slug: workspaceSlug, workspace_name: 'Keyed Crew', role,
  }, SERVICE_TOKEN_KEY);
  const res = await fetch(`${base}/auth/sso?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const cookieHeader = raw.find((c) => c.startsWith('__Host-wf_session='));
  assert.ok(cookieHeader, `sso login failed: ${res.status}`);
  const cookie = cookieHeader.split(';')[0];
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

test('F1: unified Workforce key authenticates; revoked/wrong-hash/store error reject', async () => {
  const ok = seedUnified('ws_wf');
  const res = await req('GET', '/api/sync/org', { key: ok.key });
  assert.equal(res.status, 200, res.text);
  const row = store.db.prepare('SELECT last_used_at FROM workspace_keys WHERE id = ?').get(ok.id);
  assert.ok(row.last_used_at, 'unified key last_used_at touched');

  const revoked = seedUnified('ws_wf', { revokedAt: now });
  assert.equal((await req('GET', '/api/sync/org', { key: revoked.key })).status, 401);

  const legacy = await seedLegacy('ws_wf');
  store.db.prepare(
    `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
  ).run(`key_collide_${legacy.prefix}`, 'ws_wf', 'f'.repeat(64), legacy.prefix, 'collision', '["workforce:read"]', 'owner@example.com', now);
  assert.equal((await req('GET', '/api/sync/org', { key: legacy.key })).status, 401);

  const original = store.findWorkspaceKeysByPrefix;
  store.findWorkspaceKeysByPrefix = async () => { throw new Error('boom'); };
  try {
    const errRes = await req('GET', '/api/sync/org', { key: ok.key });
    assert.equal(errRes.status, 503, errRes.text);
    assert.equal(errRes.json.code, 'key_store_unavailable');
  } finally {
    store.findWorkspaceKeysByPrefix = original;
  }
});

test('F3: archived workspace returns 403 workspace_archived for unified and legacy keys', async () => {
  const unified = seedUnified('ws_wf');
  const legacy = await seedLegacy('ws_wf');
  store.db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(now, 'ws_wf');
  try {
    for (const key of [unified.key, legacy.key]) {
      const res = await req('GET', '/api/sync/org', { key });
      assert.equal(res.status, 403, res.text);
      assert.equal(res.json.code, 'workspace_archived');
      const mcp = await req('POST', '/mcp', {
        key,
        headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      assert.equal(mcp.status, 403, mcp.text);
      assert.equal(mcp.json.code, 'workspace_archived');
    }
  } finally {
    store.db.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?').run('ws_wf');
  }
});

test('F4: legacy JSON mint and rotate are closed when the Spaces cutover is on', async () => {
  const owner = await ssoLogin('owner', { sub: 'sub_wf_owner', email: 'wf-owner@example.com' });
  const created = await req('POST', '/api/keys', {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
    body: { label: 'legacy-mint' },
  });
  assert.equal(created.status, 410, created.text);
  assert.equal(created.json.code, 'legacy_mint_disabled');

  const legacy = await seedLegacy('ws_wf');
  const rotate = await req('POST', `/api/keys/${legacy.id}/rotate`, {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
    body: {},
  });
  assert.equal(rotate.status, 410, rotate.text);
  assert.equal(rotate.json.code, 'legacy_mint_disabled');

  // Revoke stays available for legacy keys.
  const revoke = await req('DELETE', `/api/keys/${legacy.id}`, {
    cookie: owner.cookie,
    headers: { 'x-csrf-token': owner.csrf },
  });
  assert.equal(revoke.status, 200, revoke.text);
});
