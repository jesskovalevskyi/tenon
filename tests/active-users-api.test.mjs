// Active-user metric slice 1: service ingest contract, Tenon emitters (session + API
// key owner), best-effort failure handling, and GET /api/metrics/active-users.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';
import { INTERNAL_USER_IDS } from '../lib/external-workspaces.mjs';
import { ACTIVITY_EVENT_FIELDS, ACTIVE_USERS_SOURCE } from '../lib/activity-events.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-active-users-api-'));
const fake = createFakeOidc();
const SERVICE_TOKEN = 'test-activity-service-token-0123456789';

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-active-users-session-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.TENON_METRICS_SERVICE_TOKEN = SERVICE_TOKEN;
delete process.env.TENON_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const NOW = new Date().toISOString();
const alice = await store.upsertUser({ googleSub: 'sub_alice', email: 'alice@example.com', name: 'Alice' });
const carol = await store.upsertUser({ googleSub: 'sub_carol', email: 'carol@example.com', name: 'Carol' });
await store.createWorkspace({
  id: 'ws_main', name: 'Main', slug: 'main', ownerUserId: alice.id, createdBy: 'seed', now: NOW,
});
await store.createWorkspace({
  id: 'ws_other', name: 'Other', slug: 'other', ownerUserId: carol.id, createdBy: 'seed', now: NOW,
});

function seedUnifiedKey(workspaceId, { scopes = ['tasks:read', 'tasks:write'], label = 'test' } = {}) {
  const gen = generateApiKey();
  const id = `key_${gen.prefix}`;
  store.db.prepare(
    `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
  ).run(id, workspaceId, gen.keyHash, gen.prefix, label, JSON.stringify(scopes), 'alice@example.com', NOW);
  return { id, key: gen.key, prefix: gen.prefix };
}

async function http(method, pathname, {
  cookie = null, key = null, csrf = null, json, headers = {},
} = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (key) h.authorization = `Bearer ${key}`;
  if (csrf) h['x-csrf-token'] = csrf;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html/empty */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: parsed,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

async function postForm(pathname, { cookie = null, csrf = null, fields = {}, headers = {} } = {}) {
  const h = { ...headers, 'content-type': 'application/x-www-form-urlencoded' };
  if (cookie) h.cookie = cookie;
  const body = new URLSearchParams({ _csrf: csrf ?? '', ...fields }).toString();
  const res = await fetch(base + pathname, { method: 'POST', headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
  };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email, sub, slug) {
  const start = await http('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  fake.setClaimsForState(state, {
    sub, email, email_verified: true, name: email.split('@')[0],
  });
  const cb = await http('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie, 'login must set a session cookie');
  const page = await http('GET', `/w/${slug}/`, { cookie });
  assert.equal(page.status, 200, page.text);
  return { cookie, csrf: csrfFrom(page.text) };
}

function resetEvents() {
  store.db.exec('DELETE FROM activity_events');
}

function storedEvents() {
  return store.db.prepare(
    'SELECT user_id, workspace_id, product, action, ts, day FROM activity_events ORDER BY rowid ASC'
  ).all().map((r) => ({ ...r }));
}

function event(overrides = {}) {
  const ts = overrides.ts || NOW;
  return {
    user_id: 'usr_ext_a',
    workspace_id: 'ws_main',
    product: 'tenon',
    action: 'task_create',
    ts,
    day: ts.slice(0, 10),
    ...overrides,
  };
}

const aliceSession = await login('alice@example.com', 'sub_alice', 'main');
const carolSession = await login('carol@example.com', 'sub_carol', 'other');

test('ingest: service token auth, single/batch accepted count, validation rejects PII/unknown', async () => {
  resetEvents();
  const pathName = '/api/service/activity-events';

  let r = await http('POST', pathName, { json: event() });
  assert.equal(r.status, 401, r.text);
  r = await http('POST', pathName, { key: 'wrong-token', json: event() });
  assert.equal(r.status, 401, r.text);

  r = await http('POST', pathName, { key: SERVICE_TOKEN, json: event() });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { accepted: 1 });

  const ts = NOW;
  r = await http('POST', pathName, {
    key: SERVICE_TOKEN,
    json: { events: [
      event({ user_id: 'usr_batch_1', workspace_id: 'ws_main', product: 'workforce', action: 'workforce_write', ts, day: ts.slice(0, 10) }),
      event({ user_id: 'usr_batch_2', workspace_id: 'ws_other', product: 'spaces', action: 'spaces_write', ts, day: ts.slice(0, 10) }),
    ] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.accepted, 2);

  r = await http('POST', pathName, { key: SERVICE_TOKEN, json: [event({ user_id: 'usr_array_1' })] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.accepted, 1);

  const badCases = [
    { ...event(), email: 'leak@example.com' },
    event({ user_id: 'leak@example.com' }),
    event({ user_id: '203.0.113.9' }),
    event({ user_id: 'Bearer secret-token' }),
    event({ product: 'nope' }),
    event({ action: 'workforce_write' }),
    event({ day: '2026-01-01' }),
    (() => { const e = event(); delete e.day; return e; })(),
  ];
  for (const bad of badCases) {
    const res = await http('POST', pathName, { key: SERVICE_TOKEN, json: bad });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}: ${res.text}`);
  }
  const tooMany = { events: Array.from({ length: 51 }, (_, i) => event({ user_id: `usr_many_${i}` })) };
  r = await http('POST', pathName, { key: SERVICE_TOKEN, json: tooMany });
  assert.equal(r.status, 400, r.text);

  const rows = storedEvents();
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
  }
  assert.doesNotMatch(JSON.stringify(rows), /@|203\.0\.113|Bearer/);
});

