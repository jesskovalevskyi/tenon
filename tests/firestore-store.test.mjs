import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import {
  createFirestoreStore,
  resolveFirestoreDatabaseId,
  buildFirestoreClientOptions,
  setFirestoreClientFactory,
} from '../lib/store-firestore.mjs';
import { sha256Hex, STATES, GOAL_STATES } from '../lib/core.mjs';
import { handleImportFlow } from '../lib/flows.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  return { fake, store };
}

function taskFields(extra = {}) {
  return {
    title: 'Task',
    outcome: null,
    acceptance: null,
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
    actor: 'api',
    now: new Date().toISOString(),
    ...extra,
  };
}

async function seedWorkspace(store, wid, suffix) {
  await store.createWorkspace({ id: wid, name: `WS ${suffix}`, slug: `ws-${suffix}` });
  const ws = store.forWorkspace(wid);
  const now = new Date().toISOString();
  const goal = await ws.createGoal({
    id: `goal_${suffix}`, title: `Goal ${suffix}`, outcome: 'Outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  const task = await ws.createTask({
    id: `tsk_${suffix}`, fields: taskFields({ title: `Task ${suffix}`, goal_id: goal.id }), actor: 'api', now,
  });
  const item = await ws.createActionItem(task.id, itemFields(`act_${suffix}`, { dedupeKey: 'shared-key', now }));
  return { ws, goal, task, item };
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
  for (const s of GOAL_STATES) {
    assert.equal(summary.counts.goals_by_state[s], goals.filter((g) => g.state === s).length, `goals_by_state ${s}`);
  }
  const openItems = items.filter((i) => i.status === 'open' || i.status === 'deferred');
  assert.equal(summary.counts.open_action_items, openItems.length);
  const queue = await ws.queueRows({});
  assert.equal(summary.queue.length, queue.length);
  assert.equal(summary.counts.queue, queue.length);
  assert.deepEqual(summary.queue.map((e) => e.id).sort(), queue.map((e) => e.id).sort());
  for (const g of goals) {
    const counts = await ws.goalCounts(g.id);
    const entry = summary.goals.find((e) => e.id === g.id);
    assert.ok(entry, `summary goal entry ${g.id}`);
    assert.deepEqual(entry.counts, counts, `goal counts ${g.id}`);
  }
  return summary;
}

test('workspace isolation and per-workspace dedupe locks', async () => {
  const { fake, store } = await setup();
  const a = await seedWorkspace(store, 'ws_a', 'a');
  const b = await seedWorkspace(store, 'ws_b', 'b');
  assert.equal(a.item.status, 201);
  assert.equal(b.item.status, 201);
  assert.equal(a.item.action_item.id, 'act_a');
  assert.equal(b.item.action_item.id, 'act_b');

  // Two workspaces with the same dedupe_key both succeed, each with its own lock document.
  const hash = sha256Hex('shared-key');
  assert.ok(fake.__get(`workspaces/ws_a/action_item_locks/${hash}`));
  assert.ok(fake.__get(`workspaces/ws_b/action_item_locks/${hash}`));
  assert.equal(fake.__get(`workspaces/ws_a/action_item_locks/${hash}`).item_id, 'act_a');
  assert.equal(fake.__get(`workspaces/ws_b/action_item_locks/${hash}`).item_id, 'act_b');
  assert.ok(fake.__get('workspaces/ws_a/task_open_locks/tsk_a'));
  assert.ok(fake.__get('workspaces/ws_b/task_open_locks/tsk_b'));

  // Lists, queue and export are path-scoped.
  assert.deepEqual((await a.ws.listGoals()).map((g) => g.id), ['goal_a', 'goal_misc_ws_a']);
  assert.deepEqual((await b.ws.listGoals()).map((g) => g.id), ['goal_b', 'goal_misc_ws_b']);
  assert.deepEqual((await a.ws.listTasks({})).map((t) => t.id), ['tsk_a']);
  assert.deepEqual((await b.ws.listTasks({})).map((t) => t.id), ['tsk_b']);
  assert.deepEqual((await a.ws.queueRows({})).map((i) => i.id), ['act_a']);
  assert.deepEqual((await b.ws.queueRows({})).map((i) => i.id), ['act_b']);
  assert.deepEqual((await a.ws.exportData()).tasks.map((t) => t.id), ['tsk_a']);
  assert.deepEqual((await b.ws.exportData()).tasks.map((t) => t.id), ['tsk_b']);
  assert.equal(await a.ws.getTaskRow('tsk_b'), null);
  assert.equal(await a.ws.getGoalRow('goal_b'), null);
  assert.equal(await a.ws.getActionItemRow('act_b'), null);

  // Same dedupe_key on the same task dedupes (200); on another task in the same workspace is 409.
  const dup = await a.ws.createActionItem('tsk_a', itemFields('act_a2', { dedupeKey: 'shared-key' }));
  assert.equal(dup.status, 200);
  assert.equal(dup.deduped, true);
  assert.equal(dup.action_item.id, 'act_a');
  const t2 = await a.ws.createTask({ id: 'tsk_a2', fields: taskFields({ title: 'Other', goal_id: 'goal_a' }), actor: 'api', now: new Date().toISOString() });
  await assert.rejects(
    () => a.ws.createActionItem(t2.id, itemFields('act_a3', { dedupeKey: 'shared-key' })),
    (err) => err.status === 409 && err.code === 'dedupe_key_conflict'
  );
});

