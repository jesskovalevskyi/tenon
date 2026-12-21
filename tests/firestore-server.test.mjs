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
