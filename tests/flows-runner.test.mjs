// Local runner test: scripts/flows-runner.mjs reports a two-step execution and
// registers a schedule against a real SQLite server with a fake `openclaw` CLI.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateApiKey } from '../lib/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(REPO_ROOT, 'scripts', 'flows-runner.mjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-runner-'));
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
  return { status: res.status, json, text };
}

const markerPath = path.join(tmpDir, 'paused.txt');
const binDir = path.join(tmpDir, 'bin');
fs.mkdirSync(binDir, { recursive: true });
const fakeOpenclaw = path.join(binDir, 'openclaw');
fs.writeFileSync(fakeOpenclaw, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'agent') {
  const agent = args[args.indexOf('--agent') + 1];
  const msg = args[args.indexOf('-m') + 1] || '';
  let text;
  if (agent === 'researcher') text = 'RESEARCH: ' + msg.slice(0, 24);
  else text = msg.includes('Input from Researcher (stp_research):') && msg.includes('RESEARCH') ? 'BRIEF: GOT_INPUT' : 'BRIEF: NO_INPUT';
  console.log(JSON.stringify({ text }));
  process.exit(0);
}
if (args[0] === 'automations' && args[1] === 'add') {
  console.log(JSON.stringify({ id: 'auto_test_1' }));
  process.exit(0);
}
if (args[0] === 'automations' && args[1] === 'pause') {
  fs.writeFileSync(process.env.FAKE_OPENCLAW_MARKER || '/tmp/paused', 'paused ' + args[2]);
  console.log('paused');
  process.exit(0);
}
console.error('unknown command');
process.exit(1);
`, { mode: 0o755 });

function runRunner(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TENON_API_URL: base,
        TENON_API_KEY: key,
        TENON_AGENT: 'jess',
        FAKE_OPENCLAW_MARKER: markerPath,
        ...extraEnv,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const owner = await store.upsertUser({
  googleSub: 'sub_runner_owner', email: 'runner-owner@example.com', name: 'Runner Owner',
  now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_runner', name: 'Runner', slug: 'runner', ownerUserId: owner.id, createdBy: 'test',
});
const generated = generateApiKey();
await store.createApiKey({
  id: 'key_runner', workspaceId: 'ws_runner', keyHash: generated.keyHash,
  prefix: generated.prefix, label: 'runner', scopes: null, createdBy: 'test',
  now: new Date().toISOString(),
});
const key = generated.key;

const goalRes = await api('POST', '/api/goals', {
  title: 'Weekly brief', outcome: 'Brief lands', kind: 'standing',
  condition: 'A brief is delivered every week', cadence_days: 7,
}, key);
assert.equal(goalRes.status, 201, goalRes.text);
const goalId = goalRes.json.goal.id;

const flowRes = await api('POST', '/api/flows', {
  name: 'Weekly news analysis',
  goal_id: goalId,
  runner_agent: 'jess',
  steps: [
    { id: 'stp_research', name: 'Researcher', agent_handle: 'researcher', prompt: 'Last 24h of AI/tech news', timeout_hours: 1 },
    { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Turn the research into a short brief', timeout_hours: 1 },
  ],
  edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
  desired_schedule: {
    enabled: true, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
    timezone: 'America/Los_Angeles',
  },
}, key);
assert.equal(flowRes.status, 201, flowRes.text);
const flow = flowRes.json.flow;

test('runner reports a two-step manual execution with predecessor output', async () => {
  const res = await runRunner(['--flow', flow.id, '--trigger', 'manual', '--request-task-id', 'tsk_req_1']);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  assert.equal(out.state, 'done');
  assert.equal(out.steps, 2);

  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, key);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.executions.length, 1);
  const exec = list.json.executions[0];
  assert.equal(exec.state, 'done');
  assert.equal(exec.trigger, 'manual');
  assert.equal(exec.request_task_id, 'tsk_req_1');
  assert.equal(exec.reported_by, 'jess');
  assert.equal(exec.steps_done, 2);
  assert.equal(exec.steps_total, 2);

  const detail = await api('GET', `/api/flows/${flow.id}/executions/${exec.id}`, undefined, key);
  assert.equal(detail.status, 200, detail.text);
  assert.match(detail.json.steps[0].output, /^RESEARCH:/);
  assert.equal(detail.json.steps[1].output, 'BRIEF: GOT_INPUT');
  assert.ok(detail.json.steps[0].started_at);
  assert.ok(detail.json.steps[0].finished_at);
  assert.equal(detail.json.execution.inconsistent, false);
});

test('runner registers a schedule and a scheduled run carries the schedule id', async () => {
  const reg = await runRunner([
    '--flow', flow.id,
    '--register-schedule', 'Daily 09:00 America/Los_Angeles',
    '--next-run-at', '2027-01-01T17:00:00Z',
  ]);
  assert.equal(reg.status, 0, `stdout=${reg.stdout}\nstderr=${reg.stderr}`);
  const regOut = JSON.parse(reg.stdout.trim().split('\n').pop());
  assert.equal(regOut.registered, true);
  assert.equal(regOut.schedule.agent_schedule_id, 'auto_test_1');
  assert.equal(regOut.schedule.status, 'active');

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, key);
  const active = detail.json.flow.schedules.filter((s) => s.status === 'active');
  assert.equal(active.length, 1);
  assert.equal(active[0].id, regOut.schedule.id);

  const run = await runRunner(['--flow', flow.id, '--trigger', 'schedule']);
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, key);
  assert.equal(list.json.executions.length, 2);
  const scheduled = list.json.executions[0];
  assert.equal(scheduled.trigger, 'schedule');
  assert.equal(scheduled.schedule_id, active[0].id);
});

test('runner reports nothing and pauses the automation when desired_schedule is off', async () => {
  const patched = await api('PATCH', `/api/flows/${flow.id}`, {
    desired_schedule: {
      enabled: false, cadence: 'daily', time: '09:00', day_of_week: null, day_of_month: null,
      timezone: 'America/Los_Angeles',
    },
  }, key);
  assert.equal(patched.status, 200, patched.text);

  const before = await api('GET', `/api/flows/${flow.id}/executions`, undefined, key);
  const res = await runRunner(['--flow', flow.id, '--trigger', 'schedule']);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(fs.existsSync(markerPath), true, 'automation pause was invoked');
  const afterRun = await api('GET', `/api/flows/${flow.id}/executions`, undefined, key);
  assert.equal(afterRun.json.executions.length, before.json.executions.length, 'no run reported');
});

test('runner stops on an archived flow and revokes its schedule', async () => {
  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, key);
  const active = detail.json.flow.schedules.find((s) => s.status === 'active');
  const del = await api('DELETE', `/api/flows/${flow.id}`, undefined, key);
  assert.equal(del.status, 200, del.text);

  const res = await runRunner(['--flow', flow.id, '--trigger', 'schedule', '--schedule-id', active.id]);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /archived|not found/);
});
