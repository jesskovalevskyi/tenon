import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-counts-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}
function iso(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString();
}
function fmtTimeTest(isoStr) {
  const d = new Date(isoStr);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
function assertNearNow(isoStr, toleranceMs = 10000) {
  assert.ok(isoStr, 'expected a timestamp');
  const delta = Math.abs(Date.now() - Date.parse(isoStr));
  assert.ok(delta < toleranceMs, `expected ${isoStr} near now, delta ${delta}ms`);
}

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function formPost(pathname, fields) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function makeGoal(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Goal'),
    outcome: 'Test goal outcome',
    ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.goal;
}

async function makeTask(extra = {}) {
  const r = await api('POST', '/api/tasks', { title: uniq('Task'), ...extra });
  assert.equal(r.status, 201, r.text);
  return r.json.task;
}

test('counts never sum tasks and items; progress line and Closed groups match the worked example', async () => {
  const goal = await makeGoal();

  // 5 done tasks, each with an answered item.
  for (let i = 0; i < 5; i += 1) {
    const task = await makeTask({ goal_id: goal.id, title: uniq('Done with item') });
    const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
      kind: 'info',
      headline: uniq('Answered ask'),
      question: 'What happened?',
    });
    assert.equal(itemRes.status, 201, itemRes.text);
    const answered = await api('POST', `/api/action-items/${itemRes.json.action_item.id}/answer`, {
      answer: 'done',
    });
    assert.equal(answered.status, 200, answered.text);
    const done = await api('POST', `/api/tasks/${task.id}/transition`, {
      state: 'done',
      reason: 'finished',
      evidence: { ok: true },
    });
    assert.equal(done.status, 200, done.text);
  }
  // 3 more done tasks.
  for (let i = 0; i < 3; i += 1) {
    await makeTask({ goal_id: goal.id, title: uniq('Done'), state: 'done' });
  }
  // 1 dropped task.
  const droppedTask = await makeTask({
    goal_id: goal.id,
    title: uniq('Dropped duplicate'),
    next_check_at: iso(DAY),
  });
  const dropped = await api('POST', `/api/tasks/${droppedTask.id}/transition`, {
    state: 'dropped',
    reason: 'duplicate',
  });
  assert.equal(dropped.status, 200, dropped.text);
  // 1 scheduled task.
  const scheduled = await makeTask({
    goal_id: goal.id,
    title: uniq('Scheduled task'),
    next_check_at: iso(DAY),
    needs_by: iso(2 * DAY),
  });

  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.status, 200, detail.text);
  const c = detail.json.counts;
  assert.equal(c.tasks_total, 10);
  assert.equal(c.tasks_done, 8);
  assert.equal(c.tasks_in_progress, 1);
  assert.equal(c.tasks_dropped, 1);
  assert.equal(c.blocked_on_owner, 0);
  assert.equal(c.closed_tasks, 9);
  assert.equal(c.items_open, 0);
  assert.equal(c.items_deferred, 0);
  assert.equal(c.items_answered, 5);
  assert.equal(c.items_dropped, 0);
  assert.equal(c.closed_items, 5);
  assert.equal(c.tasks_open, 1);
  assert.equal(c.tasks_done + c.tasks_in_progress + c.tasks_dropped, c.tasks_total);
  assert.equal(c.closed_tasks + c.tasks_in_progress, c.tasks_total);

  const progress =
    'Progress: 8/10 tasks done · 1 in progress (0 blocked on owner) · 1 dropped';
  const home = await (await fetch(`${base}/`)).text();
  const goalPage = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.ok(home.includes(progress), 'home goal card progress line');
  assert.ok(goalPage.includes(progress), 'goal page progress line');
  assert.doesNotMatch(home, /Progress:[^<]*\bopen\b/);
  assert.doesNotMatch(goalPage, /Progress:[^<]*\bopen\b/);

  assert.match(goalPage, /<h2>In progress \(1\)<\/h2>/);
  assert.match(
    goalPage,
    /<details class="closed"><summary>Closed: 9 tasks · 5 items<\/summary>/
  );
  assert.match(goalPage, /Closed tasks \(9\)/);
  assert.match(goalPage, /Closed items \(5\)/);
  assert.match(goalPage, /<details class="all-tasks"><summary>All tasks \(10\)<\/summary>/);

  // Moving the roadmap task to blocked_on_owner bumps the subset count only.
  const itemRes = await api('POST', `/api/tasks/${scheduled.id}/action-items`, {
    kind: 'decision',
    headline: 'Approve P0 scope',
    question: 'Approve the P0 scope for the launch roadmap so P0 work can be broken into tasks?',
    options: [
      { key: 'approve', label: 'Approve as proposed', recommended: true },
      'Approve with cuts',
      'Hold',
    ],
    needs_by: iso(3 * DAY),
    if_missed: 'P0 breakdown slips past Dec 24 and the roadmap start moves.',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;
  const blockedDetail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(blockedDetail.json.counts.blocked_on_owner, 1);
  assert.equal(blockedDetail.json.counts.tasks_in_progress, 1);
  assert.equal(blockedDetail.json.counts.tasks_total, 10);
  const blockedPage = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.ok(
    blockedPage.includes(
      'Progress: 8/10 tasks done · 1 in progress (1 blocked on owner) · 1 dropped'
    )
  );

  // Answering it moves the task to scheduled with next_check_at = now.
  const before = Date.now();
  const answered = await api('POST', `/api/action-items/${item.id}/answer`, { option: 'approve' });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.task.state, 'scheduled');
  assert.ok(Date.parse(answered.json.task.next_check_at) >= before - 1000);
  assertNearNow(answered.json.task.next_check_at);
});

