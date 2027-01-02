// Flows M1 API tests (PRD v1 §5.2/§5.3, docs/flows-api-contract.md). SQLite + hosted auth.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SESSION_COOKIE,
  buildSessionCookieValue,
  generateApiKey,
  hashSessionId,
} from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m1-'));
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
  googleSub: 'sub_flows_owner', email: 'flows-owner@example.com', name: 'Flows Owner',
  now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_flows', name: 'Flows', slug: 'flows', ownerUserId: owner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_other', name: 'Other', slug: 'other', ownerUserId: owner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_local', name: 'Local', slug: 'local', ownerUserId: owner.id, createdBy: 'test',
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

const fullKey = await makeKey('ws_flows', null, 'full');
const readKey = await makeKey('ws_flows', ['flows:read'], 'read');
const writeKey = await makeKey('ws_flows', ['flows:write'], 'write');
const otherKey = await makeKey('ws_other', null, 'other');

const goalRes = await api('POST', '/api/goals', {
  title: 'Keep Slava informed', outcome: 'Weekly brief lands',
}, fullKey);
assert.equal(goalRes.status, 201, goalRes.text);
const goalId = goalRes.json.goal.id;

function flowBody(extra = {}) {
  return {
    name: uniq('Weekly news analysis'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [
      { id: 'stp_research', name: 'Researcher', agent_handle: 'researcher', prompt: 'Last 24h of AI/tech news, top 5 with links', timeout_hours: 24 },
      { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Turn the research into a short brief', timeout_hours: 24 },
    ],
    edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
    desired_schedule: {
      enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
      timezone: 'America/Los_Angeles',
    },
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
    started_at: '2027-01-01T17:00:04Z',
    finished_at: null,
    reported_at: '2027-01-01T17:02:10Z',
    error: null,
    steps: [],
    ...extra,
  };
}

test('auth: 401 without key; 403 insufficient_scope; keys without scopes keep full access', async () => {
  const noKey = await api('GET', '/api/flows');
  assert.equal(noKey.status, 401);
  assert.match(noKey.headers.get('www-authenticate') || '', /Bearer/);

  const readPost = await api('POST', '/api/flows', flowBody(), readKey);
  assert.equal(readPost.status, 403, readPost.text);
  assert.equal(readPost.json.code, 'insufficient_scope');

  const writeGet = await api('GET', '/api/flows', undefined, writeKey);
  assert.equal(writeGet.status, 403, writeGet.text);
  assert.equal(writeGet.json.code, 'insufficient_scope');

  const writePost = await api('POST', '/api/flows', flowBody(), writeKey);
  assert.equal(writePost.status, 201, writePost.text);
  const writeGetDetail = await api('GET', `/api/flows/${writePost.json.flow.id}`, undefined, writeKey);
  assert.equal(writeGetDetail.status, 403, 'write-only key cannot read');

  const full = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(full.status, 200, full.text);
});

test('create, get, list, patch bumps version, versions summary, cross-workspace 404', async () => {
  const flow = await createFlow();
  assert.equal(flow.version, 1);
  assert.equal(flow.step_count, 2);
  assert.equal(flow.definition.steps.length, 2);
  assert.equal(flow.runner_agent, 'jess');
  assert.equal(flow.desired_schedule.cadence, 'daily');
  assert.deepEqual(flow.versions.map((v) => v.version), [1]);
  assert.equal(flow.goal_title, 'Keep Slava informed');

  const list = await api('GET', '/api/flows', undefined, readKey);
  assert.equal(list.status, 200, list.text);
  const item = list.json.flows.find((f) => f.id === flow.id);
  assert.ok(item);
  assert.equal(item.definition, undefined);
  assert.equal(item.step_count, 2);

  const patched = await api('PATCH', `/api/flows/${flow.id}`, {
    name: 'Renamed flow',
    steps: flow.definition.steps,
    edges: flow.definition.edges,
  }, fullKey);
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.flow.version, 2);
  assert.equal(patched.json.flow.name, 'Renamed flow');
  assert.deepEqual(patched.json.flow.versions.map((v) => v.version), [2, 1]);

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, readKey);
  assert.equal(detail.json.flow.version, 2);

  const cross = await api('GET', `/api/flows/${flow.id}`, undefined, otherKey);
  assert.equal(cross.status, 404, cross.text);
  const crossPatch = await api('PATCH', `/api/flows/${flow.id}`, { name: 'x' }, otherKey);
  assert.equal(crossPatch.status, 404);
  const crossExec = await api('GET', `/api/flows/${flow.id}/executions`, undefined, otherKey);
  assert.equal(crossExec.status, 404);
});

