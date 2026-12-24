// Workspace deletion contract: hard-delete a workspace and all tenant data, write an
// audit record, and release the slug. Covers SQLite, the Firestore adapter (fake client),
// and the operator CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { runDeleteWorkspace, validateDeleteWorkspaceArgs } from '../scripts/admin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'admin.mjs');

function taskFields(extra = {}) {
  return {
    title: 'Task',
    outcome: 'Outcome',
    acceptance: 'Acceptance',
    state: 'scheduled',
    project: null,
    goal_id: null,
    owner_agent: null,
    next_check_at: new Date().toISOString(),
    condition: null,
    timeout_at: null,
    needs_by: null,
    links: '[]',
    last_checked_at: null,
    created_by: 'api',
    ...extra,
  };
}

function itemFields(id, extra = {}) {
  return {
    id,
    headline: 'Headline',
    question: 'Question?',
    context: null,
    options: '[]',
    kind: 'info',
    recommendation: null,
    needs_by: null,
    if_missed: null,
    amount: null,
    links: '[]',
    dedupeKey: null,
    queue_task_id: null,
    source: 'api',
    ...extra,
  };
}

async function seedWorkspace(store, wid, slug, { ownerUserId = null, now } = {}) {
  await store.createWorkspace({
    id: wid, name: `WS ${slug}`, slug, ownerUserId, createdBy: 'cli', now,
  });
  const ws = store.forWorkspace(wid);
  await ws.createGoal({
    id: `goal_${slug}`, title: `Goal ${slug}`, outcome: 'Outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null,
    actor: 'seed', now,
  });
  await ws.createTask({
    id: `tsk_${slug}`,
    fields: taskFields({ title: `Task ${slug}`, goal_id: `goal_${slug}` }),
    actor: 'seed',
    now,
  });
  await ws.createActionItem(`tsk_${slug}`, itemFields(`act_${slug}`, { actor: 'seed', now }));
  await ws.postHeartbeat({
    ranAt: now, tasks_checked: 1, transitions: 0, items_created: 0, errors: 0,
    detail: null, note: null, source: 'seed',
  });
  await store.createInvite(wid, {
    id: `inv_${slug}`, email: `invitee-${slug}@example.com`, role: 'member',
    invitedBy: 'cli', now,
  });
  await store.createApiKey({
    id: `key_${slug}`, workspaceId: wid, keyHash: `hash_${slug}`, prefix: `tnn_${slug}`,
    label: 'test', createdBy: 'cli', now,
  });
  await store.appendAuditEvent({
    workspaceId: wid, actor: 'seed', action: 'key.create', target: `key_${slug}`, now,
  });
}

