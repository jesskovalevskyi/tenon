import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectDueTasks, selectDueStandingGoals } from '../lib/core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-standing-goals-m2-m3-'));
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

function iso(msFromNow) {
  return new Date(Date.now() + msFromNow).toISOString();
}

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function makeStanding(extra = {}) {
  return api('POST', '/api/goals', {
    title: uniq('Standing goal'),
    outcome: 'Invariant stays true',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind the latest release.',
    cadence_days: 7,
    ...extra,
  });
}

async function makeTask(extra = {}) {
  return api('POST', '/api/tasks', {
    title: uniq('Task'),
    state: 'scheduled',
    ...extra,
  });
}

test('due selection helpers are deterministic and match the documented rules', () => {
  const now = new Date('2026-12-31T12:00:00.000Z');
  const tasks = [
    { id: 't_b', state: 'scheduled', next_check_at: '2026-12-31T10:00:00.000Z' },
    { id: 't_a', state: 'scheduled', next_check_at: '2026-12-31T10:00:00.000Z' },
    { id: 't_future', state: 'scheduled', next_check_at: '2026-12-31T13:00:00.000Z' },
    { id: 't_wait', state: 'waiting_on_condition', timeout_at: '2026-12-31T09:00:00.000Z' },
    { id: 't_wait_future', state: 'waiting_on_condition', timeout_at: '2026-12-31T13:00:00.000Z' },
    { id: 't_no_start', state: 'scheduled', next_check_at: null },
    { id: 't_done', state: 'done', next_check_at: '2026-12-30T00:00:00.000Z' },
  ];
  assert.deepEqual(selectDueTasks(tasks, now).map((t) => t.id), ['t_wait', 't_a', 't_b']);

  const goals = [
    { id: 'g_never', kind: 'standing', state: 'active', cadence_days: 7, last_checked_at: null },
    { id: 'g_due', kind: 'standing', state: 'active', cadence_days: 7, last_checked_at: '2026-12-20T00:00:00.000Z' },
    { id: 'g_not_due', kind: 'standing', state: 'active', cadence_days: 7, last_checked_at: '2026-12-30T00:00:00.000Z' },
    { id: 'g_paused', kind: 'standing', state: 'paused', cadence_days: 7, last_checked_at: null },
    { id: 'g_dated', kind: 'dated', state: 'active', cadence_days: null, last_checked_at: null },
  ];
  assert.deepEqual(selectDueStandingGoals(goals, now).map((g) => g.id), ['g_never', 'g_due']);
});

