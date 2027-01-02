// Pull forward mode — SQLite/Firestore store parity (in-memory fake Firestore).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { goalOut, taskOut, heartbeatOut } from '../lib/core.mjs';
import { pullForwardRunOut } from '../lib/pull-forward.mjs';

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api',
    ...extra,
  };
}

async function build(ws, now) {
  await ws.createGoal({
    id: 'g_pf', title: 'Dated goal', outcome: 'Outcome', status_note: null,
    next_steps: null, context_ref: null, is_misc: false, state: 'active',
    owner_agent: 'dev-agent', target_date: '2027-01-20', priority: 'medium',
    actor: 'seed', now,
  });
  await ws.createTask({
    id: 't_eligible',
    fields: taskFields({
      title: 'Eligible', goal_id: 'g_pf', owner_agent: 'dev-agent',
      next_check_at: '2027-01-10T00:00:00.000Z', needs_by: '2027-01-08T00:00:00.000Z',
    }),
    actor: 'seed', now,
  });
  await ws.createTask({
    id: 't_unowned',
    fields: taskFields({
      title: 'Unowned', goal_id: 'g_pf', owner_agent: null,
      next_check_at: '2027-01-12T00:00:00.000Z', needs_by: '2027-01-11T00:00:00.000Z',
    }),
    actor: 'seed', now,
  });
  await ws.createTask({
    id: 't_blocked',
    fields: taskFields({
      title: 'Blocked', goal_id: 'g_pf', owner_agent: 'dev-agent',
      state: 'blocked_on_owner', next_check_at: null,
    }),
    actor: 'seed', now,
  });
  await ws.createTask({
    id: 't_due_soon',
    fields: taskFields({
      title: 'Due soon', goal_id: 'g_pf', owner_agent: 'dev-agent',
      next_check_at: '2026-12-30T05:00:00.000Z',
    }),
    actor: 'seed', now,
  });
  await ws.createActionItem('t_blocked', {
    id: 'item_blocked', headline: 'Decide', question: 'Which?', context: null,
    options: '[]', kind: 'info', recommendation: null, needs_by: null, if_missed: null,
    amount: null, links: '[]', dedupeKey: 'dk_blocked', queue_task_id: null,
    source: 'api', actor: 'seed', now,
  });
}

