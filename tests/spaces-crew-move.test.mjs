// Spaces M0.5 crew move endpoint: agreed preview shape, both-workspace admin auth,
// typed source-slug confirm, quiesce 409 passthrough, archived/mismatch/same checks,
// svc1 mode=move token, idempotency and CSRF.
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-crew-move-'));
const SSO_KEY = 'test-spaces-move-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-move-session-secret-0123456789abcdef0123456789';
const SERVICE_KEY = 'test-spaces-move-workforce-key-0123456789abcdef';

const stub = {
  requests: [],
  blockers: [],
  error: null,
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
  stub.requests.push({
    method: req.method,
    url: req.url,
    claims: verified.ok ? verified.claims : null,
    tokenError: verified.ok ? null : verified.error,
    idempotencyKey: req.headers['idempotency-key'] || null,
    body,
  });
  const send = (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  if (!verified.ok) {
    send(401, { error: 'Unauthorized service token', code: 'service_auth_failed' });
    return;
  }
  if (stub.error) {
    send(stub.error.status, stub.error.payload);
    return;
  }
  const from = body?.from_workspace_id;
  const to = body?.to_workspace_id;
  const counts = {
    org: 1, teams: 6, positions: 14, employees: 14, reporting_edges: 20,
    edges_active: 13, edges_ended: 7, contracts: 0, employee_events: 0, sync_changes: 0,
  };
  if (body?.dry_run === true) {
    send(200, {
      dry_run: true,
      mode: 'move',
      from_workspace_id: from,
      to_workspace_id: to,
      name: 'Spaces Gate Crew',
      counts,
      stayed: { tasks: 3, goals: 1, action_items: 2, context_refs: 1, shared_agents: 1 },
      dangling_task_refs: 2,
      blockers: stub.blockers,
      target: { has_org: false },
      source: { employees: 14 },
    });
    return;
  }
  if (stub.blockers.length) {
    send(409, {
      error: 'Source workspace is not quiesced',
      code: 'quiesce_violation',
      details: { blockers: stub.blockers },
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
    mode: 'move',
    transfer_id: transferId,
    replayed: Boolean(prior),
    from_workspace_id: from,
    to_workspace_id: to,
    name: 'Spaces Gate Crew',
    counts,
    employees: { total: 14, moved: 14 },
    summary: { version: 1, counts: { teams: 6, employees: 14, reporting_edges: 20 } },
    stayed: { tasks: 3, goals: 1, action_items: 2, context_refs: 1, shared_agents: 1 },
    dangling_task_refs: 2,
    audit: {
      source: { id: 'aud_stub_src', workspace_id: from },
      target: { id: 'aud_stub_dst', workspace_id: to },
    },
  });
});
await new Promise((resolve) => workforceStub.listen(0, '127.0.0.1', resolve));
const workforceUrl = `http://127.0.0.1:${workforceStub.address().port}`;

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
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

const owner = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await store.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
const member = await store.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
const adminBOnly = await store.upsertUser({ googleSub: 'sub_admin_b', email: 'admin-b@example.com', name: 'Admin B' });
const stranger = await store.upsertUser({ googleSub: 'sub_stranger', email: 'stranger@example.com', name: 'Stranger' });

await store.createWorkspace({ id: 'ws_src', name: 'Source', slug: 'source', ownerUserId: owner.id });
await store.createWorkspace({ id: 'ws_dst', name: 'Target', slug: 'target', ownerUserId: owner.id });
await store.createWorkspace({ id: 'ws_arch_src', name: 'Archived source', slug: 'arch-src', ownerUserId: owner.id });
await store.createWorkspace({ id: 'ws_arch_dst', name: 'Archived target', slug: 'arch-dst', ownerUserId: owner.id });
for (const ws of ['ws_src', 'ws_dst']) {
  await store.addMember(ws, admin.id, 'admin');
  await store.addMember(ws, member.id, 'member');
}
await store.addMember('ws_dst', adminBOnly.id, 'admin');
testDb.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), 'ws_arch_src');
testDb.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), 'ws_arch_dst');

const ownerAuth = await ssoLogin('sub_owner', 'owner@example.com');
const adminAuth = await ssoLogin('sub_admin', 'admin@example.com');
const memberAuth = await ssoLogin('sub_member', 'member@example.com');
const adminBOnlyAuth = await ssoLogin('sub_admin_b', 'admin-b@example.com');
const strangerAuth = await ssoLogin('sub_stranger', 'stranger@example.com');

function moveCall(who, targetRef, body, { idempotencyKey = null, csrf = true } = {}) {
  const headers = {};
  if (csrf) headers['x-csrf-token'] = who.csrf;
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return req('POST', `/api/workspaces/${targetRef}/crews/move`, {
    cookie: who.cookie,
    headers,
    body,
  });
}

test('preview returns the agreed v1 shape and sends mode=move in the svc1 token', async () => {
  stub.requests.length = 0;
  stub.blockers = [];
  const res = await moveCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src',
    dry_run: true,
  });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, {
    dry_run: true,
    mode: 'move',
    from_workspace_id: 'ws_src',
    to_workspace_id: 'ws_dst',
    name: 'Spaces Gate Crew',
    counts: { employees: 14, teams: 6, positions: 14, edges: 20 },
    stayed: { tasks: 3, goals: 1, action_items: 2, context_refs: 1, shared_agents: 1 },
    dangling_task_refs: 2,
    blockers: [],
    target: { has_org: false },
  });
  assert.equal(stub.requests.length, 1);
  const sent = stub.requests[0];
  assert.equal(sent.url, '/api/org/transfer');
  assert.equal(sent.tokenError, null);
  assert.equal(sent.claims.mode, 'move');
  assert.equal(sent.claims.from_workspace_id, 'ws_src');
  assert.equal(sent.claims.to_workspace_id, 'ws_dst');
  assert.equal(sent.claims.actor_user_id, owner.id);
  assert.equal(sent.claims.actor_email, 'owner@example.com');
  assert.equal(sent.body.mode, 'move');
  assert.equal(sent.body.dry_run, true);
  assert.equal(sent.idempotencyKey, null);
});

