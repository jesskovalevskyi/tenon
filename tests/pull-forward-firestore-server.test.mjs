// Pull forward mode — server API backed by the Firestore store (in-memory fake).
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
process.env.TENON_TEST_HOOKS = '1';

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
  return { status: res.status, json, text };
}

test('Pull forward mode API works on TENON_STORE=firestore', async () => {
  const future = new Date(Date.now() + 3 * 86400_000).toISOString();
  const goalRes = await api('POST', '/api/goals', { title: 'FS goal', outcome: 'Outcome', target_date: '2027-01-20' });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;
  const taskRes = await api('POST', '/api/tasks', {
    title: 'FS eligible', goal_id: goal.id, next_check_at: future, owner_agent: 'dev-agent',
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const task = taskRes.json.task;

  const status = await api('GET', '/api/workspace/pull-forward');
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.enabled, false);
  assert.equal(status.json.active_agent_count, 1);

  const enabled = await api('POST', '/api/workspace/pull-forward/enable', {});
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.json.enabled, true);
  assert.equal(enabled.json.mode_goal.kind, 'mode');
  assert.equal(enabled.json.mode_goal.locked, true);
  assert.equal(enabled.json.standing_task.locked, true);
  const modeGoalId = enabled.json.mode_goal.id;

  const picker = await api('GET', '/api/goals?picker=1');
  assert.equal(picker.json.goals.some((g) => g.id === modeGoalId), false);
  const health = await api('GET', '/health');
  assert.equal(health.json.counts.goals, 2, 'Misc + FS goal; mode goal excluded');
  assert.equal(health.json.counts.tasks, 1, 'standing task excluded');

  const locked = await api('PATCH', `/api/goals/${modeGoalId}`, { title: 'Tamper' });
  assert.equal(locked.status, 409);
  assert.equal(locked.json.code, 'mode_goal_locked');

  const scanNow = new Date(Date.now() + 60_000).toISOString();
  const scan = await api('POST', '/api/pull-forward/scan', {
    run_id: 'fs-run-1', trigger: 'idle_checkin', agent: 'dev-agent', now: scanNow,
  });
  assert.equal(scan.status, 200, scan.text);
  assert.equal(scan.json.run.moved.length, 1);
  assert.equal(scan.json.run.moved[0].task_id, task.id);
  const moved = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(moved.json.task.next_check_at, scanNow);

  const runs = await api('GET', '/api/pull-forward/runs');
  assert.equal(runs.status, 200);
  assert.equal(runs.json.runs[0].run_id, 'fs-run-1');

  // Veto path transitions the task and creates one action item for blocked_on_owner.
  const vetoWait = await api('POST', '/api/pull-forward/veto', {
    run_id: 'fs-run-1', task_id: task.id, reason: 'needs_input',
    outcome: 'waiting_on_condition', condition: { text: 'needs_input' },
    timeout_at: '2027-01-02T00:00:00.000Z', agent: 'dev-agent',
  });
  assert.equal(vetoWait.status, 200, vetoWait.text);
  const waiting = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(waiting.json.task.state, 'waiting_on_condition');
  assert.equal(waiting.json.task.condition.text, 'needs_input');
  const vetoBlocked = await api('POST', '/api/pull-forward/veto', {
    run_id: 'fs-run-1', task_id: task.id, reason: 'needs_decision',
    outcome: 'blocked_on_owner', agent: 'dev-agent',
  });
  assert.equal(vetoBlocked.status, 200, vetoBlocked.text);
  const blocked = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(blocked.json.task.state, 'blocked_on_owner');
  assert.equal(blocked.json.action_items.length, 1);
  assert.equal(blocked.json.action_items[0].source, 'pull_forward_veto');
  const badOutcome = await api('POST', '/api/pull-forward/veto', {
    run_id: 'fs-run-1', task_id: task.id, reason: 'bad', outcome: 'nonsense', agent: 'dev-agent',
  });
  assert.equal(badOutcome.status, 400);

  // Failed scan is recorded with an hourly retry on the standing task.
  const failed = await api('POST', '/api/pull-forward/scan', {
    run_id: 'fs-err-1', now: '2027-03-01T03:05:00.000Z', simulate_error: 'boom',
  });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.json.run.errors[0].attempt, 1);
  assert.equal(failed.json.run.errors[0].retry_at, '2027-03-01T04:05:00.000Z');
  const standing = await api('GET', `/api/tasks/${enabled.json.standing_task.id}`);
  assert.equal(standing.json.task.next_check_at, '2027-03-01T04:05:00.000Z');

  const hb = await api('POST', '/api/heartbeat', { tasks_checked: 1, pulled_forward: 1, source: 'dev-agent' });
  assert.equal(hb.status, 201, hb.text);
  assert.equal(hb.json.heartbeat.pulled_forward, 1);

  const disabled = await api('POST', '/api/workspace/pull-forward/disable', {});
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal(disabled.json.enabled, false);
  assert.equal(disabled.json.mode_goal, null);
});
