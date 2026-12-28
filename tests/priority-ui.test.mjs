// Priority UI: badges, change controls, sorting, validation, CSRF, and local mode.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-priority-ui-'));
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

async function req(method, pathname, { cookie, headers = {}, form } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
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

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_prio', name: 'Priority Co', slug: 'prio', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
const ws = store.forWorkspace('ws_prio');

const mkGoal = (id, priority, targetDate, createdAt) => ws.createGoal({
  id,
  title: `UI ${id}`,
  outcome: 'Priority UI goal',
  status_note: null,
  next_steps: null,
  context_ref: null,
  is_misc: false,
  state: 'active',
  owner_agent: 'agent',
  target_date: targetDate,
  priority,
  actor: 'seed',
  now: createdAt,
});

await mkGoal('goal_ui_high_early', 'high', '2027-01-05', '2026-12-28T10:00:01.000Z');
await mkGoal('goal_ui_high_late', 'high', '2027-01-10', '2026-12-28T10:00:00.000Z');
await mkGoal('goal_ui_high_nodate', 'high', null, '2026-12-28T10:00:00.000Z');
await mkGoal('goal_ui_med', 'medium', '2027-02-01', '2026-12-28T09:00:00.000Z');
await mkGoal('goal_ui_low', 'low', '2027-01-01', '2026-12-28T08:00:00.000Z');
await mkGoal('goal_ui_tasks', 'medium', null, '2026-12-28T09:30:00.000Z');
await mkGoal('goal_ui_mut', 'low', '2027-04-01', '2026-12-28T09:40:00.000Z');

const mkTask = (id, priority, needsBy, createdAt, goalId = 'goal_ui_tasks') => ws.createTask({
  id,
  fields: {
    title: `UI ${id}`,
    outcome: null,
    acceptance: null,
    state: 'scheduled',
    project: null,
    goal_id: goalId,
    parent_id: null,
    owner_agent: 'agent',
    priority,
    next_check_at: '2026-12-29T00:00:00.000Z',
    condition: null,
    timeout_at: null,
    needs_by: needsBy,
    links: '[]',
    last_checked_at: null,
    created_by: 'seed',
  },
  actor: 'seed',
  now: createdAt,
});

await mkTask('tsk_ui_high_early', 'high', '2027-01-05T00:00:00.000Z', '2026-12-28T10:00:01.000Z');
await mkTask('tsk_ui_high_late', 'high', '2027-01-10T00:00:00.000Z', '2026-12-28T10:00:00.000Z');
await mkTask('tsk_ui_high_nodue', 'high', null, '2026-12-28T10:00:00.000Z');
await mkTask('tsk_ui_med', 'medium', '2027-02-01T00:00:00.000Z', '2026-12-28T09:00:00.000Z');
await mkTask('tsk_ui_low', 'low', '2027-01-01T00:00:00.000Z', '2026-12-28T08:00:00.000Z');
await mkTask('tsk_ui_mut', 'medium', null, '2026-12-28T09:40:00.000Z', 'goal_ui_mut');

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });

function orderOf(html, ids, prefix, suffix = '') {
  return ids
    .map((id) => ({ id, idx: html.indexOf(`${prefix}${id}${suffix}`) }))
    .sort((a, b) => a.idx - b.idx)
    .map((entry) => entry.id);
}

function cardSlice(html, id) {
  const start = html.indexOf(`id="goal-${id}"`);
  assert.ok(start >= 0, `goal card ${id}`);
  const end = html.indexOf('<div class="card goal-card"', start + 1);
  return html.slice(start, end === -1 ? undefined : end);
}

