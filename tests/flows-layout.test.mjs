// Flows editor layout field (docs/flows-api-contract.md, plan §8, Mira's canvas note):
// top-level `layout` outside definition_json, detail only, PATCH replace/omit/null,
// 400 layout_invalid, 413 layout_too_large, per-entry drop, unknown/removed ids pruned,
// layout-only PATCH bumps neither version nor updated_at.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-layout-'));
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

const owner = await store.upsertUser({
  googleSub: 'sub_layout_owner', email: 'layout-owner@example.com', name: 'Layout Owner',
  now: new Date().toISOString(),
});
await store.createWorkspace({ id: 'ws_layout', name: 'Layout', slug: 'layout', ownerUserId: owner.id, createdBy: 'test' });

const generated = generateApiKey();
await store.createApiKey({
  id: 'key_ws_layout', workspaceId: 'ws_layout', keyHash: generated.keyHash,
  prefix: generated.prefix, label: 'layout', scopes: null, createdBy: 'test', now: new Date().toISOString(),
});
const key = generated.key;

const goalRes = await api('POST', '/api/goals', { title: 'Layout goal', outcome: 'Layout works' }, key);
assert.equal(goalRes.status, 201, goalRes.text);
const goalId = goalRes.json.goal.id;

const DEFINITION = {
  steps: [
    { id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'Research', timeout_hours: 24 },
    { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'Brief', timeout_hours: 12 },
  ],
  edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
};

async function createFlow(extra = {}) {
  seq += 1;
  const res = await api('POST', '/api/flows', {
    name: `Layout flow ${seq}`, goal_id: goalId, runner_agent: 'jess', ...DEFINITION, ...extra,
  }, key);
  assert.equal(res.status, 201, res.text);
  return res.json.flow.id;
}

test('layout: detail returns {} by default; list and sync never carry it', async () => {
  const id = await createFlow();
  const detail = await api('GET', `/api/flows/${id}`, undefined, key);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.flow.layout, {});

  const list = await api('GET', '/api/flows', undefined, key);
  assert.equal(list.status, 200, list.text);
  const listed = list.json.flows.find((f) => f.id === id);
  assert.ok(listed);
  assert.equal('layout' in listed, false, 'list must not carry layout');

  const sync = await api('GET', '/api/flows?updated_since=2026-01-01T00:00:00Z', undefined, key);
  assert.equal(sync.status, 200, sync.text);
  const synced = sync.json.flows.find((f) => f.id === id);
  assert.ok(synced);
  assert.equal('layout' in synced, false, 'sync must not carry layout');
});

test('layout PATCH: replace, omit keeps, null clears; success returns the saved layout', async () => {
  const id = await createFlow();
  const set = await api('PATCH', `/api/flows/${id}`, { layout: { stp_a: { x: 10.4, y: 20.6 }, stp_b: { x: 300, y: 0 } } }, key);
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(set.json.flow.layout, { stp_a: { x: 10, y: 21 }, stp_b: { x: 300, y: 0 } }, 'rounded to ints');

  // Omitted keeps the stored layout.
  const other = await api('PATCH', `/api/flows/${id}`, { name: 'Renamed flow' }, key);
  assert.equal(other.status, 200, other.text);
  assert.deepEqual(other.json.flow.layout, { stp_a: { x: 10, y: 21 }, stp_b: { x: 300, y: 0 } });

  // Present replaces the whole object (not a merge).
  const replaced = await api('PATCH', `/api/flows/${id}`, { layout: { stp_b: { x: 500, y: 40 } } }, key);
  assert.equal(replaced.status, 200, replaced.text);
  assert.deepEqual(replaced.json.flow.layout, { stp_b: { x: 500, y: 40 } });

  // null clears to {}.
  const cleared = await api('PATCH', `/api/flows/${id}`, { layout: null }, key);
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual(cleared.json.flow.layout, {});
});

