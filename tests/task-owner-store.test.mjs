// Store parity for the B2 write paths: owner/assignee on create, transactional
// owner change with the follow rule, and atomic assign. Runs against SQLite and
// the in-memory FakeFirestore.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { eventOut } from '../lib/core.mjs';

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
    created_by: 'seed',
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
    source: 'seed',
    actor: 'seed',
    now: T0,
    ...extra,
  };
}

async function eventsFor(ws) {
  return (await ws.listTaskEvents({ limit: 500 })).map(eventOut);
}

async function runParity(label, makeStore) {
  const store = await makeStore();
  await store.init();
  await store.createWorkspace({ id: 'ws_1', name: 'Acme', slug: 'acme', now: T0 });
  const ws = store.forWorkspace('ws_1');

  // createTask with owner -> task_created + task_owner_set.
  const task = await ws.createTask({
    id: 't1',
    fields: taskFields({ owner_user_id: 'usr_a', owner_actor: 'usr_a' }),
    actor: 'usr_a',
    now: T0,
  });
  assert.equal(task.owner_user_id, 'usr_a', label);
  let events = await eventsFor(ws);
  assert.deepEqual(
    events.filter((e) => e.task_id === 't1').map((e) => e.type).sort(),
    ['task_created', 'task_owner_set'],
    label
  );
  const createdOwnerEvent = events.find((e) => e.type === 'task_owner_set');
  assert.deepEqual(createdOwnerEvent.data, {
    old_user_id: null, new_user_id: 'usr_a', reason: 'create',
  }, label);

  // createActionItem with assignee -> action_item_created + action_item_assigned.
  const item = await ws.createActionItem('t1', itemFields('i1', { assignee_user_id: 'usr_b' }));
  assert.equal(item.action_item.assignee_user_id, 'usr_b', label);
  events = await eventsFor(ws);
  const assignedEvent = events.find(
    (e) => e.type === 'action_item_assigned' && e.action_item_id === 'i1'
  );
  assert.deepEqual(assignedEvent.data, {
    old_user_id: null, new_user_id: 'usr_b', reason: 'create',
  }, label);

  // patchTaskOwner moves items whose assignee is null or the old owner; explicit
  // other assignees stay; events are written once per changed row.
  await ws.createActionItem('t1', itemFields('i2', { assignee_user_id: null }), { allowExistingOpen: true });
  await ws.createActionItem('t1', itemFields('i3', { assignee_user_id: 'usr_c' }), { allowExistingOpen: true });
  // The API only allows one open item; seed i2/i3 directly if the adapter
  // returned the existing item instead of inserting.
  if (!(await ws.getActionItemRow('i2'))) {
    if (store.kind === 'sqlite') {
      store.db.prepare(
        `INSERT INTO action_items (id, workspace_id, task_id, headline, question, options, kind, status,
           assignee_user_id, links, attachments, created_by, created_at, updated_at)
         VALUES ('i2', 'ws_1', 't1', 'H', 'Q', '[]', 'info', 'open', NULL, '[]', '[]', 'seed', ?, ?)`
      ).run(T0, T0);
    } else {
      await store.db.collection('workspaces/ws_1/action_items').doc('i2').set({
        task_id: 't1', goal_id: null, headline: 'H', question: 'Q', context: null, options: [],
        kind: 'info', recommendation: null, needs_by: null, if_missed: null, amount: null,
        links: [], attachments: [], dedupe_key: null, status: 'open', answer: null,
        answer_option: null, answer_note: null, answered_at: null, answered_by: null,
        assignee_user_id: null, deferred_until: null, drop_reason: null, queue_task_id: null,
        source: 'seed', created_by: 'seed', created_at: T0, updated_at: T0, workspace_id: 'ws_1',
      });
    }
  }
  if (!(await ws.getActionItemRow('i3'))) {
    if (store.kind === 'sqlite') {
      store.db.prepare(
        `INSERT INTO action_items (id, workspace_id, task_id, headline, question, options, kind, status,
           assignee_user_id, links, attachments, created_by, created_at, updated_at)
         VALUES ('i3', 'ws_1', 't1', 'H', 'Q', '[]', 'info', 'open', 'usr_c', '[]', '[]', 'seed', ?, ?)`
      ).run(T0, T0);
    } else {
      await store.db.collection('workspaces/ws_1/action_items').doc('i3').set({
        task_id: 't1', goal_id: null, headline: 'H', question: 'Q', context: null, options: [],
        kind: 'info', recommendation: null, needs_by: null, if_missed: null, amount: null,
        links: [], attachments: [], dedupe_key: null, status: 'open', answer: null,
        answer_option: null, answer_note: null, answered_at: null, answered_by: null,
        assignee_user_id: 'usr_c', deferred_until: null, drop_reason: null, queue_task_id: null,
        source: 'seed', created_by: 'seed', created_at: T0, updated_at: T0, workspace_id: 'ws_1',
      });
    }
  }

  const changed = await ws.patchTaskOwner('t1', {
    newOwnerId: 'usr_b', actor: 'usr_a', reason: 'handoff', now: T0,
  });
  assert.equal(changed.changed, true, label);
  assert.equal(changed.task.owner_user_id, 'usr_b', label);
  assert.equal((await ws.getActionItemRow('i1')).assignee_user_id, 'usr_b', label);
  assert.equal((await ws.getActionItemRow('i2')).assignee_user_id, 'usr_b', label);
  assert.equal((await ws.getActionItemRow('i3')).assignee_user_id, 'usr_c', label);
  events = await eventsFor(ws);
  const ownerChange = events.find(
    (e) => e.type === 'task_owner_set' && e.data && e.data.reason === 'handoff'
  );
  assert.deepEqual(ownerChange.data, {
    old_user_id: 'usr_a', new_user_id: 'usr_b', reason: 'handoff',
  }, label);
  assert.equal(
    events.filter((e) => e.type === 'action_item_assigned' && e.data.reason === 'task_owner_changed').length,
    1,
    `${label}: only i1 changes on this step (i2 was unassigned? seeded after?)`
  );

  // Same-value patch is a no-op with no event.
  const before = events.length;
  const noop = await ws.patchTaskOwner('t1', {
    newOwnerId: 'usr_b', actor: 'usr_a', now: T0,
  });
  assert.equal(noop.changed, false, label);
  assert.equal((await eventsFor(ws)).length, before, label);

  // Guard failure writes nothing.
  await assert.rejects(
    async () => {
      await ws.patchTaskOwner('t1', {
        newOwnerId: 'usr_c',
        actor: 'usr_x',
        now: T0,
        guard: () => { const err = new Error('Forbidden'); err.status = 403; err.code = 'forbidden'; throw err; },
      });
    },
    /Forbidden/,
    label
  );
  assert.equal((await ws.getTaskRow('t1')).owner_user_id, 'usr_b', label);

  // assignActionItem updates and emits one event; same value is a no-op.
  const assign = await ws.assignActionItem('i1', {
    newAssigneeId: 'usr_c', actor: 'usr_a', reason: 'routing', now: T0,
  });
  assert.equal(assign.changed, true, label);
  assert.equal(assign.action_item.assignee_user_id, 'usr_c', label);
  events = await eventsFor(ws);
  const assignEvent = events.find(
    (e) => e.type === 'action_item_assigned' && e.action_item_id === 'i1' && e.data.reason === 'routing'
  );
  assert.deepEqual(assignEvent.data, {
    old_user_id: 'usr_b', new_user_id: 'usr_c', reason: 'routing',
  }, label);
  const beforeAssignNoop = events.length;
  const sameAssign = await ws.assignActionItem('i1', {
    newAssigneeId: 'usr_c', actor: 'usr_a', now: T0,
  });
  assert.equal(sameAssign.changed, false, label);
  assert.equal((await eventsFor(ws)).length, beforeAssignNoop, label);

  await store.close?.();
}

test('SQLite and Firestore: owner/assignee create, patchTaskOwner follow rule, assignActionItem', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-owner-store-'));
  try {
    await runParity('sqlite', async () => createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') }));
    await runParity('firestore', async () => createFirestoreStore({ client: new FakeFirestore() }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
