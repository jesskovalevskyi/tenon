// B2 task owner + action-item assignee + Only mine: HTTP API, permissions,
// compare-and-set claim, filters, goal counts and MCP tools. Hosted SQLite with
// an injected fake OIDC provider.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-task-owner-api-'));
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.TENON_ALLOWED_EMAILS;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const T0 = '2026-12-30T10:00:00.000Z';

function req(method, pathname, { cookie, key, csrf, headers = {}, json, form } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (key) {
    const bearer = key === PRIMARY_KEY ? nextKey() : key;
    h.authorization = `Bearer ${bearer}`;
  }
  if (csrf) h['x-csrf-token'] = csrf;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  return fetch(base + pathname, { method, headers: h, body, redirect: 'manual' }).then(async (res) => {
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* html */ }
    return {
      status: res.status,
      headers: res.headers,
      text,
      json: parsed,
      location: res.headers.get('location'),
      setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
    };
  });
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected a hidden _csrf field');
  return m[1];
}

async function login(email, sub, name = null) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  fake.setClaimsForState(state, {
    sub,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie, 'login must set a session cookie');
  const page = await req('GET', '/w/acme/', { cookie });
  assert.equal(page.status, 200, page.text);
  return { cookie, csrf: csrfFrom(page.text) };
}

async function apiKeyFor(workspaceId, id, label = 'test-key') {
  const generated = generateApiKey();
  await store.createApiKey({
    id,
    workspaceId,
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    label,
    createdBy: 'owner@example.com',
    now: T0,
  });
  return generated.key;
}

function insertMember(workspaceId, userId, role, createdAt) {
  store.db.prepare(
    'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
  ).run(workspaceId, userId, role, createdAt);
}

// --- fixtures ---------------------------------------------------------------

const owner = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner Person', now: T0 });
const admin = await store.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin Person', now: T0 });
const alice = await store.upsertUser({ googleSub: 'sub_alice', email: 'alice@example.com', name: 'Alice Person', now: T0 });
const bob = await store.upsertUser({ googleSub: 'sub_bob', email: 'bob@example.com', name: 'Bob Person', now: T0 });
const carol = await store.upsertUser({ googleSub: 'sub_carol', email: 'carol@example.com', name: 'Carol Person', now: T0 });
const former = await store.upsertUser({ googleSub: 'sub_former', email: 'former@example.com', name: 'Former Person', now: T0 });
const outsider = await store.upsertUser({ googleSub: 'sub_outsider', email: 'outsider@example.com', name: 'Outsider', now: T0 });

await store.createWorkspace({
  id: 'ws_acme',
  name: 'Acme',
  slug: 'acme',
  ownerUserId: owner.id,
  createdBy: 'cli',
  now: T0,
});
insertMember('ws_acme', admin.id, 'admin', '2026-12-30T10:00:01.000Z');
insertMember('ws_acme', alice.id, 'member', '2026-12-30T10:00:02.000Z');
insertMember('ws_acme', bob.id, 'member', '2026-12-30T10:00:03.000Z');
insertMember('ws_acme', carol.id, 'member', '2026-12-30T10:00:04.000Z');
insertMember('ws_acme', former.id, 'member', '2026-12-30T10:00:05.000Z');
// Former member: profile remains, membership removed.
store.db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run('ws_acme', former.id);
// Missing user profile + missing role: still a current member.
insertMember('ws_acme', 'usr_ghost', '', '2026-12-30T10:00:06.000Z');

const acme = store.forWorkspace('ws_acme');
const key = await apiKeyFor('ws_acme', 'key_acme', 'acme-cli');
const PRIMARY_KEY = key;
const keyPool = [key];
for (let i = 2; i <= 8; i += 1) {
  keyPool.push(await apiKeyFor('ws_acme', `key_acme_${i}`, `acme-cli-${i}`));
}
let keyCursor = 0;
function nextKey() {
  const chosen = keyPool[keyCursor % keyPool.length];
  keyCursor += 1;
  return chosen;
}

// A separate sole-member workspace for the API-key default owner rule.
await store.createWorkspace({
  id: 'ws_solo',
  name: 'Solo',
  slug: 'solo',
  ownerUserId: owner.id,
  createdBy: 'cli',
  now: T0,
});
const soloKey = await apiKeyFor('ws_solo', 'key_solo', 'solo-cli');

const ownerLogin = await login('owner@example.com', 'sub_owner', 'Owner Person');
const adminLogin = await login('admin@example.com', 'sub_admin', 'Admin Person');
const aliceLogin = await login('alice@example.com', 'sub_alice', 'Alice Person');
const bobLogin = await login('bob@example.com', 'sub_bob', 'Bob Person');
const carolLogin = await login('carol@example.com', 'sub_carol', 'Carol Person');

function sessionReq(method, pathname, loginState, json) {
  return req(method, pathname, { cookie: loginState.cookie, csrf: loginState.csrf, json });
}

async function createTaskViaApi(extra = {}) {
  const r = await req('POST', '/api/tasks', {
    key,
    json: { title: `Task ${Math.random().toString(16).slice(2)}`, ...extra },
  });
  assert.equal(r.status, 201, r.text);
  return r.json.task;
}

async function eventsFor(taskId) {
  const r = await req('GET', `/api/tasks/${taskId}`, { key });
  assert.equal(r.status, 200, r.text);
  return r.json.history;
}

function eventTypes(events) {
  return events.map((e) => e.type);
}

// --- members ---------------------------------------------------------------

test('GET /api/members and UI /w/:slug/api/members list current members in membership order', async () => {
  const api = await req('GET', '/api/members', { key });
  assert.equal(api.status, 200, api.text);
  assert.equal(api.json.count, api.json.members.length);
  assert.deepEqual(api.json.members.map((m) => m.user_id), [
    owner.id, admin.id, alice.id, bob.id, carol.id, 'usr_ghost',
  ]);
  assert.deepEqual(api.json.members.map((m) => m.role), [
    'owner', 'admin', 'member', 'member', 'member', 'member',
  ]);
  const aliceMember = api.json.members.find((m) => m.user_id === alice.id);
  assert.deepEqual(aliceMember, {
    user_id: alice.id,
    email: 'alice@example.com',
    name: 'Alice Person',
    role: 'member',
  });
  assert.ok(!api.json.members.some((m) => m.user_id === former.id), 'former member is not listed');
  const ghost = api.json.members.find((m) => m.user_id === 'usr_ghost');
  assert.equal(ghost.email, null);
  assert.equal(ghost.name, null);
  assert.equal(ghost.role, 'member');

  const ui = await req('GET', '/w/acme/api/members', { cookie: aliceLogin.cookie });
  assert.equal(ui.status, 200, ui.text);
  assert.deepEqual(ui.json, api.json);

  const anon = await req('GET', '/api/members');
  assert.equal(anon.status, 401);
});

