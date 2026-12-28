// End-to-end M0.5: Spaces session -> real Workforce service over HTTP with svc1
// mode=move. Quiesced 14/6/20 fixture moves to B preserving ids; B has 14 agents;
// A has no org; tasks stay; audit both; quiesce 409; injected failure leaves A intact;
// non-admin 403.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { setCrewMoveTestHook } from '../lib/workforce-transfer.mjs';
import { seedCrewFixture } from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-crew-move-int-'));
const SSO_KEY = 'test-move-integration-spaces-sso-key-0123456789abcdef';
const SESSION_SECRET = 'test-move-integration-spaces-session-secret-0123456789abcdef';
const SERVICE_KEY = 'test-move-integration-spaces-workforce-key-0123456789';
const TASKS_DB = path.join(tmpDir, 'tasks.sqlite');

process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.TASKS_DB = TASKS_DB;
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_SPACES_SERVICE_KEY = SERVICE_KEY;
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_SURFACE;

function seedTasksDb() {
  const db = new DatabaseSync(TASKS_DB);
  db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT, owner_agent TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT, context_ref TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS action_items (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, headline TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_agents (
  id TEXT PRIMARY KEY, owner_workspace_id TEXT NOT NULL, name TEXT
);
`);
  const at = '2026-12-27T00:00:00.000Z';
  db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run('task_1', 'wf_default', 'Ada task', 'ada', at, at);
  db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run('task_2', 'wf_default', 'Bob task', 'bob', at, at);
  db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run('task_3', 'wf_default', 'Unowned', null, at, at);
  db.prepare('INSERT INTO goals VALUES (?,?,?,?,?,?)').run('goal_1', 'wf_default', 'Goal 1', 'ctx_1', at, at);
  db.prepare('INSERT INTO goals VALUES (?,?,?,?,?,?)').run('goal_2', 'wf_default', 'Goal 2', null, at, at);
  db.prepare('INSERT INTO action_items VALUES (?,?,?,?,?,?)').run('ai_1', 'wf_default', 'task_1', 'Q1', at, at);
  db.prepare('INSERT INTO action_items VALUES (?,?,?,?,?,?)').run('ai_2', 'wf_default', 'task_1', 'Q2', at, at);
  db.prepare('INSERT INTO action_items VALUES (?,?,?,?,?,?)').run('ai_3', 'wf_default', 'task_2', 'Q3', at, at);
  db.prepare('INSERT INTO shared_agents VALUES (?,?,?)').run('sha_ada_1', 'wf_default', 'Ada shared');
  db.close();
}
seedTasksDb();

const { server: wfServer, store: wfStore } = await import('../workforce/server.mjs');
if (!wfServer.listening) await once(wfServer, 'listening');
process.env.SPACES_WORKFORCE_URL = `http://127.0.0.1:${wfServer.address().port}`;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;

const { server: spacesServer, store: spacesStore } = await import('../spaces/server.mjs');
if (!spacesServer.listening) await once(spacesServer, 'listening');
const base = `http://127.0.0.1:${spacesServer.address().port}`;

after(async () => {
  setCrewMoveTestHook(null);
  spacesServer.closeAllConnections?.();
  await new Promise((resolve) => spacesServer.close(resolve));
  wfServer.closeAllConnections?.();
  await new Promise((resolve) => wfServer.close(resolve));
  try { await spacesStore.close(); } catch { /* ignore */ }
  try { await wfStore.close(); } catch { /* ignore */ }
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

const owner = await spacesStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await spacesStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
const member = await spacesStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
await wfStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await wfStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
await wfStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });

const WS = [
  ['wf_default', 'Default', 'default'],
  ['ws_b', 'B', 'b'],
  ['ws_has_org', 'Has Org', 'has-org'],
  ['ws_active_src', 'Active Source', 'active-src'],
  ['ws_active_target', 'Active Target', 'active-target'],
  ['ws_fail_src', 'Fail Source', 'fail-src'],
  ['ws_fail_target', 'Fail Target', 'fail-target'],
];
for (const [id, name, slug] of WS) {
  await spacesStore.createWorkspace({ id, name, slug, ownerUserId: owner.id });
  if (id !== 'wf_default') {
    await wfStore.createWorkspace({ id, name, slug, createdBy: 'test' });
  }
  await spacesStore.addMember(id, admin.id, 'admin');
  await wfStore.addMember(id, owner.id, 'owner');
  await wfStore.addMember(id, admin.id, 'admin');
}
for (const id of ['wf_default', 'ws_b', 'ws_active_src', 'ws_active_target', 'ws_fail_src', 'ws_fail_target']) {
  await spacesStore.addMember(id, member.id, 'member');
}

await seedCrewFixture(wfStore.forWorkspace('wf_default'), { quiesced: true });
await seedCrewFixture(wfStore.forWorkspace('ws_has_org'), { quiesced: true });
await seedCrewFixture(wfStore.forWorkspace('ws_active_src'), { quiesced: false });
await seedCrewFixture(wfStore.forWorkspace('ws_fail_src'), { quiesced: true });

const ownerAuth = await ssoLogin('sub_owner', 'owner@example.com');
const adminAuth = await ssoLogin('sub_admin', 'admin@example.com');
const memberAuth = await ssoLogin('sub_member', 'member@example.com');

function moveCall(who, targetRef, body, idempotencyKey = null) {
  const headers = { 'x-csrf-token': who.csrf };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return req('POST', `/api/workspaces/${targetRef}/crews/move`, {
    cookie: who.cookie,
    headers,
    body,
  });
}

test('Spaces -> real Workforce: preview counts/stayed/dangling, move preserves ids, B has 14 agents, A has no org, tasks stay, audit both', async () => {
  const preview = await moveCall(ownerAuth, 'ws_b', {
    from_workspace_id: 'wf_default',
    dry_run: true,
  });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.dry_run, true);
  assert.equal(preview.json.mode, 'move');
  assert.equal(preview.json.from_workspace_id, 'wf_default');
  assert.equal(preview.json.to_workspace_id, 'ws_b');
  assert.equal(preview.json.name, 'Spaces Gate Crew');
  assert.deepEqual(preview.json.counts, { employees: 14, teams: 6, positions: 14, edges: 20 });
  assert.deepEqual(preview.json.stayed, {
    tasks: 3, goals: 2, action_items: 3, context_refs: 1, shared_agents: 1,
  });
  assert.equal(preview.json.dangling_task_refs, 2);
  assert.deepEqual(preview.json.blockers, []);
  assert.equal(preview.json.target.has_org, false);
  assert.equal((await wfStore.readOrgData('ws_b')).org, null);

  const sourceBefore = await wfStore.readOrgData('wf_default');
  const res = await moveCall(adminAuth, 'ws_b', {
    from_workspace_id: 'wf_default',
    confirm_slug: 'default',
  }, 'integration-move-key-1');
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.mode, 'move');
  assert.equal(res.json.replayed, false);
  assert.equal(res.json.workspace.id, 'ws_b');
  assert.equal(res.json.from_workspace.id, 'wf_default');
  assert.deepEqual(res.json.counts, { employees: 14, teams: 6, positions: 14, edges: 20 });

  const target = await wfStore.readOrgData('ws_b');
  assert.equal(target.org.name, 'Spaces Gate Crew');
  assert.equal(target.teams.length, 6);
  assert.equal(target.positions.length, 14);
  assert.equal(target.employees.length, 14);
  assert.equal(target.reporting_edges.length, 20);
  assert.equal(target.employees.filter((e) => e.agent_handle).length, 14);
  assert.equal(target.employees.filter((e) => e.sync_state === 'pending').length, 14);
  assert.deepEqual(
    target.employees.map((e) => e.id).sort(),
    sourceBefore.employees.map((e) => e.id).sort(),
  );
  for (const e of target.employees) {
    const before = sourceBefore.employees.find((x) => x.id === e.id);
    assert.equal(e.agent_handle, before.agent_handle);
    assert.equal(e.instructions, before.instructions);
  }
  assert.equal(target.summary.counts.employees, 14);

  const sourceAfter = await wfStore.readOrgData('wf_default');
  assert.equal(sourceAfter.org, null);
  assert.equal(sourceAfter.teams.length, 0);
  assert.equal(sourceAfter.positions.length, 0);
  assert.equal(sourceAfter.employees.length, 0);
  assert.equal(sourceAfter.reporting_edges.length, 0);

  const taskDb = new DatabaseSync(TASKS_DB);
  assert.equal(
    taskDb.prepare('SELECT COUNT(*) AS c FROM tasks WHERE workspace_id = ?').get('wf_default').c,
    3,
  );
  assert.equal(
    taskDb.prepare('SELECT COUNT(*) AS c FROM goals WHERE workspace_id = ?').get('wf_default').c,
    2,
  );
  taskDb.close();

  const auditSource = await wfStore.listAuditEvents('wf_default');
  const auditTarget = await wfStore.listAuditEvents('ws_b');
  assert.equal(auditSource.length, 1);
  assert.equal(auditTarget.length, 1);
  assert.equal(auditSource[0].action, 'crew.move');
  assert.equal(auditTarget[0].action, 'crew.move');
  assert.equal(auditSource[0].metadata.transfer_id, res.json.transfer_id);

  const retry = await moveCall(adminAuth, 'ws_b', {
    from_workspace_id: 'wf_default',
    confirm_slug: 'default',
  }, 'integration-move-key-1');
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.replayed, true);
  assert.equal(retry.json.transfer_id, res.json.transfer_id);
  assert.equal((await wfStore.readOrgData('ws_b')).employees.length, 14);
  assert.equal((await wfStore.listAuditEvents('ws_b')).length, 1);
});