test('definition validation: one input per step, DAG, unknown edge, schedule, goal', async () => {
  const oneInput = await api('POST', '/api/flows', flowBody({
    edges: [
      { from_step_id: 'stp_research', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_brief', to_step_id: 'stp_brief' },
    ],
  }), fullKey);
  assert.equal(oneInput.status, 422, oneInput.text);
  assert.equal(oneInput.json.code, 'invalid_definition');

  const cycleBody = flowBody({
    steps: [
      { id: 'a', agent_handle: 'a', prompt: 'p' },
      { id: 'b', agent_handle: 'b', prompt: 'p' },
    ],
    edges: [{ from_step_id: 'a', to_step_id: 'b' }, { from_step_id: 'b', to_step_id: 'a' }],
  });
  const cycle = await api('POST', '/api/flows', cycleBody, fullKey);
  assert.equal(cycle.status, 422, cycle.text);
  assert.equal(cycle.json.code, 'invalid_definition');

  const badEdge = await api('POST', '/api/flows', flowBody({
    edges: [{ from_step_id: 'stp_research', to_step_id: 'nope' }],
  }), fullKey);
  assert.equal(badEdge.status, 422);
  assert.equal(badEdge.json.code, 'invalid_definition');

  const badSchedule = await api('POST', '/api/flows', flowBody({
    desired_schedule: { enabled: true, cadence: 'weekly', time: '09:00', day_of_week: null, day_of_month: null, timezone: 'Not/AZone' },
  }), fullKey);
  assert.equal(badSchedule.status, 422, badSchedule.text);
  assert.equal(badSchedule.json.code, 'invalid_schedule');

  const badGoal = await api('POST', '/api/flows', flowBody({ goal_id: 'goal_missing' }), fullKey);
  assert.equal(badGoal.status, 422, badGoal.text);
  assert.equal(badGoal.json.code, 'unknown_goal');

  const defaultRunner = await createFlow({
    runner_agent: undefined,
    steps: [{ id: 'only', agent_handle: 'researcher', prompt: 'do it' }],
    edges: [],
  });
  assert.equal(defaultRunner.runner_agent, 'researcher');
  assert.equal(defaultRunner.definition.steps[0].timeout_hours, 24);
});

test('schedules: not_runner, registration, supersede, patch, delete revokes and keeps row', async () => {
  const flow = await createFlow();
  const wrong = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'researcher', agent_schedule_id: 'cron_1',
    cadence_text: 'Daily 09:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: '2027-01-01T17:00:00Z',
  }, fullKey);
  assert.equal(wrong.status, 422, wrong.text);
  assert.equal(wrong.json.code, 'not_runner');

  const first = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_1',
    cadence_text: 'Daily 09:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: '2027-01-01T17:00:00Z',
  }, fullKey);
  assert.equal(first.status, 201, first.text);
  const firstId = first.json.schedule.id;
  assert.equal(first.json.schedule.status, 'active');
  assert.equal(first.json.schedule.agent_schedule_id, 'cron_1');

  const second = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_2',
    cadence_text: 'Daily 10:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: '2027-01-02T18:00:00Z',
  }, fullKey);
  assert.equal(second.status, 201, second.text);
  assert.deepEqual(second.json.superseded, [firstId]);
  const secondId = second.json.schedule.id;

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  const oldRow = detail.json.flow.schedules.find((s) => s.id === firstId);
  assert.equal(oldRow.status, 'revoked');
  assert.equal(oldRow.revoked_reason, 'superseded');
  assert.ok(oldRow.revoked_at);
  const activeRows = detail.json.flow.schedules.filter((s) => s.status === 'active');
  assert.equal(activeRows.length, 1);
  assert.equal(activeRows[0].id, secondId);

  const paused = await api('PATCH', `/api/flows/${flow.id}/schedules/${secondId}`, {
    status: 'paused', next_run_at: '2027-01-03T18:00:00Z',
  }, fullKey);
  assert.equal(paused.status, 200, paused.text);
  assert.equal(paused.json.schedule.status, 'paused');
  assert.equal(paused.json.schedule.next_run_at, '2027-01-03T18:00:00Z');
  assert.ok(paused.json.schedule.last_seen_at);

  const resumed = await api('PATCH', `/api/flows/${flow.id}/schedules/${secondId}`, { status: 'active' }, fullKey);
  assert.equal(resumed.json.schedule.status, 'active');

  const del = await api('DELETE', `/api/flows/${flow.id}/schedules/${secondId}`, undefined, fullKey);
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.schedule.status, 'revoked');
  assert.equal(del.json.schedule.revoked_reason, 'agent_revoked');
  const delAgain = await api('DELETE', `/api/flows/${flow.id}/schedules/${secondId}`, undefined, fullKey);
  assert.equal(delAgain.status, 200);
  assert.equal(delAgain.json.schedule.id, secondId, 'row is kept, never deleted');
  assert.equal(delAgain.json.schedule.revoked_at, del.json.schedule.revoked_at, 'idempotent');

  const cross = await api('DELETE', `/api/flows/${flow.id}/schedules/${secondId}`, undefined, otherKey);
  assert.equal(cross.status, 404);
});