// --- task create owner resolution ------------------------------------------

test('POST /api/tasks resolves owner_user_id, owner_email, conflicts and validation', async () => {
  const byId = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Owner by id', owner_user_id: alice.id },
  });
  assert.equal(byId.status, 201, byId.text);
  assert.equal(byId.json.task.owner_user_id, alice.id);
  assert.deepEqual(byId.json.task.owner_user, {
    user_id: alice.id,
    email: 'alice@example.com',
    name: 'Alice Person',
    role: 'member',
    member: true,
  });
  const events = await eventsFor(byId.json.task.id);
  assert.deepEqual(eventTypes(events).sort(), ['task_created', 'task_owner_set']);
  const ownerEvent = events.find((e) => e.type === 'task_owner_set');
  assert.deepEqual(ownerEvent.data, { old_user_id: null, new_user_id: alice.id, reason: 'create' });
  assert.match(ownerEvent.actor, /^key:/);

  const byEmail = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Owner by email', owner_email: 'BOB@EXAMPLE.COM' },
  });
  assert.equal(byEmail.status, 201, byEmail.text);
  assert.equal(byEmail.json.task.owner_user_id, bob.id);

  const bothSame = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Both same', owner_user_id: alice.id, owner_email: 'alice@example.com' },
  });
  assert.equal(bothSame.status, 201, bothSame.text);
  assert.equal(bothSame.json.task.owner_user_id, alice.id);

  const bothNull = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Both null', owner_user_id: null, owner_email: null },
  });
  assert.equal(bothNull.status, 201, bothNull.text);
  assert.equal(bothNull.json.task.owner_user_id, null);
  assert.equal(bothNull.json.task.owner_user, null);
  assert.ok(!eventTypes(await eventsFor(bothNull.json.task.id)).includes('task_owner_set'));

  const mismatch = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Mismatch', owner_user_id: alice.id, owner_email: 'bob@example.com' },
  });
  assert.equal(mismatch.status, 400, mismatch.text);
  assert.equal(mismatch.json.code, 'owner_conflict');

  const nullVsValue = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Null vs value', owner_user_id: null, owner_email: 'alice@example.com' },
  });
  assert.equal(nullVsValue.status, 400, nullVsValue.text);
  assert.equal(nullVsValue.json.code, 'owner_conflict');

  const valueVsNull = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Value vs null', owner_user_id: alice.id, owner_email: null },
  });
  assert.equal(valueVsNull.status, 400, valueVsNull.text);
  assert.equal(valueVsNull.json.code, 'owner_conflict');

  const nonMember = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Non member', owner_user_id: outsider.id },
  });
  assert.equal(nonMember.status, 400, nonMember.text);
  assert.equal(nonMember.json.code, 'owner_not_member');

  const formerOwner = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Former owner', owner_user_id: former.id },
  });
  assert.equal(formerOwner.status, 400, formerOwner.text);
  assert.equal(formerOwner.json.code, 'owner_not_member');

  const keyAsOwner = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Key as owner', owner_user_id: `key:${key.slice(4, 12)}` },
  });
  assert.equal(keyAsOwner.status, 400, keyAsOwner.text);
  assert.equal(keyAsOwner.json.code, 'owner_not_member');

  const invalidType = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Invalid type', owner_user_id: 42 },
  });
  assert.equal(invalidType.status, 400, invalidType.text);
  assert.equal(invalidType.json.code, 'invalid_owner');

  const unknownEmail = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Unknown email', owner_email: 'nobody@example.com' },
  });
  assert.equal(unknownEmail.status, 400, unknownEmail.text);
  assert.equal(unknownEmail.json.code, 'owner_not_member');

  const explicitNull = await req('POST', '/api/tasks', {
    key,
    json: { title: 'Explicit null', owner_user_id: null },
  });
  assert.equal(explicitNull.status, 201, explicitNull.text);
  assert.equal(explicitNull.json.task.owner_user_id, null);
});

test('POST /api/tasks default owner: key sole-member, key multi-member null, session self', async () => {
  const solo = await req('POST', '/api/tasks', { key: soloKey, json: { title: 'Solo default' } });
  assert.equal(solo.status, 201, solo.text);
  assert.equal(solo.json.task.owner_user_id, owner.id);

  const multi = await req('POST', '/api/tasks', { key, json: { title: 'Multi default' } });
  assert.equal(multi.status, 201, multi.text);
  assert.equal(multi.json.task.owner_user_id, null);

  const session = await sessionReq('POST', '/w/acme/api/tasks', aliceLogin, { title: 'Session default' });
  assert.equal(session.status, 201, session.text);
  assert.equal(session.json.task.owner_user_id, alice.id);
  assert.equal(session.json.task.owner_user.member, true);
});

