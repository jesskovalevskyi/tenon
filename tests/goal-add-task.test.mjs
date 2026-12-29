// Hosted UI: add task / sub-task under a goal, optionally blocked on the owner (SQLite).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-task-sqlite-'));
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

async function req(method, pathname, { cookie, headers = {}, form, json, multipart } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (multipart !== undefined) {
    body = multipart;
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

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_ui', name: 'UI Co', slug: 'ui', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.createWorkspace({
  id: 'ws_other', name: 'Other', slug: 'other', ownerEmail: 'carol@example.com', createdBy: 'cli', now,
});
await store.createInvite('ws_ui', {
  id: 'inv_bob_ui', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
});

const ws = store.forWorkspace('ws_ui');
await ws.createGoal({
  id: 'goal_ui', title: 'Ship the UI', outcome: 'People add tasks from the goal page',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});
await ws.createGoal({
  id: 'goal_other', title: 'Other goal', outcome: 'Another outcome',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});
const parentId = 'tsk_parent';
await ws.createTask({
  id: parentId,
  fields: {
    title: 'Parent story', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_ui', parent_id: null, owner_agent: 'agent',
    next_check_at: new Date(Date.now() + 86400000).toISOString(), condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed', now,
});
const otherGoalTaskId = 'tsk_other_goal';
await ws.createTask({
  id: otherGoalTaskId,
  fields: {
    title: 'Other goal task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_other', parent_id: null, owner_agent: 'agent',
    next_check_at: new Date(Date.now() + 86400000).toISOString(), condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed', now,
});

// Workspace API key for queue visibility checks.
const generated = generateApiKey();
await store.createApiKey({
  id: 'key_ui', workspaceId: 'ws_ui', keyHash: generated.keyHash, prefix: generated.prefix,
  label: 'test-agent', createdBy: 'alice@example.com', now,
});
const apiAuth = { authorization: `Bearer ${generated.key}` };

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
const carolCookie = await login('carol@example.com', { sub: 'sub_carol', name: 'Carol' });

test('goal page shows Add task form with CSRF, parent dropdown, and blocked section', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h2>Add task<\/h2>/);
  assert.match(page.text, /action="\/w\/ui\/goals\/goal_ui\/tasks"/);
  assert.match(page.text, /name="_csrf"/);
  assert.match(page.text, /name="title" required/);
  assert.match(page.text, /name="outcome"/);
  assert.match(page.text, /name="acceptance"/);
  assert.match(page.text, /name="owner_agent"/);
  assert.match(page.text, /name="parent_id"/);
  assert.match(page.text, /Parent story/);
  assert.match(page.text, /name="needs_by"/);
  assert.match(page.text, /name="next_check_at"/);
  assert.match(page.text, /Blocked on Slava \(optional\)/);
  assert.match(page.text, /name="headline"/);
  assert.match(page.text, /name="question"/);
  assert.match(page.text, /name="kind"/);
  assert.match(page.text, /name="options"/);
  assert.match(page.text, /name="recommendation"/);
  assert.match(page.text, /name="blocked_needs_by"/);
  // The form only offers root, non-terminal tasks from this goal as parents.
  assert.doesNotMatch(page.text, /Other goal task/);
});

test('auth: anonymous POST is 401; non-member is 404; member and owner can add; owner-only routes stay owner-only', async () => {
  const form = { title: 'Anon attempt', _csrf: 'x' };
  const anon = await req('POST', '/w/ui/goals/goal_ui/tasks', { form });
  assert.equal(anon.status, 401);
  assert.match(anon.text, /Session expired/i);

  const outsiderGet = await req('GET', '/w/ui/goals/goal_ui', { cookie: carolCookie });
  assert.equal(outsiderGet.status, 404);
  const outsiderPost = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: carolCookie, form: { ...form, _csrf: 'anything' },
  });
  assert.equal(outsiderPost.status, 404);

  // Member Bob can open the goal page and add a task, but not owner-only settings.
  const bobPage = await req('GET', '/w/ui/goals/goal_ui', { cookie: bobCookie });
  assert.equal(bobPage.status, 200, bobPage.text);
  assert.match(bobPage.text, /<h2>Add task<\/h2>/);
  const bobCsrf = csrfFrom(bobPage.text);
  const bobAdd = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: bobCookie,
    form: {
      title: 'Bob member task', owner_agent: 'bob-agent',
      next_check_at: new Date(Date.now() + 3600000).toISOString(),
      _csrf: bobCsrf,
    },
  });
  assert.equal(bobAdd.status, 303, bobAdd.text);
  assert.match(bobAdd.location, /^\/w\/ui\/goals\/goal_ui\?flash=task_created&task=tsk_/);
  const bobTaskId = new URL(bobAdd.location, base).searchParams.get('task');
  const bobTask = await ws.getTaskRow(bobTaskId);
  assert.equal(bobTask.state, 'scheduled');
  assert.equal(bobTask.created_by, 'bob@example.com');
  assert.equal(bobTask.owner_agent, 'bob-agent');
  assert.equal(bobTask.goal_id, 'goal_ui');

  assert.equal((await req('GET', '/w/ui/invites', { cookie: bobCookie })).status, 403);
  assert.equal((await req('GET', '/w/ui/settings/members', { cookie: bobCookie })).status, 403);

  // Owner Alice can also add.
  const alicePage = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const aliceCsrf = csrfFrom(alicePage.text);
  const aliceAdd = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    form: { title: 'Alice owner task', _csrf: aliceCsrf },
  });
  assert.equal(aliceAdd.status, 303, aliceAdd.text);
  const aliceTaskId = new URL(aliceAdd.location, base).searchParams.get('task');
  const aliceTask = await ws.getTaskRow(aliceTaskId);
  assert.equal(aliceTask.created_by, 'alice@example.com');
});