test('layout validation: non-object is 400 layout_invalid; bad entries are dropped, not 400', async () => {
  const id = await createFlow();
  for (const bad of [[], 'x', 3, true]) {
    const res = await api('PATCH', `/api/flows/${id}`, { layout: bad }, key);
    assert.equal(res.status, 400, `${JSON.stringify(bad)} -> ${res.text}`);
    assert.equal(res.json.code, 'layout_invalid');
  }

  const mixed = await api('PATCH', `/api/flows/${id}`, {
    layout: {
      stp_a: { x: 12, y: 34 },
      stp_b: { x: 'nope', y: 5 },
      stp_ghost: { x: 1, y: 2 },
      junk: 'not an object',
    },
  }, key);
  assert.equal(mixed.status, 200, mixed.text);
  assert.deepEqual(mixed.json.flow.layout, { stp_a: { x: 12, y: 34 } }, 'bad entry, unknown id and junk dropped');
});

test('layout: unknown ids dropped on write; removed step pruned on read; >16 KB is 413 layout_too_large', async () => {
  const id = await createFlow();
  const set = await api('PATCH', `/api/flows/${id}`, { layout: { stp_a: { x: 1, y: 2 }, stp_b: { x: 3, y: 4 } } }, key);
  assert.equal(set.status, 200, set.text);

  // Definition replace removing stp_b keeps the stored layout but prunes it on read.
  const shrunk = await api('PATCH', `/api/flows/${id}`, {
    steps: [{ id: 'stp_a', name: 'A', agent_handle: 'researcher', prompt: 'Research', timeout_hours: 24 }],
    edges: [],
  }, key);
  assert.equal(shrunk.status, 200, shrunk.text);
  assert.deepEqual(shrunk.json.flow.layout, { stp_a: { x: 1, y: 2 } }, 'removed step pruned on read');

  // Re-adding the step brings the stored entry back (it was only pruned on read).
  const restored = await api('PATCH', `/api/flows/${id}`, { ...DEFINITION }, key);
  assert.equal(restored.status, 200, restored.text);
  assert.deepEqual(restored.json.flow.layout, { stp_a: { x: 1, y: 2 }, stp_b: { x: 3, y: 4 } });

  // Oversized layout: a flow with 700 real steps, layout for all of them (> 16 KB).
  const manySteps = [];
  const big = {};
  const manyEdges = [];
  for (let i = 0; i < 700; i += 1) {
    manySteps.push({ id: `stp_${i}`, name: `S${i}`, agent_handle: 'researcher', prompt: 'P', timeout_hours: 1 });
    big[`stp_${i}`] = { x: 1000 + i, y: 1000 + i };
    if (i > 0) manyEdges.push({ from_step_id: `stp_${i - 1}`, to_step_id: `stp_${i}` });
  }
  const wide = await api('POST', '/api/flows', {
    name: `Layout wide ${seq}`, goal_id: goalId, runner_agent: 'jess', steps: manySteps, edges: manyEdges,
  }, key);
  assert.equal(wide.status, 201, wide.text);
  const tooBig = await api('PATCH', `/api/flows/${wide.json.flow.id}`, { layout: big }, key);
  assert.equal(tooBig.status, 413, tooBig.text);
  assert.equal(tooBig.json.code, 'layout_too_large');
});

