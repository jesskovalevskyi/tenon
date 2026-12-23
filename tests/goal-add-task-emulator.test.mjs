// Hosted UI: add task / sub-task under a goal, optionally blocked on the owner
// (Firestore emulator). Skips when FIRESTORE_EMULATOR_HOST is not set.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { clearEmulator } from './helpers/firestore-emulator.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const skip = emulator ? false : 'FIRESTORE_EMULATOR_HOST not set';

const fake = createFakeOidc();
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'firestore';
process.env.TENON_FIRESTORE_PROJECT = 'tenon-goal-task-emulator';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';

let server;
let store;
let base;
let fakeProviderSet = false;

async function ensureServer() {
  if (server) return;
  const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
  if (!fakeProviderSet) {
    setOidcProviderFactory(async () => fake.provider);
    fakeProviderSet = true;
  }
  const mod = await import('../server.mjs');
  server = mod.server;
  store = mod.store;
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await clearEmulator(store.db);
}

after(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
});

async function req(method, pathname, { cookie, headers = {}, form, json } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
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
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!raw) return null;
  return raw.split(';')[0];
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email, { sub, name } = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie, `login cookie for ${email}`);
  return cookie;
}

test('Firestore goal add-task: auth/CSRF, validation, nested sub-task, blocked queue', { skip }, async () => {
  await ensureServer();
  const now = new Date().toISOString();
  await store.createWorkspace({
    id: 'ws_ui', name: 'UI Co', slug: 'ui', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
  });
  await store.createInvite('ws_ui', {
    id: 'inv_bob_ui', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
  });
  const ws = store.forWorkspace('ws_ui');
  await ws.createGoal({
    id: 'goal_ui', title: 'Firestore UI goal', outcome: 'Add tasks from the goal page',
    status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
    actor: 'seed', now,
  });
  const parentId = 'tsk_parent';
  await ws.createTask({
    id: parentId,
    fields: {
      title: 'Firestore parent story', outcome: null, acceptance: null, state: 'scheduled', project: null,
      goal_id: 'goal_ui', parent_id: null, owner_agent: 'agent',
      next_check_at: new Date(Date.now() + 86400000).toISOString(), condition: null,
      timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    },
    actor: 'seed', now,
  });
  const generated = generateApiKey();
  await store.createApiKey({
    id: 'key_ui', workspaceId: 'ws_ui', keyHash: generated.keyHash, prefix: generated.prefix,
    label: 'test-agent', createdBy: 'alice@example.com', now,
  });
  const apiAuth = { authorization: `Bearer ${generated.key}` };

  const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
  const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });

  // Anonymous POST is 401 session-expired.
  const anon = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    form: { title: 'Anon', _csrf: 'x' },
  });
  assert.equal(anon.status, 401);
  assert.match(anon.text, /Session expired/i);

  // Goal page shows the form with CSRF and the parent dropdown.
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h2>Add task<\/h2>/);
  assert.match(page.text, /action="\/w\/ui\/goals\/goal_ui\/tasks"/);
  assert.match(page.text, /name="parent_id"/);
  assert.match(page.text, /Firestore parent story/);
  const csrf = csrfFrom(page.text);

  // Missing CSRF -> 403; cross-origin -> 403.
  const noCsrf = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, form: { title: 'No CSRF' },
  });
  assert.equal(noCsrf.status, 403);
  const crossOrigin = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, headers: { origin: 'http://evil.example' },
    form: { title: 'Cross origin', _csrf: csrf },
  });
  assert.equal(crossOrigin.status, 403);

  // Validation error re-renders with 400 and does not create a task.
  const bad = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, form: { title: '', _csrf: csrf },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /title is required/i);
  assert.match(bad.text, /<h2>Add task<\/h2>/);
  const tasksAfterBad = await ws.listTasksByGoal('goal_ui', { mode: 'goalPage' });
  assert.equal(tasksAfterBad.length, 1, 'no task created on validation error');

  // Member can add a nested sub-task; 303 back with flash.
  const bobPage = await req('GET', '/w/ui/goals/goal_ui', { cookie: bobCookie });
  assert.equal(bobPage.status, 200, bobPage.text);
  const bobCsrf = csrfFrom(bobPage.text);
  const childRes = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: bobCookie,
    form: {
      title: 'Firestore child task', outcome: 'Child outcome', acceptance: 'Child acceptance',
      owner_agent: 'agent-one', parent_id: parentId,
      next_check_at: new Date(Date.now() + 3600000).toISOString(), _csrf: bobCsrf,
    },
  });
  assert.equal(childRes.status, 303, childRes.text);
  const childLoc = new URL(childRes.location, base);
  assert.equal(childLoc.pathname, '/w/ui/goals/goal_ui');
  assert.equal(childLoc.searchParams.get('flash'), 'task_created');
  const childId = childLoc.searchParams.get('task');
  const child = await ws.getTaskRow(childId);
  assert.equal(child.state, 'scheduled');
  assert.equal(child.parent_id, parentId);
  assert.equal(child.goal_id, 'goal_ui');
  assert.equal(child.created_by, 'bob@example.com');

  const childPage = await req('GET', `/w/ui/goals/goal_ui?flash=task_created&task=${childId}`, { cookie: aliceCookie });
  assert.equal(childPage.status, 200, childPage.text);
  assert.match(childPage.text, /Task added: Firestore child task/);
  assert.match(childPage.text, /class="card task-item task-child"/);
  assert.match(childPage.text, new RegExp(`id="progress-task-${childId}"`));
  assert.match(childPage.text, /breadcrumb/);

  // Blocked on owner: action item created in the same request; task lands blocked_on_owner.
  const blockedNeedsBy = new Date(Date.now() + 3 * 86400000).toISOString();
  const blockedRes = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    form: {
      title: 'Firestore blocked child', parent_id: parentId,
      headline: 'Approve Firestore child plan',
      question: 'Ship behind a flag?',
      kind: 'decision',
      options: 'Ship it\nWait',
      recommendation: 'Ship it',
      blocked_needs_by: blockedNeedsBy,
      _csrf: csrf,
    },
  });
  assert.equal(blockedRes.status, 303, blockedRes.text);
  const blockedTaskId = new URL(blockedRes.location, base).searchParams.get('task');
  const blockedTask = await ws.getTaskRow(blockedTaskId);
  assert.equal(blockedTask.state, 'blocked_on_owner');
  assert.ok(blockedTask.action_item_id);
  const item = await ws.getActionItemRow(blockedTask.action_item_id);
  assert.equal(item.task_id, blockedTaskId);
  assert.equal(item.status, 'open');
  assert.equal(item.kind, 'decision');
  assert.equal(item.headline, 'Approve Firestore child plan');
  assert.equal(item.needs_by, blockedNeedsBy);
  assert.equal(item.source, 'ui');

  const queue = await req('GET', '/api/queue', { headers: apiAuth });
  assert.equal(queue.status, 200, queue.text);
  const queued = queue.json.items.find((it) => it.id === item.id);
  assert.ok(queued, 'action item visible in /api/queue');
  assert.equal(queued.task_id, blockedTaskId);
  assert.equal(queued.task_state, 'blocked_on_owner');

  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.equal(decisions.status, 200, decisions.text);
  assert.match(decisions.text, /Approve Firestore child plan/);
  assert.match(decisions.text, new RegExp(`/w/ui/ui/action-items/${item.id}/answer`));

  // Member still cannot use owner-only routes.
  assert.equal((await req('GET', '/w/ui/invites', { cookie: bobCookie })).status, 403);
  assert.equal((await req('GET', '/w/ui/settings/members', { cookie: bobCookie })).status, 403);
});