test('CSRF and same-origin are enforced on the add-task form', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const baseForm = { title: 'No CSRF', _csrf: csrf };

  const noToken = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, form: { title: 'No CSRF' },
  });
  assert.equal(noToken.status, 403);
  const badToken = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, form: { ...baseForm, _csrf: 'wrong' },
  });
  assert.equal(badToken.status, 403);

  const crossOrigin = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, headers: { origin: 'http://evil.example' }, form: baseForm,
  });
  assert.equal(crossOrigin.status, 403);
  const crossSite = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, headers: { 'sec-fetch-site': 'cross-site' }, form: baseForm,
  });
  assert.equal(crossSite.status, 403);

  // Alias route works with the same rules.
  const alias = await req('POST', '/w/ui/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, form: { title: 'Alias task', _csrf: csrf },
  });
  assert.equal(alias.status, 303, alias.text);
});

test('validation errors re-render the goal page with 400 and a clear message; no task is created', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const before = (await ws.listTasksByGoal('goal_ui', { mode: 'goalPage' })).length;

  const post = (form) => req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, form: { _csrf: csrf, ...form },
  });

  const missingTitle = await post({ title: '   ' });
  assert.equal(missingTitle.status, 400, missingTitle.text);
  assert.match(missingTitle.text, /title is required/i);
  assert.match(missingTitle.text, /<h2>Add task<\/h2>/);
  assert.match(missingTitle.text, /action="\/w\/ui\/goals\/goal_ui\/tasks"/);

  const badTime = await post({ title: 'Bad time', needs_by: 'not-a-date' });
  assert.equal(badTime.status, 400, badTime.text);
  assert.match(badTime.text, /Invalid timestamp for needs_by/);

  const badParent = await post({ title: 'Bad parent', parent_id: otherGoalTaskId });
  assert.equal(badParent.status, 400, badParent.text);
  assert.match(badParent.text, /Parent task must be in this goal/);

  const partialBlocked = await post({ title: 'Partial blocked', headline: 'Need a decision' });
  assert.equal(partialBlocked.status, 400, partialBlocked.text);
  assert.match(partialBlocked.text, /question is required/i);

  const noOptions = await post({
    title: 'Decision without options', headline: 'Pick one', question: 'Which?', kind: 'decision',
  });
  assert.equal(noOptions.status, 400, noOptions.text);
  assert.match(noOptions.text, /decision items require 1-4 options/);

  const tooManyOptions = await post({
    title: 'Too many options', headline: 'Pick one', question: 'Which?', kind: 'decision',
    options: 'a\nb\nc\nd\ne',
  });
  assert.equal(tooManyOptions.status, 400, tooManyOptions.text);
  assert.match(tooManyOptions.text, /at most 4 entries/);

  const actionWithOptions = await post({
    title: 'Action with options', headline: 'Do it', question: 'Please do it', kind: 'action', options: 'x',
  });
  assert.equal(actionWithOptions.status, 400, actionWithOptions.text);
  assert.match(actionWithOptions.text, /must not have options/);

  const badKind = await post({
    title: 'Bad kind', headline: 'Do it', question: 'Please do it', kind: 'unknown',
  });
  assert.equal(badKind.status, 400, badKind.text);
  assert.match(badKind.text, /kind must be one of/);

  // Values are preserved on re-render.
  const preserved = await post({ title: 'Keep me', headline: 'Keep headline' });
  assert.equal(preserved.status, 400);
  assert.match(preserved.text, /value="Keep me"/);
  assert.match(preserved.text, /value="Keep headline"/);

  const afterCount = (await ws.listTasksByGoal('goal_ui', { mode: 'goalPage' })).length;
  assert.equal(afterCount, before, 'failed validation must not create tasks');
});

