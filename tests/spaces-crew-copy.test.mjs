// Spaces M0.2 crew copy endpoint tests: authorize owner/admin in BOTH workspaces from
// the session, reject body/path swaps, 404 cross-workspace, 409 target-has-org and
// archived, 403 non-admin/legacy roles, dry run, idempotency and the svc1 service call.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { verifySpacesToWorkforceToken } from '../lib/workforce-sso.mjs';
import { createSqliteSpacesStore } from '../lib/spaces-store-sqlite.mjs';
import { FIXTURE_COUNTS } from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-crew-copy-'));
const SSO_KEY = 'test-spaces-crew-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-crew-session-secret-0123456789abcdef0123456789';
const SERVICE_KEY = 'test-spaces-workforce-service-key-0123456789abcdef';

// --- Stub Workforce service -------------------------------------------------
const stub = {
  requests: [],
  mode: 'ok',
  seenKeys: new Map(),
};

const workforceStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const verified = verifySpacesToWorkforceToken(token, SERVICE_KEY);
  const record = {
    method: req.method,
    url: req.url,
    claims: verified.ok ? verified.claims : null,
    tokenError: verified.ok ? null : verified.error,
    idempotencyKey: req.headers['idempotency-key'] || null,
    body,
  };
  stub.requests.push(record);
  const send = (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  if (!verified.ok) {
    send(401, { error: 'Unauthorized service token', code: 'service_auth_failed' });
    return;
  }
  if (stub.mode === 'target_has_org') {
    send(409, { error: 'Target workspace already has a Workforce org', code: 'target_has_org' });
    return;
  }
  const counts = { org: 1, ...FIXTURE_COUNTS };
  const from = body?.from_workspace_id;
  const to = body?.to_workspace_id;
  const name = body?.name || 'Spaces Gate Crew (copy)';
  if (body?.dry_run === true) {
    send(200, {
      dry_run: true,
      mode: 'copy',
      from_workspace_id: from,
      to_workspace_id: to,
      name,
      counts,
      source: {
        employees: 14,
        teams: 6,
        positions: 14,
        reporting_edges: 20,
        edges_active: 13,
        edges_ended: 7,
        employees_by_state: { active: 12, onboarding: 1, terminated: 1 },
      },
      target: { has_org: false },
    });
    return;
  }
  const key = req.headers['idempotency-key'] || null;
  const prior = key ? stub.seenKeys.get(key) : null;
  const transferId = prior?.transfer_id || `xfer_stub_${stub.requests.length}`;
  if (key && !prior) stub.seenKeys.set(key, { transfer_id: transferId });
  send(prior ? 200 : 201, {
    ok: true,
    dry_run: false,
    mode: 'copy',
    transfer_id: transferId,
    replayed: Boolean(prior),
    from_workspace_id: from,
    to_workspace_id: to,
    name,
    counts,
    employees: { total: 14, draft: 14 },
    summary: { version: 1, counts: { teams: 6, employees: 14, draft_employees: 14, reporting_edges: 20 } },
    audit: {
      source: { id: 'aud_stub_src', workspace_id: from },
      target: { id: 'aud_stub_dst', workspace_id: to },
    },
  });
});
await new Promise((resolve) => workforceStub.listen(0, '127.0.0.1', resolve));
const workforceUrl = `http://127.0.0.1:${workforceStub.address().port}`;

// --- Spaces server ----------------------------------------------------------
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_WORKFORCE_URL = workforceUrl;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const testDb = new DatabaseSync(DB_PATH);

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  workforceStub.closeAllConnections?.();
  await new Promise((resolve) => workforceStub.close(resolve));
  try { testDb.close(); } catch { /* ignore */ }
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
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email) {
  const token = signSpacesServiceToken({ sub, email, name: email.split('@')[0] }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

const owner = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await store.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
const member = await store.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
const legacy = await store.upsertUser({ googleSub: 'sub_legacy', email: 'legacy@example.com', name: 'Legacy' });
const adminBOnly = await store.upsertUser({ googleSub: 'sub_admin_b', email: 'admin-b@example.com', name: 'Admin B' });
const adminAOnly = await store.upsertUser({ googleSub: 'sub_admin_a', email: 'admin-a@example.com', name: 'Admin A' });
const stranger = await store.upsertUser({ googleSub: 'sub_stranger', email: 'stranger@example.com', name: 'Stranger' });

await store.createWorkspace({ id: 'ws_src', name: 'Source', slug: 'source', ownerUserId: owner.id });
await store.createWorkspace({ id: 'ws_dst', name: 'Target', slug: 'target', ownerUserId: owner.id });
await store.createWorkspace({ id: 'ws_arch_target', name: 'Archived target', slug: 'arch-target', ownerUserId: owner.id });
await store.createWorkspace({ id: 'ws_arch_src', name: 'Archived source', slug: 'arch-src', ownerUserId: owner.id });

for (const ws of ['ws_src', 'ws_dst']) {
  await store.addMember(ws, admin.id, 'admin');
  await store.addMember(ws, member.id, 'member');
  await store.addMember(ws, legacy.id, 'member');
}
await store.addMember('ws_dst', adminBOnly.id, 'admin');
await store.addMember('ws_src', adminAOnly.id, 'admin');
// Legacy manager/viewer docs are normalized to member and must never be admin.
testDb.prepare(
  'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
).run('ws_src', legacy.id, 'manager', new Date().toISOString());
testDb.prepare(
  'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
).run('ws_dst', legacy.id, 'manager', new Date().toISOString());
testDb.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), 'ws_arch_target');
testDb.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), 'ws_arch_src');