test('heartbeat payload deterministically includes due standing goals alongside due tasks', async () => {
  const taskA = await makeTask({ title: uniq('Due task A'), next_check_at: iso(-2 * 3600 * 1000) });
  const taskB = await makeTask({ title: uniq('Future task B'), next_check_at: iso(2 * 3600 * 1000) });
  const taskC = await makeTask({
    title: uniq('Waiting timeout task C'),
    state: 'waiting_on_condition',
    condition: 'CI is green',
    timeout_at: iso(-1 * 3600 * 1000),
  });
  const taskD = await makeTask({
    title: uniq('Waiting future task D'),
    state: 'waiting_on_condition',
    condition: 'CI is green',
    timeout_at: iso(1 * 3600 * 1000),
  });
  for (const r of [taskA, taskB, taskC, taskD]) assert.equal(r.status, 201, r.text);

  const goalNever = await makeStanding({ title: uniq('Due standing never checked') });
  assert.equal(goalNever.status, 201, goalNever.text);
  const goalRecent = await makeStanding({ title: uniq('Not due standing recent') });
  assert.equal(goalRecent.status, 201, goalRecent.text);
  const recentCheck = await api('POST', `/api/goals/${goalRecent.json.goal.id}/check`, {
    result: 'ok', evidence: 'build current', checked_at: iso(-60 * 1000),
  });
  assert.equal(recentCheck.status, 201, recentCheck.text);
  const goalStale = await makeStanding({ title: uniq('Due standing stale') });
  assert.equal(goalStale.status, 201, goalStale.text);
  const staleCheck = await api('POST', `/api/goals/${goalStale.json.goal.id}/check`, {
    result: 'ok', evidence: 'build older', checked_at: iso(-8 * 24 * 3600 * 1000),
  });
  assert.equal(staleCheck.status, 201, staleCheck.text);
  const goalPaused = await makeStanding({ title: uniq('Paused standing'), state: 'paused' });
  assert.equal(goalPaused.status, 201, goalPaused.text);
  const dated = await api('POST', '/api/goals', {
    title: uniq('Dated goal'), outcome: 'x', target_date: '2027-02-01',
  });
  assert.equal(dated.status, 201, dated.text);

  const hb = await api('GET', '/api/heartbeat');
  assert.equal(hb.status, 200, hb.text);
  assert.ok(Array.isArray(hb.json.due_tasks), 'due_tasks is an array');
  assert.ok(Array.isArray(hb.json.due_goals), 'due_goals is an array');

  const dueTaskIds = hb.json.due_tasks.map((t) => t.id);
  assert.ok(dueTaskIds.includes(taskA.json.task.id));
  assert.ok(dueTaskIds.includes(taskC.json.task.id));
  assert.ok(!dueTaskIds.includes(taskB.json.task.id));
  assert.ok(!dueTaskIds.includes(taskD.json.task.id));
  assert.ok(
    dueTaskIds.indexOf(taskA.json.task.id) < dueTaskIds.indexOf(taskC.json.task.id),
    'due tasks sort by due time',
  );
  const dueTask = hb.json.due_tasks.find((t) => t.id === taskA.json.task.id);
  assert.equal(dueTask.state, 'scheduled');

  const dueGoalIds = hb.json.due_goals.map((g) => g.id);
  assert.ok(dueGoalIds.includes(goalNever.json.goal.id));
  assert.ok(dueGoalIds.includes(goalStale.json.goal.id));
  assert.ok(!dueGoalIds.includes(goalRecent.json.goal.id));
  assert.ok(!dueGoalIds.includes(goalPaused.json.goal.id));
  assert.ok(!dueGoalIds.includes(dated.json.goal.id));
  assert.ok(
    dueGoalIds.indexOf(goalNever.json.goal.id) < dueGoalIds.indexOf(goalStale.json.goal.id),
    'never-checked goal sorts before an overdue goal',
  );
  const dueGoal = hb.json.due_goals.find((g) => g.id === goalNever.json.goal.id);
  assert.equal(dueGoal.kind, 'standing');
  assert.equal(dueGoal.last_checked_at, null);

  const hbAgain = await api('GET', '/api/heartbeat');
  assert.deepEqual(hbAgain.json.due_tasks.map((t) => t.id), dueTaskIds);
  assert.deepEqual(hbAgain.json.due_goals.map((g) => g.id), dueGoalIds);
});

