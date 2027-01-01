// Flows M3 UI (auth off, SQLite): run history, run detail graph, live polling,
// timeline toggle and derived agent_missing badge.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-m3-ui-'));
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

async function createFlow(name, { runner = 'jess' } = {}) {
  const created = await req('POST', '/flows/new', {
    headers: { origin: base },
    form: { name, goal_id: 'goal_alpha', runner_agent: runner },
  });
  assert.equal(created.status, 303, created.text);
  const id = created.location.split('/').pop();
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
  const flowRes = await req('GET', `/api/flows/${id}`);
  assert.equal(flowRes.status, 200, flowRes.text);
  return { id, flow: flowRes.json.flow };
}

async function reportRun(flowId, agentExecutionId, body) {
  return req('PUT', `/api/flows/${flowId}/executions/${agentExecutionId}`, { json: body });
}

function doneReport(flow, overrides = {}) {
  return {
    agent_handle: 'jess',
    flow_version: flow.version,
    trigger: 'manual',
    state: 'done',
    started_at: '2026-12-31T01:00:00.000Z',
    finished_at: '2026-12-31T01:02:14.000Z',
    reported_at: '2026-12-31T01:02:15.000Z',
    error: null,
    steps: [
      { step_id: 'stp_a', state: 'done', started_at: '2026-12-31T01:00:05.000Z', finished_at: '2026-12-31T01:00:42.000Z', output: 'Five stories on AI chips and more.', output_chars: 1204, error: null, task_id: null },
      { step_id: 'stp_b', state: 'done', started_at: '2026-12-31T01:00:43.000Z', finished_at: '2026-12-31T01:02:10.000Z', output: 'This week\'s brief.', output_chars: 842, error: null, task_id: 'tsk_step_task' },
    ],
    ...overrides,
  };
}

test('runs tab shows empty, loading and error states', async () => {
  const { id } = await createFlow('M3 empty flow');
  const empty = await req('GET', `/flows/${id}/runs`);
  assert.equal(empty.status, 200, empty.text);
  assert.match(empty.text, /<h1>Runs<\/h1>/);
  assert.match(empty.text, /No runs reported yet\./);
  assert.match(empty.text, /Ask jess to run this flow or register a schedule\./);
  assert.match(empty.text, /href="\/flows\/[^"]+\/runs" aria-current="page">Runs<\/a>/);

  const loading = await req('GET', `/flows/${id}/runs?state=loading`);
  assert.equal(loading.status, 200);
  assert.match(loading.text, /aria-busy="true"/);
  assert.doesNotMatch(loading.text, /No runs reported yet\./);

  const error = await req('GET', `/flows/${id}/runs?state=error`);
  assert.equal(error.status, 200);
  assert.match(error.text, /Could not load runs\./);
  assert.match(error.text, /Retry/);
});

test('runs tab lists reported runs with history fields and failure reason', async () => {
  const { id, flow } = await createFlow('M3 history flow');
  const done = await reportRun(id, 'flw_m3_done', doneReport(flow));
  assert.equal(done.status, 200, done.text);
  const failed = await reportRun(id, 'flw_m3_fail', doneReport(flow, {
    trigger: 'schedule',
    state: 'failed',
    started_at: '2026-12-30T23:00:00.000Z',
    finished_at: '2026-12-30T23:00:41.000Z',
    reported_at: '2026-12-30T23:00:42.000Z',
    error: 'Research timed out',
    steps: [
      { step_id: 'stp_a', state: 'failed', started_at: '2026-12-30T23:00:02.000Z', finished_at: '2026-12-30T23:00:40.000Z', output: null, error: 'Research timed out', task_id: null },
      { step_id: 'stp_b', state: 'pending', started_at: null, finished_at: null, output: null, error: null, task_id: null },
    ],
  }));
  assert.equal(failed.status, 200, failed.text);

  const page = await req('GET', `/flows/${id}/runs`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-run-row="flx_/);
  assert.match(page.text, /Manual/);
  assert.match(page.text, /Schedule/);
  assert.match(page.text, /Done/);
  assert.match(page.text, /Failed/);
  assert.match(page.text, /2 min 14 s/);
  assert.match(page.text, /0 min 41 s/);
  assert.match(page.text, /2\/2/);
  assert.match(page.text, /0\/2/);
  assert.match(page.text, /jess/);
  assert.match(page.text, /Research timed out/);
  assert.match(page.text, /href="\/flows\/[^"]+\/runs\/flx_/);
});

