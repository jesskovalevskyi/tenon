// Flows M2 UI (auth off, SQLite): schedule request panel, agent registration,
// mismatch/pause states, Ask agent to run / Stop run request tasks, derived
// overdue/stale badges, and the remaining M1 S3/S4 fixes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m2-ui-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, form, json } = {}) {
  const h = { ...headers };
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json: parsed, location: res.headers.get('location') };
}

const ws = store.forWorkspace('ws_default');
await ws.createGoal({
  id: 'goal_alpha',
  title: 'Keep Slava informed',
  outcome: 'Weekly brief',
  status_note: null,
  next_steps: null,
  state: 'active',
  owner_agent: 'jess',
  target_date: null,
  actor: 'seed',
  now: '2026-12-01T09:00:00.000Z',
});
for (const [id, handle] of [['tsk_seed_jess', 'jess'], ['tsk_seed_researcher', 'researcher']]) {
  await ws.createTask({
    id,
    fields: {
      title: `Seed ${handle}`, outcome: null, acceptance: null, state: 'scheduled', project: null,
      goal_id: 'goal_alpha', owner_agent: handle, next_check_at: null, condition: null,
      timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    },
    actor: 'seed',
    now: '2026-12-01T09:00:00.000Z',
  });
}

async function createFlow(name, { save = true, runner = 'jess' } = {}) {
  const created = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name, goal_id: 'goal_alpha', runner_agent: runner },
  });
  assert.equal(created.status, 303, created.text);
  const id = created.location.split('/').pop();
  if (save) {
    const saved = await req('POST', `/flows/${id}/save`, {
      headers: { origin: base },
      json: {
        flow: {
          name,
          goal_id: 'goal_alpha',
          runner_agent: runner,
          definition_json: {
            steps: [
              { id: 'stp_a', name: 'Research', agent_handle: 'researcher', prompt: 'Find news', timeout_hours: 24 },
              { id: 'stp_b', name: 'Brief', agent_handle: runner, prompt: 'Write brief', timeout_hours: 24 },
            ],
            edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
          },
        },
      },
    });
    assert.equal(saved.status, 200, saved.text);
  }
  return id;
}

async function apiFlow(id) {
  const res = await req('GET', `/api/flows/${id}`);
  assert.equal(res.status, 200, res.text);
  return res.json.flow;
}

async function saveSchedule(id, desired) {
  return req('POST', `/flows/${id}/schedule`, {
    headers: { origin: base },
    json: { desired_schedule: desired },
  });
}

async function reportRun(flowId, agentExecutionId, body) {
  return req('PUT', `/api/flows/${flowId}/executions/${agentExecutionId}`, { json: body });
}