test('rendered goals and task lists sort by priority, then due date, then created_at', async () => {
  const page = await req('GET', '/w/prio/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const goalOrder = orderOf(page.text, [
    'goal_ui_high_early', 'goal_ui_high_late', 'goal_ui_high_nodate',
    'goal_ui_med', 'goal_ui_low',
  ], 'id="goal-', '"');
  assert.deepEqual(goalOrder, [
    'goal_ui_high_early', 'goal_ui_high_late', 'goal_ui_high_nodate',
    'goal_ui_med', 'goal_ui_low',
  ]);

  const taskOrder = orderOf(page.text, [
    'tsk_ui_high_early', 'tsk_ui_high_late', 'tsk_ui_high_nodue',
    'tsk_ui_med', 'tsk_ui_low',
  ], 'id="task-', '"');
  assert.deepEqual(taskOrder, [
    'tsk_ui_high_early', 'tsk_ui_high_late', 'tsk_ui_high_nodue',
    'tsk_ui_med', 'tsk_ui_low',
  ]);

  const goalPage = await req('GET', '/w/prio/goals/goal_ui_tasks', { cookie: aliceCookie });
  assert.equal(goalPage.status, 200, goalPage.text);
  const tableOrder = orderOf(goalPage.text, [
    'tsk_ui_high_early', 'tsk_ui_high_late', 'tsk_ui_high_nodue',
    'tsk_ui_med', 'tsk_ui_low',
  ], 'id="task-', '"');
  assert.deepEqual(tableOrder, [
    'tsk_ui_high_early', 'tsk_ui_high_late', 'tsk_ui_high_nodue',
    'tsk_ui_med', 'tsk_ui_low',
  ]);
  const progressOrder = orderOf(goalPage.text, [
    'tsk_ui_high_early', 'tsk_ui_high_late', 'tsk_ui_high_nodue',
    'tsk_ui_med', 'tsk_ui_low',
  ], 'id="progress-task-', '"');
  assert.deepEqual(progressOrder, [
    'tsk_ui_high_early', 'tsk_ui_high_late', 'tsk_ui_high_nodue',
    'tsk_ui_med', 'tsk_ui_low',
  ]);
});

test('badges and change controls render on goal cards, task rows, task detail, and goal detail', async () => {
  const goalsPage = await req('GET', '/w/prio/', { cookie: aliceCookie });
  assert.equal(goalsPage.status, 200, goalsPage.text);
  const highCard = cardSlice(goalsPage.text, 'goal_ui_high_early');
  assert.match(highCard, /class="badge priority-badge priority-high" data-priority="high">High</);
  assert.match(highCard, /action="\/w\/prio\/ui\/goals\/goal_ui_high_early\/priority"/);
  assert.match(highCard, /<select name="priority"><option value="high" selected>High<\/option>/);

  const allTasksCard = goalsPage.text.slice(goalsPage.text.indexOf('id="task-tsk_ui_low"'));
  assert.match(allTasksCard.slice(0, 900), /class="badge priority-badge priority-low" data-priority="low">Low</);

  const goalPage = await req('GET', '/w/prio/goals/goal_ui_tasks', { cookie: aliceCookie });
  assert.equal(goalPage.status, 200, goalPage.text);
  const row = goalPage.text.slice(goalPage.text.indexOf('id="task-tsk_ui_high_early"'));
  assert.match(row.slice(0, 1200), /class="badge priority-badge priority-high" data-priority="high">High</);
  assert.match(row.slice(0, 1200), /action="\/w\/prio\/ui\/tasks\/tsk_ui_high_early\/priority"/);
  const detail = goalPage.text.slice(goalPage.text.indexOf('id="progress-task-tsk_ui_high_early"'));
  assert.match(detail.slice(0, 1600), /class="badge priority-badge priority-high" data-priority="high">High</);
  assert.match(detail.slice(0, 1600), /action="\/w\/prio\/ui\/tasks\/tsk_ui_high_early\/priority"/);
  assert.match(goalPage.text, /<label class="field">Priority\s*<select name="priority"><option value="high">High<\/option><option value="medium" selected>Medium<\/option><option value="low">Low<\/option><\/select>\s*<\/label>/);

  const detailPage = await req('GET', '/w/prio/goals/goal_ui_high_early', { cookie: aliceCookie });
  assert.equal(detailPage.status, 200, detailPage.text);
  assert.match(detailPage.text, /<div class="sub">Goal goal_ui_high_early · <span class="badge state-active">active<\/span> · <span class="badge priority-badge priority-high" data-priority="high">High<\/span><\/div>/);
  assert.match(detailPage.text, /action="\/w\/prio\/ui\/goals\/goal_ui_high_early\/priority"/);
});