test('lock documents and answer/create/defer/drop transaction invariants', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_tx', name: 'TX', slug: 'tx' });
  const ws = store.forWorkspace('ws_tx');
  const now = new Date().toISOString();
  await ws.createTask({ id: 't1', fields: taskFields({ title: 'One' }), actor: 'api', now });

  const first = await ws.createActionItem('t1', itemFields('i1', { kind: 'decision', options: JSON.stringify([{ key: 'yes', label: 'Yes' }]) }));
  assert.equal(first.status, 201);
  assert.equal(first.task.state, 'blocked_on_owner');
  assert.ok(fake.__get('workspaces/ws_tx/task_open_locks/t1'));

  // One open/deferred item per task.
  await assert.rejects(
    () => ws.createActionItem('t1', itemFields('i2')),
    (err) => err.status === 409
  );

  // Deferred still occupies the slot and leaves the queue.
  await ws.deferActionItem('i1', { until: new Date(Date.now() + 3600_000).toISOString(), actor: 'owner', now });
  assert.ok(fake.__get('workspaces/ws_tx/task_open_locks/t1'));
  assert.equal((await ws.queueRows({})).length, 0);
  await assert.rejects(() => ws.createActionItem('t1', itemFields('i2')), (err) => err.status === 409);

  // Answer clears the task-open lock and moves the task; second answer is 409.
  const ans = await ws.answerActionItem('i1', {
    answerText: 'option: yes', answerOption: 'yes', note: null, answeredBy: 'owner', now, kind: 'decision',
  });
  assert.equal(ans.action_item.status, 'answered');
  assert.equal(ans.task.state, 'scheduled');
  assert.equal(fake.__get('workspaces/ws_tx/task_open_locks/t1'), undefined);
  await assert.rejects(
    () => ws.answerActionItem('i1', { answerText: 'x', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'decision' }),
    (err) => err.status === 409 && err.code === 'already_answered'
  );

  // Two simultaneous answers: one succeeds, one 409 (serialized transaction in the fake).
  await ws.createTask({ id: 't2', fields: taskFields({ title: 'Two' }), actor: 'api', now });
  await ws.createActionItem('t2', itemFields('i3', { kind: 'info' }));
  const results = await Promise.allSettled([
    ws.answerActionItem('i3', { answerText: 'a', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'info' }),
    ws.answerActionItem('i3', { answerText: 'b', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'info' }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal((await ws.getActionItemRow('i3')).status, 'answered');

  // Drop deletes the task-open lock and the lock can be repaired if stale.
  await ws.createTask({ id: 't3', fields: taskFields({ title: 'Three' }), actor: 'api', now });
  await ws.createActionItem('t3', itemFields('i4'));
  await ws.dropActionItem('i4', { reason: 'not needed', actor: 'owner', now });
  assert.equal(fake.__get('workspaces/ws_tx/task_open_locks/t3'), undefined);
  assert.equal((await ws.getTaskRow('t3')).state, 'dropped');
  // A stale lock pointing at a missing item is repaired by the next create.
  fake.__set('workspaces/ws_tx/task_open_locks/t4', { item_id: 'missing_item', task_id: 't4' });
  await ws.createTask({ id: 't4', fields: taskFields({ title: 'Four' }), actor: 'api', now });
  const repaired = await ws.createActionItem('t4', itemFields('i5'));
  assert.equal(repaired.status, 201);
  assert.equal(fake.__get('workspaces/ws_tx/task_open_locks/t4').item_id, 'i5');
});

test('summary document matches queries after every mutation', async () => {
  const { store } = await setup();
  await store.createWorkspace({ id: 'ws_sum', name: 'SUM', slug: 'sum' });
  const ws = store.forWorkspace('ws_sum');
  const now = new Date().toISOString();
  let summary = await assertSummaryMatches(ws);
  const v0 = summary.version;

  await ws.createGoal({ id: 'g1', title: 'G', outcome: 'O', status_note: null, next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
  summary = await assertSummaryMatches(ws);
  assert.ok(summary.version > v0);

  await ws.createTask({ id: 't1', fields: taskFields({ title: 'T1', goal_id: 'g1', next_check_at: now }), actor: 'api', now });
  summary = await assertSummaryMatches(ws);

  await ws.createActionItem('t1', itemFields('i1', { kind: 'decision', options: JSON.stringify([{ key: 'a', label: 'A' }]), needs_by: new Date(Date.now() - 1000).toISOString() }));
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.counts.by_state.blocked_on_owner, 1);
  assert.equal(summary.counts.open_action_items, 1);
  assert.equal(summary.queue.length, 1);

  await ws.deferActionItem('i1', { until: new Date(Date.now() - 1).toISOString(), actor: 'owner', now });
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.queue.length, 0);
  assert.equal(summary.counts.open_action_items, 1);

  // Expired deferred item reopens into the queue.
  await ws.reopenExpiredDeferred();
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.queue.length, 1);
  assert.equal((await ws.getActionItemRow('i1')).status, 'open');

  await ws.answerActionItem('i1', { answerText: 'option: a', answerOption: 'a', note: null, answeredBy: 'owner', now, kind: 'decision' });
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.counts.open_action_items, 0);
  assert.equal(summary.counts.by_state.scheduled, 1);

  await ws.createTask({ id: 't2', fields: taskFields({ title: 'T2', goal_id: 'g1' }), actor: 'api', now });
  await ws.createActionItem('t2', itemFields('i2'));
  await ws.dropActionItem('i2', { reason: 'nope', actor: 'owner', now });
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.counts.by_state.dropped, 1);

  await ws.createTask({ id: 't3', fields: taskFields({ title: 'T3', state: 'scheduled' }), actor: 'api', now });
  await ws.transitionTask('t3', { target: 'done', actor: 'api', evidence: 'shipped', now });
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.counts.by_state.done, 1);

  await ws.patchGoal('g1', { set: { state: 'paused' }, stateChange: { to: 'paused' }, actor: 'api', now });
  summary = await assertSummaryMatches(ws);
  assert.equal(summary.counts.goals_by_state.paused, 1);
});

