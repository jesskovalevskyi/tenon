// Pull forward mode — security regressions (PF-SEC-01/02/04/05) with SQLite/Firestore parity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { pullForwardRunOut } from '../lib/pull-forward.mjs';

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
