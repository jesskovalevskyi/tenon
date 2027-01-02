// Flows showcase backend tests (spec 2027-01-01-flows-showcase-spec.md §1-§3):
// start node, User node runner reporting, public read/import and hard permission rules.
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-showcase-'));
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

async function api(method, pathname, body, key, extraHeaders = {}) {
  const headers = { ...extraHeaders };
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

const now = new Date().toISOString();
const owner = await store.upsertUser({
  googleSub: 'sub_show_owner', email: 'show-owner@example.com', name: 'Show Owner', now,
});
const admin = await store.upsertUser({
  googleSub: 'sub_show_admin', email: 'show-admin@example.com', name: 'Show Admin', now,
});
const editor = await store.upsertUser({
  googleSub: 'sub_show_editor', email: 'show-editor@example.com', name: 'Show Editor', now,
});
const importerOwner = await store.upsertUser({
  googleSub: 'sub_show_import_owner', email: 'show-import-owner@example.com', name: 'Import Owner', now,
});
const importerEditor = await store.upsertUser({
  googleSub: 'sub_show_import_editor', email: 'show-import-editor@example.com', name: 'Import Editor', now,
});
const otherOwner = await store.upsertUser({
  googleSub: 'sub_show_other_owner', email: 'show-other-owner@example.com', name: 'Other Owner', now,
});

await store.createWorkspace({
  id: 'ws_show', name: 'Showcase Workspace', slug: 'showcase', ownerUserId: owner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_show_import', name: 'Importer Workspace', slug: 'importer', ownerUserId: importerOwner.id, createdBy: 'test',
});
await store.createWorkspace({
  id: 'ws_show_other', name: 'Other Workspace', slug: 'other-show', ownerUserId: otherOwner.id, createdBy: 'test',
});
store.db.prepare(
  "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?)"
).run('ws_show', admin.id, now);
store.db.prepare(
  "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)"
).run('ws_show', editor.id, now);
store.db.prepare(
  "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)"
).run('ws_show_import', importerEditor.id, now);

async function makeKey(workspaceId, createdBy, scopes = null, label = 'key') {
  const generated = generateApiKey();
  const id = `key_${workspaceId}_${seq}_${Math.random().toString(36).slice(2, 8)}`;
  await store.createApiKey({
    id, workspaceId, keyHash: generated.keyHash, prefix: generated.prefix,
    label, scopes, createdBy, now: new Date().toISOString(),
  });
  return generated.key;
}

const ownerKey = await makeKey('ws_show', owner.email, null, 'owner');
const adminKey = await makeKey('ws_show', admin.email, null, 'admin');
const editorKey = await makeKey('ws_show', editor.email, null, 'editor');
const importKey = await makeKey('ws_show_import', importerOwner.email, null, 'import-owner');
const importEditorKey = await makeKey('ws_show_import', importerEditor.email, null, 'import-editor');
const otherKey = await makeKey('ws_show_other', otherOwner.email, null, 'other');

async function goalFor(key, title = 'Showcase goal') {
  const res = await api('POST', '/api/goals', { title: uniq(title), outcome: 'Flow lands' }, key);
  assert.equal(res.status, 201, res.text);
  return res.json.goal.id;
}
const goalId = await goalFor(ownerKey);
const importGoalId = await goalFor(importKey, 'Import goal');

function simpleFlowBody(extra = {}) {
  return {
    name: uniq('Showcase flow'),
    goal_id: goalId,
    runner_agent: 'jess',
    description: 'A flow for the showcase',
    steps: [
      { id: 'stp_research', name: 'Research', agent_handle: 'researcher', prompt: 'Research it', timeout_hours: 1 },
      { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Write it', timeout_hours: 1 },
    ],
    edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_brief' }],
    ...extra,
  };
}

async function createFlow(extra = {}, key = ownerKey) {
  const res = await api('POST', '/api/flows', simpleFlowBody(extra), key);
  assert.equal(res.status, 201, res.text);
  return res.json.flow;
}

// --- Fake openclaw CLI for runner tests -------------------------------------
const binDir = path.join(tmpDir, 'bin');
fs.mkdirSync(binDir, { recursive: true });
const callLog = path.join(tmpDir, 'calls.log');
const fakeOpenclaw = path.join(binDir, 'openclaw');
fs.writeFileSync(fakeOpenclaw, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.FAKE_CALL_LOG;
if (args[0] === 'agent') {
  const agent = args[args.indexOf('--agent') + 1];
  const msg = args[args.indexOf('-m') + 1] || '';
  if (log) fs.appendFileSync(log, 'AGENT ' + agent + '\\n');
  console.log(JSON.stringify({ text: 'OUT_' + agent + '_' + (msg.includes('Second') ? 'SECOND' : 'FIRST') }));
  process.exit(0);
}
if (args[0] === 'message' && args[1] === 'send') {
  const msg = args[args.indexOf('--message') + 1] || '';
  if (log) fs.appendFileSync(log, 'DELIVER ' + JSON.stringify({ msg, args }) + '\\n');
  if (process.env.FAIL_DELIVERY === '1') {
    console.error('channel down');
    process.exit(1);
  }
  console.log(JSON.stringify({ id: 'msg_123' }));
  process.exit(0);
}
console.error('unknown command');
process.exit(1);
`, { mode: 0o755 });

function runRunner(flowId, extraEnv = {}, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, '--flow', flowId, '--trigger', 'manual', ...extraArgs], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        TENON_API_URL: base,
        TENON_API_KEY: ownerKey,
        TENON_AGENT: 'jess',
        FAKE_CALL_LOG: callLog,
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

// --- Start node -------------------------------------------------------------

test('start node: default root on create, read, update, legacy default and runner round trip', async () => {
  // Explicit definition shape with start_step_id inside the definition.
  const created = await api('POST', '/api/flows', {
    name: uniq('Start flow'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [
      { id: 'stp_late', name: 'Late', agent_handle: 'jess', prompt: 'Second', timeout_hours: 1 },
      { id: 'stp_start', name: 'Start', agent_handle: 'jess', prompt: 'First', timeout_hours: 1 },
    ],
    edges: [{ from_step_id: 'stp_start', to_step_id: 'stp_late' }],
  }, ownerKey);
  assert.equal(created.status, 201, created.text);
  let flow = created.json.flow;
  assert.equal(flow.definition.start_step_id, 'stp_start', 'default is the first root step in steps order');
  assert.equal(flow.start_defaulted, undefined);

  const read = await api('GET', `/api/flows/${flow.id}`, undefined, ownerKey);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.flow.definition.start_step_id, 'stp_start');

  // Update via the definition object (start stays settable inside the definition).
  const patched = await api('PATCH', `/api/flows/${flow.id}`, {
    definition: {
      steps: [
        { id: 'stp_start', name: 'Start', agent_handle: 'jess', prompt: 'First', timeout_hours: 1 },
        { id: 'stp_late', name: 'Late', agent_handle: 'jess', prompt: 'Second', timeout_hours: 1 },
        { id: 'stp_end', name: 'End', agent_handle: 'jess', prompt: 'Third', timeout_hours: 1 },
      ],
      edges: [
        { from_step_id: 'stp_start', to_step_id: 'stp_late' },
        { from_step_id: 'stp_late', to_step_id: 'stp_end' },
      ],
      start_step_id: 'stp_start',
    },
  }, ownerKey);
  assert.equal(patched.status, 200, patched.text);
  flow = patched.json.flow;
  assert.equal(flow.definition.start_step_id, 'stp_start');
  assert.equal(flow.version, 2);

  // Top-level start_step_id is misplaced (400).
  const misplacedCreate = await api('POST', '/api/flows', simpleFlowBody({ start_step_id: 'stp_research' }), ownerKey);
  assert.equal(misplacedCreate.status, 400, misplacedCreate.text);
  assert.equal(misplacedCreate.json.code, 'start_step_misplaced');
  const misplacedPatch = await api('PATCH', `/api/flows/${flow.id}`, { start_step_id: 'stp_start' }, ownerKey);
  assert.equal(misplacedPatch.status, 400, misplacedPatch.text);
  assert.equal(misplacedPatch.json.code, 'start_step_misplaced');

  // Run from the start step.
  fs.writeFileSync(callLog, '');
  const run = await runRunner(flow.id);
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(out.state, 'done');
  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, ownerKey);
  assert.equal(list.status, 200, list.text);
  const detail = await api('GET', `/api/flows/${flow.id}/executions/${list.json.executions[0].id}`, undefined, ownerKey);
  assert.equal(detail.json.execution.state, 'done');
  assert.deepEqual(detail.json.steps.map((s) => s.step_id), ['stp_start', 'stp_late', 'stp_end']);
  assert.equal(detail.json.steps[0].output, 'OUT_jess_FIRST');
  assert.equal(detail.json.steps[1].output, 'OUT_jess_SECOND');

  // Legacy flow without start_step_id: read returns default + start_defaulted true,
  // and the next save stores it.
  const ws = store.forWorkspace('ws_show');
  const legacy = await ws.createFlow({
    id: `flw_legacy_${Date.now()}`,
    name: uniq('Legacy flow'),
    goal_id: goalId,
    runner_agent: 'jess',
    definition: {
      steps: [
        { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A', timeout_hours: 1 },
        { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B', timeout_hours: 1 },
      ],
      edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
    },
    now: new Date().toISOString(),
  });
  const legacyRead = await api('GET', `/api/flows/${legacy.id}`, undefined, ownerKey);
  assert.equal(legacyRead.status, 200, legacyRead.text);
  assert.equal(legacyRead.json.flow.definition.start_step_id, 'stp_a');
  assert.equal(legacyRead.json.flow.start_defaulted, true);
  const legacySave = await api('PATCH', `/api/flows/${legacy.id}`, {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A', timeout_hours: 1 },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B', timeout_hours: 1 },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
  }, ownerKey);
  assert.equal(legacySave.status, 200, legacySave.text);
  const stored = await ws.getFlowRow(legacy.id);
  assert.equal(stored.definition.start_step_id, 'stp_a');
  const legacyRead2 = await api('GET', `/api/flows/${legacy.id}`, undefined, ownerKey);
  assert.equal(legacyRead2.json.flow.start_defaulted, undefined);
});

test('start validation tokens: not_found, required, is_user, not_root, step_no_input, step_unreachable', async () => {
  const baseSteps = [
    { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A' },
    { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
  ];
  const notFound = await api('POST', '/api/flows', {
    name: uniq('Bad start'), goal_id: goalId, runner_agent: 'jess',
    definition: { steps: baseSteps, edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }], start_step_id: 'stp_missing' },
  }, ownerKey);
  assert.equal(notFound.status, 422, notFound.text);
  assert.ok(notFound.json.details.errors.includes('start_step_not_found'));

  const required = await api('POST', '/api/flows', {
    name: uniq('Null start'), goal_id: goalId, runner_agent: 'jess',
    definition: { steps: baseSteps, edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }], start_step_id: null },
  }, ownerKey);
  assert.equal(required.status, 422, required.text);
  assert.ok(required.json.details.errors.includes('start_step_required'));

  const notRoot = await api('POST', '/api/flows', {
    name: uniq('Non-root start'), goal_id: goalId, runner_agent: 'jess',
    definition: { steps: baseSteps, edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }], start_step_id: 'stp_b' },
  }, ownerKey);
  assert.equal(notRoot.status, 422, notRoot.text);
  assert.ok(notRoot.json.details.errors.includes('start_step_not_root'));

  const userStart = await api('POST', '/api/flows', {
    name: uniq('User start'), goal_id: goalId, runner_agent: 'jess',
    definition: {
      steps: [
        { id: 'stp_u', kind: 'user', name: 'Deliver' },
        { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A' },
      ],
      edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_u' }],
      start_step_id: 'stp_u',
    },
  }, ownerKey);
  assert.equal(userStart.status, 422, userStart.text);
  assert.ok(userStart.json.details.errors.includes('start_step_is_user'));

  const multiRoot = await api('POST', '/api/flows', {
    name: uniq('Two roots'), goal_id: goalId, runner_agent: 'jess',
    definition: { steps: baseSteps, edges: [] },
  }, ownerKey);
  assert.equal(multiRoot.status, 422, multiRoot.text);
  assert.ok(multiRoot.json.details.errors.includes('step_no_input'));
  assert.ok(multiRoot.json.details.errors.includes('step_unreachable'));
});

test('user node validation: no agent fields, terminal, at least one input', async () => {
  const withFields = await api('POST', '/api/flows', {
    name: uniq('User fields'), goal_id: goalId, runner_agent: 'jess',
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A' },
      { id: 'stp_u', kind: 'user', name: 'Deliver', prompt: 'not allowed', agent_handle: 'jess', timeout_hours: 2 },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_u' }],
  }, ownerKey);
  assert.equal(withFields.status, 422, withFields.text);
  assert.ok(withFields.json.details.errors.includes('user_step_fields'));

  const terminal = await api('POST', '/api/flows', {
    name: uniq('User terminal'), goal_id: goalId, runner_agent: 'jess',
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A' },
      { id: 'stp_u', kind: 'user', name: 'Deliver' },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
    ],
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_u' },
      { from_step_id: 'stp_u', to_step_id: 'stp_b' },
    ],
  }, ownerKey);
  assert.equal(terminal.status, 422, terminal.text);
  assert.ok(terminal.json.details.errors.includes('user_step_terminal'));

  const noInput = await api('POST', '/api/flows', {
    name: uniq('User no input'), goal_id: goalId, runner_agent: 'jess',
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A' },
      { id: 'stp_u', kind: 'user', name: 'Deliver' },
    ],
    edges: [],
  }, ownerKey);
  assert.equal(noInput.status, 422, noInput.text);
  assert.ok(noInput.json.details.errors.includes('step_no_input'));

  // A lone User node would default to the start; it has no input and cannot be start.
  const onlyUser = await api('POST', '/api/flows', {
    name: uniq('Only user'), goal_id: goalId, runner_agent: 'jess',
    steps: [{ id: 'stp_u', kind: 'user', name: 'Deliver' }],
    edges: [],
  }, ownerKey);
  assert.equal(onlyUser.status, 422, onlyUser.text);
  assert.ok(onlyUser.json.details.errors.includes('start_step_is_user'));
  assert.ok(onlyUser.json.details.errors.includes('step_no_input'));
});

// --- User node runner -------------------------------------------------------

function userFlowBody(extra = {}) {
  return {
    name: uniq('User flow'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'First', timeout_hours: 1 },
      { id: 'stp_b', name: 'B', agent_handle: 'researcher', prompt: 'Second', timeout_hours: 1 },
      { id: 'stp_u', kind: 'user', name: 'Send to user' },
    ],
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_b' },
      { from_step_id: 'stp_a', to_step_id: 'stp_u' },
      { from_step_id: 'stp_b', to_step_id: 'stp_u' },
    ],
    ...extra,
  };
}

test('user node run: runner delivers concatenated input and reports delivered_at/delivery_ref', async () => {
  const created = await api('POST', '/api/flows', userFlowBody(), ownerKey);
  assert.equal(created.status, 201, created.text);
  const flow = created.json.flow;
  const userStep = flow.definition.steps.find((s) => s.id === 'stp_u');
  assert.deepEqual(Object.keys(userStep).sort(), ['id', 'kind', 'metadata', 'name']);
  assert.equal(userStep.kind, 'user');

  fs.writeFileSync(callLog, '');
  const run = await runRunner(flow.id);
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(out.state, 'done');

  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, ownerKey);
  const detail = await api('GET', `/api/flows/${flow.id}/executions/${list.json.executions[0].id}`, undefined, ownerKey);
  assert.equal(detail.json.execution.state, 'done');
  const steps = new Map(detail.json.steps.map((s) => [s.step_id, s]));
  const user = steps.get('stp_u');
  assert.equal(user.state, 'done');
  assert.equal(user.output, 'OUT_jess_FIRST\n\nOUT_researcher_SECOND');
  assert.ok(user.delivered_at && Number.isFinite(Date.parse(user.delivered_at)));
  assert.equal(user.delivery_ref, 'msg_123');
  assert.ok(user.started_at && user.finished_at);
  assert.equal(user.task_id, null);

  const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n');
  const agentCalls = calls.filter((l) => l.startsWith('AGENT '));
  assert.deepEqual(agentCalls.sort(), ['AGENT jess', 'AGENT researcher'], 'no agent is called for the User node');
  const deliver = calls.find((l) => l.startsWith('DELIVER '));
  const delivered = JSON.parse(deliver.slice('DELIVER '.length));
  assert.equal(delivered.msg, 'OUT_jess_FIRST\n\nOUT_researcher_SECOND');
});

test('user node run: failed delivery fails the run and marks the user step failed', async () => {
  const flow = await createFlow({
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'First', timeout_hours: 1 },
      { id: 'stp_u', kind: 'user', name: 'Send to user' },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_u' }],
  });
  const run = await runRunner(flow.id, { FAIL_DELIVERY: '1' });
  assert.notEqual(run.status, 0);
  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, ownerKey);
  const detail = await api('GET', `/api/flows/${flow.id}/executions/${list.json.executions[0].id}`, undefined, ownerKey);
  assert.equal(detail.json.execution.state, 'failed');
  assert.ok(detail.json.execution.error);
  const user = detail.json.steps.find((s) => s.step_id === 'stp_u');
  assert.equal(user.state, 'failed');
  assert.ok(user.error);
  assert.equal(user.delivered_at, null);
});

// --- Public mode ------------------------------------------------------------

test('is_public: owner/admin only, no version bump, list/detail/sync include it, unpublish immediate', async () => {
  const flow = await createFlow();
  assert.equal(flow.is_public, false);
  const list0 = await api('GET', '/api/flows', undefined, ownerKey);
  assert.equal(list0.json.flows.find((f) => f.id === flow.id).is_public, false);

  // Editor can edit the flow but cannot change visibility.
  const editorEdit = await api('PATCH', `/api/flows/${flow.id}`, { description: 'Edited by editor' }, editorKey);
  assert.equal(editorEdit.status, 200, editorEdit.text);
  const editorPublish = await api('PATCH', `/api/flows/${flow.id}`, { is_public: true }, editorKey);
  assert.equal(editorPublish.status, 403, editorPublish.text);

  const versionBefore = editorEdit.json.flow.version;
  const updatedBefore = editorEdit.json.flow.updated_at;
  await new Promise((r) => setTimeout(r, 5));
  const published = await api('PATCH', `/api/flows/${flow.id}`, { is_public: true }, ownerKey);
  assert.equal(published.status, 200, published.text);
  assert.equal(published.json.flow.is_public, true);
  assert.equal(published.json.flow.version, versionBefore, 'toggling public does not bump version');
  assert.notEqual(published.json.flow.updated_at, updatedBefore, 'toggling public bumps updated_at');
  assert.ok(published.json.flow.published_at);

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, ownerKey);
  assert.equal(detail.json.flow.is_public, true);
  const list = await api('GET', '/api/flows', undefined, ownerKey);
  assert.equal(list.json.flows.find((f) => f.id === flow.id).is_public, true);
  const sync = await api('GET', '/api/flows?updated_since=2020-01-01T00:00:00Z', undefined, ownerKey);
  assert.equal(sync.json.flows.find((f) => f.id === flow.id).is_public, true);

  // Admin can toggle as well.
  const adminToggle = await api('PATCH', `/api/flows/${flow.id}`, { is_public: false }, adminKey);
  assert.equal(adminToggle.status, 200, adminToggle.text);
  assert.equal(adminToggle.json.flow.is_public, false);

  // Public read 404s while unpublished.
  const pubOff = await api('GET', `/api/public/flows/${flow.id}`);
  assert.equal(pubOff.status, 404, pubOff.text);

  const republished = await api('PATCH', `/api/flows/${flow.id}`, { is_public: true }, ownerKey);
  assert.equal(republished.status, 200, republished.text);
  const pubOn = await api('GET', `/api/public/flows/${flow.id}`);
  assert.equal(pubOn.status, 200, pubOn.text);

  // Owner unpublish is immediate.
  const unpublished = await api('PATCH', `/api/flows/${flow.id}`, { is_public: false }, ownerKey);
  assert.equal(unpublished.status, 200, unpublished.text);
  const pubGone = await api('GET', `/api/public/flows/${flow.id}`);
  assert.equal(pubGone.status, 404, pubGone.text);
});

test('public read API/page: payload fields, cache, no CORS wildcard, 405, archived 404, page content', async () => {
  const flow = await createFlow({
    name: 'Public showcase',
    description: 'A public flow description',
    metadata: { showcase_secret_key: 'metadata-value' },
    steps: [
      {
        id: 'stp_research', name: 'Research', agent_handle: 'researcher', prompt: 'Public prompt text',
        timeout_hours: 1, metadata: { step_secret: 'step-metadata-value' },
      },
      { id: 'stp_u', kind: 'user', name: 'Send to user' },
    ],
    edges: [{ from_step_id: 'stp_research', to_step_id: 'stp_u' }],
  });
  const layoutRes = await api('PATCH', `/api/flows/${flow.id}`, {
    layout: { stp_research: { x: 40, y: 60 }, stp_u: { x: 360, y: 60 } },
  }, ownerKey);
  assert.equal(layoutRes.status, 200, layoutRes.text);
  const pub = await api('PATCH', `/api/flows/${flow.id}`, { is_public: true }, ownerKey);
  assert.equal(pub.status, 200, pub.text);

  const res = await api('GET', `/api/public/flows/${flow.id}`);
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('cache-control') || '', /public, max-age=60/);
  assert.equal(res.headers.get('access-control-allow-origin'), null, 'no CORS wildcard');
  const payload = res.json;
  assert.equal(payload.id, flow.id);
  assert.equal(payload.name, 'Public showcase');
  assert.equal(payload.description, 'A public flow description');
  assert.equal(payload.version, 1);
  assert.equal(payload.author.workspace_name, 'Showcase Workspace');
  assert.ok(payload.published_at);
  assert.equal(payload.definition.start_step_id, 'stp_research');
  assert.equal(payload.definition.steps[0].kind, 'agent');
  assert.equal(payload.definition.steps[0].agent_handle, 'researcher');
  assert.equal(payload.definition.steps[0].prompt, 'Public prompt text');
  assert.deepEqual(payload.definition.steps[0].metadata, { step_secret: 'step-metadata-value' });
  assert.equal(payload.definition.steps[1].kind, 'user');
  assert.equal(payload.definition.steps[1].agent_handle, undefined);
  assert.equal(payload.definition.steps[1].prompt, undefined);
  assert.deepEqual(payload.metadata, { showcase_secret_key: 'metadata-value' });
  assert.deepEqual(payload.layout, { stp_research: { x: 40, y: 60 }, stp_u: { x: 360, y: 60 } });

  const raw = res.text;
  for (const forbidden of [
    'workspace_id', 'goal_id', 'goal_title', 'runner_agent', 'created_by', 'archived_at',
    'desired_schedule', 'schedules', 'executions', 'members',
  ]) {
    assert.equal(raw.includes(forbidden), false, `public payload must not contain ${forbidden}`);
  }
  assert.equal(raw.includes('ws_show'), false, 'public payload must not contain the workspace id');
  assert.equal(raw.includes('"slug"'), false, 'public payload must not contain the workspace slug');

  // HEAD and method rules.
  const head = await api('HEAD', `/api/public/flows/${flow.id}`);
  assert.equal(head.status, 200, head.text);
  assert.equal(head.text, '');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const m = await api(method, `/api/public/flows/${flow.id}`, method === 'DELETE' ? undefined : {});
    assert.equal(m.status, 405, `${method}: ${m.text}`);
  }
  // No public execute endpoint.
  const exec = await api('POST', `/api/public/flows/${flow.id}/executions`, { state: 'running' });
  assert.equal(exec.status, 404, exec.text);

  // Public page HTML.
  const page = await api('GET', `/public/flows/${flow.id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.headers.get('cache-control') || '', /public, max-age=60/);
  assert.ok(page.text.includes('Public flow'));
  assert.ok(page.text.includes('Public showcase'));
  assert.ok(page.text.includes('A public flow description'));
  assert.match(page.text, /<span class="flows-public-version">v1<\/span>/);
  assert.ok(page.text.includes('Published by Showcase Workspace'));
  assert.ok(page.text.includes('researcher'));
  assert.ok(page.text.includes('Public prompt text'));
  assert.ok(page.text.includes('Import flow'));
  assert.ok(page.text.includes('START'));
  assert.ok(page.text.includes('Delivers to user'));
  assert.equal(page.text.includes('metadata-value'), false, 'raw metadata is not rendered');
  assert.equal(page.text.includes('step-metadata-value'), false, 'raw step metadata is not rendered');
  for (const forbidden of ['Save', 'Delete flow', 'Ask agent to run', 'schedule', 'Runs']) {
    assert.equal(page.text.includes(forbidden), false, `public page must not show ${forbidden}`);
  }
  const pageHead = await api('HEAD', `/public/flows/${flow.id}`);
  assert.equal(pageHead.status, 200, pageHead.text);

  // Archived flow 404s even while is_public.
  const del = await api('DELETE', `/api/flows/${flow.id}`, undefined, ownerKey);
  assert.equal(del.status, 200, del.text);
  const archivedApi = await api('GET', `/api/public/flows/${flow.id}`);
  assert.equal(archivedApi.status, 404, archivedApi.text);
  const archivedPage = await api('GET', `/public/flows/${flow.id}`);
  assert.equal(archivedPage.status, 404, archivedPage.text);
});

// --- Import -----------------------------------------------------------------

test('import: requires Idempotency-Key, copies definition+metadata only, sets runner_agent first agent step, replays same flow', async () => {
  const source = await createFlow({
    name: 'Importable flow',
    description: 'Copy me',
    metadata: { flow_meta: 'copied' },
    steps: [
      {
        id: 'stp_first', name: 'First agent', agent_handle: 'researcher', prompt: 'Research',
        timeout_hours: 2, metadata: { step_meta: 'copied-step' },
      },
      { id: 'stp_user', kind: 'user', name: 'Deliver' },
    ],
    edges: [{ from_step_id: 'stp_first', to_step_id: 'stp_user' }],
  });
  // Source has layout, a schedule, an execution, and runner_agent jess (first agent step is researcher).
  await api('PATCH', `/api/flows/${source.id}`, { layout: { stp_first: { x: 10, y: 20 } } }, ownerKey);
  const sched = await api('POST', `/api/flows/${source.id}/schedules`, {
    agent_handle: 'jess', agent_schedule_id: 'auto_import_src', cadence_text: 'Daily 09:00 UTC', timezone: 'UTC',
  }, ownerKey);
  assert.ok(sched.status === 201 || sched.status === 200, sched.text);
  const execRes = await api('PUT', `/api/flows/${source.id}/executions/exec_import_src`, {
    agent_handle: 'jess', trigger: 'manual', flow_version: 1, state: 'done',
    started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
    reported_at: new Date().toISOString(), steps: [{ step_id: 'stp_first', state: 'done', output: 'x' }],
  }, ownerKey);
  assert.equal(execRes.status, 200, execRes.text);
  const pub = await api('PATCH', `/api/flows/${source.id}`, { is_public: true }, ownerKey);
  assert.equal(pub.status, 200, pub.text);
  const sourceBefore = await api('GET', `/api/flows/${source.id}`, undefined, ownerKey);

  // Missing Idempotency-Key -> 400.
  const noKey = await api('POST', '/api/flows/import', {
    public_flow_id: source.id, workspace_id: 'ws_show_import', goal_id: importGoalId,
  }, importKey);
  assert.equal(noKey.status, 400, noKey.text);
  assert.equal(noKey.json.code, 'idempotency_key_required');

  // Editor in the target workspace cannot import.
  const editorImport = await api('POST', '/api/flows/import', {
    public_flow_id: source.id, workspace_id: 'ws_show_import', goal_id: importGoalId,
  }, importEditorKey, { 'Idempotency-Key': 'imp-editor' });
  assert.equal(editorImport.status, 403, editorImport.text);

  // Non-public id -> 404.
  const privateFlow = await createFlow();
  const privImport = await api('POST', '/api/flows/import', {
    public_flow_id: privateFlow.id, workspace_id: 'ws_show_import', goal_id: importGoalId,
  }, importKey, { 'Idempotency-Key': 'imp-private' });
  assert.equal(privImport.status, 404, privImport.text);

  const imported = await api('POST', '/api/flows/import', {
    public_flow_id: source.id, workspace_id: 'ws_show_import', goal_id: importGoalId,
  }, importKey, { 'Idempotency-Key': 'imp-1' });
  assert.equal(imported.status, 201, imported.text);
  const flow = imported.json.flow;
  assert.notEqual(flow.id, source.id);
  assert.equal(flow.workspace_id, 'ws_show_import');
  assert.equal(flow.version, 1);
  assert.equal(flow.is_public, false);
  assert.equal(flow.desired_schedule, null);
  assert.equal(flow.goal_id, importGoalId);
  assert.equal(flow.created_by, importerOwner.email);
  assert.equal(flow.runner_agent, 'researcher', 'runner_agent is the first agent step handle, not source runner_agent');
  assert.equal(flow.name, 'Importable flow');
  assert.equal(flow.description, 'Copy me');
  assert.deepEqual(flow.metadata, { flow_meta: 'copied' });
  assert.equal(flow.definition.start_step_id, 'stp_first');
  assert.equal(flow.definition.steps.length, 2);
  assert.equal(flow.definition.steps[0].kind, 'agent');
  assert.equal(flow.definition.steps[0].agent_handle, 'researcher');
  assert.equal(flow.definition.steps[0].prompt, 'Research');
  assert.equal(flow.definition.steps[0].timeout_hours, 2);
  assert.deepEqual(flow.definition.steps[0].metadata, { step_meta: 'copied-step' });
  assert.equal(flow.definition.steps[1].kind, 'user');
  assert.deepEqual(flow.layout, {}, 'layout is not copied');
  assert.deepEqual(flow.schedules, [], 'schedules are not copied');
  assert.equal(flow.last_execution, null, 'executions are not copied');
  assert.equal(flow.versions.length, 1);
  assert.equal(flow.versions[0].version, 1);

  // Replay returns the same flow and does not create another.
  const replay = await api('POST', '/api/flows/import', {
    public_flow_id: source.id, workspace_id: 'ws_show_import', goal_id: importGoalId,
  }, importKey, { 'Idempotency-Key': 'imp-1' });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.flow.id, flow.id);
  const importList = await api('GET', '/api/flows', undefined, importKey);
  assert.equal(importList.json.flows.filter((f) => f.name === 'Importable flow').length, 1);

  // Import never writes to the source workspace.
  const sourceAfter = await api('GET', `/api/flows/${source.id}`, undefined, ownerKey);
  assert.equal(sourceAfter.json.flow.updated_at, sourceBefore.json.flow.updated_at);
  assert.equal(sourceAfter.json.flow.schedules.length, sourceBefore.json.flow.schedules.length);
  assert.equal(sourceAfter.json.flow.version, sourceBefore.json.flow.version);

  // Non-owner import into another workspace is not allowed (404, no leak).
  const crossImport = await api('POST', '/api/flows/import', {
    public_flow_id: source.id, workspace_id: 'ws_show_import', goal_id: importGoalId,
  }, otherKey, { 'Idempotency-Key': 'imp-cross' });
  assert.equal(crossImport.status, 404, crossImport.text);
});

