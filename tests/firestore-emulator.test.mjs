// Runs only when FIRESTORE_EMULATOR_HOST is set (needs Java + Firestore emulator).
// Uses the real @google-cloud/firestore Admin SDK client against the emulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { nowIso, taskOut, goalOut, jsonText } from '../lib/core.mjs';
import { clearEmulator, seedEmulatorWorkspace } from './helpers/firestore-emulator.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const projectId = process.env.TENON_FIRESTORE_PROJECT || 'tenon-emulator';
const skip = emulator ? false : 'FIRESTORE_EMULATOR_HOST not set';

test('Firestore emulator: 13-table CRUD, locks, transactions, summary, export', { skip }, async () => {
  const store = await createFirestoreStore({ projectId });
  await store.init();
  await clearEmulator(store.db);
  const seed = await seedEmulatorWorkspace(store, {
    id: `ws_emu_${Date.now().toString(16)}`,
    slug: `emu-${Date.now().toString(16)}`,
  });
  const { ws, id: wid, goalId, taskId, itemId } = seed;
  const now = nowIso();

  // Workspace, slug, summary, goal, task, action item, lock docs.
  assert.ok(await store.resolveWorkspace(wid));
  assert.ok(await store.resolveWorkspace(seed.slug));
  const summary0 = await ws.readSummary();
  assert.equal(summary0.counts.tasks, 1);
  assert.equal(summary0.counts.goals, 2);
  assert.equal(summary0.queue.length, 1);
  assert.ok(await ws.getGoalRow(goalId));
  assert.ok(await ws.getTaskRow(taskId));
  assert.ok(await ws.getActionItemRow(itemId));

  // Invite claim creates the member and consumes the invite.
  const claimed = await store.claimInvite(wid, seed.invite.id, {
    userId: `${wid}_usr`, email: seed.invite.email, now,
  });
  assert.equal(claimed.member_created, true);
  assert.ok((await store.listMembers(wid)).some((m) => m.user_id === `${wid}_usr` && m.role === 'owner'));
  const claimedInvite = await store.db.doc(`workspaces/${wid}/invites/${seed.invite.id}`).get();
  assert.equal(claimedInvite.data().status, 'accepted');

  // API key metadata: create, list, prefix lookup, revoke.
  const keyId = `${wid}_key`;
  await store.createApiKey({
    id: keyId, workspaceId: wid, keyHash: 'hash', prefix: 'tnn_emu', label: 'emu',
    createdBy: `${wid}_usr`, now,
  });
  assert.ok((await store.listApiKeys(wid)).some((k) => k.id === keyId));
  assert.ok((await store.findApiKeysByPrefix('tnn_emu')).some((k) => k.id === keyId));
  const revoked = await store.revokeApiKey(wid, keyId, { now });
  assert.equal(revoked.revoked_at, now);

  // Dedupe returns 200 with the existing item; second open item is 409.
  const deduped = await ws.createActionItem(taskId, {
    id: `${wid}_dup`, headline: 'Seed decision', question: 'Which?', context: null,
    options: JSON.stringify([{ key: 'a', label: 'A' }]), kind: 'decision',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: `${wid}_dk`, queue_task_id: null, source: 'api', actor: 'api', now,
  });
  assert.equal(deduped.status, 200);
  assert.equal(deduped.deduped, true);
  assert.equal(deduped.action_item.id, itemId);
  await assert.rejects(
    () => ws.createActionItem(taskId, {
      id: `${wid}_second`, headline: 'Second', question: 'Q?', context: null,
      options: '[]', kind: 'info', recommendation: null, needs_by: null, if_missed: null,
      amount: null, links: '[]', dedupeKey: null, queue_task_id: null, source: 'api',
      actor: 'api', now,
    }),
    (err) => err.status === 409
  );

  // Defer -> heartbeat reopen (no write on read) -> answer -> transition.
  await ws.deferActionItem(itemId, { until: new Date(Date.now() - 1000).toISOString(), actor: 'owner', now });
  assert.equal((await ws.queueRows({})).length, 0);
  assert.equal((await ws.getActionItemRow(itemId)).status, 'deferred');
  await ws.postHeartbeat({ ranAt: now, tasks_checked: 1, transitions: 0, items_created: 0, errors: 0, detail: null, note: null, source: 'emulator' });
  assert.equal((await ws.getActionItemRow(itemId)).status, 'open');
  assert.equal((await ws.queueRows({})).length, 1);

  const answered = await ws.answerActionItem(itemId, {
    answerText: 'option: a', answerOption: 'a', note: null, answeredBy: 'owner', now, kind: 'decision',
  });
  assert.equal(answered.task.state, 'scheduled');
  assert.equal((await ws.queueRows({})).length, 0);

  // Goal move propagates item.goal_id and counts.
  const g2 = `${wid}_g2`;
  await ws.createGoal({
    id: g2, title: 'Second goal', outcome: 'O', status_note: null, next_steps: null,
    state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  await ws.patchTask(taskId, { set: { goal_id: g2 }, changedCols: ['goal_id'], actor: 'api', now });
  assert.equal((await ws.getActionItemRow(itemId)).goal_id, g2);
  assert.equal((await ws.goalCounts(g2)).items_answered, 1);
  assert.equal((await ws.goalCounts(goalId)).items_answered, 0);

  // Events, goal events, heartbeats, export.
  const events = await ws.listTaskEvents({ taskId, limit: 200 });
  assert.ok(events.length >= 5);
  const goalEvents = await ws.listGoalEvents(goalId, 200);
  assert.ok(goalEvents.length >= 1);
  assert.ok((await ws.listTaskEvents({ type: 'task_created', limit: 200 })).length >= 1);
  const exported = await ws.exportData();
  assert.equal(exported.tasks.length, 1);
  assert.equal(exported.action_items.length, 1);
  assert.equal(exported.goals.length, 3);
  assert.ok(exported.task_events.length >= 5);
  assert.ok(exported.goal_events.length >= 1);
  // Seed helper posts one heartbeat and the defer/reopen test posts another.
  assert.equal(exported.heartbeats.length, 2);

  // Reconcile repairs drift.
  const summaryDoc = await store.db.doc(`workspaces/${wid}/state/summary`).get();
  const raw = summaryDoc.data();
  raw.counts.tasks = 99;
  await store.db.doc(`workspaces/${wid}/state/summary`).set(raw);
  const rec = await ws.reconcileSummary({ now });
  assert.equal(rec.counts.tasks, 1);
  assert.equal((await ws.readSummary()).counts.tasks, 1);

  // users/user_emails via the migration importer (api_keys are never imported).
  await store.importExportData({
    workspaceId: wid,
    workspaceSlug: seed.slug,
    data: {
      goals: [], tasks: [], action_items: [], task_events: [], goal_events: [], heartbeats: [],
      users: [{
        id: `${wid}_usr2`, email: `user-${wid}@example.com`, created_at: now, updated_at: now,
      }],
      workspace_members: [], invites: [],
    },
    now,
    migrationId: `emu_${wid}`,
  });
  assert.equal((await store.db.doc(`users/${wid}_usr2`).get()).exists, true);
  assert.equal(
    (await store.db.doc(`user_emails/user-${wid}@example.com`).get()).data().user_id,
    `${wid}_usr2`
  );

  await clearEmulator(store.db);
  await store.close();
});

test('Firestore emulator: direct adapter calls with omitted optional fields write null', { skip }, async () => {
  const store = await createFirestoreStore({ projectId });
  await store.init();
  await clearEmulator(store.db);
  const wid = `ws_undef_${Date.now().toString(16)}`;
  const now = nowIso();
  await store.createWorkspace({
    id: wid, name: 'Undef', slug: `undef-${Date.now().toString(16)}`,
    ownerEmail: `owner-${wid}@example.com`, now,
  });
  const ws = store.forWorkspace(wid);
  await ws.createTask({
    id: 't1',
    fields: {
      title: 'Undef task', outcome: null, acceptance: null, state: 'scheduled',
      project: null, goal_id: null, owner_agent: null, next_check_at: now,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'api',
    },
    actor: 'api', now,
  });

  // Direct calls omitting optional fields previously made the real SDK reject undefined.
  await ws.transitionTask('t1', { target: 'waiting_on_condition', actor: 'api', now });
  const created = await ws.createActionItem('t1', {
    id: 'a1', headline: 'H', question: 'Q?', context: null, options: '[]', kind: 'info',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: undefined, queue_task_id: null, source: 'api', actor: 'api', now,
  });
  assert.equal(created.status, 201);
  await ws.dropActionItem('a1', { actor: 'owner', now });

  const events = await ws.listTaskEvents({ taskId: 't1', limit: 50 });
  const transitioned = events.find((e) => e.type === 'task_transitioned' && JSON.parse(e.data).to === 'waiting_on_condition');
  assert.equal(JSON.parse(transitioned.data).reason, null);
  assert.equal(JSON.parse(transitioned.data).evidence, null);
  const createdEvent = events.find((e) => e.type === 'action_item_created');
  assert.equal(JSON.parse(createdEvent.data).dedupe_key, null);
  const itemDoc = await store.db.doc(`workspaces/${wid}/action_items/a1`).get();
  assert.equal(itemDoc.data().dedupe_key, null);
  assert.equal(itemDoc.data().drop_reason, null);

  await clearEmulator(store.db);
  await store.close();
});

test('Firestore emulator: hierarchy parent_id query, blocked parent_title, drop cascade', { skip }, async () => {
  const store = await createFirestoreStore({ projectId });
  await store.init();
  await clearEmulator(store.db);
  const seed = await seedEmulatorWorkspace(store, {
    id: `ws_hier_emu_${Date.now().toString(16)}`,
    slug: `hier-emu-${Date.now().toString(16)}`,
  });
  const { ws, id: wid, goalId } = seed;
  const now = nowIso();
  const fields = (extra = {}) => ({
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: 'p1',
    goal_id: goalId, parent_id: null, owner_agent: null, next_check_at: now,
    condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null,
    created_by: 'api', ...extra,
  });
  const parent = await ws.createTask({
    id: `${wid}_parent`, fields: fields({ title: 'Hierarchy parent' }), actor: 'api', now,
  });
  const child = await ws.createTask({
    id: `${wid}_child`, fields: fields({ title: 'Hierarchy child', parent_id: parent.id }), actor: 'api', now,
  });

  // New query: where parent_id ==.
  const children = await ws.listChildTasks(parent.id);
  assert.deepEqual(children.map((c) => c.id), [child.id]);
  const byParent = await ws.listTasks({ parentId: parent.id });
  assert.deepEqual(byParent.map((t) => t.id), [child.id]);

  const itemId = `${wid}_child_item`;
  await ws.createActionItem(child.id, {
    id: itemId, headline: 'Hierarchy child decision', question: 'Which?', context: null,
    options: JSON.stringify([{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]),
    kind: 'decision', recommendation: null, needs_by: null, if_missed: null, amount: null,
    links: '[]', dedupeKey: `${wid}_hier_dedupe`, queue_task_id: null, source: 'api', actor: 'api', now,
  });

  const queue = await ws.queueRows({});
  const queueEntry = queue.find((e) => e.id === itemId);
  assert.ok(queueEntry);
  assert.equal(queueEntry.parent_id, parent.id);
  const blocked = await ws.goalBlockedItems(goalId);
  const blockedEntry = blocked.find((b) => b.id === itemId);
  assert.equal(blockedEntry.parent_title, 'Hierarchy parent');
  assert.equal(blockedEntry.task_title, 'Hierarchy child');

  const exported = await ws.exportData();
  assert.equal(exported.tasks.find((t) => t.id === child.id).parent_id, parent.id);
  assert.equal(exported.tasks.find((t) => t.id === parent.id).parent_id, null);

  await ws.transitionTask(parent.id, { target: 'dropped', actor: 'api', reason: 'abandoned', now });
  assert.equal((await ws.getTaskRow(child.id)).state, 'dropped');
  const droppedItem = await ws.getActionItemRow(itemId);
  assert.equal(droppedItem.status, 'dropped');
  assert.equal(droppedItem.drop_reason, 'parent dropped');
  assert.equal((await ws.queueRows({})).some((e) => e.id === itemId), false);

  const summary = await ws.readSummary();
  const tasks = await ws.listTasks({});
  const remainingQueue = await ws.queueRows({});
  assert.equal(summary.counts.tasks, tasks.length);
  assert.equal(summary.counts.by_state.dropped, tasks.filter((t) => t.state === 'dropped').length);
  assert.equal(summary.counts.queue, remainingQueue.length);
  assert.equal(remainingQueue.some((e) => e.id === itemId), false);
  const counts = await ws.goalCounts(goalId);
  assert.equal(counts.tasks_done + counts.tasks_in_progress + counts.tasks_dropped, counts.tasks_total);
  assert.equal(counts.closed_tasks + counts.tasks_in_progress, counts.tasks_total);

  await clearEmulator(store.db);
  await store.close();
});

test('Firestore emulator: string and object task conditions round-trip intact', { skip }, async () => {
  const store = await createFirestoreStore({ projectId });
  await store.init();
  await clearEmulator(store.db);
  const wid = `ws_cond_${Date.now().toString(16)}`;
  const now = nowIso();
  await store.createWorkspace({
    id: wid, name: 'Conditions', slug: `cond-${Date.now().toString(16)}`,
    ownerEmail: `owner-${wid}@example.com`, now,
  });
  const ws = store.forWorkspace(wid);
  const standingCondition = 'The deployed build is never more than one month behind.';
  await ws.createGoal({
    id: 'g_cond', title: 'Standing', outcome: 'Stays true', status_note: null, next_steps: null,
    state: 'active', owner_agent: null, target_date: null,
    kind: 'standing', condition: standingCondition, cadence_days: 7, actor: 'api', now,
  });

  const stringCondition = 'Wait for the deploy window to open';
  const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };
  const baseFields = {
    outcome: null, acceptance: null, state: 'scheduled', project: null, goal_id: 'g_cond',
    owner_agent: null, next_check_at: now, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'api',
  };
  await ws.createTask({
    id: 't_string', fields: { ...baseFields, title: 'String condition', condition: jsonText(stringCondition) },
    actor: 'api', now,
  });
  await ws.createTask({
    id: 't_object', fields: { ...baseFields, title: 'Object condition', condition: jsonText(objectCondition) },
    actor: 'api', now,
  });

  // Firestore stores the decoded value; the adapter returns JSON text to rows.
  const stringDoc = await store.db.doc(`workspaces/${wid}/tasks/t_string`).get();
  assert.equal(stringDoc.data().condition, stringCondition);
  const objectDoc = await store.db.doc(`workspaces/${wid}/tasks/t_object`).get();
  assert.deepEqual(objectDoc.data().condition, objectCondition);

  const stringRow = await ws.getTaskRow('t_string');
  const objectRow = await ws.getTaskRow('t_object');
  assert.equal(taskOut(stringRow).condition, stringCondition);
  assert.deepEqual(taskOut(objectRow).condition, objectCondition);

  const listed = Object.fromEntries((await ws.listTasks({})).map((r) => [r.id, taskOut(r).condition]));
  assert.equal(listed.t_string, stringCondition);
  assert.deepEqual(listed.t_object, objectCondition);

  const byGoal = Object.fromEntries(
    (await ws.listTasksByGoal('g_cond', { mode: 'detail' })).map((r) => [r.id, taskOut(r).condition]),
  );
  assert.equal(byGoal.t_string, stringCondition);
  assert.deepEqual(byGoal.t_object, objectCondition);

  assert.equal(goalOut(await ws.getGoalRow('g_cond')).condition, standingCondition);

  // A legacy doc written by the old buggy path holds the bare string; reading it now
  // must still yield the string instead of null.
  await store.db.doc(`workspaces/${wid}/tasks/t_legacy`).set({
    ...baseFields, title: 'Legacy string condition', condition: stringCondition,
  });
  assert.equal(taskOut(await ws.getTaskRow('t_legacy')).condition, stringCondition);

  await clearEmulator(store.db);
  await store.close();
});

test('Firestore emulator: null and empty task conditions and patch transitions round-trip', { skip }, async () => {
  const store = await createFirestoreStore({ projectId });
  await store.init();
  await clearEmulator(store.db);
  const wid = `ws_cond_edge_${Date.now().toString(16)}`;
  const now = nowIso();
  await store.createWorkspace({
    id: wid, name: 'Condition edge', slug: `cond-edge-${Date.now().toString(16)}`,
    ownerEmail: `owner-${wid}@example.com`, now,
  });
  const ws = store.forWorkspace(wid);
  await ws.createGoal({
    id: 'g_edge', title: 'Edge', outcome: 'Stays true', status_note: null, next_steps: null,
    state: 'active', owner_agent: null, target_date: null,
    kind: 'standing', condition: 'The deployed build is never more than one month behind.',
    cadence_days: 7, actor: 'api', now,
  });
  const baseFields = {
    outcome: null, acceptance: null, state: 'scheduled', project: null, goal_id: 'g_edge',
    owner_agent: null, next_check_at: now, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'api',
  };
  await ws.createTask({
    id: 't_null', fields: { ...baseFields, title: 'Null condition', condition: null }, actor: 'api', now,
  });
  await ws.createTask({
    id: 't_empty', fields: { ...baseFields, title: 'Empty condition', condition: jsonText('') }, actor: 'api', now,
  });

  const snap = async () => {
    const listed = (await ws.listTasks({})).map((r) => taskOut(r));
    const byGoal = (await ws.listTasksByGoal('g_edge', { mode: 'detail' })).map((r) => taskOut(r));
    return {
      getNull: taskOut(await ws.getTaskRow('t_null')).condition,
      getEmpty: taskOut(await ws.getTaskRow('t_empty')).condition,
      list: Object.fromEntries(listed.map((t) => [t.id, t.condition])),
      byGoal: Object.fromEntries(byGoal.map((t) => [t.id, t.condition])),
      goalCondition: goalOut(await ws.getGoalRow('g_edge')).condition,
    };
  };

  assert.deepEqual(await snap(), {
    getNull: null, getEmpty: '',
    list: { t_null: null, t_empty: '' },
    byGoal: { t_null: null, t_empty: '' },
    goalCondition: 'The deployed build is never more than one month behind.',
  });

  const stringCondition = 'Wait for the deploy window to open';
  const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };
  for (const [expected, condition] of [
    [stringCondition, jsonText(stringCondition)],
    [objectCondition, jsonText(objectCondition)],
    ['', jsonText('')],
    [null, null],
  ]) {
    await ws.patchTask('t_null', { set: { condition }, changedCols: ['condition'], actor: 'api', now });
    assert.deepEqual(await snap(), {
      getNull: expected, getEmpty: '',
      list: { t_null: expected, t_empty: '' },
      byGoal: { t_null: expected, t_empty: '' },
      goalCondition: 'The deployed build is never more than one month behind.',
    });
  }

  await clearEmulator(store.db);
  await store.close();
});