const ownerAuth = await ssoLogin('sub_owner', 'owner@example.com');
const adminAuth = await ssoLogin('sub_admin', 'admin@example.com');
const memberAuth = await ssoLogin('sub_member', 'member@example.com');
const legacyAuth = await ssoLogin('sub_legacy', 'legacy@example.com');
const adminBOnlyAuth = await ssoLogin('sub_admin_b', 'admin-b@example.com');
const adminAOnlyAuth = await ssoLogin('sub_admin_a', 'admin-a@example.com');
const strangerAuth = await ssoLogin('sub_stranger', 'stranger@example.com');

function copyCall(who, workspaceRef, body, { idempotencyKey = null, csrf = true } = {}) {
  const headers = {};
  if (csrf) headers['x-csrf-token'] = who.csrf;
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return req('POST', `/api/workspaces/${workspaceRef}/crews/copy`, {
    cookie: who.cookie,
    headers,
    body,
  });
}

test('owner and admin can copy: authorizes both workspaces and sends actor id/email in svc1', async () => {
  stub.requests.length = 0;
  const dry = await copyCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    dry_run: true,
  });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.json.dry_run, true);
  assert.deepEqual(dry.json.counts, { org: 1, ...FIXTURE_COUNTS });
  assert.equal(dry.json.target.has_org, false);
  assert.equal(stub.requests.length, 1);
  const dryReq = stub.requests[0];
  assert.equal(dryReq.url, '/api/org/transfer');
  assert.equal(dryReq.tokenError, null);
  assert.equal(dryReq.claims.iss, 'spaces');
  assert.equal(dryReq.claims.aud, 'workforce');
  assert.equal(dryReq.claims.actor_user_id, owner.id);
  assert.equal(dryReq.claims.actor_email, 'owner@example.com');
  assert.equal(dryReq.claims.from_workspace_id, 'ws_src');
  assert.equal(dryReq.claims.to_workspace_id, 'ws_dst');
  assert.equal(dryReq.claims.mode, 'copy');
  assert.equal(dryReq.body.from_workspace_id, 'ws_src');
  assert.equal(dryReq.body.to_workspace_id, 'ws_dst');
  assert.equal(dryReq.body.mode, 'copy');
  assert.equal(dryReq.body.dry_run, true);
  assert.equal(dryReq.idempotencyKey, null);

  const actual = await copyCall(adminAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    name: 'Copied Crew',
  }, { idempotencyKey: 'spaces-key-1' });
  assert.equal(actual.status, 201, actual.text);
  assert.equal(actual.json.ok, true);
  assert.equal(actual.json.counts.employees, 14);
  assert.equal(actual.json.workspace.id, 'ws_dst');
  assert.equal(actual.json.workspace.role, 'admin');
  assert.equal(actual.json.from_workspace.id, 'ws_src');
  assert.equal(stub.requests.length, 2);
  const actualReq = stub.requests[1];
  assert.equal(actualReq.claims.actor_user_id, admin.id);
  assert.equal(actualReq.claims.actor_email, 'admin@example.com');
  assert.equal(actualReq.idempotencyKey, 'spaces-key-1');
  assert.equal(actualReq.body.name, 'Copied Crew');
  assert.equal(actualReq.body.dry_run, false);
});

test('body/path workspace mismatch and same-workspace are rejected before calling Workforce', async () => {
  const before = stub.requests.length;
  const mismatchId = await copyCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    to_workspace_id: 'ws_src',
  });
  assert.equal(mismatchId.status, 400, mismatchId.text);
  assert.equal(mismatchId.json.code, 'workspace_mismatch');

  const mismatchField = await copyCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    workspace_id: 'ws_src',
  });
  assert.equal(mismatchField.status, 400, mismatchField.text);
  assert.equal(mismatchField.json.code, 'workspace_mismatch');

  const mismatchSlug = await copyCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    to_workspace_slug: 'source',
  });
  assert.equal(mismatchSlug.status, 400, mismatchSlug.text);
  assert.equal(mismatchSlug.json.code, 'workspace_mismatch');

  const same = await copyCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_dst' });
  assert.equal(same.status, 400, same.text);
  assert.equal(same.json.code, 'same_workspace');
  assert.equal(stub.requests.length, before);
});

