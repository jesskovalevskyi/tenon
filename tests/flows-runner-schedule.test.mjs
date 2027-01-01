// flows-runner --register-schedule: argv the installed openclaw CLI accepts (--cron for a
// 5/6-field expression, --every for a duration), a clear error for anything else, and a
// cli_error answer (exit 0 with {ok:false,error}) must fail the runner, never look like success.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAutomationAddArgs, interpretAutomationAdd, parseScheduleSpec, SCHEDULE_FORMS_HINT,
} from '../scripts/flows-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(REPO_ROOT, 'scripts', 'flows-runner.mjs');

test('parseScheduleSpec: 5- and 6-field cron expressions map to --cron', () => {
  assert.deepEqual(parseScheduleSpec('0 9 * * *'), { flag: '--cron', value: '0 9 * * *' });
  assert.deepEqual(parseScheduleSpec('  0 9 * * 1-5 '), { flag: '--cron', value: '0 9 * * 1-5' });
  assert.deepEqual(parseScheduleSpec('0 0 9 * * *'), { flag: '--cron', value: '0 0 9 * * *' });
  assert.deepEqual(parseScheduleSpec('*/15 * * * *'), { flag: '--cron', value: '*/15 * * * *' });
});

test('parseScheduleSpec: durations map to --every; prose and garbage are rejected', () => {
  assert.deepEqual(parseScheduleSpec('24h'), { flag: '--every', value: '24h' });
  assert.deepEqual(parseScheduleSpec('every 30m'), { flag: '--every', value: '30m' });
  assert.deepEqual(parseScheduleSpec('7d'), { flag: '--every', value: '7d' });
  assert.equal(parseScheduleSpec('Daily 09:00'), null);
  assert.equal(parseScheduleSpec('tomorrow'), null);
  assert.equal(parseScheduleSpec(''), null);
  assert.equal(parseScheduleSpec('0 9 * *'), null);
  assert.equal(parseScheduleSpec('0 9 * * * * *'), null);
});

test('buildAutomationAddArgs: passes --cron / --every, never --schedule, and names the flow', () => {
  const cron = buildAutomationAddArgs({ flowId: 'flw_1', cadenceText: '0 9 * * *', runnerPath: '/r.mjs' });
  assert.ok(cron.args);
  assert.equal(cron.args.includes('--schedule'), false, 'the CLI has no --schedule flag');
  assert.equal(cron.args[cron.args.indexOf('--cron') + 1], '0 9 * * *');
  assert.equal(cron.args[cron.args.indexOf('--name') + 1], 'flow:flw_1');
  assert.equal(cron.args[cron.args.indexOf('--command') + 1], 'node /r.mjs --flow flw_1 --trigger schedule');
  assert.ok(cron.args.includes('--json'));

  const every = buildAutomationAddArgs({ flowId: 'flw_1', cadenceText: 'every 24h', runnerPath: '/r.mjs' });
  assert.equal(every.args[every.args.indexOf('--every') + 1], '24h');

  const bad = buildAutomationAddArgs({ flowId: 'flw_1', cadenceText: 'Daily 09:00', runnerPath: '/r.mjs' });
  assert.equal(bad.args, undefined);
  assert.match(bad.error, /Daily 09:00/);
  assert.ok(bad.error.includes(SCHEDULE_FORMS_HINT));
});

test('interpretAutomationAdd: a cli_error with exit 0 is a failure with the readable message', () => {
  const rejected = interpretAutomationAdd({
    status: 0,
    stdout: JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'OpenClaw does not recognize option "--schedule".' } }),
    stderr: '',
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /does not recognize option/);

  const noJson = interpretAutomationAdd({ status: 0, stdout: 'not json', stderr: '' });
  assert.equal(noJson.ok, false);
  const nonzero = interpretAutomationAdd({ status: 2, stdout: '', stderr: 'boom' });
  assert.equal(nonzero.ok, false);
  assert.match(nonzero.error, /exited 2: boom/);
  const noId = interpretAutomationAdd({ status: 0, stdout: '{"ok":true}', stderr: '' });
  assert.equal(noId.ok, false);
  const ok = interpretAutomationAdd({ status: 0, stdout: '{"id":"290e33d7-084b-4fd9-ba3b-abb693fa431a","name":"flow:flw_1"}', stderr: '' });
  assert.deepEqual(ok, { ok: true, id: '290e33d7-084b-4fd9-ba3b-abb693fa431a' });
});

// --- runner process: real argv + cli_error path against a local server ----------------------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-runner-schedule-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'off';
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_STORE = 'sqlite';
delete process.env.NODE_ENV;
delete process.env.TENON_SURFACE;
delete process.env.K_SERVICE;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function json(method, pathname, body) {
  const res = await fetch(base + pathname, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

const goal = await json('POST', '/api/goals', { title: 'Schedule goal', outcome: 'A schedule exists' });
const flow = await json('POST', '/api/flows', {
  name: 'Schedule flow', goal_id: goal.json.goal.id, runner_agent: 'jess',
  steps: [{ id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'hi', timeout_hours: 1 }],
  edges: [],
});
assert.equal(flow.status, 201);
const flowId = flow.json.flow.id;

function fakeOpenclaw(dir, script) {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'openclaw');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  return dir;
}

// Async spawn: the test's own server runs in this process, so a blocking spawnSync would
// stall the event loop and the runner's GET /api/flows/:id would never be answered.
function runRegister(cadence, binDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, '--flow', flowId, '--register-schedule', cadence], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, TENON_API_URL: base },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('runner: cli_error from openclaw (exit 0) makes --register-schedule fail non-zero', async () => {
  const bin = fakeOpenclaw(path.join(tmpDir, 'bin-cli-error'), `
const args = process.argv.slice(2);
if (args[0] === 'automations') {
  console.log(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'OpenClaw does not recognize option "--schedule".' } }));
  process.exit(0);
}
process.exit(1);
`);
  const res = await runRegister('0 9 * * *', bin);
  assert.notEqual(res.status, 0, 'cli_error must be a non-zero failure');
  assert.match(res.stderr, /does not recognize option/);
});

test('runner: unsupported schedule text fails before calling openclaw, with the accepted forms', async () => {
  const bin = fakeOpenclaw(path.join(tmpDir, 'bin-unsupported'), 'process.exit(1);');
  const res = await runRegister('Daily 09:00', bin);
  assert.notEqual(res.status, 0);
  assert.ok(res.stderr.includes('0 9 * * *'), res.stderr);
  assert.ok(res.stderr.includes('24h'), res.stderr);
});

test('runner: accepted cron registers the schedule with the automation id the CLI returned', async () => {
  const bin = fakeOpenclaw(path.join(tmpDir, 'bin-ok'), `
const args = process.argv.slice(2);
if (args[0] === 'automations' && args[1] === 'add') {
  if (!args.includes('--cron')) { console.log(JSON.stringify({ ok: false, error: { message: 'no --cron' } })); process.exit(0); }
  console.log(JSON.stringify({ id: 'auto_test_1', name: args[args.indexOf('--name') + 1] }));
  process.exit(0);
}
process.exit(1);
`);
  const res = await runRegister('0 9 * * *', bin);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  assert.equal(out.registered, true);
  assert.equal(out.schedule.agent_schedule_id, 'auto_test_1');
  assert.equal(out.schedule.cadence_text, '0 9 * * *');
  assert.equal(out.schedule.status, 'active');
});
