import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { STATES } from '../lib/core.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  await store.createWorkspace({ id: 'ws_hier', name: 'Hierarchy', slug: 'hier' });
  const ws = store.forWorkspace('ws_hier');
  const now = new Date().toISOString();
  await ws.createGoal({
    id: 'goal_h', title: 'Hierarchy goal', outcome: 'Test hierarchy', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  return { fake, store, ws, now };
}

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, parent_id: null, owner_agent: null,
    next_check_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null,
    created_by: 'api', ...extra,
  };
}

function itemFields(id, extra = {}) {
  return {
    id, headline: `Headline ${id}`, question: 'Question?', context: null, options: '[]',
    kind: 'info', recommendation: null, needs_by: null, if_missed: null, amount: null,
    links: '[]', dedupeKey: null, queue_task_id: null, source: 'api', actor: 'api',
    now: new Date().toISOString(), ...extra,
  };
}

async function assertSummaryMatches(ws) {
  const summary = await ws.readSummary();
  const tasks = await ws.listTasks({});
  const goals = await ws.listGoals();
  const items = [];
  for (const t of tasks) items.push(...await ws.listActionItemsByTask(t.id));
  assert.equal(summary.counts.tasks, tasks.length);
  for (const s of STATES) {
    assert.equal(summary.counts.by_state[s], tasks.filter((t) => t.state === s).length, `by_state ${s}`);
  }
  assert.equal(summary.counts.goals, goals.length);
  const openItems = items.filter((i) => i.status === 'open' || i.status === 'deferred');
  assert.equal(summary.counts.open_action_items, openItems.length);
  const queue = await ws.queueRows({});
  assert.equal(summary.queue.length, queue.length);
  assert.equal(summary.counts.queue, queue.length);
  assert.deepEqual(summary.queue.map((e) => e.id).sort(), queue.map((e) => e.id).sort());
  for (const g of goals) {
    const counts = await ws.goalCounts(g.id);
    const entry = summary.goals.find((e) => e.id === g.id);
    assert.ok(entry);
    assert.deepEqual(entry.counts, counts);
    assert.equal(counts.tasks_done + counts.tasks_in_progress + counts.tasks_dropped, counts.tasks_total);
    assert.equal(counts.closed_tasks + counts.tasks_in_progress, counts.tasks_total);
  }
}

test('Firestore hierarchy: inheritance, read side, queue parent_id, blocked parent_title, derived filter', async () => {
  const { fake, ws, now } = await setup();
  const parent = await ws.createTask({
    id: 'tsk_p', fields: taskFields({
      title: 'Parent', goal_id: 'goal_h', project: 'p1', goal_id_provided: true, project_provided: true,
    }), actor: 'api', now,
  });
  const child1 = await ws.createTask({
    id: 'tsk_c1', fields: taskFields({
      title: 'Child 1', parent_id: parent.id, goal_id_provided: false, project_provided: false,
    }), actor: 'api', now,
  });
  assert.equal(child1.goal_id, 'goal_h');
  assert.equal(child1.project, 'p1');
  const child2 = await ws.createTask({
    id: 'tsk_c2', fields: taskFields({
      title: 'Child 2', parent_id: parent.id, goal_id: 'goal_h', project: 'p1',
    }), actor: 'api', now,
  });
  await ws.createActionItem(child2.id, itemFields('act_c2', { headline: 'Child decision' }));

  const children = await ws.listChildTasks(parent.id);
  assert.deepEqual(children.map((c) => c.id).sort(), ['tsk_c1', 'tsk_c2']);
  const allChildren = await ws.listChildTasksForParents(['tsk_p', 'tsk_c1']);
  assert.equal(allChildren.length, 2);

  // Query uses where parent_id ==.
  fake.__clearQueries();
  await ws.listChildTasks(parent.id);
  assert.ok(fake.__queries.some((q) => q.filters.some((f) => f.field === 'parent_id' && f.op === '==')));
  fake.__clearQueries();
  const byParent = await ws.listTasks({ parentId: parent.id });
  assert.equal(byParent.length, 2);
  assert.ok(fake.__queries.some((q) => q.filters.some((f) => f.field === 'parent_id' && f.op === '==')));

  const queue = await ws.queueRows({});
  assert.equal(queue.length, 1);
  assert.equal(queue[0].parent_id, parent.id);
  assert.equal(queue[0].task_title, 'Child 2');

  const blocked = await ws.goalBlockedItems('goal_h');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].parent_title, 'Parent');
  assert.equal(blocked[0].task_title, 'Child 2');

  // Scheduled parent with children is skipped by derived next steps; blocked child is included.
  const derived = await ws.derivedNextSteps('goal_h');
  assert.match(derived, /Child 2/);
  assert.doesNotMatch(derived, /Parent/);
  assert.equal(await ws.derivedNextSteps('goal_h'), derived);

  const exported = await ws.exportData();
  assert.equal(exported.tasks.find((t) => t.id === 'tsk_c2').parent_id, parent.id);
  assert.equal(exported.tasks.find((t) => t.id === 'tsk_p').parent_id, null);
  await assertSummaryMatches(ws);
});