test('Spaces -> real Workforce: quiesce violation is 409 with blockers and leaves A intact', async () => {
  const res = await moveCall(ownerAuth, 'ws_active_target', {
    from_workspace_id: 'ws_active_src',
    confirm_slug: 'active-src',
  }, 'integration-quiesce-key');
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'quiesce_violation');
  assert.equal(res.json.details.blockers.length, 13);
  assert.equal((await wfStore.readOrgData('ws_active_src')).employees.length, 14);
  assert.equal((await wfStore.readOrgData('ws_active_target')).org, null);

  const preview = await moveCall(ownerAuth, 'ws_active_target', {
    from_workspace_id: 'ws_active_src',
    dry_run: true,
  });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.blockers.length, 13);
});

test('Spaces -> real Workforce: injected failure leaves A intact and B empty', async () => {
  const before = await wfStore.readOrgData('ws_fail_src');
  setCrewMoveTestHook(async (stage) => {
    if (stage === 'after_import') throw new Error('injected integration move failure');
  });
  try {
    const res = await moveCall(ownerAuth, 'ws_fail_target', {
      from_workspace_id: 'ws_fail_src',
      confirm_slug: 'fail-src',
    }, 'integration-fail-key');
    assert.equal(res.status, 500, res.text);
  } finally {
    setCrewMoveTestHook(null);
  }
  const after = await wfStore.readOrgData('ws_fail_src');
  assert.equal(after.org.name, 'Spaces Gate Crew');
  assert.equal(after.employees.length, 14);
  assert.deepEqual(
    after.employees.map((e) => e.id).sort(),
    before.employees.map((e) => e.id).sort(),
  );
  assert.equal((await wfStore.readOrgData('ws_fail_target')).org, null);
  // SEC-02: the rolled-back move leaves one outcome=error row in both workspaces.
  const srcAudit = await wfStore.listAuditEvents('ws_fail_src');
  const tgtAudit = await wfStore.listAuditEvents('ws_fail_target');
  assert.equal(srcAudit.length, 1);
  assert.equal(tgtAudit.length, 1);
  assert.equal(srcAudit[0].action, 'crew.move');
  assert.equal(srcAudit[0].outcome, 'error');
  assert.equal(tgtAudit[0].outcome, 'error');
});

test('Spaces -> real Workforce: non-admin 403 and target_has_org 409', async () => {
  const nonAdmin = await moveCall(memberAuth, 'ws_b', {
    from_workspace_id: 'wf_default',
    dry_run: true,
  });
  assert.equal(nonAdmin.status, 403, nonAdmin.text);
  assert.equal(nonAdmin.json.code, 'forbidden');

  const occupied = await moveCall(ownerAuth, 'ws_has_org', {
    from_workspace_id: 'ws_active_src',
    dry_run: true,
  });
  assert.equal(occupied.status, 409, occupied.text);
  assert.equal(occupied.json.code, 'target_has_org');
});