test('check-error validates input and never changes last_checked_at, last_result or last_check_note', async () => {
  const standing = await makeStanding();
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  const checkedAt = iso(-2 * 3600 * 1000);
  const ok = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok', note: 'All good', evidence: ['build 1'], checked_at: checkedAt,
  });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.goal.last_check_error, null);
  assert.equal(ok.json.goal.last_check_error_at, null);
  assert.equal(ok.json.goal.consecutive_check_errors, 0);
  assert.equal(ok.json.goal.broken_task_id, null);
  assert.equal(ok.json.goal.broken_action_item_id, null);
  assert.equal(ok.json.check.data.broken_task_id, null);
  assert.equal(ok.json.check.data.broken_action_item_id, null);

  for (const [body, code] of [
    [{}, 'error_required'],
    [{ error: '' }, 'error_required'],
    [{ error: '   ' }, 'error_required'],
    [{ error: 42 }, 'error_required'],
    [{ error: 'e'.repeat(2001) }, 'error_too_long'],
    [{ error: 'Repo unreachable', checked_at: 'not-a-date' }, 'invalid_checked_at'],
  ]) {
    const bad = await api('POST', `/api/goals/${id}/check-error`, body);
    assert.equal(bad.status, 400, `${JSON.stringify(body)}: ${bad.text}`);
    assert.equal(bad.json.code, code);
  }

  const dated = await api('POST', '/api/goals', { title: uniq('Dated check error'), outcome: 'x' });
  assert.equal(dated.status, 201, dated.text);
  const datedError = await api('POST', `/api/goals/${dated.json.goal.id}/check-error`, {
    error: 'Repo unreachable',
  });
  assert.equal(datedError.status, 400, datedError.text);
  assert.equal(datedError.json.code, 'not_standing_goal');

  const errorAt = iso(-3600 * 1000);
  const err = await api('POST', `/api/goals/${id}/check-error`, {
    error: 'Repo unreachable',
    checked_at: errorAt,
  });
  assert.equal(err.status, 201, err.text);
  assert.equal(err.json.goal.last_checked_at, checkedAt, 'last_checked_at unchanged');
  assert.equal(err.json.goal.last_result, 'ok', 'last_result unchanged');
  assert.equal(err.json.goal.last_check_note, 'All good', 'last_check_note unchanged');
  assert.equal(err.json.goal.last_check_error, 'Repo unreachable');
  assert.equal(err.json.goal.last_check_error_at, errorAt);
  assert.equal(err.json.goal.consecutive_check_errors, 1);
  assert.equal(err.json.event.type, 'goal_check_error');
  assert.equal(err.json.event.goal_id, id);
  assert.equal(err.json.event.data.error, 'Repo unreachable');
  assert.equal(err.json.event.data.checked_at, errorAt);

  const detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.status, 200, detail.text);
  const errorEvents = detail.json.history.filter((e) => e.type === 'goal_check_error');
  assert.equal(errorEvents.length, 1);
  assert.equal(errorEvents[0].data.error, 'Repo unreachable');

  const secondError = await api('POST', `/api/goals/${id}/check-error`, { error: 'Still unreachable' });
  assert.equal(secondError.status, 201, secondError.text);
  assert.equal(secondError.json.goal.consecutive_check_errors, 2);

  const resetAt = iso(-60 * 1000);
  const reset = await api('POST', `/api/goals/${id}/check`, {
    result: 'at_risk', note: 'Repo back', evidence: ['build 2'], checked_at: resetAt,
  });
  assert.equal(reset.status, 201, reset.text);
  assert.equal(reset.json.goal.last_checked_at, resetAt);
  assert.equal(reset.json.goal.last_result, 'at_risk');
  assert.equal(reset.json.goal.last_check_note, 'Repo back');
  assert.equal(reset.json.goal.last_check_error, null);
  assert.equal(reset.json.goal.last_check_error_at, null);
  assert.equal(reset.json.goal.consecutive_check_errors, 0);
  assert.equal(reset.json.check.data.broken_task_id, null);
  assert.equal(reset.json.check.data.broken_action_item_id, null);

  for (const field of ['last_check_error', 'last_check_error_at', 'consecutive_check_errors', 'broken_task_id', 'broken_action_item_id']) {
    const patch = await api('PATCH', `/api/goals/${id}`, { [field]: field === 'consecutive_check_errors' ? 3 : 'x' });
    assert.equal(patch.status, 400, `${field}: ${patch.text}`);
    assert.equal(patch.json.code, 'check_fields_read_only');
  }
});

test('3 consecutive check errors create one deduped action item for the owner', async () => {
  const standing = await makeStanding({ title: uniq('Check failing standing') });
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  const checkedAt = iso(-4 * 3600 * 1000);
  const ok = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok', evidence: 'initial', checked_at: checkedAt,
  });
  assert.equal(ok.status, 201, ok.text);

  for (let i = 1; i <= 2; i += 1) {
    const r = await api('POST', `/api/goals/${id}/check-error`, {
      error: `Repo unreachable ${i}`, checked_at: iso(-i * 3600 * 1000),
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.goal.consecutive_check_errors, i);
    const detail = await api('GET', `/api/goals/${id}`);
    assert.equal(detail.json.action_items.length, 0, 'no escalation before the third error');
    assert.equal(detail.json.tasks.length, 0, 'no task before the third error');
  }

  const third = await api('POST', `/api/goals/${id}/check-error`, {
    error: 'Repo unreachable 3', checked_at: iso(-60 * 1000),
  });
  assert.equal(third.status, 201, third.text);
  assert.equal(third.json.goal.consecutive_check_errors, 3);
  assert.equal(third.json.goal.last_checked_at, checkedAt, 'last_checked_at still unchanged');
  assert.equal(third.json.goal.last_result, 'ok');

  const detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.action_items.length, 1);
  const item = detail.json.action_items[0];
  assert.equal(item.dedupe_key, `standing:${id}:check_errors`);
  assert.equal(item.kind, 'action');
  assert.equal(item.status, 'open');
  assert.match(item.headline, /Standing goal check failing:/);
  assert.equal(detail.json.tasks.length, 1);
  const task = detail.json.tasks[0];
  assert.equal(task.id, item.task_id);
  assert.equal(task.goal_id, id);
  assert.equal(task.created_by, 'system:standing-goals');
  assert.equal(task.state, 'blocked_on_owner');
  assert.match(task.title, /^Fix standing goal check:/);

  const fourth = await api('POST', `/api/goals/${id}/check-error`, {
    error: 'Repo unreachable 4', checked_at: iso(-30 * 1000),
  });
  assert.equal(fourth.status, 201, fourth.text);
  assert.equal(fourth.json.goal.consecutive_check_errors, 4);
  const detailAfter = await api('GET', `/api/goals/${id}`);
  assert.equal(detailAfter.json.action_items.length, 1, 'one deduped action item');
  assert.equal(detailAfter.json.action_items[0].id, item.id);
  assert.equal(detailAfter.json.tasks.length, 1, 'one check-error task');
});