test('summary queue is capped at 50 entries', async () => {
  const { store } = await setup();
  await store.createWorkspace({ id: 'ws_cap', name: 'CAP', slug: 'cap' });
  const ws = store.forWorkspace('ws_cap');
  const now = new Date().toISOString();
  for (let i = 0; i < 52; i += 1) {
    const tid = `t${String(i).padStart(2, '0')}`;
    await ws.createTask({ id: tid, fields: taskFields({ title: `Task ${i}` }), actor: 'api', now });
    await ws.createActionItem(tid, itemFields(`i${String(i).padStart(2, '0')}`));
  }
  const summary = await ws.readSummary();
  assert.equal(summary.queue.length, 50);
  assert.equal(summary.queue_overflow, true);
  assert.equal(summary.counts.queue, 52);
  // Overflow path serves the same result as the uncapped query.
  assert.equal((await ws.queueRows({})).length, 52);
  assert.equal(summary.counts.open_action_items, 52);
});

test('last-owner guard and invite claim transaction', async () => {
  const { fake, store } = await setup();
  const created = await store.createWorkspace({
    id: 'ws_inv', name: 'Invite', slug: 'invite', ownerEmail: 'Owner@Example.com',
  });
  assert.ok(created.invite);
  assert.equal(created.invite.email, 'owner@example.com');
  const hash = sha256Hex('owner@example.com');
  assert.ok(fake.__get(`workspaces/ws_inv/invite_locks/${hash}`));

  const pending = await store.listPendingInvitesByEmail('owner@example.com');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, created.invite.id);

  await assert.rejects(
    () => store.claimInvite('ws_inv', created.invite.id, { userId: 'usr_1', email: 'other@example.com' }),
    (err) => err.status === 403
  );
  const claimed = await store.claimInvite('ws_inv', created.invite.id, { userId: 'usr_1', email: 'owner@example.com' });
  assert.equal(claimed.member_created, true);
  assert.equal(fake.__get(`workspaces/ws_inv/invite_locks/${hash}`), undefined);
  const inviteDoc = fake.__get(`workspaces/ws_inv/invites/${created.invite.id}`);
  assert.ok(inviteDoc.accepted_at);
  await assert.rejects(
    () => store.claimInvite('ws_inv', created.invite.id, { userId: 'usr_1', email: 'owner@example.com' }),
    (err) => err.status === 409
  );

  const members = await store.listMembers('ws_inv');
  assert.equal(members.length, 1);
  assert.equal(members[0].role, 'owner');

  // Last owner cannot be demoted or removed.
  await assert.rejects(
    () => store.setMemberRole('ws_inv', 'usr_1', 'member'),
    (err) => err.status === 409 && err.code === 'last_owner'
  );
  await assert.rejects(
    () => store.removeMember('ws_inv', 'usr_1'),
    (err) => err.status === 409 && err.code === 'last_owner'
  );

  // Invite a second owner; once there are two owners, the first can be demoted/removed.
  const inv2 = await store.createInvite('ws_inv', { id: 'inv_2', email: 'second@example.com', role: 'owner', invitedBy: 'usr_1' });
  await store.claimInvite('ws_inv', inv2.id, { userId: 'usr_2', email: 'second@example.com' });
  await store.setMemberRole('ws_inv', 'usr_1', 'member');
  assert.equal((await store.listMembers('ws_inv')).find((m) => m.user_id === 'usr_1').role, 'member');
  await store.removeMember('ws_inv', 'usr_1');

  // Duplicate pending invite is rejected; revoke frees the lock.
  await store.createInvite('ws_inv', { id: 'inv_3', email: 'third@example.com', role: 'member' });
  await assert.rejects(
    () => store.createInvite('ws_inv', { id: 'inv_4', email: 'third@example.com', role: 'member' }),
    (err) => err.status === 409 && err.code === 'invite_exists'
  );
  await store.revokeInvite('ws_inv', 'inv_3');
  assert.equal(fake.__get(`workspaces/ws_inv/invite_locks/${sha256Hex('third@example.com')}`), undefined);
});

test('API keys are workspace-bound and queried by prefix/workspace', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_k', name: 'Keys', slug: 'keys' });
  const key = await store.createApiKey({
    id: 'key_1', workspaceId: 'ws_k', keyHash: sha256Hex('tnn_abcdefgh_secret'), prefix: 'tnn_abcdefgh',
    label: 'agent', createdBy: 'owner@example.com',
  });
  assert.equal(key.workspace_id, 'ws_k');
  assert.ok(fake.__get('api_keys/key_1'));
  assert.equal((await store.findApiKeysByPrefix('tnn_abcdefgh')).length, 1);
  assert.equal((await store.listApiKeys('ws_k')).length, 1);
  assert.equal((await store.listApiKeys('ws_other')).length, 0);
  await assert.rejects(() => store.revokeApiKey('ws_other', 'key_1'), (err) => err.status === 404);
  await store.revokeApiKey('ws_k', 'key_1');
  assert.ok(fake.__get('api_keys/key_1').revoked_at);
});

