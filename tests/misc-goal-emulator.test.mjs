// Misc goal + one-call POST /api/action-items against the Firestore emulator.
// Skips when FIRESTORE_EMULATOR_HOST is not set.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { clearEmulator } from './helpers/firestore-emulator.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const skip = emulator ? false : 'FIRESTORE_EMULATOR_HOST not set';

process.env.TENON_STORE = 'firestore';
process.env.TENON_FIRESTORE_PROJECT = 'tenon-misc-emulator';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

let server;
let store;
let base;
let started = false;

async function ensureServer() {
  if (started) return;
  const mod = await import('../server.mjs');
  server = mod.server;
  store = mod.store;
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  started = true;
}

after(async () => {
  if (!started) return;
  await clearEmulator(store.db);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
});

async function api(method, pathname, body, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
}

test('Firestore emulator: Misc goal lifecycle and one-call POST /api/action-items', { skip }, async () => {
  await ensureServer();
  const wid = `ws_misc_emu_${Date.now().toString(16)}`;
  const slug = `misc-emu-${Date.now().toString(16)}`;
  await store.createWorkspace({ id: wid, name: 'Misc Emu', slug, createdBy: 'test' });
  const headers = { 'x-tenon-workspace': wid };
  const miscId = `goal_misc_${wid}`;

  const list = await api('GET', '/api/goals', undefined, headers);
  assert.equal(list.status, 200, list.text);
  const miscGoals = list.json.goals.filter((g) => g.is_misc);
  assert.equal(miscGoals.length, 1);
  assert.equal(miscGoals[0].id, miscId);
  assert.equal(miscGoals[0].title, 'Misc');

  // Concurrent ensure calls converge on the same goal and never duplicate it.
  const ws = store.forWorkspace(wid);
  const ensured = await Promise.all([ws.ensureMiscGoal(), ws.ensureMiscGoal(), ws.ensureMiscGoal()]);
  assert.deepEqual(new Set(ensured.map((g) => g.id)), new Set([miscId]));
  await store.ensureMiscGoals();
  assert.equal((await ws.listGoals()).filter((g) => g.is_misc).length, 1);

  const real = await api('POST', '/api/goals', { title: 'Real emu goal', outcome: 'O' }, headers);
  assert.equal(real.status, 201, real.text);

  const missing = await api('POST', '/api/action-items', { headline: 'H', question: 'Q?' }, headers);
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.code, 'goal_id_required');
  const wrong = await api('POST', '/api/action-items', {
    goal_id: real.json.goal.id, headline: 'H', question: 'Q?',
  }, headers);
  assert.equal(wrong.status, 400, wrong.text);
  assert.equal(wrong.json.code, 'use_task_action_items');

  const dk = `emu-dk-${Date.now()}`;
  const created = await api('POST', '/api/action-items', {
    goal_id: miscId,
    kind: 'decision',
    headline: 'Approve the launch tweet',
    question: 'Post this?',
    options: ['Post it', 'Revise'],
    recommendation: 'Post it',
    needs_by: new Date(Date.now() + 3600_000).toISOString(),
    if_missed: 'Hold',
    dedupe_key: dk,
    source: 'my-agent',
    task_title: 'Post the launch tweet',
    acceptance: 'Tweet posted or revision applied',
  }, headers);
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.json.goal, { id: miscId, title: 'Misc', is_misc: true });
  assert.equal(created.json.task.state, 'blocked_on_owner');
  assert.equal(created.json.task.goal_id, miscId);
  assert.equal(created.json.action_item.status, 'open');

  const repeat = await api('POST', '/api/action-items', {
    goal_id: miscId, headline: 'Duplicate', question: 'Again?', dedupe_key: dk,
  }, headers);
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(repeat.json.deduped, true);
  assert.equal(repeat.json.action_item.id, created.json.action_item.id);
  assert.equal(repeat.json.task.id, created.json.task.id);

  const queue = await api('GET', '/api/queue', undefined, headers);
  assert.ok(queue.json.items.some((i) => i.id === created.json.action_item.id));
  const detail = await api('GET', `/api/goals/${miscId}`, undefined, headers);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.goal.is_misc, true);
  assert.equal(detail.json.counts.tasks_total, 1);

  const home = await api('GET', '/', undefined, headers);
  assert.equal(home.status, 200, home.text);
  assert.match(home.text, /One-off/);
  const goalPage = await api('GET', `/goals/${miscId}`, undefined, headers);
  assert.match(goalPage.text, /One-off asks not tied to a goal\./);
  const decisions = await api('GET', '/decisions', undefined, headers);
  assert.match(decisions.text, new RegExp(`goal: <a href="/goals/${miscId}">Misc</a>`));
});
