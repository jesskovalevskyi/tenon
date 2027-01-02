// Task owner + Only mine UI: owner/agent chips, pickers, action-item assignee,
// goal human owners/unowned, Only mine toggle and filters.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-task-owner-ui-'));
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

async function req(method, pathname, { cookie, headers = {}, form, json } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form !== undefined) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  let res;
  try {
    res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  } catch (err) {
    // A loaded host can leave an idle keep-alive socket closed under the first
    // request; retry idempotent requests once.
    if (method !== 'GET' && method !== 'HEAD') throw err;
    res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, headers: res.headers, text, json: parsed, location: res.headers.get('location'), setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [] };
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
  assert.ok(rawOidc);
  fake.setClaimsForState(state, { sub: sub || `sub_${email}`, email, email_verified: true, name: name || email.split('@')[0] });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie);
  return cookie;
}

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_ui', name: 'UI Co', slug: 'ui', ownerEmail: 'alice@example.com', createdBy: 'cli', now });
await store.createInvite('ws_ui', { id: 'inv_bob', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now });
const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
const alice = await store.getUserByEmail('alice@example.com');
const bob = await store.getUserByEmail('bob@example.com');
const ws = store.forWorkspace('ws_ui');
await ws.createGoal({
  id: 'goal_ui', title: 'Ship owner UI', outcome: 'Humans own tasks',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'suds', target_date: null,
  actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_alice', fields: {
    title: 'Alice task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_ui', owner_agent: 'writer', owner_user_id: alice.id,
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed',
  }, actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_unowned', fields: {
    title: 'Unowned task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_ui', owner_agent: 'writer', owner_user_id: null,
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed',
  }, actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_bob', fields: {
    title: 'Bob task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_ui', owner_agent: 'developer', owner_user_id: bob.id,
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed',
  }, actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_former', fields: {
    title: 'Former owner task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_ui', owner_agent: 'writer', owner_user_id: 'usr_ghost',
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed',
  }, actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_picker', fields: {
    title: 'Picker task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: 'goal_ui', owner_agent: 'writer', owner_user_id: null,
    next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]',
    last_checked_at: null, created_by: 'seed',
  }, actor: 'seed', now,
});
await ws.createActionItem('tsk_alice', {
  id: 'act_bob', headline: 'Approve the launch channel mix',
  question: 'Which channels?', context: null, options: JSON.stringify([{ key: 'a', label: 'A' }]),
  kind: 'decision', recommendation: null, needs_by: null, if_missed: null, links: '[]',
  assignee_user_id: bob.id,
}, { actor: 'seed', now });
await ws.createActionItem('tsk_unowned', {
  id: 'act_open_unassigned', headline: 'Unassigned ask',
  question: 'Who?', context: null, options: '[]', kind: 'info', recommendation: null,
  needs_by: null, if_missed: null, links: '[]', assignee_user_id: null,
}, { actor: 'seed', now });

test('members JSON route returns current members', async () => {
  const res = await req('GET', '/w/ui/api/members', { cookie: aliceCookie });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.count, 2);
  assert.deepEqual(res.json.members.map((m) => m.email).sort(), ['alice@example.com', 'bob@example.com']);
});

test('task list and goal detail show Owner and Agent chips, unassigned and former member', async () => {
  const home = await req('GET', '/w/ui/', { cookie: aliceCookie });
  assert.equal(home.status, 200, home.text);
  assert.match(home.text, /Only mine/);
  assert.match(home.text, /data-mine-toggle/);
  assert.match(home.text, /Owner: Alice/);
  assert.match(home.text, /Owner: Bob/);
  assert.match(home.text, /Former member \(.*\)/);
  // An agent-owned task is never 'Unassigned' (Slava 2026-12-31).
  assert.match(home.text, /Agent: writer/);
  assert.match(home.text, /Agent: writer/);
  assert.match(home.text, /Agent: developer/);
  assert.doesNotMatch(home.text, /owner: writer/);
  assert.match(home.text, /name="owner_email"/);
  assert.match(home.text, /id="ui-members-list"/);

  const goal = await req('GET', '/w/ui/goals/goal_ui', { cookie: aliceCookie });
  assert.equal(goal.status, 200, goal.text);
  assert.match(goal.text, /Human owners: Alice, Bob/);
  assert.doesNotMatch(goal.text, /unowned task/, 'agent-owned tasks are not counted unowned');
  assert.match(goal.text, /Owner: Alice/);
  assert.match(goal.text, /Agent: writer/);
  assert.match(goal.text, /name="owner_email"/);
});