test('broken creates one linked task and action item, is idempotent, and appends new evidence', async () => {
  const standing = await makeStanding({
    title: 'Upgrade pre-OpenClaw deployment',
    condition: 'Pre-OpenClaw deployment version is never older than one month compared to the latest released one.',
    cadence_days: 7,
  });
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  const firstEvidence = [
    'latest release 2026-12-20',
    'deployed build 2026-11-01 (59 days old)',
    'https://example.test/releases',
  ];
  const firstAt = iso(-2 * 3600 * 1000);
  const broken = await api('POST', `/api/goals/${id}/check`, {
    result: 'broken',
    note: 'Deployed build is 59 days old; latest release is 2026-12-20.',
    evidence: firstEvidence,
    checked_at: firstAt,
  });
  assert.equal(broken.status, 201, broken.text);
  const goal = broken.json.goal;
  assert.equal(goal.last_result, 'broken');
  assert.ok(goal.broken_task_id, 'broken_task_id set');
  assert.ok(goal.broken_action_item_id, 'broken_action_item_id set');
  assert.equal(broken.json.check.type, 'goal_checked');
  assert.equal(broken.json.check.data.broken_task_id, goal.broken_task_id);
  assert.equal(broken.json.check.data.broken_action_item_id, goal.broken_action_item_id);

  let detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.tasks.length, 1);
  assert.equal(detail.json.action_items.length, 1);
  const task = detail.json.tasks[0];
  const item = detail.json.action_items[0];
  assert.equal(task.id, goal.broken_task_id);
  assert.equal(task.title, 'Upgrade pre-OpenClaw deployment');
  assert.equal(task.goal_id, id);
  assert.equal(task.created_by, 'system:standing-goals');
  assert.equal(task.state, 'blocked_on_owner');
  assert.equal(task.action_item_id, item.id);
  assert.deepEqual(task.links, firstEvidence);
  assert.equal(item.id, goal.broken_action_item_id);
  assert.equal(item.task_id, task.id);
  assert.equal(item.dedupe_key, `standing:${id}:broken`);
  assert.equal(item.kind, 'action');
  assert.equal(item.status, 'open');

  const secondEvidence = ['deployed build 2026-11-02 (58 days old)', 'latest release 2026-12-20'];
  const secondAt = iso(-3600 * 1000);
  const brokenAgain = await api('POST', `/api/goals/${id}/check`, {
    result: 'broken',
    note: 'Still 58 days old.',
    evidence: secondEvidence,
    checked_at: secondAt,
  });
  assert.equal(brokenAgain.status, 201, brokenAgain.text);
  assert.equal(brokenAgain.json.goal.broken_task_id, task.id);
  assert.equal(brokenAgain.json.goal.broken_action_item_id, item.id);
  assert.equal(brokenAgain.json.check.data.broken_task_id, task.id);
  assert.equal(brokenAgain.json.check.data.broken_action_item_id, item.id);

  detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.json.tasks.length, 1, 'no second task');
  assert.equal(detail.json.action_items.length, 1, 'no second action item');
  assert.deepEqual(
    detail.json.tasks[0].links,
    [...firstEvidence, 'deployed build 2026-11-02 (58 days old)'],
    'new evidence appended to the open task',
  );
  const taskDetail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(taskDetail.status, 200, taskDetail.text);
  const evidenceEvents = taskDetail.json.history.filter((e) => e.type === 'standing_goal_evidence');
  assert.equal(evidenceEvents.length, 1);

  const okAt = iso(-60 * 1000);
  const ok = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok',
    note: 'Deployed build 2026-12-05; latest release 2026-12-20 (24 days).',
    evidence: ['deployed build 2026-12-05 (24 days old)', 'latest release 2026-12-20'],
    checked_at: okAt,
  });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.goal.last_result, 'ok');
  assert.equal(ok.json.goal.broken_task_id, null);
  assert.equal(ok.json.goal.broken_action_item_id, null);
  assert.equal(ok.json.check.data.broken_task_id, null);
  assert.equal(ok.json.check.data.broken_action_item_id, null);

  // Spec case 1, ok path: 24 days old, no task, no action item.
  const current = await makeStanding({
    title: 'Pre-OpenClaw deployment stays current',
    condition: 'Pre-OpenClaw deployment version is never older than one month compared to the latest released one.',
    cadence_days: 7,
  });
  assert.equal(current.status, 201, current.text);
  const currentOk = await api('POST', `/api/goals/${current.json.goal.id}/check`, {
    result: 'ok',
    note: 'Deployed build 2026-12-05; latest release 2026-12-20 (24 days).',
    evidence: ['deployed build 2026-12-05 (24 days old)', 'latest release 2026-12-20'],
    checked_at: okAt,
  });
  assert.equal(currentOk.status, 201, currentOk.text);
  assert.equal(currentOk.json.goal.last_result, 'ok');
  assert.equal(currentOk.json.goal.broken_task_id, null);
  assert.equal(currentOk.json.goal.broken_action_item_id, null);
  const currentDetail = await api('GET', `/api/goals/${current.json.goal.id}`);
  assert.equal(currentDetail.json.tasks.length, 0);
  assert.equal(currentDetail.json.action_items.length, 0);
});