test('G1: a member session can create a task owned by another current member', async () => {
  const r = await sessionReq('POST', '/w/acme/api/tasks', aliceLogin, {
    title: 'Created by Alice for Bob',
    owner_user_id: bob.id,
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.task.owner_user_id, bob.id);
  assert.deepEqual(r.json.task.owner_user, {
    user_id: bob.id,
    email: 'bob@example.com',
    name: 'Bob Person',
    role: 'member',
    member: true,
  });
  const events = await eventsFor(r.json.task.id);
  const ownerEvent = events.find((e) => e.type === 'task_owner_set');
  assert.equal(ownerEvent.data.new_user_id, bob.id);
  assert.equal(ownerEvent.actor, alice.id, 'UI actor is the usr_ id');

  // Same G1 rule through the UI add-task form.
  const goal = await acme.createGoal({
    id: 'goal_g1_form', title: 'G1 form goal', outcome: 'Outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'seed', now: T0,
  });
  const form = await req('POST', `/w/acme/goals/${goal.id}/tasks`, {
    cookie: aliceLogin.cookie,
    form: { _csrf: aliceLogin.csrf, title: 'Form task for Bob', owner_user_id: bob.id },
  });
  assert.equal(form.status, 303, form.text);
  const loc = new URL(form.location, base);
  const taskId = loc.searchParams.get('task');
  const detail = await req('GET', `/api/tasks/${taskId}`, { key });
  assert.equal(detail.json.task.owner_user_id, bob.id);
});

// --- PATCH owner, follow rule, G16 -----------------------------------------

test('PATCH /api/tasks/:id changes owner, follows open items and writes events', async () => {
  const task = await createTaskViaApi({ title: 'Follow rule task', owner_user_id: alice.id });
  // Multiple open items on one task are seeded directly (the API allows one open
  // item per task); the follow rule applies to every open/deferred row.
  const mkItem = (id, { status = 'open', assignee = null, deferredUntil = null } = {}) => {
    store.db.prepare(
      `INSERT INTO action_items (
         id, workspace_id, task_id, headline, question, options, kind, status,
         assignee_user_id, deferred_until, links, attachments, created_by, created_at, updated_at
       ) VALUES (?, 'ws_acme', ?, 'Q', 'Pick', '[]', 'info', ?, ?, ?, '[]', '[]', 'seed', ?, ?)`
    ).run(id, task.id, status, assignee, deferredUntil, T0, T0);
    return { id, status, assignee_user_id: assignee };
  };
  const iUnassigned = mkItem('act_follow_unassigned', { assignee: null });
  const iOld = mkItem('act_follow_old', { assignee: alice.id });
  const iOther = mkItem('act_follow_other', { assignee: carol.id });
  const deferred = mkItem('act_follow_deferred', {
    status: 'deferred',
    assignee: null,
    deferredUntil: '2030-01-01T00:00:00.000Z',
  });
  // Closed item assigned to alice stays as-is.
  const closed = mkItem('act_follow_closed', { assignee: alice.id });
  const ans = await req('POST', `/api/action-items/${closed.id}/answer`, {
    key,
    json: { answer: 'done' },
  });
  assert.equal(ans.status, 200, ans.text);

  const beforeOther = (await eventsFor(task.id)).filter(
    (e) => e.action_item_id === iOther.id && e.type.startsWith('action_item_a')
  ).length;

  const patch = await req('PATCH', `/api/tasks/${task.id}`, {
    key,
    json: { owner_user_id: bob.id, reason: 'handoff from Alice' },
  });
  assert.equal(patch.status, 200, patch.text);
  assert.equal(patch.json.task.owner_user_id, bob.id);

  const detail = await req('GET', `/api/tasks/${task.id}`, { key });
  const byId = new Map(detail.json.action_items.map((i) => [i.id, i]));
  assert.equal(byId.get(iUnassigned.id).assignee_user_id, bob.id);
  assert.equal(byId.get(iOld.id).assignee_user_id, bob.id);
  assert.equal(byId.get(iOther.id).assignee_user_id, carol.id, 'explicit other assignee stays');
  assert.equal(byId.get(deferred.id).assignee_user_id, bob.id);
  assert.equal(byId.get(closed.id).assignee_user_id, alice.id, 'closed items are untouched');
  assert.equal(byId.get(iUnassigned.id).assignee_user.user_id, bob.id);

  const events = detail.json.history;
  const ownerEvent = events.find((e) => e.type === 'task_owner_set' && e.action_item_id === null);
  assert.deepEqual(ownerEvent.data, {
    old_user_id: alice.id,
    new_user_id: bob.id,
    reason: 'handoff from Alice',
  });
  const followEvents = events.filter(
    (e) => e.type === 'action_item_assigned' && e.data && e.data.reason === 'task_owner_changed'
  );
  assert.equal(followEvents.length, 3, 'iUnassigned, iOld and deferred follow; iOther already equal');
  assert.deepEqual(followEvents.find((e) => e.action_item_id === iUnassigned.id).data, {
    old_user_id: null,
    new_user_id: bob.id,
    reason: 'task_owner_changed',
  });
  assert.deepEqual(followEvents.find((e) => e.action_item_id === iOld.id).data, {
    old_user_id: alice.id,
    new_user_id: bob.id,
    reason: 'task_owner_changed',
  });
  const otherEvents = events.filter((e) => e.action_item_id === iOther.id && e.type.startsWith('action_item_a'));
  assert.equal(otherEvents.length, beforeOther, 'no event for an item already at the new owner');

  // Clear owner: following items go null, explicit other assignee stays.
  const clear = await req('PATCH', `/api/tasks/${task.id}`, {
    key,
    json: { owner_user_id: null },
  });
  assert.equal(clear.status, 200, clear.text);
  assert.equal(clear.json.task.owner_user_id, null);
  assert.equal(clear.json.task.owner_user, null);
  const cleared = await req('GET', `/api/tasks/${task.id}`, { key });
  const byId2 = new Map(cleared.json.action_items.map((i) => [i.id, i]));
  assert.equal(byId2.get(iUnassigned.id).assignee_user_id, null);
  assert.equal(byId2.get(iOld.id).assignee_user_id, null);
  assert.equal(byId2.get(iOther.id).assignee_user_id, carol.id);
  const clearEvent = cleared.json.history.find(
    (e) => e.type === 'task_owner_cleared' && e.action_item_id === null
  );
  assert.deepEqual(clearEvent.data, { old_user_id: bob.id, new_user_id: null, reason: null });
  const unassignEvents = cleared.json.history.filter(
    (e) => e.type === 'action_item_unassigned' && e.data && e.data.reason === 'task_owner_changed'
  );
  assert.equal(unassignEvents.length, 3);
});

test('PATCH same owner is a 200 no-op; locked task 409; bad owner errors', async () => {
  const task = await createTaskViaApi({ title: 'Noop owner', owner_user_id: alice.id });
  const before = (await eventsFor(task.id)).length;
  const same = await req('PATCH', `/api/tasks/${task.id}`, {
    key,
    json: { owner_user_id: alice.id },
  });
  assert.equal(same.status, 200, same.text);
  assert.equal(same.json.task.owner_user_id, alice.id);
  assert.equal((await eventsFor(task.id)).length, before, 'no event for same-value patch');

  const locked = await acme.createTask({
    id: 'tsk_owner_locked',
    fields: {
      title: 'Locked owner task', outcome: null, acceptance: null, state: 'scheduled',
      project: null, goal_id: null, parent_id: null, owner_agent: null,
      owner_user_id: alice.id, priority: 'medium', next_check_at: T0,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed', locked: true,
    },
    actor: 'seed',
    now: T0,
  });
  const lockedPatch = await req('PATCH', `/api/tasks/${locked.id}`, {
    key,
    json: { owner_user_id: bob.id },
  });
  assert.equal(lockedPatch.status, 409, lockedPatch.text);
  assert.equal(lockedPatch.json.code, 'system_task_locked');

  const bad = await req('PATCH', `/api/tasks/${task.id}`, {
    key,
    json: { owner_user_id: outsider.id },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'owner_not_member');
  const invalid = await req('PATCH', `/api/tasks/${task.id}`, {
    key,
    json: { owner_email: 12 },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.code, 'invalid_owner');
});

test('G16: concurrent claim is compare-and-set; one wins, the loser gets 403 with no write/event', async () => {
  const task = await createTaskViaApi({ title: 'Claim race', owner_user_id: null });
  const [a, b] = await Promise.all([
    sessionReq('PATCH', `/w/acme/api/tasks/${task.id}`, aliceLogin, { owner_user_id: alice.id }),
    sessionReq('PATCH', `/w/acme/api/tasks/${task.id}`, bobLogin, { owner_user_id: bob.id }),
  ]);
  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 403], `${a.status}/${b.status} ${a.text} ${b.text}`);
  const loser = a.status === 403 ? a : b;
  assert.equal(loser.json.code, 'forbidden');
  const detail = await req('GET', `/api/tasks/${task.id}`, { key });
  const winnerId = detail.json.task.owner_user_id;
  assert.ok(winnerId === alice.id || winnerId === bob.id);
  const ownerEvents = detail.json.history.filter((e) => e.type === 'task_owner_set');
  assert.equal(ownerEvents.length, 1, 'one winner event only');
});

// --- permissions matrix -----------------------------------------------------

test('permissions: owner/admin and API key may change/clear any task owner', async () => {
  for (const actor of [ownerLogin, adminLogin]) {
    const task = await createTaskViaApi({ title: 'Privileged owner', owner_user_id: alice.id });
    const set = await sessionReq('PATCH', `/w/acme/api/tasks/${task.id}`, actor, {
      owner_user_id: bob.id,
    });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.task.owner_user_id, bob.id);
    const clear = await sessionReq('PATCH', `/w/acme/api/tasks/${task.id}`, actor, {
      owner_user_id: null,
    });
    assert.equal(clear.status, 200, clear.text);
    assert.equal(clear.json.task.owner_user_id, null);
  }
  const task = await createTaskViaApi({ title: 'Key owner', owner_user_id: alice.id });
  const set = await req('PATCH', `/api/tasks/${task.id}`, {
    key,
    json: { owner_user_id: carol.id },
  });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.json.task.owner_user_id, carol.id);
});