test('deferred items stay inline on their blocked task and are excluded from closed_items', async () => {
  const goal = await makeGoal();
  const task = await makeTask({
    goal_id: goal.id,
    title: uniq('Blocked task'),
    state: 'blocked_on_owner',
  });
  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    kind: 'info',
    headline: uniq('Deferred ask'),
    question: 'Which option?',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  let c = (await api('GET', `/api/goals/${goal.id}`)).json.counts;
  assert.equal(c.items_open, 1);
  assert.equal(c.items_deferred, 0);
  assert.equal(c.closed_items, 0);

  const deferred = await api('POST', `/api/action-items/${item.id}/defer`, {
    until: iso(4 * 3600 * 1000),
  });
  assert.equal(deferred.status, 200, deferred.text);
  c = (await api('GET', `/api/goals/${goal.id}`)).json.counts;
  assert.equal(c.items_open, 0);
  assert.equal(c.items_deferred, 1);
  assert.equal(c.items_answered, 0);
  assert.equal(c.items_dropped, 0);
  assert.equal(c.closed_items, 0);

  const page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /Deferred until/);
  assert.match(page, new RegExp(`/ui/action-items/${item.id}/answer`));
  assert.match(page, /<h2>In progress \(1\)<\/h2>/);
  assert.match(page, /1 in progress \(1 blocked on owner\)/);
  assert.doesNotMatch(page, /<details class="closed">/);

  const answered = await api('POST', `/api/action-items/${item.id}/answer`, {
    answer: 'answered later',
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.action_item.status, 'answered');
  assert.equal(answered.json.task.state, 'scheduled');
  assertNearNow(answered.json.task.next_check_at);

  c = (await api('GET', `/api/goals/${goal.id}`)).json.counts;
  assert.equal(c.items_deferred, 0);
  assert.equal(c.items_answered, 1);
  assert.equal(c.closed_items, 1);

  const page2 = await (await fetch(`${base}/goals/${goal.id}`)).text();
  // Zero unit is omitted from the summary and its group is not rendered.
  assert.match(page2, /<details class="closed"><summary>Closed: 1 items<\/summary>/);
  assert.match(page2, /Closed items \(1\)/);
  assert.doesNotMatch(page2, /Closed tasks \(/);
});

test('closed_items reports the true count while Closed items shows latest 20 of N', async () => {
  const goal = await makeGoal();
  const task = await makeTask({ goal_id: goal.id, title: uniq('Item task') });
  for (let i = 0; i < 25; i += 1) {
    const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
      kind: 'info',
      headline: uniq('Closed item'),
      question: 'Q?',
    });
    assert.equal(itemRes.status, 201, itemRes.text);
    const answered = await api('POST', `/api/action-items/${itemRes.json.action_item.id}/answer`, {
      answer: 'ok',
    });
    assert.equal(answered.status, 200, answered.text);
  }

  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.json.counts.items_answered, 25);
  assert.equal(detail.json.counts.closed_items, 25);
  assert.equal(detail.json.counts.closed_tasks, 0);

  const page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /<details class="closed"><summary>Closed: 25 items<\/summary>/);
  assert.match(page, /Closed items \(25\)/);
  assert.match(page, /Showing latest 20 of 25\./);
  assert.equal((page.match(/class="card closed-item"/g) || []).length, 20);
});