// --- Hard rules -------------------------------------------------------------

test('hard rules: unauthenticated writes 401; another workspace key 404; no public execute', async () => {
  const flow = await createFlow();
  await api('PATCH', `/api/flows/${flow.id}`, { is_public: true }, ownerKey);
  const flowId = flow.id;

  const unauth = [
    ['POST', '/api/flows', simpleFlowBody()],
    ['PATCH', `/api/flows/${flowId}`, { name: 'x' }],
    ['DELETE', `/api/flows/${flowId}`, undefined],
    ['POST', `/api/flows/${flowId}/requests`, { kind: 'run' }],
    ['POST', `/api/flows/${flowId}/schedules`, { agent_handle: 'jess', agent_schedule_id: 'a' }],
    ['PUT', `/api/flows/${flowId}/executions/e1`, { agent_handle: 'jess' }],
    ['POST', '/api/flows/import', { public_flow_id: flowId, workspace_id: 'ws_show', goal_id: goalId }],
  ];
  for (const [method, pathname, body] of unauth) {
    const res = await api(method, pathname, body);
    assert.equal(res.status, 401, `${method} ${pathname}: ${res.status} ${res.text}`);
  }

  const other = [
    ['GET', `/api/flows/${flowId}`, undefined],
    ['PATCH', `/api/flows/${flowId}`, { name: 'hijack' }],
    ['DELETE', `/api/flows/${flowId}`, undefined],
    ['POST', `/api/flows/${flowId}/requests`, { kind: 'run' }],
    ['POST', `/api/flows/${flowId}/schedules`, { agent_handle: 'jess', agent_schedule_id: 'a' }],
    ['PUT', `/api/flows/${flowId}/executions/e1`, { agent_handle: 'jess' }],
  ];
  for (const [method, pathname, body] of other) {
    const res = await api(method, pathname, body, otherKey);
    assert.equal(res.status, 404, `${method} ${pathname}: ${res.status} ${res.text}`);
  }

  // Public read grants no write and no run: visitor GET works, visitor mutations do not.
  const pub = await api('GET', `/api/public/flows/${flowId}`);
  assert.equal(pub.status, 200, pub.text);
  const publicPatch = await api('PATCH', `/api/public/flows/${flowId}`, { name: 'nope' });
  assert.equal(publicPatch.status, 405, publicPatch.text);
  const publicRun = await api('POST', `/api/public/flows/${flowId}/requests`, { kind: 'run' });
  assert.equal(publicRun.status, 404, publicRun.text);
});

