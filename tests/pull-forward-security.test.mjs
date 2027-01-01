// Pull forward mode — security regressions (PF-SEC-01/02/04/05/06/07) with SQLite/Firestore parity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import {
  pullForwardRunOut,
  dailyMovesUsed,
  idleCheckinCandidatesUsed,
} from '../lib/pull-forward.mjs';

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api',
    ...extra,
  };
}

async function expectHttpError(fn, status, code) {
  try {
    await (typeof fn === 'function' ? fn() : fn);
  } catch (err) {
    assert.equal(err.status, status, `expected ${status} ${code}, got ${err.status} ${err.code}`);
    if (code) assert.equal(err.code, code);
    return { status: err.status, code: err.code || null };
  }
  assert.fail(`expected ${status} ${code}, but call succeeded`);
}

async function runSecurityScenario(ws) {
  const t0 = '2026-12-30T00:00:00.000Z';
  await ws.createTask({
    id: 't_agent',
    fields: taskFields({
      title: 'Agent work', owner_agent: 'dev-agent',
      next_check_at: '2027-01-10T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  const enabled = await ws.enablePullForward({ now: t0, actor: 'owner' });
  const standingId = enabled.standing_task.id;
  const modeGoalId = enabled.mode_goal.id;

  // PF-SEC-01: public action-item creation on the locked standing task is rejected.
  const createBlocked = await expectHttpError(
    () => ws.createActionItem(standingId, {
      id: 'act_bad', headline: 'Tamper', question: 'Tamper', now: t0,
    }),
    409, 'system_task_locked'
  );

  // Internal service creation is allowed, but answer/drop must not transition the system task.
  const sysItem1 = await ws.createActionItem(standingId, {
    id: 'act_sys_1', headline: 'Scan failed', question: 'Check it',
    options: '[]', links: '[]', source: 'pull_forward_scan_error',
    actor: 'system:pull-forward', now: t0,
  }, {
    allowExistingOpen: true, keepTaskScheduled: true,
    nextCheckAt: '2027-01-11T03:00:00.000Z', allowSystemTask: true,
  });
  assert.equal(sysItem1.action_item.id, 'act_sys_1');
  await ws.answerActionItem('act_sys_1', {
    answerText: 'Handled', answerOption: null, note: null,
    answeredBy: 'owner', now: '2026-12-30T00:05:00.000Z', kind: 'info',
  });
  let standing = await ws.getTaskRow(standingId);
  assert.equal(standing.state, 'scheduled', 'answering does not transition the standing task');
  assert.equal(standing.next_check_at, '2027-01-11T03:00:00.000Z');

  const sysItem2 = await ws.createActionItem(standingId, {
    id: 'act_sys_2', headline: 'Scan failed again', question: 'Check it again',
    options: '[]', links: '[]', source: 'pull_forward_scan_error',
    actor: 'system:pull-forward', now: '2026-12-30T00:06:00.000Z',
  }, {
    allowExistingOpen: true, keepTaskScheduled: true,
    nextCheckAt: '2027-01-11T03:00:00.000Z', allowSystemTask: true,
  });
  assert.equal(sysItem2.action_item.id, 'act_sys_2');
  await ws.dropActionItem('act_sys_2', {
    reason: 'no longer needed', actor: 'owner', now: '2026-12-30T00:07:00.000Z',
  });
  standing = await ws.getTaskRow(standingId);
  assert.equal(standing.state, 'scheduled', 'dropping an item does not drop the standing task');

  // PF-SEC-02: idle pickup run validation and veto authorization.
  await ws.createTask({
    id: 't_pick',
    fields: taskFields({
      title: 'Pickup unowned', owner_agent: null,
      next_check_at: '2027-01-05T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  const pickup = await ws.pickupPullForward({
    agent: 'dev-agent', runId: 'checkin_sec', now: '2027-01-01T12:00:00.000Z',
  });
  assert.equal(pickup.task.id, 't_pick');

  const wrongAgent = await expectHttpError(() => ws.vetoPullForward({
    runId: 'checkin_sec', taskId: 't_pick', reason: 'x', outcome: 'blocked_on_owner',
    agent: 'other-agent', now: '2027-01-01T12:01:00.000Z',
  }), 409, 'run_agent_mismatch');

  await ws.createTask({
    id: 't_not_moved',
    fields: taskFields({
      title: 'Not in run', owner_agent: 'dev-agent',
      next_check_at: '2027-01-09T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  const notInRun = await expectHttpError(() => ws.vetoPullForward({
    runId: 'checkin_sec', taskId: 't_not_moved', reason: 'x', outcome: 'blocked_on_owner',
    agent: 'dev-agent', now: '2027-01-01T12:01:00.000Z',
  }), 409, 'task_not_in_run');

  const nightly = await ws.scanPullForward({
    runId: 'nightly_sec', trigger: 'nightly', now: '2027-01-01T03:00:00.000Z',
  });
  assert.equal(pullForwardRunOut(nightly.run).trigger, 'nightly');
  const vetoNightly = await expectHttpError(() => ws.vetoPullForward({
    runId: 'nightly_sec', taskId: 't_not_moved', reason: 'x', outcome: 'blocked_on_owner',
    agent: 'dev-agent', now: '2027-01-01T12:01:00.000Z',
  }), 409, 'run_not_idle_checkin');
  const pickupNightly = await expectHttpError(() => ws.pickupPullForward({
    agent: 'dev-agent', runId: 'nightly_sec', now: '2027-01-01T12:02:00.000Z',
  }), 409, 'run_not_idle_checkin');

  await ws.disablePullForward({ now: '2027-01-01T13:00:00.000Z', actor: 'owner' });
  const vetoDisabled = await expectHttpError(() => ws.vetoPullForward({
    runId: 'checkin_sec', taskId: 't_pick', reason: 'x', outcome: 'blocked_on_owner',
    agent: 'dev-agent', now: '2027-01-01T13:01:00.000Z',
  }), 409, 'pull_forward_disabled');

  const reenabled = await ws.enablePullForward({ now: '2027-01-01T14:00:00.000Z', actor: 'owner' });
  const newModeGoalId = reenabled.mode_goal.id;
  assert.notEqual(newModeGoalId, modeGoalId);
  const vetoArchived = await expectHttpError(() => ws.vetoPullForward({
    runId: 'checkin_sec', taskId: 't_pick', reason: 'x', outcome: 'blocked_on_owner',
    agent: 'dev-agent', now: '2027-01-01T14:01:00.000Z',
  }), 409, 'run_mode_disabled');

  // PF-SEC-04: six pickups without run_id cannot exceed the 3-candidate cap.
  for (let i = 0; i < 6; i += 1) {
    await ws.createTask({
      id: `t_idle_${i}`,
      fields: taskFields({
        title: `Idle ${i}`, owner_agent: null,
        next_check_at: `2027-02-0${i + 1}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  let idleClaimed = 0;
  let idleCapError = null;
  for (let i = 0; i < 6; i += 1) {
    try {
      const res = await ws.pickupPullForward({
        agent: 'idle-agent', runId: null,
        now: `2027-02-01T12:0${i}:00.000Z`,
      });
      if (res.task) idleClaimed += 1;
    } catch (err) {
      idleCapError = { status: err.status, code: err.code || null };
      break;
    }
  }
  assert.equal(idleClaimed, 3, 'only 3 idle candidates per agent/day');
  assert.deepEqual(idleCapError, { status: 409, code: 'candidate_limit_reached' });

  // PF-SEC-05: an answered escalation item is not reused by the next failure streak.
  const standing2Id = reenabled.standing_task.id;
  const failTimes = [
    '2027-03-01T03:05:00.000Z', '2027-03-01T04:05:00.000Z', '2027-03-01T05:05:00.000Z',
  ];
  for (let i = 0; i < failTimes.length; i += 1) {
    await ws.scanPullForward({
      runId: `sec_err_${i + 1}`, now: failTimes[i], simulateError: 'boom',
    });
  }
  let items = await ws.listActionItemsByTask(standing2Id);
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'open');
  const firstItemId = items[0].id;
  await ws.answerActionItem(firstItemId, {
    answerText: 'Fixed', answerOption: null, note: null,
    answeredBy: 'owner', now: '2027-03-01T06:00:00.000Z', kind: 'info',
  });

  const failTimes2 = [
    '2027-03-01T06:05:00.000Z', '2027-03-01T07:05:00.000Z', '2027-03-01T08:05:00.000Z',
  ];
  for (let i = 0; i < failTimes2.length; i += 1) {
    await ws.scanPullForward({
      runId: `sec_err_b_${i + 1}`, now: failTimes2[i], simulateError: 'boom',
    });
  }
  items = await ws.listActionItemsByTask(standing2Id);
  assert.equal(items.length, 2, 'second streak creates a new escalation item');
  assert.equal(items.filter((i) => i.status === 'open').length, 1);
  const newOpen = items.find((i) => i.status === 'open');
  assert.notEqual(newOpen.id, firstItemId);

  return {
    createBlocked,
    standingStateAfterAnswer: standing.state,
    wrongAgent,
    notInRun,
    vetoNightly,
    pickupNightly,
    vetoDisabled,
    vetoArchived,
    idleClaimed,
    idleCapError,
    escalationItems: items.length,
    escalationOpen: items.filter((i) => i.status === 'open').length,
  };
}

test('SQLite and Firestore pull forward security regressions match', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pf-sec-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_sec', name: 'Sec', slug: 'sec', now: '2026-12-30T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_sec');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_sec', name: 'Sec', slug: 'sec', now: '2026-12-30T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_sec');

    const a = await runSecurityScenario(sqliteWs);
    const b = await runSecurityScenario(fsWs);
    assert.deepEqual(b, a);
    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function runCrossDayScenario(ws) {
  const t0 = '2026-12-30T00:00:00.000Z';
  await ws.createTask({
    id: 't_cd_seed',
    fields: taskFields({
      title: 'Seed agent', owner_agent: 'seed-agent',
      next_check_at: '2028-01-01T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  await ws.enablePullForward({ now: t0, actor: 'owner' });

  // PF-SEC-06: 3-candidate/agent/day cap across UTC days.
  for (let i = 0; i < 8; i += 1) {
    await ws.createTask({
      id: `t_cd_${i}`,
      fields: taskFields({
        title: `Cross day ${i}`, owner_agent: null,
        next_check_at: `2027-01-${String(i + 5).padStart(2, '0')}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  const day1 = '2027-01-01T12:00:00.000Z';
  const day2 = '2027-01-02T12:00:00.000Z';
  let day1Claimed = 0;
  for (let i = 0; i < 3; i += 1) {
    const res = await ws.pickupPullForward({
      agent: 'day-agent', runId: 'cross-day-run', now: day1,
    });
    if (res.task) {
      day1Claimed += 1;
      // One move per check-in: veto the picked candidate so the next pickup in the
      // same run_id may return the next one.
      await ws.vetoPullForward({
        runId: 'cross-day-run', taskId: res.task.id, reason: 'not today',
        outcome: 'blocked_on_owner', agent: 'day-agent', now: day1,
      });
    }
  }
  assert.equal(day1Claimed, 3, 'day 1 claims 3 candidates');
  const day1Over = await expectHttpError(
    () => ws.pickupPullForward({ agent: 'day-agent', runId: 'cross-day-run', now: day1 }),
    409, 'candidate_limit_reached'
  );

  // Day 2 reusing the day-1 run_id is rejected instead of appending to the old run.
  const day2Reuse = await expectHttpError(
    () => ws.pickupPullForward({ agent: 'day-agent', runId: 'cross-day-run', now: day2 }),
    409, 'run_day_mismatch'
  );

  // A fresh day-2 run gets its own 3-candidate budget, and no more.
  let day2Claimed = 0;
  let day2Cap = null;
  for (let i = 0; i < 4; i += 1) {
    try {
      const res = await ws.pickupPullForward({
        agent: 'day-agent', runId: `day2-run-${i}`, now: day2,
      });
      if (res.task) day2Claimed += 1;
    } catch (err) {
      day2Cap = { status: err.status, code: err.code || null };
      break;
    }
  }
  assert.equal(day2Claimed, 3, 'day 2 has its own 3-candidate budget');
  assert.deepEqual(day2Cap, { status: 409, code: 'candidate_limit_reached' });

  // PF-SEC-06: 30-move/day cap across UTC days (multiple agents share the daily cap).
  for (let i = 0; i < 70; i += 1) {
    await ws.createTask({
      id: `t_cap_${i}`,
      fields: taskFields({
        title: `Daily cap ${i}`, owner_agent: null,
        next_check_at: `2027-03-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  const dayA = '2027-02-01T12:00:00.000Z';
  const dayB = '2027-02-02T12:00:00.000Z';
  const agents = [
    'cap-agent-0', 'cap-agent-1', 'cap-agent-2', 'cap-agent-3',
    'cap-agent-4', 'cap-agent-5', 'cap-agent-6', 'cap-agent-7',
    'cap-agent-8', 'cap-agent-9', 'cap-agent-10',
  ];
  let dayAMoved = 0;
  let dayACapHit = false;
  for (const agent of agents) {
    for (let i = 0; i < 3; i += 1) {
      const res = await ws.pickupPullForward({
        agent, runId: `dayA-${agent}-${i}`, now: dayA,
      });
      if (res.task) dayAMoved += 1;
      if (res.cap_hit === 'daily') dayACapHit = true;
    }
  }
  assert.equal(dayAMoved, 30, 'day 1 stops at the 30-move daily cap');
  assert.equal(dayACapHit, true, 'day 1 reports the daily cap');

  const dayBReuse = await expectHttpError(
    () => ws.pickupPullForward({
      agent: 'cap-agent-0', runId: 'dayA-cap-agent-0-0', now: dayB,
    }),
    409, 'run_day_mismatch'
  );

  let dayBMoved = 0;
  let dayBCapHit = false;
  for (const agent of agents) {
    for (let i = 0; i < 3; i += 1) {
      const res = await ws.pickupPullForward({
        agent, runId: `dayB-${agent}-${i}`, now: dayB,
      });
      if (res.task) dayBMoved += 1;
      if (res.cap_hit === 'daily') dayBCapHit = true;
    }
  }
  assert.equal(dayBMoved, 30, 'day 2 stops at its own 30-move daily cap');
  assert.equal(dayBCapHit, true, 'day 2 reports the daily cap');

  return {
    day1Claimed,
    day1Over,
    day2Reuse,
    day2Claimed,
    day2Cap,
    dayAMoved,
    dayACapHit,
    dayBReuse,
    dayBMoved,
    dayBCapHit,
  };
}

test('PF-SEC-06: SQLite and Firestore cross-day run_id caps match', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pf-sec-crossday-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_cd', name: 'Cross Day', slug: 'cd', now: '2026-12-30T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_cd');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_cd', name: 'Cross Day', slug: 'cd', now: '2026-12-30T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_cd');

    const a = await runCrossDayScenario(sqliteWs);
    const b = await runCrossDayScenario(fsWs);
    assert.deepEqual(b, a);
    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PF-SEC-06: cap accounting attributes moved/veto entries to their own UTC day', () => {
  const runs = [
    {
      trigger: 'idle_checkin', agent: 'a',
      started_at: '2027-01-01T23:00:00.000Z',
      moved: [
        { task_id: 't1', at: '2027-01-01T23:00:00.000Z' },
        { task_id: 't2', at: '2027-01-02T00:10:00.000Z' },
      ],
      vetoes: [
        { task_id: 't3', at: '2027-01-02T00:20:00.000Z' },
      ],
    },
    {
      trigger: 'idle_checkin', agent: 'a',
      started_at: '2027-01-02T05:00:00.000Z',
      moved: [{ task_id: 't4' }],
      vetoes: [],
    },
  ];
  assert.equal(dailyMovesUsed(runs, '2027-01-01T23:30:00.000Z'), 1);
  assert.equal(dailyMovesUsed(runs, '2027-01-02T01:00:00.000Z'), 2);
  assert.equal(idleCheckinCandidatesUsed(runs, 'a', '2027-01-01T23:30:00.000Z'), 1);
  assert.equal(idleCheckinCandidatesUsed(runs, 'a', '2027-01-02T01:00:00.000Z'), 3);
});

async function runIdleScanCapScenario(ws) {
  const t0 = '2026-12-30T00:00:00.000Z';
  await ws.createTask({
    id: 't_scan_seed',
    fields: taskFields({
      title: 'Seed agent', owner_agent: 'seed-agent',
      next_check_at: '2028-01-01T00:00:00.000Z',
    }),
    actor: 'seed', now: t0,
  });
  for (let i = 0; i < 6; i += 1) {
    await ws.createTask({
      id: `t_scan_${i}`,
      fields: taskFields({
        title: `Idle scan ${i}`, owner_agent: null,
        next_check_at: `2027-04-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
      }),
      actor: 'seed', now: t0,
    });
  }
  await ws.enablePullForward({ now: t0, actor: 'owner' });

  const day1 = '2027-03-01T12:00:00.000Z';
  const perScan = [];
  for (let i = 0; i < 5; i += 1) {
    const res = await ws.scanPullForward({
      runId: `idle-scan-${i}`, trigger: 'idle_checkin', agent: 'dev-agent', now: day1,
    });
    const run = pullForwardRunOut(res.run);
    perScan.push({
      moved: run.moved.length,
      deferred: run.deferred_cap.length,
    });
  }
  assert.deepEqual(perScan.map((r) => r.moved), [1, 1, 1, 0, 0],
    'repeated idle_checkin scans stop at 3 candidates per agent per day');
  assert.ok(perScan[3].deferred >= 1 && perScan[4].deferred >= 1);

  const runsAfterDay1 = await ws.listPullForwardRuns({ limit: 30 });
  const usedDay1 = idleCheckinCandidatesUsed(runsAfterDay1, 'dev-agent', day1);
  assert.equal(usedDay1, 3, '3 candidates counted for dev-agent on day 1');

  // Another agent has its own 3-candidate budget.
  const other = await ws.scanPullForward({
    runId: 'idle-scan-other', trigger: 'idle_checkin', agent: 'other-agent', now: day1,
  });
  const otherMoved = pullForwardRunOut(other.run).moved.length;
  assert.equal(otherMoved, 1);

  // A new UTC day resets the per-agent budget.
  const day2 = '2027-03-02T12:00:00.000Z';
  const nextDay = await ws.scanPullForward({
    runId: 'idle-scan-day2', trigger: 'idle_checkin', agent: 'dev-agent', now: day2,
  });
  const nextDayMoved = pullForwardRunOut(nextDay.run).moved.length;
  assert.equal(nextDayMoved, 1);

  return { perScan, usedDay1, otherMoved, nextDayMoved };
}

test('PF-SEC-07: SQLite and Firestore idle_checkin scan candidate cap matches', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pf-sec-idlescan-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_is', name: 'Idle Scan', slug: 'is', now: '2026-12-30T00:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_is');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_is', name: 'Idle Scan', slug: 'is', now: '2026-12-30T00:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_is');

    const a = await runIdleScanCapScenario(sqliteWs);
    const b = await runIdleScanCapScenario(fsWs);
    assert.deepEqual(b, a);
    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
