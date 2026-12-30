// Flows M2 API tests: ask-to-run/stop requests, schedule pause, overdue derivation,
// archived retention, agent_missing (PRD v1 §5.4-§5.6, docs/flows-api-contract.md).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';
import {
  deriveExecutionStale,
  deriveFlowOverdue,
  deriveFlowOverdueActionDue,
} from '../lib/flows-core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m2-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.TENON_SURFACE;
delete process.env.NODE_ENV;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix} ${seq} ${Date.now()}`;
}

async function api(method, pathname, body, key) {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, json, text };
}

const owner = await store.upsertUser({
  googleSub: 'sub_flows_m2_owner', email: 'flows-m2-owner@example.com', name: 'Flows M2 Owner',
  now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_flows_m2', name: 'Flows M2', slug: 'flows-m2', ownerUserId: owner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_flows_m2_other', name: 'Other', slug: 'flows-m2-other', ownerUserId: owner.id, createdBy: 'test',
});

async function makeKey(workspaceId, scopes, label = 'key') {
  const generated = generateApiKey();
  const id = `key_${workspaceId}_${seq}_${Math.random().toString(36).slice(2, 8)}`;
  await store.createApiKey({
    id, workspaceId, keyHash: generated.keyHash, prefix: generated.prefix,
    label, scopes, createdBy: 'test', now: new Date().toISOString(),
  });
  return generated.key;
}

const fullKey = await makeKey('ws_flows_m2', null, 'full');
const otherKey = await makeKey('ws_flows_m2_other', null, 'other');

const goalRes = await api('POST', '/api/goals', {
  title: 'Keep Slava informed', outcome: 'Weekly brief lands',
}, fullKey);
assert.equal(goalRes.status, 201, goalRes.text);
const goalId = goalRes.json.goal.id;

function flowBody(extra = {}) {
  return {
    name: uniq('Run request flow'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [
      { id: 'stp_research', name: 'Researcher', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
      { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
    ],
    edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
    ...extra,
  };
}

async function createFlow(extra = {}, key = fullKey) {
  const res = await api('POST', '/api/flows', flowBody(extra), key);
  assert.equal(res.status, 201, res.text);
  return res.json.flow;
}

function reportBody(flow, extra = {}) {
  return {
    agent_handle: 'jess',
    schedule_id: null,
    trigger: 'manual',
    flow_version: flow.version,
    state: 'running',
    started_at: new Date().toISOString(),
    finished_at: null,
    reported_at: new Date().toISOString(),
    error: null,
    steps: [],
    ...extra,
  };
}

async function flowTasks(flowId, key = fullKey) {
  const res = await api('GET', '/api/tasks', undefined, key);
  assert.equal(res.status, 200, res.text);
  return res.json.tasks.filter((t) => t.created_by === `flow:${flowId}`);
}

function isoAgo(ms) {
  return new Date(Date.now() - ms).toISOString();
}

// --- Ask agent to run -------------------------------------------------------

test('run request: one task with PRD §5.4 fields, no run created, open_request on the flow', async () => {
  const flow = await createFlow({ name: 'News flow' });
  const res = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(res.status, 201, res.text);
  const { request } = res.json;
  assert.equal(request.kind, 'run');
  assert.equal(request.flow_id, flow.id);
  assert.equal(request.execution_id, null);
  assert.equal(request.cancel_requested_at, null);
  const task = request.task;
  assert.equal(task.id, request.task_id);
  assert.equal(task.title, 'Run flow "News flow" now');
  assert.equal(task.owner_agent, 'jess');
  assert.equal(task.goal_id, goalId);
  assert.equal(task.project, 'flow:news-flow');
  assert.equal(task.state, 'scheduled');
  assert.equal(task.priority, 'medium');
  assert.equal(task.created_by, `flow:${flow.id}`);
  assert.equal(task.acceptance, 'The execution is reported; every step has an output or an error.');
  assert.ok(task.next_check_at, 'next_check_at is set');
  assert.ok(Math.abs(Date.parse(task.next_check_at) - Date.parse(request.created_at)) < 5000);
  assert.ok(task.outcome.includes('Run flow News flow (version 1) now.'), task.outcome);
  assert.ok(task.outcome.includes('Steps: Researcher -> Brief.'), task.outcome);
  assert.ok(task.outcome.includes(`PUT /api/flows/${flow.id}/executions/{agent_execution_id}`), task.outcome);
  assert.ok(task.outcome.includes(`trigger=manual and request_task_id=${task.id}`), task.outcome);
  assert.deepEqual(task.links, [{
    label: 'Open flow',
    url: `http://tenon.test/w/flows-m2/flows/${flow.id}`,
  }]);

  const executions = await api('GET', `/api/flows/${flow.id}/executions`, undefined, fullKey);
  assert.equal(executions.status, 200);
  assert.equal(executions.json.executions.length, 0, 'a request never creates a run');

  const allTasks = await api('GET', '/api/tasks', undefined, fullKey);
  assert.equal(
    allTasks.json.tasks.filter((t) => t.project === 'flow:news-flow').length,
    1,
    'a 2-step flow creates one request task, not a task per step (PRD §5.5)',
  );

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.flow.open_request.task_id, task.id);
  assert.equal(detail.json.flow.open_request.overdue, true, 'next_check_at=now is immediately overdue');
});

