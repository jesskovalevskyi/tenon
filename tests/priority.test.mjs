// Priority field on goals and tasks: default, validation, PATCH, legacy SQLite
// migration, list sorting, unchanged queue order, and MCP exposure.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { goalOut, taskOut } from '../lib/core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-priority-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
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
  let res;
  try {
    res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  } catch (err) {
    if (err?.cause?.code !== 'ECONNRESET') throw err;
    res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

function rpc(id, method, params = {}) {
  return api('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, {
    accept: 'application/json, text/event-stream',
  });
}

function callTool(id, name, args = {}) {
  return rpc(id, 'tools/call', { name, arguments: args });
}

function payloadOf(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

test('priority defaults to medium, validates, and can be patched', async () => {
  const goalRes = await api('POST', '/api/goals', { title: uniq('Priority goal'), outcome: 'Outcome' });
  assert.equal(goalRes.status, 201, goalRes.text);
  assert.equal(goalRes.json.goal.priority, 'medium');
  const goalId = goalRes.json.goal.id;

  const goalDetail = await api('GET', `/api/goals/${goalId}`);
  assert.equal(goalDetail.status, 200, goalDetail.text);
  assert.equal(goalDetail.json.goal.priority, 'medium');

  const goalHigh = await api('POST', '/api/goals', {
    title: uniq('High goal'), outcome: 'Outcome', priority: 'high',
  });
  assert.equal(goalHigh.status, 201, goalHigh.text);
  assert.equal(goalHigh.json.goal.priority, 'high');

  for (const bad of ['urgent', 'HIGH', '', null, 1]) {
    const badGoal = await api('POST', '/api/goals', {
      title: uniq('Bad goal'), outcome: 'Outcome', priority: bad,
    });
    assert.equal(badGoal.status, 400, `POST goal priority=${JSON.stringify(bad)}: ${badGoal.text}`);
    const badTask = await api('POST', '/api/tasks', {
      title: uniq('Bad task'), priority: bad,
    });
    assert.equal(badTask.status, 400, `POST task priority=${JSON.stringify(bad)}: ${badTask.text}`);
  }

  const patchedGoal = await api('PATCH', `/api/goals/${goalId}`, { priority: 'low' });
  assert.equal(patchedGoal.status, 200, patchedGoal.text);
  assert.equal(patchedGoal.json.goal.priority, 'low');

  for (const bad of ['urgent', null, 2]) {
    const badGoalPatch = await api('PATCH', `/api/goals/${goalId}`, { priority: bad });
    assert.equal(badGoalPatch.status, 400, `PATCH goal priority=${JSON.stringify(bad)}: ${badGoalPatch.text}`);
    const badTaskPatch = await api('PATCH', `/api/tasks/${(await api('POST', '/api/tasks', { title: uniq('Patch target') })).json.task.id}`, { priority: bad });
    assert.equal(badTaskPatch.status, 400, `PATCH task priority=${JSON.stringify(bad)}: ${badTaskPatch.text}`);
  }

  const taskRes = await api('POST', '/api/tasks', { title: uniq('Priority task'), goal_id: goalId });
  assert.equal(taskRes.status, 201, taskRes.text);
  assert.equal(taskRes.json.task.priority, 'medium');
  const taskId = taskRes.json.task.id;

  const taskLow = await api('POST', '/api/tasks', { title: uniq('Low task'), priority: 'low' });
  assert.equal(taskLow.status, 201, taskLow.text);
  assert.equal(taskLow.json.task.priority, 'low');

  const patchedTask = await api('PATCH', `/api/tasks/${taskId}`, { priority: 'high' });
  assert.equal(patchedTask.status, 200, patchedTask.text);
  assert.equal(patchedTask.json.task.priority, 'high');

  const taskDetail = await api('GET', `/api/tasks/${taskId}`);
  assert.equal(taskDetail.status, 200, taskDetail.text);
  assert.equal(taskDetail.json.task.priority, 'high');

  const goalsList = await api('GET', '/api/goals');
  assert.equal(goalsList.status, 200, goalsList.text);
  assert.equal(goalsList.json.goals.find((g) => g.id === goalId).priority, 'low');
  assert.equal(goalsList.json.goals.find((g) => g.id === goalHigh.json.goal.id).priority, 'high');
});

test('legacy SQLite rows without a priority column read as medium after migration', async () => {
  const legacyPath = path.join(tmpDir, 'legacy-priority.sqlite');
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE goals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'ws_default',
      title TEXT NOT NULL,
      outcome TEXT NOT NULL,
      status_note TEXT,
      next_steps TEXT,
      context_ref TEXT,
      is_misc INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'active',
      owner_agent TEXT,
      target_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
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
      goal_id TEXT,
      next_check_at TEXT,
      condition TEXT,
      timeout_at TEXT,
      needs_by TEXT,
      last_checked_at TEXT,
      links TEXT NOT NULL DEFAULT '[]',
      action_item_id TEXT,
      completed_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO goals (id, workspace_id, title, outcome, state, created_at, updated_at)
      VALUES ('goal_legacy', 'ws_default', 'Legacy goal', 'Outcome', 'active',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO tasks (id, workspace_id, title, state, links, created_at, updated_at)
      VALUES ('tsk_legacy', 'ws_default', 'Legacy task', 'scheduled', '[]',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  `);
  raw.close();

  const legacy = createSqliteStore({ dbPath: legacyPath });
  await legacy.init();
  const goalCols = legacy.db.prepare('PRAGMA table_info(goals)').all().map((c) => c.name);
  const taskCols = legacy.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  assert.ok(goalCols.includes('priority'));
  assert.ok(taskCols.includes('priority'));

  const ws = legacy.forWorkspace('ws_default');
  const goalRow = await ws.getGoalRow('goal_legacy');
  const taskRow = await ws.getTaskRow('tsk_legacy');
  assert.equal(goalRow.priority, 'medium');
  assert.equal(taskRow.priority, 'medium');
  assert.equal(goalOut(goalRow).priority, 'medium');
  assert.equal(taskOut(taskRow).priority, 'medium');
  assert.equal((await ws.listGoals()).find((g) => g.id === 'goal_legacy').priority, 'medium');
  assert.equal((await ws.listTasks()).find((t) => t.id === 'tsk_legacy').priority, 'medium');
  await legacy.close();
});

test('/api/goals and /api/tasks sort by priority, then due date, then created_at; queue order is unchanged', async () => {
  const ws = store.forWorkspace('ws_default');
  const mkGoal = (id, priority, targetDate, createdAt) => ws.createGoal({
    id, title: id, outcome: 'Sort goal', status_note: null, next_steps: null,
    context_ref: null, is_misc: false, state: 'active', owner_agent: null,
    target_date: targetDate, priority, actor: 'test', now: createdAt,
  });
  await mkGoal('goal_sort_high_early', 'high', '2027-01-05', '2026-12-28T10:00:01.000Z');
  await mkGoal('goal_sort_high_late', 'high', '2027-01-10', '2026-12-28T10:00:00.000Z');
  await mkGoal('goal_sort_high_nodate', 'high', null, '2026-12-28T10:00:00.000Z');
  await mkGoal('goal_sort_med_1', 'medium', '2027-02-01', '2026-12-28T09:00:00.000Z');
  await mkGoal('goal_sort_med_2', 'medium', '2027-02-01', '2026-12-28T09:00:01.000Z');
  await mkGoal('goal_sort_low', 'low', '2027-01-01', '2026-12-28T08:00:00.000Z');

  const goals = (await api('GET', '/api/goals')).json.goals;
  const goalIds = new Set([
    'goal_sort_high_early', 'goal_sort_high_late', 'goal_sort_high_nodate',
    'goal_sort_med_1', 'goal_sort_med_2', 'goal_sort_low',
  ]);
  assert.deepEqual(
    goals.filter((g) => goalIds.has(g.id)).map((g) => g.id),
    ['goal_sort_high_early', 'goal_sort_high_late', 'goal_sort_high_nodate', 'goal_sort_med_1', 'goal_sort_med_2', 'goal_sort_low'],
  );
  assert.equal(goals[goals.length - 1].is_misc, true, 'Misc goal stays last');

  const mkTask = (id, priority, needsBy, createdAt) => ws.createTask({
    id,
    fields: {
      title: id, outcome: null, acceptance: null, state: 'scheduled', project: null,
      goal_id: null, parent_id: null, owner_agent: null, priority,
      next_check_at: '2026-12-29T00:00:00.000Z', condition: null, timeout_at: null,
      needs_by: needsBy, links: '[]', last_checked_at: null, created_by: 'test',
    },
    actor: 'test',
    now: createdAt,
  });
  await mkTask('tsk_sort_high_early', 'high', '2027-01-05T00:00:00.000Z', '2026-12-28T10:00:01.000Z');
  await mkTask('tsk_sort_high_late', 'high', '2027-01-10T00:00:00.000Z', '2026-12-28T10:00:00.000Z');
  await mkTask('tsk_sort_high_nodue', 'high', null, '2026-12-28T10:00:00.000Z');
  await mkTask('tsk_sort_med_1', 'medium', '2027-02-01T00:00:00.000Z', '2026-12-28T09:00:00.000Z');
  await mkTask('tsk_sort_med_2', 'medium', '2027-02-01T00:00:00.000Z', '2026-12-28T09:00:01.000Z');
  await mkTask('tsk_sort_low', 'low', '2027-01-01T00:00:00.000Z', '2026-12-28T08:00:00.000Z');

  const tasks = (await api('GET', '/api/tasks')).json.tasks;
  const taskIds = new Set([
    'tsk_sort_high_early', 'tsk_sort_high_late', 'tsk_sort_high_nodue',
    'tsk_sort_med_1', 'tsk_sort_med_2', 'tsk_sort_low',
  ]);
  assert.deepEqual(
    tasks.filter((t) => taskIds.has(t.id)).map((t) => t.id),
    ['tsk_sort_high_early', 'tsk_sort_high_late', 'tsk_sort_high_nodue', 'tsk_sort_med_1', 'tsk_sort_med_2', 'tsk_sort_low'],
  );

  // Queue keeps overdue-then-needs_by order regardless of task priority.
  const goal = (await api('POST', '/api/goals', { title: uniq('Queue goal'), outcome: 'Queue' })).json.goal;
  const later = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
  const earlier = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const lowTask = (await api('POST', '/api/tasks', {
    title: uniq('Low queue task'), goal_id: goal.id, priority: 'low',
    state: 'scheduled', next_check_at: new Date().toISOString(),
  })).json.task;
  const highTask = (await api('POST', '/api/tasks', {
    title: uniq('High queue task'), goal_id: goal.id, priority: 'high',
    state: 'scheduled', next_check_at: new Date().toISOString(),
  })).json.task;
  const lowItem = (await api('POST', `/api/tasks/${lowTask.id}/action-items`, {
    headline: uniq('Low ask'), question: 'Q?', kind: 'info', needs_by: earlier,
  })).json.action_item;
  const highItem = (await api('POST', `/api/tasks/${highTask.id}/action-items`, {
    headline: uniq('High ask'), question: 'Q?', kind: 'info', needs_by: later,
  })).json.action_item;
  const queue = (await api('GET', '/api/queue')).json.items;
  const itemIds = new Set([lowItem.id, highItem.id]);
  assert.deepEqual(
    queue.filter((i) => itemIds.has(i.id)).map((i) => i.id),
    [lowItem.id, highItem.id],
    'queue sorts by needs_by, not task priority',
  );
});

test('MCP exposes priority on create/patch task and create/patch goal', async () => {
  const tools = await rpc(1, 'tools/list');
  assert.equal(tools.status, 200, tools.text);
  const names = tools.json.result.tools.map((t) => t.name);
  assert.ok(names.includes('create_goal'));
  assert.ok(names.includes('patch_goal'));
  const createTaskTool = tools.json.result.tools.find((t) => t.name === 'create_task');
  const patchTaskTool = tools.json.result.tools.find((t) => t.name === 'patch_task');
  const createGoalTool = tools.json.result.tools.find((t) => t.name === 'create_goal');
  const patchGoalTool = tools.json.result.tools.find((t) => t.name === 'patch_goal');
  assert.deepEqual(createTaskTool.inputSchema.properties.priority.enum, ['high', 'medium', 'low']);
  assert.deepEqual(patchTaskTool.inputSchema.properties.priority.enum, ['high', 'medium', 'low']);
  assert.deepEqual(createGoalTool.inputSchema.properties.priority.enum, ['high', 'medium', 'low']);
  assert.deepEqual(patchGoalTool.inputSchema.properties.priority.enum, ['high', 'medium', 'low']);

  const goalCreated = await callTool(2, 'create_goal', {
    title: uniq('MCP goal'), outcome: 'MCP outcome', priority: 'high',
  });
  assert.equal(goalCreated.status, 200, goalCreated.text);
  const createdGoal = payloadOf(goalCreated.json.result);
  assert.equal(createdGoal.goal.priority, 'high');
  const goalId = createdGoal.goal.id;

  const goalDefault = await callTool(3, 'create_goal', { title: uniq('MCP default goal'), outcome: 'MCP outcome' });
  assert.equal(payloadOf(goalDefault.json.result).goal.priority, 'medium');

  const goalPatched = await callTool(4, 'patch_goal', { id: goalId, priority: 'low' });
  assert.equal(payloadOf(goalPatched.json.result).goal.priority, 'low');

  const goalInvalid = await callTool(5, 'patch_goal', { id: goalId, priority: 'urgent' });
  assert.equal(goalInvalid.json.result.isError, true);
  assert.equal(payloadOf(goalInvalid.json.result).status, 400);

  const taskCreated = await callTool(6, 'create_task', {
    title: uniq('MCP task'), goal_id: goalId, priority: 'high',
    next_check_at: new Date().toISOString(),
  });
  assert.equal(taskCreated.status, 200, taskCreated.text);
  const createdTask = payloadOf(taskCreated.json.result);
  assert.equal(createdTask.task.priority, 'high');
  const taskId = createdTask.task.id;

  const taskDefault = await callTool(7, 'create_task', { title: uniq('MCP default task'), goal_id: goalId });
  assert.equal(payloadOf(taskDefault.json.result).task.priority, 'medium');

  const taskPatched = await callTool(8, 'patch_task', { id: taskId, priority: 'medium' });
  assert.equal(payloadOf(taskPatched.json.result).task.priority, 'medium');

  const taskInvalid = await callTool(9, 'patch_task', { id: taskId, priority: 'urgent' });
  assert.equal(taskInvalid.json.result.isError, true);
  assert.equal(payloadOf(taskInvalid.json.result).status, 400);

  const gotGoal = payloadOf((await callTool(10, 'get_goal', { id: goalId })).json.result);
  assert.equal(gotGoal.goal.priority, 'low');
  const gotTask = payloadOf((await callTool(11, 'get_task', { id: taskId })).json.result);
  assert.equal(gotTask.task.priority, 'medium');
  const listedGoals = payloadOf((await callTool(12, 'list_goals', {})).json.result);
  assert.ok(listedGoals.goals.some((g) => g.id === goalId && g.priority === 'low'));
  const listedTasks = payloadOf((await callTool(13, 'list_tasks', { goal_id: goalId })).json.result);
  assert.ok(listedTasks.tasks.some((t) => t.id === taskId && t.priority === 'medium'));
});