async function runScenario(ws) {
  const t0 = '2026-12-30T02:00:00.000Z';
  await build(ws, t0);
  const before = await ws.pullForwardStatus();
  assert.equal(before.enabled, false);
  assert.equal(before.active_agent_count, 1);
  assert.equal(before.can_enable, true);

  const enabled = await ws.enablePullForward({ now: t0, actor: 'owner' });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.idempotent, false);
  const modeGoalId = enabled.mode_goal.id;
  const standingId = enabled.standing_task.id;
  assert.equal(enabled.mode_goal.kind, 'mode');
  assert.equal(Boolean(enabled.mode_goal.locked), true);
  assert.equal(enabled.mode_goal.created_by, 'system:pull-forward');
  assert.equal(Boolean(enabled.standing_task.recurring), true);
  assert.equal(Boolean(enabled.standing_task.locked), true);
  assert.equal(enabled.standing_task.next_check_at, '2026-12-30T03:00:00.000Z');

  // Counts exclude the mode goal and standing task.
  const counts = await ws.healthCounts();
  assert.equal(counts.goals, 2, 'Misc + g_pf');
  assert.equal(counts.tasks, 4, 'only the four normal tasks');

  // Locked enforcement in the store layer.
  await assert.rejects(
    async () => ws.patchGoal(modeGoalId, { set: { title: 'x' }, actor: 'api', now: t0 }),
    (err) => err.status === 409 && err.code === 'mode_goal_locked'
  );
  // Card fields patch through on the active mode goal; structural fields stay refused.
  const cardPatched = await ws.patchGoal(modeGoalId, {
    set: { status_note: 'Card note', next_steps: 'Card next' }, actor: 'api', now: t0,
  });
  assert.equal(cardPatched.status_note, 'Card note');
  assert.equal(cardPatched.next_steps, 'Card next');
  await assert.rejects(
    async () => ws.patchGoal(modeGoalId, { set: { outcome: 'x' }, actor: 'api', now: t0 }),
    (err) => err.status === 409 && err.code === 'mode_goal_locked'
  );
  await assert.rejects(
    async () => ws.createTask({
      id: 't_bad', fields: taskFields({ title: 'Bad', goal_id: modeGoalId, next_check_at: '2027-02-01T00:00:00.000Z' }),
      actor: 'api', now: t0,
    }),
    (err) => err.status === 409 && err.code === 'mode_goal_locked'
  );
  await assert.rejects(
    async () => ws.patchTask(standingId, { set: { title: 'x' }, changedCols: ['title'], actor: 'api', now: t0 }),
    (err) => err.status === 409 && err.code === 'system_task_locked'
  );
  await assert.rejects(
    async () => ws.transitionTask(standingId, { target: 'dropped', actor: 'api', now: t0 }),
    (err) => err.status === 409 && err.code === 'system_task_locked'
  );

  // Report-only scan.
  const ro = await ws.scanPullForward({
    runId: 'run_ro', trigger: 'nightly', now: '2026-12-30T03:00:00.000Z', mode: 'report_only',
  });
  const roRun = pullForwardRunOut(ro.run);
  assert.equal(ro.idempotent, false);
  assert.equal(roRun.mode, 'report_only');
  assert.equal(roRun.moved.length, 0);
  assert.equal(roRun.eligible_count, 2, 't_eligible and t_unowned');
  assert.ok(roRun.eligible.some((e) => e.task_id === 't_eligible'));
  assert.ok(roRun.skipped.blocked_on_slava >= 1);
  assert.ok(roRun.skipped.due_or_soon >= 1);
  const tStill = await ws.getTaskRow('t_eligible');
  assert.equal(tStill.next_check_at, '2027-01-10T00:00:00.000Z');
  const standingAfterRo = await ws.getTaskRow(standingId);
  assert.equal(standingAfterRo.next_check_at, '2026-12-31T03:00:00.000Z');

  // Auto scan moves next_check_at only.
  const auto = await ws.scanPullForward({
    runId: 'run_auto', trigger: 'nightly', now: '2026-12-31T03:00:00.000Z', mode: 'auto',
  });
  const autoRun = pullForwardRunOut(auto.run);
  assert.equal(autoRun.moved.length, 2);
  assert.ok(autoRun.moved.some((m) => m.task_id === 't_eligible'));
  assert.equal(autoRun.deferred_cap.length, 0);
  const moved = await ws.getTaskRow('t_eligible');
  assert.equal(moved.next_check_at, '2026-12-31T03:00:00.000Z');
  assert.equal(moved.needs_by, '2027-01-08T00:00:00.000Z');
  assert.equal(moved.owner_agent, 'dev-agent');
  const events = await ws.listTaskEvents({ taskId: 't_eligible', type: 'pulled_forward', limit: 10 });
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'system:pull-forward');
  const evData = typeof events[0].data === 'string' ? JSON.parse(events[0].data) : events[0].data;
  assert.equal(evData.run_id, 'run_auto');

  // Idle pickup claims an unowned task atomically.
  await ws.createTask({
    id: 't_pickup',
    fields: taskFields({
      title: 'Pickup unowned', goal_id: 'g_pf', owner_agent: null,
      next_check_at: '2027-02-01T00:00:00.000Z', needs_by: '2027-01-31T00:00:00.000Z',
    }),
    actor: 'seed', now: '2026-12-31T03:00:00.000Z',
  });
  const pickup = await ws.pickupPullForward({
    agent: 'dev-agent', runId: 'checkin_fs', now: '2027-01-01T12:00:00.000Z',
  });
  assert.equal(pickup.task.id, 't_pickup');
  assert.equal(pickup.claimed, true);
  assert.equal(pickup.task.owner_agent, 'dev-agent');
  assert.equal(pickup.task.next_check_at, '2027-01-01T12:00:00.000Z');

  const veto = await ws.vetoPullForward({
    runId: 'checkin_fs', taskId: 't_pickup', reason: 'missing_input',
    outcome: 'waiting_on_condition', condition: { text: 'missing_input' },
    timeoutAt: '2027-01-02T12:00:00.000Z', agent: 'dev-agent', now: '2027-01-01T12:01:00.000Z',
  });
  assert.equal(pullForwardRunOut(veto.run).vetoes.length, 1);
  assert.equal(veto.veto.reason, 'missing_input');
  const taskWaiting = await ws.getTaskRow('t_pickup');
  assert.equal(taskWaiting.state, 'waiting_on_condition');
  assert.equal(taskWaiting.timeout_at, '2027-01-02T12:00:00.000Z');
  const waitingCond = typeof taskWaiting.condition === 'string'
    ? JSON.parse(taskWaiting.condition) : taskWaiting.condition;
  assert.equal(waitingCond.text, 'missing_input');

  const vetoBlocked = await ws.vetoPullForward({
    runId: 'checkin_fs', taskId: 't_pickup', reason: 'needs_decision',
    outcome: 'blocked_on_owner', agent: 'dev-agent', now: '2027-01-01T12:02:00.000Z',
  });
  assert.equal(vetoBlocked.veto.outcome, 'blocked_on_owner');
  const taskBlocked = await ws.getTaskRow('t_pickup');
  assert.equal(taskBlocked.state, 'blocked_on_owner');
  const vetoItems = await ws.listActionItemsByTask('t_pickup');
  assert.equal(vetoItems.length, 1);
  assert.equal(vetoItems[0].source, 'pull_forward_veto');
  assert.equal(vetoBlocked.veto.action_item_id, vetoItems[0].id);
  await assert.rejects(
    async () => ws.vetoPullForward({
      runId: 'checkin_fs', taskId: 't_pickup', reason: 'bad', outcome: 'nonsense',
      agent: 'dev-agent', now: '2027-01-01T12:03:00.000Z',
    }),
    (err) => err.status === 400 && err.code === 'invalid_outcome'
  );

  const metrics = await ws.pullForwardMetrics({ now: '2027-01-02T00:00:00.000Z' });
  assert.ok(metrics.moved_total >= 2);

  const runs = await ws.listPullForwardRuns({ limit: 30 });
  assert.ok(runs.length >= 3);
  assert.equal(pullForwardRunOut(runs[0]).run_id, 'checkin_fs');

  const disabled = await ws.disablePullForward({ now: '2027-01-03T00:00:00.000Z', actor: 'owner' });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.idempotent, false);
  assert.equal(disabled.mode_goal, null);
  const goalRow = await ws.getGoalRow(modeGoalId);
  assert.equal(goalRow.state, 'dropped');
  assert.equal(Boolean(goalRow.locked), true);
  const standingRow = await ws.getTaskRow(standingId);
  assert.equal(standingRow.state, 'dropped');
  const goalEvents = await ws.listGoalEvents(modeGoalId, 50);
  assert.ok(goalEvents.some((e) => e.type === 'mode_enabled'));
  assert.ok(goalEvents.some((e) => e.type === 'mode_disabled'));
  const disabledAgain = await ws.disablePullForward({ now: '2027-01-03T00:01:00.000Z' });
  assert.equal(disabledAgain.idempotent, true);

  return {
    modeGoalId,
    standingId,
    runs: runs.map(pullForwardRunOut).map((r) => ({
      run_id: r.run_id, trigger: r.trigger, mode: r.mode,
      tasks_scanned: r.tasks_scanned, eligible_count: r.eligible_count,
      moved: r.moved.map((m) => ({ task_id: m.task_id, from: m.from, to: m.to, reason: m.reason, overdue: m.overdue })),
      skipped: r.skipped,
      deferred_cap: r.deferred_cap.map((d) => d.task_id),
      late_by_minutes: r.late_by_minutes,
      vetoes: r.vetoes.length,
    })),
    tasks: {
      eligible: taskOut(await ws.getTaskRow('t_eligible')),
      unowned: taskOut(await ws.getTaskRow('t_unowned')),
      standing: taskOut(await ws.getTaskRow(standingId)),
    },
    goal: goalOut(await ws.getGoalRow(modeGoalId)),
  };
}