test('execution reports: validation, idempotency, stale, output cap, inconsistent, list/detail', async () => {
  const flow = await createFlow();
  const path0 = `/api/flows/${flow.id}/executions/flw_${flow.id}_1`;

  const notRunner = await api('PUT', path0, reportBody(flow, { agent_handle: 'researcher' }), fullKey);
  assert.equal(notRunner.status, 422, notRunner.text);
  assert.equal(notRunner.json.code, 'not_runner');

  const unknownVersion = await api('PUT', path0, reportBody(flow, { flow_version: 99 }), fullKey);
  assert.equal(unknownVersion.status, 422, unknownVersion.text);
  assert.equal(unknownVersion.json.code, 'unknown_flow_version');
  assert.deepEqual(unknownVersion.json.details.known_versions, [1]);

  const unknownStep = await api('PUT', path0, reportBody(flow, {
    steps: [{ step_id: 'stp_nope', state: 'running' }],
  }), fullKey);
  assert.equal(unknownStep.status, 422, unknownStep.text);
  assert.equal(unknownStep.json.code, 'unknown_step');
  assert.deepEqual(unknownStep.json.details.unknown_step_ids, ['stp_nope']);

  const terminalNoFinish = await api('PUT', path0, reportBody(flow, { state: 'done' }), fullKey);
  assert.equal(terminalNoFinish.status, 422, terminalNoFinish.text);
  assert.equal(terminalNoFinish.json.code, 'terminal_requires_finished_at');

  const failedNoError = await api('PUT', path0, reportBody(flow, {
    state: 'failed', finished_at: '2027-01-01T17:03:00Z', error: null,
  }), fullKey);
  assert.equal(failedNoError.status, 422, failedNoError.text);
  assert.equal(failedNoError.json.code, 'failed_requires_error');

  const start = await api('PUT', path0, reportBody(flow, {
    reported_at: '2027-01-01T17:02:10Z',
    steps: [
      { step_id: 'stp_research', state: 'running', started_at: '2027-01-01T17:00:05Z' },
      { step_id: 'stp_brief', state: 'pending' },
    ],
  }), fullKey);
  assert.equal(start.status, 200, start.text);
  assert.equal(start.json.applied, true);
  assert.equal(start.json.execution.state, 'running');
  assert.equal(start.json.execution.id.startsWith('flx_'), true);
  assert.equal(start.json.execution.steps.length, 2);

  // Idempotent same agent_execution_id + newer report: same row, no duplicate.
  const done = await api('PUT', path0, reportBody(flow, {
    state: 'done',
    finished_at: '2027-01-01T17:05:00Z',
    reported_at: '2027-01-01T17:05:01Z',
    steps: [
      {
        step_id: 'stp_research', state: 'done', started_at: '2027-01-01T17:00:05Z',
        finished_at: '2027-01-01T17:01:40Z', output: 'Five stories on AI chips...',
        output_chars: 1204, error: null, task_id: null,
      },
      { step_id: 'stp_brief', state: 'done', finished_at: '2027-01-01T17:04:00Z', output: 'Brief text' },
    ],
  }), fullKey);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.applied, true);
  assert.equal(done.json.execution.id, start.json.execution.id);
  assert.equal(done.json.execution.state, 'done');
  assert.equal(done.json.execution.steps[0].output_chars, 1204);
  assert.equal(done.json.execution.steps[0].output_truncated, false);

  // Older report: 200 {applied:false}, no change.
  const stale = await api('PUT', path0, reportBody(flow, {
    state: 'running', reported_at: '2027-01-01T17:03:00Z',
  }), fullKey);
  assert.equal(stale.status, 200, stale.text);
  assert.equal(stale.json.applied, false);
  assert.equal(stale.json.execution.state, 'done');
  assert.equal(stale.json.execution.last_reported_at, '2027-01-01T17:05:01Z');

  // Equal reported_at is also not newer.
  const equal = await api('PUT', path0, reportBody(flow, {
    state: 'failed', finished_at: '2027-01-01T17:05:00Z', error: 'x',
    reported_at: '2027-01-01T17:05:01Z',
  }), fullKey);
  assert.equal(equal.status, 200);
  assert.equal(equal.json.applied, false);

  // Output cap: server cuts >20k, output_chars is full length, truncated true.
  const long = 'x'.repeat(25000);
  const capped = await api('PUT', `/api/flows/${flow.id}/executions/flw_${flow.id}_cap`, reportBody(flow, {
    state: 'done', finished_at: '2027-01-01T17:10:00Z', reported_at: '2027-01-01T17:10:01Z',
    steps: [{ step_id: 'stp_research', state: 'done', output: long, output_chars: 25000 }],
  }), fullKey);
  assert.equal(capped.status, 200, capped.text);
  const capStep = capped.json.execution.steps[0];
  assert.equal(capStep.output.length, 20000);
  assert.equal(capStep.output_chars, 25000);
  assert.equal(capStep.output_truncated, true);

  // Client already capped at 20k but reports output_chars > 20k.
  const preCapped = await api('PUT', `/api/flows/${flow.id}/executions/flw_${flow.id}_cap2`, reportBody(flow, {
    state: 'done', finished_at: '2027-01-01T17:11:00Z', reported_at: '2027-01-01T17:11:01Z',
    steps: [{ step_id: 'stp_research', state: 'done', output: 'y'.repeat(20000), output_chars: 50000 }],
  }), fullKey);
  assert.equal(preCapped.json.execution.steps[0].output_chars, 50000);
  assert.equal(preCapped.json.execution.steps[0].output_truncated, true);

  // Terminal report with a running step is accepted and flagged inconsistent.
  const inconsistent = await api('PUT', `/api/flows/${flow.id}/executions/flw_${flow.id}_inc`, reportBody(flow, {
    state: 'done', finished_at: '2027-01-01T17:12:00Z', reported_at: '2027-01-01T17:12:01Z',
    steps: [{ step_id: 'stp_research', state: 'running' }],
  }), fullKey);
  assert.equal(inconsistent.status, 200, inconsistent.text);
  assert.equal(inconsistent.json.applied, true);
  assert.equal(inconsistent.json.execution.inconsistent, true);

  const list = await api('GET', `/api/flows/${flow.id}/executions?limit=2`, undefined, readKey);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.executions.length, 2);
  assert.ok(list.json.next_cursor);
  assert.equal(list.json.executions[0].received_at >= list.json.executions[1].received_at, true);
  assert.equal(typeof list.json.executions[0].steps_done, 'number');
  assert.equal(list.json.executions[0].steps_total, 1);

  const page2 = await api('GET', `/api/flows/${flow.id}/executions?limit=2&cursor=${encodeURIComponent(list.json.next_cursor)}`, undefined, readKey);
  assert.equal(page2.status, 200, page2.text);
  assert.equal(page2.json.executions.length, 2);
  assert.notEqual(page2.json.executions[0].id, list.json.executions[0].id);

  const detail = await api('GET', `/api/flows/${flow.id}/executions/${start.json.execution.id}`, undefined, readKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.execution.state, 'done');
  assert.equal(detail.json.execution.inconsistent, false);
  assert.equal(detail.json.steps.length, 2);
  assert.equal(detail.json.steps[0].step_id, 'stp_research');
  assert.equal(detail.json.definition.steps.length, 2);

  const cross = await api('GET', `/api/flows/${flow.id}/executions/${start.json.execution.id}`, undefined, otherKey);
  assert.equal(cross.status, 404);
});