test('priority forms update goals and tasks, redirect back, and validate the enum', async () => {
  const goalsPage = await req('GET', '/w/prio/', { cookie: aliceCookie });
  const csrf = csrfFrom(goalsPage.text);

  const goalPost = await req('POST', '/w/prio/ui/goals/goal_ui_mut/priority', {
    cookie: aliceCookie,
    form: { _csrf: csrf, priority: 'high', return: '/w/prio/' },
  });
  assert.equal(goalPost.status, 303, goalPost.text);
  assert.equal(goalPost.location, '/w/prio/?flash=priority_updated');
  const afterGoal = await req('GET', goalPost.location, { cookie: aliceCookie });
  assert.match(afterGoal.text, /Priority updated/);
  assert.match(cardSlice(afterGoal.text, 'goal_ui_mut'), /priority-high" data-priority="high">High</);
  assert.equal((await ws.getGoalRow('goal_ui_mut')).priority, 'high');

  const taskPost = await req('POST', '/w/prio/ui/tasks/tsk_ui_mut/priority', {
    cookie: aliceCookie,
    form: { _csrf: csrf, priority: 'high', return: '/w/prio/goals/goal_ui_mut' },
  });
  assert.equal(taskPost.status, 303, taskPost.text);
  assert.equal(taskPost.location, '/w/prio/goals/goal_ui_mut?flash=priority_updated');
  const afterTask = await req('GET', taskPost.location, { cookie: aliceCookie });
  assert.match(afterTask.text, /Priority updated/);
  assert.match(afterTask.text, /priority-badge priority-high" data-priority="high">High</);
  assert.equal((await ws.getTaskRow('tsk_ui_mut')).priority, 'high');

  const badGoal = await req('POST', '/w/prio/ui/goals/goal_ui_mut/priority', {
    cookie: aliceCookie,
    form: { _csrf: csrf, priority: 'urgent', return: '/w/prio/' },
  });
  assert.equal(badGoal.status, 400, badGoal.text);
  assert.match(badGoal.text, /priority must be one of: high, medium, low/);
  assert.equal((await ws.getGoalRow('goal_ui_mut')).priority, 'high');

  const badTask = await req('POST', '/w/prio/ui/tasks/tsk_ui_mut/priority', {
    cookie: aliceCookie,
    form: { _csrf: csrf, priority: 'nope', return: '/w/prio/goals/goal_ui_mut' },
  });
  assert.equal(badTask.status, 400, badTask.text);
  assert.equal((await ws.getTaskRow('tsk_ui_mut')).priority, 'high');

  const unsafeReturn = await req('POST', '/w/prio/ui/goals/goal_ui_mut/priority', {
    cookie: aliceCookie,
    form: { _csrf: csrf, priority: 'low', return: 'https://evil.example/steal' },
  });
  assert.equal(unsafeReturn.status, 303, unsafeReturn.text);
  assert.equal(unsafeReturn.location, '/w/prio/goals/goal_ui_mut?flash=priority_updated');
});

test('hosted priority POST rejects missing or wrong CSRF token with 403', async () => {
  const before = await ws.getGoalRow('goal_ui_mut');
  const noToken = await req('POST', '/w/prio/ui/goals/goal_ui_mut/priority', {
    cookie: aliceCookie,
    form: { priority: 'medium', return: '/w/prio/' },
  });
  assert.equal(noToken.status, 403, noToken.text);
  const wrongToken = await req('POST', '/w/prio/ui/tasks/tsk_ui_mut/priority', {
    cookie: aliceCookie,
    form: { _csrf: 'wrong-token', priority: 'low', return: '/w/prio/' },
  });
  assert.equal(wrongToken.status, 403, wrongToken.text);
  assert.equal((await ws.getGoalRow('goal_ui_mut')).priority, before.priority);
});

test('Add task form includes priority (default medium) and saves the chosen value', async () => {
  const page = await req('GET', '/w/prio/goals/goal_ui_mut', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const post = await req('POST', '/w/prio/goals/goal_ui_mut/tasks', {
    cookie: aliceCookie,
    form: { _csrf: csrf, title: 'UI add high priority task', priority: 'high' },
  });
  assert.equal(post.status, 303, post.text);
  const tasks = await ws.listTasks({ goalId: 'goal_ui_mut' });
  const added = tasks.find((t) => t.title === 'UI add high priority task');
  assert.ok(added, 'task should be created');
  assert.equal(added.priority, 'high');
});

test('local mode (auth off): priority badges, change POST, and validation without CSRF', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const serverPath = path.join(repoRoot, 'server.mjs');
  const childDb = path.join(tmpDir, 'local-priority.sqlite');
  const env = { ...process.env, TASKS_DB: childDb, PORT: '0', HOST: '127.0.0.1', TENON_DEV_INSECURE: '1' };
  for (const key of [
    'TENON_AUTH', 'TENON_GOOGLE_CLIENT_ID', 'TENON_GOOGLE_CLIENT_SECRET',
    'TENON_SESSION_SECRET', 'TENON_PUBLIC_URL', 'NODE_ENV', 'K_SERVICE', 'TENON_SURFACE',
  ]) delete env[key];
  const script = `
    import { once } from 'node:events';
    const { server, db } = await import(${JSON.stringify(serverPath)});
    if (!server.listening) await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const jsonPost = (pathname, body) => fetch(base + pathname, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const goalRes = await jsonPost('/api/goals', { title: 'Local priority goal', outcome: 'Outcome', priority: 'low' });
    const goal = (await goalRes.json()).goal;
    const taskRes = await jsonPost('/api/tasks', { title: 'Local priority task', goal_id: goal.id, priority: 'high' });
    const task = (await taskRes.json()).task;
    const goalPage = await fetch(base + '/goals/' + goal.id);
    const goalHtml = await goalPage.text();
    const list = await fetch(base + '/');
    const listHtml = await list.text();
    const post = (pathname, form) => fetch(base + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      redirect: 'manual',
    });
    const goalChange = await post('/ui/goals/' + goal.id + '/priority', { priority: 'high', return: '/goals/' + goal.id });
    const taskChange = await post('/ui/tasks/' + task.id + '/priority', { priority: 'low', return: '/goals/' + goal.id });
    const bad = await post('/ui/goals/' + goal.id + '/priority', { priority: 'urgent', return: '/goals/' + goal.id });
    const badHtml = await bad.text();
    const afterGoal = await (await fetch(base + '/api/goals/' + goal.id)).json();
    const afterTask = await (await fetch(base + '/api/tasks/' + task.id)).json();
    const afterPage = await (await fetch(base + '/goals/' + goal.id + '?flash=priority_updated')).text();
    console.log(JSON.stringify({
      goalStatus: goalPage.status,
      listStatus: list.status,
      goalBadgeLow: /priority-badge priority-low" data-priority="low">Low</.test(goalHtml),
      taskBadgeHigh: /priority-badge priority-high" data-priority="high">High</.test(goalHtml),
      hasGoalAction: goalHtml.includes('action="/ui/goals/' + goal.id + '/priority"'),
      hasTaskAction: goalHtml.includes('action="/ui/tasks/' + task.id + '/priority"'),
      noCsrf: !/name="_csrf"/.test(goalHtml),
      listHasGoalBadge: /priority-badge priority-low" data-priority="low">Low</.test(listHtml),
      goalChangeStatus: goalChange.status,
      goalChangeLoc: goalChange.headers.get('location'),
      taskChangeStatus: taskChange.status,
      taskChangeLoc: taskChange.headers.get('location'),
      badStatus: bad.status,
      badMessage: /priority must be one of/.test(badHtml),
      goalPriority: afterGoal.goal.priority,
      taskPriority: afterTask.task.priority,
      flashShown: /Priority updated/.test(afterPage),
    }));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch { /* ignore */ }
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  const result = JSON.parse(out.trim().split('\n').pop());
  assert.equal(result.goalStatus, 200);
  assert.equal(result.listStatus, 200);
  assert.equal(result.goalBadgeLow, true);
  assert.equal(result.taskBadgeHigh, true);
  assert.equal(result.hasGoalAction, true);
  assert.equal(result.hasTaskAction, true);
  assert.equal(result.noCsrf, true);
  assert.equal(result.listHasGoalBadge, true);
  assert.equal(result.goalChangeStatus, 303);
  assert.match(result.goalChangeLoc, /^\/goals\/goal_[A-Za-z0-9_]+\?flash=priority_updated$/);
  assert.equal(result.taskChangeStatus, 303);
  assert.match(result.taskChangeLoc, /^\/goals\/goal_[A-Za-z0-9_]+\?flash=priority_updated$/);
  assert.equal(result.badStatus, 400);
  assert.equal(result.badMessage, true);
  assert.equal(result.goalPriority, 'high');
  assert.equal(result.taskPriority, 'low');
  assert.equal(result.flashShown, true);
});