test('permissions: member may claim unowned/former-owned to self and clear self only', async () => {
  // Claim unowned (null) to self.
  const unowned = await createTaskViaApi({ title: 'Unowned claim', owner_user_id: null });
  const claim = await sessionReq('PATCH', `/w/acme/api/tasks/${unowned.id}`, aliceLogin, {
    owner_user_id: alice.id,
  });
  assert.equal(claim.status, 200, claim.text);
  assert.equal(claim.json.task.owner_user_id, alice.id);

  // Claim former-member-owned to self.
  const formerTask = await acme.createTask({
    id: 'tsk_former_owned',
    fields: {
      title: 'Former owned', outcome: null, acceptance: null, state: 'scheduled',
      project: null, goal_id: null, parent_id: null, owner_agent: null,
      owner_user_id: former.id, priority: 'medium', next_check_at: T0,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed',
    },
    actor: 'seed',
    now: T0,
  });
  const claimFormer = await sessionReq('PATCH', `/w/acme/api/tasks/${formerTask.id}`, aliceLogin, {
    owner_user_id: alice.id,
  });
  assert.equal(claimFormer.status, 200, claimFormer.text);
  assert.equal(claimFormer.json.task.owner_user_id, alice.id);

  // Clear self.
  const clearSelf = await sessionReq('PATCH', `/w/acme/api/tasks/${formerTask.id}`, aliceLogin, {
    owner_user_id: null,
  });
  assert.equal(clearSelf.status, 200, clearSelf.text);
  assert.equal(clearSelf.json.task.owner_user_id, null);

  // Setting unowned to someone else -> 403.
  const unowned2 = await createTaskViaApi({ title: 'Unowned other', owner_user_id: null });
  const toOther = await sessionReq('PATCH', `/w/acme/api/tasks/${unowned2.id}`, aliceLogin, {
    owner_user_id: bob.id,
  });
  assert.equal(toOther.status, 403, toOther.text);
  assert.equal(toOther.json.code, 'forbidden');
  assert.equal((await req('GET', `/api/tasks/${unowned2.id}`, { key })).json.task.owner_user_id, null);

  // Changing someone else's task -> 403 (to self, to other, or clear).
  const bobs = await createTaskViaApi({ title: 'Bob task', owner_user_id: bob.id });
  for (const payload of [
    { owner_user_id: alice.id },
    { owner_user_id: carol.id },
    { owner_user_id: null },
  ]) {
    const r = await sessionReq('PATCH', `/w/acme/api/tasks/${bobs.id}`, aliceLogin, payload);
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.code, 'forbidden');
  }
  assert.equal((await req('GET', `/api/tasks/${bobs.id}`, { key })).json.task.owner_user_id, bob.id);

  // Changing own claim to another member -> 403.
  const own = await createTaskViaApi({ title: 'Own task', owner_user_id: alice.id });
  const toBob = await sessionReq('PATCH', `/w/acme/api/tasks/${own.id}`, aliceLogin, {
    owner_user_id: bob.id,
  });
  assert.equal(toBob.status, 403, toBob.text);
  assert.equal(toBob.json.code, 'forbidden');
});

// --- action item create/assign ---------------------------------------------