test('spec case 2: redeploy model — ok, repo unreachable check error, broken with task and action item', async () => {
  const standing = await makeStanding({
    title: 'Redeploy model',
    condition: 'Redeploy the model when new commits are published.',
    cadence_days: 1,
  });
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  const okAt = iso(-3 * 3600 * 1000);
  const ok = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok',
    note: 'Deployed revision equals head of main.',
    evidence: ['deployed revision abc123 equals head of main abc123'],
    checked_at: okAt,
  });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.goal.last_result, 'ok');
  let detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.json.tasks.length, 0);
  assert.equal(detail.json.action_items.length, 0);

  const unreachableAt = iso(-2 * 3600 * 1000);
  const unreachable = await api('POST', `/api/goals/${id}/check-error`, {
    error: 'Repo unreachable: connection timed out',
    checked_at: unreachableAt,
  });
  assert.equal(unreachable.status, 201, unreachable.text);
  assert.equal(unreachable.json.goal.last_checked_at, okAt, 'last_checked_at unchanged');
  assert.equal(unreachable.json.goal.last_result, 'ok', 'not broken on a check error');
  assert.equal(unreachable.json.goal.last_check_error, 'Repo unreachable: connection timed out');
  assert.equal(unreachable.json.goal.consecutive_check_errors, 1);
  assert.equal(unreachable.json.goal.broken_task_id, null);

  const resetAt = iso(-90 * 60 * 1000);
  const reset = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok',
    evidence: ['deployed revision abc123 equals head of main abc123'],
    checked_at: resetAt,
  });
  assert.equal(reset.status, 201, reset.text);
  assert.equal(reset.json.goal.consecutive_check_errors, 0);

  const brokenAt = iso(-30 * 60 * 1000);
  const broken = await api('POST', `/api/goals/${id}/check`, {
    result: 'broken',
    note: 'New commit on main not yet deployed.',
    evidence: ['head of main def456', 'deployed revision abc123'],
    checked_at: brokenAt,
  });
  assert.equal(broken.status, 201, broken.text);
  assert.equal(broken.json.goal.last_result, 'broken');
  assert.ok(broken.json.goal.broken_task_id);
  assert.ok(broken.json.goal.broken_action_item_id);

  detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.json.tasks.length, 1);
  assert.equal(detail.json.action_items.length, 1);
  assert.equal(detail.json.tasks[0].title, 'Redeploy model');
  assert.equal(detail.json.tasks[0].created_by, 'system:standing-goals');
  assert.equal(detail.json.action_items[0].dedupe_key, `standing:${id}:broken`);
});
