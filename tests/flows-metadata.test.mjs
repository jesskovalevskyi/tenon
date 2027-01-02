// Flows metadata + sync + fan-in tests (spec docs/flows-metadata-spec.md v1).
// Test-first cases (Quinn): AND-join input_failed skip and same-millisecond cursor paging.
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-metadata-'));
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
  let res;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      res = await fetch(base + pathname, { method, headers, body: payload });
      break;
    } catch (err) {
      if (attempt === 1) throw err;
    }
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, json, text };
}

const owner = await store.upsertUser({
  googleSub: 'sub_meta_owner', email: 'meta-owner@example.com', name: 'Meta Owner',
  now: new Date().toISOString(),
});
for (const [id, slug] of [['ws_meta', 'meta'], ['ws_sync', 'sync'], ['ws_sync2', 'sync2']]) {
  await store.createWorkspace({
    id, name: id, slug, ownerUserId: owner.id, createdBy: 'test',
  });
}
async function makeKey(workspaceId, scopes, label = 'key') {
  const generated = generateApiKey();
  const id = `key_${workspaceId}_${seq}_${Math.random().toString(36).slice(2, 8)}`;
  await store.createApiKey({
    id, workspaceId, keyHash: generated.keyHash, prefix: generated.prefix,
    label, scopes, createdBy: 'test', now: new Date().toISOString(),
  });
  return generated.key;
}
const fullKey = await makeKey('ws_meta', null, 'full');
const syncKey = await makeKey('ws_sync', null, 'sync');
const sync2Key = await makeKey('ws_sync2', null, 'sync2');

const goalRes = await api('POST', '/api/goals', {
  title: 'Keep Slava informed', outcome: 'Weekly brief lands',
}, fullKey);
assert.equal(goalRes.status, 201, goalRes.text);
const goalId = goalRes.json.goal.id;

const binDir = path.join(tmpDir, 'bin');
fs.mkdirSync(binDir, { recursive: true });
const fakeOpenclaw = path.join(binDir, 'openclaw');
fs.writeFileSync(fakeOpenclaw, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'agent') {
  const agent = args[args.indexOf('--agent') + 1];
  const msg = args[args.indexOf('-m') + 1] || '';
  if (agent === 'bad') {
    console.error('boom');
    process.exit(1);
  }
  if (agent === 'researcher') {
    const marker = (msg.match(/MARKER_[A-Z]+/) || ['MARKER'])[0];
    console.log(JSON.stringify({ text: 'OUT_' + marker }));
    process.exit(0);
  }
  if (agent === 'jess') {
    const labels = ['A', 'B', 'C', 'D'];
    const positions = labels.map((l) => msg.indexOf('Input from ' + l + ' (stp_' + l.toLowerCase() + '):'));
    const ordered = positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]));
    const gotAll = labels.every((l) => msg.includes('OUT_MARKER_' + l));
    const out = (msg.startsWith('BRIEF') || msg.startsWith('Brief')) ? (ordered && gotAll ? 'BRIEF: ORDER_OK' : 'BRIEF: ORDER_BAD') : 'AFTER: OK';
    console.log(JSON.stringify({ text: out }));
    process.exit(0);
  }
  console.log(JSON.stringify({ text: 'UNKNOWN' }));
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
        TENON_API_KEY: fullKey,
        TENON_AGENT: 'jess',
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

// --- Test-first 1: AND-join skip on a failed input -------------------------

