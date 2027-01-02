// Pull forward mode — QA regression tests for tenon-pf-02..07 (local SQLite HTTP).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pull-forward-qa-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_TEST_HOOKS = '1';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

async function makeTask(extra = {}) {
  const res = await api('POST', '/api/tasks', {
    title: 'QA task', next_check_at: '2030-01-01T00:00:00.000Z', owner_agent: null, ...extra,
  });
  assert.equal(res.status, 201, res.text);
  const task = res.json.task;
  // The API now gives an ownerless task to the creating agent (Slava 2026-12-31);
  // an unowned row is a legacy shape, seeded directly.
  if ((extra.owner_agent ?? null) === null) {
    store.db.prepare('UPDATE tasks SET owner_agent = NULL WHERE id = ?').run(task.id);
    task.owner_agent = null;
  }
  return task;
}

async function makeIneligible(taskId) {
  const res = await api('PATCH', `/api/tasks/${taskId}`, { next_check_at: '2027-01-01T00:00:00.000Z' });
  assert.equal(res.status, 200, res.text);
}

const seed = await makeTask({ title: 'Seed agent work', owner_agent: 'dev-agent', next_check_at: '2031-01-01T00:00:00.000Z' });
assert.ok(seed.id);
const enabled = await api('POST', '/api/workspace/pull-forward/enable', {});
assert.equal(enabled.status, 200, enabled.text);
const modeGoalId = enabled.json.mode_goal.id;

test('tenon-pf-06: mode goal carries created_by system:pull-forward', async () => {
  assert.equal(enabled.json.mode_goal.created_by, 'system:pull-forward');
  const goal = await api('GET', `/api/goals/${modeGoalId}`);
  assert.equal(goal.status, 200, goal.text);
  assert.equal(goal.json.goal.created_by, 'system:pull-forward');
});

test('tenon-pf-02: invalid scan mode returns 400 instead of defaulting to auto', async () => {
  const res = await api('POST', '/api/pull-forward/scan', {
    run_id: 'qa-invalid-mode', mode: 'report-only', now: '2027-03-01T03:05:00.000Z',
  });
  assert.equal(res.status, 400, res.text);
  assert.equal(res.json.code, 'invalid_mode');
});

test('tenon-pf-04: repeated pickup with the same run_id moves only one task', async () => {
  const first = await makeTask({ title: 'Repeat A', next_check_at: '2030-02-01T00:00:00.000Z' });
  const second = await makeTask({ title: 'Repeat B', next_check_at: '2030-02-02T00:00:00.000Z' });
  const now = '2027-04-01T12:00:00.000Z';
  const p1 = await api('POST', '/api/pull-forward/pickup', {
    agent: 'agent-repeat', run_id: 'qa-repeat-run', now,
  });
  assert.equal(p1.status, 200, p1.text);
  assert.equal(p1.json.task.id, first.id);
  const p2 = await api('POST', '/api/pull-forward/pickup', {
    agent: 'agent-repeat', run_id: 'qa-repeat-run', now,
  });
  assert.equal(p2.status, 200, p2.text);
  assert.equal(p2.json.task, null, 'second pickup in the same check-in moves nothing');
  const untouched = await api('GET', `/api/tasks/${second.id}`);
  assert.equal(untouched.json.task.next_check_at, '2030-02-02T00:00:00.000Z');
  const runs = await api('GET', '/api/pull-forward/runs?limit=100');
  const run = runs.json.runs.find((r) => r.run_id === 'qa-repeat-run');
  assert.equal(run.moved.length, 1);
  await makeIneligible(second.id);
});

test('tenon-pf-03: candidate cap allows three candidates per check-in', async () => {
  const tasks = [];
  for (let i = 0; i < 4; i += 1) {
    tasks.push(await makeTask({
      title: `Cap candidate ${i + 1}`,
      next_check_at: `2030-03-0${i + 1}T00:00:00.000Z`,
    }));
  }
  const now = '2027-04-02T12:00:00.000Z';
  const runId = 'qa-cap-run';
  const picked = [];
  for (let i = 0; i < 3; i += 1) {
    const pickup = await api('POST', '/api/pull-forward/pickup', {
      agent: 'agent-cap', run_id: runId, now,
    });
    assert.equal(pickup.status, 200, pickup.text);
    assert.ok(pickup.json.task, `candidate ${i + 1} returned`);
    picked.push(pickup.json.task.id);
    const veto = await api('POST', '/api/pull-forward/veto', {
      run_id: runId, task_id: pickup.json.task.id, reason: 'needs_input',
      outcome: 'waiting_on_condition', condition: 'needs_input',
      timeout_at: '2030-03-10T00:00:00.000Z', agent: 'agent-cap',
    });
    assert.equal(veto.status, 200, veto.text);
  }
  assert.deepEqual(picked, tasks.slice(0, 3).map((t) => t.id));
  const fourth = await api('POST', '/api/pull-forward/pickup', {
    agent: 'agent-cap', run_id: runId, now,
  });
  assert.equal(fourth.status, 409, fourth.text);
  assert.equal(fourth.json.code, 'candidate_limit_reached');
  await makeIneligible(tasks[3].id);
});

test('tenon-pf-05: concurrent pickup loser gets 409 task_claimed', async () => {
  for (let round = 0; round < 3; round += 1) {
    const task = await makeTask({
      title: `Race ${round}`,
      next_check_at: `2030-06-0${round + 1}T00:00:00.000Z`,
    });
    const now = `2027-05-0${round + 1}T12:00:00.000Z`;
    const [a, b] = await Promise.all([
      api('POST', '/api/pull-forward/pickup', {
        agent: `race-a-${round}`, run_id: `qa-race-${round}-a`, now,
      }),
      api('POST', '/api/pull-forward/pickup', {
        agent: `race-b-${round}`, run_id: `qa-race-${round}-b`, now,
      }),
    ]);
    const responses = [a, b];
    const winners = responses.filter((r) => r.status === 200 && r.json && r.json.task);
    const losers = responses.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, `round ${round}: one winner`);
    assert.equal(winners[0].json.task.id, task.id);
    assert.equal(losers.length, 1, `round ${round}: one 409 loser`);
    assert.equal(losers[0].json.code, 'task_claimed');
    assert.equal(losers[0].json.details?.task_id ?? losers[0].json.task_id, task.id);
  }
});
