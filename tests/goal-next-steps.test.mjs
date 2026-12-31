import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-next-steps-test-'));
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

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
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

test('next_steps create/patch validation, normalization, and API responses', async () => {
  const created = await api('POST', '/api/goals', {
    title: uniq('Next steps goal'),
    outcome: 'Store next steps',
    next_steps: '  Decide host; ping agent-b  ',
  });
  assert.equal(created.status, 201, created.text);
  const goal = created.json.goal;
  assert.equal(goal.next_steps, 'Decide host; ping agent-b');
  assert.equal(goal.next_steps_effective, 'Decide host; ping agent-b');
  assert.equal(goal.next_steps_source, 'explicit');

  // GET detail includes the raw field and rollup fields.
  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.goal.next_steps, 'Decide host; ping agent-b');
  assert.equal(detail.json.goal.next_steps_effective, 'Decide host; ping agent-b');
  assert.equal(detail.json.goal.next_steps_source, 'explicit');

  // GET list includes it too.
  const list = await api('GET', '/api/goals');
  const listed = list.json.goals.find((g) => g.id === goal.id);
  assert.ok(listed);
  assert.equal(listed.next_steps, 'Decide host; ping agent-b');
  assert.equal(listed.next_steps_effective, 'Decide host; ping agent-b');
  assert.equal(listed.next_steps_source, 'explicit');

  // Oversize POST is rejected and nothing is written.
  const beforeCount = (await api('GET', '/api/goals')).json.count;
  const tooLong = await api('POST', '/api/goals', {
    title: uniq('Too long'),
    outcome: 'Should not exist',
    next_steps: 'x'.repeat(241),
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.json.error, 'next_steps must be 240 characters or fewer');
  assert.equal((await api('GET', '/api/goals')).json.count, beforeCount);

  // 240 chars is accepted.
  const exact = await makeGoal({ next_steps: 'y'.repeat(240) });
  assert.equal(exact.next_steps.length, 240);

  // Whitespace-only / empty becomes null and falls back to derived/none.
  const empty = await api('POST', '/api/goals', {
    title: uniq('Empty next steps'),
    outcome: 'Empty is null',
    next_steps: '   ',
  });
  assert.equal(empty.status, 201, empty.text);
  assert.equal(empty.json.goal.next_steps, null);
  assert.equal(empty.json.goal.next_steps_source, 'none');
  assert.equal(empty.json.goal.next_steps_effective, null);

  // Newlines are normalized to 1-2 lines.
  const normalized = await makeGoal({ next_steps: 'Line one\r\n\r\n\r\nLine two' });
  assert.equal(normalized.next_steps, 'Line one\nLine two');

  // PATCH updates next_steps and records it in goal_updated.
  const patched = await api('PATCH', `/api/goals/${goal.id}`, {
    next_steps: '  Updated next steps  ',
    actor: 'chief-of-staff',
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.goal.next_steps, 'Updated next steps');
  const history = (await api('GET', `/api/goals/${goal.id}`)).json.history;
  const updatedEvent = history.find((e) => e.type === 'goal_updated');
  assert.ok(updatedEvent);
  assert.ok(updatedEvent.data.fields.includes('next_steps'));

  // PATCH to empty clears the field.
  const cleared = await api('PATCH', `/api/goals/${goal.id}`, { next_steps: '' });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.goal.next_steps, null);
  assert.equal(cleared.json.goal.next_steps_source, 'none');

  // PATCH oversize is rejected and leaves the stored value unchanged.
  await api('PATCH', `/api/goals/${goal.id}`, { next_steps: 'Keep me' });
  const badPatch = await api('PATCH', `/api/goals/${goal.id}`, {
    next_steps: 'z'.repeat(241),
  });
  assert.equal(badPatch.status, 400);
  assert.equal(badPatch.json.error, 'next_steps must be 240 characters or fewer');
  assert.equal(
    (await api('GET', `/api/goals/${goal.id}`)).json.goal.next_steps,
    'Keep me'
  );

  // Non-string rejected.
  const nonString = await api('POST', '/api/goals', {
    title: uniq('Non string'),
    outcome: 'Bad type',
    next_steps: 42,
  });
  assert.equal(nonString.status, 400);
});