test('run request: 409 request_open while an open request task exists; allowed after it closes', async () => {
  const flow = await createFlow();
  const first = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(first.status, 201, first.text);
  const taskId = first.json.request.task_id;

  const second = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(second.status, 409, second.text);
  assert.equal(second.json.code, 'request_open');
  assert.equal(second.json.details.task_id, taskId);
  assert.equal((await flowTasks(flow.id)).length, 1, 'no second task');

  const done = await api('POST', `/api/tasks/${taskId}/transition`, {
    state: 'done', evidence: { execution_id: 'flx_manual_1' },
  }, fullKey);
  assert.equal(done.status, 200, done.text);

  const third = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(third.status, 201, third.text);
  assert.equal((await flowTasks(flow.id)).length, 2);
});

test('run request: 409 run_active while a reported run is running; allowed once it reports terminal', async () => {
  const flow = await createFlow();
  const put = await api('PUT', `/api/flows/${flow.id}/executions/run_active_1`, reportBody(flow), fullKey);
  assert.equal(put.status, 200, put.text);
  const executionId = put.json.execution.id;

  const blocked = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(blocked.status, 409, blocked.text);
  assert.equal(blocked.json.code, 'run_active');
  assert.equal(blocked.json.details.execution_id, executionId);

  const finish = await api('PUT', `/api/flows/${flow.id}/executions/run_active_1`, reportBody(flow, {
    state: 'done',
    finished_at: new Date().toISOString(),
    reported_at: new Date(Date.now() + 1000).toISOString(),
  }), fullKey);
  assert.equal(finish.status, 200, finish.text);

  const allowed = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(allowed.status, 201, allowed.text);
});