test('action item create resolves assignee and applies the default rule', async () => {
  const ownedTask = await createTaskViaApi({ title: 'Owned item task', owner_user_id: alice.id });
  const defaulted = await req('POST', `/api/tasks/${ownedTask.id}/action-items`, {
    key,
    json: { headline: 'Default assignee', question: 'Q' },
  });
  assert.equal(defaulted.status, 201, defaulted.text);
  assert.equal(defaulted.json.action_item.assignee_user_id, alice.id);
  assert.deepEqual(defaulted.json.action_item.assignee_user, {
    user_id: alice.id,
    email: 'alice@example.com',
    name: 'Alice Person',
    role: 'member',
    member: true,
  });
  const events = await eventsFor(ownedTask.id);
  assert.ok(eventTypes(events).includes('action_item_created'));
  const assignEvent = events.find((e) => e.type === 'action_item_assigned' && e.action_item_id === defaulted.json.action_item.id);
  assert.deepEqual(assignEvent.data, { old_user_id: null, new_user_id: alice.id, reason: 'create' });

  // Explicit null suppresses the default.
  const ownedTask2 = await createTaskViaApi({ title: 'Explicit null item', owner_user_id: alice.id });
  const nulled = await req('POST', `/api/tasks/${ownedTask2.id}/action-items`, {
    key,
    json: { headline: 'No assignee', question: 'Q', assignee_user_id: null },
  });
  assert.equal(nulled.status, 201, nulled.text);
  assert.equal(nulled.json.action_item.assignee_user_id, null);
  assert.equal(nulled.json.action_item.assignee_user, null);
  assert.ok(!eventTypes(await eventsFor(ownedTask2.id)).includes('action_item_assigned'));

  // No task owner: falls back to the sole workspace owner role.
  const unownedTask = await createTaskViaApi({ title: 'Unowned item task', owner_user_id: null });
  const fallback = await req('POST', `/api/tasks/${unownedTask.id}/action-items`, {
    key,
    json: { headline: 'Sole owner fallback', question: 'Q' },
  });
  assert.equal(fallback.status, 201, fallback.text);
  assert.equal(fallback.json.action_item.assignee_user_id, owner.id);

  // Email resolution and conflicts/errors.
  const ownedTask3 = await createTaskViaApi({ title: 'Item resolution', owner_user_id: alice.id });
  const byEmail = await req('POST', `/api/tasks/${ownedTask3.id}/action-items`, {
    key,
    json: { headline: 'By email', question: 'Q', assignee_email: 'CAROL@example.com' },
  });
  assert.equal(byEmail.status, 201, byEmail.text);
  assert.equal(byEmail.json.action_item.assignee_user_id, carol.id);

  const ownedTask4 = await createTaskViaApi({ title: 'Item errors', owner_user_id: alice.id });
  const cases = [
    [{ assignee_user_id: bob.id, assignee_email: 'carol@example.com' }, 'assignee_conflict'],
    [{ assignee_user_id: null, assignee_email: 'carol@example.com' }, 'assignee_conflict'],
    [{ assignee_user_id: bob.id, assignee_email: null }, 'assignee_conflict'],
    [{ assignee_user_id: outsider.id }, 'assignee_not_member'],
    [{ assignee_email: 'nobody@example.com' }, 'assignee_not_member'],
    [{ assignee_user_id: 7 }, 'invalid_assignee'],
  ];
  for (const [payload, code] of cases) {
    const r = await req('POST', `/api/tasks/${ownedTask4.id}/action-items`, {
      key,
      json: { headline: 'Bad', question: 'Q', ...payload },
    });
    assert.equal(r.status, 400, `${JSON.stringify(payload)}: ${r.text}`);
    assert.equal(r.json.code, code);
  }

  // Misc one-call accepts the assignee fields and default rule.
  const misc = await acme.ensureMiscGoal();
  const miscAssigned = await req('POST', '/api/action-items', {
    key,
    json: { goal_id: misc.id, headline: 'Misc assigned', question: 'Q', assignee_user_id: bob.id },
  });
  assert.equal(miscAssigned.status, 201, miscAssigned.text);
  assert.equal(miscAssigned.json.action_item.assignee_user_id, bob.id);
  const miscDefault = await req('POST', '/api/action-items', {
    key,
    json: { goal_id: misc.id, headline: 'Misc default', question: 'Q' },
  });
  assert.equal(miscDefault.status, 201, miscDefault.text);
  assert.equal(miscDefault.json.action_item.assignee_user_id, owner.id);
});

test('POST /api/action-items/:id/assign validates, updates atomically and emits events', async () => {
  const task = await createTaskViaApi({ title: 'Assign task', owner_user_id: alice.id });
  const created = await req('POST', `/api/tasks/${task.id}/action-items`, {
    key,
    json: { headline: 'Assign me', question: 'Q', assignee_user_id: alice.id },
  });
  const item = created.json.action_item;

  const reassign = await req('POST', `/api/action-items/${item.id}/assign`, {
    key,
    json: { assignee_user_id: bob.id, reason: 'routing to Bob' },
  });
  assert.equal(reassign.status, 200, reassign.text);
  assert.equal(reassign.json.action_item.assignee_user_id, bob.id);
  assert.equal(reassign.json.action_item.assignee_user.email, 'bob@example.com');
  let events = await eventsFor(task.id);
  let assignEvent = events.find(
    (e) => e.type === 'action_item_assigned' && e.action_item_id === item.id && e.data.reason === 'routing to Bob'
  );
  assert.deepEqual(assignEvent.data, {
    old_user_id: alice.id,
    new_user_id: bob.id,
    reason: 'routing to Bob',
  });

  const same = await req('POST', `/api/action-items/${item.id}/assign`, {
    key,
    json: { assignee_user_id: bob.id },
  });
  assert.equal(same.status, 200, same.text);
  assert.equal((await eventsFor(task.id)).length, events.length, 'same value emits no event');

  const unassign = await req('POST', `/api/action-items/${item.id}/assign`, {
    key,
    json: { assignee_user_id: null },
  });
  assert.equal(unassign.status, 200, unassign.text);
  assert.equal(unassign.json.action_item.assignee_user_id, null);
  events = await eventsFor(task.id);
  const unassignEvent = events.find(
    (e) => e.type === 'action_item_unassigned' && e.action_item_id === item.id
  );
  assert.deepEqual(unassignEvent.data, { old_user_id: bob.id, new_user_id: null, reason: null });

  const missing = await req('POST', '/api/action-items/act_nope/assign', {
    key,
    json: { assignee_user_id: bob.id },
  });
  assert.equal(missing.status, 404, missing.text);

  const neither = await req('POST', `/api/action-items/${item.id}/assign`, { key, json: {} });
  assert.equal(neither.status, 400, neither.text);
  assert.equal(neither.json.code, 'assignee_required');

  for (const [payload, code] of [
    [{ assignee_user_id: outsider.id }, 'assignee_not_member'],
    [{ assignee_user_id: bob.id, assignee_email: 'carol@example.com' }, 'assignee_conflict'],
    [{ assignee_user_id: 9 }, 'invalid_assignee'],
  ]) {
    const r = await req('POST', `/api/action-items/${item.id}/assign`, { key, json: payload });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.json.code, code);
  }

  // Closed item -> 409 action_item_closed.
  const closedTask = await createTaskViaApi({ title: 'Closed assign', owner_user_id: alice.id });
  const closedItem = (await req('POST', `/api/tasks/${closedTask.id}/action-items`, {
    key,
    json: { headline: 'Closed', question: 'Q', assignee_user_id: alice.id },
  })).json.action_item;
  await req('POST', `/api/action-items/${closedItem.id}/answer`, { key, json: { answer: 'done' } });
  const closedAssign = await req('POST', `/api/action-items/${closedItem.id}/assign`, {
    key,
    json: { assignee_user_id: bob.id },
  });
  assert.equal(closedAssign.status, 409, closedAssign.text);
  assert.equal(closedAssign.json.code, 'action_item_closed');
});