async function assertDeleteContract(store, label, { verifyGone, verifyOtherIntact }) {
  const now = '2026-12-24T09:00:00.000Z';
  const owner = await store.upsertUser({ googleSub: `sub_owner_${label}`, email: `owner-${label}@example.com` });
  await seedWorkspace(store, 'ws_del', 'del', { ownerUserId: owner.id, now });
  await seedWorkspace(store, 'ws_keep', 'keep', { ownerUserId: owner.id, now });

  // Dry run reports the same counts without deleting anything.
  const dry = await runDeleteWorkspace(store, { workspace: 'del', dryRun: true });
  assert.equal(dry.dry_run, true, `${label}: dry run flag`);
  assert.equal(dry.workspace.id, 'ws_del');
  assert.equal(dry.deleted.tasks, 1, `${label}: dry run counts tasks`);
  assert.equal(dry.deleted.goals, 2, `${label}: dry run counts goals`);
  assert.equal(dry.deleted.action_items, 1, `${label}: dry run counts action items`);
  assert.equal(dry.deleted.task_events >= 1, true, `${label}: dry run counts task events`);
  assert.equal(dry.deleted.goal_events >= 1, true, `${label}: dry run counts goal events`);
  assert.equal(dry.deleted.heartbeats, 1, `${label}: dry run counts heartbeats`);
  assert.equal(dry.deleted.members, 1, `${label}: dry run counts members`);
  assert.equal(dry.deleted.invites, 1, `${label}: dry run counts invites`);
  assert.equal(dry.deleted.api_keys, 1, `${label}: dry run counts api keys`);
  assert.equal(dry.audit_event_id, null, `${label}: dry run writes no audit event`);
  assert.equal((await store.resolveWorkspace('del')).id, 'ws_del', `${label}: dry run keeps workspace`);
  assert.equal((await store.resolveWorkspace('ws_del')).id, 'ws_del', `${label}: dry run keeps workspace id`);

  // A wrong confirmation is refused and leaves the workspace in place.
  await assert.rejects(
    () => runDeleteWorkspace(store, { workspace: 'del', confirm: 'keep', actor: 'ops@example.com' }),
    /confirm must match/,
    `${label}: wrong confirmation rejected`,
  );
  assert.equal((await store.resolveWorkspace('del')).id, 'ws_del');

  const result = await runDeleteWorkspace(store, {
    workspace: 'del', confirm: 'del', actor: 'ops@example.com', requestId: 'ticket-123',
  });
  assert.equal(result.dry_run, false, `${label}: real delete`);
  assert.equal(result.workspace.id, 'ws_del');
  assert.equal(result.deleted.tasks, 1);
  assert.equal(result.deleted.goals, 2);
  assert.equal(result.deleted.action_items, 1);
  assert.equal(result.deleted.members, 1);
  assert.equal(result.deleted.invites, 1);
  assert.equal(result.deleted.api_keys, 1);
  assert.match(result.audit_event_id, /^aud_/, `${label}: audit event id returned`);
  assert.ok(result.deleted_at, `${label}: deleted_at set`);

  // The workspace, slug, membership, invites and keys are gone.
  assert.equal(await store.resolveWorkspace('del'), null, `${label}: slug no longer resolves`);
  assert.equal(await store.resolveWorkspace('ws_del'), null, `${label}: id no longer resolves`);
  assert.equal((await store.listMembers('ws_del')).length, 0, `${label}: members gone`);
  assert.equal((await store.listInvites('ws_del')).length, 0, `${label}: invites gone`);
  assert.equal((await store.listApiKeys('ws_del')).length, 0, `${label}: api keys gone`);
  await verifyGone(store, 'ws_del');

  // Other workspaces are untouched.
  assert.equal((await store.resolveWorkspace('keep')).id, 'ws_keep', `${label}: other workspace intact`);
  await verifyOtherIntact(store, 'ws_keep');

  // The audit record exists with the operator, request id and counts.
  const audit = (await store.listAuditEvents('ws_del', { limit: 100 }))
    .find((e) => e.action === 'workspace.delete');
  assert.ok(audit, `${label}: workspace.delete audit event`);
  assert.equal(audit.id, result.audit_event_id);
  assert.equal(audit.actor, 'ops@example.com');
  assert.equal(audit.request_id, 'ticket-123');
  assert.equal(audit.target, 'ws_del');
  assert.equal(audit.metadata.workspace_id, 'ws_del');
  assert.equal(audit.metadata.slug, 'del');
  assert.equal(audit.metadata.counts.tasks, 1);

  // The slug is released and can be reused by a new workspace.
  await store.createWorkspace({
    id: 'ws_reuse', name: 'Reuse', slug: 'del', createdBy: 'cli', now,
  });
  assert.equal((await store.resolveWorkspace('del')).id, 'ws_reuse', `${label}: slug reusable`);

  // Missing workspace is a 404; the default workspace requires --allow-default.
  await assert.rejects(
    async () => store.deleteWorkspace('ws_missing', { actor: 'ops' }),
    (err) => err.status === 404,
    `${label}: missing workspace`,
  );
  await assert.rejects(
    () => runDeleteWorkspace(store, { workspace: 'ws_default', confirm: 'ws_default', actor: 'ops@example.com' }),
    /default workspace/,
    `${label}: default workspace protected`,
  );
}