test('preview lists quiesce blockers with 200; confirm passes through 409 quiesce_violation', async () => {
  stub.blockers = [{ employee_id: 'emp_01', name: 'Ada', status: 'active' }];
  try {
    const preview = await moveCall(ownerAuth, 'ws_dst', {
      from_workspace_id: 'ws_src',
      dry_run: true,
    });
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(preview.json.blockers, [
      { employee_id: 'emp_01', name: 'Ada', status: 'active' },
    ]);

    const confirm = await moveCall(ownerAuth, 'ws_dst', {
      from_workspace_id: 'ws_src',
      confirm_slug: 'source',
    }, { idempotencyKey: 'quiesce-confirm' });
    assert.equal(confirm.status, 409, confirm.text);
    assert.equal(confirm.json.code, 'quiesce_violation');
    assert.deepEqual(confirm.json.details.blockers, [
      { employee_id: 'emp_01', name: 'Ada', status: 'active' },
    ]);
  } finally {
    stub.blockers = [];
  }
});

test('confirm requires the source slug and moves with 201; retry is 200 replayed', async () => {
  const missing = await moveCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_src' });
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.code, 'confirm_slug_required');

  const wrong = await moveCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', confirm_slug: 'target',
  });
  assert.equal(wrong.status, 400, wrong.text);
  assert.equal(wrong.json.code, 'slug_mismatch');

  const res = await moveCall(adminAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', confirm_slug: 'source',
  }, { idempotencyKey: 'spaces-move-key-1' });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.mode, 'move');
  assert.equal(res.json.replayed, false);
  assert.deepEqual(res.json.counts, { employees: 14, teams: 6, positions: 14, edges: 20 });
  assert.equal(res.json.workspace.id, 'ws_dst');
  assert.equal(res.json.workspace.role, 'admin');
  assert.equal(res.json.from_workspace.id, 'ws_src');
  const sent = stub.requests.at(-1);
  assert.equal(sent.body.mode, 'move');
  assert.equal(sent.body.dry_run, false);
  assert.equal(sent.claims.actor_user_id, admin.id);
  assert.equal(sent.idempotencyKey, 'spaces-move-key-1');

  const retry = await moveCall(adminAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', confirm_slug: 'source',
  }, { idempotencyKey: 'spaces-move-key-1' });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.replayed, true);
  assert.equal(retry.json.transfer_id, res.json.transfer_id);
});

test('non-admin 403, non-member 404, archived 409, mismatch and same-workspace 400', async () => {
  const before = stub.requests.length;
  const memberRes = await moveCall(memberAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', dry_run: true,
  });
  assert.equal(memberRes.status, 403, memberRes.text);
  assert.equal(memberRes.json.code, 'forbidden');

  const adminBOnlyRes = await moveCall(adminBOnlyAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', dry_run: true,
  });
  assert.equal(adminBOnlyRes.status, 404, adminBOnlyRes.text);
  assert.equal(adminBOnlyRes.json.code, 'not_found');

  const strangerRes = await moveCall(strangerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', dry_run: true,
  });
  assert.equal(strangerRes.status, 404, strangerRes.text);

  const archivedDst = await moveCall(ownerAuth, 'ws_arch_dst', {
    from_workspace_id: 'ws_src', dry_run: true,
  });
  assert.equal(archivedDst.status, 409, archivedDst.text);
  assert.equal(archivedDst.json.code, 'workspace_archived');

  const archivedSrc = await moveCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_arch_src', dry_run: true,
  });
  assert.equal(archivedSrc.status, 409, archivedSrc.text);
  assert.equal(archivedSrc.json.code, 'workspace_archived');

  const mismatch = await moveCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', to_workspace_id: 'ws_src', dry_run: true,
  });
  assert.equal(mismatch.status, 400, mismatch.text);
  assert.equal(mismatch.json.code, 'workspace_mismatch');

  const same = await moveCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_dst', dry_run: true });
  assert.equal(same.status, 400, same.text);
  assert.equal(same.json.code, 'same_workspace');
  assert.equal(stub.requests.length, before);
});

test('mutation requires a session and CSRF', async () => {
  const noSession = await req('POST', '/api/workspaces/ws_dst/crews/move', {
    headers: { 'content-type': 'application/json' },
    body: { from_workspace_id: 'ws_src', dry_run: true },
  });
  assert.equal(noSession.status, 401, noSession.text);

  const noCsrf = await moveCall(ownerAuth, 'ws_dst', {
    from_workspace_id: 'ws_src', dry_run: true,
  }, { csrf: false });
  assert.equal(noCsrf.status, 403, noCsrf.text);
  assert.equal(noCsrf.json.code, 'csrf');
});

test('dry run writes no Spaces audit rows', async () => {
  const before = {
    src: (await store.listAuditEvents('ws_src')).length,
    dst: (await store.listAuditEvents('ws_dst')).length,
  };
  const res = await moveCall(ownerAuth, 'ws_dst', { from_workspace_id: 'ws_src', dry_run: true });
  assert.equal(res.status, 200, res.text);
  assert.equal((await store.listAuditEvents('ws_src')).length, before.src);
  assert.equal((await store.listAuditEvents('ws_dst')).length, before.dst);
});