test('Firestore hierarchy: validation errors, cap, reparent, cycle', async () => {
  const { ws, now } = await setup();
  await ws.createGoal({
    id: 'goal_h2', title: 'Other goal', outcome: 'Other', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  const parent = await ws.createTask({
    id: 'tsk_p', fields: taskFields({ title: 'Parent', goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const otherRoot = await ws.createTask({
    id: 'tsk_r', fields: taskFields({ title: 'Other root', goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });

  await assert.rejects(
    () => ws.createTask({ id: 'tsk_bad', fields: taskFields({ parent_id: 'tsk_missing' }), actor: 'api', now }),
    (err) => err.status === 400 && /Unknown parent_id/.test(err.message)
  );
  await assert.rejects(
    () => ws.createTask({
      id: 'tsk_bad2', fields: taskFields({ parent_id: parent.id, goal_id: 'goal_h2' }), actor: 'api', now,
    }),
    (err) => err.status === 400 && err.code === 'parent_goal_mismatch'
  );
  await assert.rejects(
    () => ws.createTask({
      id: 'tsk_bad3', fields: taskFields({ parent_id: parent.id, goal_id: 'goal_h', project: 'p2' }), actor: 'api', now,
    }),
    (err) => err.status === 400 && err.code === 'parent_project_mismatch'
  );

  const child = await ws.createTask({
    id: 'tsk_c', fields: taskFields({ title: 'Child', parent_id: parent.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  await assert.rejects(
    () => ws.createTask({
      id: 'tsk_g', fields: taskFields({ parent_id: child.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
    }),
    (err) => err.status === 400 && err.code === 'max_depth_exceeded'
  );
  await assert.rejects(
    () => ws.patchTask(child.id, { set: { parent_id: child.id }, changedCols: ['parent_id'], actor: 'api', now }),
    (err) => err.status === 400 && err.code === 'parent_cycle'
  );
  await assert.rejects(
    () => ws.patchTask(parent.id, { set: { parent_id: otherRoot.id }, changedCols: ['parent_id'], actor: 'api', now }),
    (err) => err.status === 409 && err.code === 'task_has_children'
  );
  await assert.rejects(
    () => ws.patchTask(parent.id, { set: { goal_id: 'goal_h2' }, changedCols: ['goal_id'], actor: 'api', now }),
    (err) => err.status === 409 && err.code === 'task_has_children'
  );
  await assert.rejects(
    () => ws.patchTask(parent.id, { set: { project: 'p2' }, changedCols: ['project'], actor: 'api', now }),
    (err) => err.status === 409 && err.code === 'task_has_children'
  );

  // Reparent leaf, then detach.
  const moved = await ws.patchTask(child.id, { set: { parent_id: otherRoot.id }, changedCols: ['parent_id'], actor: 'api', now });
  assert.equal(moved.parent_id, otherRoot.id);
  assert.equal((await ws.listChildTasks(parent.id)).length, 0);
  assert.equal((await ws.listChildTasks(otherRoot.id)).length, 1);
  const detached = await ws.patchTask(child.id, { set: { parent_id: null }, changedCols: ['parent_id'], actor: 'api', now });
  assert.equal(detached.parent_id, null);

  // Terminal parent.
  await ws.transitionTask(parent.id, { target: 'done', actor: 'api', evidence: 'done', now });
  await assert.rejects(
    () => ws.createTask({
      id: 'tsk_under_done', fields: taskFields({ parent_id: parent.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
    }),
    (err) => err.status === 409 && err.code === 'parent_is_terminal'
  );

  // Cap 50.
  const capParent = await ws.createTask({
    id: 'tsk_cap_p', fields: taskFields({ title: 'Cap parent', goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  for (let i = 0; i < 50; i += 1) {
    await ws.createTask({
      id: `tsk_cap_${i}`,
      fields: taskFields({
        title: `Cap ${i}`, parent_id: capParent.id, goal_id: 'goal_h', project: 'p1',
      }),
      actor: 'api', now,
    });
  }
  await assert.rejects(
    () => ws.createTask({
      id: 'tsk_cap_51', fields: taskFields({ parent_id: capParent.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
    }),
    (err) => err.status === 409 && err.code === 'too_many_subtasks'
  );
  await assertSummaryMatches(ws);
});

test('Firestore hierarchy: done guard, last-child bump, drop cascade, drop action item cascade, summary parity', async () => {
  const { ws, now } = await setup();
  const parent = await ws.createTask({
    id: 'tsk_p', fields: taskFields({ title: 'Parent', goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const c1 = await ws.createTask({
    id: 'tsk_c1', fields: taskFields({ title: 'Child 1', parent_id: parent.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const c2 = await ws.createTask({
    id: 'tsk_c2', fields: taskFields({ title: 'Child 2', parent_id: parent.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  await ws.createActionItem(c1.id, itemFields('act_c1'));

  await assert.rejects(
    () => ws.transitionTask(parent.id, { target: 'done', actor: 'api', evidence: 'e', now }),
    (err) => err.status === 409 && err.code === 'open_children' && err.details.open_children === 2
  );
  await ws.transitionTask(c1.id, { target: 'done', actor: 'api', evidence: 'e', now });
  let parentRow = await ws.getTaskRow(parent.id);
  assert.ok(Date.parse(parentRow.next_check_at) > Date.now(), 'no bump until last child closes');

  await ws.transitionTask(c2.id, { target: 'done', actor: 'api', evidence: 'e', now });
  parentRow = await ws.getTaskRow(parent.id);
  assert.equal(parentRow.state, 'scheduled');
  assert.ok(Math.abs(Date.parse(parentRow.next_check_at) - Date.now()) < 10000);
  const parentEvents = await ws.listTaskEvents({ taskId: parent.id, limit: 100 });
  assert.equal(parentEvents.filter((e) => e.type === 'subtasks_complete').length, 1);
  await ws.transitionTask(parent.id, { target: 'done', actor: 'api', evidence: 'parent done', now });
  await assertSummaryMatches(ws);

  // Drop cascade with blocked child item and done child.
  const p2 = await ws.createTask({
    id: 'tsk_p2', fields: taskFields({ title: 'Drop parent', goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const dA = await ws.createTask({
    id: 'tsk_dA', fields: taskFields({ title: 'Drop A', parent_id: p2.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const dB = await ws.createTask({
    id: 'tsk_dB', fields: taskFields({ title: 'Drop B', parent_id: p2.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const dC = await ws.createTask({
    id: 'tsk_dC', fields: taskFields({ title: 'Drop C', parent_id: p2.id, goal_id: 'goal_h', project: 'p1', state: 'done' }), actor: 'api', now,
  });
  await ws.createActionItem(dB.id, itemFields('act_dB', { kind: 'decision', options: JSON.stringify([{ key: 'a', label: 'A' }]) }));
  await ws.transitionTask(p2.id, { target: 'dropped', actor: 'api', reason: 'abandoned', now });
  assert.equal((await ws.getTaskRow(dA.id)).state, 'dropped');
  assert.equal((await ws.getTaskRow(dB.id)).state, 'dropped');
  assert.equal((await ws.getTaskRow(dC.id)).state, 'done');
  const dBItem = await ws.getActionItemRow('act_dB');
  assert.equal(dBItem.status, 'dropped');
  assert.equal(dBItem.drop_reason, 'parent dropped');
  assert.equal((await ws.queueRows({})).length, 0);
  const dBEvents = await ws.listTaskEvents({ taskId: dB.id, limit: 100 });
  const eventData = (e) => (typeof e.data === 'string' ? JSON.parse(e.data) : e.data);
  assert.ok(dBEvents.some((e) => e.type === 'task_transitioned' && eventData(e)?.reason === 'parent dropped'));
  assert.ok(dBEvents.some((e) => e.type === 'action_item_dropped' && eventData(e)?.reason === 'parent dropped'));
  await assertSummaryMatches(ws);

  // Dropping a parent's active action item also cascades to children.
  const p3 = await ws.createTask({
    id: 'tsk_p3', fields: taskFields({ title: 'Item drop parent', goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  const e1 = await ws.createTask({
    id: 'tsk_e1', fields: taskFields({ title: 'Child E', parent_id: p3.id, goal_id: 'goal_h', project: 'p1' }), actor: 'api', now,
  });
  await ws.createActionItem(p3.id, itemFields('act_p3'));
  await ws.dropActionItem('act_p3', { reason: 'owner dropped', actor: 'owner', now });
  assert.equal((await ws.getTaskRow(p3.id)).state, 'dropped');
  assert.equal((await ws.getTaskRow(e1.id)).state, 'dropped');
  await assertSummaryMatches(ws);
});

test('Firestore hierarchy: reconcile reports hierarchy integrity drift', async () => {
  const { fake, ws, now } = await setup();
  await ws.createTask({
    id: 'tsk_orphan', fields: taskFields({ title: 'Orphan', goal_id: 'goal_h' }), actor: 'api', now,
  });
  // Corrupt the stored task directly to simulate an orphan parent reference.
  const path = 'workspaces/ws_hier/tasks/tsk_orphan';
  const doc = fake.__get(path);
  fake.__set(path, { ...doc, parent_id: 'tsk_missing' });
  const result = await ws.reconcileSummary({ now });
  assert.equal(result.hierarchy_issues, 1);
  const events = await ws.listTaskEvents({ type: 'hierarchy_integrity', limit: 10 });
  assert.equal(events.length, 1);
  const data = typeof events[0].data === 'string' ? JSON.parse(events[0].data) : events[0].data;
  assert.equal(data.issues[0].kind, 'orphan_parent');
});