test('successful add: 303 + flash, fields saved, sub-task nested under its parent', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const needsBy = new Date(Date.now() + 2 * 86400000).toISOString();
  const nextCheck = new Date(Date.now() + 3600000).toISOString();
  const res = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    form: {
      title: 'Child task from UI',
      outcome: 'Child outcome',
      acceptance: 'Child acceptance',
      owner_agent: 'agent-one',
      parent_id: parentId,
      needs_by: needsBy,
      next_check_at: nextCheck,
      _csrf: csrf,
    },
  });
  assert.equal(res.status, 303, res.text);
  const location = new URL(res.location, base);
  assert.equal(location.pathname, '/w/ui/goals/goal_ui');
  assert.equal(location.searchParams.get('flash'), 'task_created');
  const childId = location.searchParams.get('task');
  assert.match(childId, /^tsk_/);

  const child = await ws.getTaskRow(childId);
  assert.equal(child.title, 'Child task from UI');
  assert.equal(child.outcome, 'Child outcome');
  assert.equal(child.acceptance, 'Child acceptance');
  assert.equal(child.owner_agent, 'agent-one');
  assert.equal(child.goal_id, 'goal_ui');
  assert.equal(child.parent_id, parentId);
  assert.equal(child.state, 'scheduled');
  assert.equal(child.needs_by, needsBy);
  assert.equal(child.next_check_at, nextCheck);
  assert.equal(child.action_item_id, null);
  assert.equal(child.created_by, 'alice@example.com');

  const after = await req('GET', `/w/ui/goals/goal_ui?flash=task_created&task=${childId}`, { cookie: aliceCookie });
  assert.equal(after.status, 200, after.text);
  assert.match(after.text, /Task added: Child task from UI/);
  // Child is rendered inside the parent's nested sub-stories block.
  assert.match(after.text, /class="card task-item task-child"/);
  assert.match(after.text, new RegExp(`id="progress-task-${childId}"`));
  assert.match(after.text, /breadcrumb/);
  assert.match(after.text, /Child task from UI/);
  // Empty blocked section means no action item and not blocked.
  const queue = await req('GET', '/api/queue', { headers: apiAuth });
  assert.equal(queue.status, 200, queue.text);
  assert.ok(queue.json.items.every((it) => it.task_id !== childId));
});

test('sweep-01: Add task multipart form with an empty file part creates the task', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const fd = new FormData();
  fd.append('_csrf', csrf);
  fd.append('title', 'Multipart with empty attachments input');
  fd.append('owner_agent', 'agent-one');
  fd.append('next_check_at', new Date(Date.now() + 3600000).toISOString());
  // Chrome sends an empty part for an untouched <input type="file">.
  fd.append('attachments', new File([], '', { type: 'application/octet-stream' }));

  const res = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie, multipart: fd,
  });
  assert.equal(res.status, 303, res.text);
  const location = new URL(res.location, base);
  assert.equal(location.pathname, '/w/ui/goals/goal_ui');
  assert.equal(location.searchParams.get('flash'), 'task_created');
  const taskId = location.searchParams.get('task');
  assert.match(taskId, /^tsk_/);
  const task = await ws.getTaskRow(taskId);
  assert.equal(task.title, 'Multipart with empty attachments input');
  assert.equal(task.created_by, 'alice@example.com');
});

