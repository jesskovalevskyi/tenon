// Pull forward mode — hosted API-key path (TENON_AUTH=google, SQLite store).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pull-forward-hosted-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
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

async function api(method, pathname, body, token) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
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

test('Pull forward mode endpoints work with a hosted API key and workspace isolation', async () => {
  const now = new Date().toISOString();
  await store.createWorkspace({ id: 'ws_hosted_pf', name: 'Hosted PF', slug: 'hosted-pf', createdBy: 'cli', now });
  const key = generateApiKey();
  await store.createApiKey({
    id: 'key_pf', workspaceId: 'ws_hosted_pf', keyHash: key.keyHash, prefix: key.prefix,
    label: 'test', createdBy: 'cli', now,
  });

  const future = new Date(Date.now() + 3 * 86400_000).toISOString();
  const taskRes = await api('POST', '/api/tasks', {
    title: 'Hosted eligible', next_check_at: future, owner_agent: 'dev-agent',
  }, key.key);
  assert.equal(taskRes.status, 201, taskRes.text);

  const status = await api('GET', '/api/workspace/pull-forward', undefined, key.key);
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.enabled, false);
  assert.equal(status.json.active_agent_count, 1);

  const enabled = await api('POST', '/api/workspace/pull-forward/enable', {}, key.key);
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.json.enabled, true);
  assert.equal(enabled.json.mode_goal.kind, 'mode');
  const modeGoalId = enabled.json.mode_goal.id;

  const locked = await api('PATCH', `/api/goals/${modeGoalId}`, { title: 'Tamper' }, key.key);
  assert.equal(locked.status, 409);
  assert.equal(locked.json.code, 'mode_goal_locked');
  const cardPatch = await api('PATCH', `/api/goals/${modeGoalId}`, {
    status_note: 'Hosted card note',
    next_steps: 'Hosted next step',
  }, key.key);
  assert.equal(cardPatch.status, 200, cardPatch.text);
  const goalsAfter = await api('GET', '/api/goals', undefined, key.key);
  assert.equal(goalsAfter.status, 200, goalsAfter.text);
  const modeCard = goalsAfter.json.goals.find((g) => g.id === modeGoalId);
  assert.equal(modeCard.status_note, 'Hosted card note');
  assert.equal(modeCard.next_steps, 'Hosted next step');
  for (const structural of [
    { title: 'Tamper' },
    { outcome: 'Tamper' },
    { state: 'paused' },
    { target_date: '2027-02-01' },
    { kind: 'mode' },
    { locked: false },
  ]) {
    const refused = await api('PATCH', `/api/goals/${modeGoalId}`, structural, key.key);
    assert.equal(refused.status, 409, JSON.stringify(structural));
    assert.equal(refused.json.code, 'mode_goal_locked');
  }

  const scanNow = new Date(Date.now() + 60_000).toISOString();
  const scan = await api('POST', '/api/pull-forward/scan', {
    run_id: 'hosted-run-1', trigger: 'idle_checkin', agent: 'dev-agent', now: scanNow,
  }, key.key);
  assert.equal(scan.status, 200, scan.text);
  assert.equal(scan.json.run.moved.length, 1);

  const taskId = scan.json.run.moved[0].task_id;
  const vetoWait = await api('POST', '/api/pull-forward/veto', {
    run_id: 'hosted-run-1', task_id: taskId, reason: 'needs_input',
    outcome: 'waiting_on_condition', condition: { text: 'needs_input' },
    timeout_at: '2027-01-02T00:00:00.000Z', agent: 'dev-agent',
  }, key.key);
  assert.equal(vetoWait.status, 200, vetoWait.text);
  const waiting = await api('GET', `/api/tasks/${taskId}`, undefined, key.key);
  assert.equal(waiting.json.task.state, 'waiting_on_condition');
  const badOutcome = await api('POST', '/api/pull-forward/veto', {
    run_id: 'hosted-run-1', task_id: taskId, reason: 'bad', outcome: 'nonsense', agent: 'dev-agent',
  }, key.key);
  assert.equal(badOutcome.status, 400);

  const failed = await api('POST', '/api/pull-forward/scan', {
    run_id: 'hosted-err-1', now: '2027-03-01T03:05:00.000Z', simulate_error: 'boom',
  }, key.key);
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.json.run.errors[0].attempt, 1);
  assert.equal(failed.json.run.errors[0].retry_at, '2027-03-01T04:05:00.000Z');

  const hb = await api('POST', '/api/heartbeat', { tasks_checked: 1, pulled_forward: 1, source: 'dev-agent' }, key.key);
  assert.equal(hb.status, 201, hb.text);
  assert.equal(hb.json.heartbeat.pulled_forward, 1);

  // Unauthenticated call is rejected.
  const noAuth = await api('GET', '/api/workspace/pull-forward');
  assert.equal(noAuth.status, 401);

  const disabled = await api('POST', '/api/workspace/pull-forward/disable', {}, key.key);
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal(disabled.json.enabled, false);
});
