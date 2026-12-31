// Flows M3 API tests: run history, run detail (pinned definition / ordered steps /
// output cap), live-view poll data, flow list/detail last_execution + next run + derived
// flags, and archived-flow retention (PRD v1 §6, docs/flows-api-contract.md).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';
import { executionFollowsCursor } from '../lib/flows-core.mjs';
import { handleGetFlow } from '../lib/flows.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m3-'));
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoAgo(ms) {
  return new Date(Date.now() - ms).toISOString();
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
  googleSub: 'sub_flows_m3_owner', email: 'flows-m3-owner@example.com', name: 'Flows M3 Owner',
  now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_flows_m3', name: 'Flows M3', slug: 'flows-m3', ownerUserId: owner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_flows_m3_other', name: 'Other', slug: 'flows-m3-other', ownerUserId: owner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_flows_m3_crew', name: 'Crew', slug: 'flows-m3-crew', ownerUserId: owner.id, createdBy: 'test',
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

const fullKey = await makeKey('ws_flows_m3', null, 'full');
const otherKey = await makeKey('ws_flows_m3_other', null, 'other');
const crewKey = await makeKey('ws_flows_m3_crew', null, 'crew');

const goalRes = await api('POST', '/api/goals', {
  title: 'Keep Slava informed', outcome: 'Weekly brief lands',
}, fullKey);
assert.equal(goalRes.status, 201, goalRes.text);
const goalId = goalRes.json.goal.id;

function flowBody(extra = {}) {
  return {
    name: uniq('Run view flow'),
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

async function putReport(flow, agentExecutionId, extra = {}) {
  const res = await api('PUT', `/api/flows/${flow.id}/executions/${agentExecutionId}`,
    reportBody(flow, extra), fullKey);
  assert.equal(res.status, 200, res.text);
  return res.json;
}

// --- Run history -----------------------------------------------------------

test('run history: newest first, keyset cursor, steps_done/total, failure reason, reported_by, flags', async () => {
  const flow = await createFlow({ name: 'History flow' });
  const now = new Date().toISOString();
  const runs = [
    {
      agentExecutionId: 'm3_hist_running',
      body: {
        state: 'running',
        reported_at: isoAgo(3 * 3600 * 1000),
        steps: [
          { step_id: 'stp_research', state: 'done' },
          { step_id: 'stp_brief', state: 'running' },
        ],
      },
    },
    {
      agentExecutionId: 'm3_hist_failed',
      body: {
        state: 'failed', finished_at: now, reported_at: now, error: 'researcher timed out',
        steps: [
          { step_id: 'stp_research', state: 'done' },
          { step_id: 'stp_brief', state: 'failed', error: 'researcher timed out' },
        ],
      },
    },
    {
      agentExecutionId: 'm3_hist_done',
      body: {
        state: 'done', finished_at: now, reported_at: now,
        steps: [
          { step_id: 'stp_research', state: 'done', output: 'a', output_chars: 1 },
          { step_id: 'stp_brief', state: 'done', output: 'b', output_chars: 1 },
        ],
      },
    },
    {
      agentExecutionId: 'm3_hist_inconsistent',
      body: {
        state: 'done', finished_at: now, reported_at: now,
        steps: [
          { step_id: 'stp_research', state: 'running' },
          { step_id: 'stp_brief', state: 'done' },
        ],
      },
    },
    {
      agentExecutionId: 'm3_hist_skipped',
      body: {
        state: 'skipped', finished_at: now, reported_at: now,
        steps: [
          { step_id: 'stp_research', state: 'skipped' },
          { step_id: 'stp_brief', state: 'skipped' },
        ],
      },
    },
  ];
  const created = [];
  for (const run of runs) {
    const result = await putReport(flow, run.agentExecutionId, run.body);
    assert.equal(result.applied, true);
    created.push({ agentExecutionId: run.agentExecutionId, id: result.execution.id });
    await sleep(5);
  }

  const page1 = await api('GET', `/api/flows/${flow.id}/executions?limit=2`, undefined, fullKey);
  assert.equal(page1.status, 200, page1.text);
  assert.equal(page1.json.executions.length, 2);
  assert.ok(page1.json.next_cursor);
  const [newest, second] = page1.json.executions;
  assert.equal(newest.agent_execution_id, 'm3_hist_skipped');
  assert.equal(newest.state, 'skipped');
  assert.equal(newest.trigger, 'manual');
  assert.equal(newest.reported_by, 'jess');
  assert.equal(newest.steps_done, 0);
  assert.equal(newest.steps_total, 2);
  assert.equal(newest.error, null);
  assert.equal(newest.inconsistent, false);
  assert.equal(newest.stale, false);
  assert.equal(newest.stale_reason, null);
  assert.ok(newest.started_at && newest.received_at && newest.last_reported_at);
  assert.equal('steps' in newest, false, 'list items omit step rows/outputs');
  assert.equal(second.agent_execution_id, 'm3_hist_inconsistent');
  assert.equal(second.state, 'done');
  assert.equal(second.inconsistent, true);
  assert.equal(second.steps_done, 1);
  assert.equal(second.steps_total, 2);

  const page2 = await api('GET',
    `/api/flows/${flow.id}/executions?limit=2&cursor=${encodeURIComponent(page1.json.next_cursor)}`,
    undefined, fullKey);
  assert.equal(page2.status, 200, page2.text);
  assert.equal(page2.json.executions.length, 2);
  assert.equal(page2.json.executions[0].agent_execution_id, 'm3_hist_done');
  assert.equal(page2.json.executions[0].steps_done, 2);
  assert.equal(page2.json.executions[0].steps_total, 2);
  const failed = page2.json.executions[1];
  assert.equal(failed.agent_execution_id, 'm3_hist_failed');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, 'researcher timed out');
  assert.equal(failed.reported_by, 'jess');
  assert.equal(failed.steps_done, 1);
  assert.equal(failed.steps_total, 2);
  assert.ok(page2.json.next_cursor);

  const page3 = await api('GET',
    `/api/flows/${flow.id}/executions?limit=2&cursor=${encodeURIComponent(page2.json.next_cursor)}`,
    undefined, fullKey);
  assert.equal(page3.status, 200, page3.text);
  assert.equal(page3.json.executions.length, 1);
  const staleRun = page3.json.executions[0];
  assert.equal(staleRun.agent_execution_id, 'm3_hist_running');
  assert.equal(staleRun.state, 'running');
  assert.equal(staleRun.stale, true);
  assert.equal(staleRun.stale_reason, 'no_report');
  assert.equal(staleRun.steps_done, 1);
  assert.equal(staleRun.steps_total, 2);
  assert.equal(page3.json.next_cursor, null);

  const all = [...page1.json.executions, ...page2.json.executions, ...page3.json.executions];
  assert.equal(all.length, 5);
  assert.equal(new Set(all.map((e) => e.id)).size, 5, 'pagination has no duplicates');
  for (let i = 1; i < all.length; i += 1) {
    assert.ok(all[i - 1].received_at >= all[i].received_at, 'newest received_at first');
  }

  const staleDetail = await api('GET',
    `/api/flows/${flow.id}/executions/${created[0].id}`, undefined, fullKey);
  assert.equal(staleDetail.status, 200, staleDetail.text);
  assert.equal(staleDetail.json.execution.stale, true);
  assert.equal(staleDetail.json.execution.stale_reason, 'no_report');

  const badLimit = await api('GET', `/api/flows/${flow.id}/executions?limit=0`, undefined, fullKey);
  assert.equal(badLimit.status, 422);
  assert.equal(badLimit.json.code, 'invalid_limit');
  const badCursor = await api('GET',
    `/api/flows/${flow.id}/executions?cursor=not-a-cursor`, undefined, fullKey);
  assert.equal(badCursor.status, 422);
  assert.equal(badCursor.json.code, 'invalid_cursor');
});

test('run history cursor stays keyset-valid when the cursor row receives a newer report', async () => {
  const flow = await createFlow({ name: 'Cursor flow' });
  const created = [];
  for (let i = 1; i <= 5; i += 1) {
    const result = await putReport(flow, `m3_cursor_${i}`, {
      state: 'done', finished_at: new Date().toISOString(), reported_at: new Date().toISOString(),
      steps: [{ step_id: 'stp_research', state: 'done' }],
    });
    created.push({ agentExecutionId: `m3_cursor_${i}`, id: result.execution.id });
    await sleep(5);
  }
  const page1 = await api('GET', `/api/flows/${flow.id}/executions?limit=2`, undefined, fullKey);
  assert.equal(page1.status, 200, page1.text);
  assert.equal(page1.json.executions.length, 2);
  const cursor = page1.json.next_cursor;
  const page1Ids = page1.json.executions.map((e) => e.id);
  const cursorExecutionId = page1.json.executions[1].id;
  const cursorRun = created.find((r) => r.id === cursorExecutionId);

  await sleep(5);
  const updated = await putReport(flow, cursorRun.agentExecutionId, {
    state: 'running', reported_at: new Date(Date.now() + 1000).toISOString(),
    steps: [{ step_id: 'stp_research', state: 'running' }],
  });
  assert.equal(updated.applied, true);

  const page2 = await api('GET',
    `/api/flows/${flow.id}/executions?limit=2&cursor=${encodeURIComponent(cursor)}`,
    undefined, fullKey);
  assert.equal(page2.status, 200, page2.text);
  assert.equal(page2.json.executions.length, 2);
  const page2Ids = page2.json.executions.map((e) => e.id);
  assert.equal(page2Ids.some((id) => page1Ids.includes(id)), false,
    'cursor compares the (received_at, id) sort key, not the exact row');
  assert.deepEqual(
    page2.json.executions.map((e) => e.agent_execution_id),
    ['m3_cursor_3', 'm3_cursor_2'],
  );
  const page3 = await api('GET',
    `/api/flows/${flow.id}/executions?limit=2&cursor=${encodeURIComponent(page2.json.next_cursor)}`,
    undefined, fullKey);
  assert.equal(page3.status, 200, page3.text);
  assert.deepEqual(page3.json.executions.map((e) => e.agent_execution_id), ['m3_cursor_1']);
  assert.equal(page3.json.next_cursor, null);
});

test('executionFollowsCursor is a strict keyset on (received_at DESC, id DESC)', () => {
  const cursor = { received_at: '2027-01-01T12:00:00.000Z', id: 'flx_b' };
  assert.equal(executionFollowsCursor({ received_at: '2027-01-01T12:00:00.000Z', id: 'flx_c' }, cursor), false);
  assert.equal(executionFollowsCursor({ received_at: '2027-01-01T12:00:00.000Z', id: 'flx_a' }, cursor), true);
  assert.equal(executionFollowsCursor({ received_at: '2027-01-01T11:59:59.999Z', id: 'flx_z' }, cursor), true);
  assert.equal(executionFollowsCursor({ received_at: '2027-01-01T12:00:00.001Z', id: 'flx_a' }, cursor), false);
  assert.equal(executionFollowsCursor({ received_at: '2027-01-01T10:00:00.000Z', id: 'flx_z' }, null), true);
});

// --- Run detail + live poll ------------------------------------------------

test('run detail: pinned definition after edit, ordered steps, task_id, output cap, reported_by, live poll data', async () => {
  const flow = await createFlow({
    name: 'Pinned flow',
    steps: [
      { id: 'stp_research', name: 'Researcher v1', agent_handle: 'researcher', prompt: 'Find news v1', timeout_hours: 24 },
      { id: 'stp_brief', name: 'Brief v1', agent_handle: 'jess', prompt: 'Write brief v1', timeout_hours: 24 },
    ],
    edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
  });
  const started = isoAgo(60 * 1000);
  const first = await putReport(flow, 'm3_detail_1', {
    state: 'running',
    started_at: started,
    reported_at: new Date(Date.now() - 5000).toISOString(),
    steps: [
      { step_id: 'stp_brief', state: 'pending' },
      {
        step_id: 'stp_research', state: 'done', started_at: started,
        finished_at: isoAgo(30 * 1000), output: 'r'.repeat(25000), output_chars: 25000,
        task_id: 'tsk_human_1',
      },
    ],
  });
  const executionId = first.execution.id;

  const detail = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.headers.get('cache-control'), 'no-store');
  assert.equal(detail.json.execution.reported_by, 'jess');
  assert.equal(detail.json.execution.flow_version, 1);
  assert.equal(detail.json.execution.state, 'running');
  assert.equal(detail.json.execution.inconsistent, false);
  assert.equal(detail.json.execution.stale, false);
  assert.equal(detail.json.steps.length, 2);
  assert.equal(detail.json.steps[0].step_id, 'stp_research', 'steps ordered by pinned definition');
  assert.equal(detail.json.steps[1].step_id, 'stp_brief');
  const research = detail.json.steps[0];
  assert.equal(research.task_id, 'tsk_human_1');
  assert.equal(research.output.length, 20000);
  assert.equal(research.output_chars, 25000);
  assert.equal(research.output_truncated, true);
  assert.equal(detail.json.definition.steps[0].name, 'Researcher v1');
  assert.equal(detail.json.definition.steps[1].name, 'Brief v1');
  assert.equal(detail.json.definition.edges.length, 1);

  // Editing the flow bumps the version; the old run still renders the pinned v1 graph.
  const patch = await api('PATCH', `/api/flows/${flow.id}`, {
    name: 'Pinned flow v2',
    steps: [
      { id: 'stp_research', name: 'Researcher v2', agent_handle: 'researcher', prompt: 'Find news v2', timeout_hours: 24 },
      { id: 'stp_brief', name: 'Brief v2', agent_handle: 'jess', prompt: 'Write brief v2', timeout_hours: 24 },
      { id: 'stp_send', name: 'Send v2', agent_handle: 'jess', prompt: 'Send brief v2', timeout_hours: 24 },
    ],
    edges: [
      { from_step_id: 'stp_research', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_brief', to_step_id: 'stp_send' },
    ],
  }, fullKey);
  assert.equal(patch.status, 200, patch.text);
  assert.equal(patch.json.flow.version, 2);
  const flowDetail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(flowDetail.json.flow.definition.steps.length, 3);
  assert.equal(flowDetail.json.flow.versions[0].version, 2);
  assert.equal(flowDetail.json.flow.versions.length, 2);

  const pinned = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(pinned.status, 200, pinned.text);
  assert.equal(pinned.json.execution.flow_version, 1);
  assert.equal(pinned.json.definition.steps.length, 2);
  assert.equal(pinned.json.definition.steps[0].name, 'Researcher v1');

  // Live view polls the same detail endpoint while running; a newer report replaces the snapshot.
  const second = await putReport(flow, 'm3_detail_1', {
    flow_version: 1,
    state: 'running',
    started_at: started,
    reported_at: new Date().toISOString(),
    steps: [
      { step_id: 'stp_research', state: 'done', started_at: started, finished_at: isoAgo(1000), output: 'done', output_chars: 4 },
      { step_id: 'stp_brief', state: 'running', started_at: isoAgo(500) },
    ],
  });
  assert.equal(second.applied, true);
  const polled = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(polled.status, 200, polled.text);
  assert.equal(polled.json.execution.state, 'running');
  assert.equal(polled.json.execution.reported_by, 'jess');
  assert.equal(polled.json.steps[0].state, 'done');
  assert.equal(polled.json.steps[1].state, 'running');
  assert.equal(polled.json.definition.steps.length, 2, 'still the pinned definition');
  assert.equal(polled.json.execution.stale, false);

  // A terminal report with a running step is accepted and flagged inconsistent.
  const inconsistent = await putReport(flow, 'm3_detail_1', {
    flow_version: 1,
    state: 'done',
    started_at: started,
    finished_at: new Date().toISOString(),
    reported_at: new Date(Date.now() + 1000).toISOString(),
    steps: [
      { step_id: 'stp_research', state: 'done', finished_at: isoAgo(1000) },
      { step_id: 'stp_brief', state: 'running', started_at: isoAgo(500) },
    ],
  });
  assert.equal(inconsistent.applied, true);
  assert.equal(inconsistent.execution.inconsistent, true);
  const finalDetail = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(finalDetail.json.execution.state, 'done');
  assert.equal(finalDetail.json.execution.inconsistent, true);
  assert.equal(finalDetail.json.execution.stale, false);
});

// --- Derived flags + flow list/detail run lines ----------------------------

test('flow list/detail: last_execution, next run from active schedule, derived stale/overdue/agent_missing/pause_requested', async () => {
  // Put jess on the task-owner roster fallback.
  const task = await api('POST', '/api/tasks', { title: 'Roster task', owner_agent: 'jess' }, fullKey);
  assert.equal(task.status, 201, task.text);

  const nextRun = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const flow = await createFlow({
    name: 'Run line flow',
    desired_schedule: {
      enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
      timezone: 'America/Los_Angeles',
    },
  });
  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_m3_next',
    cadence_text: 'Daily 09:00 America/Los_Angeles', timezone: 'America/Los_Angeles',
    next_run_at: nextRun,
  }, fullKey);
  assert.equal(reg.status, 201, reg.text);

  let detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.flow.last_execution, null);
  assert.equal(detail.json.flow.schedules[0].next_run_at, nextRun);
  assert.equal(detail.json.flow.derived.overdue, false);
  assert.equal(detail.json.flow.derived.stale, false);
  assert.equal(detail.json.flow.derived.agent_missing, false);
  assert.equal(detail.json.flow.derived.agent_missing_reason, null);
  assert.equal(detail.json.flow.derived.agent_missing_source, 'task_roster');
  assert.equal(detail.json.flow.derived.pause_requested, false);

  const started = isoAgo(60 * 1000);
  const finished = isoAgo(30 * 1000);
  const reported = new Date().toISOString();
  const put = await putReport(flow, 'm3_flow_line_1', {
    state: 'done', started_at: started, finished_at: finished, reported_at: reported,
    steps: [
      { step_id: 'stp_research', state: 'done', started_at: started, finished_at: finished, output: 'x', output_chars: 1 },
      { step_id: 'stp_brief', state: 'done', started_at: finished, finished_at: finished, output: 'y', output_chars: 1 },
    ],
  });
  assert.equal(put.applied, true);

  detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  const last = detail.json.flow.last_execution;
  assert.ok(last);
  assert.deepEqual(Object.keys(last).sort(), [
    'error', 'finished_at', 'id', 'last_reported_at', 'received_at', 'reported_by',
    'started_at', 'state', 'trigger',
  ]);
  assert.equal(last.id, put.execution.id);
  assert.equal(last.state, 'done');
  assert.equal(last.trigger, 'manual');
  assert.equal(last.error, null);
  assert.equal(last.reported_by, 'jess');
  assert.equal(last.started_at, started);
  assert.equal(last.finished_at, finished);
  assert.ok(last.received_at);
  assert.equal(last.last_reported_at, reported);

  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.status, 200, list.text);
  const item = list.json.flows.find((f) => f.id === flow.id);
  assert.ok(item);
  assert.equal('definition' in item, false);
  assert.equal(item.schedules[0].next_run_at, nextRun);
  assert.equal(item.last_execution.id, put.execution.id);
  assert.equal(item.last_execution.state, 'done');
  assert.equal(item.derived.agent_missing_source, 'task_roster');
  assert.equal(item.derived.pause_requested, false);

  // Pause requested: desired schedule off while the active registration remains.
  const pause = await api('PATCH', `/api/flows/${flow.id}`, {
    desired_schedule: {
      enabled: false, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
      timezone: 'America/Los_Angeles',
    },
  }, fullKey);
  assert.equal(pause.status, 200, pause.text);
  assert.equal(pause.json.flow.derived.pause_requested, true);
  const pausedList = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(pausedList.json.flows.find((f) => f.id === flow.id).derived.pause_requested, true);

  // Overdue on list and detail.
  const overdueFlow = await createFlow({ name: 'Overdue run line flow' });
  const overdueNext = isoAgo(2 * 3600 * 1000);
  const overdueReg = await api('POST', `/api/flows/${overdueFlow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_m3_overdue', next_run_at: overdueNext,
  }, fullKey);
  assert.equal(overdueReg.status, 201, overdueReg.text);
  const overdueDetail = await api('GET', `/api/flows/${overdueFlow.id}`, undefined, fullKey);
  assert.equal(overdueDetail.json.flow.derived.overdue, true);
  assert.equal(overdueDetail.json.flow.derived.overdue_since, overdueNext);
  const overdueList = await api('GET', '/api/flows', undefined, fullKey);
  const overdueItem = overdueList.json.flows.find((f) => f.id === overdueFlow.id);
  assert.equal(overdueItem.derived.overdue, true);
  assert.equal(overdueItem.derived.overdue_since, overdueNext);

  // Runner missing from the roster is informational only.
  const ghost = await createFlow({ name: 'Ghost run line flow', runner_agent: 'ghost' });
  const ghostDetail = await api('GET', `/api/flows/${ghost.id}`, undefined, fullKey);
  assert.equal(ghostDetail.json.flow.derived.agent_missing, true);
  assert.equal(ghostDetail.json.flow.derived.agent_missing_reason, 'not_in_roster');
  assert.equal(ghostDetail.json.flow.derived.agent_missing_source, 'task_roster');
  assert.equal(ghostDetail.json.flow.schedules.length, 0);
});

test('derived.stale end to end: step timeout on detail/list, cleared by a newer report', async () => {
  const flow = await createFlow({
    name: 'Stale flow',
    steps: [
      { id: 'stp_research', name: 'Researcher', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 1 },
      { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 1 },
    ],
    edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
  });
  const put = await putReport(flow, 'm3_stale_1', {
    state: 'running',
    reported_at: new Date().toISOString(),
    steps: [
      { step_id: 'stp_research', state: 'running', started_at: isoAgo(3 * 3600 * 1000) },
      { step_id: 'stp_brief', state: 'pending' },
    ],
  });
  const executionId = put.execution.id;

  const detail = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.execution.stale, true);
  assert.equal(detail.json.execution.stale_reason, 'step_timeout');

  const flowDetail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(flowDetail.json.flow.derived.stale, true);
  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.json.flows.find((f) => f.id === flow.id).derived.stale, true);

  // A newer report with the step restarted clears the stale flag.
  const fresh = await putReport(flow, 'm3_stale_1', {
    state: 'running',
    reported_at: new Date(Date.now() + 1000).toISOString(),
    steps: [
      { step_id: 'stp_research', state: 'running', started_at: isoAgo(1000) },
      { step_id: 'stp_brief', state: 'pending' },
    ],
  });
  assert.equal(fresh.applied, true);
  const cleared = await api('GET', `/api/flows/${flow.id}/executions/${executionId}`, undefined, fullKey);
  assert.equal(cleared.json.execution.stale, false);
  assert.equal(cleared.json.execution.stale_reason, null);
  const flowCleared = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(flowCleared.json.flow.derived.stale, false);
});

// --- Archived retention ----------------------------------------------------

test('archived flow: late reports accepted/stored, history and detail still returned, no purge in v1', async () => {
  const flow = await createFlow({ name: 'Archive run view flow' });
  const reg = await api('POST', `/api/flows/${flow.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'cron_m3_archive',
    next_run_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
  }, fullKey);
  assert.equal(reg.status, 201, reg.text);

  const before = await putReport(flow, 'm3_archive_before', {
    state: 'done', finished_at: new Date().toISOString(), reported_at: new Date().toISOString(),
    steps: [
      { step_id: 'stp_research', state: 'done', output: 'before', output_chars: 6 },
      { step_id: 'stp_brief', state: 'done', output: 'brief', output_chars: 5 },
    ],
  });
  assert.equal(before.applied, true);

  const del = await api('DELETE', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.revoked_schedules, 1);
  assert.ok(del.json.flow.archived_at);
  const archivedAt = del.json.flow.archived_at;

  await sleep(5);
  const late = await putReport(flow, 'm3_archive_after', {
    state: 'failed', finished_at: new Date().toISOString(), reported_at: new Date().toISOString(),
    error: 'agent finished after delete',
    steps: [
      { step_id: 'stp_research', state: 'done', output: 'late', output_chars: 4 },
      { step_id: 'stp_brief', state: 'failed', error: 'agent finished after delete' },
    ],
  });
  assert.equal(late.applied, true);
  assert.equal(late.execution.state, 'failed');

  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.json.flows.some((f) => f.id === flow.id), false, 'archived hidden from active list');

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.flow.archived_at, archivedAt);
  assert.equal(detail.json.flow.versions.length, 1, 'versions retained');
  assert.equal(detail.json.flow.schedules[0].status, 'revoked');
  assert.equal(detail.json.flow.schedules[0].revoked_reason, 'flow_deleted');
  assert.equal(detail.json.flow.last_execution.state, 'failed');
  assert.equal(detail.json.flow.derived.overdue, false);

  const history = await api('GET', `/api/flows/${flow.id}/executions`, undefined, fullKey);
  assert.equal(history.status, 200, history.text);
  assert.equal(history.json.executions.length, 2, 'history retained; v1 has no purge');
  assert.equal(history.json.executions[0].agent_execution_id, 'm3_archive_after');
  assert.equal(history.json.executions[0].error, 'agent finished after delete');
  assert.equal(history.json.executions[0].reported_by, 'jess');
  assert.equal(history.json.executions[0].steps_done, 1);
  assert.equal(history.json.executions[0].steps_total, 2);
  assert.equal(history.json.executions[1].agent_execution_id, 'm3_archive_before');
  assert.equal(history.json.executions[1].steps_done, 2);
  assert.equal(history.json.executions[1].steps_total, 2);

  const oldDetail = await api('GET',
    `/api/flows/${flow.id}/executions/${before.execution.id}`, undefined, fullKey);
  assert.equal(oldDetail.status, 200, oldDetail.text);
  assert.equal(oldDetail.json.execution.flow_version, 1);
  assert.equal(oldDetail.json.definition.steps.length, 2);
  assert.equal(oldDetail.json.steps[0].step_id, 'stp_research');

  const again = await api('DELETE', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.flow.archived_at, archivedAt);
  assert.equal(again.json.revoked_schedules, 0);
});

