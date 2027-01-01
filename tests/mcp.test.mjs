// Hosted-mode MCP endpoint over Streamable HTTP: bearer auth, JSON-RPC
// initialize/tools/list/tools/call, workspace isolation and a write tool.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc } from './helpers/fake-oidc.mjs';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-mcp-'));
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.TENON_ALLOWED_EMAILS;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const T0 = '2026-12-25T10:00:00.000Z';

await store.createWorkspace({
  id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: T0,
});
await store.createWorkspace({
  id: 'ws_beta', name: 'Beta', slug: 'beta', ownerEmail: 'bob@example.com',
  createdBy: 'cli', now: T0,
});

const acme = store.forWorkspace('ws_acme');
await acme.createGoal({
  id: 'g1', title: 'Acme goal', outcome: 'Acme outcome', status_note: null, next_steps: null,
  state: 'active', owner_agent: null, target_date: null, actor: 'seed', now: T0,
});
await acme.createTask({
  id: 'tsk_1',
  fields: {
    title: 'Acme task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'g1', owner_agent: null, next_check_at: T0, condition: null, timeout_at: null,
    needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed', now: T0,
});
await acme.createActionItem('tsk_1', {
  id: 'act_1', headline: 'Approve Acme', question: 'Does Acme look right?',
  context: null, options: '[]', kind: 'info', recommendation: null, needs_by: null,
  if_missed: null, amount: null, links: '[]', dedupeKey: null, queue_task_id: null,
  source: 'seed', actor: 'seed', now: T0,
});

const beta = store.forWorkspace('ws_beta');
await beta.createGoal({
  id: 'g2', title: 'Beta goal', outcome: 'Beta outcome', status_note: null, next_steps: null,
  state: 'active', owner_agent: null, target_date: null, actor: 'seed', now: T0,
});
await beta.createTask({
  id: 'tsk_2',
  fields: {
    title: 'Beta task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'g2', owner_agent: null, next_check_at: T0, condition: null, timeout_at: null,
    needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed', now: T0,
});

const aliceKeyGen = generateApiKey();
await store.createApiKey({
  id: 'key_alice', workspaceId: 'ws_acme', keyHash: aliceKeyGen.keyHash,
  prefix: aliceKeyGen.prefix, label: 'alice-agent', createdBy: 'alice@example.com', now: T0,
});
const aliceKey = aliceKeyGen.key;
const bobKeyGen = generateApiKey();
await store.createApiKey({
  id: 'key_bob', workspaceId: 'ws_beta', keyHash: bobKeyGen.keyHash,
  prefix: bobKeyGen.prefix, label: 'bob-agent', createdBy: 'bob@example.com', now: T0,
});
const bobKey = bobKeyGen.key;

async function http(method, pathname, { key, headers = {}, json } = {}) {
  const h = { ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* SSE or empty */ }
  return { status: res.status, headers: res.headers, text, json: parsed };
}

function rpc(key, id, method, params = {}) {
  return http('POST', '/mcp', {
    key,
    headers: { accept: 'application/json, text/event-stream' },
    json: { jsonrpc: '2.0', id, method, params },
  });
}

function callTool(key, id, name, args = {}) {
  return rpc(key, id, 'tools/call', { name, arguments: args });
}

function payloadOf(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

const TOOL_NAMES = [
  'list_goals', 'get_goal', 'create_goal', 'patch_goal', 'check_goal', 'list_tasks', 'get_task', 'create_task', 'patch_task',
  'transition_task', 'list_queue', 'create_action_item', 'assign_action_item', 'answer_action_item',
  'defer_action_item', 'drop_action_item', 'post_heartbeat', 'list_events',
  'list_goal_kpis', 'create_goal_kpi', 'record_goal_kpi_value',
  'get_report_run', 'get_report_run_pack', 'post_report_narrative',
  'mark_report_delivered', 'report_delivery_failed', 'list_report_runs',
  'send_report_now', 'get_report_chat_messages', 'import_public_crew',
  'list_flows', 'get_flow', 'create_flow', 'patch_flow',
];

test('POST /mcp requires a workspace bearer key and GET is 405', async () => {
  const anon = await rpc(null, 1, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' },
  });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get('www-authenticate') || '', /Bearer/);

  const bogus = await rpc('tnn_bogus_00000000000000000000000000000000', 1, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' },
  });
  assert.equal(bogus.status, 401);

  const get = await http('GET', '/mcp', { key: aliceKey });
  assert.equal(get.status, 405);
});

test('initialize and tools/list work over Streamable HTTP', async () => {
  const init = await rpc(aliceKey, 1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp-test', version: '1.0.0' },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.jsonrpc, '2.0');
  assert.equal(init.json.id, 1);
  assert.equal(init.json.result.serverInfo.name, 'tenon');
  assert.ok(init.json.result.capabilities.tools);
  assert.equal(init.headers.get('mcp-session-id'), null, 'stateless server must not issue a session id');

  const list = await rpc(aliceKey, 2, 'tools/list');
  assert.equal(list.status, 200, list.text);
  const names = list.json.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [...TOOL_NAMES].sort());
  for (const tool of list.json.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.description);
  }
});

