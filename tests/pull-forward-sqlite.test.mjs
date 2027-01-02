// Pull forward mode — local (SQLite, auth-off) API end-to-end tests.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pull-forward-sqlite-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_TEST_HOOKS = '1';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}

async function api(method, pathname, body, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

const future = (days = 3) => new Date(Date.now() + days * 86400_000).toISOString();

async function makeGoal(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Goal'), outcome: 'Outcome', target_date: '2027-01-20', ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.goal;
}

async function makeTask(extra = {}) {
  const r = await api('POST', '/api/tasks', {
    title: uniq('Task'), next_check_at: future(3), owner_agent: 'dev-agent', ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.task;
}

test('Pull forward mode: switch, locked objects, report-only and auto scan, caps, pickup, veto, metrics', async () => {
  // No agent yet: switch cannot be enabled.
  const noAgent = await api('POST', '/api/workspace/pull-forward/enable', {});
  assert.equal(noAgent.status, 409, noAgent.text);
  assert.equal(noAgent.json.code, 'no_active_agent');

  const goal = await makeGoal();
  const eligible = await makeTask({ title: 'Eligible work', goal_id: goal.id, needs_by: '2027-01-10', owner_agent: 'dev-agent' });

  const status0 = await api('GET', '/api/workspace/pull-forward');
  assert.equal(status0.status, 200);
  assert.equal(status0.json.enabled, false);
  assert.equal(status0.json.active_agent_count, 1);
  assert.equal(status0.json.can_enable, true);
  assert.equal(status0.json.mode_goal, null);

  // Enable creates a locked mode goal + locked standing task + mode_enabled event.
  const enabled = await api('POST', '/api/workspace/pull-forward/enable', {});
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.json.enabled, true);
  assert.equal(enabled.json.idempotent, false);
  assert.equal(enabled.json.mode_goal.kind, 'mode');
  assert.equal(enabled.json.mode_goal.system_key, 'pull_forward');
  assert.equal(enabled.json.mode_goal.locked, true);
  assert.equal(enabled.json.mode_goal.created_by, 'system:pull-forward');
  assert.equal(enabled.json.mode_goal.state, 'active');
  assert.equal(enabled.json.mode_goal.target_date, null);
  assert.equal(enabled.json.mode_goal.owner_agent, null);
  assert.equal(enabled.json.standing_task.recurring, true);
  assert.equal(enabled.json.standing_task.system_key, 'pull_forward_scan');
  assert.equal(enabled.json.standing_task.locked, true);
  assert.match(enabled.json.standing_task.next_check_at, /T03:00:00\.000Z$/);
  assert.equal(enabled.json.standing_task.needs_by, null);
  const modeGoalId = enabled.json.mode_goal.id;
  const standingId = enabled.json.standing_task.id;

  // Idempotent enable returns the same pair.
  const enabledAgain = await api('POST', '/api/workspace/pull-forward/enable', {});
  assert.equal(enabledAgain.status, 200);
  assert.equal(enabledAgain.json.idempotent, true);
  assert.equal(enabledAgain.json.mode_goal.id, modeGoalId);
  assert.equal(enabledAgain.json.standing_task.id, standingId);

  // Goal events include mode_enabled.
  const modeDetail = await api('GET', `/api/goals/${modeGoalId}`);
  assert.equal(modeDetail.status, 200);
  assert.ok(modeDetail.json.history.some((e) => e.type === 'mode_enabled'));

  // Goal pickers exclude mode goal; normal list includes it first; counts exclude it.
  const picker = await api('GET', '/api/goals?picker=1');
  assert.equal(picker.json.goals.some((g) => g.id === modeGoalId), false);
  const allGoals = await api('GET', '/api/goals');
  assert.equal(allGoals.json.goals[0].id, modeGoalId);
  const health = await api('GET', '/health');
  assert.equal(health.json.counts.goals, 2, 'mode goal excluded from workspace goal totals (Misc + goal)');
  assert.equal(health.json.counts.tasks, 1, 'standing task excluded from workspace task totals');

  // Locked enforcement.
  let r = await api('PATCH', `/api/goals/${modeGoalId}`, { title: 'Tamper' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'mode_goal_locked');
  // Card fields are writable on the active mode goal; structural fields stay locked.
  const cardPatch = await api('PATCH', `/api/goals/${modeGoalId}`, {
    status_note: 'Caps: 15/night + 30/day; high-priority bypass live.',
    next_steps: 'Watch nightly scans and adjust caps from Settings.',
  });
  assert.equal(cardPatch.status, 200, cardPatch.text);
  assert.equal(cardPatch.json.goal.status_note, 'Caps: 15/night + 30/day; high-priority bypass live.');
  assert.equal(cardPatch.json.goal.next_steps, 'Watch nightly scans and adjust caps from Settings.');
  const goalsAfterCard = await api('GET', '/api/goals');
  assert.equal(goalsAfterCard.status, 200);
  const modeCard = goalsAfterCard.json.goals.find((g) => g.id === modeGoalId);
  assert.equal(modeCard.status_note, 'Caps: 15/night + 30/day; high-priority bypass live.');
  assert.equal(modeCard.next_steps, 'Watch nightly scans and adjust caps from Settings.');
  for (const structural of [
    { title: 'Tamper' },
    { outcome: 'Tamper' },
    { state: 'paused' },
    { target_date: '2027-02-01' },
    { kind: 'mode' },
    { locked: false },
  ]) {
    r = await api('PATCH', `/api/goals/${modeGoalId}`, structural);
    assert.equal(r.status, 409, JSON.stringify(structural));
    assert.equal(r.json.code, 'mode_goal_locked');
  }
  r = await api('POST', `/api/goals/${modeGoalId}/transition`, { state: 'paused' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'mode_goal_locked');
  r = await api('POST', '/api/tasks', { title: 'Under mode goal', goal_id: modeGoalId, next_check_at: future() });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'mode_goal_locked');
  r = await api('PATCH', `/api/tasks/${standingId}`, { title: 'Tamper' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'system_task_locked');
  r = await api('POST', `/api/tasks/${standingId}/transition`, { state: 'done', evidence: 'x' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'system_task_locked');

  // Report-only scan records eligible work and moves nothing.
  const roNow = '2026-12-30T03:00:00.000Z';
  const ro = await api('POST', '/api/pull-forward/scan', {
    run_id: 'run-report-only', trigger: 'nightly', now: roNow, mode: 'report_only',
  });
  assert.equal(ro.status, 200, ro.text);
  assert.equal(ro.json.run.mode, 'report_only');
  assert.equal(ro.json.run.moved.length, 0);
  assert.ok(ro.json.run.eligible_count >= 1);
  assert.ok(ro.json.run.eligible.some((e) => e.task_id === eligible.id));
  assert.equal(ro.json.run.late_by_minutes, 0);
  const unchanged = await api('GET', `/api/tasks/${eligible.id}`);
  assert.equal(unchanged.json.task.next_check_at, eligible.next_check_at);
  // Idempotent by run id.
  const roAgain = await api('POST', '/api/pull-forward/scan', {
    run_id: 'run-report-only', trigger: 'nightly', now: roNow, mode: 'report_only',
  });
  assert.equal(roAgain.status, 200);
  assert.equal(roAgain.json.idempotent, true);

  // Standing task advanced to the next 03:00 UTC.
  const afterRo = await api('GET', '/api/workspace/pull-forward');
  assert.equal(afterRo.json.standing_task.next_check_at, '2026-12-31T03:00:00.000Z');

  // Auto scan moves next_check_at to now, leaves needs_by/target_date/state/owner alone.
  const autoNow = '2026-12-31T03:00:00.000Z';
  const auto = await api('POST', '/api/pull-forward/scan', {
    run_id: 'run-auto-1', trigger: 'nightly', now: autoNow,
  });
  assert.equal(auto.status, 200, auto.text);
  assert.equal(auto.json.run.mode, 'auto');
  assert.equal(auto.json.run.moved.length, 1);
  assert.equal(auto.json.run.moved[0].task_id, eligible.id);
  const movedTask = await api('GET', `/api/tasks/${eligible.id}`);
  assert.equal(movedTask.json.task.next_check_at, autoNow);
  assert.equal(movedTask.json.task.needs_by, eligible.needs_by);
  assert.equal(movedTask.json.task.owner_agent, 'dev-agent');
  assert.equal(movedTask.json.task.state, 'scheduled');
  const movedEvent = movedTask.json.history.find((e) => e.type === 'pulled_forward');
  assert.ok(movedEvent, 'pulled_forward task event');
  assert.equal(movedEvent.actor, 'system:pull-forward');
  assert.equal(movedEvent.data.from, eligible.next_check_at);
  assert.equal(movedEvent.data.to, autoNow);
  assert.equal(movedEvent.data.trigger, 'nightly');
  assert.equal(movedEvent.data.run_id, 'run-auto-1');
  assert.equal(movedEvent.data.overdue, false);
  const goalAfter = await api('GET', `/api/goals/${goal.id}`);
  assert.equal(goalAfter.json.goal.target_date, '2027-01-20');

  // Run history + morning brief line.
  const runs = await api('GET', '/api/pull-forward/runs?limit=30');
  assert.equal(runs.status, 200);
  assert.ok(runs.json.runs.length >= 2);
  assert.equal(runs.json.runs[0].run_id, 'run-auto-1');
  const statusAfter = await api('GET', '/api/workspace/pull-forward');
  assert.match(statusAfter.json.brief_line, /^Pull forward: started 1 task early \(Eligible work\)\.$/);

  // Heartbeat pulled_forward count.
  const hb = await api('POST', '/api/heartbeat', {
    tasks_checked: 1, transitions: 0, items_created: 0, pulled_forward: 1, source: 'dev-agent',
  });
  assert.equal(hb.status, 201, hb.text);
  assert.equal(hb.json.heartbeat.pulled_forward, 1);
  const hbGet = await api('GET', '/api/heartbeat');
  assert.equal(hbGet.json.last_heartbeat.pulled_forward, 1);

  // Nightly cap 15 and daily cap 30: seed 40 more eligible tasks, then run scans same day.
  const many = [];
  for (let i = 0; i < 40; i += 1) {
    many.push(await makeTask({ title: `Cap work ${i}`, goal_id: goal.id, next_check_at: '2027-02-01T00:00:00.000Z' }));
  }
  const capNow = '2027-01-02T03:00:00.000Z';
  const scan1 = await api('POST', '/api/pull-forward/scan', { run_id: 'run-cap-1', now: capNow });
  assert.equal(scan1.status, 200, scan1.text);
  assert.equal(scan1.json.run.moved.length, 15);
  assert.ok(scan1.json.run.deferred_cap.length >= 25);
  // The stored brief line follows the latest run and stays short.
  const capStatus = await api('GET', '/api/workspace/pull-forward');
  assert.equal(capStatus.status, 200, capStatus.text);
  const capLine = capStatus.json.brief_line;
  assert.ok(capLine.length <= 160, `brief line length ${capLine.length}`);
  assert.match(capLine, /^Pull forward: started 15 tasks early — .+, \+13 more\.$/);
  const storedAfterScan = store.db.prepare(
    "SELECT pull_forward_brief_line FROM workspaces WHERE id = 'ws_default'"
  ).get();
  assert.equal(storedAfterScan.pull_forward_brief_line, capLine);
  // A stale stored value is recomputed and overwritten on the next status read.
  store.db.prepare(
    "UPDATE workspaces SET pull_forward_brief_line = 'stale long line' WHERE id = 'ws_default'"
  ).run();
  const refreshed = await api('GET', '/api/workspace/pull-forward');
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.equal(refreshed.json.brief_line, capLine);
  const storedAfterRead = store.db.prepare(
    "SELECT pull_forward_brief_line FROM workspaces WHERE id = 'ws_default'"
  ).get();
  assert.equal(storedAfterRead.pull_forward_brief_line, capLine);
  const scan2 = await api('POST', '/api/pull-forward/scan', { run_id: 'run-cap-2', now: capNow });
  assert.equal(scan2.status, 200, scan2.text);
  assert.equal(scan2.json.run.moved.length, 15, 'daily cap reaches 30 total moves');
  const scan3 = await api('POST', '/api/pull-forward/scan', { run_id: 'run-cap-3', now: capNow });
  assert.equal(scan3.status, 200, scan3.text);
  assert.equal(scan3.json.run.moved.length, 0, 'daily cap blocks further moves');
  assert.ok(scan3.json.run.deferred_cap.length >= 10);

  // Idle pickup: own/unowned only, atomic claim, veto, candidate cap.
  const unowned = await makeTask({ title: 'Idle unowned', goal_id: goal.id, next_check_at: '2027-01-04T00:00:00.000Z', owner_agent: null });
  // API-created tasks always get an owner; an unowned row is a legacy shape.
  store.db.prepare('UPDATE tasks SET owner_agent = NULL WHERE id = ?').run(unowned.id);
  const other = await makeTask({ title: 'Other agent', goal_id: goal.id, next_check_at: '2027-01-05T00:00:00.000Z', owner_agent: 'other-agent' });
  const pickNow = '2027-01-03T12:00:00.000Z';
  const pickup = await api('POST', '/api/pull-forward/pickup', { agent: 'dev-agent', run_id: 'checkin-1', now: pickNow });
  assert.equal(pickup.status, 200, pickup.text);
  assert.equal(pickup.json.claimed, true);
  assert.equal(pickup.json.task.id, unowned.id);
  assert.equal(pickup.json.task.owner_agent, 'dev-agent');
  assert.equal(pickup.json.task.next_check_at, pickNow);
  const pickedHistory = await api('GET', `/api/tasks/${unowned.id}`);
  assert.ok(pickedHistory.json.history.some((e) => e.type === 'pulled_forward' && e.data.trigger === 'idle_checkin'));

  // Veto records on the run + task event.
  const veto = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: unowned.id, reason: 'needs_input', outcome: 'waiting_on_condition',
    condition: 'needs_input', timeout_at: '2027-01-04T12:00:00.000Z', agent: 'dev-agent',
  });
  assert.equal(veto.status, 200, veto.text);
  assert.equal(veto.json.run.vetoes.length, 1);
  assert.equal(veto.json.veto.reason, 'needs_input');
  const waitingTask = await api('GET', `/api/tasks/${unowned.id}`);
  assert.equal(waitingTask.json.task.state, 'waiting_on_condition');
  assert.equal(waitingTask.json.task.condition, 'needs_input');
  assert.equal(waitingTask.json.task.timeout_at, '2027-01-04T12:00:00.000Z');

  // Next candidate must not be another agent's task.
  const pickup2 = await api('POST', '/api/pull-forward/pickup', { agent: 'dev-agent', run_id: 'checkin-1', now: pickNow });
  assert.equal(pickup2.status, 200, pickup2.text);
  assert.ok(pickup2.json.task, 'second candidate returned after first was vetoed');
  assert.notEqual(pickup2.json.task.id, other.id);

  // Candidate cap: 3 candidates per check-in.
  const veto2 = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: unowned.id, reason: 'still_needs_input', outcome: 'waiting_on_condition',
    condition: 'still_needs_input', timeout_at: '2027-01-04T18:00:00.000Z', agent: 'dev-agent',
  });
  assert.equal(veto2.status, 200);
  const veto3 = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: unowned.id, reason: 'third', outcome: 'blocked_on_slava', agent: 'dev-agent',
  });
  assert.equal(veto3.status, 200);
  const blockedTask = await api('GET', `/api/tasks/${unowned.id}`);
  assert.equal(blockedTask.json.task.state, 'blocked_on_owner');
  assert.equal(blockedTask.json.action_items.length, 1);
  assert.equal(blockedTask.json.action_items[0].status, 'open');
  assert.equal(blockedTask.json.action_items[0].source, 'pull_forward_veto');
  assert.equal(veto3.json.veto.action_item_id, blockedTask.json.action_items[0].id);

  // Third candidate is allowed; each candidate is counted once even after a veto.
  const vetoPicked2 = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: pickup2.json.task.id, reason: 'needs_input', outcome: 'waiting_on_condition',
    condition: 'needs_input', timeout_at: '2027-01-04T18:00:00.000Z', agent: 'dev-agent',
  });
  assert.equal(vetoPicked2.status, 200, vetoPicked2.text);
  const pickup3 = await api('POST', '/api/pull-forward/pickup', { agent: 'dev-agent', run_id: 'checkin-1', now: pickNow });
  assert.equal(pickup3.status, 200, pickup3.text);
  assert.ok(pickup3.json.task, 'third candidate returned');
  assert.notEqual(pickup3.json.task.id, unowned.id);
  assert.notEqual(pickup3.json.task.id, pickup2.json.task.id);
  assert.notEqual(pickup3.json.task.id, other.id);
  const vetoPicked3 = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: pickup3.json.task.id, reason: 'needs_input', outcome: 'waiting_on_condition',
    condition: 'needs_input', timeout_at: '2027-01-04T18:00:00.000Z', agent: 'dev-agent',
  });
  assert.equal(vetoPicked3.status, 200, vetoPicked3.text);

  // Invalid or missing outcome is rejected; waiting_on_condition requires condition + timeout_at.
  const noOutcome = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: unowned.id, reason: 'missing', agent: 'dev-agent',
  });
  assert.equal(noOutcome.status, 400);
  assert.equal(noOutcome.json.code, 'invalid_outcome');
  const badOutcome = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: unowned.id, reason: 'bad', outcome: 'nonsense', agent: 'dev-agent',
  });
  assert.equal(badOutcome.status, 400);
  const noCondition = await api('POST', '/api/pull-forward/veto', {
    run_id: 'checkin-1', task_id: unowned.id, reason: 'bad', outcome: 'waiting_on_condition',
    timeout_at: '2027-01-04T18:00:00.000Z', agent: 'dev-agent',
  });
  assert.equal(noCondition.status, 400);
  assert.equal(noCondition.json.code, 'condition_required');
  const capped = await api('POST', '/api/pull-forward/pickup', { agent: 'dev-agent', run_id: 'checkin-1', now: pickNow });
  assert.equal(capped.status, 409);
  assert.equal(capped.json.code, 'candidate_limit_reached');

  // Invalid scan mode is rejected instead of silently defaulting to auto.
  const badMode = await api('POST', '/api/pull-forward/scan', {
    run_id: 'run-bad-mode', mode: 'report-only', now: '2027-01-03T03:00:00.000Z',
  });
  assert.equal(badMode.status, 400, badMode.text);
  assert.equal(badMode.json.code, 'invalid_mode');

  // Metrics.
  const metrics = await api('GET', '/api/pull-forward/metrics');
  assert.equal(metrics.status, 200, metrics.text);
  assert.ok(metrics.json.moved_total >= 11);
  assert.ok(metrics.json.lead_time_recovered_seconds > 0);
  assert.equal(typeof metrics.json.bounce_rate, 'number');
  assert.equal(typeof metrics.json.repeat_pull_rate, 'number');
  assert.ok(metrics.json.idle_checkins >= 1);

  // Disable: drops standing task and mode goal, retains history, idempotent.
  const disabled = await api('POST', '/api/workspace/pull-forward/disable', {});
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal(disabled.json.enabled, false);
  assert.equal(disabled.json.idempotent, false);
  assert.equal(disabled.json.mode_goal, null);
  assert.equal(disabled.json.standing_task, null);
  const disabledGoal = await api('GET', `/api/goals/${modeGoalId}`);
  assert.equal(disabledGoal.json.goal.state, 'dropped');
  assert.ok(disabledGoal.json.history.some((e) => e.type === 'mode_disabled'));
  const disabledTask = await api('GET', `/api/tasks/${standingId}`);
  assert.equal(disabledTask.json.task.state, 'dropped');
  assert.ok(disabledTask.json.history.some((e) => e.type === 'task_transitioned' && e.data.reason === 'mode_disabled'));
  const disabledAgain = await api('POST', '/api/workspace/pull-forward/disable', {});
  assert.equal(disabledAgain.status, 200);
  assert.equal(disabledAgain.json.idempotent, true);
  const runsAfter = await api('GET', '/api/pull-forward/runs');
  assert.ok(runsAfter.json.runs.length >= 5, 'history retained after disable');

  // Re-enable creates a new goal id; the old one stays archived and read-only.
  const reenabled = await api('POST', '/api/workspace/pull-forward/enable', {});
  assert.equal(reenabled.status, 200, reenabled.text);
  assert.notEqual(reenabled.json.mode_goal.id, modeGoalId);
  const oldPatch = await api('PATCH', `/api/goals/${modeGoalId}`, { title: 'Nope' });
  assert.equal(oldPatch.status, 409);
  assert.equal(oldPatch.json.code, 'mode_goal_locked');
});

