import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { taskOut, actionItemOut, eventOut } from '../lib/core.mjs';
import {
  runAssignUnowned,
  runBackfillTaskOwners,
  validateAssignUnownedArgs,
} from '../scripts/admin.mjs';

const T0 = '2026-12-30T23:00:00.000Z';

function taskFields(extra = {}) {
  return {
    title: 'Task',
    outcome: null,
    acceptance: null,
    state: 'scheduled',
    project: null,
    goal_id: null,
    parent_id: null,
    owner_agent: null,
    priority: 'medium',
    next_check_at: T0,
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
    headline: `Headline ${id}`,
    question: 'Q?',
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
    actor: 'api',
    now: T0,
    ...extra,
  };
}

async function addMember(store, workspaceId, userId, role = 'member') {
  if (store.kind === 'sqlite') {
    store.db.prepare(
      'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
    ).run(workspaceId, userId, role, T0);
    return;
  }
  await store.db.collection(`workspaces/${workspaceId}/members`).doc(userId).set({ role, created_at: T0 });
}

async function insertOpenItemRaw(store, workspaceId, taskId, id) {
  if (store.kind === 'sqlite') {
    store.db.prepare(
      `INSERT INTO action_items (
         id, workspace_id, task_id, headline, question, options, kind, status, links, attachments,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, 'H', 'Q', '[]', 'info', 'open', '[]', '[]', 'api', ?, ?)`
    ).run(id, workspaceId, taskId, T0, T0);
    return;
  }
  await store.db.collection(`workspaces/${workspaceId}/action_items`).doc(id).set({
    task_id: taskId,
    goal_id: null,
    headline: 'H',
    question: 'Q',
    context: null,
    options: [],
    kind: 'info',
    recommendation: null,
    needs_by: null,
    if_missed: null,
    amount: null,
    links: [],
    attachments: [],
    dedupe_key: null,
    status: 'open',
    answer: null,
    answer_option: null,
    answer_note: null,
    answered_at: null,
    answered_by: null,
    deferred_until: null,
    drop_reason: null,
    queue_task_id: null,
    source: 'api',
    created_by: 'api',
    created_at: T0,
    updated_at: T0,
    workspace_id: workspaceId,
  });
}

async function createFixture(store, workspaceId, slug, memberCount = 1) {
  await store.createWorkspace({ id: workspaceId, name: 'Acme', slug, now: T0 });
  await addMember(store, workspaceId, 'usr_a', 'owner');
  if (memberCount > 1) await addMember(store, workspaceId, 'usr_b', 'member');
  const ws = store.forWorkspace(workspaceId);
  await ws.createTask({ id: 't_plain', fields: taskFields({ title: 'Plain' }), actor: 'api', now: T0 });
  await ws.createTask({ id: 't_done', fields: taskFields({ title: 'Done', state: 'done' }), actor: 'api', now: T0 });
  await ws.createTask({ id: 't_closed', fields: taskFields({ title: 'Closed item' }), actor: 'api', now: T0 });
  await ws.createTask({
    id: 't_system',
    fields: taskFields({ title: 'Nightly', system_key: 'nightly_scan', recurring: true }),
    actor: 'api',
    now: T0,
  });
  await ws.createTask({
    id: 't_locked',
    fields: taskFields({ title: 'Locked', locked: true }),
    actor: 'api',
    now: T0,
  });
  await ws.createActionItem('t_plain', itemFields('i_open'));
  await insertOpenItemRaw(store, workspaceId, 't_system', 'i_orphan');
  const answered = await ws.createActionItem('t_closed', itemFields('i_closed'));
  await ws.answerActionItem('i_closed', {
    answerText: 'ok', answerOption: null, note: null, answeredBy: 'usr_a', now: T0,
  });
  return { ws, answered };
}

async function taskById(ws, id) {
  return ws.getTaskRow(id);
}

async function itemById(ws, id) {
  return ws.getActionItemRow(id);
}

async function eventsFor(ws) {
  return (await ws.listTaskEvents({ limit: 500 })).map(eventOut);
}

function eventTypes(events) {
  return events.map((e) => e.type).sort();
}

