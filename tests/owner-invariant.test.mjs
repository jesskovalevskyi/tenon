// Slava 2026-12-31: a task can never be unassigned if an agent owns it, and a task
// always needs one owner (agent-owned tasks render the agent as owner; no owner ->
// the creating agent / jess picks it up).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-owner-invariant-'));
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
delete process.env.TENON_DEFAULT_AGENT;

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

const T0 = '2026-12-31T10:00:00.000Z';

function req(method, pathname, { cookie, key, headers = {}, json, form } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (key) h.authorization = `Bearer ${key}`;
  let body;
  if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form !== undefined) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  return fetch(base + pathname, { method, headers: h, body, redirect: 'manual' }).then(async (res) => {
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* html */ }
    return {
      status: res.status,
      text,
      json: parsed,
      location: res.headers.get('location'),
      setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
    };
  });
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

async function login(email, sub, name) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  fake.setClaimsForState(state, { sub, email, email_verified: true, name });
  const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  return cookie;
}

const owner = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner Person', now: T0 });
const alice = await store.upsertUser({ googleSub: 'sub_alice', email: 'alice@example.com', name: 'Alice Person', now: T0 });
await store.createWorkspace({ id: 'ws_oi', name: 'Owner Inv', slug: 'oi', ownerUserId: owner.id, createdBy: 'cli', now: T0 });
store.db.prepare('INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)')
  .run('ws_oi', alice.id, 'member', T0);
const aliceCookie = await login('alice@example.com', 'sub_alice', 'Alice Person');

const generated = generateApiKey();
await store.createApiKey({
  id: 'key_oi', workspaceId: 'ws_oi', keyHash: generated.keyHash, prefix: generated.prefix,
  label: 'oi-cli', createdBy: 'owner@example.com', now: T0,
});
const apiKey = generated.key;
const ws = store.forWorkspace('ws_oi');

// --- server invariant -------------------------------------------------------

test('POST /api/tasks with no owner gives the task an owner (creating agent / jess)', async () => {
  const res = await req('POST', '/api/tasks', { key: apiKey, json: { title: 'Ownerless attempt' } });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.task.owner_agent, 'jess', 'default agent owns a task created without an owner');
  assert.equal(res.json.task.owner_user_id, null);

  const explicit = await req('POST', '/api/tasks', { key: apiKey, json: { title: 'Scout task', owner_agent: 'scout' } });
  assert.equal(explicit.status, 201, explicit.text);
  assert.equal(explicit.json.task.owner_agent, 'scout');

  const human = await req('POST', '/api/tasks', {
    key: apiKey,
    json: { title: 'Human task', owner_user_id: alice.id },
  });
  assert.equal(human.status, 201, human.text);
  assert.equal(human.json.task.owner_user_id, alice.id);
  assert.equal(human.json.task.owner_agent, null, 'a human-owned task keeps its agent unset');
});

test('PATCH that clears the owner of an agent-owned task is rejected 409', async () => {
  const created = await req('POST', '/api/tasks', { key: apiKey, json: { title: 'Agent owned' } });
  const id = created.json.task.id;
  const cleared = await req('PATCH', `/api/tasks/${id}`, { key: apiKey, json: { owner_user_id: null } });
  assert.equal(cleared.status, 409, cleared.text);
  assert.equal(cleared.json.code, 'owner_agent_owned');
  const row = await ws.getTaskRow(id);
  assert.equal(row.owner_agent, 'jess');
});

test('PATCH that would leave neither owner assigns the default agent instead', async () => {
  const human = await req('POST', '/api/tasks', {
    key: apiKey,
    json: { title: 'Human owned only', owner_user_id: alice.id },
  });
  const id = human.json.task.id;
  const cleared = await req('PATCH', `/api/tasks/${id}`, { key: apiKey, json: { owner_user_id: null } });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.task.owner_user_id, null);
  assert.equal(cleared.json.task.owner_agent, 'jess', 'jess picks up an otherwise ownerless task');

  const agentOnly = await req('POST', '/api/tasks', { key: apiKey, json: { title: 'Agent only', owner_agent: 'scout' } });
  const clearedAgent = await req('PATCH', `/api/tasks/${agentOnly.json.task.id}`, {
    key: apiKey,
    json: { owner_agent: null },
  });
  assert.equal(clearedAgent.status, 200, clearedAgent.text);
  assert.equal(clearedAgent.json.task.owner_agent, 'jess', 'clearing the only owner hands the task to jess');
});

test('created_by email or non-agent token never becomes owner_agent', async () => {
  const viaEmail = await req('POST', '/api/tasks', {
    key: apiKey,
    json: { title: 'Created by a person email', created_by: 'someone@example.com' },
  });
  assert.equal(viaEmail.status, 201, viaEmail.text);
  assert.equal(viaEmail.json.task.owner_agent, 'jess');
  assert.equal(viaEmail.json.task.owner_agent.includes('@'), false);

  const viaToken = await req('POST', '/api/tasks', {
    key: apiKey,
    json: { title: 'Created by a user id', created_by: 'usr_abc123' },
  });
  assert.equal(viaToken.status, 201, viaToken.text);
  assert.equal(viaToken.json.task.owner_agent, 'jess');
});