test('scheduled tasks require next_check_at: missing defaults to now, clearing is rejected', async () => {
  const defaulted = await api('POST', '/api/tasks', { title: uniq('Default start') });
  assert.equal(defaulted.status, 201, defaulted.text);
  assertNearNow(defaulted.json.task.next_check_at);

  const nullStart = await api('POST', '/api/tasks', {
    title: uniq('Null start'),
    state: 'scheduled',
    next_check_at: null,
  });
  assert.equal(nullStart.status, 201, nullStart.text);
  assertNearNow(nullStart.json.task.next_check_at);

  const invalid = await api('POST', '/api/tasks', {
    title: uniq('Bad start'),
    next_check_at: 'not-a-date',
  });
  assert.equal(invalid.status, 400);

  const clear = await api('PATCH', `/api/tasks/${defaulted.json.task.id}`, {
    next_check_at: null,
  });
  assert.equal(clear.status, 400);
  assert.equal(clear.json.error, 'next_check_at is required for scheduled tasks');
  const clearEmpty = await api('PATCH', `/api/tasks/${defaulted.json.task.id}`, {
    next_check_at: '',
  });
  assert.equal(clearEmpty.status, 400);
  assert.equal(clearEmpty.json.error, 'next_check_at is required for scheduled tasks');

  // Non-scheduled tasks may have no start signal.
  const blocked = await makeTask({ title: uniq('Blocked'), state: 'blocked_on_owner' });
  const clearedBlocked = await api('PATCH', `/api/tasks/${blocked.id}`, {
    next_check_at: null,
  });
  assert.equal(clearedBlocked.status, 200, clearedBlocked.text);
  assert.equal(clearedBlocked.json.task.next_check_at, null);

  // Transitioning into scheduled with no check gets now.
  const waiting = await makeTask({
    title: uniq('Waiting'),
    state: 'waiting_on_condition',
    condition: 'CI green',
  });
  const trans = await api('POST', `/api/tasks/${waiting.id}/transition`, {
    state: 'scheduled',
  });
  assert.equal(trans.status, 200, trans.text);
  assertNearNow(trans.json.task.next_check_at);
});

test('last_checked_at drives Working now vs last checked and rejects invalid timestamps', async () => {
  const goal = await makeGoal();
  const task = await makeTask({
    goal_id: goal.id,
    title: uniq('Live task'),
    owner_agent: 'agent-a',
    next_check_at: iso(2 * DAY + 12 * 3600 * 1000),
    needs_by: iso(3 * DAY),
  });

  const fresh = await api('PATCH', `/api/tasks/${task.id}`, {
    last_checked_at: new Date().toISOString(),
  });
  assert.equal(fresh.status, 200, fresh.text);
  assert.ok(fresh.json.task.last_checked_at);
  const bad = await api('PATCH', `/api/tasks/${task.id}`, { last_checked_at: 'nope' });
  assert.equal(bad.status, 400);

  // Fresh heartbeat + fresh last_checked_at -> Working now.
  const hb = await api('POST', '/api/heartbeat', { tasks_checked: 1, note: 'fresh' });
  assert.equal(hb.status, 201, hb.text);
  let page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /Working now/);
  assert.doesNotMatch(page, /last checked/);

  // A stale heartbeat downgrades Working now to last checked.
  db.prepare('UPDATE heartbeats SET ran_at = ?').run(
    new Date(Date.now() - 2 * 3600 * 1000).toISOString()
  );
  page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.doesNotMatch(page, /Working now/);
  assert.match(page, /last checked .* ago/);
  await api('POST', '/api/heartbeat', { tasks_checked: 1, note: 'fresh again' });

  // Old last_checked_at -> last checked 3h ago.
  const oldChecked = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const old = await api('PATCH', `/api/tasks/${task.id}`, { last_checked_at: oldChecked });
  assert.equal(old.status, 200, old.text);
  page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /last checked 3h ago/);
  assert.doesNotMatch(page, /Working now/);

  // Null on a scheduled task reads as not started.
  const cleared = await api('PATCH', `/api/tasks/${task.id}`, { last_checked_at: null });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.task.last_checked_at, null);
  page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /not started/);
  assert.doesNotMatch(page, /Working now/);
  assert.doesNotMatch(page, /last checked/);

  // Null on a blocked task shows no liveness suffix at all.
  const blocked = await makeTask({
    goal_id: goal.id,
    title: uniq('Blocked quiet'),
    state: 'blocked_on_owner',
  });
  const itemRes = await api('POST', `/api/tasks/${blocked.id}/action-items`, {
    kind: 'info',
    headline: uniq('Quiet ask'),
    question: 'Q?',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.equal((page.match(/not started/g) || []).length, 1);
});