test('execution report: duplicate step_id in one report is 422 invalid_report and stores nothing (FLOWS-01)', async () => {
  const flow = await createFlow();
  const dup = await api('PUT', `/api/flows/${flow.id}/executions/flw_${flow.id}_dup`, reportBody(flow, {
    reported_at: '2027-01-01T17:02:15Z',
    steps: [
      { step_id: 'stp_research', state: 'done', output: 'a' },
      { step_id: 'stp_research', state: 'done', output: 'b' },
    ],
  }), fullKey);
  assert.equal(dup.status, 422, dup.text);
  assert.equal(dup.json.code, 'invalid_report');
  assert.equal(dup.json.error, 'Execution report steps are invalid');
  assert.ok(Array.isArray(dup.json.details.errors));
  assert.ok(dup.json.details.errors.some((e) => e.includes('stp_research') && e.includes('duplicated')));
  assert.deepEqual(dup.json.details.duplicate_step_ids, ['stp_research']);

  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, readKey);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.executions.length, 0, 'nothing stored for a rejected report');

  // A valid report for the same agent_execution_id still works afterwards.
  const ok = await api('PUT', `/api/flows/${flow.id}/executions/flw_${flow.id}_dup`, reportBody(flow, {
    reported_at: '2027-01-01T17:02:15Z',
    steps: [{ step_id: 'stp_research', state: 'done', output: 'a' }],
  }), fullKey);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.applied, true);
});

