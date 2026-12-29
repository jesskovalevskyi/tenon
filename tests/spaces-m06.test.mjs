// Spaces M0.6: export bundle, purge guards/order/tombstone, re-auth consumption,
// service-token calls to tenon + Workforce (stub services), and SQLite parity.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { verifySpacesToTenonToken } from '../lib/spaces-sso.mjs';
import { verifySpacesToWorkforceOpToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-'));
const SSO_KEY = 'test-spaces-m06-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-m06-session-secret-0123456789abcdef0123456789';
const SERVICE_KEY = 'test-spaces-m06-workforce-key-0123456789abcdef';

process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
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
process.env.SPACES_EXPORT_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const calls = [];
const stub = {
  tenonFail: null,
  workforceFail: null,
  tenonRemaining: 0,
  workforceRemaining: 0,
  tasks: {
    exported_at: '2026-12-28T00:00:00.000Z',
    version: '0.1.0-m0',
    workspace: { id: 'ws_p', name: 'Purge Me', slug: 'purge-me' },
    goals: [
      { id: 'goal_1', title: 'Goal', context_ref: 'alice/ctx_1' },
      { id: 'goal_2', title: 'Goal 2', context_ref: null },
    ],
    goal_events: [],
    tasks: [{ id: 'task_1', title: 'Task' }],
    action_items: [{ id: 'ai_1', headline: 'Q' }],
    task_events: [],
    heartbeats: [],
  },
  workforce: {
    format: 'tenon.workforce.export',
    format_version: 1,
    exported_at: '2026-12-28T00:00:00.000Z',
    workspace: { id: 'ws_p', name: 'Purge Me', slug: 'purge-me' },
    org: { name: 'Crew' },
    teams: [{ id: 'team_1' }],
    positions: [{ id: 'pos_1' }],
    employees: [{ id: 'emp_1', context_ref: 'alice/ctx_2' }],
    reporting_edges: [{ id: 'edge_1' }],
    contracts: [],
    employee_events: [],
    sync_changes: [],
  },
};

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

const tenonStub = http.createServer(async (req, res) => {
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const verified = verifySpacesToTenonToken(token, SSO_KEY);
  const url = new URL(req.url, 'http://stub');
  const seg = url.pathname.split('/').filter(Boolean);
  calls.push({ service: 'tenon', method: req.method, path: url.pathname, claims: verified.ok ? verified.claims : null });
  if (!verified.ok) return sendJson(res, 401, { error: 'Unauthorized service token', code: 'service_auth_failed' });
  if (req.method === 'GET' && seg.at(-1) === 'export') {
    return sendJson(res, 200, stub.tasks);
  }
  if (req.method === 'POST' && seg.at(-1) === 'purge') {
    if (stub.tenonFail) return sendJson(res, stub.tenonFail.status, stub.tenonFail.payload);
    return sendJson(res, 200, {
      ok: true,
      workspace_id: 'ws_p',
      purge_id: verified.claims.purge_id,
      already_gone: false,
      remaining: stub.tenonRemaining,
      deleted: {
        goals: 2, tasks: 1, action_items: 1, task_events: 0, goal_events: 0,
        heartbeats: 0, attachments: 0, api_keys: 1,
      },
      audit_event_id: 'aud_tenon',
    });
  }
  return sendJson(res, 404, { error: 'Not found' });
});

const workforceStub = http.createServer(async (req, res) => {
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const verified = verifySpacesToWorkforceOpToken(token, SERVICE_KEY);
  const url = new URL(req.url, 'http://stub');
  calls.push({ service: 'workforce', method: req.method, path: url.pathname, claims: verified.ok ? verified.claims : null });
  if (!verified.ok) return sendJson(res, 401, { error: 'Unauthorized service token', code: 'service_auth_failed' });
  if (req.method === 'GET' && url.pathname === '/api/org/export') {
    return sendJson(res, 200, stub.workforce);
  }
  if (req.method === 'POST' && url.pathname === '/api/org/purge') {
    await readJson(req);
    if (stub.workforceFail) return sendJson(res, stub.workforceFail.status, stub.workforceFail.payload);
    return sendJson(res, 200, {
      ok: true,
      workspace_id: 'ws_p',
      purge_id: verified.claims.purge_id,
      already_gone: false,
      remaining: stub.workforceRemaining,
      deleted: {
        org: 1, teams: 1, positions: 1, employees: 1, reporting_edges: 1,
        contracts: 0, employee_events: 0, sync_changes: 0, usage: 0,
        sync_reports: 0, summary: 1, sync: 1, move_lock: 0, api_keys: 0,
        oauth_tokens: 0, public_orgs: 0, webhooks: 0, webhook_deliveries: 0, audit: 0,
      },
      shared_agents_unlisted: 1,
      audit: { id: 'aud_wf' },
    });
  }
  return sendJson(res, 404, { error: 'Not found' });
});

tenonStub.listen(0, '127.0.0.1');
await once(tenonStub, 'listening');
workforceStub.listen(0, '127.0.0.1');
await once(workforceStub, 'listening');
process.env.SPACES_TENON_URL = `http://127.0.0.1:${tenonStub.address().port}`;
process.env.SPACES_WORKFORCE_URL = `http://127.0.0.1:${workforceStub.address().port}`;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  tenonStub.closeAllConnections?.();
  workforceStub.closeAllConnections?.();
  await new Promise((resolve) => tenonStub.close(resolve));
  await new Promise((resolve) => workforceStub.close(resolve));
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
    headers: { origin: `http://127.0.0.1:${tenonStub.address().port}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

const owner = await store.upsertUser({ googleSub: 'sub_m06_owner', email: 'm06-owner@example.com', name: 'Owner' });
const admin = await store.upsertUser({ googleSub: 'sub_m06_admin', email: 'm06-admin@example.com', name: 'Admin' });
const member = await store.upsertUser({ googleSub: 'sub_m06_member', email: 'm06-member@example.com', name: 'Member' });
const stranger = await store.upsertUser({ googleSub: 'sub_m06_stranger', email: 'm06-stranger@example.com', name: 'Stranger' });

await store.createWorkspace({ id: 'ws_p', name: 'Purge Me', slug: 'purge-me', ownerUserId: owner.id });
await store.addMember('ws_p', admin.id, 'admin');
await store.addMember('ws_p', member.id, 'member');
await store.createWorkspace({ id: 'ws_other', name: 'Other', slug: 'other', ownerUserId: stranger.id });
await store.createWorkspace({ id: 'ws_default', name: 'Default', slug: 'default', ownerUserId: owner.id });
await store.createWorkspace({ id: 'wf_default', name: 'WF Default', slug: 'wf-default', ownerUserId: owner.id });

const ownerLogin = await ssoLogin('sub_m06_owner', 'm06-owner@example.com');
const adminLogin = await ssoLogin('sub_m06_admin', 'm06-admin@example.com');
const memberLogin = await ssoLogin('sub_m06_member', 'm06-member@example.com');
const strangerLogin = await ssoLogin('sub_m06_stranger', 'm06-stranger@example.com');

function authHeaders(login) {
  return { 'x-csrf-token': login.csrf };
}

function exportWorkspace(login, workspaceId, { headers = {} } = {}) {
  return req('POST', `/api/workspaces/${workspaceId}/export`, {
    cookie: login.cookie,
    headers: { ...authHeaders(login), ...headers },
    body: {},
  });
}

async function markReauth(login) {
  const session = await store.getSession(
    // derive id hash from cookie via the session list is not exposed; use the login helper
    // by reading the session through a test-only lookup: re-login returns the same? No.
    // Instead call the store through the cookie value.
    (await import('../lib/auth.mjs')).hashSessionId(
      (await import('../lib/auth.mjs')).verifySessionCookieValue(login.cookie.split('=')[1], SESSION_SECRET),
    ),
  );
  await store.markSessionReauth(session.id_hash, { now: new Date().toISOString() });
}

test('export bundle: owner/admin 200 with tasks, workforce, manifest and context4 pointers only', async () => {
  calls.length = 0;
  const res = await exportWorkspace(ownerLogin, 'ws_p');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-disposition') || '', /spaces-export-purge-me\.json/);
  assert.equal(res.json.tasks.goals.length, 2);
  assert.equal(res.json.workforce.employees.length, 1);
  assert.equal(res.json.service_manifest.services.length, 5);
  assert.equal(res.json.context4.exported, false);
  assert.deepEqual(res.json.context4.pointers.map((p) => p.context_ref), ['alice/ctx_1', 'alice/ctx_2']);
  assert.equal(res.json.counts.tasks.goals, 2);
  assert.equal(res.json.counts.workforce.employees, 1);
  assert.ok(res.json.export_id);
  assert.ok(res.json.content_hash);
  assert.ok(!JSON.stringify(res.json).includes('api_key'));
  const audit = await store.listAuditEvents('ws_p', { limit: 50 });
  assert.ok(audit.some((row) => row.action === 'workspace.export'));
  const record = await store.getLatestExportRecord('ws_p', { actorUserId: owner.id, now: new Date().toISOString() });
  assert.ok(record && record.id === res.json.export_id);

  const adminRes = await exportWorkspace(adminLogin, 'ws_p');
  assert.equal(adminRes.status, 200, adminRes.text);
});

test('export authz: member 403, stranger 404, unauthenticated 401', async () => {
  assert.equal((await exportWorkspace(memberLogin, 'ws_p')).status, 403);
  assert.equal((await exportWorkspace(strangerLogin, 'ws_p')).status, 404);
  assert.equal((await req('POST', '/api/workspaces/ws_p/export', { body: {} })).status, 401);
});

test('export is POST-only with CSRF; GET/HEAD 405 and write no export record or audit', async () => {
  await store.createWorkspace({ id: 'ws_exp', name: 'Export', slug: 'export-me', ownerUserId: owner.id });
  const beforeAudit = (await store.listAuditEvents('ws_exp', { limit: 50 })).length;

  for (const method of ['GET', 'HEAD']) {
    const res = await req(method, '/api/workspaces/ws_exp/export', { cookie: ownerLogin.cookie });
    assert.equal(res.status, 405, res.text);
    if (method === 'GET') assert.equal(res.json?.code, 'method_not_allowed');
  }
  // POST without CSRF, cross-origin, and wrong content-type are all rejected.
  const noCsrf = await req('POST', '/api/workspaces/ws_exp/export', {
    cookie: ownerLogin.cookie, body: {},
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.code, 'csrf');
  const crossOrigin = await req('POST', '/api/workspaces/ws_exp/export', {
    cookie: ownerLogin.cookie,
    headers: { ...authHeaders(ownerLogin), origin: 'https://evil.example' },
    body: {},
  });
  assert.equal(crossOrigin.status, 403);
  const wrongType = await req('POST', '/api/workspaces/ws_exp/export', {
    cookie: ownerLogin.cookie,
    headers: { ...authHeaders(ownerLogin), 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);

  assert.equal((await store.listAuditEvents('ws_exp', { limit: 50 })).length, beforeAudit);
  assert.equal(await store.getLatestExportRecord('ws_exp', {
    actorUserId: owner.id, now: new Date().toISOString(),
  }), null);

  const ok = await exportWorkspace(ownerLogin, 'ws_exp');
  assert.equal(ok.status, 200, ok.text);
  assert.ok(ok.json.export_id);
});

test('purge guards: non-owner, typed slug, re-auth, export record, delete-now, protected', async () => {
  calls.length = 0;
  await store.createWorkspace({ id: 'ws_guard', name: 'Guard', slug: 'guard-me', ownerUserId: owner.id });
  await store.addMember('ws_guard', admin.id, 'admin');
  await store.addMember('ws_guard', member.id, 'member');
  const del = (login, query, body = {}) => req('DELETE', `/api/workspaces/ws_guard${query}`, {
    cookie: login.cookie, headers: authHeaders(login), body,
  });

  // non-owner / stranger
  assert.equal((await del(adminLogin, '?confirm=guard-me')).status, 403);
  assert.equal((await del(memberLogin, '?confirm=guard-me')).status, 403);
  assert.equal((await del(strangerLogin, '?confirm=guard-me')).status, 404);
  // missing CSRF
  const noCsrf = await req('DELETE', '/api/workspaces/ws_guard?confirm=guard-me', { cookie: ownerLogin.cookie, body: {} });
  assert.equal(noCsrf.status, 403);
  // typed slug
  let r = await del(ownerLogin, '');
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'confirm_slug_required');
  r = await del(ownerLogin, '?confirm=wrong');
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'slug_mismatch');
  // missing re-auth
  r = await del(ownerLogin, '?confirm=guard-me', { delete_now: true });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'reauth_required');

  await markReauth(ownerLogin);
  // fresh re-auth but no export record
  r = await del(ownerLogin, '?confirm=guard-me', { delete_now: true });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'export_required');

  // create an export record, then require delete_now on an active workspace
  assert.equal((await exportWorkspace(ownerLogin, 'ws_guard')).status, 200);
  await markReauth(ownerLogin);
  r = await del(ownerLogin, '?confirm=guard-me');
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'workspace_not_archived');

  // protected workspace
  const protectedRes = await req('DELETE', '/api/workspaces/ws_default?confirm=default', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { delete_now: true },
  });
  assert.equal(protectedRes.status, 409);
  assert.equal(protectedRes.json.code, 'protected_workspace');

  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, 'no service purge calls before guards pass');
  assert.ok(await store.resolveWorkspace('ws_guard'), 'workspace still exists');
});

test('purge execution: ordered services, tombstone before delete, surviving audit, idempotent', async () => {
  calls.length = 0;
  await markReauth(ownerLogin);
  const res = await req('DELETE', '/api/workspaces/ws_p?confirm=purge-me', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin),
    body: { delete_now: true, purge_id: 'purge_m06_1' },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.purged, true);
  const purgeId = res.json.purge_id;
  assert.ok(purgeId && purgeId.startsWith('purge_'));
  assert.notEqual(purgeId, 'purge_m06_1', 'fresh purge ignores a client-supplied purge_id');
  assert.equal(res.json.counts.tasks.goals, 2);
  assert.equal(res.json.counts.workforce.employees, 1);
  assert.equal(res.json.counts.shared_agents_unlisted, 1);
  assert.equal(res.json.counts.members, 3);
  assert.deepEqual(res.json.steps.workforce, { ok: true, already_gone: false, remaining: 0 });
  assert.deepEqual(res.json.steps.tenon, { ok: true, already_gone: false, remaining: 0 });

  // Workforce purge is called before tenon purge.
  const purgeCalls = calls.filter((c) => c.method === 'POST');
  assert.deepEqual(purgeCalls.map((c) => c.service), ['workforce', 'tenon']);
  assert.equal(purgeCalls[0].claims.purge_id, purgeId);
  assert.equal(purgeCalls[1].claims.purge_id, purgeId);
  assert.equal(purgeCalls[0].claims.workspace_id, 'ws_p');

  // Registry, members, invites, slugs gone; tombstone survives.
  assert.equal(await store.resolveWorkspace('ws_p'), null);
  assert.equal(await store.getSlug('purge-me'), null);
  assert.equal((await store.listMembers('ws_p')).length, 0);
  const tombstone = await store.getWorkspaceTombstone('ws_p');
  assert.equal(tombstone.status, 'deleted');
  assert.equal(tombstone.action, 'workspace.delete');
  assert.equal(tombstone.purge_id, purgeId);
  assert.equal(tombstone.actor, 'm06-owner@example.com');
  assert.equal(tombstone.counts.tasks.goals, 2);
  assert.equal(tombstone.counts.workforce.employees, 1);

  // Second purge is 404; tombstone unchanged.
  const second = await req('DELETE', '/api/workspaces/ws_p?confirm=purge-me', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { delete_now: true },
  });
  assert.equal(second.status, 404);
  assert.equal((await store.getWorkspaceTombstone('ws_p')).status, 'deleted');
});

test('purge partial failure: keeps purging, registry intact, retry completes', async () => {
  await store.createWorkspace({ id: 'ws_fail', name: 'Fail', slug: 'fail', ownerUserId: owner.id });
  await store.addMember('ws_fail', admin.id, 'admin');
  assert.equal((await exportWorkspace(ownerLogin, 'ws_fail')).status, 200);
  await markReauth(ownerLogin);
  calls.length = 0;
  stub.workforceFail = { status: 502, payload: { error: 'Workforce down', code: 'workforce_unavailable' } };
  const res = await req('DELETE', '/api/workspaces/ws_fail?confirm=fail', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin),
    body: { delete_now: true, purge_id: 'purge_fail_1' },
  });
  assert.equal(res.status, 502, res.text);
  assert.equal(res.json.code, 'purge_incomplete');
  assert.equal(res.json.details.retryable, true);
  assert.equal(res.json.details.failed_step, 'workforce');
  assert.ok(await store.resolveWorkspace('ws_fail'), 'registry intact after failure');
  let tombstone = await store.getWorkspaceTombstone('ws_fail');
  assert.equal(tombstone.status, 'failed');
  assert.equal(tombstone.failed_step, 'workforce');
  const ws = await store.getWorkspaceById('ws_fail');
  assert.ok(ws.purging_at, 'workspace remains in purging state');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1, 'tenon purge not called after Workforce failed');
  const purgeId = res.json.details.purge_id;
  assert.ok(purgeId && purgeId.startsWith('purge_'));
  const rename = await req('PATCH', '/api/workspaces/ws_fail', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { name: 'Nope' },
  });
  assert.equal(rename.status, 409);
  assert.equal(rename.json.code, 'workspace_purging');

  // Retry resumes without a second re-auth (the purge was already authorized).
  stub.workforceFail = null;
  const retry = await req('DELETE', '/api/workspaces/ws_fail?confirm=fail', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin),
    body: { purge_id: purgeId },
  });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.purge_id, purgeId);
  tombstone = await store.getWorkspaceTombstone('ws_fail');
  assert.equal(tombstone.status, 'deleted');
  assert.equal(await store.resolveWorkspace('ws_fail'), null);
});

test('other workspaces are untouched by purge', async () => {
  assert.ok(await store.resolveWorkspace('ws_other'));
  assert.ok(await store.resolveWorkspace('ws_default'));
  assert.ok(await store.resolveWorkspace('wf_default'));
});

test('reused client purge_id across two workspaces: server generates distinct ids and purges both', async () => {
  calls.length = 0;
  await store.createWorkspace({ id: 'ws_reuse1', name: 'Reuse 1', slug: 'reuse-1', ownerUserId: owner.id });
  await store.createWorkspace({ id: 'ws_reuse2', name: 'Reuse 2', slug: 'reuse-2', ownerUserId: owner.id });
  assert.equal((await exportWorkspace(ownerLogin, 'ws_reuse1')).status, 200);
  assert.equal((await exportWorkspace(ownerLogin, 'ws_reuse2')).status, 200);
  const sharedKey = 'client-reused-key';
  await markReauth(ownerLogin);
  const r1 = await req('DELETE', '/api/workspaces/ws_reuse1?confirm=reuse-1', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { delete_now: true, purge_id: sharedKey },
  });
  assert.equal(r1.status, 200, r1.text);
  await markReauth(ownerLogin);
  const r2 = await req('DELETE', '/api/workspaces/ws_reuse2?confirm=reuse-2', {
    cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { delete_now: true, purge_id: sharedKey },
  });
  assert.equal(r2.status, 200, r2.text);
  assert.ok(r1.json.purge_id && r2.json.purge_id);
  assert.notEqual(r1.json.purge_id, r2.json.purge_id);
  assert.notEqual(r1.json.purge_id, sharedKey);
  assert.notEqual(r2.json.purge_id, sharedKey);
  const wfCalls = calls.filter((c) => c.service === 'workforce' && c.method === 'POST');
  assert.equal(new Set(wfCalls.map((c) => c.claims.purge_id)).size, 2);
  assert.equal(await store.resolveWorkspace('ws_reuse1'), null);
  assert.equal(await store.resolveWorkspace('ws_reuse2'), null);
});

test('concurrent re-auth consume: one purge succeeds, the second gets 403 reauth_required', async () => {
  await store.createWorkspace({ id: 'ws_conc1', name: 'Conc 1', slug: 'conc-1', ownerUserId: owner.id });
  await store.createWorkspace({ id: 'ws_conc2', name: 'Conc 2', slug: 'conc-2', ownerUserId: owner.id });
  assert.equal((await exportWorkspace(ownerLogin, 'ws_conc1')).status, 200);
  assert.equal((await exportWorkspace(ownerLogin, 'ws_conc2')).status, 200);
  await markReauth(ownerLogin);
  const [a, b] = await Promise.all([
    req('DELETE', '/api/workspaces/ws_conc1?confirm=conc-1', {
      cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { delete_now: true },
    }),
    req('DELETE', '/api/workspaces/ws_conc2?confirm=conc-2', {
      cookie: ownerLogin.cookie, headers: authHeaders(ownerLogin), body: { delete_now: true },
    }),
  ]);
  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 403]);
  const denied = a.status === 403 ? a : b;
  assert.equal(denied.json.code, 'reauth_required');
  const remaining = [await store.resolveWorkspace('ws_conc1'), await store.resolveWorkspace('ws_conc2')];
  assert.equal(remaining.filter(Boolean).length, 1, 'exactly one workspace was purged');
});

test('concurrent write during purge: remaining > 0 keeps purging and returns purge_incomplete', async () => {
  await store.createWorkspace({ id: 'ws_incomplete', name: 'Incomplete', slug: 'incomplete', ownerUserId: owner.id });
  assert.equal((await exportWorkspace(ownerLogin, 'ws_incomplete')).status, 200);
  await markReauth(ownerLogin);
  stub.tenonRemaining = 1;
  try {
    const res = await req('DELETE', '/api/workspaces/ws_incomplete?confirm=incomplete', {
      cookie: ownerLogin.cookie,
      headers: authHeaders(ownerLogin),
      body: { delete_now: true },
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.code, 'purge_incomplete');
    assert.equal(res.json.details.remaining.tenon, 1);
    assert.equal(res.json.details.retryable, true);
    const ws = await store.getWorkspaceById('ws_incomplete');
    assert.ok(ws && ws.purging_at, 'workspace stays purging');
    assert.ok(await store.resolveWorkspace('ws_incomplete'), 'registry not deleted while data remains');
    assert.equal((await store.getWorkspaceTombstone('ws_incomplete')).status, 'incomplete');
    // Retry with the same purge id completes once the service reports empty.
    stub.tenonRemaining = 0;
    const retry = await req('DELETE', '/api/workspaces/ws_incomplete?confirm=incomplete', {
      cookie: ownerLogin.cookie,
      headers: authHeaders(ownerLogin),
      body: { purge_id: res.json.details.purge_id },
    });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.purged, true);
    assert.equal(await store.resolveWorkspace('ws_incomplete'), null);
  } finally {
    stub.tenonRemaining = 0;
  }
});

test('retry by a different owner requires a fresh re-auth (SEC-09)', async () => {
  const owner2 = await store.upsertUser({
    googleSub: 'sub_m06_owner2', email: 'm06-owner2@example.com', name: 'Owner 2',
  });
  const owner2Login = await ssoLogin('sub_m06_owner2', 'm06-owner2@example.com');
  await store.createWorkspace({ id: 'ws_retry', name: 'Retry', slug: 'retry-me', ownerUserId: owner.id });
  await store.addMember('ws_retry', owner2.id, 'owner');
  assert.equal((await exportWorkspace(ownerLogin, 'ws_retry')).status, 200);
  await markReauth(ownerLogin);
  stub.workforceFail = { status: 502, payload: { error: 'Workforce down', code: 'workforce_unavailable' } };
  try {
    const failed = await req('DELETE', '/api/workspaces/ws_retry?confirm=retry-me', {
      cookie: ownerLogin.cookie,
      headers: authHeaders(ownerLogin),
      body: { delete_now: true },
    });
    assert.equal(failed.status, 502, failed.text);
    const purgeId = failed.json.details.purge_id;
    stub.workforceFail = null;
    const noReauth = await req('DELETE', '/api/workspaces/ws_retry?confirm=retry-me', {
      cookie: owner2Login.cookie,
      headers: authHeaders(owner2Login),
      body: { purge_id: purgeId },
    });
    assert.equal(noReauth.status, 403, noReauth.text);
    assert.equal(noReauth.json.code, 'reauth_required');
    await markReauth(owner2Login);
    const retry = await req('DELETE', '/api/workspaces/ws_retry?confirm=retry-me', {
      cookie: owner2Login.cookie,
      headers: authHeaders(owner2Login),
      body: { purge_id: purgeId },
    });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.purged, true);
  } finally {
    stub.workforceFail = null;
  }
});