test('permissions: member reassigns an open item only as task owner or current assignee', async () => {
  const makeItem = async (ownerId, assigneeId) => {
    const task = await createTaskViaApi({ title: 'Reassign perm', owner_user_id: ownerId });
    const r = await req('POST', `/api/tasks/${task.id}/action-items`, {
      key,
      json: { headline: 'Reassign', question: 'Q', assignee_user_id: assigneeId },
    });
    assert.equal(r.status, 201, r.text);
    return { task, item: r.json.action_item };
  };

  // Task owner can reassign.
  const ownedByAlice = await makeItem(alice.id, bob.id);
  const ownerReassign = await sessionReq(
    'POST',
    `/w/acme/api/action-items/${ownedByAlice.item.id}/assign`,
    aliceLogin,
    { assignee_user_id: carol.id }
  );
  assert.equal(ownerReassign.status, 200, ownerReassign.text);
  assert.equal(ownerReassign.json.action_item.assignee_user_id, carol.id);

  // Current assignee can reassign.
  const assignedToBob = await makeItem(alice.id, bob.id);
  const assigneeReassign = await sessionReq(
    'POST',
    `/w/acme/api/action-items/${assignedToBob.item.id}/assign`,
    bobLogin,
    { assignee_user_id: carol.id }
  );
  assert.equal(assigneeReassign.status, 200, assigneeReassign.text);
  assert.equal(assigneeReassign.json.action_item.assignee_user_id, carol.id);

  // Member who is neither task owner nor assignee -> 403.
  const other = await makeItem(alice.id, bob.id);
  const forbidden = await sessionReq(
    'POST',
    `/w/acme/api/action-items/${other.item.id}/assign`,
    carolLogin,
    { assignee_user_id: carol.id }
  );
  assert.equal(forbidden.status, 403, forbidden.text);
  assert.equal(forbidden.json.code, 'forbidden');
  assert.equal(
    (await req('GET', `/api/tasks/${other.task.id}`, { key })).json.action_items[0].assignee_user_id,
    bob.id
  );

  // owner/admin can reassign any item.
  const adminItem = await makeItem(alice.id, bob.id);
  const adminReassign = await sessionReq(
    'POST',
    `/w/acme/api/action-items/${adminItem.item.id}/assign`,
    adminLogin,
    { assignee_user_id: carol.id }
  );
  assert.equal(adminReassign.status, 200, adminReassign.text);
});

// --- Only mine filters ------------------------------------------------------