test('SQLite store: workspace delete contract', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-delete-sqlite-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  try {
    await store.init();
    await assertDeleteContract(store, 'sqlite', {
      verifyGone: async (s, wid) => {
        for (const table of [
          'tasks', 'goals', 'action_items', 'task_events', 'goal_events',
          'heartbeats', 'workspace_members', 'invites', 'api_keys', 'workspaces',
        ]) {
          const n = Number(s.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'workspaces' ? 'id' : 'workspace_id'} = ?`).get(wid).n);
          assert.equal(n, 0, `sqlite: ${table} rows for deleted workspace`);
        }
      },
      verifyOtherIntact: async (s, wid) => {
        const ws = s.forWorkspace(wid);
        assert.equal((await ws.listGoals()).length, 2);
        assert.equal((await ws.listTasks({})).length, 1);
        assert.equal((await s.listMembers(wid)).length, 1);
        assert.equal((await s.listApiKeys(wid)).length, 1);
      },
    });
  } finally {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Firestore store (fake): workspace delete contract', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  try {
    await store.init();
    await assertDeleteContract(store, 'firestore', {
      verifyGone: async (s, wid) => {
        const dump = fake.__dump();
        for (const p of Object.keys(dump)) {
          assert.equal(
            p === `workspaces/${wid}` || p.startsWith(`workspaces/${wid}/`), false,
            `firestore: workspace document or subcollection remains: ${p}`,
          );
        }
        assert.equal(dump['slugs/del'], undefined, 'firestore: slug document removed');
        assert.equal(dump[`api_keys/key_del`], undefined, 'firestore: api key removed');
        const userDocs = Object.entries(dump)
          .filter(([p]) => p.startsWith('users/'))
          .map(([, d]) => d);
        for (const u of userDocs) {
          const ids = Array.isArray(u.workspace_ids) ? u.workspace_ids : [];
          assert.equal(ids.includes(wid), false, 'firestore: user workspace_ids cleaned');
        }
        const ownerDoc = Object.entries(dump)
          .find(([, d]) => d.email === 'owner-firestore@example.com');
        assert.ok(ownerDoc, 'firestore: owner user kept');
        assert.deepEqual(ownerDoc[1].workspace_ids, ['ws_keep'], 'firestore: owner keeps other workspace');
      },
      verifyOtherIntact: async (s, wid) => {
        const dump = fake.__dump();
        assert.ok(dump[`workspaces/${wid}`], 'firestore: other workspace document intact');
        assert.ok(dump[`slugs/keep`], 'firestore: other slug intact');
        assert.ok(dump[`workspaces/${wid}/goals/goal_keep`], 'firestore: other goal intact');
        assert.ok(dump[`workspaces/${wid}/tasks/tsk_keep`], 'firestore: other task intact');
        assert.equal((await s.listMembers(wid)).length, 1);
        assert.equal((await s.listApiKeys(wid)).length, 1);
      },
    });
  } finally {
    await store.close();
  }
});

test('workspace delete validation and CLI', () => {
  assert.throws(() => validateDeleteWorkspaceArgs({}), /--workspace/);
  assert.throws(() => validateDeleteWorkspaceArgs({ workspace: 'acme' }), /--confirm/);
  assert.throws(() => validateDeleteWorkspaceArgs({ workspace: 'acme', dryRun: true, actor: '  ' }), /--actor/);
  assert.throws(() => validateDeleteWorkspaceArgs({ workspace: 'acme', confirm: 'acme' }), /--actor is required/);
  assert.throws(
    () => validateDeleteWorkspaceArgs({ workspace: 'acme', confirm: 'acme', actor: 'ops', requestId: '  ' }),
    /--request-id/,
  );
  assert.doesNotThrow(() => validateDeleteWorkspaceArgs({ workspace: 'acme', dryRun: true }));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-delete-cli-'));
  const dbPath = path.join(tmp, 'tasks.sqlite');
  const env = { ...process.env, TASKS_DB: dbPath, TENON_STORE: 'sqlite' };
  try {
    const created = spawnSync(process.execPath, [
      CLI, 'create-workspace', '--name', 'Acme', '--slug', 'acme', '--owner-email', 'owner@acme.test',
    ], { encoding: 'utf8', env });
    assert.equal(created.status, 0, created.stderr);
    const wsId = JSON.parse(created.stdout).workspace.id;

    // Invalid arguments are rejected before the store is opened.
    const noConfirm = spawnSync(process.execPath, [
      CLI, 'delete-workspace', '--workspace', 'acme',
    ], { encoding: 'utf8', env: { ...env, TASKS_DB: path.join(tmp, 'never.sqlite') } });
    assert.notEqual(noConfirm.status, 0);
    assert.match(noConfirm.stderr, /confirm/i);
    assert.equal(fs.existsSync(path.join(tmp, 'never.sqlite')), false);

    const dry = spawnSync(process.execPath, [
      CLI, 'delete-workspace', '--workspace', 'acme', '--dry-run',
    ], { encoding: 'utf8', env });
    assert.equal(dry.status, 0, dry.stderr);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.dry_run, true);
    assert.equal(dryOut.workspace.slug, 'acme');

    const noActor = spawnSync(process.execPath, [
      CLI, 'delete-workspace', '--workspace', 'acme', '--confirm', 'acme',
    ], { encoding: 'utf8', env: { ...env, TASKS_DB: path.join(tmp, 'never.sqlite') } });
    assert.notEqual(noActor.status, 0);
    assert.match(noActor.stderr, /--actor is required/);
    assert.equal(fs.existsSync(path.join(tmp, 'never.sqlite')), false);

    const wrong = spawnSync(process.execPath, [
      CLI, 'delete-workspace', '--workspace', 'acme', '--confirm', 'other',
      '--actor', 'ops@acme.test',
    ], { encoding: 'utf8', env });
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /confirm must match/);

    const deleted = spawnSync(process.execPath, [
      CLI, 'delete-workspace', '--workspace', 'acme', '--confirm', wsId,
      '--actor', 'ops@acme.test', '--request-id', 'ticket-9',
    ], { encoding: 'utf8', env });
    assert.equal(deleted.status, 0, deleted.stderr);
    const out = JSON.parse(deleted.stdout);
    assert.equal(out.workspace.id, wsId);
    assert.equal(out.dry_run, false);
    assert.match(out.audit_event_id, /^aud_/);

    const again = spawnSync(process.execPath, [
      CLI, 'delete-workspace', '--workspace', 'acme', '--confirm', 'acme',
      '--actor', 'ops@acme.test',
    ], { encoding: 'utf8', env });
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /not found/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