test('skill.md documents the public crew import prompt and MCP tool', async () => {
  const res = await http('GET', '/skill.md');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/markdown/);
  assert.match(res.text, /Import the public crew/);
  assert.match(res.text, /https:\/\/api\.tenon\.page\/mcp/);
  assert.match(res.text, /https:\/\/tenon\.page\/skill\.md/);
  assert.match(res.text, /14 agents, 6 teams, 13 reporting lines/);
  assert.match(res.text, /Import the public crew into my workspace\./);
  assert.match(res.text, /import_public_crew/);
});

test('import_public_crew requires a key minted by a workspace member', async () => {
  const orphanGen = generateApiKey();
  await store.createApiKey({
    id: 'key_orphan', workspaceId: 'ws_acme', keyHash: orphanGen.keyHash,
    prefix: orphanGen.prefix, label: 'orphan', createdBy: 'nobody@example.com', now: T0,
  });
  const res = await callTool(orphanGen.key, 11, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, true);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.status, 403);
  assert.equal(payload.code, 'forbidden');
});

test('tools/call reads workspace-scoped data and cross-workspace ids return 404', async () => {
  const goals = await callTool(aliceKey, 3, 'list_goals');
  assert.equal(goals.status, 200, goals.text);
  assert.equal(goals.json.result.isError, undefined);
  const goalPayload = payloadOf(goals.json.result);
  const goalIds = goalPayload.goals.map((goal) => goal.id);
  assert.ok(goalIds.includes('g1'));
  assert.ok(!goalIds.includes('g2'));

  const tasks = await callTool(aliceKey, 4, 'list_tasks', { goal_id: 'g1' });
  assert.equal(tasks.status, 200, tasks.text);
  const taskPayload = payloadOf(tasks.json.result);
  const taskIds = taskPayload.tasks.map((task) => task.id);
  assert.ok(taskIds.includes('tsk_1'));
  assert.ok(!taskIds.includes('tsk_2'));

  const foreignGoal = await callTool(aliceKey, 5, 'get_goal', { id: 'g2' });
  assert.equal(foreignGoal.status, 200, foreignGoal.text);
  assert.equal(foreignGoal.json.result.isError, true);
  assert.equal(payloadOf(foreignGoal.json.result).status, 404);
  assert.match(foreignGoal.json.result.content[0].text, /404/);

  const foreignTask = await callTool(aliceKey, 6, 'get_task', { id: 'tsk_2' });
  assert.equal(foreignTask.json.result.isError, true);
  assert.equal(payloadOf(foreignTask.json.result).status, 404);

  // The other workspace sees its own data only.
  const betaGoals = await callTool(bobKey, 7, 'list_goals');
  const betaPayload = payloadOf(betaGoals.json.result);
  const betaGoalIds = betaPayload.goals.map((goal) => goal.id);
  assert.ok(betaGoalIds.includes('g2'));
  assert.ok(!betaGoalIds.includes('g1'));
});

