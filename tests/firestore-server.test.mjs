import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { FakeFirestore } from './helpers/fake-firestore.mjs';

const fake = new FakeFirestore();
process.env.TENON_STORE = 'firestore';
process.env.TENON_FIRESTORE_PROJECT = 'tenon-test';
process.env.TENON_DEFAULT_WORKSPACE = 'ws_default';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { setFirestoreClientFactory } = await import('../lib/store-firestore.mjs');
setFirestoreClientFactory(async () => fake);
const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}

async function api(method, pathname, body, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

test('server runs on TENON_STORE=firestore: CRUD, queue, answer, export, workspace header', async () => {
  const health0 = await api('GET', '/health');
  assert.equal(health0.status, 200);
  assert.equal(health0.json.ok, true);

  const goalRes = await api('POST', '/api/goals', { title: uniq('Goal'), outcome: 'Ship it' });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;

  const taskRes = await api('POST', '/api/tasks', {
    title: uniq('Task'), goal_id: goal.id, next_check_at: new Date().toISOString(),
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const task = taskRes.json.task;

  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: 'Pick a path', question: 'Which path?', options: ['fast', 'slow'],
    dedupe_key: uniq('dk'), needs_by: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  assert.equal(itemRes.json.task.state, 'blocked_on_owner');
  const item = itemRes.json.action_item;

  const queue = await api('GET', '/api/queue');
  assert.equal(queue.status, 200);
  assert.equal(queue.json.items.length, 1);
  assert.equal(queue.json.items[0].id, item.id);
  assert.equal(queue.json.items[0].options[0].key, 'fast');

  const ans = await api('POST', `/api/action-items/${item.id}/answer`, { option: 'fast' });
  assert.equal(ans.status, 200, ans.text);
  assert.equal(ans.json.action_item.status, 'answered');
  assert.equal(ans.json.task.state, 'scheduled');

  const health = await api('GET', '/health');
  assert.equal(health.json.counts.tasks, 1);
  assert.equal(health.json.counts.by_state.scheduled, 1);
  assert.equal(health.json.counts.open_action_items, 0);

  const exp = await api('GET', '/api/export');
  assert.equal(exp.status, 200);
  assert.deepEqual(exp.json.workspace, { id: 'ws_default', name: 'Default', slug: 'default' });
  assert.equal(exp.json.tasks.length, 1);
  assert.equal(exp.json.action_items.length, 1);

  // HTML home and goal pages render from the Firestore-backed store.
  const home = await api('GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.text, /Goal/);
  const goalPage = await api('GET', `/goals/${goal.id}`);
  assert.equal(goalPage.status, 200);
  assert.match(goalPage.text, /Ship it/);

  // Workspace selection via X-Tenon-Workspace (auth-off mode) is isolated.
  await store.createWorkspace({ id: 'ws_two', name: 'Two', slug: 'two' });
  const otherTask = await api('POST', '/api/tasks', { title: uniq('Two task') }, { 'x-tenon-workspace': 'two' });
  assert.equal(otherTask.status, 201, otherTask.text);
  const defaultTasks = await api('GET', '/api/tasks');
  assert.equal(defaultTasks.json.tasks.length, 1);
  const twoTasks = await api('GET', '/api/tasks', undefined, { 'x-tenon-workspace': 'two' });
  assert.equal(twoTasks.json.tasks.length, 1);
  assert.equal(twoTasks.json.tasks[0].id, otherTask.json.task.id);
  const missing = await api('GET', '/api/tasks', undefined, { 'x-tenon-workspace': 'nope' });
  assert.equal(missing.status, 404);

  // Same dedupe_key can be used in both workspaces.
  const tA = await api('POST', '/api/tasks', { title: uniq('A') });
  const tB = await api('POST', '/api/tasks', { title: uniq('B') }, { 'x-tenon-workspace': 'two' });
  const dk = uniq('shared');
  const iA = await api('POST', `/api/tasks/${tA.json.task.id}/action-items`, { headline: 'A', question: 'Q?', dedupe_key: dk });
  const iB = await api('POST', `/api/tasks/${tB.json.task.id}/action-items`, { headline: 'B', question: 'Q?', dedupe_key: dk }, { 'x-tenon-workspace': 'two' });
  assert.equal(iA.status, 201, iA.text);
  assert.equal(iB.status, 201, iB.text);
});

test('queue, goals, and health GET read only state/summary', async () => {
  // Ensure the default workspace has a goal/task/item and a heartbeat.
  const goalRes = await api('POST', '/api/goals', { title: uniq('ReadGoal'), outcome: 'O' });
  const taskRes = await api('POST', '/api/tasks', { title: uniq('ReadTask'), goal_id: goalRes.json.goal.id });
  await api('POST', `/api/tasks/${taskRes.json.task.id}/action-items`, {
    headline: 'Read item', question: 'Q?', options: ['a', 'b'],
  });
  await api('POST', '/api/heartbeat', { tasks_checked: 1, transitions: 0, items_created: 0, errors: 0 });

  for (const pathname of ['/api/queue', '/health']) {
    fake.__clearReads();
    const res = await api('GET', pathname);
    assert.equal(res.status, 200, pathname);
    const reads = fake.__reads.map((r) => (r.kind === 'doc' ? r.path : `QUERY:${r.collection}`));
    assert.deepEqual(reads, ['workspaces/ws_default/state/summary'], `${pathname} reads: ${reads.join(', ')}`);
  }
  // /api/goals also reads task rows once to compute counts.tasks_unowned live
  // (contract §4.8: former-member owners count without a write).
  fake.__clearReads();
  const goalsRes = await api('GET', '/api/goals');
  assert.equal(goalsRes.status, 200);
  const goalReads = fake.__reads.map((r) => (r.kind === 'doc' ? r.path : `QUERY:${r.collection}`));
  assert.deepEqual(goalReads, [
    'workspaces/ws_default/state/summary',
    'QUERY:workspaces/ws_default/tasks',
  ]);
  for (const goal of goalsRes.json.goals) {
    assert.equal(typeof goal.counts.tasks_unowned, 'number');
  }
});

test('GET does not reopen expired deferred items or bump summary version', async () => {
  const taskRes = await api('POST', '/api/tasks', { title: uniq('DeferTask') });
  const itemRes = await api('POST', `/api/tasks/${taskRes.json.task.id}/action-items`, {
    headline: 'Defer me', question: 'Q?', options: ['a'],
  });
  const item = itemRes.json.action_item;
  const defer = await api('POST', `/api/action-items/${item.id}/defer`, { until: new Date(Date.now() - 1000).toISOString() });
  assert.equal(defer.status, 200, defer.text);
  const before = fake.__get('workspaces/ws_default/state/summary').version;
  const queue = await api('GET', '/api/queue');
  assert.equal(queue.status, 200);
  const after = fake.__get('workspaces/ws_default/state/summary').version;
  assert.equal(after, before);
  assert.equal(fake.__get(`workspaces/ws_default/action_items/${item.id}`).status, 'deferred');
  const hb = await api('POST', '/api/heartbeat', { tasks_checked: 1, transitions: 0, items_created: 0, errors: 0 });
  assert.equal(hb.status, 201);
  assert.equal(fake.__get(`workspaces/ws_default/action_items/${item.id}`).status, 'open');
});

test('workspace_id in PATCH body is rejected with 400', async () => {
  const goalRes = await api('POST', '/api/goals', { title: uniq('WsGoal'), outcome: 'O' });
  const taskRes = await api('POST', '/api/tasks', { title: uniq('WsTask'), goal_id: goalRes.json.goal.id });
  const patchTask = await api('PATCH', `/api/tasks/${taskRes.json.task.id}`, {
    title: 'changed', workspace_id: 'ws_other',
  });
  assert.equal(patchTask.status, 400);
  const patchGoal = await api('PATCH', `/api/goals/${goalRes.json.goal.id}`, {
    title: 'changed', workspace_id: 'ws_other',
  });
  assert.equal(patchGoal.status, 400);
});

test('action-item mutation responses include subtasks rollup for parent tasks', async () => {
  const goalRes = await api('POST', '/api/goals', { title: uniq('AiRollupGoal'), outcome: 'O' });
  assert.equal(goalRes.status, 201, goalRes.text);
  const parentRes = await api('POST', '/api/tasks', {
    title: uniq('AiRollupParent'),
    goal_id: goalRes.json.goal.id,
    next_check_at: new Date(Date.now() + 86400_000).toISOString(),
  });
  assert.equal(parentRes.status, 201, parentRes.text);
  const parent = parentRes.json.task;
  const childRes = await api('POST', '/api/tasks', {
    title: uniq('AiRollupChild'),
    parent_id: parent.id,
    next_check_at: new Date(Date.now() + 86400_000).toISOString(),
  });
  assert.equal(childRes.status, 201, childRes.text);

  const openRollup = {
    total: 1, done: 0, dropped: 0, in_progress: 1, blocked_on_owner: 0, all_closed: false,
  };
  const detail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.task.subtasks, openRollup);

  let r = await api('POST', `/api/tasks/${parent.id}/action-items`, {
    kind: 'info', headline: uniq('AiHeadline'), question: 'What now?',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.task.state, 'blocked_on_owner');
  assert.deepEqual(r.json.task.subtasks, openRollup);
  const item = r.json.action_item;

  r = await api('POST', `/api/action-items/${item.id}/answer`, { answer: 'answered' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.state, 'scheduled');
  assert.deepEqual(r.json.task.subtasks, openRollup);

  r = await api('POST', `/api/tasks/${parent.id}/action-items`, {
    kind: 'info', headline: uniq('AiHeadline'), question: 'Drop me?',
  });
  assert.equal(r.status, 201, r.text);
  const item2 = r.json.action_item;
  r = await api('POST', `/api/action-items/${item2.id}/drop`, { reason: 'not needed' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.state, 'dropped');
  assert.deepEqual(r.json.task.subtasks, {
    total: 1, done: 0, dropped: 1, in_progress: 0, blocked_on_owner: 0, all_closed: true,
  });
});

test('PATCH and transition responses include subtasks rollup for parent tasks', async () => {
  const goalRes = await api('POST', '/api/goals', { title: uniq('RollupGoal'), outcome: 'O' });
  assert.equal(goalRes.status, 201, goalRes.text);
  const parentRes = await api('POST', '/api/tasks', {
    title: uniq('RollupParent'),
    goal_id: goalRes.json.goal.id,
    next_check_at: new Date(Date.now() + 86400_000).toISOString(),
  });
  assert.equal(parentRes.status, 201, parentRes.text);
  const parent = parentRes.json.task;
  const childRes = await api('POST', '/api/tasks', {
    title: uniq('RollupChild'),
    parent_id: parent.id,
    next_check_at: new Date(Date.now() + 86400_000).toISOString(),
  });
  assert.equal(childRes.status, 201, childRes.text);

  const expected = {
    total: 1, done: 0, dropped: 0, in_progress: 1, blocked_on_owner: 0, all_closed: false,
  };
  const detail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.task.subtasks, expected);

  const patch = await api('PATCH', `/api/tasks/${parent.id}`, { title: uniq('RollupParentRenamed') });
  assert.equal(patch.status, 200, patch.text);
  assert.deepEqual(patch.json.task.subtasks, expected);

  const trans = await api('POST', `/api/tasks/${parent.id}/transition`, {
    state: 'waiting_on_condition', reason: 'rollup shape',
  });
  assert.equal(trans.status, 200, trans.text);
  assert.deepEqual(trans.json.task.subtasks, expected);
});

test('Firestore server: Misc goal and one-call POST /api/action-items', async () => {
  const goals = await api('GET', '/api/goals');
  assert.equal(goals.status, 200, goals.text);
  const miscGoals = goals.json.goals.filter((g) => g.is_misc);
  assert.equal(miscGoals.length, 1);
  const misc = miscGoals[0];
  assert.equal(misc.id, 'goal_misc_ws_default');
  assert.equal(misc.title, 'Misc');

  const real = await api('POST', '/api/goals', { title: uniq('MiscFsReal'), outcome: 'O' });
  assert.equal(real.status, 201, real.text);

  const missing = await api('POST', '/api/action-items', { headline: 'H', question: 'Q?' });
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.code, 'goal_id_required');
  const wrong = await api('POST', '/api/action-items', {
    goal_id: real.json.goal.id, headline: 'H', question: 'Q?',
  });
  assert.equal(wrong.status, 400, wrong.text);
  assert.equal(wrong.json.code, 'use_task_action_items');

  const dk = uniq('fs-misc-dk');
  const created = await api('POST', '/api/action-items', {
    goal_id: misc.id,
    kind: 'decision',
    headline: 'Approve the launch tweet',
    question: 'Post this?',
    options: ['Post it', 'Revise'],
    recommendation: 'Post it',
    needs_by: new Date(Date.now() + 3600_000).toISOString(),
    if_missed: 'Hold',
    dedupe_key: dk,
    source: 'my-agent',
    task_title: 'Post the launch tweet',
    acceptance: 'Tweet posted or revision applied',
    project: 'launch',
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.json.goal, { id: misc.id, title: 'Misc', is_misc: true });
  assert.equal(created.json.task.state, 'blocked_on_owner');
  assert.equal(created.json.task.goal_id, misc.id);
  assert.equal(created.json.task.owner_agent, 'my-agent');
  assert.equal(created.json.task.project, 'launch');
  assert.equal(created.json.action_item.status, 'open');
  assert.equal(created.json.action_item.task_id, created.json.task.id);

  const repeat = await api('POST', '/api/action-items', {
    goal_id: misc.id, headline: 'Duplicate', question: 'Again?', dedupe_key: dk,
  });
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(repeat.json.deduped, true);
  assert.equal(repeat.json.action_item.id, created.json.action_item.id);
  assert.equal(repeat.json.task.id, created.json.task.id);

  const queue = await api('GET', '/api/queue');
  assert.ok(queue.json.items.some((i) => i.id === created.json.action_item.id));
  const detail = await api('GET', `/api/goals/${misc.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.goal.is_misc, true);
  assert.ok(detail.json.tasks.some((t) => t.id === created.json.task.id));
});

test('Firestore: string and object task conditions round-trip on get_task, list_tasks and get_goal', async () => {
  const standingRes = await api('POST', '/api/goals', {
    title: uniq('ConditionGoal'),
    outcome: 'Conditions survive Firestore',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind.',
    cadence_days: 7,
  });
  assert.equal(standingRes.status, 201, standingRes.text);
  const goal = standingRes.json.goal;
  assert.equal(goal.condition, 'The deployed build is never more than one month behind.');

  const stringCondition = 'Wait for the deploy window to open';
  const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };
  const stringRes = await api('POST', '/api/tasks', {
    title: uniq('StringCondition'), goal_id: goal.id,
    state: 'waiting_on_condition', condition: stringCondition,
    timeout_at: new Date(Date.now() + 3600_000).toISOString(),
    next_check_at: new Date().toISOString(),
  });
  assert.equal(stringRes.status, 201, stringRes.text);
  assert.equal(stringRes.json.task.condition, stringCondition);
  const objectRes = await api('POST', '/api/tasks', {
    title: uniq('ObjectCondition'), goal_id: goal.id,
    state: 'waiting_on_condition', condition: objectCondition,
    timeout_at: new Date(Date.now() + 3600_000).toISOString(),
    next_check_at: new Date().toISOString(),
  });
  assert.equal(objectRes.status, 201, objectRes.text);
  assert.deepEqual(objectRes.json.task.condition, objectCondition);

  for (const [id, expected] of [[stringRes.json.task.id, stringCondition], [objectRes.json.task.id, objectCondition]]) {
    const detail = await api('GET', `/api/tasks/${id}`);
    assert.equal(detail.status, 200, detail.text);
    assert.deepEqual(detail.json.task.condition, expected);
  }

  const list = await api('GET', '/api/tasks');
  assert.equal(list.status, 200, list.text);
  const byId = Object.fromEntries(list.json.tasks.map((t) => [t.id, t.condition]));
  assert.equal(byId[stringRes.json.task.id], stringCondition);
  assert.deepEqual(byId[objectRes.json.task.id], objectCondition);

  const goalDetail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(goalDetail.status, 200, goalDetail.text);
  assert.equal(goalDetail.json.goal.condition, 'The deployed build is never more than one month behind.');
  const goalTasks = Object.fromEntries(goalDetail.json.tasks.map((t) => [t.id, t.condition]));
  assert.equal(goalTasks[stringRes.json.task.id], stringCondition);
  assert.deepEqual(goalTasks[objectRes.json.task.id], objectCondition);
});

test('Firestore: null and empty conditions and PATCH round-trip on get_task, list_tasks and get_goal', async () => {
  const goalRes = await api('POST', '/api/goals', {
    title: uniq('ConditionEdgeGoal'),
    outcome: 'Null and empty conditions survive Firestore',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind.',
    cadence_days: 7,
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;

  const nullRes = await api('POST', '/api/tasks', {
    title: uniq('NullCondition'), goal_id: goal.id, condition: null,
    next_check_at: new Date().toISOString(),
  });
  assert.equal(nullRes.status, 201, nullRes.text);
  assert.equal(nullRes.json.task.condition, null);
  const emptyRes = await api('POST', '/api/tasks', {
    title: uniq('EmptyCondition'), goal_id: goal.id, condition: '',
    next_check_at: new Date().toISOString(),
  });
  assert.equal(emptyRes.status, 201, emptyRes.text);
  assert.equal(emptyRes.json.task.condition, '');

  const snap = async () => {
    const detail = await api('GET', `/api/tasks/${nullRes.json.task.id}`);
    assert.equal(detail.status, 200, detail.text);
    const list = await api('GET', '/api/tasks');
    assert.equal(list.status, 200, list.text);
    const goalDetail = await api('GET', `/api/goals/${goal.id}`);
    assert.equal(goalDetail.status, 200, goalDetail.text);
    const listById = Object.fromEntries(list.json.tasks.map((t) => [t.id, t.condition]));
    const goalById = Object.fromEntries(goalDetail.json.tasks.map((t) => [t.id, t.condition]));
    return {
      get: detail.json.task.condition,
      list: listById[nullRes.json.task.id],
      goal: goalById[nullRes.json.task.id],
      listEmpty: listById[emptyRes.json.task.id],
      goalEmpty: goalById[emptyRes.json.task.id],
      goalCondition: goalDetail.json.goal.condition,
    };
  };

  assert.deepEqual(await snap(), {
    get: null, list: null, goal: null, listEmpty: '', goalEmpty: '',
    goalCondition: 'The deployed build is never more than one month behind.',
  });

  const stringCondition = 'Wait for the deploy window to open';
  const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };
  for (const [expected, patch] of [
    [stringCondition, { condition: stringCondition }],
    [objectCondition, { condition: objectCondition }],
    ['', { condition: '' }],
    [null, { condition: null }],
  ]) {
    const res = await api('PATCH', `/api/tasks/${nullRes.json.task.id}`, patch);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.task.condition, expected);
    assert.deepEqual(await snap(), {
      get: expected, list: expected, goal: expected, listEmpty: '', goalEmpty: '',
      goalCondition: 'The deployed build is never more than one month behind.',
    });
  }
});