test('archive: soft-delete revokes schedules, hides from list, accepts late reports', async () => {
  const flow = await createFlow();
  const sched = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_archive',
  }, fullKey);
  assert.equal(sched.status, 201, sched.text);

  const del = await api('DELETE', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(del.status, 200, del.text);
  assert.ok(del.json.flow.archived_at);
  assert.equal(del.json.revoked_schedules, 1);

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.status, 200);
  assert.ok(detail.json.flow.archived_at);
  assert.equal(detail.json.flow.schedules[0].status, 'revoked');
  assert.equal(detail.json.flow.schedules[0].revoked_reason, 'flow_deleted');

  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.json.flows.some((f) => f.id === flow.id), false);

  const patch = await api('PATCH', `/api/flows/${flow.id}`, { name: 'nope' }, fullKey);
  assert.equal(patch.status, 404);

  const delAgain = await api('DELETE', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(delAgain.status, 200);
  assert.equal(delAgain.json.revoked_schedules, 0);

  const late = await api('PUT', `/api/flows/${flow.id}/executions/flw_late`, reportBody(flow, {
    state: 'done', finished_at: '2027-01-01T18:00:00Z', reported_at: '2027-01-01T18:00:01Z',
  }), fullKey);
  assert.equal(late.status, 200, late.text);
  assert.equal(late.json.applied, true);
  const listExec = await api('GET', `/api/flows/${flow.id}/executions`, undefined, fullKey);
  assert.equal(listExec.json.executions.length, 1, 'history retained and readable');
});