test('run detail shows reported banner, graph, edge chip, step panel and timeline', async () => {
  const { id, flow } = await createFlow('M3 detail flow');
  const reported = await reportRun(id, 'flw_m3_detail', doneReport(flow));
  assert.equal(reported.status, 200, reported.text);
  const execId = reported.json.execution.id;

  const page = await req('GET', `/flows/${id}/runs/${execId}`);
  assert.equal(page.status, 200, page.text);
  // FLOWS-EDGE-01: run-view edge SVG must not be capped by the global svg max-width rule.
  assert.match(page.text, /\.flows-run-edges \{ position: absolute; left: 0; top: 0; max-width: none; height: auto; pointer-events: none; overflow: visible; \}/);
  assert.match(page.text, /Reported by jess\. Tenon did not run this flow\./);
  assert.match(page.text, /data-run-detail/);
  assert.match(page.text, /data-poll-url="\/flows\/[^"]+\/runs\/flx_/);
  assert.match(page.text, /data-run-state="done"/);
  assert.match(page.text, /data-run-step="stp_a"/);
  assert.match(page.text, /data-run-step="stp_b"/);
  assert.match(page.text, /flows-run-card done/);
  assert.match(page.text, /passed 1\.2k chars at/);
  assert.match(page.text, /data-timeline-toggle/);
  assert.match(page.text, /data-run-timeline/);
  assert.match(page.text, /data-run-panel="stp_b"/);
  assert.match(page.text, /from Research · 1\.2k characters/);
  assert.match(page.text, /Five stories on AI chips and more\./);
  assert.match(page.text, /This week&#39;s brief\./);
  assert.match(page.text, /Passed to/);
  assert.match(page.text, /Brief \(/);
  assert.match(page.text, /Open task tsk_step_task/);
  assert.match(page.text, /data-copy-output/);

  const missing = await req('GET', `/flows/${id}/runs/flx_nope`);
  assert.equal(missing.status, 404, missing.text);
  assert.match(missing.text, /No run with id/);
});

test('run detail marks edges not passed yet and shows polling script behaviour', async () => {
  const { id, flow } = await createFlow('M3 partial flow');
  const reported = await reportRun(id, 'flw_m3_partial', doneReport(flow, {
    state: 'running',
    finished_at: null,
    reported_at: '2026-12-31T01:00:30.000Z',
    steps: [
      { step_id: 'stp_a', state: 'done', started_at: '2026-12-31T01:00:05.000Z', finished_at: '2026-12-31T01:00:20.000Z', output: 'Partial output', output_chars: 14, error: null, task_id: null },
      { step_id: 'stp_b', state: 'pending', started_at: null, finished_at: null, output: null, error: null, task_id: null },
    ],
  }));
  assert.equal(reported.status, 200, reported.text);
  const execId = reported.json.execution.id;
  const page = await req('GET', `/flows/${id}/runs/${execId}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-run-state="running"/);
  assert.match(page.text, /not passed yet/);
  assert.match(page.text, /Reconnecting… keeping the last reported state\./);
  assert.match(page.text, /data-reconnecting hidden/);

  const js = await req('GET', '/assets/flows-run.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /application\/javascript/);
  assert.doesNotThrow(() => new vm.Script(js.text));
  assert.match(js.text, /setInterval\(poll, 5000\)/);
  assert.match(js.text, /clearInterval\(timer\)/);
  assert.match(js.text, /visibilitychange/);
  assert.match(js.text, /document\.hidden/);
  assert.match(js.text, /Reconnecting/);
  assert.match(js.text, /data-poll-url/);
  assert.match(js.text, /setTimeline/);
});

test('agent_missing badge renders on flow list and editor header', async () => {
  const { id } = await createFlow('M3 missing agent', { runner: 'ghost' });
  const list = await req('GET', '/flows');
  assert.equal(list.status, 200, list.text);
  assert.match(list.text, /data-agent-missing-badge>Runner agent is not in this workspace/);
  const editor = await req('GET', `/flows/${id}`);
  assert.equal(editor.status, 200, editor.text);
  assert.match(editor.text, /data-agent-missing-badge>Runner agent is not in this workspace/);
});