test('create_task writes through the core handler with key attribution', async () => {
  const created = await callTool(aliceKey, 8, 'create_task', {
    title: 'Task via MCP',
    goal_id: 'g1',
    owner_agent: 'mcp-test',
    acceptance: 'Created over MCP',
    next_check_at: T0,
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.result.isError, undefined);
  const payload = payloadOf(created.json.result);
  const task = payload.task;
  assert.match(task.id, /^tsk_/);
  assert.equal(task.title, 'Task via MCP');
  assert.equal(task.goal_id, 'g1');
  assert.equal(task.state, 'scheduled');
  assert.equal(task.created_by, `key:${aliceKeyGen.prefix}`);

  const stored = await acme.getTaskRow(task.id);
  assert.ok(stored, 'task must be persisted in the key workspace');
  assert.equal(await beta.getTaskRow(task.id), undefined, 'task must not leak into another workspace');

  const foreignGoal = await callTool(aliceKey, 9, 'create_task', {
    title: 'Bad task',
    goal_id: 'g2',
  });
  assert.equal(foreignGoal.json.result.isError, true);
  assert.equal(payloadOf(foreignGoal.json.result).status, 400);
});

test('answer_action_item writes through the core handler', async () => {
  const answered = await callTool(aliceKey, 10, 'answer_action_item', {
    id: 'act_1',
    answer: 'Approved',
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.result.isError, undefined);
  const payload = payloadOf(answered.json.result);
  assert.equal(payload.action_item.status, 'answered');
  assert.equal(payload.action_item.answer, 'Approved');
  assert.equal(payload.action_item.answered_by, `key:${aliceKeyGen.prefix}`);
});

test('string and object task conditions round-trip on get_task, list_tasks and get_goal (SQLite)', async () => {
  const standingRes = await callTool(aliceKey, 21, 'create_goal', {
    title: 'Condition goal via MCP',
    outcome: 'Conditions survive the SQLite store',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind.',
    cadence_days: 7,
  });
  assert.equal(standingRes.status, 200, standingRes.text);
  const standing = payloadOf(standingRes.json.result).goal;
  assert.equal(standing.condition, 'The deployed build is never more than one month behind.');

  const stringCondition = 'Wait for the deploy window to open';
  const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };
  const stringRes = await callTool(aliceKey, 22, 'create_task', {
    title: 'String condition via MCP', goal_id: standing.id,
    state: 'waiting_on_condition', condition: stringCondition,
    timeout_at: '2026-12-31T00:00:00.000Z', next_check_at: T0,
  });
  assert.equal(stringRes.status, 200, stringRes.text);
  const stringTask = payloadOf(stringRes.json.result).task;
  assert.equal(stringTask.condition, stringCondition);

  const objectRes = await callTool(aliceKey, 23, 'create_task', {
    title: 'Object condition via MCP', goal_id: standing.id,
    state: 'waiting_on_condition', condition: objectCondition,
    timeout_at: '2026-12-31T00:00:00.000Z', next_check_at: T0,
  });
  assert.equal(objectRes.status, 200, objectRes.text);
  const objectTask = payloadOf(objectRes.json.result).task;
  assert.deepEqual(objectTask.condition, objectCondition);

  for (const [id, expected] of [[stringTask.id, stringCondition], [objectTask.id, objectCondition]]) {
    const detail = await callTool(aliceKey, 24, 'get_task', { id });
    assert.equal(detail.json.result.isError, undefined, detail.text);
    assert.deepEqual(payloadOf(detail.json.result).task.condition, expected);
  }

  const list = await callTool(aliceKey, 25, 'list_tasks', { goal_id: standing.id });
  assert.equal(list.json.result.isError, undefined, list.text);
  const byId = Object.fromEntries(payloadOf(list.json.result).tasks.map((t) => [t.id, t.condition]));
  assert.equal(byId[stringTask.id], stringCondition);
  assert.deepEqual(byId[objectTask.id], objectCondition);

  const goalDetail = await callTool(aliceKey, 26, 'get_goal', { id: standing.id });
  assert.equal(goalDetail.json.result.isError, undefined, goalDetail.text);
  const goalPayload = payloadOf(goalDetail.json.result);
  assert.equal(goalPayload.goal.condition, 'The deployed build is never more than one month behind.');
  const goalTasks = Object.fromEntries(goalPayload.tasks.map((t) => [t.id, t.condition]));
  assert.equal(goalTasks[stringTask.id], stringCondition);
  assert.deepEqual(goalTasks[objectTask.id], objectCondition);
});

test('null and empty task conditions and patch_task round-trip on get_task, list_tasks and get_goal (SQLite)', async () => {
  const goalRes = await callTool(aliceKey, 27, 'create_goal', {
    title: 'Condition edge goal via MCP',
    outcome: 'Null and empty conditions survive',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind.',
    cadence_days: 7,
  });
  assert.equal(goalRes.status, 200, goalRes.text);
  const goal = payloadOf(goalRes.json.result).goal;

  const nullRes = await callTool(aliceKey, 28, 'create_task', {
    title: 'Null condition via MCP', goal_id: goal.id, state: 'scheduled',
    condition: null, next_check_at: T0,
  });
  assert.equal(nullRes.status, 200, nullRes.text);
  const nullTask = payloadOf(nullRes.json.result).task;
  assert.equal(nullTask.condition, null);

  const emptyRes = await callTool(aliceKey, 29, 'create_task', {
    title: 'Empty condition via MCP', goal_id: goal.id, state: 'scheduled',
    condition: '', next_check_at: T0,
  });
  assert.equal(emptyRes.status, 200, emptyRes.text);
  const emptyTask = payloadOf(emptyRes.json.result).task;
  assert.equal(emptyTask.condition, '');

  const snap = async (id) => {
    const detail = await callTool(aliceKey, id, 'get_task', { id: nullTask.id });
    assert.equal(detail.json.result.isError, undefined, detail.text);
    const listed = await callTool(aliceKey, id + 1, 'list_tasks', { goal_id: goal.id });
    assert.equal(listed.json.result.isError, undefined, listed.text);
    const goalDetail = await callTool(aliceKey, id + 2, 'get_goal', { id: goal.id });
    assert.equal(goalDetail.json.result.isError, undefined, goalDetail.text);
    const listById = Object.fromEntries(payloadOf(listed.json.result).tasks.map((t) => [t.id, t.condition]));
    const goalById = Object.fromEntries(payloadOf(goalDetail.json.result).tasks.map((t) => [t.id, t.condition]));
    return {
      get: payloadOf(detail.json.result).task.condition,
      list: listById[nullTask.id],
      goal: goalById[nullTask.id],
      listEmpty: listById[emptyTask.id],
      goalEmpty: goalById[emptyTask.id],
      goalCondition: payloadOf(goalDetail.json.result).goal.condition,
    };
  };

  const initial = await snap(30);
  assert.deepEqual(initial, {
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
    const res = await callTool(aliceKey, 33, 'patch_task', { id: nullTask.id, ...patch });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.result.isError, undefined, res.text);
    const after = await snap(34);
    assert.deepEqual(after, {
      get: expected, list: expected, goal: expected, listEmpty: '', goalEmpty: '',
      goalCondition: 'The deployed build is never more than one month behind.',
    });
  }
});