test('emitters: session user and API-key workspace owner emit all six Tenon actions', async () => {
  resetEvents();
  // Session mutations in ws_main -> attributed to Alice's user id.
  let r = await http('POST', '/w/main/api/tasks', {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { title: 'Session task' },
  });
  assert.equal(r.status, 201, r.text);
  const taskId = r.json.task.id;
  r = await http('PATCH', `/w/main/api/tasks/${taskId}`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { title: 'Session task renamed' },
  });
  assert.equal(r.status, 200, r.text);
  r = await http('POST', `/w/main/api/tasks/${taskId}/transition`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { state: 'waiting_on_condition' },
  });
  assert.equal(r.status, 200, r.text);
  r = await http('POST', '/w/main/api/goals', {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { title: 'Session goal', outcome: 'Outcome' },
  });
  assert.equal(r.status, 201, r.text);
  const goalId = r.json.goal.id;
  r = await http('PATCH', `/w/main/api/goals/${goalId}`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { status_note: 'note' },
  });
  assert.equal(r.status, 200, r.text);
  r = await http('POST', `/w/main/api/tasks/${taskId}/action-items`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf,
    json: { headline: 'Answer me', question: 'Proceed?', kind: 'action' },
  });
  assert.equal(r.status, 201, r.text);
  const itemId = r.json.action_item.id;
  r = await http('POST', `/w/main/api/action-items/${itemId}/answer`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { answer: 'done' },
  });
  assert.equal(r.status, 200, r.text);

  let rows = storedEvents();
  assert.deepEqual(rows.map((row) => row.action), [
    'task_create', 'task_update', 'task_transition', 'goal_create', 'goal_update', 'action_item_answer',
  ]);
  for (const row of rows) {
    assert.equal(row.user_id, alice.id);
    assert.equal(row.workspace_id, 'ws_main');
    assert.equal(row.product, 'tenon');
    assert.deepEqual(Object.keys(row).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
  }

  // API-key mutations in ws_other -> attributed to the workspace owner (Carol), not the key.
  resetEvents();
  const keyOther = seedUnifiedKey('ws_other', { scopes: ['tasks:read', 'tasks:write'] });
  r = await http('POST', '/api/tasks', { key: keyOther.key, json: { title: 'Key task' } });
  assert.equal(r.status, 201, r.text);
  const keyTaskId = r.json.task.id;
  r = await http('PATCH', `/api/tasks/${keyTaskId}`, { key: keyOther.key, json: { title: 'Key task renamed' } });
  assert.equal(r.status, 200, r.text);
  r = await http('POST', `/api/tasks/${keyTaskId}/transition`, { key: keyOther.key, json: { state: 'waiting_on_condition' } });
  assert.equal(r.status, 200, r.text);
  r = await http('POST', '/api/goals', { key: keyOther.key, json: { title: 'Key goal', outcome: 'Outcome' } });
  assert.equal(r.status, 201, r.text);
  const keyGoalId = r.json.goal.id;
  r = await http('PATCH', `/api/goals/${keyGoalId}`, { key: keyOther.key, json: { status_note: 'note' } });
  assert.equal(r.status, 200, r.text);
  r = await http('POST', `/api/tasks/${keyTaskId}/action-items`, {
    key: keyOther.key, json: { headline: 'Key answer', question: 'Proceed?', kind: 'action' },
  });
  assert.equal(r.status, 201, r.text);
  const keyItemId = r.json.action_item.id;
  r = await http('POST', `/api/action-items/${keyItemId}/answer`, { key: keyOther.key, json: { answer: 'done' } });
  assert.equal(r.status, 200, r.text);

  rows = storedEvents();
  assert.deepEqual(rows.map((row) => row.action), [
    'task_create', 'task_update', 'task_transition', 'goal_create', 'goal_update', 'action_item_answer',
  ]);
  for (const row of rows) {
    assert.equal(row.user_id, carol.id, 'key writes attribute to workspace owner_user_id');
    assert.equal(row.workspace_id, 'ws_other');
    assert.equal(row.product, 'tenon');
  }
});

