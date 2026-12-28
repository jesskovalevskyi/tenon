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
      remaining: 0,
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
      remaining: 0,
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
  const res = await req('GET', '/api/workspaces/ws_p/export', { cookie: ownerLogin.cookie });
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

  const adminRes = await req('GET', '/api/workspaces/ws_p/export', { cookie: adminLogin.cookie });
  assert.equal(adminRes.status, 200, adminRes.text);
});

test('export authz: member 403, stranger 404, unauthenticated 401', async () => {
  assert.equal((await req('GET', '/api/workspaces/ws_p/export', { cookie: memberLogin.cookie })).status, 403);
  assert.equal((await req('GET', '/api/workspaces/ws_p/export', { cookie: strangerLogin.cookie })).status, 404);
  assert.equal((await req('GET', '/api/workspaces/ws_p/export')).status, 401);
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
  assert.equal((await req('GET', '/api/workspaces/ws_guard/export', { cookie: ownerLogin.cookie })).status, 200);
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
  assert.equal(res.json.purge_id, 'purge_m06_1');
  assert.equal(res.json.counts.tasks.goals, 2);
  assert.equal(res.json.counts.workforce.employees, 1);
  assert.equal(res.json.counts.shared_agents_unlisted, 1);
  assert.equal(res.json.counts.members, 3);
  assert.deepEqual(res.json.steps.workforce, { ok: true, already_gone: false, remaining: 0 });
  assert.deepEqual(res.json.steps.tenon, { ok: true, already_gone: false, remaining: 0 });

  // Workforce purge is called before tenon purge.
  const purgeCalls = calls.filter((c) => c.method === 'POST');
  assert.deepEqual(purgeCalls.map((c) => c.service), ['workforce', 'tenon']);
  assert.equal(purgeCalls[0].claims.purge_id, 'purge_m06_1');
  assert.equal(purgeCalls[1].claims.purge_id, 'purge_m06_1');
  assert.equal(purgeCalls[0].claims.workspace_id, 'ws_p');

  // Registry, members, invites, slugs gone; tombstone survives.
  assert.equal(await store.resolveWorkspace('ws_p'), null);
  assert.equal(await store.getSlug('purge-me'), null);
  assert.equal((await store.listMembers('ws_p')).length, 0);
  const tombstone = await store.getWorkspaceTombstone('ws_p');
  assert.equal(tombstone.status, 'deleted');
  assert.equal(tombstone.action, 'workspace.delete');
  assert.equal(tombstone.purge_id, 'purge_m06_1');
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
  assert.equal((await req('GET', '/api/workspaces/ws_fail/export', { cookie: ownerLogin.cookie })).status, 200);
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
    body: { purge_id: 'purge_fail_1' },
  });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.purge_id, 'purge_fail_1');
  tombstone = await store.getWorkspaceTombstone('ws_fail');
  assert.equal(tombstone.status, 'deleted');
  assert.equal(await store.resolveWorkspace('ws_fail'), null);
});

test('other workspaces are untouched by purge', async () => {
  assert.ok(await store.resolveWorkspace('ws_other'));
  assert.ok(await store.resolveWorkspace('ws_default'));
  assert.ok(await store.resolveWorkspace('wf_default'));
});
