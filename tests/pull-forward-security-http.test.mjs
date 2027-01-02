// Pull forward mode — HTTP security regressions (PF-SEC-01/02/03/04) with test hooks off.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pull-forward-sec-http-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';
delete process.env.TENON_TEST_HOOKS;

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

const future = (days = 5) => new Date(Date.now() + days * 86400_000).toISOString();

test('Test hooks are disabled on the production HTTP surface', async () => {
  const task = await api('POST', '/api/tasks', {
    title: 'HTTP eligible', next_check_at: future(5), owner_agent: 'dev-agent',
  });
  assert.equal(task.status, 201, task.text);
  const enabled = await api('POST', '/api/workspace/pull-forward/enable', {});
  assert.equal(enabled.status, 200, enabled.text);
  const standingId = enabled.json.standing_task.id;

  // PF-SEC-01: action-item creation on the locked standing task is rejected.
  const blockedCreate = await api('POST', `/api/tasks/${standingId}/action-items`, {
    headline: 'Tamper', question: 'Tamper',
  });
  assert.equal(blockedCreate.status, 409, blockedCreate.text);
  assert.equal(blockedCreate.json.code, 'system_task_locked');

  // PF-SEC-03: simulate_error is not accepted without the test env.
  const sim = await api('POST', '/api/pull-forward/scan', {
    run_id: 'prod-sim-1', simulate_error: 'boom',
  });
  assert.equal(sim.status, 400, sim.text);
  assert.equal(sim.json.code, 'test_hook_disabled');

  // PF-SEC-04: caller-supplied now is ignored for production scan timestamps/caps.
  const before = Date.now();
  const scan = await api('POST', '/api/pull-forward/scan', {
    run_id: 'prod-scan-1', now: '2030-01-01T03:00:00.000Z',
  });
  assert.equal(scan.status, 200, scan.text);
  const startedMs = Date.parse(scan.json.run.started_at);
  assert.ok(Math.abs(startedMs - before) < 120_000, 'run uses server time, not caller now');
  assert.ok(scan.json.run.moved.length >= 1);
  const movedTaskId = scan.json.run.moved[0].task_id;
  const movedTask = await api('GET', `/api/tasks/${movedTaskId}`);
  assert.notEqual(movedTask.json.task.next_check_at, '2030-01-01T03:00:00.000Z');

  // PF-SEC-02: veto requires an idle check-in run and the task moved in that run.
  const vetoNightly = await api('POST', '/api/pull-forward/veto', {
    run_id: 'prod-scan-1', task_id: movedTaskId, reason: 'x', outcome: 'blocked_on_owner',
    agent: 'dev-agent',
  });
  assert.equal(vetoNightly.status, 409, vetoNightly.text);
  assert.equal(vetoNightly.json.code, 'run_not_idle_checkin');

  const pickupNightly = await api('POST', '/api/pull-forward/pickup', {
    agent: 'dev-agent', run_id: 'prod-scan-1',
  });
  assert.equal(pickupNightly.status, 409, pickupNightly.text);
  assert.equal(pickupNightly.json.code, 'run_not_idle_checkin');

  // PF-SEC-04: six pickups without run_id cannot exceed the 3-candidate cap.
  const idleTasks = [];
  for (let i = 0; i < 6; i += 1) {
    const r = await api('POST', '/api/tasks', {
      title: `HTTP idle ${i}`, next_check_at: future(6 + i), owner_agent: null,
    });
    assert.equal(r.status, 201, r.text);
    // API-created tasks always get an owner; idle pickup still serves legacy unowned rows.
    store.db.prepare('UPDATE tasks SET owner_agent = NULL WHERE id = ?').run(r.json.task.id);
    idleTasks.push(r.json.task);
  }
  let claimed = 0;
  let capError = null;
  let firstPickup = null;
  for (let i = 0; i < 6; i += 1) {
    const res = await api('POST', '/api/pull-forward/pickup', {
      agent: 'idle-http', run_id: `http-idle-${i}`,
    });
    if (res.status === 200 && res.json.task) {
      claimed += 1;
      if (!firstPickup) firstPickup = res.json;
    } else {
      capError = { status: res.status, code: res.json?.code || null };
      break;
    }
  }
  assert.equal(claimed, 3);
  assert.deepEqual(capError, { status: 409, code: 'candidate_limit_reached' });
  assert.ok(firstPickup);

  // Veto on an idle run works, but is rejected once the mode is disabled.
  const vetoIdle = await api('POST', '/api/pull-forward/veto', {
    run_id: firstPickup.run_id, task_id: firstPickup.task.id,
    reason: 'needs_input', outcome: 'waiting_on_condition',
    condition: { text: 'needs_input' }, timeout_at: future(1), agent: 'idle-http',
  });
  assert.equal(vetoIdle.status, 200, vetoIdle.text);

  const disabled = await api('POST', '/api/workspace/pull-forward/disable', {});
  assert.equal(disabled.status, 200, disabled.text);
  const vetoAfterDisable = await api('POST', '/api/pull-forward/veto', {
    run_id: firstPickup.run_id, task_id: firstPickup.task.id,
    reason: 'again', outcome: 'blocked_on_owner', agent: 'idle-http',
  });
  assert.equal(vetoAfterDisable.status, 409, vetoAfterDisable.text);
  assert.equal(vetoAfterDisable.json.code, 'pull_forward_disabled');
});