test('emitters: failed or unauthorized writes do not emit; emitter failure does not fail mutation', async () => {
  resetEvents();
  const keyOther = seedUnifiedKey('ws_other', { scopes: ['tasks:read', 'tasks:write'] });
  const readOnlyKey = seedUnifiedKey('ws_other', { scopes: ['tasks:read'] });

  // Bad key -> 401, read-only key -> 403, invalid body -> 400.
  let r = await http('POST', '/api/tasks', { key: 'tnn_badprefix_00000000000000000000000000000000', json: { title: 'No' } });
  assert.equal(r.status, 401, r.text);
  r = await http('POST', '/api/tasks', { key: readOnlyKey.key, json: { title: 'No' } });
  assert.equal(r.status, 403, r.text);
  r = await http('POST', '/w/main/api/tasks', {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, json: { title: '' },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(storedEvents().length, 0);

  // Emitter throws -> the mutation still succeeds.
  const original = store.recordActivityEvent;
  const originalError = console.error;
  console.error = () => {};
  store.recordActivityEvent = async () => { throw new Error('activity store down'); };
  try {
    r = await http('POST', '/api/tasks', { key: keyOther.key, json: { title: 'Still works' } });
    assert.equal(r.status, 201, r.text);
    assert.equal(storedEvents().length, 0);
  } finally {
    store.recordActivityEvent = original;
    console.error = originalError;
  }
});

test('emitters: hosted UI form writes emit one event each with the session user id', async () => {
  resetEvents();
  const formHeaders = { origin: base };
  const actions = () => storedEvents().map((row) => row.action);
  const expectAllAlice = () => {
    for (const row of storedEvents()) {
      assert.equal(row.user_id, alice.id);
      assert.equal(row.workspace_id, 'ws_main');
      assert.equal(row.product, 'tenon');
      assert.deepEqual(Object.keys(row).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
    }
  };

  // Goal create form.
  let r = await postForm('/w/main/goals/new', {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { title: 'Hosted form goal', outcome: 'Hosted outcome' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /^\/w\/main\/goals\/goal_[^?]+\?flash=goal_created$/);
  const goalId = decodeURIComponent(/\/goals\/([^?]+)/.exec(r.location)[1]);
  assert.deepEqual(actions(), ['goal_create']);

  // Task create from goal form.
  r = await postForm(`/w/main/goals/${goalId}/tasks`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { title: 'Hosted form task' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=task_created/);
  const taskId = decodeURIComponent(/[?&]task=([^&]+)/.exec(r.location)[1]);
  assert.deepEqual(actions(), ['goal_create', 'task_create']);

  // Create an action item through the API, then answer it through the hosted form.
  r = await http('POST', `/w/main/api/tasks/${taskId}/action-items`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf,
    json: { headline: 'Hosted answer', question: 'Proceed?', kind: 'action' },
  });
  assert.equal(r.status, 201, r.text);
  const itemId = r.json.action_item.id;
  r = await postForm(`/w/main/ui/action-items/${itemId}/answer`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { answer: 'done' },
  });
  assert.equal(r.status, 303, r.text);
  assert.deepEqual(actions(), ['goal_create', 'task_create', 'action_item_answer']);

  // Goal state form.
  r = await postForm(`/w/main/ui/goals/${goalId}/state`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { state: 'paused' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=goal_paused/);
  assert.deepEqual(actions(), ['goal_create', 'task_create', 'action_item_answer', 'goal_update']);

  // Goal edit form.
  r = await postForm(`/w/main/ui/goals/${goalId}/edit`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { title: 'Hosted form goal edited', outcome: 'Hosted outcome edited' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=goal_updated/);

  // Goal context form.
  r = await postForm(`/w/main/goals/${goalId}`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { context_ref: 'login/context-id' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=context_saved/);

  // Goal priority form.
  r = await postForm(`/w/main/ui/goals/${goalId}/priority`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { priority: 'high' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=priority_updated/);

  // Task priority form.
  r = await postForm(`/w/main/ui/tasks/${taskId}/priority`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { priority: 'high' },
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=priority_updated/);

  // Task bump form.
  r = await postForm(`/w/main/ui/tasks/${taskId}/bump`, {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: {},
  });
  assert.equal(r.status, 303, r.text);
  assert.match(r.location, /flash=bumped/);

  assert.deepEqual(actions(), [
    'goal_create',
    'task_create',
    'action_item_answer',
    'goal_update', // state
    'goal_update', // edit
    'goal_update', // context
    'goal_update', // goal priority
    'task_update', // task priority
    'task_update', // bump
  ]);
  expectAllAlice();

  // Failed form validation and missing/invalid CSRF emit nothing.
  const before = storedEvents().length;
  r = await postForm('/w/main/goals/new', {
    cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
    fields: { title: '', outcome: 'No title' },
  });
  assert.equal(r.status, 400, r.text);
  r = await postForm('/w/main/goals/new', {
    cookie: aliceSession.cookie, csrf: 'wrong-csrf', headers: formHeaders,
    fields: { title: 'Bad csrf', outcome: 'Outcome' },
  });
  assert.equal(r.status, 403, r.text);
  r = await postForm('/w/main/goals/new', {
    headers: formHeaders, fields: { title: 'Anon', outcome: 'Outcome' },
  });
  assert.ok(r.status === 401 || r.status === 403 || r.status === 303, `unexpected anon status ${r.status}`);
  assert.equal(storedEvents().length, before, 'failed/anon form writes must not emit');

  // Emitter failure does not fail the hosted form mutation.
  const original = store.recordActivityEvent;
  const originalError = console.error;
  console.error = () => {};
  store.recordActivityEvent = async () => { throw new Error('activity store down'); };
  try {
    r = await postForm('/w/main/goals/new', {
      cookie: aliceSession.cookie, csrf: aliceSession.csrf, headers: formHeaders,
      fields: { title: 'Emitter down goal', outcome: 'Still created' },
    });
    assert.equal(r.status, 303, r.text);
    assert.match(r.location, /flash=goal_created/);
    assert.equal(storedEvents().length, before);
  } finally {
    store.recordActivityEvent = original;
    console.error = originalError;
  }
});

test('GET /api/metrics/active-users: auth, days clamp, breakdowns, no PII, reconciliation shape', async () => {
  resetEvents();
  const dayMs = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const at = (daysAgo) => new Date(nowMs - daysAgo * dayMs).toISOString();
  const ev = (overrides) => {
    const ts = overrides.ts;
    return event({ ...overrides, ts, day: ts.slice(0, 10) });
  };
  const seeded = [
    ev({ user_id: 'usr_ext_1', workspace_id: 'ws_main', product: 'tenon', action: 'task_create', ts: at(10) }),
    ev({ user_id: 'usr_ext_1', workspace_id: 'ws_main', product: 'tenon', action: 'task_update', ts: at(9) }),
    ev({ user_id: 'usr_ext_2', workspace_id: 'ws_main', product: 'context4', action: 'context_load', ts: at(5) }),
    ev({ user_id: 'usr_ext_3', workspace_id: 'ws_other', product: 'tenon', action: 'goal_create', ts: at(20) }),
    ev({ user_id: INTERNAL_USER_IDS[0], workspace_id: 'ws_main', product: 'tenon', action: 'task_create', ts: at(1) }),
    ev({ user_id: 'usr_ext_old', workspace_id: 'ws_main', product: 'tenon', action: 'task_create', ts: at(31) }),
  ];
  let r = await http('POST', '/api/service/activity-events', { key: SERVICE_TOKEN, json: { events: seeded } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.accepted, seeded.length);

  // Session read in main workspace works; other workspace is forbidden.
  r = await http('GET', '/w/main/api/metrics/active-users', { cookie: aliceSession.cookie });
  assert.equal(r.status, 200, r.text);
  const m = r.json;
  assert.equal(m.count, 3);
  assert.equal(m.days, 30);
  assert.equal(m.source, ACTIVE_USERS_SOURCE);
  assert.ok(m.window_start);
  assert.ok(m.computed_at);
  assert.ok(m.as_of);
  assert.deepEqual(m.by_workspace, [
    { workspace_id: 'ws_main', count: 2 },
    { workspace_id: 'ws_other', count: 1 },
  ]);
  assert.deepEqual(m.by_product, [
    { product: 'tenon', count: 2 },
    { product: 'context4', count: 1 },
  ]);
  const text = JSON.stringify(m);
  assert.doesNotMatch(text, /@/);
  assert.ok(!text.includes(INTERNAL_USER_IDS[0]));
  assert.ok(!text.includes('usr_ext_1'));

  r = await http('GET', '/w/other/api/metrics/active-users', { cookie: carolSession.cookie });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'forbidden');

  // Key auth: main + tasks:read works; other workspace 403; missing scope 403.
  const mainReadKey = seedUnifiedKey('ws_main', { scopes: ['tasks:read'] });
  const otherReadKey = seedUnifiedKey('ws_other', { scopes: ['tasks:read'] });
  const noTasksScope = seedUnifiedKey('ws_main', { scopes: ['flows:read'] });
  r = await http('GET', '/api/metrics/active-users', { key: mainReadKey.key });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.count, 3);
  r = await http('GET', '/api/metrics/active-users', { key: otherReadKey.key });
  assert.equal(r.status, 403, r.text);
  r = await http('GET', '/api/metrics/active-users', { key: noTasksScope.key });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'insufficient_scope');

  // Days clamp: 0 -> 1, 999 -> 90, default 30; old 31d event appears in 90d window.
  r = await http('GET', '/w/main/api/metrics/active-users?days=0', { cookie: aliceSession.cookie });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.days, 1);
  assert.equal(r.json.count, 0);
  r = await http('GET', '/w/main/api/metrics/active-users?days=999', { cookie: aliceSession.cookie });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.days, 90);
  assert.equal(r.json.count, 4);
  r = await http('GET', '/w/main/api/metrics/active-users', { cookie: aliceSession.cookie });
  assert.equal(r.json.days, 30);

  // Reconciliation with the existing external-workspaces metric shape: both read
  // cleanly and expose a distinct external count.
  const ext = await http('GET', '/api/metrics/external-workspaces', { key: mainReadKey.key });
  assert.equal(ext.status, 200, ext.text);
  assert.equal(typeof ext.json.count, 'number');
  assert.equal(typeof ext.json.live_workspaces, 'number');
  assert.equal(ext.json.count, 2, 'two external workspace owners in this fixture');
  assert.equal(typeof m.count, 'number');
});
