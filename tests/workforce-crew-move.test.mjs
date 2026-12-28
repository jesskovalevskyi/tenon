// Workforce M0.5 crew move: quiesce gate, preview counts/stayed/dangling, move with
// preserved ids, agent_handle preserved + sync_state pending, summary rebuild, A docs
// deleted, tasks stay in A, audit both, idempotent retry, injected failure leaves A
// intact, target-has-org 409 and non-admin 403.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../lib/core.mjs';
import { signSpacesToWorkforceToken } from '../lib/workforce-sso.mjs';
import { setCrewMoveTestHook } from '../lib/workforce-transfer.mjs';
import {
  FIXTURE_COUNTS,
  hashOrgData,
  seedCrewFixture,
} from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-crew-move-'));
const SERVICE_KEY = 'test-spaces-workforce-move-key-0123456789abcdef';
const TASKS_DB = path.join(tmpDir, 'tasks.sqlite');

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.TASKS_DB = TASKS_DB;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_SPACES_SERVICE_KEY = SERVICE_KEY;
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
delete process.env.WORKFORCE_SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

// Tasks/goals/action items stay in A. Seed a small task DB for the source workspace.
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

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  setCrewMoveTestHook(null);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, body = undefined } = {}) {
  const h = { ...headers };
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

function tokenFor({ actorUserId, actorEmail, from, to, mode = 'move', key = SERVICE_KEY }) {
  return signSpacesToWorkforceToken({
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    from_workspace_id: from,
    to_workspace_id: to,
    mode,
  }, key);
}

function transfer({ token, body, idempotencyKey = null }) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return req('POST', '/api/org/transfer', { headers, body });
}

const owner = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await store.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
const member = await store.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });

for (const ws of [
  'ws_target', 'ws_active', 'ws_active_target', 'ws_fail', 'ws_fail_src', 'ws_occupied',
]) {
  await store.createWorkspace({ id: ws, name: ws, slug: ws.replace(/_/g, '-'), createdBy: 'test' });
  await store.addMember(ws, owner.id, 'owner');
  await store.addMember(ws, admin.id, 'admin');
  store.db.prepare(
    'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
  ).run(ws, member.id, 'member', new Date().toISOString());
}
await store.addMember('wf_default', owner.id, 'owner');
await store.addMember('wf_default', admin.id, 'admin');
store.db.prepare(
  'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
).run('wf_default', member.id, 'member', new Date().toISOString());

await seedCrewFixture(store.forWorkspace('wf_default'), { quiesced: true });
await seedCrewFixture(store.forWorkspace('ws_active'), { quiesced: false });
await seedCrewFixture(store.forWorkspace('ws_fail_src'), { quiesced: true });
await seedCrewFixture(store.forWorkspace('ws_occupied'), { quiesced: true });

const ownerToken = (from, to) => tokenFor({
  actorUserId: owner.id, actorEmail: owner.email, from, to,
});
const adminToken = (from, to) => tokenFor({
  actorUserId: admin.id, actorEmail: admin.email, from, to,
});
const memberToken = (from, to) => tokenFor({
  actorUserId: member.id, actorEmail: member.email, from, to,
});