test('the goal page task form never creates an ownerless task', async () => {
  const goalPage = await req('GET', '/w/oi/goals/goal_oi', { cookie: aliceCookie });
  assert.equal(goalPage.status, 200, goalPage.text);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(goalPage.text)[1];
  // The rendered form posts blank owner fields: Agent '' and Owner '' (explicit null).
  const created = await req('POST', '/w/oi/goals/goal_oi/tasks', {
    cookie: aliceCookie,
    form: { _csrf: csrf, title: 'Form task with no owner', owner_agent: '', owner_email: '' },
  });
  assert.equal(created.status, 303, created.text);
  const rows = await ws.listTasksByGoal('goal_oi');
  const task = rows.find((t) => t.title === 'Form task with no owner');
  assert.ok(task, 'form task created');
  assert.equal(task.owner_agent, 'jess', 'blank owner on the goal form defaults to jess');
  assert.equal(task.owner_user_id, null);
});

// --- UI ---------------------------------------------------------------------

const goal = await ws.createGoal({
  id: 'goal_oi', title: 'Owner invariant', outcome: 'No unassigned agent tasks',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'suds', target_date: null,
  actor: 'seed', now: T0,
});
const now = new Date().toISOString();
await ws.createTask({
  id: 'tsk_agent_only', fields: {
    title: 'Agent owned task', outcome: null, acceptance: null, state: 'blocked_on_owner',
    project: null, goal_id: 'goal_oi', owner_agent: 'jess', owner_user_id: null,
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed',
  }, actor: 'seed', now,
});
await ws.createActionItem('tsk_agent_only', {
  id: 'act_agent_only', headline: 'Agent-owned ask', question: 'Approve?', context: null,
  options: '[]', kind: 'info', recommendation: null, needs_by: null, if_missed: null,
  links: '[]', assignee_user_id: null,
}, { actor: 'seed', now });
await ws.createTask({
  id: 'tsk_truly_unowned', fields: {
    title: 'Truly unowned task', outcome: null, acceptance: null, state: 'scheduled',
    project: null, goal_id: 'goal_oi', owner_agent: null, owner_user_id: null,
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed', system_key: null, locked: false,
  }, actor: 'seed', now,
});

test('agent-owned task renders no Unassigned on the list, goal page and Inbox', async () => {
  const home = await req('GET', '/w/oi/', { cookie: aliceCookie });
  assert.equal(home.status, 200, home.text);
  const card = /id="task-tsk_agent_only"[\s\S]*?(?=id="task-|<\/section>|$)/.exec(home.text);
  assert.ok(card, 'agent-owned card present');
  assert.doesNotMatch(card[0], /Unassigned/, 'agent-owned card must not say Unassigned');
  assert.match(card[0], /Agent: jess/);

  const goalPage = await req('GET', '/w/oi/goals/goal_oi', { cookie: aliceCookie });
  assert.equal(goalPage.status, 200, goalPage.text);
  const row = /id="task-tsk_agent_only"[\s\S]*?<\/tr>/.exec(goalPage.text);
  assert.ok(row, 'agent-owned row present on the goal page');
  assert.doesNotMatch(row[0], /Unassigned/);
  assert.match(row[0], /Owner: jess \(agent\)/);

  const decisions = await req('GET', '/w/oi/decisions', { cookie: aliceCookie });
  assert.equal(decisions.status, 200, decisions.text);
  assert.match(decisions.text, /For: jess \(agent\)/);
  assert.doesNotMatch(decisions.text, /For: Unassigned/);
  // The Unassigned counter only counts items whose task has no owner at all.
  assert.doesNotMatch(decisions.text, /Unassigned \(1\)/);
});

test('a task with neither owner still renders Unassigned', async () => {
  const home = await req('GET', '/w/oi/', { cookie: aliceCookie });
  assert.equal(home.status, 200, home.text);
  const card = /id="task-tsk_truly_unowned"[\s\S]*?(?=id="task-|<\/section>|$)/.exec(home.text);
  assert.ok(card, 'unowned card present');
  assert.match(card[0], /Unassigned/);
});

// --- system tasks -----------------------------------------------------------

test('the pull-forward scan system task is created with an agent owner (jess)', async () => {
  // An active agent makes pull-forward mode enableable.
  await ws.createTask({
    id: 'tsk_active_agent', fields: {
      title: 'Active agent task', outcome: null, acceptance: null, state: 'scheduled',
      project: null, goal_id: 'goal_oi', owner_agent: 'scout', owner_user_id: null,
      next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed',
    }, actor: 'seed', now,
  });
  await ws.enablePullForward({ now: new Date().toISOString(), actor: 'owner' });
  const tasks = await ws.listTasks({});
  const scan = tasks.find((t) => t.system_key === 'pull_forward_scan');
  assert.ok(scan, 'scan task created');
  assert.equal(scan.owner_agent, 'jess', 'system scan task is owned by the default agent');
});