test('Pull forward scan errors retry hourly 3 times, escalate once, then resume 03:00', async () => {
  const status0 = await api('GET', '/api/workspace/pull-forward');
  if (!status0.json.enabled) {
    const enabled = await api('POST', '/api/workspace/pull-forward/enable', {});
    assert.equal(enabled.status, 200, enabled.text);
  }
  const status = await api('GET', '/api/workspace/pull-forward');
  const standingId = status.json.standing_task.id;

  const err1 = await api('POST', '/api/pull-forward/scan', {
    run_id: 'err-1', now: '2027-03-01T03:05:00.000Z', simulate_error: 'boom',
  });
  assert.equal(err1.status, 200, err1.text);
  assert.equal(err1.json.run.errors.length, 1);
  assert.equal(err1.json.run.errors[0].attempt, 1);
  assert.equal(err1.json.run.errors[0].escalated, false);
  assert.equal(err1.json.run.errors[0].retry_at, '2027-03-01T04:05:00.000Z');
  let standing = await api('GET', `/api/tasks/${standingId}`);
  assert.equal(standing.json.task.next_check_at, '2027-03-01T04:05:00.000Z');

  const err2 = await api('POST', '/api/pull-forward/scan', {
    run_id: 'err-2', now: '2027-03-01T04:05:00.000Z', simulate_error: 'boom',
  });
  assert.equal(err2.status, 200, err2.text);
  assert.equal(err2.json.run.errors[0].attempt, 2);
  assert.equal(err2.json.run.errors[0].escalated, false);
  assert.equal(err2.json.run.errors[0].retry_at, '2027-03-01T05:05:00.000Z');

  const err3 = await api('POST', '/api/pull-forward/scan', {
    run_id: 'err-3', now: '2027-03-01T05:05:00.000Z', simulate_error: 'boom',
  });
  assert.equal(err3.status, 200, err3.text);
  assert.equal(err3.json.run.errors[0].attempt, 3);
  assert.equal(err3.json.run.errors[0].escalated, true);
  assert.equal(err3.json.run.errors[0].retry_at, '2027-03-02T03:00:00.000Z');
  assert.ok(err3.json.run.errors[0].action_item_id);
  standing = await api('GET', `/api/tasks/${standingId}`);
  assert.equal(standing.json.task.state, 'scheduled');
  assert.equal(standing.json.task.next_check_at, '2027-03-02T03:00:00.000Z');
  const openItems = standing.json.action_items.filter((i) => i.status === 'open');
  assert.equal(openItems.length, 1);
  assert.equal(openItems[0].headline, 'Pull forward scan failed 3 times');
  assert.equal(openItems[0].source, 'pull_forward_scan_error');
  assert.match(openItems[0].question, /boom/);
  const ctx = JSON.parse(openItems[0].context);
  assert.equal(ctx.owner, 'owner');
  assert.equal(ctx.attempts, 3);

  const runs = await api('GET', '/api/pull-forward/runs?limit=100');
  for (const id of ['err-1', 'err-2', 'err-3']) {
    assert.ok(runs.json.runs.some((r) => r.run_id === id), `run ${id} retained`);
  }

  // The streak resets after escalation; a later failure retries again and never duplicates the item.
  const err4 = await api('POST', '/api/pull-forward/scan', {
    run_id: 'err-4', now: '2027-03-02T03:05:00.000Z', simulate_error: 'boom',
  });
  assert.equal(err4.status, 200, err4.text);
  assert.equal(err4.json.run.errors[0].attempt, 1);
  assert.equal(err4.json.run.errors[0].escalated, false);
  const standingAfter = await api('GET', `/api/tasks/${standingId}`);
  assert.equal(standingAfter.json.action_items.filter((i) => i.status === 'open').length, 1);
});