test('move preview returns counts, stayed counts, dangling refs and blockers', async () => {
  const res = await transfer({
    token: ownerToken('wf_default', 'ws_target'),
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_target', mode: 'move', dry_run: true },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.dry_run, true);
  assert.equal(res.json.mode, 'move');
  assert.equal(res.json.name, 'Spaces Gate Crew');
  assert.equal(res.json.counts.employees, 14);
  assert.equal(res.json.counts.teams, 6);
  assert.equal(res.json.counts.positions, 14);
  assert.equal(res.json.counts.reporting_edges, 20);
  assert.deepEqual(res.json.stayed, {
    tasks: 3, goals: 2, action_items: 3, context_refs: 1, shared_agents: 1,
  });
  assert.equal(res.json.dangling_task_refs, 2);
  assert.deepEqual(res.json.blockers, []);
  assert.equal(res.json.target.has_org, false);
  // Preview writes nothing.
  assert.equal((await store.readOrgData('ws_target')).org, null);
  assert.equal((await store.readOrgData('wf_default')).employees.length, 14);

  const active = await transfer({
    token: ownerToken('ws_active', 'ws_active_target'),
    body: { from_workspace_id: 'ws_active', to_workspace_id: 'ws_active_target', mode: 'move', dry_run: true },
  });
  assert.equal(active.status, 200, active.text);
  assert.equal(active.json.blockers.length, 13);
  assert.deepEqual(active.json.blockers[0], {
    employee_id: 'emp_01', name: 'Ada', status: 'active',
  });
  assert.ok(active.json.blockers.some((b) => b.status === 'onboarding'));
});

test('confirm with a non-quiesced source is 409 quiesce_violation with blockers and leaves A intact', async () => {
  const before = hashOrgData(await store.readOrgData('ws_active'));
  const res = await transfer({
    token: ownerToken('ws_active', 'ws_active_target'),
    idempotencyKey: 'quiesce-key-1',
    body: {
      from_workspace_id: 'ws_active', to_workspace_id: 'ws_active_target', mode: 'move',
    },
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'quiesce_violation');
  assert.equal(res.json.details.blockers.length, 13);
  assert.equal(hashOrgData(await store.readOrgData('ws_active')), before);
  assert.equal((await store.readOrgData('ws_active_target')).org, null);
});

test('move preserves ids and handles, sets sync_state pending, rebuilds summary, deletes A, audits both', async () => {
  const sourceBefore = await store.readOrgData('wf_default');
  const sourceHash = hashOrgData(sourceBefore);
  const auditSourceBefore = (await store.listAuditEvents('wf_default')).length;
  const auditTargetBefore = (await store.listAuditEvents('ws_target')).length;

  const res = await transfer({
    token: adminToken('wf_default', 'ws_target'),
    idempotencyKey: 'move-key-1',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_target', mode: 'move' },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.mode, 'move');
  assert.equal(res.json.replayed, false);
  assert.ok(res.json.transfer_id.startsWith('xfer_'));
  assert.equal(res.json.counts.employees, 14);
  assert.equal(res.json.counts.teams, 6);
  assert.equal(res.json.counts.positions, 14);
  assert.equal(res.json.counts.reporting_edges, 20);
  assert.equal(res.json.employees.moved, 14);
  assert.equal(res.json.dangling_task_refs, 2);

  const target = await store.readOrgData('ws_target');
  assert.equal(target.org.name, 'Spaces Gate Crew');
  assert.equal(target.teams.length, 6);
  assert.equal(target.positions.length, 14);
  assert.equal(target.employees.length, 14);
  assert.equal(target.reporting_edges.length, 20);
  assert.deepEqual(
    target.employees.map((e) => e.id).sort(),
    sourceBefore.employees.map((e) => e.id).sort(),
  );
  assert.deepEqual(
    target.teams.map((t) => t.id).sort(),
    sourceBefore.teams.map((t) => t.id).sort(),
  );
  for (const e of target.employees) {
    const before = sourceBefore.employees.find((x) => x.id === e.id);
    assert.equal(e.agent_handle, before.agent_handle, 'agent_handle preserved');
    assert.equal(e.sync_state, 'pending');
    assert.equal(e.state, before.state);
    assert.equal(e.instructions, before.instructions);
  }
  assert.equal(target.summary.counts.employees, 14);
  assert.equal(target.summary.counts.teams, 6);
  assert.equal(target.summary.counts.positions, 14);
  assert.equal(target.summary.counts.reporting_edges, 20);

  // A has no Workforce org or rows; its tasks stay untouched in the task DB.
  const sourceAfter = await store.readOrgData('wf_default');
  assert.equal(sourceAfter.org, null);
  assert.equal(sourceAfter.teams.length, 0);
  assert.equal(sourceAfter.positions.length, 0);
  assert.equal(sourceAfter.employees.length, 0);
  assert.equal(sourceAfter.reporting_edges.length, 0);
  assert.equal(sourceAfter.summary, null);
  const taskDb = new DatabaseSync(TASKS_DB);
  const taskRows = taskDb.prepare('SELECT * FROM tasks WHERE workspace_id = ?').all('wf_default');
  assert.equal(taskRows.length, 3);
  taskDb.close();
  assert.notEqual(sourceHash, hashOrgData(sourceAfter));

  // Audit rows in both workspaces.
  const auditSource = await store.listAuditEvents('wf_default');
  const auditTarget = await store.listAuditEvents('ws_target');
  assert.equal(auditSource.length, auditSourceBefore + 1);
  assert.equal(auditTarget.length, auditTargetBefore + 1);
  assert.equal(auditSource[0].action, 'crew.move');
  assert.equal(auditTarget[0].action, 'crew.move');
  assert.equal(auditSource[0].metadata.mode, 'move');
  assert.equal(auditTarget[0].metadata.transfer_id, res.json.transfer_id);

  // Idempotent retry returns the same result, even though A is now empty.
  const retry = await transfer({
    token: adminToken('wf_default', 'ws_target'),
    idempotencyKey: 'move-key-1',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_target', mode: 'move' },
  });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.replayed, true);
  assert.equal(retry.json.transfer_id, res.json.transfer_id);
  assert.equal((await store.readOrgData('ws_target')).employees.length, 14);
  assert.equal((await store.listAuditEvents('ws_target')).length, auditTargetBefore + 1);

  // A fresh key after the move hits target_has_org.
  const second = await transfer({
    token: adminToken('wf_default', 'ws_target'),
    idempotencyKey: 'move-key-2',
    body: { from_workspace_id: 'wf_default', to_workspace_id: 'ws_target', mode: 'move' },
  });
  assert.equal(second.status, 409, second.text);
  assert.equal(second.json.code, 'target_has_org');
});

test('injected failure after import rolls back: B stays empty and A is intact', async () => {
  const sourceBefore = hashOrgData(await store.readOrgData('ws_fail_src'));
  const auditSourceBefore = (await store.listAuditEvents('ws_fail_src')).length;
  const auditTargetBefore = (await store.listAuditEvents('ws_fail')).length;
  setCrewMoveTestHook(async (stage) => {
    if (stage === 'after_import') throw new Error('injected move failure');
  });
  try {
    const res = await transfer({
      token: ownerToken('ws_fail_src', 'ws_fail'),
      idempotencyKey: 'move-fail-key',
      body: { from_workspace_id: 'ws_fail_src', to_workspace_id: 'ws_fail', mode: 'move' },
    });
    assert.equal(res.status, 500, res.text);
  } finally {
    setCrewMoveTestHook(null);
  }
  assert.equal(hashOrgData(await store.readOrgData('ws_fail_src')), sourceBefore);
  assert.equal((await store.readOrgData('ws_fail')).org, null);
  assert.equal((await store.readOrgData('ws_fail')).employees.length, 0);
  // SEC-02: a failed move still leaves one outcome=error row in both workspaces.
  const sourceAudits = await store.listAuditEvents('ws_fail_src');
  const targetAudits = await store.listAuditEvents('ws_fail');
  assert.equal(sourceAudits.length, auditSourceBefore + 1);
  assert.equal(targetAudits.length, auditTargetBefore + 1);
  assert.equal(sourceAudits[0].action, 'crew.move');
  assert.equal(sourceAudits[0].outcome, 'error');
  assert.equal(sourceAudits[0].metadata.error_code, 'move_failed');
  assert.equal(sourceAudits[0].target, 'ws_fail');
  assert.equal(targetAudits[0].outcome, 'error');
  assert.equal(targetAudits[0].target, 'ws_fail_src');
  // The move lock is released after the rollback so writes can resume.
  assert.equal(await store.getMoveLock('ws_fail_src'), null);
});

test('target with org is 409 and non-admin is 403', async () => {
  const res = await transfer({
    token: ownerToken('ws_active', 'ws_occupied'),
    idempotencyKey: 'occupied-key',
    body: { from_workspace_id: 'ws_active', to_workspace_id: 'ws_occupied', mode: 'move' },
  });
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.code, 'target_has_org');

  const forbidden = await transfer({
    token: memberToken('ws_active', 'ws_active_target'),
    idempotencyKey: 'member-key',
    body: { from_workspace_id: 'ws_active', to_workspace_id: 'ws_active_target', mode: 'move' },
  });
  assert.equal(forbidden.status, 403, forbidden.text);
  assert.equal(forbidden.json.code, 'forbidden');
});

test('service token must bind mode=move', async () => {
  const copyToken = tokenFor({
    actorUserId: owner.id, actorEmail: owner.email, from: 'ws_active', to: 'ws_active_target', mode: 'copy',
  });
  const res = await transfer({
    token: copyToken,
    body: { from_workspace_id: 'ws_active', to_workspace_id: 'ws_active_target', mode: 'move', dry_run: true },
  });
  assert.equal(res.status, 400, res.text);
  assert.equal(res.json.code, 'token_mismatch');
});

test('planCrewMove rejects missing source org', async () => {
  const { planCrewMove } = await import('../lib/workforce-transfer.mjs');
  assert.throws(
    () => planCrewMove({ source: { org: null }, fromWorkspaceId: 'a', toWorkspaceId: 'b', now: 'x' }),
    (err) => err.code === 'source_no_org',
  );
});

test('move lock: concurrent employee insert and lifecycle write reject 409 during a move', async () => {
  const wf = store.forWorkspace('ws_active');
  const lock = store.acquireMoveLock({ workspaceId: 'ws_active', actor: 'owner@example.com' });
  assert.ok(lock.lock_id);
  assert.ok(store.getMoveLock('ws_active'));

  await assert.rejects(
    () => wf.createEmployee({ display_name: 'Late', team_id: 'team_leadership' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  await assert.rejects(
    () => wf.terminateEmployee('emp_01', { reason: 'lock test' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  await assert.rejects(
    () => wf.applySyncReport({ report_id: 'rep_lock_test', employees: [] }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  assert.throws(
    () => store.acquireMoveLock({ workspaceId: 'ws_active' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );

  store.releaseMoveLock({ workspaceId: 'ws_active', lockId: lock.lock_id });
  assert.equal(store.getMoveLock('ws_active'), null);
  const created = await wf.createEmployee({ display_name: 'Late', team_id: 'team_leadership' });
  assert.equal(created.display_name, 'Late');
});

test('move lock: an insert attempted during the transfer transaction is rejected 409', async () => {
  let raceError = null;
  setCrewMoveTestHook(async (stage) => {
    if (stage !== 'after_import') return;
    raceError = await store.forWorkspace('ws_fail_src').createEmployee({
      display_name: 'Racer', team_id: 'team_leadership',
    }).then(() => null, (err) => err);
  });
  try {
    const res = await transfer({
      token: ownerToken('ws_fail_src', 'ws_fail'),
      idempotencyKey: 'move-lock-race-key',
      body: { from_workspace_id: 'ws_fail_src', to_workspace_id: 'ws_fail', mode: 'move' },
    });
    assert.equal(res.status, 201, res.text);
    assert.ok(raceError, 'hook must have attempted a concurrent insert');
    assert.equal(raceError.status, 409);
    assert.equal(raceError.code, 'move_in_progress');
  } finally {
    setCrewMoveTestHook(null);
  }
  assert.equal(store.getMoveLock('ws_fail_src'), null);
  assert.equal((await store.readOrgData('ws_fail_src')).org, null);
  assert.equal((await store.readOrgData('ws_fail')).employees.length, 14);
});