test('Cipher F1/F2: unresolved key creators and MCP flow tools fail closed for is_public/import', async () => {
  // Owner flow to publish/import.
  const created = await api('POST', '/api/flows', {
    name: uniq('Permissions flow'), goal_id: goalId, runner_agent: 'jess',
    steps: [{ id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'hi', timeout_hours: 1 }],
    edges: [],
  }, ownerKey);
  assert.equal(created.status, 201, created.text);
  const flowId = created.json.flow.id;

  // F2: a key whose created_by does not resolve to a user (deleted account) and a legacy
  // key with created_by null have no role: both are denied is_public and import.
  const ghostKey = await makeKey('ws_show', 'deleted-user@example.com', null, 'ghost');
  const legacyKey = await makeKey('ws_show', null, null, 'legacy-null');
  for (const [label, key] of [['unresolved creator', ghostKey], ['created_by null', legacyKey]]) {
    const pub = await api('PATCH', `/api/flows/${flowId}`, { is_public: true }, key);
    assert.equal(pub.status, 403, `${label} is_public: ${pub.status} ${pub.text}`);
    assert.equal(pub.json.code, 'forbidden');
    const imp = await api('POST', '/api/flows/import', {
      public_flow_id: flowId, workspace_id: 'ws_show', goal_id: goalId,
    }, key, { 'idempotency-key': `idem-${label}` });
    assert.equal(imp.status, 403, `${label} import: ${imp.status} ${imp.text}`);
  }
  // The owner key still works, and a legacy key keeps ordinary flow access.
  const okPub = await api('PATCH', `/api/flows/${flowId}`, { is_public: true }, ownerKey);
  assert.equal(okPub.status, 200, okPub.text);
  const legacyRead = await api('GET', `/api/flows/${flowId}`, undefined, legacyKey);
  assert.equal(legacyRead.status, 200, legacyRead.text);

  // F1: MCP patch_flow goes through the same role check. The editor key resolves to a
  // 'member' role, so is_public over MCP is 403; the owner key over MCP succeeds.
  const mcpCall = (key, args) => api('POST', '/mcp', {
    jsonrpc: '2.0', id: '1', method: 'tools/call',
    params: { name: 'patch_flow', arguments: args },
  }, key, { accept: 'application/json, text/event-stream' });
  // MCP surfaces tool errors as a JSON-RPC result with isError + structuredContent.error.
  const editorMcp = await mcpCall(editorKey, { id: flowId, is_public: false });
  assert.equal(editorMcp.status, 200, editorMcp.text);
  assert.equal(editorMcp.json.result.isError, true, editorMcp.text);
  assert.equal(editorMcp.json.result.structuredContent.status, 403, editorMcp.text);
  assert.match(editorMcp.text, /Only workspace owners or admins/);
  const stillPublic = await api('GET', `/api/flows/${flowId}`, undefined, ownerKey);
  assert.equal(stillPublic.json.flow.is_public, true, 'editor MCP attempt changed nothing');

  const ownerMcp = await mcpCall(ownerKey, { id: flowId, is_public: false });
  assert.equal(ownerMcp.status, 200, ownerMcp.text);
  assert.notEqual(ownerMcp.json.result?.isError, true, ownerMcp.text);
  const afterOwner = await api('GET', `/api/flows/${flowId}`, undefined, ownerKey);
  assert.equal(afterOwner.json.flow.is_public, false);
});