test('query shapes execute and match firestore.indexes.json', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_q', name: 'Queries', slug: 'queries', ownerEmail: 'owner@example.com' });
  const ws = store.forWorkspace('ws_q');
  const now = new Date().toISOString();
  await ws.createGoal({ id: 'gq', title: 'GQ', outcome: 'O', status_note: null, next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
  await ws.createTask({ id: 'tq', fields: taskFields({ title: 'TQ', goal_id: 'gq', state: 'scheduled' }), actor: 'api', now });
  await ws.createActionItem('tq', itemFields('iq', { dedupeKey: 'qkey', needs_by: new Date(Date.now() + 60_000).toISOString() }));
  await ws.deferActionItem('iq', { until: new Date(Date.now() - 1000).toISOString(), actor: 'owner', now });
  await ws.createTask({ id: 'tq2', fields: taskFields({ title: 'TQ2', state: 'waiting_on_condition', next_check_at: now }), actor: 'api', now });
  await ws.postHeartbeat({ ranAt: now, tasks_checked: 2, transitions: 0, items_created: 0, errors: 0, detail: null, note: null, source: 'test' });
  await store.createApiKey({ id: 'key_q', workspaceId: 'ws_q', keyHash: 'h', prefix: 'tnn_q', label: 'l', createdBy: 'c' });

  fake.__clearQueries();
  await ws.listTasks({ state: 'scheduled' });
  await ws.listTasksByGoal('gq');
  await ws.listTaskEvents({ taskId: 'tq' });
  await ws.listTaskEvents({ type: 'task_created' });
  await ws.listGoalEvents('gq');
  await ws.getLatestHeartbeatRow();
  await store.listApiKeys('ws_q');
  await store.findApiKeysByPrefix('tnn_q');
  await store.listPendingInvitesByEmail('owner@example.com');
  await ws.goalBlockedItems('gq');
  await ws.reopenExpiredDeferred();
  // Owner membership query (role == owner; all owners are read to keep the
  // denormalized owner fields on the workspace document in sync).
  await assert.rejects(() => store.removeMember('ws_q', 'nobody'), (err) => err.status === 404);
  const claimed = await store.claimInvite('ws_q', (await store.listPendingInvitesByEmail('owner@example.com'))[0].id, { userId: 'u1', email: 'owner@example.com' });
  assert.equal(claimed.member_created, true);
  await assert.rejects(() => store.removeMember('ws_q', 'u1'), (err) => err.code === 'last_owner');

  const queries = fake.__queries;
  const has = (pred) => queries.some(pred);
  const filtersOf = (q) => q.filters.map((f) => `${f.field}${f.op}`).sort().join(',');

  assert.ok(has((q) => q.collection === 'workspaces/ws_q/tasks' && filtersOf(q) === 'state=='), 'tasks by state');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/tasks' && filtersOf(q) === 'goal_id=='), 'tasks by goal');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/action_items' && filtersOf(q) === 'goal_id=='), 'items by goal');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/action_items' && filtersOf(q) === 'deferred_until<=,status=='), 'expired deferred');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/task_events' && filtersOf(q) === 'task_id==' && q.orderBy.some((o) => o.field === 'created_at' && o.direction === 'desc')), 'events by task');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/task_events' && filtersOf(q) === 'type==' && q.orderBy.some((o) => o.field === 'created_at' && o.direction === 'desc')), 'events by type');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/goal_events' && filtersOf(q) === 'goal_id==' && q.orderBy.some((o) => o.field === 'created_at' && o.direction === 'desc')), 'goal events');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/heartbeats' && q.orderBy.some((o) => o.field === 'ran_at' && o.direction === 'desc') && q.limit === 1), 'latest heartbeat');
  assert.ok(has((q) => q.collection === 'api_keys' && filtersOf(q) === 'prefix=='), 'key by prefix');
  assert.ok(has((q) => q.collection === 'api_keys' && filtersOf(q) === 'workspace_id==' && q.orderBy.some((o) => o.field === 'created_at' && o.direction === 'desc')), 'keys by workspace');
  assert.ok(has((q) => q.collectionGroup === 'invites' && filtersOf(q) === 'email==,status==' && q.limit === 100), 'pending invites collection group');
  assert.ok(has((q) => q.collection === 'workspaces/ws_q/members' && filtersOf(q) === 'role=='), 'owner membership query');

  const indexes = JSON.parse(fs.readFileSync(path.join(ROOT, 'firestore.indexes.json'), 'utf8'));
  const indexKey = (i) => `${i.collectionGroup}:${i.queryScope}:${i.fields.map((f) => `${f.fieldPath} ${f.order}`).join(',')}`;
  const have = new Set(indexes.indexes.map(indexKey));
  const expected = [
    'tasks:COLLECTION:state ASCENDING,updated_at DESCENDING',
    'tasks:COLLECTION:project ASCENDING,updated_at DESCENDING',
    'tasks:COLLECTION:goal_id ASCENDING,updated_at DESCENDING',
    'tasks:COLLECTION:state ASCENDING,next_check_at ASCENDING',
    'tasks:COLLECTION:owner_user_id ASCENDING,state ASCENDING',
    'action_items:COLLECTION:task_id ASCENDING,created_at DESCENDING',
    'action_items:COLLECTION:task_id ASCENDING,status ASCENDING',
    'action_items:COLLECTION:goal_id ASCENDING,created_at DESCENDING',
    'action_items:COLLECTION:status ASCENDING,deferred_until ASCENDING',
    'action_items:COLLECTION:status ASCENDING,updated_at DESCENDING',
    'action_items:COLLECTION:assignee_user_id ASCENDING,status ASCENDING',
    'task_events:COLLECTION:task_id ASCENDING,created_at DESCENDING',
    'task_events:COLLECTION:type ASCENDING,created_at DESCENDING',
    'task_events:COLLECTION:task_id ASCENDING,type ASCENDING,created_at DESCENDING',
    'goal_events:COLLECTION:goal_id ASCENDING,created_at DESCENDING',
    'api_keys:COLLECTION:workspace_id ASCENDING,created_at DESCENDING',
    'workforce_api_keys:COLLECTION:workspace_id ASCENDING,created_at DESCENDING',
    'workspace_keys:COLLECTION:workspace_id ASCENDING,created_at DESCENDING',
    'workforce_webhook_deliveries:COLLECTION:workspace_id ASCENDING,status ASCENDING',
    'audit_events:COLLECTION:workspace_id ASCENDING,created_at DESCENDING',
    'invites:COLLECTION_GROUP:email ASCENDING,status ASCENDING',
    'members:COLLECTION_GROUP:role ASCENDING',
    'activity_events:COLLECTION:ts ASCENDING,day ASCENDING',
  ];
  assert.equal(indexes.indexes.length, 23);
  assert.equal(indexes.fieldOverrides.length, 5);
  // Public flows read: collectionGroup('flows').where('is_public', '==', true).
  assert.equal(indexes.fieldOverrides[0].collectionGroup, 'flows');
  assert.equal(indexes.fieldOverrides[0].fieldPath, 'is_public');
  assert.equal(indexes.fieldOverrides[0].indexes[0].queryScope, 'COLLECTION_GROUP');
  assert.equal(indexes.fieldOverrides[0].indexes[0].order, 'ASCENDING');
  assert.equal(indexes.fieldOverrides[1].collectionGroup, 'members');
  assert.equal(indexes.fieldOverrides[1].fieldPath, 'user_id');
  assert.equal(indexes.fieldOverrides[1].indexes[0].queryScope, 'COLLECTION_GROUP');
  assert.equal(indexes.fieldOverrides[2].collectionGroup, 'workforce_rate_limits');
  assert.equal(indexes.fieldOverrides[2].ttl, true);
  assert.equal(indexes.fieldOverrides[3].collectionGroup, 'spaces_rate_limits');
  assert.equal(indexes.fieldOverrides[3].ttl, true);
  assert.equal(indexes.fieldOverrides[4].collectionGroup, 'workspace_keys');
  assert.equal(indexes.fieldOverrides[4].fieldPath, 'prefix');
  for (const e of expected) assert.ok(have.has(e), `missing index: ${e}`);
  const firebase = JSON.parse(fs.readFileSync(path.join(ROOT, 'firebase.json'), 'utf8'));
  assert.equal(firebase.firestore.indexes, 'firestore.indexes.json');
  assert.equal(firebase.firestore.rules, 'firestore.rules');
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  assert.match(rules, /allow read, write: if false;/);
});