test('blocked on Slava: creates the action item in the same request, task lands blocked_on_owner, queue shows it', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const blockedNeedsBy = new Date(Date.now() + 3 * 86400000).toISOString();
  const res = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    form: {
      title: 'Blocked child task',
      parent_id: parentId,
      owner_agent: 'agent-two',
      next_check_at: new Date(Date.now() + 3600000).toISOString(),
      headline: 'Approve the blocked child plan',
      question: 'Should the child ship behind a flag?',
      kind: 'decision',
      options: 'Ship it\nWait for QA',
      recommendation: 'Ship it',
      blocked_needs_by: blockedNeedsBy,
      _csrf: csrf,
    },
  });
  assert.equal(res.status, 303, res.text);
  const location = new URL(res.location, base);
  assert.equal(location.searchParams.get('flash'), 'task_created');
  const taskId = location.searchParams.get('task');

  const task = await ws.getTaskRow(taskId);
  assert.equal(task.state, 'blocked_on_owner');
  assert.ok(task.action_item_id, 'task points at the created action item');
  const item = await ws.getActionItemRow(task.action_item_id);
  assert.equal(item.task_id, taskId);
  assert.equal(item.status, 'open');
  assert.equal(item.kind, 'decision');
  assert.equal(item.headline, 'Approve the blocked child plan');
  assert.equal(item.question, 'Should the child ship behind a flag?');
  assert.equal(item.recommendation, 'Ship it');
  assert.equal(item.needs_by, blockedNeedsBy);
  assert.equal(item.source, 'ui');
  assert.deepEqual(JSON.parse(item.options).map((o) => o.label), ['Ship it', 'Wait for QA']);

  // API queue includes the item.
  const queue = await req('GET', '/api/queue', { headers: apiAuth });
  assert.equal(queue.status, 200, queue.text);
  const queued = queue.json.items.find((it) => it.id === item.id);
  assert.ok(queued, 'action item visible in /api/queue');
  assert.equal(queued.task_id, taskId);
  assert.equal(queued.task_state, 'blocked_on_owner');

  // Decisions tab includes the item and the goal page renders it inline under the nested task.
  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.equal(decisions.status, 200, decisions.text);
  assert.match(decisions.text, /Approve the blocked child plan/);
  assert.match(decisions.text, new RegExp(`/w/ui/ui/action-items/${item.id}/answer`));

  const goalPage = await req('GET', `/w/ui/goals/goal_ui?flash=task_created&task=${taskId}`, { cookie: aliceCookie });
  assert.equal(goalPage.status, 200, goalPage.text);
  assert.match(goalPage.text, /Task added and blocked on owner: Blocked child task/);
  assert.match(goalPage.text, new RegExp(`id="item-${item.id}"`));
  assert.match(goalPage.text, /Approve the blocked child plan/);
  assert.match(goalPage.text, new RegExp(`id="progress-task-${taskId}"`));

  // Action kind (no options) also works.
  const actionRes = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    form: {
      title: 'Blocked action task',
      headline: 'Please rotate the staging key',
      question: 'Rotate the staging key before Friday.',
      kind: 'action',
      _csrf: csrf,
    },
  });
  assert.equal(actionRes.status, 303, actionRes.text);
  const actionTaskId = new URL(actionRes.location, base).searchParams.get('task');
  const actionTask = await ws.getTaskRow(actionTaskId);
  assert.equal(actionTask.state, 'blocked_on_owner');
  const actionItem = await ws.getActionItemRow(actionTask.action_item_id);
  assert.equal(actionItem.kind, 'action');
  assert.deepEqual(JSON.parse(actionItem.options), []);
});

test('hosted decision form: optional comment submits with the chosen option, stores and shows it', async () => {
  const page = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const csrf = csrfFrom(page.text);

  const created = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: aliceCookie,
    form: {
      title: 'Approve budget task',
      headline: 'Approve the Q1 budget',
      question: 'Approve the Q1 budget as written?',
      kind: 'decision',
      options: 'Approve\nNot approve',
      recommendation: 'Approve',
      next_check_at: new Date(Date.now() + 3600000).toISOString(),
      blocked_needs_by: new Date(Date.now() + 7200000).toISOString(),
      _csrf: csrf,
    },
  });
  assert.equal(created.status, 303, created.text);
  const taskId = new URL(created.location, base).searchParams.get('task');
  const task = await ws.getTaskRow(taskId);
  const item = await ws.getActionItemRow(task.action_item_id);
  assert.equal(item.headline, 'Approve the Q1 budget');
  assert.deepEqual(JSON.parse(item.options).map((o) => o.label), ['Approve', 'Not approve']);

  const goalPage = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  const actionPath = `/w/ui/ui/action-items/${item.id}/answer`;
  assert.match(goalPage.text, new RegExp(`action="${actionPath}"`));
  const formHtml = goalPage.text.split(`action="${actionPath}"`)[1].split('</form>')[0];
  assert.match(
    formHtml,
    /<textarea name="note" maxlength="4000" rows="2" placeholder="Add a comment \(optional\)"><\/textarea>/
  );
  assert.match(formHtml, /name="option" value="Approve"/);
  assert.match(formHtml, /name="option" value="Not approve"/);

  const posted = await req('POST', actionPath, {
    cookie: aliceCookie,
    form: {
      option: 'Approve',
      note: '  Looks good after the demo  ',
      return: '/w/ui/goals/goal_ui',
      _csrf: csrf,
    },
  });
  assert.equal(posted.status, 303, posted.text);
  assert.equal(posted.location, `/w/ui/goals/goal_ui?flash=answered&item=${item.id}`);
  const answered = await ws.getActionItemRow(item.id);
  assert.equal(answered.status, 'answered');
  assert.equal(answered.answer_option, 'Approve');
  assert.equal(answered.answer_note, 'Looks good after the demo');

  const after = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.match(after.text, /Answered: option: Approve · note: Looks good after the demo/);
});