test('schedule panel renders requested form, read-only block and Manual only', async () => {
  const id = await createFlow('Schedule panel flow');
  const page = await req('GET', `/flows/${id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h2 id="flows-schedule-title">Schedule<\/h2>/);
  assert.match(page.text, /Requested schedule/);
  assert.match(page.text, /Registered schedule/);
  assert.match(page.text, /data-schedule-form/);
  assert.match(page.text, /data-schedule-url="\/flows\/[^"]+\/schedule"/);
  assert.match(page.text, /name="cadence"/);
  assert.match(page.text, /name="time"/);
  assert.match(page.text, /name="timezone"/);
  assert.match(page.text, /value="UTC"/);
  assert.match(page.text, /Save schedule/);
  assert.match(page.text, /data-manual-only/);
  assert.match(page.text, /Manual only/);
  assert.match(page.text, /Ask agent to run/);
  assert.match(page.text, /data-ask-run>/);
  assert.doesNotMatch(page.text, /data-ask-run disabled/);
  assert.match(page.text, /data-stop-run hidden/);
  assert.match(page.text, /data-ask-dialog/);
  assert.match(page.text, /data-stop-dialog/);
});

test('schedule request validates fields, saves cadence/day and renders the requested line', async () => {
  const id = await createFlow('Schedule request flow');
  const bad = await saveSchedule(id, {
    enabled: true, cadence: 'weekly', time: '25:00', timezone: 'Not/AZone', day_of_week: null,
  });
  assert.equal(bad.status, 422, bad.text);
  assert.equal(bad.json.code, 'invalid_schedule');
  assert.ok(bad.json.errors.time);
  assert.ok(bad.json.errors.timezone);
  assert.ok(bad.json.errors.day_of_week);

  const daily = await saveSchedule(id, {
    enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null, timezone: 'America/Los_Angeles',
  });
  assert.equal(daily.status, 200, daily.text);
  assert.equal(daily.json.ok, true);
  assert.equal(daily.json.desired_schedule.cadence, 'daily');

  const page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /Requested daily 09:00 America\/Los_Angeles · Not registered/);
  assert.match(page.text, /data-not-registered>Not registered yet\. Ask jess to pick up this schedule\./);

  const list = await req('GET', '/flows');
  assert.match(list.text, /flows-row-status requested">Requested</);
  assert.doesNotMatch(list.text, new RegExp(`data-flow-id="${id}"[\\s\\S]*flows-row-status active`));
  assert.match(list.text, /Requested daily 09:00 America\/Los_Angeles · Not registered/);

  const weekly = await saveSchedule(id, {
    enabled: true, cadence: 'weekly', time: '10:30', day_of_week: 2, day_of_month: null, timezone: 'Europe/Berlin',
  });
  assert.equal(weekly.status, 200, weekly.text);
  const flow = await apiFlow(id);
  assert.equal(flow.desired_schedule.cadence, 'weekly');
  assert.equal(flow.desired_schedule.day_of_week, 2);
  assert.equal(flow.desired_schedule.day_of_month, null);
  assert.match((await req('GET', `/flows/${id}`)).text, /Requested weekly 10:30 Europe\/Berlin/);

  const monthly = await saveSchedule(id, {
    enabled: true, cadence: 'monthly', time: '08:30', day_of_week: null, day_of_month: 15, timezone: 'UTC',
  });
  assert.equal(monthly.status, 200, monthly.text);
  assert.match((await req('GET', `/flows/${id}`)).text, /Requested monthly 08:30 UTC/);
});

test('schedule form fallback saves and re-renders field-level errors', async () => {
  const id = await createFlow('Schedule form flow');
  const ok = await req('POST', `/flows/${id}/schedule`, {
    headers: { origin: base },
    form: { enabled: '1', cadence: 'monthly', time: '08:30', day_of_month: '15', timezone: 'UTC' },
  });
  assert.equal(ok.status, 303, ok.text);
  assert.equal(ok.location, `/flows/${id}?flash=schedule_saved`);
  const page = await req('GET', ok.location);
  assert.match(page.text, /Schedule request saved\./);
  assert.match(page.text, /Requested monthly 08:30 UTC/);

  const bad = await req('POST', `/flows/${id}/schedule`, {
    headers: { origin: base },
    form: { enabled: '1', cadence: 'weekly', time: '9am', day_of_week: '9', timezone: 'UTC' },
  });
  assert.equal(bad.status, 422, bad.text);
  assert.match(bad.text, /data-schedule-error="time"[^>]*>time must be HH:MM \(24h\)</);
  assert.match(bad.text, /data-schedule-error="day_of_week"[^>]*>day_of_week must be an integer 0-6/);
  assert.match(bad.text, /aria-invalid="true"/);
});

test('registered schedule block shows agent fields, cadence mismatch, pause requested and paused', async () => {
  const id = await createFlow('Registered schedule flow');
  await saveSchedule(id, {
    enabled: true, cadence: 'monthly', time: '08:30', day_of_week: null, day_of_month: 15, timezone: 'UTC',
  });
  const reg = await req('POST', `/api/flows/${id}/schedules`, {
    json: {
      agent_handle: 'jess',
      agent_schedule_id: 'cron_abc123',
      cadence_text: 'Daily 09:00 America/Los_Angeles',
      timezone: 'America/Los_Angeles',
      next_run_at: '2027-01-02T17:00:00Z',
    },
  });
  assert.equal(reg.status, 201, reg.text);

  let page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /data-registered-block data-has-registration="1"/);
  assert.match(page.text, /<dt>Agent<\/dt><dd>jess<\/dd>/);
  assert.match(page.text, /<code>cron_abc123<\/code>/);
  assert.match(page.text, /Daily 09:00 America\/Los_Angeles/);
  assert.match(page.text, /Jan 2, 2027 17:00 UTC/);
  assert.match(page.text, /reported by agent/);
  assert.match(page.text, /<dt>Last seen<\/dt>/);
  assert.match(page.text, /data-cadence-mismatch>Cadence differs: you requested <strong>monthly<\/strong>; the agent registered <strong>Daily 09:00 America\/Los_Angeles<\/strong>/);

  let list = await req('GET', '/flows');
  assert.match(list.text, /flows-row-status active">Active</);
  assert.match(list.text, /Requested monthly 08:30 UTC · registered by jess/);

  const off = await saveSchedule(id, {
    enabled: false, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null, timezone: 'America/Los_Angeles',
  });
  assert.equal(off.status, 200, off.text);
  page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /Pause requested · registered by jess/);
  assert.match(page.text, /data-pause-requested>Pause requested\./);
  list = await req('GET', '/flows');
  assert.match(list.text, /flows-row-status paused">Pause requested</);

  const flow = await apiFlow(id);
  const scheduleId = flow.schedules.find((s) => s.status === 'active').id;
  const paused = await req('PATCH', `/api/flows/${id}/schedules/${scheduleId}`, { json: { status: 'paused' } });
  assert.equal(paused.status, 200, paused.text);
  page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /Paused by agent/);
  assert.doesNotMatch(page.text, /data-pause-requested/);
  list = await req('GET', '/flows');
  assert.match(list.text, /flows-row-status paused">Paused</);
});

test('Ask agent to run creates one request task and disables the button while open', async () => {
  const name = 'Ask run flow';
  const id = await createFlow(name);
  let page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /Tenon cannot run a flow\. This creates one request task for jess\./);
  assert.match(page.text, /data-not-connected-warning hidden>jess is not connected\. The request will wait in its task list\./);

  const res = await req('POST', `/flows/${id}/requests`, {
    headers: { origin: base },
    json: { kind: 'run' },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.request.kind, 'run');
  assert.match(res.json.request.task_id, /^tsk_/);
  assert.match(res.json.request_text, /^Requested .*waiting for the agent$/);

  const tasks = await ws.listTasks({});
  const task = tasks.find((t) => t.id === res.json.request.task_id);
  assert.ok(task, 'request task exists');
  assert.equal(task.title, `Run flow "${name}" now`);
  assert.equal(task.owner_agent, 'jess');
  assert.equal(task.created_by, `flow:${id}`);
  assert.equal(task.project, 'flow:ask-run-flow');
  assert.equal(task.goal_id, 'goal_alpha');
  assert.equal(task.state, 'scheduled');
  assert.match(task.outcome, new RegExp(`PUT /api/flows/${id}/executions/`));
  assert.match(task.outcome, /trigger=manual/);
  assert.match(task.outcome, new RegExp(`request_task_id=${task.id}`));
  assert.match(task.links, new RegExp(`/flows/${id}`));
  assert.ok(task.next_check_at);

  page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /data-ask-run disabled/);
  assert.match(page.text, /A request is already open\. Waiting for the agent\./);
  assert.match(page.text, /Requested .*waiting for the agent/);
  const list = await req('GET', '/flows');
  assert.match(list.text, /Requested .*waiting for the agent/);

  const again = await req('POST', `/flows/${id}/requests`, {
    headers: { origin: base },
    json: { kind: 'run' },
  });
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, 'request_open');

  await ws.transitionTask(task.id, {
    target: 'done',
    actor: 'test',
    evidence: 'flx_done',
    now: new Date().toISOString(),
  });
  page = await req('GET', `/flows/${id}`);
  assert.doesNotMatch(page.text, /data-ask-run disabled/);
});

test('Stop run creates a stop request task and shows the stop state until the agent reports', async () => {
  const name = 'Stop run flow';
  const id = await createFlow(name);
  const flow = await apiFlow(id);
  const started = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const reported = new Date().toISOString();
  const report = await reportRun(id, 'flw_stop_run_1', {
    agent_handle: 'jess',
    flow_version: flow.version,
    trigger: 'manual',
    state: 'running',
    started_at: started,
    finished_at: null,
    reported_at: reported,
    error: null,
    steps: [{ step_id: 'stp_a', state: 'running', started_at: started }],
  });
  assert.equal(report.status, 200, report.text);
  const executionId = report.json.execution.id;

  let page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /data-ask-run disabled/);
  assert.match(page.text, /A run is in progress\./);
  assert.match(page.text, /data-stop-run>/);
  assert.doesNotMatch(page.text, /data-stop-run hidden/);
  assert.match(page.text, /Last run: .* · running/);

  const stop = await req('POST', `/flows/${id}/requests`, {
    headers: { origin: base },
    json: { kind: 'stop', execution_id: executionId },
  });
  assert.equal(stop.status, 201, stop.text);
  assert.equal(stop.json.request.kind, 'stop');
  assert.match(stop.json.request_text, /^Stop requested at .*; waiting for the agent$/);

  const tasks = await ws.listTasks({});
  const task = tasks.find((t) => t.id === stop.json.request.task_id);
  assert.ok(task, 'stop request task exists');
  assert.equal(task.title, `Stop flow "${name}" run ${executionId}`);
  assert.equal(task.owner_agent, 'jess');
  assert.equal(task.created_by, `flow:${id}`);
  assert.equal(task.project, 'flow:stop-run-flow');
  const afterStop = await ws.listFlowExecutions(id, { limit: 1 });
  assert.ok(afterStop.rows[0].cancel_requested_at, 'stop sets cancel_requested_at on the running execution');

  const again = await req('POST', `/flows/${id}/requests`, {
    headers: { origin: base },
    json: { kind: 'stop', execution_id: executionId },
  });
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, 'request_open');

  page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /data-stop-run disabled/);
  assert.match(page.text, /Stop already requested\./);
  assert.match(page.text, /Stop requested at .*; waiting for the agent/);

  const finished = new Date(Date.now() + 1000).toISOString();
  const done = await reportRun(id, 'flw_stop_run_1', {
    agent_handle: 'jess',
    flow_version: flow.version,
    trigger: 'manual',
    state: 'done',
    started_at: started,
    finished_at: finished,
    reported_at: finished,
    error: null,
    steps: [{ step_id: 'stp_a', state: 'done', started_at: started, finished_at: finished, output: 'ok' }],
  });
  assert.equal(done.status, 200, done.text);
  page = await req('GET', `/flows/${id}`);
  assert.match(page.text, /Stop requested at .*; agent reported done at /);
});

test('overdue and stale badges show on the list and editor', async () => {
  const overdueId = await createFlow('Overdue flow');
  await saveSchedule(overdueId, {
    enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null, timezone: 'UTC',
  });
  const pastNext = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const reg = await req('POST', `/api/flows/${overdueId}/schedules`, {
    json: {
      agent_handle: 'jess',
      agent_schedule_id: 'cron_overdue',
      cadence_text: 'Daily 09:00 UTC',
      timezone: 'UTC',
      next_run_at: pastNext,
    },
  });
  assert.equal(reg.status, 201, reg.text);
  let page = await req('GET', `/flows/${overdueId}`);
  assert.match(page.text, /data-overdue-badge>Overdue · No run reported since /);
  let list = await req('GET', '/flows');
  assert.match(list.text, /data-overdue-badge>Overdue · No run reported since /);

  const staleId = await createFlow('Stale flow');
  const flow = await apiFlow(staleId);
  const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const report = await reportRun(staleId, 'flw_stale_1', {
    agent_handle: 'jess',
    flow_version: flow.version,
    trigger: 'manual',
    state: 'running',
    started_at: old,
    finished_at: null,
    reported_at: old,
    error: null,
    steps: [{ step_id: 'stp_a', state: 'running', started_at: old }],
  });
  assert.equal(report.status, 200, report.text);
  page = await req('GET', `/flows/${staleId}`);
  assert.match(page.text, /data-stale-badge>Stale · No report since /);
  list = await req('GET', '/flows');
  assert.match(list.text, /data-stale-badge>Stale · No report since /);
});

test('M1 S3/S4 fixes: saved timestamp, list refresh keeps rows, palette skeleton, list view', async () => {
  const id = await createFlow('Fixes flow', { save: false });
  let page = await req('GET', `/flows/${id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-save-state[^>]*>Not saved yet</);
  assert.doesNotMatch(page.text, /data-save-state[^>]*>Saved /);

  const loading = await req('GET', `/flows/${id}?palette=loading`);
  assert.match(loading.text, /flows-palette-skeleton/);
  assert.match(loading.text, /aria-busy="true" aria-label="Loading agents"/);
  assert.match(loading.text, /data-add-step disabled/);

  assert.match(page.text, /data-toggle-list-view aria-pressed="false">List view</);
  assert.match(page.text, /data-list-view hidden/);
  assert.match(page.text, /<th>Input from<\/th><th>Passed to<\/th>/);

  // Prime the list cache with rows, then simulate a refresh failure.
  await req('GET', '/flows');
  const failed = await req('GET', '/flows?state=error');
  assert.equal(failed.status, 200);
  assert.match(failed.text, /Could not load flows\./);
  assert.match(failed.text, /Overdue flow/);
  assert.match(failed.text, /Ask run flow/);

  const asset = await req('GET', '/assets/flows-ui.js');
  assert.equal(asset.status, 200);
  assert.doesNotThrow(() => new vm.Script(asset.text));
  assert.match(asset.text, /data-save-error/);
  assert.match(asset.text, /existing\.remove\(\)/);
  assert.match(asset.text, /Move mode/);
  assert.match(asset.text, /' moved\.'/);
  assert.match(asset.text, /Could not save the schedule request\./);
  assert.match(asset.text, /Could not send the request\. No task is left behind\./);
  assert.match(asset.text, /Creating the request task…/);
  assert.match(asset.text, /Not saved yet/);
  assert.match(asset.text, /toggle-list-view|List view/);
  assert.match(asset.text, /data-list-step-id/);
  assert.match(asset.text, /data-list-field/);
});