test('per-task lines and derived next_steps use starts/blocked/condition, never needs_by as a start', async () => {
  const goal = await makeGoal();
  const blocked = await makeTask({
    goal_id: goal.id,
    title: uniq('Roadmap task'),
    state: 'blocked_on_owner',
    owner_agent: 'agent-a',
    needs_by: iso(3 * DAY),
  });
  const itemRes = await api('POST', `/api/tasks/${blocked.id}/action-items`, {
    kind: 'decision',
    headline: 'Approve P0 scope',
    question: 'Approve?',
    options: ['Approve', 'Hold'],
    needs_by: iso(3 * DAY),
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const futureTask = await makeTask({
    goal_id: goal.id,
    title: uniq('Future task'),
    owner_agent: 'agent-a',
    next_check_at: iso(2 * DAY + 12 * 3600 * 1000),
    needs_by: iso(3 * DAY),
  });
  const overdueTask = await makeTask({
    goal_id: goal.id,
    title: uniq('Overdue task'),
    owner_agent: 'agent-a',
    next_check_at: iso(-2 * 3600 * 1000 - 5 * 60 * 1000),
    needs_by: iso(3 * DAY),
  });
  const waitingTask = await makeTask({
    goal_id: goal.id,
    title: uniq('Waiting task'),
    owner_agent: 'agent-a',
    state: 'waiting_on_condition',
    condition: 'CI green',
    next_check_at: iso(DAY),
    needs_by: iso(2 * DAY),
  });
  const driftTask = await makeTask({
    goal_id: goal.id,
    title: uniq('Drift task'),
    owner_agent: 'agent-a',
    needs_by: iso(3 * DAY),
  });
  db.prepare('UPDATE tasks SET next_check_at = NULL WHERE id = ?').run(driftTask.id);
  await makeTask({
    goal_id: goal.id,
    title: uniq('Unassigned task'),
    next_check_at: iso(4 * DAY + 12 * 3600 * 1000),
    needs_by: iso(5 * DAY),
  });

  const page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /Agent: agent-a(?:<\/span>)? · waiting on owner: Approve P0 scope \(by /);
  assert.match(page, /Agent: agent-a(?:<\/span>)? · starts in 2d \(/);
  assert.match(page, /Agent: agent-a(?:<\/span>)? · (?:<span class="overdue">)?start overdue 2h/);
  assert.match(page, /Agent: agent-a(?:<\/span>)? · (?:<span class="overdue">)?start not scheduled/);
  assert.match(page, /Agent: agent-a(?:<\/span>)? · waiting on: CI green · check /);
  // A task created without an owner gets the creating agent (jess) as owner (Slava 2026-12-31).
  assert.match(page, /<span class="chip agent-chip">Agent: jess<\/span>/);
  assert.match(page, / · due /);
  assert.ok(futureTask.id && overdueTask.id && waitingTask.id && driftTask.id);

  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.json.goal.next_steps_source, 'derived');
  const expected =
    `${blocked.title}: waiting on owner, Approve P0 scope (by ${fmtTimeTest(item.needs_by)})` +
    ` · ${overdueTask.title}: starts ${fmtTimeTest(overdueTask.next_check_at)} (owner agent-a)`;
  assert.equal(detail.json.goal.next_steps_effective, expected);
});

test('UI answer flow moves the task to scheduled with next_check_at = now', async () => {
  const goal = await makeGoal();
  const task = await makeTask({
    goal_id: goal.id,
    title: uniq('UI roadmap task'),
    state: 'blocked_on_owner',
    owner_agent: 'agent-a',
  });
  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    kind: 'decision',
    headline: 'Approve P0 scope',
    question: 'Approve?',
    options: [
      { key: 'approve', label: 'Approve as proposed', recommended: true },
      'Hold',
    ],
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const before = Date.now();
  const res = await formPost(`/ui/action-items/${item.id}/answer`, {
    option: 'approve',
    return: `/goals/${goal.id}`,
  });
  assert.equal(res.status, 303);
  const after = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(after.json.task.state, 'scheduled');
  assert.ok(Date.parse(after.json.task.next_check_at) >= before - 1000);
  assertNearNow(after.json.task.next_check_at);

  const page = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(page, /Progress: 0\/1 tasks done · 1 in progress \(0 blocked on owner\) · 0 dropped/);
  assert.match(page, /state-scheduled/);
  assert.match(page, /start overdue|starts in /);
});