test('reconcileSummary repairs drift in goal counts and summary', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_rec', name: 'Reconcile', slug: 'reconcile' });
  const ws = store.forWorkspace('ws_rec');
  const now = new Date().toISOString();
  await ws.createGoal({ id: 'gr', title: 'GR', outcome: 'O', status_note: null, next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
  await ws.createTask({ id: 'tr', fields: taskFields({ title: 'TR', goal_id: 'gr', state: 'scheduled' }), actor: 'api', now });
  // Corrupt the summary and goal counts directly.
  const summary = fake.__get('workspaces/ws_rec/state/summary');
  summary.counts.tasks = 99;
  fake.__set('workspaces/ws_rec/state/summary', summary);
  const goal = fake.__get('workspaces/ws_rec/goals/gr');
  goal.counts.tasks_total = 99;
  fake.__set('workspaces/ws_rec/goals/gr', goal);
  const result = await ws.reconcileSummary({ now });
  assert.equal(result.counts.tasks, 1);
  assert.equal((await ws.readSummary()).counts.tasks, 1);
  assert.equal((await ws.goalCounts('gr')).tasks_total, 1);
});

test('changing a task goal moves task and item counts and propagates item.goal_id', async () => {
  const { store } = await setup();
  await store.createWorkspace({ id: 'ws_gm', name: 'GoalMove', slug: 'goalmove' });
  const ws = store.forWorkspace('ws_gm');
  const now = new Date().toISOString();
  await ws.createGoal({ id: 'gA', title: 'A', outcome: 'O', status_note: null, next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
  await ws.createGoal({ id: 'gB', title: 'B', outcome: 'O', status_note: null, next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
  await ws.createTask({ id: 't1', fields: taskFields({ title: 'T1', goal_id: 'gA' }), actor: 'api', now });
  await ws.createActionItem('t1', itemFields('i1'));

  const moved = await ws.patchTask('t1', { set: { goal_id: 'gB' }, changedCols: ['goal_id'], actor: 'api', now });
  assert.equal(moved.goal_id, 'gB');
  assert.equal((await ws.getActionItemRow('i1')).goal_id, 'gB');
  assert.equal((await ws.goalCounts('gA')).items_open, 0);
  assert.equal((await ws.goalCounts('gA')).tasks_total, 0);
  assert.equal((await ws.goalCounts('gB')).items_open, 1);
  assert.equal((await ws.goalCounts('gB')).tasks_total, 1);
  const summary = await ws.readSummary();
  assert.equal(summary.goals.find((g) => g.id === 'gA').counts.items_open, 0);
  assert.equal(summary.goals.find((g) => g.id === 'gB').counts.items_open, 1);
  assert.equal(summary.queue[0].goal_id, 'gB');

  await ws.dropActionItem('i1', { reason: 'no longer needed', actor: 'owner', now });
  const gB = await ws.goalCounts('gB');
  assert.equal(gB.items_open, 0);
  assert.equal(gB.items_dropped, 1);
  assert.equal(gB.closed_items, 1);
});

test('documents mirror workspace_id, use ISO timestamps, and carry spec fields', async () => {
  const { fake, store } = await setup();
  const created = await store.createWorkspace({ id: 'ws_model', name: 'Model', slug: 'model', ownerEmail: 'Owner@Example.com' });
  const ws = store.forWorkspace('ws_model');
  const now = new Date().toISOString();
  await ws.createGoal({ id: 'gm', title: 'GM', outcome: 'O', status_note: null, next_steps: 'explicit', state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
  await ws.createTask({ id: 'tm', fields: taskFields({ title: 'TM', goal_id: 'gm' }), actor: 'api', now });
  await ws.createActionItem('tm', itemFields('im', { options: JSON.stringify([{ key: 'a', label: 'A' }]), links: JSON.stringify(['https://example.com']) }));

  for (const path of ['workspaces/ws_model/goals/gm', 'workspaces/ws_model/tasks/tm', 'workspaces/ws_model/action_items/im']) {
    const doc = fake.__get(path);
    assert.equal(doc.workspace_id, 'ws_model', `${path} workspace_id`);
    assert.equal(typeof doc.created_at, 'string', `${path} created_at is ISO string`);
  }
  assert.equal(fake.__get('workspaces/ws_model/action_items/im').goal_id, 'gm');
  const invite = fake.__get(`workspaces/ws_model/invites/${created.invite.id}`);
  assert.equal(invite.status, 'pending');
  await store.claimInvite('ws_model', created.invite.id, { userId: 'usr_m', email: 'owner@example.com' });
  assert.equal(fake.__get(`workspaces/ws_model/invites/${created.invite.id}`).status, 'accepted');
  const member = fake.__get('workspaces/ws_model/members/usr_m');
  assert.equal(member.user_id, 'usr_m');
  assert.equal(member.workspace_id, 'ws_model');
  assert.equal(typeof member.created_at, 'string');

  const summary = fake.__get('workspaces/ws_model/state/summary');
  assert.equal(typeof summary.counts.tasks, 'number');
  assert.equal(summary.counts.tasks_total, undefined);
  assert.equal(summary.counts.goals, 2);
  assert.equal(summary.queue_overflow, false);
  assert.equal(summary.goals_overflow, false);
  const gmEntry = summary.goals.find((g) => g.id === 'gm');
  assert.equal(gmEntry.next_steps, 'explicit');
  assert.equal(typeof gmEntry.created_at, 'string');
  assert.equal(summary.queue[0].goal_id, 'gm');
  assert.ok(Array.isArray(summary.queue[0].options));
  assert.ok(Array.isArray(summary.queue[0].links));
  assert.equal(typeof summary.queue[0].created_at, 'string');
});

test('goals overflow flag and summary goal cap', async () => {
  const { store } = await setup();
  await store.createWorkspace({ id: 'ws_gcap', name: 'GCap', slug: 'gcap' });
  const ws = store.forWorkspace('ws_gcap');
  const now = new Date().toISOString();
  for (let i = 0; i < 101; i += 1) {
    await ws.createGoal({
      id: `g${String(i).padStart(3, '0')}`, title: `Goal ${i}`, outcome: 'O', status_note: null,
      next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
    });
  }
  const summary = await ws.readSummary();
  assert.equal(summary.goals.length, 100);
  assert.equal(summary.goals_overflow, true);
  assert.equal(summary.counts.goals, 102);
  const goals = await ws.listGoalsSummary();
  assert.equal(goals.length, 102);
  assert.equal(goals[0].counts.tasks_total, 0);
});

test('goals summary blocked arrays use overflow query when queue cap is hit', async () => {
  const { store } = await setup();
  await store.createWorkspace({ id: 'ws_qov', name: 'QOverflow', slug: 'qov' });
  const ws = store.forWorkspace('ws_qov');
  const now = new Date().toISOString();
  await ws.createGoal({
    id: 'g_ov', title: 'Goal overflow', outcome: 'O', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  for (let n = 0; n < 55; n += 1) {
    const tid = `tsk_ov_${n}`;
    await ws.createTask({
      id: tid,
      fields: taskFields({ title: `Task ${n}`, goal_id: 'g_ov' }),
      actor: 'api', now,
    });
    await ws.createActionItem(tid, itemFields(`act_ov_${n}`, {
      dedupeKey: `dk-ov-${n}`,
      needs_by: new Date(Date.now() + (60 - n) * 60000).toISOString(),
      now,
    }));
  }
  const summary = await ws.readSummary();
  assert.equal(summary.queue_overflow, true);
  assert.equal(summary.queue.length, 50);
  assert.equal(summary.counts.queue, 55);
  const goals = await ws.listGoalsSummary();
  const fresh = await ws.goalBlockedItems('g_ov');
  assert.equal(goals.length, 2);
  const ovGoal = goals.find((g) => g.id === 'g_ov');
  assert.equal(ovGoal.blocked.length, 55);
  assert.equal(fresh.length, 55);
  assert.deepEqual(ovGoal.blocked.map((i) => i.id), fresh.map((i) => i.id));
});

test('heartbeat only advances, reopens deferred before writing, and reads do not reopen', async () => {
  const { store } = await setup();
  await store.createWorkspace({ id: 'ws_hb', name: 'HB', slug: 'hb' });
  const ws = store.forWorkspace('ws_hb');
  const now = new Date().toISOString();
  const newer = '2026-12-21T12:00:00.000Z';
  const older = '2026-12-21T11:00:00.000Z';
  await ws.postHeartbeat({ ranAt: newer, tasks_checked: 0, transitions: 0, items_created: 0, errors: 0, detail: null, note: 'new', source: 'test' });
  await ws.postHeartbeat({ ranAt: older, tasks_checked: 0, transitions: 0, items_created: 0, errors: 0, detail: null, note: 'old', source: 'test' });
  assert.equal((await ws.readSummary()).heartbeat.ran_at, newer);

  await ws.createTask({ id: 'th', fields: taskFields({ title: 'TH' }), actor: 'api', now });
  await ws.createActionItem('th', itemFields('ih'));
  await ws.deferActionItem('ih', { until: new Date(Date.now() - 1000).toISOString(), actor: 'owner', now });
  // Read does not write/reopen.
  assert.equal((await ws.queueRows({})).length, 0);
  assert.equal((await ws.getActionItemRow('ih')).status, 'deferred');
  await ws.postHeartbeat({ ranAt: '2026-12-21T12:05:00.000Z', tasks_checked: 1, transitions: 0, items_created: 0, errors: 0, detail: null, note: null, source: 'test' });
  assert.equal((await ws.getActionItemRow('ih')).status, 'open');
  assert.equal((await ws.queueRows({})).length, 1);
});

test('answer only deletes the task-open lock when it points at this item', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_lk', name: 'Lock', slug: 'lock' });
  const ws = store.forWorkspace('ws_lk');
  const now = new Date().toISOString();
  await ws.createTask({ id: 'tl', fields: taskFields({ title: 'TL' }), actor: 'api', now });
  await ws.createActionItem('tl', itemFields('il'));
  fake.__set('workspaces/ws_lk/task_open_locks/tl', { item_id: 'other_item', task_id: 'tl' });
  await ws.answerActionItem('il', { answerText: 'ok', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'info' });
  assert.equal(fake.__get('workspaces/ws_lk/task_open_locks/tl').item_id, 'other_item');
});

test('direct adapter calls with omitted optional fields coerce undefined to null', async () => {
  const { fake, store } = await setup();
  await store.createWorkspace({ id: 'ws_undef', name: 'Undef', slug: 'undef' });
  const ws = store.forWorkspace('ws_undef');
  const now = new Date().toISOString();
  await ws.createTask({ id: 't1', fields: taskFields({ title: 'Undef' }), actor: 'api', now });

  // Omitted reason/evidence must land as null in event data, never undefined.
  await ws.transitionTask('t1', { target: 'waiting_on_condition', actor: 'api', now });
  let events = await ws.listTaskEvents({ taskId: 't1', limit: 50 });
  const transitioned = events.find((e) => e.type === 'task_transitioned');
  const transitionData = JSON.parse(transitioned.data);
  assert.equal(transitionData.reason, null);
  assert.equal(transitionData.evidence, null);

  // Explicit dedupeKey: undefined must not leak into item docs or event data.
  const created = await ws.createActionItem('t1', itemFields('a1', { dedupeKey: undefined }));
  assert.equal(created.status, 201);
  assert.equal(created.action_item.dedupe_key, null);
  assert.equal(fake.__get('workspaces/ws_undef/action_items/a1').dedupe_key, null);
  events = await ws.listTaskEvents({ taskId: 't1', limit: 50 });
  const createdEvent = events.find((e) => e.type === 'action_item_created');
  assert.equal(JSON.parse(createdEvent.data).dedupe_key, null);

  // Omitted drop reason is also normalized in docs and events.
  await ws.dropActionItem('a1', { actor: 'owner', now });
  assert.equal(fake.__get('workspaces/ws_undef/action_items/a1').drop_reason, null);
  events = await ws.listTaskEvents({ taskId: 't1', limit: 50 });
  const droppedEvent = events.find((e) => e.type === 'action_item_dropped');
  assert.equal(JSON.parse(droppedEvent.data).reason, null);
});

test('TENON_FIRESTORE_DATABASE selects a named database and defaults to (default)', () => {
  assert.equal(resolveFirestoreDatabaseId({ TENON_FIRESTORE_DATABASE: 'tenon-dev' }), 'tenon-dev');
  assert.equal(resolveFirestoreDatabaseId({ TENON_FIRESTORE_DATABASE: '  tenon-dev  ' }), 'tenon-dev');
  assert.equal(resolveFirestoreDatabaseId({ TENON_FIRESTORE_DATABASE: '' }), '(default)');
  assert.equal(resolveFirestoreDatabaseId({ TENON_FIRESTORE_DATABASE: '   ' }), '(default)');
  assert.equal(resolveFirestoreDatabaseId({}), '(default)');

  assert.deepEqual(
    buildFirestoreClientOptions({ projectId: 'example-project', databaseId: 'tenon-dev' }),
    { projectId: 'example-project', databaseId: 'tenon-dev' }
  );
  assert.deepEqual(
    buildFirestoreClientOptions({ projectId: 'p', databaseId: '(default)' }),
    { projectId: 'p', databaseId: '(default)' }
  );
});

test('store construction forwards the named database (or default) to the Firestore client', async () => {
  const previous = process.env.TENON_FIRESTORE_DATABASE;
  const seen = [];
  setFirestoreClientFactory(async (opts) => {
    seen.push(opts);
    return new FakeFirestore();
  });
  try {
    process.env.TENON_FIRESTORE_DATABASE = 'tenon-dev';
    await createFirestoreStore({ projectId: 'tenon-project' });
    delete process.env.TENON_FIRESTORE_DATABASE;
    await createFirestoreStore({ projectId: 'tenon-project' });
  } finally {
    setFirestoreClientFactory(null);
    if (previous === undefined) delete process.env.TENON_FIRESTORE_DATABASE;
    else process.env.TENON_FIRESTORE_DATABASE = previous;
  }

  assert.deepEqual(seen, [
    { projectId: 'tenon-project', databaseId: 'tenon-dev' },
    { projectId: 'tenon-project', databaseId: '(default)' },
  ]);
});

test('getPublicFlowById: Firestore store resolves the workspace accessor and returns only public flows', async () => {
  const { store } = await setup();
  const now = new Date().toISOString();
  await store.createWorkspace({ id: 'ws_pub', name: 'Public Workspace', slug: 'pubws', createdBy: 'test', now });
  const ws = store.forWorkspace('ws_pub');
  const definition = {
    steps: [{ id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'hi', timeout_hours: 1 }],
    edges: [],
  };
  await ws.createFlow({
    id: 'flw_public', name: 'Public flow', goal_id: null, runner_agent: 'jess',
    definition, is_public: true, published_at: now, now,
  });
  await ws.createFlow({
    id: 'flw_private', name: 'Private flow', goal_id: null, runner_agent: 'jess',
    definition, now,
  });

  // Regression: this path used a bare forWorkspace(wid) that only exists in the SQLite
  // store, so prod Firestore threw ReferenceError on every public flow read.
  const found = await store.getPublicFlowById('flw_public');
  assert.ok(found, 'public flow is found');
  assert.equal(found.flow.id, 'flw_public');
  assert.equal(found.flow.is_public, true);
  assert.equal(found.workspace.id, 'ws_pub');
  assert.equal(found.workspace.slug, 'pubws');

  assert.equal(await store.getPublicFlowById('flw_private'), null, 'private flow is not exposed');
  assert.equal(await store.getPublicFlowById('flw_missing'), null);
});

test('handleImportFlow: imports a public flow through the Firestore store (public read + copy)', async () => {
  const { store } = await setup();
  const now = new Date().toISOString();
  await store.createWorkspace({ id: 'ws_src', name: 'Source', slug: 'src', createdBy: 'test', now });
  await store.createWorkspace({ id: 'ws_dst', name: 'Target', slug: 'dst', createdBy: 'test', now });
  const src = store.forWorkspace('ws_src');
  const dst = store.forWorkspace('ws_dst');
  const definition = {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'hi', timeout_hours: 1 },
      { id: 'stp_u', kind: 'user', name: 'Send to user' },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_u' }],
    start_step_id: 'stp_a',
  };
  await src.createFlow({
    id: 'flw_pub_src', name: 'Public source', goal_id: null, runner_agent: 'jess',
    definition, metadata: { team: 'x' }, is_public: true, published_at: now, now,
  });
  await dst.createGoal({
    id: 'goal_dst', title: 'G', outcome: 'O', status_note: null, next_steps: null,
    state: 'active', owner_agent: null, target_date: null, actor: 'api', now,
  });
  const result = await handleImportFlow(dst, {
    public_flow_id: 'flw_pub_src', workspace_id: 'ws_dst', goal_id: 'goal_dst',
  }, {
    workspace: { id: 'ws_dst', name: 'Target', slug: 'dst' },
    callerRole: 'owner', importer: 'owner@example.com', store, idempotencyKey: 'idem-fs-1',
  });
  assert.equal(result.status, 201);
  const copy = result.payload.flow;
  assert.equal(copy.name, 'Public source');
  assert.equal(copy.is_public, false);
  assert.equal(copy.goal_id, 'goal_dst');
  assert.equal(copy.version, 1);
  assert.deepEqual(copy.metadata, { team: 'x' });
  assert.deepEqual(copy.definition.steps.map((x) => x.id), ['stp_a', 'stp_u']);
  assert.equal(copy.definition.start_step_id, 'stp_a');
});