test('SQLite: legacy schema gains owner columns/indexes and single-member backfill runs once', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-owner-legacy-'));
  const dbPath = path.join(tmp, 'legacy.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'ws_default',
      title TEXT NOT NULL,
      outcome TEXT,
      acceptance TEXT,
      state TEXT NOT NULL DEFAULT 'scheduled',
      project TEXT,
      parent_id TEXT,
      owner_agent TEXT,
      priority TEXT NOT NULL DEFAULT 'medium',
      next_check_at TEXT,
      condition TEXT,
      timeout_at TEXT,
      needs_by TEXT,
      last_checked_at TEXT,
      links TEXT NOT NULL DEFAULT '[]',
      action_item_id TEXT,
      completed_at TEXT,
      recurring INTEGER NOT NULL DEFAULT 0,
      system_key TEXT,
      locked INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE action_items (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'ws_default',
      task_id TEXT NOT NULL,
      headline TEXT NOT NULL,
      question TEXT NOT NULL,
      context TEXT,
      options TEXT NOT NULL DEFAULT '[]',
      kind TEXT,
      recommendation TEXT,
      needs_by TEXT,
      if_missed TEXT,
      amount REAL,
      links TEXT NOT NULL DEFAULT '[]',
      attachments TEXT NOT NULL DEFAULT '[]',
      dedupe_key TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      answer TEXT,
      answer_option TEXT,
      answer_note TEXT,
      answered_at TEXT,
      answered_by TEXT,
      deferred_until TEXT,
      drop_reason TEXT,
      queue_task_id TEXT,
      source TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      created_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE workspace_members (
      workspace_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, user_id)
    );
    INSERT INTO workspaces (id, name, slug, created_at) VALUES ('ws_legacy', 'Legacy', 'legacy', '${T0}');
    INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
      VALUES ('ws_legacy', 'usr_a', 'owner', '${T0}');
    INSERT INTO tasks (id, workspace_id, title, state, next_check_at, created_at, updated_at)
      VALUES ('t_plain', 'ws_legacy', 'Plain', 'scheduled', '${T0}', '${T0}', '${T0}');
    INSERT INTO tasks (id, workspace_id, title, state, next_check_at, created_at, updated_at)
      VALUES ('t_done', 'ws_legacy', 'Done', 'done', NULL, '${T0}', '${T0}');
    INSERT INTO tasks (id, workspace_id, title, state, system_key, recurring, created_at, updated_at)
      VALUES ('t_system', 'ws_legacy', 'Nightly', 'scheduled', 'nightly_scan', 1, '${T0}', '${T0}');
    INSERT INTO tasks (id, workspace_id, title, state, locked, created_at, updated_at)
      VALUES ('t_locked', 'ws_legacy', 'Locked', 'scheduled', 1, '${T0}', '${T0}');
    INSERT INTO action_items (id, workspace_id, task_id, headline, question, status, created_at, updated_at)
      VALUES ('i_open', 'ws_legacy', 't_plain', 'H', 'Q', 'open', '${T0}', '${T0}');
    INSERT INTO action_items (id, workspace_id, task_id, headline, question, status, created_at, updated_at)
      VALUES ('i_orphan', 'ws_legacy', 't_system', 'H', 'Q', 'open', '${T0}', '${T0}');
    INSERT INTO action_items (id, workspace_id, task_id, headline, question, status, answered_at, created_at, updated_at)
      VALUES ('i_closed', 'ws_legacy', 't_done', 'H', 'Q', 'answered', '${T0}', '${T0}', '${T0}');
  `);
  legacy.close();

  const store = createSqliteStore({ dbPath });
  await store.init();
  const cols = store.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  assert.ok(cols.includes('owner_user_id'));
  const itemCols = store.db.prepare('PRAGMA table_info(action_items)').all().map((c) => c.name);
  assert.ok(itemCols.includes('assignee_user_id'));
  const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
  assert.ok(indexes.includes('idx_tasks_owner_user'));
  assert.ok(indexes.includes('idx_action_items_assignee'));

  const ws = store.forWorkspace('ws_legacy');
  assert.equal((await taskById(ws, 't_plain')).owner_user_id, 'usr_a');
  assert.equal((await taskById(ws, 't_done')).owner_user_id, 'usr_a');
  assert.equal((await taskById(ws, 't_system')).owner_user_id, null);
  assert.equal((await taskById(ws, 't_locked')).owner_user_id, null);
  assert.equal((await itemById(ws, 'i_open')).assignee_user_id, 'usr_a');
  assert.equal((await itemById(ws, 'i_orphan')).assignee_user_id, 'usr_a');
  assert.equal((await itemById(ws, 'i_closed')).assignee_user_id, null);

  const events = await eventsFor(ws);
  assert.equal(events.filter((e) => e.type === 'task_owner_backfilled').length, 2);
  assert.equal(events.filter((e) => e.type === 'action_item_assigned').length, 2);
  for (const e of events.filter((e) => e.type === 'task_owner_backfilled')) {
    assert.equal(e.actor, 'system:backfill');
    assert.equal(e.data.reason, 'single_member');
  }
  assert.ok(store.db.prepare("SELECT id FROM migrations WHERE id = 'task_owner_backfill_v1:ws_legacy'").get());

  // Marker makes the backfill one-time: a deliberately cleared owner stays cleared.
  store.db.prepare("UPDATE tasks SET owner_user_id = NULL WHERE id = 't_plain'").run();
  const again = await store.backfillTaskOwners({ workspaceId: 'ws_legacy', now: T0 });
  assert.equal(again.workspaces[0].reason, 'already_applied');
  assert.equal((await taskById(ws, 't_plain')).owner_user_id, null);
  await store.close();
});

test('SQLite: multi-member workspace stays unowned and records a skipped marker', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-owner-multi-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  await store.init();
  await createFixture(store, 'ws_multi', 'multi', 2);
  const ws = store.forWorkspace('ws_multi');
  const res = await store.backfillTaskOwners({ workspaceId: 'ws_multi', now: T0 });
  assert.equal(res.workspaces[0].reason, 'multi_member');
  assert.equal(res.tasks_assigned, 0);
  assert.equal((await taskById(ws, 't_plain')).owner_user_id, null);
  assert.equal((await itemById(ws, 'i_open')).assignee_user_id, null);
  assert.equal((await eventsFor(ws)).filter((e) => e.type === 'task_owner_backfilled').length, 0);
  const marker = store.db.prepare("SELECT * FROM migrations WHERE id = 'task_owner_backfill_v1:ws_multi'").get();
  assert.ok(marker);
  assert.equal(JSON.parse(marker.detail).reason, 'multi_member');
  await store.close();
});

test('SQLite: assignUnowned assigns unowned non-system tasks and open items with events', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-owner-assign-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  await store.init();
  await createFixture(store, 'ws_assign', 'assign', 2);
  await store.upsertUser({ googleSub: 'g-b', email: 'b@example.com', name: 'Bee', now: T0 });
  const ws = store.forWorkspace('ws_assign');

  const dry = await ws.assignUnowned({ toUserId: 'usr_b', actor: 'admin-cli', now: T0, dryRun: true });
  assert.equal(dry.tasks_assigned, 3); // t_plain + t_done + t_closed
  assert.equal(dry.action_items_assigned, 2); // i_open + i_orphan
  assert.equal((await taskById(ws, 't_plain')).owner_user_id, null);

  const res = await ws.assignUnowned({ toUserId: 'usr_b', actor: 'admin-cli', now: T0 });
  assert.equal(res.tasks_assigned, 3);
  assert.equal(res.action_items_assigned, 2);
  assert.deepEqual(res.skipped, { system_tasks: 2, already_owned: 0, closed_items: 1 });
  assert.equal((await taskById(ws, 't_plain')).owner_user_id, 'usr_b');
  assert.equal((await taskById(ws, 't_done')).owner_user_id, 'usr_b');
  assert.equal((await taskById(ws, 't_closed')).owner_user_id, 'usr_b');
  assert.equal((await taskById(ws, 't_system')).owner_user_id, null);
  assert.equal((await itemById(ws, 'i_open')).assignee_user_id, 'usr_b');
  assert.equal((await itemById(ws, 'i_orphan')).assignee_user_id, 'usr_b');
  assert.equal((await itemById(ws, 'i_closed')).assignee_user_id, null);
  const events = await eventsFor(ws);
  assert.equal(events.filter((e) => e.type === 'task_owner_set' && e.actor === 'admin-cli').length, 3);
  assert.equal(events.filter((e) => e.type === 'action_item_assigned' && e.data.reason === 'assign-unowned').length, 2);

  await assert.rejects(
    async () => ws.assignUnowned({ toUserId: 'usr_missing', now: T0 }),
    (err) => err.status === 400 && err.code === 'assignee_not_member'
  );
  await store.close();
});

test('Firestore: backfill, marker, events and assignUnowned match SQLite', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  await createFixture(store, 'ws_fs', 'fs', 1);
  const ws = store.forWorkspace('ws_fs');
  await store.backfillTaskOwners({ workspaceId: 'ws_fs', now: T0 });

  assert.equal((await taskById(ws, 't_plain')).owner_user_id, 'usr_a');
  assert.equal((await taskById(ws, 't_done')).owner_user_id, 'usr_a');
  assert.equal((await taskById(ws, 't_closed')).owner_user_id, 'usr_a');
  assert.equal((await taskById(ws, 't_system')).owner_user_id, null);
  assert.equal((await taskById(ws, 't_locked')).owner_user_id, null);
  assert.equal((await itemById(ws, 'i_open')).assignee_user_id, 'usr_a');
  assert.equal((await itemById(ws, 'i_orphan')).assignee_user_id, 'usr_a');
  assert.equal((await itemById(ws, 'i_closed')).assignee_user_id, null);

  const events = await eventsFor(ws);
  assert.equal(events.filter((e) => e.type === 'task_owner_backfilled').length, 3);
  assert.equal(events.filter((e) => e.type === 'action_item_assigned' && e.data.reason === 'backfill').length, 2);
  const marker = fake.__get('migrations/task_owner_backfill_v1__ws_fs');
  assert.ok(marker);
  assert.equal(marker.status, 'done');
  assert.equal(marker.tasks_assigned, 3);

  const again = await store.backfillTaskOwners({ workspaceId: 'ws_fs', now: T0 });
  assert.equal(again.workspaces[0].reason, 'already_applied');

  // Multi-member workspace: skip, marker recorded.
  await createFixture(store, 'ws_fs_multi', 'fs-multi', 2);
  const multi = await store.backfillTaskOwners({ workspaceId: 'ws_fs_multi', now: T0 });
  assert.equal(multi.workspaces[0].reason, 'multi_member');
  const multiMarker = fake.__get('migrations/task_owner_backfill_v1__ws_fs_multi');
  assert.equal(multiMarker.status, 'skipped_multi_member');

  // Bulk assign.
  await store.upsertUser({ googleSub: 'g-b', email: 'b@example.com', name: 'Bee', now: T0 });
  const multiWs = store.forWorkspace('ws_fs_multi');
  const res = await multiWs.assignUnowned({ toUserId: 'usr_b', actor: 'admin-cli', now: T0 });
  assert.equal(res.tasks_assigned, 3);
  assert.equal(res.action_items_assigned, 2);
  assert.equal((await taskById(multiWs, 't_plain')).owner_user_id, 'usr_b');
  assert.equal((await itemById(multiWs, 'i_open')).assignee_user_id, 'usr_b');
  assert.equal((await eventsFor(multiWs)).filter((e) => e.type === 'task_owner_set').length, 3);
  await assert.rejects(
    async () => multiWs.assignUnowned({ toUserId: 'usr_missing', now: T0 }),
    (err) => err.status === 400 && err.code === 'assignee_not_member'
  );
});

test('taskOut and actionItemOut expose the new ids', () => {
  const t = taskOut({ id: 't1', title: 'T', state: 'scheduled', owner_user_id: 'usr_a' });
  assert.equal(t.owner_user_id, 'usr_a');
  const i = actionItemOut({ id: 'i1', task_id: 't1', status: 'open', assignee_user_id: 'usr_b' });
  assert.equal(i.assignee_user_id, 'usr_b');
  assert.equal(taskOut({ id: 't2', title: 'T', state: 'scheduled' }).owner_user_id, null);
  assert.equal(actionItemOut({ id: 'i2', task_id: 't1', status: 'open' }).assignee_user_id, null);
});

test('admin CLI: assign-unowned and backfill-task-owners', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-owner-cli-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  await store.init();
  await createFixture(store, 'ws_cli', 'cli', 2);
  await store.upsertUser({ googleSub: 'g-b', email: 'b@example.com', name: 'Bee', now: T0 });
  const user = await store.getUserByEmail('b@example.com');
  await addMember(store, 'ws_cli', user.id, 'member');

  assert.throws(() => validateAssignUnownedArgs({ workspace: 'ws_cli' }), /--to is required/);

  const dry = await runAssignUnowned(store, { workspace: 'ws_cli', to: 'b@example.com', dryRun: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.tasks_assigned, 3);
  assert.equal(dry.to.user_id, user.id);

  const res = await runAssignUnowned(store, { workspace: 'ws_cli', to: 'B@Example.com', actor: 'ops@example.com' });
  assert.equal(res.tasks_assigned, 3);
  assert.equal(res.action_items_assigned, 2);

  await assert.rejects(
    () => runAssignUnowned(store, { workspace: 'ws_cli', to: 'nobody@example.com' }),
    /No user with email/
  );

  const backfill = await runBackfillTaskOwners(store, { workspace: 'ws_cli', dryRun: true });
  assert.equal(backfill.dry_run, true);
  assert.equal(backfill.workspaces.length, 1);
  await store.close();
});