async function runCapsScenario(ws) {
  const t0 = '2027-04-01T00:00:00.000Z';
  await ws.createTask({
    id: 't_caps_seed',
    fields: taskFields({ title: 'Seed agent', owner_agent: 'dev-agent', next_check_at: null }),
    actor: 'seed', now: t0,
  });
  await ws.enablePullForward({ now: t0, actor: 'owner' });

  // 40 normal candidates so a day can hit both the 15/night and 30/day caps.
  for (let i = 0; i < 40; i += 1) {
    await ws.createTask({
      id: `t_n_${i}`,
      fields: taskFields({
        title: `Normal ${i}`, owner_agent: 'dev-agent',
        next_check_at: `2027-06-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  const day1 = '2027-05-01T03:00:00.000Z';
  const s1 = pullForwardRunOut((await ws.scanPullForward({
    runId: 'caps-1', trigger: 'nightly', now: day1, mode: 'auto',
  })).run);
  assert.equal(s1.moved.length, 15, '15 normal moved with 30/day remaining');
  assert.equal(s1.deferred_cap.length, 25);

  const s2 = pullForwardRunOut((await ws.scanPullForward({
    runId: 'caps-2', trigger: 'nightly', now: day1, mode: 'auto',
  })).run);
  assert.equal(s2.moved.length, 15, 'second nightly scan reaches 30 total moves');

  const s3 = pullForwardRunOut((await ws.scanPullForward({
    runId: 'caps-3', trigger: 'nightly', now: day1, mode: 'auto',
  })).run);
  assert.equal(s3.moved.length, 0, 'daily cap stops normal candidates at 30');
  assert.equal(s3.deferred_cap.length, 10);

  // High priority bypasses a full daily cap (0 remaining on day 1).
  await ws.createTask({
    id: 't_hp_daily',
    fields: taskFields({
      title: 'High priority daily', owner_agent: 'dev-agent', priority: 'high',
      next_check_at: '2027-07-01T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  const s4 = pullForwardRunOut((await ws.scanPullForward({
    runId: 'caps-4', trigger: 'nightly', now: day1, mode: 'auto',
  })).run);
  assert.deepEqual(s4.moved.map((m) => m.task_id), ['t_hp_daily'], 'high priority moves past full daily cap');
  assert.equal(s4.deferred_cap.length, 10, 'normal candidates stay capped');

  // High priority bypasses a full nightly cap (15 normal + 1 high on a fresh day).
  for (let i = 0; i < 10; i += 1) {
    await ws.createTask({
      id: `t_n2_${i}`,
      fields: taskFields({
        title: `Normal extra ${i}`, owner_agent: 'dev-agent',
        next_check_at: `2027-06-${String(i + 15).padStart(2, '0')}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  await ws.createTask({
    id: 't_hp_nightly',
    fields: taskFields({
      title: 'High priority nightly', owner_agent: 'dev-agent', priority: 'high',
      next_check_at: '2027-07-15T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  const day2 = '2027-05-02T03:00:00.000Z';
  const s5 = pullForwardRunOut((await ws.scanPullForward({
    runId: 'caps-5', trigger: 'nightly', now: day2, mode: 'auto',
  })).run);
  assert.equal(s5.moved.length, 16, '15 normal + 1 high priority past nightly cap');
  assert.ok(s5.moved.some((m) => m.task_id === 't_hp_nightly'));
  assert.equal(s5.deferred_cap.length, 5);

  // Idle check-in path keeps cap 1 and the shared 3-candidate budget, with no high-priority bypass.
  for (let i = 0; i < 2; i += 1) {
    await ws.createTask({
      id: `t_idle_hp_${i}`,
      fields: taskFields({
        title: `Idle high ${i}`, owner_agent: null, priority: 'high',
        next_check_at: `2027-08-0${i + 1}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  const day3 = '2027-05-03T12:00:00.000Z';
  const idleScan = pullForwardRunOut((await ws.scanPullForward({
    runId: 'caps-idle-scan', trigger: 'idle_checkin', agent: 'idle-agent', now: day3, mode: 'auto',
  })).run);
  assert.equal(idleScan.moved.length, 1, 'idle check-in stays capped at 1 even for high priority');
  assert.equal(idleScan.deferred_cap.length, 1);

  for (let i = 0; i < 2; i += 1) {
    await ws.createTask({
      id: `t_idle_extra_${i}`,
      fields: taskFields({
        title: `Idle extra ${i}`, owner_agent: null, priority: 'high',
        next_check_at: `2027-08-1${i + 1}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  const pick1 = await ws.pickupPullForward({ agent: 'idle-agent', runId: 'caps-idle-pick-1', now: day3 });
  assert.ok(pick1.task, 'second shared candidate returned');
  const pick1Again = await ws.pickupPullForward({ agent: 'idle-agent', runId: 'caps-idle-pick-1', now: day3 });
  assert.equal(pick1Again.task, null, 'one move per idle check-in');
  await ws.vetoPullForward({
    runId: 'caps-idle-pick-1', taskId: pick1.task.id, reason: 'not now',
    outcome: 'blocked_on_owner', agent: 'idle-agent', now: day3,
  });
  const pick2 = await ws.pickupPullForward({ agent: 'idle-agent', runId: 'caps-idle-pick-2', now: day3 });
  assert.ok(pick2.task, 'third shared candidate returned');
  await assert.rejects(
    () => ws.pickupPullForward({ agent: 'idle-agent', runId: 'caps-idle-pick-3', now: day3 }),
    (err) => err.status === 409 && err.code === 'candidate_limit_reached',
    'shared 3-candidate budget includes the idle scan candidate'
  );

  return {
    day1Moved: [s1.moved.length, s2.moved.length, s3.moved.length],
    highDaily: s4.moved.map((m) => m.task_id),
    day2Moved: s5.moved.length,
    idleScanMoved: idleScan.moved.length,
    idlePickTasks: [pick1.task.id, pick2.task.id],
  };
}

test('SQLite and Firestore pull forward caps and high-priority bypass match', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pf-caps-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_caps', name: 'Caps', slug: 'caps', now: '2027-04-01T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_caps');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_caps', name: 'Caps', slug: 'caps', now: '2027-04-01T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_caps');

    const a = await runCapsScenario(sqliteWs);
    const b = await runCapsScenario(fsWs);
    assert.deepEqual(b, a);
    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite and Firestore pull forward store behavior matches', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pf-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_pf', name: 'PF', slug: 'pf', now: '2026-12-30T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_pf');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_pf', name: 'PF', slug: 'pf', now: '2026-12-30T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_pf');

    const a = await runScenario(sqliteWs);
    const b = await runScenario(fsWs);

    const normalize = (snap) => ({
      runs: snap.runs,
      tasks: {
        eligible: { ...snap.tasks.eligible, id: 'x' },
        unowned: { ...snap.tasks.unowned, id: 'x' },
        standing: { ...snap.tasks.standing, id: 'x', goal_id: 'mode', title: 'Nightly pull-forward scan' },
      },
      goal: {
        ...snap.goal,
        id: 'x',
        title: 'Pull forward mode',
        created_at: 't', updated_at: 't',
      },
    });
    assert.deepEqual(normalize(b), normalize(a));
    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Firestore: mode goal/standing task excluded from summary counts but visible in list', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  const now = '2026-12-30T02:00:00.000Z';
  await store.createWorkspace({ id: 'ws_counts', name: 'Counts', slug: 'counts', now });
  const ws = store.forWorkspace('ws_counts');
  await ws.createTask({
    id: 't_agent', fields: taskFields({ title: 'Agent work', owner_agent: 'dev-agent', next_check_at: '2027-01-10T00:00:00.000Z' }),
    actor: 'seed', now,
  });
  await ws.enablePullForward({ now, actor: 'owner' });
  const summary = await ws.readSummary();
  assert.equal(summary.counts.goals, 1, 'only Misc counted');
  assert.equal(summary.counts.tasks, 1, 'standing task excluded');
  const goals = await ws.listGoalsSummary();
  assert.ok(goals.some((g) => g.kind === 'mode' && g.locked === true));
  const hb = await ws.postHeartbeat({
    ranAt: now, tasks_checked: 1, transitions: 0, items_created: 0,
    pulled_forward: 2, errors: 0, detail: null, note: null, source: 'dev-agent',
  });
  assert.equal(heartbeatOut(hb).pulled_forward, 2);
});

async function runErrorScenario(ws) {
  const t0 = '2027-03-01T02:00:00.000Z';
  await ws.createTask({
    id: 't_agent',
    fields: taskFields({ title: 'Agent work', owner_agent: 'dev-agent', next_check_at: '2027-03-10T00:00:00.000Z' }),
    actor: 'seed', now: t0,
  });
  const enabled = await ws.enablePullForward({ now: t0, actor: 'owner' });
  const standingId = enabled.standing_task.id;

  const e1 = await ws.scanPullForward({
    runId: 'err_1', now: '2027-03-01T03:05:00.000Z', simulateError: 'boom',
  });
  const r1 = pullForwardRunOut(e1.run);
  assert.equal(r1.errors[0].attempt, 1);
  assert.equal(r1.errors[0].escalated, false);
  assert.equal(r1.errors[0].retry_at, '2027-03-01T04:05:00.000Z');
  let standing = await ws.getTaskRow(standingId);
  assert.equal(standing.next_check_at, '2027-03-01T04:05:00.000Z');

  const e2 = await ws.scanPullForward({
    runId: 'err_2', now: '2027-03-01T04:05:00.000Z', simulateError: 'boom',
  });
  const r2 = pullForwardRunOut(e2.run);
  assert.equal(r2.errors[0].attempt, 2);
  assert.equal(r2.errors[0].retry_at, '2027-03-01T05:05:00.000Z');

  const e3 = await ws.scanPullForward({
    runId: 'err_3', now: '2027-03-01T05:05:00.000Z', simulateError: 'boom',
  });
  const r3 = pullForwardRunOut(e3.run);
  assert.equal(r3.errors[0].attempt, 3);
  assert.equal(r3.errors[0].escalated, true);
  assert.equal(r3.errors[0].retry_at, '2027-03-02T03:00:00.000Z');
  assert.ok(r3.errors[0].action_item_id);
  standing = await ws.getTaskRow(standingId);
  assert.equal(standing.state, 'scheduled');
  assert.equal(standing.next_check_at, '2027-03-02T03:00:00.000Z');
  const items = await ws.listActionItemsByTask(standingId);
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'open');
  assert.equal(items[0].headline, 'Pull forward scan failed 3 times');
  assert.equal(items[0].source, 'pull_forward_scan_error');

  const runs = await ws.listPullForwardRuns({ limit: 30 });
  assert.ok(runs.some((r) => r.run_id === 'err_1'));
  assert.ok(runs.some((r) => r.run_id === 'err_2'));
  assert.ok(runs.some((r) => r.run_id === 'err_3'));

  const e4 = await ws.scanPullForward({
    runId: 'err_4', now: '2027-03-02T03:05:00.000Z', simulateError: 'boom',
  });
  assert.equal(pullForwardRunOut(e4.run).errors[0].attempt, 1);
  const itemsAfter = await ws.listActionItemsByTask(standingId);
  assert.equal(itemsAfter.length, 1);

  return {
    runs: runs.map(pullForwardRunOut).map((r) => ({
      run_id: r.run_id, trigger: r.trigger, mode: r.mode,
      errors: r.errors.map((e) => ({
        attempt: e.attempt, escalated: e.escalated, retry_at: e.retry_at,
        has_item: Boolean(e.action_item_id), message: e.message,
      })),
    })),
    standing: { ...taskOut(await ws.getTaskRow(standingId)), id: 'x' },
    items: items.map((i) => ({
      status: i.status, headline: i.headline, source: i.source, dedupe_key: i.dedupe_key,
      context: typeof i.context === 'string' ? JSON.parse(i.context) : i.context,
    })),
  };
}

test('SQLite and Firestore scan error retry/escalation parity', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pf-err-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_err', name: 'Err', slug: 'err', now: '2027-03-01T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_err');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_err', name: 'Err', slug: 'err', now: '2027-03-01T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_err');

    const a = await runErrorScenario(sqliteWs);
    const b = await runErrorScenario(fsWs);
    const normalize = (snap) => ({
      ...snap,
      standing: { ...snap.standing, goal_id: 'mode', action_item_id: 'item' },
      items: snap.items.map((item) => ({
        ...item,
        dedupe_key: item.dedupe_key.replace(/goal_[^:]+/, 'goal_x'),
      })),
    });
    assert.deepEqual(normalize(b), normalize(a));
    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