test('cross-workspace non-members get 404, not an existence oracle', async () => {
  const before = stub.requests.length;
  const adminBOnlyRes = await copyCall(adminBOnlyAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(adminBOnlyRes.status, 404, adminBOnlyRes.text);
  assert.equal(adminBOnlyRes.json.code, 'not_found');

  const adminAOnlyRes = await copyCall(adminAOnlyAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(adminAOnlyRes.status, 404, adminAOnlyRes.text);

  const strangerRes = await copyCall(strangerAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(strangerRes.status, 404, strangerRes.text);

  const unknownFrom = await copyCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_missing' });
  assert.equal(unknownFrom.status, 404, unknownFrom.text);
  assert.equal(stub.requests.length, before);
});

test('non-admin members and legacy manager/viewer roles are 403 in either workspace', async () => {
  const before = stub.requests.length;
  const memberRes = await copyCall(memberAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(memberRes.status, 403, memberRes.text);
  assert.equal(memberRes.json.code, 'forbidden');

  const legacyRes = await copyCall(legacyAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(legacyRes.status, 403, legacyRes.text);
  assert.equal(legacyRes.json.code, 'forbidden');

  // Admin in B, plain member in A -> still forbidden.
  testDb.prepare(
    'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
  ).run('ws_src', adminBOnly.id, 'member', new Date().toISOString());
  const oneSideRes = await copyCall(adminBOnlyAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(oneSideRes.status, 403, oneSideRes.text);
  assert.equal(oneSideRes.json.code, 'forbidden');
  assert.equal(stub.requests.length, before);
});

test('target with an org maps Workforce 409 target_has_org', async () => {
  stub.mode = 'target_has_org';
  try {
    const res = await copyCall(ownerAuth, 'ws_dst', {
      from_workspace_id: 'ws_src',
    }, { idempotencyKey: 'has-org-key' });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.code, 'target_has_org');
  } finally {
    stub.mode = 'ok';
  }
});

test('archived source or target is 409 workspace_archived before calling Workforce', async () => {
  const before = stub.requests.length;
  const targetArchived = await copyCall(ownerAuth, 'ws_arch_target', { from_workspace_id: 'ws_src' });
  assert.equal(targetArchived.status, 409, targetArchived.text);
  assert.equal(targetArchived.json.code, 'workspace_archived');

  const sourceArchived = await copyCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_arch_src' });
  assert.equal(sourceArchived.status, 409, sourceArchived.text);
  assert.equal(sourceArchived.json.code, 'workspace_archived');
  assert.equal(stub.requests.length, before);
});

test('idempotent retry returns 200 replayed and forwards the same key', async () => {
  const body = { from_workspace_id: 'ws_src' };
  const first = await copyCall(ownerAuth, 'ws_dst', body, { idempotencyKey: 'retry-key' });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.replayed, false);
  const second = await copyCall(ownerAuth, 'ws_dst', body, { idempotencyKey: 'retry-key' });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.replayed, true);
  assert.equal(second.json.transfer_id, first.json.transfer_id);
});

test('dry_run passes dry_run and no idempotency key, and Spaces writes no audit rows', async () => {
  const before = stub.requests.length;
  const auditBefore = {
    src: (await store.listAuditEvents('ws_src')).length,
    dst: (await store.listAuditEvents('ws_dst')).length,
  };
  const res = await copyCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    dry_run: true,
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(stub.requests.length, before + 1);
  assert.equal(stub.requests.at(-1).body.dry_run, true);
  assert.equal(stub.requests.at(-1).idempotencyKey, null);
  assert.equal((await store.listAuditEvents('ws_src')).length, auditBefore.src);
  assert.equal((await store.listAuditEvents('ws_dst')).length, auditBefore.dst);
});

test('mutation requires a session and CSRF', async () => {
  const noSession = await req('POST', '/api/workspaces/ws_dst/crews/copy', {
    headers: { 'content-type': 'application/json' },
    body: { from_workspace_id: 'ws_src' },
  });
  assert.equal(noSession.status, 401, noSession.text);

  const noCsrf = await copyCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_src' }, { csrf: false });
  assert.equal(noCsrf.status, 403, noCsrf.text);
  assert.equal(noCsrf.json.code, 'csrf');
});