test('run request: validation, archived flow 404, cross-workspace 404', async () => {
  const flow = await createFlow();
  const badKind = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'nope' }, fullKey);
  assert.equal(badKind.status, 422);
  assert.equal(badKind.json.code, 'invalid_request');

  const badRunExec = await api('POST', `/api/flows/${flow.id}/requests`, {
    kind: 'run', execution_id: 'flx_x',
  }, fullKey);
  assert.equal(badRunExec.status, 422);
  assert.equal(badRunExec.json.code, 'invalid_request');

  const cross = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'run' }, otherKey);
  assert.equal(cross.status, 404);

  const empty = await createFlow({ steps: [], edges: [] });
  const emptyReq = await api('POST', `/api/flows/${empty.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(emptyReq.status, 422);
  assert.equal(emptyReq.json.code, 'invalid_request');

  const archived = await createFlow();
  const del = await api('DELETE', `/api/flows/${archived.id}`, undefined, fullKey);
  assert.equal(del.status, 200, del.text);
  const afterArchive = await api('POST', `/api/flows/${archived.id}/requests`, { kind: 'run' }, fullKey);
  assert.equal(afterArchive.status, 404);
});

// --- Stop request -----------------------------------------------------------

test('stop request: sets cancel_requested_at, creates one stop task, run stays running until reported', async () => {
  const flow = await createFlow({ name: 'Stop flow' });
  const put = await api('PUT', `/api/flows/${flow.id}/executions/stop_run_1`, reportBody(flow), fullKey);
  assert.equal(put.status, 200, put.text);
  const executionId = put.json.execution.id;

  const res = await api('POST', `/api/flows/${flow.id}/requests`, {
    kind: 'stop', execution_id: executionId,
  }, fullKey);
  assert.equal(res.status, 201, res.text);
  const { request } = res.json;
  assert.equal(request.kind, 'stop');
  assert.equal(request.execution_id, executionId);
  assert.ok(request.cancel_requested_at);
  assert.equal(request.task.title, `Stop flow "Stop flow" run ${executionId}`);
  assert.equal(request.task.owner_agent, 'jess');
  assert.equal(request.task.created_by, `flow:${flow.id}`);
  assert.equal(request.task.project, 'flow:stop-flow');
  assert.ok(request.task.outcome.includes(`executions/stop_run_1`), request.task.outcome);

  const detail = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.execution.state, 'running', 'Tenon does not stop the run itself');
  assert.ok(detail.json.execution.cancel_requested_at);

  const again = await api('POST', `/api/flows/${flow.id}/requests`, {
    kind: 'stop', execution_id: executionId,
  }, fullKey);
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, 'request_open');

  const doneTask = await api('POST', `/api/tasks/${request.task_id}/transition`, {
    state: 'done', evidence: { execution_id: 'cancelled' },
  }, fullKey);
  assert.equal(doneTask.status, 200, doneTask.text);

  const cancelled = await api('PUT', `/api/flows/${flow.id}/executions/stop_run_1`, reportBody(flow, {
    state: 'cancelled',
    finished_at: new Date().toISOString(),
    reported_at: new Date(Date.now() + 1000).toISOString(),
  }), fullKey);
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.execution.state, 'cancelled');
  assert.ok(cancelled.json.execution.cancel_requested_at, 'stop time is preserved on the terminal run');

  const stopTerminal = await api('POST', `/api/flows/${flow.id}/requests`, {
    kind: 'stop', execution_id: executionId,
  }, fullKey);
  assert.equal(stopTerminal.status, 409, stopTerminal.text);
  assert.equal(stopTerminal.json.code, 'run_not_active');
});

test('stop request: optional execution_id uses the running run; none running → 409 run_not_active', async () => {
  const flow = await createFlow();
  const none = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'stop' }, fullKey);
  assert.equal(none.status, 409, none.text);
  assert.equal(none.json.code, 'run_not_active');

  const put = await api('PUT', `/api/flows/${flow.id}/executions/stop_auto_1`, reportBody(flow), fullKey);
  assert.equal(put.status, 200, put.text);
  const res = await api('POST', `/api/flows/${flow.id}/requests`, { kind: 'stop' }, fullKey);
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.request.execution_id, put.json.execution.id);

  const cross = await api('POST', `/api/flows/${flow.id}/requests`, {
    kind: 'stop', execution_id: put.json.execution.id,
  }, otherKey);
  assert.equal(cross.status, 404);
});

// --- Schedule request / pause ----------------------------------------------

test('schedule pause: desired_schedule.enabled=false → pause_requested until agent reports paused; last_seen_at moves', async () => {
  const flow = await createFlow();
  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_pause',
    cadence_text: 'Daily 09:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
  }, fullKey);
  assert.equal(reg.status, 201, reg.text);
  const scheduleId = reg.json.schedule.id;

  const desired = {
    enabled: false, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
    timezone: 'America/Los_Angeles',
  };
  const patchFlow = await api('PATCH', `/api/flows/${flow.id}`, { desired_schedule: desired }, fullKey);
  assert.equal(patchFlow.status, 200, patchFlow.text);
  assert.equal(patchFlow.json.flow.desired_schedule.enabled, false);
  assert.equal(patchFlow.json.flow.derived.pause_requested, true);

  const before = reg.json.schedule.last_seen_at;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const paused = await api('PATCH', `/api/flows/${flow.id}/schedules/${scheduleId}`, {
    status: 'paused',
  }, fullKey);
  assert.equal(paused.status, 200, paused.text);
  assert.equal(paused.json.schedule.status, 'paused');
  assert.ok(paused.json.schedule.last_seen_at >= before);

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.json.flow.derived.pause_requested, false);
  assert.equal(detail.json.flow.desired_schedule.enabled, false, 'agent status does not rewrite the request');
});

test('desired_schedule validation: weekly requires day_of_week, monthly day_of_month, valid tz/time', async () => {
  const flow = await createFlow();
  const base = {
    enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
    timezone: 'America/Los_Angeles',
  };
  const bad = [
    { ...base, time: '9:00' },
    { ...base, timezone: 'Mars/Olympus' },
    { ...base, cadence: 'weekly', day_of_week: null },
    { ...base, cadence: 'monthly', day_of_month: 0 },
    { ...base, cadence: 'yearly' },
  ];
  for (const desired of bad) {
    const res = await api('PATCH', `/api/flows/${flow.id}`, { desired_schedule: desired }, fullKey);
    assert.equal(res.status, 422, JSON.stringify(desired));
    assert.equal(res.json.code, 'invalid_schedule');
  }
  const weekly = await api('PATCH', `/api/flows/${flow.id}`, {
    desired_schedule: { ...base, cadence: 'weekly', day_of_week: 2 },
  }, fullKey);
  assert.equal(weekly.status, 200, weekly.text);
  assert.equal(weekly.json.flow.desired_schedule.day_of_week, 2);
  assert.equal(weekly.json.flow.desired_schedule.day_of_month, null);
});

// --- Overdue derivation -----------------------------------------------------

test('overdue: active schedule >1h past next_run_at with no report since registration; not at 24h → no task', async () => {
  const flow = await createFlow();
  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_overdue_23h',
    next_run_at: isoAgo(23 * 3600 * 1000),
  }, fullKey);
  assert.equal(reg.status, 201, reg.text);

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.flow.derived.overdue, true);
  assert.equal(detail.json.flow.derived.overdue_since, reg.json.schedule.next_run_at);
  assert.equal(detail.json.flow.derived.stale, false);

  const tasks = await api('GET', '/api/tasks', undefined, fullKey);
  const created = tasks.json.tasks.filter((t) => t.created_by === 'system:flows'
    && t.title === `Flow "${detail.json.flow.name}" has not run`);
  assert.equal(created.length, 0, 'no action item before 24h overdue');
});

test('overdue: >24h creates ONE action item for the owner (dedupe flow:{id}:overdue), cleared by a report', async () => {
  const flow = await createFlow({ name: 'Overdue flow' });
  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_overdue_25h',
    next_run_at: isoAgo(25 * 3600 * 1000),
  }, fullKey);
  assert.equal(reg.status, 201, reg.text);

  const first = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.flow.derived.overdue, true);

  const tasks = await api('GET', '/api/tasks', undefined, fullKey);
  const created = tasks.json.tasks.filter((t) => t.created_by === 'system:flows'
    && t.title === 'Flow "Overdue flow" has not run');
  assert.equal(created.length, 1);
  const task = created[0];
  assert.equal(task.state, 'blocked_on_owner');
  assert.equal(task.owner_agent, null);
  assert.equal(task.goal_id, goalId);
  assert.equal(task.project, 'flow:overdue-flow');

  const taskDetail = await api('GET', `/api/tasks/${task.id}`, undefined, fullKey);
  assert.equal(taskDetail.status, 200, taskDetail.text);
  assert.equal(taskDetail.json.action_items.length, 1);
  const item = taskDetail.json.action_items[0];
  assert.equal(item.dedupe_key, `flow:${flow.id}:overdue`);
  assert.equal(item.status, 'open');
  assert.equal(item.kind, 'info');

  // A second read does not create a second task.
  await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  const tasks2 = await api('GET', '/api/tasks', undefined, fullKey);
  assert.equal(tasks2.json.tasks.filter((t) => t.title === 'Flow "Overdue flow" has not run').length, 1);

  // A report clears overdue and closes the action item.
  const report = await api('PUT', `/api/flows/${flow.id}/executions/overdue_report_1`, reportBody(flow, {
    state: 'done',
    finished_at: new Date().toISOString(),
    reported_at: new Date().toISOString(),
  }), fullKey);
  assert.equal(report.status, 200, report.text);

  const after = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(after.json.flow.derived.overdue, false);
  const taskAfter = await api('GET', `/api/tasks/${task.id}`, undefined, fullKey);
  assert.equal(taskAfter.json.action_items[0].status, 'dropped');
  assert.equal(taskAfter.json.task.state, 'dropped');
  assert.ok(taskAfter.json.action_items[0].dedupe_key.startsWith(`flow:${flow.id}:overdue#closed#`));
});