test('Keys page offers flows:read/flows:write and creates a scoped key', async () => {
  const sessionId = 'flows-keys-session';
  await store.createSession({
    idHash: hashSessionId(sessionId),
    userId: owner.id,
    csrfToken: 'flows-keys-csrf',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const cookie = `${SESSION_COOKIE}=${buildSessionCookieValue(sessionId, process.env.TENON_SESSION_SECRET)}`;

  const page = await fetch(`${base}/w/flows/settings/keys`, { headers: { cookie } });
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.match(html, /name="scope_flows_read"/);
  assert.match(html, /name="scope_flows_write"/);
  assert.match(html, /flows:read/);
  assert.match(html, /flows:write/);

  const csrf = /name="_csrf" value="([^"]+)"/.exec(html)[1];
  const form = new URLSearchParams();
  form.set('_csrf', csrf);
  form.set('label', 'flows-read-key');
  form.set('scope_flows_read', '1');
  const created = await fetch(`${base}/w/flows/settings/keys`, {
    method: 'POST',
    headers: {
      cookie,
      origin: base,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  const createdHtml = await created.text();
  assert.equal(created.status, 201, createdHtml);
  const keyMatch = /(tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32})/.exec(createdHtml);
  assert.ok(keyMatch, 'new key is shown once');
  const scopedKey = keyMatch[1];

  const list = await api('GET', '/api/flows', undefined, scopedKey);
  assert.equal(list.status, 200, list.text);
  const write = await api('POST', '/api/flows', flowBody(), scopedKey);
  assert.equal(write.status, 403, write.text);
  assert.equal(write.json.code, 'insufficient_scope');
});

test('empty create: POST accepts steps:[] with runner, PATCH rejects an empty definition', async () => {
  const created = await api('POST', '/api/flows', {
    name: uniq('Empty flow'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [],
    edges: [],
  }, fullKey);
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.flow.version, 1);
  assert.equal(created.json.flow.step_count, 0);
  assert.deepEqual(created.json.flow.definition, { steps: [], edges: [], start_step_id: null });
  assert.equal(created.json.flow.versions.length, 1);
  assert.equal(created.json.flow.versions[0].version, 1);

  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.status, 200, list.text);
  assert.ok(list.json.flows.some((f) => f.id === created.json.flow.id && f.step_count === 0));

  const patchEmpty = await api('PATCH', `/api/flows/${created.json.flow.id}`, { steps: [], edges: [] }, fullKey);
  assert.equal(patchEmpty.status, 422, patchEmpty.text);
  assert.equal(patchEmpty.json.code, 'invalid_definition');

  const noRunner = await api('POST', '/api/flows', {
    name: uniq('No runner empty flow'), goal_id: goalId, steps: [], edges: [],
  }, fullKey);
  assert.equal(noRunner.status, 422, noRunner.text);
  assert.equal(noRunner.json.code, 'invalid_definition');

  const badEdges = await api('POST', '/api/flows', {
    name: uniq('Bad empty flow'), goal_id: goalId, runner_agent: 'jess',
    steps: [], edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
  }, fullKey);
  assert.equal(badEdges.status, 422, badEdges.text);
});