test('GET /api/tasks Only mine, owner_user_id and unassigned filters', async () => {
  const goal = await acme.createGoal({
    id: 'goal_task_filters', title: 'Task filters', outcome: 'Outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'seed', now: T0,
  });
  const mk = async (id, extra = {}) => acme.createTask({
    id,
    fields: {
      title: id, outcome: null, acceptance: null, state: 'scheduled',
      project: null, goal_id: goal.id, parent_id: null, owner_agent: null,
      owner_user_id: null, priority: 'medium', next_check_at: T0,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed', ...extra,
    },
    actor: 'seed',
    now: T0,
  });
  await mk('tf_alice', { owner_user_id: alice.id });
  await mk('tf_bob', { owner_user_id: bob.id });
  await mk('tf_null', { owner_user_id: null });
  await mk('tf_former', { owner_user_id: former.id });
  await mk('tf_alice_done', { owner_user_id: alice.id, state: 'done' });
  await mk('tf_null_done', { owner_user_id: null, state: 'done' });
  await mk('tf_bob_item_alice', { owner_user_id: bob.id });
  const itemAlice = await acme.createActionItem('tf_bob_item_alice', {
    id: 'act_tf_alice_item', headline: 'For Alice', question: 'Q', options: '[]', kind: 'info',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: null, queue_task_id: null, source: 'seed', assignee_user_id: alice.id,
    actor: 'seed', now: T0,
  });
  assert.ok(itemAlice);
  // Deferred item assigned to Alice also puts its task on her.
  await mk('tf_deferred_alice', { owner_user_id: bob.id });
  const deferredResult = await acme.createActionItem('tf_deferred_alice', {
    id: 'act_tf_deferred_alice', headline: 'Deferred for Alice', question: 'Q', options: '[]', kind: 'info',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: null, queue_task_id: null, source: 'seed', assignee_user_id: alice.id,
    actor: 'seed', now: T0,
  });
  await acme.deferActionItem(deferredResult.action_item.id, { until: '2030-01-01T00:00:00.000Z', actor: 'seed', now: T0 });

  const mine = await req('GET', `/w/acme/api/tasks?mine=1&goal_id=${goal.id}`, {
    cookie: aliceLogin.cookie,
  });
  assert.equal(mine.status, 200, mine.text);
  const mineIds = mine.json.tasks.map((t) => t.id).sort();
  assert.deepEqual(mineIds, ['tf_alice', 'tf_bob_item_alice', 'tf_deferred_alice']);

  const ownerMe = await req('GET', `/w/acme/api/tasks?owner_user_id=me&goal_id=${goal.id}`, {
    cookie: aliceLogin.cookie,
  });
  assert.equal(ownerMe.status, 200, ownerMe.text);
  assert.deepEqual(ownerMe.json.tasks.map((t) => t.id).sort(), mineIds);

  const stateIntersect = await req(
    'GET',
    `/w/acme/api/tasks?mine=1&state=done&goal_id=${goal.id}`,
    { cookie: aliceLogin.cookie }
  );
  assert.equal(stateIntersect.status, 200, stateIntersect.text);
  assert.equal(stateIntersect.json.count, 0, 'terminal tasks are never on you');

  const conflict1 = await req('GET', `/w/acme/api/tasks?mine=1&owner_user_id=${bob.id}`, {
    cookie: aliceLogin.cookie,
  });
  assert.equal(conflict1.status, 400);
  assert.equal(conflict1.json.code, 'filter_conflict');
  const conflict2 = await req('GET', '/w/acme/api/tasks?mine=1&owner_user_id=unassigned', {
    cookie: aliceLogin.cookie,
  });
  assert.equal(conflict2.status, 400);
  assert.equal(conflict2.json.code, 'filter_conflict');
  const invalid = await req('GET', '/api/tasks?mine=2', { key });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.code, 'invalid_filter');

  const keyMine = await req('GET', '/api/tasks?mine=1', { key });
  assert.equal(keyMine.status, 400);
  assert.equal(keyMine.json.code, 'mine_requires_session');
  const keyMe = await req('GET', '/api/tasks?owner_user_id=me', { key });
  assert.equal(keyMe.status, 400);
  assert.equal(keyMe.json.code, 'mine_requires_session');

  const exact = await req('GET', `/api/tasks?owner_user_id=${bob.id}&goal_id=${goal.id}`, { key });
  assert.equal(exact.status, 200, exact.text);
  assert.deepEqual(exact.json.tasks.map((t) => t.id).sort(), ['tf_bob', 'tf_bob_item_alice', 'tf_deferred_alice']);

  const unassigned = await req('GET', `/api/tasks?owner_user_id=unassigned&goal_id=${goal.id}`, { key });
  assert.equal(unassigned.status, 200, unassigned.text);
  assert.deepEqual(unassigned.json.tasks.map((t) => t.id).sort(), ['tf_former', 'tf_null']);
  const nullFilter = await req('GET', `/api/tasks?owner_user_id=null&goal_id=${goal.id}`, { key });
  assert.equal(nullFilter.status, 200, nullFilter.text);
  assert.deepEqual(nullFilter.json.tasks.map((t) => t.id).sort(), ['tf_former', 'tf_null']);
  const formerOut = unassigned.json.tasks.find((t) => t.id === 'tf_former');
  assert.equal(formerOut.owner_user_id, former.id);
  assert.equal(formerOut.owner_user.member, false);
  assert.equal(formerOut.owner_user.role, null);
  assert.equal(formerOut.owner_user.email, 'former@example.com');

  const mineOffExplicit = await req(
    'GET',
    `/api/tasks?mine=0&owner_user_id=${bob.id}&goal_id=${goal.id}`,
    { key }
  );
  assert.equal(mineOffExplicit.status, 200, mineOffExplicit.text);
  assert.deepEqual(mineOffExplicit.json.tasks.map((t) => t.id).sort(), ['tf_bob', 'tf_bob_item_alice', 'tf_deferred_alice']);
});

test('GET /api/queue Only mine and assignee filters', async () => {
  const mkBlocked = async (id, assigneeId) => {
    await acme.createTask({
      id,
      fields: {
        title: id, outcome: null, acceptance: null, state: 'blocked_on_owner',
        project: 'mine-q', goal_id: null, parent_id: null, owner_agent: null,
        owner_user_id: null, priority: 'medium', next_check_at: null,
        condition: null, timeout_at: null, needs_by: null, links: '[]',
        last_checked_at: null, created_by: 'seed',
      },
      actor: 'seed',
      now: T0,
    });
    const item = await acme.createActionItem(id, {
      id: `act_${id}`, headline: id, question: 'Q', options: '[]', kind: 'info',
      recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
      dedupeKey: null, queue_task_id: null, source: 'seed', assignee_user_id: assigneeId,
      actor: 'seed', now: T0,
    });
    return item;
  };
  await mkBlocked('tq_alice', alice.id);
  await mkBlocked('tq_bob', bob.id);
  await mkBlocked('tq_null', null);
  await mkBlocked('tq_former', former.id);

  const mine = await req('GET', '/w/acme/api/queue?mine=1&project=mine-q', {
    cookie: aliceLogin.cookie,
  });
  assert.equal(mine.status, 200, mine.text);
  assert.deepEqual(mine.json.items.map((i) => i.id), ['act_tq_alice']);
  assert.equal(mine.json.items[0].assignee_user.user_id, alice.id);

  const byMe = await req('GET', '/w/acme/api/queue?assignee_user_id=me&project=mine-q', {
    cookie: aliceLogin.cookie,
  });
  assert.equal(byMe.status, 200, byMe.text);
  assert.deepEqual(byMe.json.items.map((i) => i.id), ['act_tq_alice']);

  const unassigned = await req('GET', '/api/queue?assignee_user_id=unassigned&project=mine-q', { key });
  assert.equal(unassigned.status, 200, unassigned.text);
  assert.deepEqual(unassigned.json.items.map((i) => i.id).sort(), ['act_tq_former', 'act_tq_null']);
  const formerItem = unassigned.json.items.find((i) => i.id === 'act_tq_former');
  assert.equal(formerItem.assignee_user.member, false);

  const exact = await req('GET', `/api/queue?assignee_user_id=${bob.id}&project=mine-q`, { key });
  assert.equal(exact.status, 200, exact.text);
  assert.deepEqual(exact.json.items.map((i) => i.id), ['act_tq_bob']);

  const conflict = await req('GET', `/w/acme/api/queue?mine=1&assignee_user_id=${bob.id}`, {
    cookie: aliceLogin.cookie,
  });
  assert.equal(conflict.status, 400);
  assert.equal(conflict.json.code, 'filter_conflict');
  const invalid = await req('GET', '/api/queue?mine=x', { key });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.code, 'invalid_filter');
  const keyMine = await req('GET', '/api/queue?mine=1', { key });
  assert.equal(keyMine.status, 400);
  assert.equal(keyMine.json.code, 'mine_requires_session');
});