test('derived next_steps formats by state, puts blocked first, and never writes', async () => {
  const goal = await makeGoal();
  const blocked = await makeTask({
    title: 'Blocked task',
    goal_id: goal.id,
    state: 'blocked_on_owner',
    needs_by: '2026-12-25T00:00:00Z',
  });
  const itemRes = await api('POST', `/api/tasks/${blocked.id}/action-items`, {
    headline: 'Approve P0 scope',
    question: 'Approve the P0 scope?',
    options: ['Approve', 'Hold'],
    needs_by: '2026-12-24T00:00:00Z',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const waiting = await makeTask({
    title: 'Waiting task',
    goal_id: goal.id,
    state: 'waiting_on_condition',
    condition: 'CI green',
    next_check_at: '2026-12-24T10:00:00Z',
  });
  const scheduled = await makeTask({
    title: 'Scheduled task',
    goal_id: goal.id,
    owner_agent: 'agent-a',
    next_check_at: '2026-12-23T09:00:00Z',
    needs_by: '2026-12-22T00:00:00Z',
  });
  await makeTask({
    title: 'Done task',
    goal_id: goal.id,
    state: 'done',
    needs_by: '2026-12-20T00:00:00Z',
  });
  assert.ok(waiting.id && scheduled.id);

  const expected =
    'Blocked task: waiting on owner, Approve P0 scope (by 2026-12-24 00:00 UTC) · Scheduled task: starts 2026-12-23 09:00 UTC (owner agent-a)';
  const detail = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.goal.next_steps, null);
  assert.equal(detail.json.goal.next_steps_source, 'derived');
  assert.equal(detail.json.goal.next_steps_effective, expected);

  // The list rollup has the same derived values.
  const listed = (await api('GET', '/api/goals')).json.goals.find((g) => g.id === goal.id);
  assert.equal(listed.next_steps, null);
  assert.equal(listed.next_steps_source, 'derived');
  assert.equal(listed.next_steps_effective, expected);

  // Read path never writes the derived value back.
  const again = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(again.json.goal.next_steps, null);
  assert.equal(db.prepare('SELECT next_steps FROM goals WHERE id = ?').get(goal.id).next_steps, null);

  // No in-progress task -> none/hidden.
  const undatedGoal = await makeGoal();
  await makeTask({ goal_id: undatedGoal.id, title: 'Done only', state: 'done' });
  const undated = await api('GET', `/api/goals/${undatedGoal.id}`);
  assert.equal(undated.json.goal.next_steps_source, 'none');
  assert.equal(undated.json.goal.next_steps_effective, null);

  // A legacy scheduled task with no start says start not scheduled, never its due date.
  const driftGoal = await makeGoal();
  const driftTask = await makeTask({
    goal_id: driftGoal.id,
    title: 'No start task',
    needs_by: '2026-12-22T00:00:00Z',
  });
  db.prepare('UPDATE tasks SET next_check_at = NULL WHERE id = ?').run(driftTask.id);
  const drift = await api('GET', `/api/goals/${driftGoal.id}`);
  assert.equal(drift.json.goal.next_steps_source, 'derived');
  assert.equal(
    drift.json.goal.next_steps_effective,
    'No start task: start not scheduled (owner unassigned)'
  );

  // Derivation truncates at 240 chars.
  const longGoal = await makeGoal();
  await makeTask({
    goal_id: longGoal.id,
    title: 'A'.repeat(200),
    next_check_at: '2026-12-22T00:00:00Z',
    needs_by: '2026-12-22T00:00:00Z',
  });
  await makeTask({
    goal_id: longGoal.id,
    title: 'B'.repeat(200),
    next_check_at: '2026-12-23T00:00:00Z',
    needs_by: '2026-12-23T00:00:00Z',
  });
  const long = await api('GET', `/api/goals/${longGoal.id}`);
  assert.equal(long.json.goal.next_steps_source, 'derived');
  assert.equal(long.json.goal.next_steps_effective.length, 240);
});

test('home goal card: stretched link, Next line, and 24h freshness suffix', async () => {
  const title = uniq('Clickable goal');
  const goal = await makeGoal({ title, next_steps: 'Decide host; ping agent-b' });
  const task = await makeTask({
    title: uniq('Blocked task'),
    goal_id: goal.id,
    state: 'blocked_on_owner',
    needs_by: '2026-12-22T09:00:00Z',
  });
  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: uniq('Blocked headline'),
    question: 'Which host?',
    options: ['A', 'B'],
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /<p class="next-steps"><strong>Next:<\/strong> Decide host; ping agent-b<\/p>/);
  assert.match(home, new RegExp(`id="goal-${goal.id}"`));
  assert.match(
    home,
    new RegExp(`<a class="goal-title" href="/goals/${goal.id}">${title}</a>`)
  );
  assert.match(
    home,
    new RegExp(
      `<a class="goal-blocked-headline" href="/decisions#item-${item.id}">${item.headline}</a>`
    )
  );
  // Stretched-link CSS and inner-link elevation.
  assert.match(home, /\.goal-card \{ position: relative; cursor: pointer; \}/);
  assert.match(home, /\.goal-card \.goal-title::after \{ content: ""; position: absolute; inset: 0; border-radius: 12px; \}/);
  assert.match(home, /\.goal-card a:not\(\.goal-title\) \{ position: relative; z-index: 1; \}/);
  assert.match(home, /\.goal-card:hover, \.goal-card:focus-within/);
  assert.match(home, /\.goal-card \.goal-title:focus-visible::after \{ outline: 2px solid #1d4ed8; outline-offset: 2px; \}/);
  // Queue cards stay non-clickable.
  assert.doesNotMatch(home, /\.queue-item[^{]*\{[^}]*cursor: pointer/);

  // Fresh explicit next steps have no staleness suffix.
  assert.doesNotMatch(home, /set \d+d ago/);

  // Age the goal beyond 24h -> suffix appears on both home and goal page.
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('UPDATE goals SET updated_at = ? WHERE id = ?').run(threeDaysAgo, goal.id);
  const homeStale = await (await fetch(`${base}/`)).text();
  assert.match(homeStale, /Decide host; ping agent-b <span class="meta"> · set 3d ago<\/span>/);
  const goalPage = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(goalPage, /Decide host; ping agent-b <span class="meta"> · set 3d ago<\/span>/);

  // Derived next steps never get a freshness suffix even when updated_at is old.
  const derivedGoal = await makeGoal();
  await makeTask({
    goal_id: derivedGoal.id,
    title: 'Derived task',
    next_check_at: '2026-12-22T00:00:00Z',
    needs_by: '2026-12-22T00:00:00Z',
  });
  db.prepare('UPDATE goals SET updated_at = ? WHERE id = ?').run(threeDaysAgo, derivedGoal.id);
  const homeDerived = await (await fetch(`${base}/`)).text();
  assert.match(
    homeDerived,
    /<strong>Next:<\/strong> Derived task: starts 2026-12-22 00:00 UTC \(owner unassigned\)<\/p>/
  );
});

test('goal page: In progress ordering, inline action, collapsed Closed and All tasks', async () => {
  const goal = await makeGoal();
  const now = Date.now();
  const scheduledStart = new Date(now + 2 * 60 * 60 * 1000).toISOString();
  const scheduledDueDate = new Date(now + 24 * 60 * 60 * 1000);
  const scheduledDue = scheduledDueDate.toISOString();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const scheduledDueDay = `${months[scheduledDueDate.getUTCMonth()]} ${scheduledDueDate.getUTCDate()}`;
  const blocked = await makeTask({
    title: uniq('Blocked task'),
    goal_id: goal.id,
    state: 'blocked_on_owner',
    needs_by: '2026-12-22T09:00:00Z',
    next_check_at: '2026-12-22T10:00:00Z',
    acceptance: 'Blocked acceptance',
    owner_agent: 'agent-b',
  });
  const itemRes = await api('POST', `/api/tasks/${blocked.id}/action-items`, {
    headline: uniq('Inline headline'),
    question: 'Inline question?',
    options: ['Yes', 'No'],
    needs_by: '2026-12-22T09:00:00Z',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const scheduled = await makeTask({
    title: uniq('Scheduled task'),
    goal_id: goal.id,
    needs_by: scheduledDue,
    next_check_at: scheduledStart,
  });
  const waiting = await makeTask({
    title: uniq('Waiting task'),
    goal_id: goal.id,
    state: 'waiting_on_condition',
    condition: 'CI green',
    next_check_at: '2026-12-24T00:00:00Z',
  });
  const done = await makeTask({
    title: uniq('Done task'),
    goal_id: goal.id,
    state: 'done',
  });

  const html = await (await fetch(`${base}/goals/${goal.id}`)).text();

  // Old separate Open action items section is gone.
  assert.doesNotMatch(html, /Open action items/);

  // In progress leads, in blocked -> scheduled -> waiting order.
  const inProgressStart = html.indexOf('<h2>In progress');
  const closedStart = html.indexOf('<details class="closed"');
  const allTasksStart = html.indexOf('<details class="all-tasks"');
  assert.ok(inProgressStart > -1 && closedStart > inProgressStart && allTasksStart > closedStart);
  const inProgressHtml = html.slice(inProgressStart, closedStart);
  assert.match(inProgressHtml, /<h2>In progress \(3\)<\/h2>/);
  const blockedIdx = inProgressHtml.indexOf(blocked.title);
  const scheduledIdx = inProgressHtml.indexOf(scheduled.title);
  const waitingIdx = inProgressHtml.indexOf(waiting.title);
  assert.ok(blockedIdx > -1 && blockedIdx < scheduledIdx && scheduledIdx < waitingIdx);
  assert.doesNotMatch(inProgressHtml, new RegExp(done.title));

  // Row details and inline action controls on the blocked task row.
  assert.match(inProgressHtml, new RegExp(`id="progress-task-${blocked.id}"`));
  assert.match(inProgressHtml, /Agent: agent-b(?:<\/span>)? · waiting on owner: Inline headline.*\(by Dec 22\)/);
  assert.match(inProgressHtml, new RegExp(`starts in .* UTC\\) · due ${scheduledDueDay}`));
  assert.match(inProgressHtml, /waiting on: CI green · check Dec 24/);
  assert.match(inProgressHtml, /not started/);
  assert.match(inProgressHtml, /Done means: Blocked acceptance/);
  assert.match(inProgressHtml, new RegExp(`id="item-${item.id}"`));
  assert.match(inProgressHtml, new RegExp(item.headline));
  assert.match(inProgressHtml, /Inline question\?/);
  assert.match(inProgressHtml, new RegExp(`/ui/action-items/${item.id}/answer`));
  assert.match(inProgressHtml, /name="option" value="Yes"/);
  // Closed is a collapsed details with the done task.
  assert.match(html, /<details class="closed"><summary>Closed: 1 tasks<\/summary>/);
  assert.doesNotMatch(html, /<details class="closed" open/);
  const closedHtml = html.slice(closedStart, allTasksStart);
  assert.match(closedHtml, /Closed tasks \(1\)/);
  assert.doesNotMatch(closedHtml, /Closed items \(/);
  assert.match(closedHtml, new RegExp(done.title));
  assert.match(closedHtml, /state-done/);

  // All tasks is a second collapsed details with the full table intact.
  assert.match(html, /<details class="all-tasks"><summary>All tasks \(4\)<\/summary>/);
  assert.doesNotMatch(html, /<details class="all-tasks" open/);
  const allTasksHtml = html.slice(allTasksStart);
  assert.match(allTasksHtml, /<table class="task-table">/);
  assert.match(allTasksHtml, /<th>Task<\/th><th>State<\/th><th>Priority<\/th><th>Agent<\/th><th>Needs by<\/th><th>Next check<\/th><th>Updated<\/th>/);
  for (const t of [blocked, scheduled, waiting, done]) {
    assert.match(allTasksHtml, new RegExp(t.title));
  }
});

test('goal page empty states and blocked drift', async () => {
  const emptyGoal = await makeGoal();
  const emptyHtml = await (await fetch(`${base}/goals/${emptyGoal.id}`)).text();
  assert.match(emptyHtml, /No tasks in this goal yet\./);
  assert.match(emptyHtml, /<h2>In progress \(0\)<\/h2>/);
  assert.doesNotMatch(emptyHtml, /<summary>Closed/);
  assert.doesNotMatch(emptyHtml, /<summary>All tasks/);

  const terminalGoal = await makeGoal();
  await makeTask({ goal_id: terminalGoal.id, state: 'done', title: uniq('Closed only') });
  const terminalHtml = await (await fetch(`${base}/goals/${terminalGoal.id}`)).text();
  assert.match(terminalHtml, /Nothing in progress\. 1 tasks closed\./);
  assert.match(terminalHtml, /<details class="closed"><summary>Closed: 1 tasks<\/summary>/);
  assert.match(terminalHtml, /<details class="all-tasks"><summary>All tasks \(1\)<\/summary>/);

  const driftGoal = await makeGoal();
  await makeTask({
    goal_id: driftGoal.id,
    state: 'blocked_on_owner',
    title: uniq('Drift task'),
  });
  const driftHtml = await (await fetch(`${base}/goals/${driftGoal.id}`)).text();
  assert.match(driftHtml, /No open action item/);
});