test('owner picker updates a task owner and action item shows For and reassign control', async () => {
  const page = await req('GET', '/w/ui/', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const setOwner = await req('POST', '/w/ui/ui/tasks/tsk_picker/owner', {
    cookie: aliceCookie,
    form: { _csrf: csrf, owner_email: 'bob@example.com', return_to: '/w/ui/' },
  });
  assert.equal(setOwner.status, 303, setOwner.text);
  const afterOwner = await req('GET', '/w/ui/', { cookie: aliceCookie });
  assert.match(afterOwner.text, /id="task-tsk_picker"[\s\S]*?Owner: Bob/);

  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.equal(decisions.status, 200, decisions.text);
  assert.match(decisions.text, /For: Bob/);
  assert.match(decisions.text, /Task owner: Alice · Decision for: Bob/);
  assert.match(decisions.text, /name="assignee_email"/);
  assert.match(decisions.text, /Unassigned \(/);

  const csrf2 = csrfFrom(decisions.text);
  const assign = await req('POST', '/w/ui/ui/action-items/act_bob/assign', {
    cookie: aliceCookie,
    form: { _csrf: csrf2, assignee_email: 'alice@example.com', return_to: '/w/ui/decisions' },
  });
  assert.equal(assign.status, 303, assign.text);
  const decisions2 = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.match(decisions2.text, /For: Alice/);
  const back = await req('POST', '/w/ui/ui/action-items/act_bob/assign', {
    cookie: aliceCookie,
    form: { _csrf: csrfFrom(decisions2.text), assignee_email: 'bob@example.com', return_to: '/w/ui/decisions' },
  });
  assert.equal(back.status, 303, back.text);
});

test('assignee and owner pickers disable submit when the field already equals the current person', async () => {
  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.equal(decisions.status, 200, decisions.text);

  // act_bob is assigned to Bob: prefilled field, Assign disabled, Unassign available.
  const assignedForm = /action-items\/act_bob\/assign[\s\S]*?<\/form>/.exec(decisions.text);
  assert.ok(assignedForm, 'expected the act_bob assign form');
  assert.match(assignedForm[0], /name="assignee_email"[^>]*value="bob@example\.com"/);
  assert.match(assignedForm[0], /<button type="submit"[^>]*data-picker-submit[^>]*data-picker-current="bob@example\.com"[^>]*disabled>Assign<\/button>/);
  assert.match(assignedForm[0], /<button type="submit" name="clear" value="1" class="btn small">Unassign<\/button>/);

  // act_open_unassigned has no current assignee: Assign stays enabled.
  const unassignedForm = /action-items\/act_open_unassigned\/assign[\s\S]*?<\/form>/.exec(decisions.text);
  assert.ok(unassignedForm, 'expected the act_open_unassigned assign form');
  assert.match(unassignedForm[0], /name="assignee_email"[^>]*value=""/);
  assert.match(unassignedForm[0], /<button type="submit"[^>]*data-picker-submit[^>]*data-picker-current=""[^>]*>Assign<\/button>/);
  assert.doesNotMatch(unassignedForm[0], /data-picker-submit[^>]*disabled/);

  // Task owner picker: tsk_picker is owned by Bob (set above), tsk_unowned has no owner.
  const home = await req('GET', '/w/ui/', { cookie: aliceCookie });
  assert.equal(home.status, 200, home.text);
  const ownedForm = /tasks\/tsk_picker\/owner[\s\S]*?<\/form>/.exec(home.text);
  assert.ok(ownedForm, 'expected the tsk_picker owner form');
  assert.match(ownedForm[0], /name="owner_email"[^>]*value="bob@example\.com"/);
  assert.match(ownedForm[0], /<button type="submit"[^>]*data-picker-submit[^>]*data-picker-current="bob@example\.com"[^>]*disabled>Set owner<\/button>/);
  assert.match(ownedForm[0], /<button type="submit" name="clear" value="1" class="btn small">Unassign<\/button>/);

  const unownedForm = /tasks\/tsk_unowned\/owner[\s\S]*?<\/form>/.exec(home.text);
  assert.ok(unownedForm, 'expected the tsk_unowned owner form');
  assert.match(unownedForm[0], /name="owner_email"[^>]*value=""/);
  assert.doesNotMatch(unownedForm[0], /data-picker-submit[^>]*disabled/);

  // Progressive enhancement script re-enables and relabels on a changed value.
  const asset = await req('GET', '/assets/tenon-ui.js', { cookie: aliceCookie });
  assert.equal(asset.status, 200, asset.text);
  assert.match(asset.text, /data-picker-submit/);
  assert.match(asset.text, /data-picker-label-changed/);
  assert.match(asset.text, /Reassign/);
});

test('Only mine is a list filter in the page body; the header nav has no toggle', async () => {
  for (const pathname of ['/w/ui/', '/w/ui/work-log', '/w/ui/next-work', '/w/ui/decisions', '/w/ui/goals/goal_ui']) {
    const res = await req('GET', pathname, { cookie: aliceCookie });
    assert.equal(res.status, 200, `${pathname}: ${res.text}`);
    const header = res.text.slice(res.text.indexOf('<header'), res.text.indexOf('</header>'));
    assert.doesNotMatch(header, /Only mine|data-mine-toggle/, `${pathname}: header must not contain the Only mine toggle`);
    const body = res.text.slice(res.text.indexOf('</header>'));
    assert.match(body, /data-mine-toggle/, `${pathname}: body has the Only mine filter`);
    assert.match(body, /Only mine/);
    assert.match(body, /aria-pressed="false"/);
  }

  // Work log and Next work: the toggle sits inside the goal-filter chip row, after the goal chips.
  for (const pathname of ['/w/ui/work-log', '/w/ui/next-work']) {
    const res = await req('GET', pathname, { cookie: aliceCookie });
    assert.match(res.text, /<div class="goal-filter" aria-label="Filters">[\s\S]*?<a class="goal-chip" data-mine-toggle[^>]*aria-pressed="false">[\s\S]*?<\/div>/, pathname);
  }
  // Decisions: chip next to the queue chips in the heading.
  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.match(decisions.text, /<h2>Open queue <span class="count">\d+<\/span> <a class="chip mine-chip" data-mine-toggle[^>]*aria-pressed="false">/);

  // Same behavior as before: ?mine=1 sets aria-pressed and the active chip; the href drops mine.
  const mineOn = await req('GET', '/w/ui/work-log?mine=1', { cookie: aliceCookie });
  assert.match(mineOn.text, /<a class="goal-chip active" data-mine-toggle[^>]*href="\/w\/ui\/work-log" aria-pressed="true">/);
  const mineOff = await req('GET', '/w/ui/next-work?mine=1', { cookie: aliceCookie });
  assert.match(mineOff.text, /<a class="goal-chip active" data-mine-toggle[^>]*href="\/w\/ui\/next-work" aria-pressed="true">/);
  const mineDecisions = await req('GET', '/w/ui/decisions?mine=1', { cookie: aliceCookie });
  assert.match(mineDecisions.text, /<a class="chip mine-chip active" data-mine-toggle[^>]*href="\/w\/ui\/decisions" aria-pressed="true">/);
});

test('hosted nav: Inbox leads the tabs; the decisions route and page heading keep their name', async () => {
  const res = await req('GET', '/w/ui/', { cookie: aliceCookie });
  assert.equal(res.status, 200, res.text);
  const navStart = res.text.indexOf('<nav class="site-tabs"');
  const nav = res.text.slice(navStart, res.text.indexOf('</nav>', navStart));
  const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs.slice(0, 4), ['/w/ui/decisions', '/w/ui/', '/w/ui/work-log', '/w/ui/next-work']);
  assert.match(nav, /<a href="\/w\/ui\/decisions"[^>]*>Inbox/);
  assert.doesNotMatch(nav, />Decisions</, 'the nav label is Inbox');

  const decisions = await req('GET', '/w/ui/decisions', { cookie: aliceCookie });
  assert.match(decisions.text, /<h1>Decisions<\/h1>/, 'page heading unchanged');
  assert.match(decisions.text, /<a href="\/w\/ui\/decisions" aria-current="page">Inbox/);
});

test('Only mine filters task list, goal detail, next work and Decisions', async () => {
  const bobHome = await req('GET', '/w/ui/?mine=1', { cookie: bobCookie });
  assert.equal(bobHome.status, 200, bobHome.text);
  assert.match(bobHome.text, /data-mine-toggle[^>]*aria-pressed="true"|aria-pressed="true"[^>]*data-mine-toggle|data-mine-toggle/);
  assert.match(bobHome.text, /aria-pressed="true"/);
  assert.match(bobHome.text, /Bob task/);
  assert.match(bobHome.text, /Alice task/);
  assert.match(bobHome.text, /id="task-tsk_bob"/);
  assert.match(bobHome.text, /id="task-tsk_alice"/);
  assert.doesNotMatch(bobHome.text, /id="task-tsk_unowned"/);

  const bobGoal = await req('GET', '/w/ui/goals/goal_ui?mine=1', { cookie: bobCookie });
  assert.equal(bobGoal.status, 200, bobGoal.text);
  assert.match(bobGoal.text, /Bob task/);
  assert.match(bobGoal.text, /Alice task/);
  assert.match(bobGoal.text, /Human owners \(all\):/);
  assert.match(bobGoal.text, /In progress \(\d+, all\)/);

  const bobDecisions = await req('GET', '/w/ui/decisions?mine=1', { cookie: bobCookie });
  assert.equal(bobDecisions.status, 200, bobDecisions.text);
  assert.match(bobDecisions.text, /Approve the launch channel mix/);
  assert.doesNotMatch(bobDecisions.text, /Unassigned ask/);

  const aliceDecisionsMine = await req('GET', '/w/ui/decisions?mine=1', { cookie: aliceCookie });
  assert.equal(aliceDecisionsMine.status, 200, aliceDecisionsMine.text);
  assert.match(aliceDecisionsMine.text, /Nothing is on you right now\./);
  assert.match(aliceDecisionsMine.text, /Show all work/);
  // The only unassigned item sits on an agent-owned task, so it is not counted (Slava 2026-12-31).
  assert.doesNotMatch(aliceDecisionsMine.text, /unassigned items/);
  assert.doesNotMatch(aliceDecisionsMine.text, /decisions\?mine=1&assignee_user_id=unassigned/);
});

test('G1 UI: a member creates a task owned by another current member via the form', async () => {
  const goalPage = await req('GET', '/w/ui/goals/goal_ui', { cookie: bobCookie });
  const csrf = csrfFrom(goalPage.text);
  const res = await req('POST', '/w/ui/goals/goal_ui/tasks', {
    cookie: bobCookie,
    form: { _csrf: csrf, title: 'Member-created for Alice', owner_email: 'alice@example.com' },
  });
  assert.equal(res.status, 303, res.text);
  const rows = await ws.listTasksByGoal('goal_ui');
  const created = rows.find((r) => r.title === 'Member-created for Alice');
  assert.ok(created, 'task should be created');
  assert.equal(created.owner_user_id, alice.id);
});