// --- Crew roster source ----------------------------------------------------

test('agent_missing_source is crew whenever listCrewAgents is available (even empty)', async () => {
  const goal = await api('POST', '/api/goals', { title: 'Crew goal', outcome: 'ok' }, crewKey);
  assert.equal(goal.status, 201, goal.text);
  const flow = await createFlow({
    name: 'Crew source flow', goal_id: goal.json.goal.id, runner_agent: 'jess',
  }, crewKey);

  const baseWs = store.forWorkspace('ws_flows_m3_crew');
  const emptyCrew = { ...baseWs, listCrewAgents: async () => [] };
  const emptyResult = await handleGetFlow(emptyCrew, flow.id, {
    now: new Date().toISOString(), workspaceSlug: 'flows-m3-crew', baseUrl: 'http://tenon.test',
  });
  assert.equal(emptyResult.flow.derived.agent_missing, true);
  assert.equal(emptyResult.flow.derived.agent_missing_reason, 'not_in_roster');
  assert.equal(emptyResult.flow.derived.agent_missing_source, 'crew');

  const withJess = { ...baseWs, listCrewAgents: async () => [{ agent_handle: 'jess' }] };
  const withResult = await handleGetFlow(withJess, flow.id, {
    now: new Date().toISOString(), workspaceSlug: 'flows-m3-crew', baseUrl: 'http://tenon.test',
  });
  assert.equal(withResult.flow.derived.agent_missing, false);
  assert.equal(withResult.flow.derived.agent_missing_reason, null);
  assert.equal(withResult.flow.derived.agent_missing_source, 'crew');
});