test('fan-in runner: failed input skips dependent with input_failed (AND-join)', async () => {
  // Seed the multi-input definition directly so this test exercises the runner's
  // AND-join behaviour, independent of the API validator.
  const flow = await store.forWorkspace('ws_meta').createFlow({
    id: 'flw_fanin_fail',
    name: uniq('Fan-in failure'),
    goal_id: goalId,
    runner_agent: 'jess',
    definition: {
      steps: [
        { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'MARKER_A', timeout_hours: 1 },
        { id: 'stp_b', name: 'B', agent_handle: 'bad', prompt: 'MARKER_B', timeout_hours: 1 },
        { id: 'stp_c', name: 'C', agent_handle: 'researcher', prompt: 'MARKER_C', timeout_hours: 1 },
        { id: 'stp_d', name: 'D', agent_handle: 'researcher', prompt: 'MARKER_D', timeout_hours: 1 },
        { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'BRIEF', timeout_hours: 1 },
        { id: 'stp_after', name: 'After', agent_handle: 'jess', prompt: 'AFTER', timeout_hours: 1 },
      ],
      edges: [
        { from_step_id: 'stp_a', to_step_id: 'stp_brief' },
        { from_step_id: 'stp_b', to_step_id: 'stp_brief' },
        { from_step_id: 'stp_c', to_step_id: 'stp_brief' },
        { from_step_id: 'stp_d', to_step_id: 'stp_brief' },
        { from_step_id: 'stp_brief', to_step_id: 'stp_after' },
      ],
    },
    now: new Date().toISOString(),
  });

  const res = await runRunner(['--flow', flow.id, '--trigger', 'manual']);
  assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, fullKey);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.executions.length, 1);
  const detail = await api('GET', `/api/flows/${flow.id}/executions/${list.json.executions[0].id}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.execution.state, 'failed');
  const byId = new Map(detail.json.steps.map((s) => [s.step_id, s]));
  assert.equal(byId.get('stp_b').state, 'failed');
  assert.equal(byId.get('stp_brief').state, 'skipped');
  assert.equal(byId.get('stp_brief').error, 'input_failed');
  assert.equal(byId.get('stp_after').state, 'skipped');
  assert.equal(byId.get('stp_after').error, 'input_failed');
});

// --- Test-first 2: same-millisecond cursor paging ---------------------------

test('sync: same-millisecond rows page by (updated_at,id) with no gaps or dupes', async () => {
  const ws = store.forWorkspace('ws_sync');
  const T = '2020-01-01T00:00:00.000Z';
  for (let i = 0; i < 105; i += 1) {
    const id = `flw_sync_${String(i).padStart(3, '0')}`;
    await ws.createFlow({
      id, name: `Sync ${i}`, goal_id: null, runner_agent: 'jess',
      definition: { steps: [], edges: [] }, now: T,
    });
  }
  const page1 = await api('GET', `/api/flows?updated_since=${encodeURIComponent(T)}`, undefined, syncKey);
  assert.equal(page1.status, 200, page1.text);
  assert.ok(page1.json.next_cursor, 'first page has next_cursor');
  assert.equal(page1.json.flows.length, 100);
  const page2 = await api('GET', `/api/flows?updated_since=${encodeURIComponent(page1.json.next_cursor)}`, undefined, syncKey);
  assert.equal(page2.status, 200, page2.text);
  assert.equal(page2.json.flows.length, 5);
  assert.equal(page2.json.next_cursor, null);
  const ids = [...page1.json.flows, ...page2.json.flows].map((f) => f.id);
  assert.equal(new Set(ids).size, 105);
  assert.deepEqual(ids, [...ids].sort());
});

// --- Fan-in validation ------------------------------------------------------

function fanInBody(extra = {}) {
  return {
    name: uniq('Fan-in'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'MARKER_A' },
      { id: 'stp_b', name: 'B', agent_handle: 'researcher', prompt: 'MARKER_B' },
      { id: 'stp_c', name: 'C', agent_handle: 'researcher', prompt: 'MARKER_C' },
      { id: 'stp_d', name: 'D', agent_handle: 'researcher', prompt: 'MARKER_D' },
      { id: 'stp_brief', name: 'Brief', agent_handle: 'jess', prompt: 'Brief' },
      { id: 'stp_after', name: 'After', agent_handle: 'jess', prompt: 'After' },
    ],
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_b' },
      { from_step_id: 'stp_a', to_step_id: 'stp_c' },
      { from_step_id: 'stp_a', to_step_id: 'stp_d' },
      { from_step_id: 'stp_a', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_b', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_c', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_d', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_brief', to_step_id: 'stp_after' },
    ],
    ...extra,
  };
}

test('fan-in validation: single start + multi-input accepted; multi-root, duplicate/self/cycle/unknown rejected', async () => {
  const ok = await api('POST', '/api/flows', fanInBody(), fullKey);
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.flow.definition.edges.length, 8);
  assert.equal(ok.json.flow.definition.start_step_id, 'stp_a');
  // Flows showcase spec §1: exactly one start; another root without input is rejected.
  const multiRoot = await api('POST', '/api/flows', {
    name: uniq('Multi root'), goal_id: goalId, runner_agent: 'jess',
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A' },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
    ],
    edges: [],
  }, fullKey);
  assert.equal(multiRoot.status, 422, multiRoot.text);
  assert.equal(multiRoot.json.code, 'invalid_definition');
  assert.ok(multiRoot.json.details.errors.includes('step_no_input'));
  assert.ok(multiRoot.json.details.errors.includes('step_unreachable'));
  // one-input chain is still valid
  const chain = await api('POST', '/api/flows', {
    name: uniq('Chain'), goal_id: goalId, runner_agent: 'jess',
    steps: [
      { id: 'stp_1', name: 'One', agent_handle: 'researcher', prompt: '1' },
      { id: 'stp_2', name: 'Two', agent_handle: 'jess', prompt: '2' },
    ],
    edges: [{ from_step_id: 'stp_1', to_step_id: 'stp_2' }],
  }, fullKey);
  assert.equal(chain.status, 201, chain.text);

  const dup = await api('POST', '/api/flows', fanInBody({
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_brief' },
      { from_step_id: 'stp_a', to_step_id: 'stp_brief' },
    ],
  }), fullKey);
  assert.equal(dup.status, 422, dup.text);
  assert.equal(dup.json.code, 'invalid_definition');

  const self = await api('POST', '/api/flows', fanInBody({
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_a' }],
  }), fullKey);
  assert.equal(self.status, 422, self.text);

  const cycle = await api('POST', '/api/flows', fanInBody({
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_b' },
      { from_step_id: 'stp_b', to_step_id: 'stp_a' },
    ],
  }), fullKey);
  assert.equal(cycle.status, 422, cycle.text);

  const unknown = await api('POST', '/api/flows', fanInBody({
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_missing' }],
  }), fullKey);
  assert.equal(unknown.status, 422, unknown.text);
});

// --- Metadata ---------------------------------------------------------------

function metaBody(extra = {}) {
  return {
    name: uniq('Metadata'),
    goal_id: goalId,
    runner_agent: 'jess',
    steps: [
      {
        id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A',
        metadata: { openclaw: { skill: 'research' } },
      },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
    metadata: { openclaw: { flow_key: 'weekly' } },
    ...extra,
  };
}

test('metadata: create/get/list round-trip, defaults and step metadata', async () => {
  const created = await api('POST', '/api/flows', metaBody(), fullKey);
  assert.equal(created.status, 201, created.text);
  const flow = created.json.flow;
  assert.deepEqual(flow.metadata, { openclaw: { flow_key: 'weekly' } });
  assert.deepEqual(flow.definition.steps[0].metadata, { openclaw: { skill: 'research' } });
  assert.deepEqual(flow.definition.steps[1].metadata, {});
  const storedRow = await store.forWorkspace('ws_meta').getFlowRow(flow.id);
  assert.equal(storedRow.definition_json.includes('flow_key'), false, 'flow metadata is outside definition_json');
  assert.equal(storedRow.definition_json.includes('"metadata"'), false, 'step metadata is outside definition_json');

  const detail = await api('GET', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.flow.metadata, { openclaw: { flow_key: 'weekly' } });
  assert.deepEqual(detail.json.flow.definition.steps[0].metadata, { openclaw: { skill: 'research' } });
  assert.deepEqual(detail.json.flow.definition.steps[1].metadata, {});

  const list = await api('GET', '/api/flows', undefined, fullKey);
  assert.equal(list.status, 200, list.text);
  const item = list.json.flows.find((f) => f.id === flow.id);
  assert.ok(item);
  assert.deepEqual(item.metadata, { openclaw: { flow_key: 'weekly' } });
  assert.equal(item.definition, undefined);

  const bare = await api('POST', '/api/flows', {
    name: uniq('Bare metadata'), goal_id: goalId, runner_agent: 'jess',
    steps: [{ id: 'stp_x', name: 'X', agent_handle: 'jess', prompt: 'X' }],
    edges: [],
  }, fullKey);
  assert.equal(bare.status, 201, bare.text);
  assert.deepEqual(bare.json.flow.metadata, {});
  assert.deepEqual(bare.json.flow.definition.steps[0].metadata, {});
});

test('metadata limits: 16 KB flow, 4 KB step, 64 KB total -> 413; non-object -> 400', async () => {
  const bigFlow = await api('POST', '/api/flows', metaBody({
    metadata: { blob: 'x'.repeat(17000) },
  }), fullKey);
  assert.equal(bigFlow.status, 413, bigFlow.text);
  assert.equal(bigFlow.json.code, 'metadata_too_large');

  const bigStep = await api('POST', '/api/flows', metaBody({
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', metadata: { blob: 'x'.repeat(5000) } },
    ],
    edges: [],
  }), fullKey);
  assert.equal(bigStep.status, 413, bigStep.text);
  assert.equal(bigStep.json.code, 'metadata_too_large');

  const steps17 = [];
  for (let i = 0; i < 17; i += 1) {
    steps17.push({
      id: `stp_${i}`, name: `S${i}`, agent_handle: 'researcher', prompt: 'p',
      metadata: { blob: 'x'.repeat(3900) },
    });
  }
  const chain17 = [];
  for (let i = 1; i < 17; i += 1) {
    chain17.push({ from_step_id: `stp_${i - 1}`, to_step_id: `stp_${i}` });
  }
  const bigTotal = await api('POST', '/api/flows', metaBody({
    metadata: {},
    steps: steps17,
    edges: chain17,
  }), fullKey);
  assert.equal(bigTotal.status, 413, bigTotal.text);
  assert.equal(bigTotal.json.code, 'metadata_too_large');

  for (const bad of [[], 'nope', 7, null]) {
    const res = await api('POST', '/api/flows', metaBody({ metadata: bad }), fullKey);
    assert.equal(res.status, 400, `${JSON.stringify(bad)}: ${res.text}`);
    assert.equal(res.json.code, 'metadata_must_be_object');
  }
  const badStep = await api('POST', '/api/flows', metaBody({
    steps: [{ id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', metadata: [] }],
    edges: [],
  }), fullKey);
  assert.equal(badStep.status, 400, badStep.text);
  assert.equal(badStep.json.code, 'metadata_must_be_object');

  // PATCH limits and total with stored step metadata.
  const base = await api('POST', '/api/flows', metaBody({
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A' },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
    metadata: { a: 1 },
  }), fullKey);
  assert.equal(base.status, 201, base.text);
  const id = base.json.flow.id;
  const patchBigFlow = await api('PATCH', `/api/flows/${id}`, {
    metadata: { blob: 'x'.repeat(17000) },
  }, fullKey);
  assert.equal(patchBigFlow.status, 413, patchBigFlow.text);
  const patchBigStep = await api('PATCH', `/api/flows/${id}`, {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', metadata: { blob: 'x'.repeat(5000) } },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
    ],
  }, fullKey);
  assert.equal(patchBigStep.status, 413, patchBigStep.text);
  const patchBadFlow = await api('PATCH', `/api/flows/${id}`, { metadata: [] }, fullKey);
  assert.equal(patchBadFlow.status, 400, patchBadFlow.text);
  assert.equal(patchBadFlow.json.code, 'metadata_must_be_object');
  const patchBadStep = await api('PATCH', `/api/flows/${id}`, {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', metadata: 'nope' },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
    ],
  }, fullKey);
  assert.equal(patchBadStep.status, 400, patchBadStep.text);
  assert.equal(patchBadStep.json.code, 'metadata_must_be_object');

  // Total on PATCH: stored step metadata + new flow metadata > 64 KB.
  const steps13 = [];
  for (let i = 0; i < 13; i += 1) {
    steps13.push({
      id: `stp_${i}`, name: `S${i}`, agent_handle: 'researcher', prompt: 'p',
      metadata: { blob: 'x'.repeat(3900) },
    });
  }
  const chain13 = [];
  for (let i = 1; i < 13; i += 1) {
    chain13.push({ from_step_id: `stp_${i - 1}`, to_step_id: `stp_${i}` });
  }
  const many = await api('POST', '/api/flows', metaBody({
    metadata: {}, steps: steps13, edges: chain13,
  }), fullKey);
  assert.equal(many.status, 201, many.text);
  const patchTotal = await api('PATCH', `/api/flows/${many.json.flow.id}`, {
    metadata: { blob: 'x'.repeat(15000) },
  }, fullKey);
  assert.equal(patchTotal.status, 413, patchTotal.text);
  assert.equal(patchTotal.json.code, 'metadata_too_large');
});

test('PATCH metadata: replace/omit/null, version rules, step metadata preservation', async () => {
  const created = await api('POST', '/api/flows', metaBody({
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', metadata: { s: 1 } },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B', metadata: { s: 2 } },
      { id: 'stp_rm', name: 'Rm', agent_handle: 'jess', prompt: 'Rm', metadata: { keep: true } },
    ],
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_b' },
      { from_step_id: 'stp_b', to_step_id: 'stp_rm' },
    ],
    metadata: { a: 1, nested: { b: 2 } },
  }), fullKey);
  assert.equal(created.status, 201, created.text);
  const flow = created.json.flow;
  const before = flow.updated_at;
  await new Promise((r) => setTimeout(r, 5));

  const replace = await api('PATCH', `/api/flows/${flow.id}`, { metadata: { z: 3 } }, fullKey);
  assert.equal(replace.status, 200, replace.text);
  assert.deepEqual(replace.json.flow.metadata, { z: 3 });
  assert.equal(replace.json.flow.version, flow.version, 'metadata-only PATCH does not bump version');
  assert.notEqual(replace.json.flow.updated_at, before, 'metadata-only PATCH bumps updated_at');

  const namePatch = await api('PATCH', `/api/flows/${flow.id}`, { name: uniq('Renamed') }, fullKey);
  assert.equal(namePatch.status, 200, namePatch.text);
  assert.equal(namePatch.json.flow.version, flow.version + 1);
  assert.deepEqual(namePatch.json.flow.metadata, { z: 3 }, 'omitted metadata keeps stored value');

  const cleared = await api('PATCH', `/api/flows/${flow.id}`, { metadata: null }, fullKey);
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual(cleared.json.flow.metadata, {});
  assert.equal(cleared.json.flow.version, flow.version + 1, 'null clear is metadata-only');

  // Definition replace omitting step metadata keeps stored step metadata.
  const keep = await api('PATCH', `/api/flows/${flow.id}`, {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A' },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B' },
      { id: 'stp_rm', name: 'Rm', agent_handle: 'jess', prompt: 'Rm' },
    ],
  }, fullKey);
  assert.equal(keep.status, 200, keep.text);
  assert.equal(keep.json.flow.version, flow.version + 2);
  const keepSteps = new Map(keep.json.flow.definition.steps.map((s) => [s.id, s]));
  assert.deepEqual(keepSteps.get('stp_a').metadata, { s: 1 });
  assert.deepEqual(keepSteps.get('stp_b').metadata, { s: 2 });
  assert.deepEqual(keepSteps.get('stp_rm').metadata, { keep: true });

  // Step metadata present replaces, null clears, new step defaults {}.
  const changed = await api('PATCH', `/api/flows/${flow.id}`, {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A', metadata: { s: 9 } },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'B', metadata: null },
      { id: 'stp_new', name: 'New', agent_handle: 'jess', prompt: 'New' },
    ],
    edges: [
      { from_step_id: 'stp_a', to_step_id: 'stp_b' },
      { from_step_id: 'stp_b', to_step_id: 'stp_new' },
    ],
  }, fullKey);
  assert.equal(changed.status, 200, changed.text);
  assert.equal(changed.json.flow.version, flow.version + 3, 'step metadata change bumps version');
  const changedSteps = new Map(changed.json.flow.definition.steps.map((s) => [s.id, s]));
  assert.deepEqual(changedSteps.get('stp_a').metadata, { s: 9 });
  assert.deepEqual(changedSteps.get('stp_b').metadata, {});
  assert.deepEqual(changedSteps.get('stp_new').metadata, {});

  // Removed step id keeps its row (pruned from responses) and restores when re-added.
  const storeWs = store.forWorkspace('ws_meta');
  let stored = await storeWs.getFlowStepMetadata(flow.id);
  assert.deepEqual(stored.stp_rm, { keep: true });
  const readd = await api('PATCH', `/api/flows/${flow.id}`, {
    steps: [
      { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'A' },
      { id: 'stp_rm', name: 'Rm', agent_handle: 'jess', prompt: 'Rm' },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_rm' }],
  }, fullKey);
  assert.equal(readd.status, 200, readd.text);
  const readdSteps = new Map(readd.json.flow.definition.steps.map((s) => [s.id, s]));
  assert.deepEqual(readdSteps.get('stp_rm').metadata, { keep: true });
  stored = await storeWs.getFlowStepMetadata(flow.id);
  assert.deepEqual(stored.stp_rm, { keep: true });

  const archived = await api('DELETE', `/api/flows/${flow.id}`, undefined, fullKey);
  assert.equal(archived.status, 200, archived.text);
  stored = await storeWs.getFlowStepMetadata(flow.id);
  assert.deepEqual(stored.stp_rm, { keep: true });
});

// --- Sync -------------------------------------------------------------------

const SYNC_DETAIL_KEYS = [
  'archived_at', 'definition', 'desired_schedule', 'goal_id', 'id', 'is_public', 'metadata', 'name',
  'runner_agent', 'schedules', 'updated_at', 'version',
];

test('sync: ISO first call, alias, detail shape, archived included, metadata-only change visible', async () => {
  const syncGoal = await api('POST', '/api/goals', {
    title: 'Sync goal', outcome: 'Sync flows land',
  }, sync2Key);
  assert.equal(syncGoal.status, 201, syncGoal.text);
  const created = await api('POST', '/api/flows', {
    name: uniq('Sync flow'),
    goal_id: syncGoal.json.goal.id,
    runner_agent: 'jess',
    steps: [{ id: 'stp_a', name: 'A', agent_handle: 'jess', prompt: 'A', metadata: { s: 1 } }],
    edges: [],
    metadata: { m: 1 },
  }, sync2Key);
  assert.equal(created.status, 201, created.text);
  const flow = created.json.flow;

  const first = await api('GET', '/api/flows?updated_since=2020-01-01T00:00:00Z', undefined, sync2Key);
  assert.equal(first.status, 200, first.text);
  const item = first.json.flows.find((f) => f.id === flow.id);
  assert.ok(item);
  assert.deepEqual(Object.keys(item).sort(), SYNC_DETAIL_KEYS);
  assert.deepEqual(item.metadata, { m: 1 });
  assert.deepEqual(item.definition.steps[0].metadata, { s: 1 });
  assert.equal(item.definition.steps[0].prompt, 'A');
  assert.equal(first.json.next_cursor, null);

  const alias = await api('GET', '/api/flows?updated_after=2020-01-01T00:00:00Z', undefined, sync2Key);
  assert.equal(alias.status, 200, alias.text);
  assert.ok(Array.isArray(alias.json.flows));
  assert.equal(alias.json.flows.length, first.json.flows.length);

  const oldUpdatedAt = flow.updated_at;
  await new Promise((r) => setTimeout(r, 5));
  const patched = await api('PATCH', `/api/flows/${flow.id}`, { metadata: { m: 2 } }, sync2Key);
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.flow.version, flow.version);
  const afterMeta = await api('GET', `/api/flows?updated_since=${encodeURIComponent(oldUpdatedAt)}`, undefined, sync2Key);
  assert.equal(afterMeta.status, 200, afterMeta.text);
  const metaItem = afterMeta.json.flows.find((f) => f.id === flow.id);
  assert.ok(metaItem, 'metadata-only change is visible to sync');
  assert.deepEqual(metaItem.metadata, { m: 2 });
  assert.equal(metaItem.version, flow.version);

  const archived = await api('DELETE', `/api/flows/${flow.id}`, undefined, sync2Key);
  assert.equal(archived.status, 200, archived.text);
  const afterArchive = await api('GET', '/api/flows?updated_since=2020-01-01T00:00:00Z', undefined, sync2Key);
  assert.equal(afterArchive.status, 200, afterArchive.text);
  const archItem = afterArchive.json.flows.find((f) => f.id === flow.id);
  assert.ok(archItem, 'archived flow is included in sync');
  assert.ok(archItem.archived_at);

  const activeList = await api('GET', '/api/flows', undefined, sync2Key);
  assert.equal(activeList.status, 200, activeList.text);
  assert.equal(activeList.json.flows.some((f) => f.id === flow.id), false, 'normal list excludes archived');
});

test('sync: schedule register/patch/revoke bumps flow updated_at', async () => {
  const ws = store.forWorkspace('ws_sync2');
  const T0 = '2020-02-01T00:00:00.000Z';
  const T1 = '2020-02-01T00:01:00.000Z';
  const T2 = '2020-02-01T00:02:00.000Z';
  const T3 = '2020-02-01T00:03:00.000Z';
  const flow = await ws.createFlow({
    id: 'flw_sched_bump', name: 'Schedule bump', goal_id: null, runner_agent: 'jess',
    definition: { steps: [], edges: [] }, now: T0,
  });
  assert.equal(flow.updated_at, T0);
  const reg = await ws.createFlowSchedule(flow.id, {
    id: 'fls_bump_1', agent_handle: 'jess', agent_schedule_id: 'auto_1', now: T1,
  });
  assert.equal(reg.created, true);
  assert.equal((await ws.getFlowRow(flow.id)).updated_at, T1);
  const patched = await ws.patchFlowSchedule(flow.id, 'fls_bump_1', { status: 'paused' }, { now: T2 });
  assert.ok(patched);
  assert.equal((await ws.getFlowRow(flow.id)).updated_at, T2);
  const revoked = await ws.revokeFlowSchedule(flow.id, 'fls_bump_1', { now: T3 });
  assert.ok(revoked);
  assert.equal((await ws.getFlowRow(flow.id)).updated_at, T3);

  const sync = await api('GET', '/api/flows?updated_since=2020-02-01T00:00:30.000Z', undefined, sync2Key);
  assert.equal(sync.status, 200, sync.text);
  const item = sync.json.flows.find((f) => f.id === flow.id);
  assert.ok(item);
  assert.equal(item.schedules.length, 1);
  assert.equal(item.schedules[0].status, 'revoked');
});

// --- Runner fan-in success --------------------------------------------------

test('fan-in runner: four inputs run before the join and are labelled in definition.steps order', async () => {
  const created = await api('POST', '/api/flows', fanInBody(), fullKey);
  assert.equal(created.status, 201, created.text);
  const flow = created.json.flow;
  const res = await runRunner(['--flow', flow.id, '--trigger', 'manual']);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  assert.equal(out.state, 'done');
  const list = await api('GET', `/api/flows/${flow.id}/executions`, undefined, fullKey);
  const detail = await api('GET', `/api/flows/${flow.id}/executions/${list.json.executions[0].id}`, undefined, fullKey);
  assert.equal(detail.json.execution.state, 'done');
  const byId = new Map(detail.json.steps.map((s) => [s.step_id, s]));
  assert.equal(byId.get('stp_brief').output, 'BRIEF: ORDER_OK');
  assert.equal(byId.get('stp_after').output, 'AFTER: OK');
  for (const id of ['stp_a', 'stp_b', 'stp_c', 'stp_d']) {
    assert.equal(byId.get(id).state, 'done');
  }
});

// --- MCP --------------------------------------------------------------------

async function mcpCall(key, id, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, json, text };
}

function mcpPayload(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

test('MCP: list_flows(updated_since), get_flow, create_flow/patch_flow metadata', async () => {
  const call = async (id, name, args) => {
    const res = await mcpCall(fullKey, id, 'tools/call', { name, arguments: args });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.error, undefined, res.text);
    return res.json.result;
  };

  const created = mcpPayload(await call(1, 'create_flow', {
    name: uniq('MCP metadata'),
    goal_id: goalId,
    runner_agent: 'jess',
    metadata: { via: 'mcp' },
    steps: [
      { id: 'stp_m1', name: 'M1', agent_handle: 'jess', prompt: 'M1', metadata: { step: 1 } },
      { id: 'stp_m2', name: 'M2', agent_handle: 'jess', prompt: 'M2' },
    ],
    edges: [{ from_step_id: 'stp_m1', to_step_id: 'stp_m2' }],
  }));
  assert.ok(created.flow);
  const flow = created.flow;
  assert.deepEqual(flow.metadata, { via: 'mcp' });
  assert.deepEqual(flow.definition.steps[0].metadata, { step: 1 });

  const got = mcpPayload(await call(2, 'get_flow', { id: flow.id }));
  assert.deepEqual(got.flow.metadata, { via: 'mcp' });
  assert.deepEqual(got.flow.definition.steps[0].metadata, { step: 1 });

  const patched = mcpPayload(await call(3, 'patch_flow', { id: flow.id, metadata: { via: 'mcp2' } }));
  assert.deepEqual(patched.flow.metadata, { via: 'mcp2' });
  assert.equal(patched.flow.version, flow.version, 'MCP metadata-only patch keeps version');
  const cleared = mcpPayload(await call(4, 'patch_flow', { id: flow.id, metadata: null }));
  assert.deepEqual(cleared.flow.metadata, {});

  const summary = mcpPayload(await call(5, 'list_flows', {}));
  assert.ok(Array.isArray(summary.flows));
  const summaryItem = summary.flows.find((f) => f.id === flow.id);
  assert.ok(summaryItem);
  assert.deepEqual(summaryItem.metadata, {});
  assert.equal(summaryItem.definition, undefined);

  const sync = mcpPayload(await call(6, 'list_flows', { updated_since: '2020-01-01T00:00:00Z' }));
  assert.ok(Array.isArray(sync.flows));
  assert.ok('next_cursor' in sync);
  const syncItem = sync.flows.find((f) => f.id === flow.id);
  assert.ok(syncItem);
  assert.deepEqual(Object.keys(syncItem).sort(), SYNC_DETAIL_KEYS);
  assert.deepEqual(syncItem.definition.steps[0].metadata, { step: 1 });
});