test('overdue: paused/revoked schedules are not overdue; a report since registration clears it', async () => {
  const flow = await createFlow();
  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_paused_overdue',
    next_run_at: isoAgo(3 * 3600 * 1000),
  }, fullKey);
  assert.equal(reg.status, 201, reg.text);
  let detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.json.flow.derived.overdue, true);

  const paused = await api('PATCH', `/api/flows/${flow.id}/schedules/${reg.json.schedule.id}`, {
    status: 'paused',
  }, fullKey);
  assert.equal(paused.status, 200, paused.text);
  detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.json.flow.derived.overdue, false, 'only active schedules count');

  // A report received after registration clears overdue for an active schedule.
  const flow2 = await createFlow();
  await api('POST', `/api/flows/${flow2.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_report_clears',
    next_run_at: isoAgo(3 * 3600 * 1000),
  }, fullKey);
  const report = await api('PUT', `/api/flows/${flow2.id}/executions/clears_overdue`, reportBody(flow2), fullKey);
  assert.equal(report.status, 200, report.text);
  const detail2 = await api('GET', `/api/flows/${flow2.id}`, undefined, fullKey);
  assert.equal(detail2.json.flow.derived.overdue, false);
});

test('overdue boundaries (pure): strict >1h, strict >24h, paused/revoked ignored, report since registration clears', () => {
  const now = Date.parse('2027-01-01T12:00:00.000Z');
  const registered = '2027-01-01T00:00:00.000Z';
  const schedule = (nextRunAt, status = 'active') => ({
    status, next_run_at: nextRunAt, registered_at: registered,
  });
  const at = (ms) => new Date(now - ms).toISOString();

  assert.equal(deriveFlowOverdue([schedule(at(60 * 60 * 1000))], [], now).overdue, false, 'exactly 1h is not overdue');
  assert.equal(deriveFlowOverdue([schedule(at(60 * 60 * 1000 + 1))], [], now).overdue, true);
  assert.equal(deriveFlowOverdue([schedule(at(59 * 60 * 1000))], [], now).overdue, false);
  assert.equal(deriveFlowOverdue([schedule(at(2 * 3600 * 1000), 'paused')], [], now).overdue, false);
  assert.equal(deriveFlowOverdue([schedule(at(2 * 3600 * 1000), 'revoked')], [], now).overdue, false);

  const due24 = schedule(at(24 * 3600 * 1000));
  assert.equal(deriveFlowOverdueActionDue([due24], [], now), false, 'exactly 24h is not due');
  const due24plus = schedule(at(24 * 3600 * 1000 + 1));
  assert.equal(deriveFlowOverdueActionDue([due24plus], [], now), true);

  const reported = [{ received_at: registered }];
  assert.equal(deriveFlowOverdue([schedule(at(2 * 3600 * 1000))], reported, now).overdue, false);
  const oldReport = [{ received_at: '2026-12-31T23:59:59.999Z' }];
  assert.equal(deriveFlowOverdue([schedule(at(2 * 3600 * 1000))], oldReport, now).overdue, true);
});

test('stale (pure): 2h no-report and step timeout+1h, strict boundaries, terminal never stale', () => {
  const now = Date.parse('2027-01-01T12:00:00.000Z');
  const at = (ms) => new Date(now - ms).toISOString();
  const def = { steps: [{ id: 's1', timeout_hours: 24 }, { id: 's2', timeout_hours: 1 }] };
  const exec = (last) => ({ state: 'running', last_reported_at: last });

  assert.equal(deriveExecutionStale(exec(at(2 * 3600 * 1000)), [], def, now).stale, false);
  assert.deepEqual(
    deriveExecutionStale(exec(at(2 * 3600 * 1000 + 1)), [], def, now),
    { stale: true, stale_reason: 'no_report' },
  );
  const runningStep = (started) => [{ step_id: 's2', state: 'running', started_at: started }];
  assert.equal(deriveExecutionStale(exec(at(60 * 1000)), runningStep(at(2 * 3600 * 1000)), def, now).stale, false);
  assert.deepEqual(
    deriveExecutionStale(exec(at(60 * 1000)), runningStep(at(2 * 3600 * 1000 + 1)), def, now),
    { stale: true, stale_reason: 'step_timeout' },
  );
  assert.equal(deriveExecutionStale({ state: 'done', last_reported_at: at(5 * 3600 * 1000) }, [], def, now).stale, false);
});

// --- agent_missing ----------------------------------------------------------

test('agent_missing: informational, from the task-owner roster; no auto-revoke', async () => {
  await store.createWorkspace({
    id: 'ws_flows_m2_agents', name: 'Agents', slug: 'flows-m2-agents', ownerUserId: owner.id, createdBy: 'test',
  });
  const key = await makeKey('ws_flows_m2_agents', null, 'agents');
  const goal = await api('POST', '/api/goals', { title: 'Agent goal', outcome: 'ok' }, key);
  assert.equal(goal.status, 201, goal.text);

  const someone = await api('POST', '/api/tasks', {
    title: 'Someone task', owner_agent: 'someone',
  }, key);
  assert.equal(someone.status, 201, someone.text);

  const flow = await createFlow({
    name: 'Ghost runner', goal_id: goal.json.goal.id, runner_agent: 'ghost',
  }, key);
  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, key);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.flow.derived.agent_missing, true);
  assert.equal(detail.json.flow.derived.agent_missing_reason, 'not_in_roster');
  assert.equal(detail.json.flow.derived.agent_missing_source, 'task_roster');

  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'ghost', agent_schedule_id: 'cron_ghost',
  }, key);
  assert.equal(reg.status, 201, reg.text);

  const ghostTask = await api('POST', '/api/tasks', {
    title: 'Ghost task', owner_agent: 'ghost',
  }, key);
  assert.equal(ghostTask.status, 201, ghostTask.text);
  const after = await api('GET', `/api/flows/${flow.id}`, undefined, key);
  assert.equal(after.json.flow.derived.agent_missing, false);
  assert.equal(after.json.flow.schedules[0].status, 'active', 'no auto-revoke');
});

// --- Archived retention -----------------------------------------------------

test('archived flow: overdue action item cleared, late reports stored and hidden, no purge in v1', async () => {
  const flow = await createFlow({ name: 'Archive mid-run' });
  await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_archive_overdue',
    next_run_at: isoAgo(25 * 3600 * 1000),
  }, fullKey);
  const created = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(created.json.flow.derived.overdue, true);
  const tasksBefore = await api('GET', '/api/tasks', undefined, fullKey);
  const overdue = tasksBefore.json.tasks.find((t) => t.title === 'Flow "Archive mid-run" has not run');
  assert.ok(overdue);

  const del = await api('DELETE', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(del.status, 200, del.text);
  const taskAfter = await api('GET', `/api/tasks/${overdue.id}`, undefined, fullKey);
  assert.equal(taskAfter.json.action_items[0].status, 'dropped');
  assert.equal(taskAfter.json.task.state, 'dropped');

  const late = await api('PUT', `/api/flows/${flow.id}/executions/late_after_delete`, reportBody(flow, {
    state: 'done',
    finished_at: new Date().toISOString(),
    reported_at: new Date().toISOString(),
  }), fullKey);
  assert.equal(late.status, 200, late.text);
  assert.equal(late.json.applied, true);

  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.json.flows.some((f) => f.id === flow.id), false);
  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.ok(detail.json.flow.archived_at);
  const execs = await api('GET', `/api/flows/${flow.id}/executions`, undefined, fullKey);
  assert.equal(execs.json.executions.length, 1, 'history retained; v1 has no purge');
});