test('goals: counts.tasks_unowned, decorated rows and goal detail mine=1', async () => {
  const goal = await acme.createGoal({
    id: 'goal_unowned', title: 'Unowned goal', outcome: 'Outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'seed', now: T0,
  });
  const mk = async (id, extra = {}) => acme.createTask({
    id,
    fields: {
      title: id, outcome: null, acceptance: null, state: 'scheduled',
      project: null, goal_id: goal.id, parent_id: null, owner_agent: null,
      owner_user_id: null, priority: 'medium', next_check_at: T0,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed', ...extra,
    },
    actor: 'seed',
    now: T0,
  });
  await mk('gu_alice', { owner_user_id: alice.id });
  await mk('gu_null', { owner_user_id: null });
  await mk('gu_former', { owner_user_id: former.id });
  await mk('gu_done_null', { owner_user_id: null, state: 'done' });
  await mk('gu_bob_item_alice', { owner_user_id: bob.id });
  const item = await acme.createActionItem('gu_bob_item_alice', {
    id: 'act_gu_item', headline: 'Goal item', question: 'Q', options: '[]', kind: 'info',
    recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]',
    dedupeKey: null, queue_task_id: null, source: 'seed', assignee_user_id: alice.id,
    actor: 'seed', now: T0,
  });
  assert.ok(item);

  const detail = await req('GET', `/api/goals/${goal.id}`, { key });
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.counts.tasks_unowned, 2, 'null + former member, terminal excluded');
  const taskById = new Map(detail.json.tasks.map((t) => [t.id, t]));
  assert.equal(taskById.get('gu_alice').owner_user.email, 'alice@example.com');
  assert.equal(taskById.get('gu_former').owner_user.member, false);
  assert.equal(taskById.get('gu_bob_item_alice').owner_user_id, bob.id);
  const itemOut = detail.json.action_items.find((i) => i.id === 'act_gu_item');
  assert.equal(itemOut.assignee_user.user_id, alice.id);

  const list = await req('GET', '/api/goals', { key });
  assert.equal(list.status, 200, list.text);
  const goalOut = list.json.goals.find((g) => g.id === goal.id);
  assert.equal(goalOut.counts.tasks_unowned, 2);

  const mine = await req('GET', `/w/acme/api/goals/${goal.id}?mine=1`, {
    cookie: aliceLogin.cookie,
  });
  assert.equal(mine.status, 200, mine.text);
  assert.deepEqual(mine.json.tasks.map((t) => t.id).sort(), ['gu_alice', 'gu_bob_item_alice']);
  assert.equal(mine.json.counts.tasks_total, 5, 'counts stay whole');
  assert.equal(mine.json.counts.tasks_unowned, 2, 'counts stay whole');

  const keyMine = await req('GET', `/api/goals/${goal.id}?mine=1`, { key });
  assert.equal(keyMine.status, 400);
  assert.equal(keyMine.json.code, 'mine_requires_session');
});

// --- MCP --------------------------------------------------------------------

async function mcpCall(id, method, params = {}) {
  const r = await req('POST', '/mcp', {
    key,
    headers: { accept: 'application/json, text/event-stream' },
    json: { jsonrpc: '2.0', id, method, params },
  });
  return r;
}

async function mcpTool(name, args = {}) {
  const r = await mcpCall(900 + Math.floor(Math.random() * 1000), 'tools/call', {
    name,
    arguments: args,
  });
  assert.equal(r.status, 200, r.text);
  const result = r.json.result;
  if (result.isError) return { error: result.structuredContent };
  return { payload: result.structuredContent || JSON.parse(result.content[0].text) };
}

test('MCP tools expose owner/assignee fields, filters and assign_action_item', async () => {
  const list = await mcpCall(1, 'tools/list');
  assert.equal(list.status, 200, list.text);
  const tools = list.json.result.tools;
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('assign_action_item'));
  const createTaskTool = tools.find((t) => t.name === 'create_task');
  assert.match(createTaskTool.description, /Owner is the human/i);
  assert.match(createTaskTool.description, /Agent is owner_agent/i);
  assert.ok(createTaskTool.inputSchema.properties.owner_user_id);
  assert.ok(createTaskTool.inputSchema.properties.owner_email);
  const listTasksTool = tools.find((t) => t.name === 'list_tasks');
  assert.ok(listTasksTool.inputSchema.properties.mine);
  assert.ok(listTasksTool.inputSchema.properties.owner_user_id);
  const listQueueTool = tools.find((t) => t.name === 'list_queue');
  assert.ok(listQueueTool.inputSchema.properties.mine);
  assert.ok(listQueueTool.inputSchema.properties.assignee_user_id);
  const patchTool = tools.find((t) => t.name === 'patch_task');
  assert.ok(patchTool.inputSchema.properties.owner_user_id);
  assert.ok(patchTool.inputSchema.properties.reason);
  const assignTool = tools.find((t) => t.name === 'assign_action_item');
  assert.ok(assignTool.inputSchema.properties.assignee_user_id);

  const created = await mcpTool('create_task', {
    title: 'MCP owned task',
    owner_email: 'alice@example.com',
  });
  assert.equal(created.payload.task.owner_user_id, alice.id);
  assert.equal(created.payload.task.owner_user.email, 'alice@example.com');

  const patched = await mcpTool('patch_task', {
    id: created.payload.task.id,
    owner_user_id: bob.id,
    reason: 'mcp handoff',
  });
  assert.equal(patched.payload.task.owner_user_id, bob.id);

  const item = await mcpTool('create_action_item', {
    task_id: created.payload.task.id,
    headline: 'MCP item',
    question: 'Q',
    assignee_user_id: alice.id,
  });
  assert.equal(item.payload.action_item.assignee_user_id, alice.id);

  const assigned = await mcpTool('assign_action_item', {
    id: item.payload.action_item.id,
    assignee_user_id: carol.id,
    reason: 'mcp routing',
  });
  assert.equal(assigned.payload.action_item.assignee_user_id, carol.id);

  const mine = await mcpTool('list_tasks', { mine: true });
  assert.equal(mine.error.status, 400);
  assert.equal(mine.error.code, 'mine_requires_session');

  const filtered = await mcpTool('list_tasks', { owner_user_id: bob.id });
  assert.ok(filtered.payload.tasks.some((t) => t.id === created.payload.task.id));

  const goal = await mcpTool('get_goal', { id: 'goal_unowned' });
  assert.equal(goal.payload.counts.tasks_unowned, 2);
});