test('layout-only PATCH bumps neither version nor updated_at and stays out of sync; definition+layout bumps version once; UI edit keeps layout', async () => {
  const id = await createFlow();
  const before = await api('GET', `/api/flows/${id}`, undefined, key);
  assert.equal(before.status, 200, before.text);
  const v0 = before.json.flow.version;
  const u0 = before.json.flow.updated_at;

  const drag = await api('PATCH', `/api/flows/${id}`, { layout: { stp_a: { x: 7, y: 8 } } }, key);
  assert.equal(drag.status, 200, drag.text);
  assert.equal(drag.json.flow.version, v0, 'layout-only keeps version');
  assert.equal(drag.json.flow.updated_at, u0, 'layout-only keeps updated_at');

  // The sync row still carries the old updated_at: a layout-only drag is not a flow change.
  const sync = await api('GET', `/api/flows?updated_since=${encodeURIComponent(u0)}`, undefined, key);
  assert.equal(sync.status, 200, sync.text);
  const synced = sync.json.flows.find((f) => f.id === id);
  assert.ok(synced);
  assert.equal(synced.updated_at, u0, 'layout-only drag does not bump the synced updated_at');

  // A definition PATCH with layout bumps version once and saves both.
  const both = await api('PATCH', `/api/flows/${id}`, {
    steps: [
      { id: 'stp_a', name: 'A renamed', agent_handle: 'researcher', prompt: 'Research v2', timeout_hours: 24 },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'Brief', timeout_hours: 12 },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
    layout: { stp_a: { x: 20, y: 30 }, stp_b: { x: 400, y: 30 } },
  }, key);
  assert.equal(both.status, 200, both.text);
  assert.equal(both.json.flow.version, v0 + 1, 'definition+layout bumps version once');
  assert.deepEqual(both.json.flow.layout, { stp_a: { x: 20, y: 30 }, stp_b: { x: 400, y: 30 } });

  // A later UI edit of the definition (steps/edges only) keeps the saved layout.
  const edit = await api('PATCH', `/api/flows/${id}`, {
    steps: [
      { id: 'stp_a', name: 'A renamed', agent_handle: 'researcher', prompt: 'Research v3', timeout_hours: 24 },
      { id: 'stp_b', name: 'B', agent_handle: 'jess', prompt: 'Brief', timeout_hours: 12 },
    ],
    edges: [{ from_step_id: 'stp_a', to_step_id: 'stp_b' }],
  }, key);
  assert.equal(edit.status, 200, edit.text);
  assert.deepEqual(edit.json.flow.layout, { stp_a: { x: 20, y: 30 }, stp_b: { x: 400, y: 30 } }, 'UI edit preserves layout');
});

test('layout parity: SQLite and Firestore fake store the same layout and version/updated_at rules', async () => {
  const { FakeFirestore } = await import('./helpers/fake-firestore.mjs');
  const { createFirestoreStore } = await import('../lib/store-firestore.mjs');
  const { createSqliteStore } = await import('../lib/store-sqlite.mjs');
  const parityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-layout-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(parityDir, 'tasks.sqlite') });
    const firestore = await createFirestoreStore({ client: new FakeFirestore() });
    await firestore.init();
    const runStore = async (ws) => {
      const T0 = '2020-04-01T00:00:00.000Z';
      const T1 = '2020-04-01T00:01:00.000Z';
      const T2 = '2020-04-01T00:02:00.000Z';
      await ws.createFlow({
        id: 'flw_layout_parity', name: 'Parity', goal_id: 'goal_1', runner_agent: 'jess',
        definition: DEFINITION, created_by: 'test', now: T0,
      });
      await ws.patchFlow('flw_layout_parity', { layout: { stp_a: { x: 5, y: 6 } }, now: T1 });
      const afterLayout = await ws.getFlowRow('flw_layout_parity');
      await ws.patchFlow('flw_layout_parity', { layout: { stp_b: { x: 9, y: 10 } }, name: 'Parity 2', now: T2 });
      const afterBoth = await ws.getFlowRow('flw_layout_parity');
      return {
        layout1: afterLayout.layout,
        version1: afterLayout.version,
        updated1: afterLayout.updated_at,
        layout2: afterBoth.layout,
        version2: afterBoth.version,
        updated2: afterBoth.updated_at,
      };
    };
    const a = await runStore(sqlite.forWorkspace('ws_layout_parity'));
    const b = await runStore(firestore.forWorkspace('ws_layout_parity'));
    assert.deepEqual(b, a);
    assert.deepEqual(a.layout1, { stp_a: { x: 5, y: 6 } });
    assert.equal(a.version1, 1, 'layout-only keeps version');
    assert.equal(a.updated1, '2020-04-01T00:00:00.000Z', 'layout-only keeps updated_at');
    assert.equal(a.version2, 2);
    assert.equal(a.updated2, '2020-04-01T00:02:00.000Z');
    await sqlite.close();
  } finally {
    fs.rmSync(parityDir, { recursive: true, force: true });
  }
});
