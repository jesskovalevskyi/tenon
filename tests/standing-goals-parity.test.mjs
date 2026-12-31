import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { goalOut, goalEventOut, taskOut, actionItemOut } from '../lib/core.mjs';

function sortById(rows) {
  return [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function stripId(row) {
  const { id, ...rest } = row;
  return rest;
}

async function buildFixture(ws) {
  const t0 = '2026-12-29T09:00:00.000Z';
  const t1 = '2026-12-29T10:00:00.000Z';
  await ws.createGoal({
    id: 'g_dated',
    title: 'Dated goal',
    outcome: 'Dated outcome',
    status_note: null,
    next_steps: null,
    state: 'active',
    owner_agent: 'agent-a',
    target_date: '2027-01-15',
    actor: 'api',
    now: t0,
  });
  await ws.createGoal({
    id: 'g_standing',
    title: 'Standing goal',
    outcome: 'Invariant',
    status_note: null,
    next_steps: null,
    state: 'active',
    owner_agent: 'agent-a',
    target_date: null,
    kind: 'standing',
    condition: 'Deployed build is never more than one month behind the latest release.',
    cadence_days: 7,
    actor: 'api',
    now: t0,
  });
  await ws.recordGoalCheck({
    goalId: 'g_standing',
    result: 'ok',
    note: 'Checked release list',
    evidence: ['https://example.test/releases', 'build 2026-12-05'],
    checkedAt: t1,
    actor: 'agent-a',
    now: t1,
  });
  await ws.recordGoalCheck({
    goalId: 'g_standing',
    result: 'at_risk',
    note: null,
    evidence: ['build 2026-12-05; release 2026-12-28'],
    checkedAt: '2026-12-30T10:00:00.000Z',
    actor: 'agent-a',
    now: '2026-12-30T10:00:00.000Z',
  });
}

async function snapshot(ws) {
  const goals = sortById(await ws.listGoals());
  const summary = typeof ws.listGoalsSummary === 'function'
    ? sortById(await ws.listGoalsSummary()).map((g) => ({
      id: g.id,
      kind: g.kind,
      condition: g.condition,
      cadence_days: g.cadence_days,
      last_checked_at: g.last_checked_at,
      last_result: g.last_result,
      last_check_note: g.last_check_note,
      target_date: g.target_date,
    }))
    : null;
  const data = await ws.exportData();
  const standingEvents = await ws.listGoalEvents('g_standing', 50);
  return {
    goals: goals.map(goalOut),
    summary,
    standingEvents: standingEvents.map((e) => stripId(goalEventOut(e))),
    export: {
      goals: sortById(data.goals.map(goalOut)),
      goal_events: data.goal_events.map((e) => stripId(goalEventOut(e))),
    },
  };
}

test('SQLite and Firestore parity for standing goals and check history', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-standing-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_standing', name: 'Standing', slug: 'standing', now: '2026-12-29T09:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_standing');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_standing', name: 'Standing', slug: 'standing', now: '2026-12-29T09:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_standing');

    await buildFixture(sqliteWs);
    await buildFixture(fsWs);

    const sqliteSnap = await snapshot(sqliteWs);
    const fsSnap = await snapshot(fsWs);
    assert.deepEqual(fsSnap.goals, sqliteSnap.goals);
    // SQLite has no summary read-model; Firestore's summary must carry the same goal fields.
    assert.deepEqual(fsSnap.summary, sqliteSnap.goals.map((g) => ({
      id: g.id,
      kind: g.kind,
      condition: g.condition,
      cadence_days: g.cadence_days,
      last_checked_at: g.last_checked_at,
      last_result: g.last_result,
      last_check_note: g.last_check_note,
      target_date: g.target_date,
    })));
    assert.deepEqual(fsSnap.standingEvents, sqliteSnap.standingEvents);
    assert.deepEqual(fsSnap.export.goals, sqliteSnap.export.goals);
    assert.deepEqual(fsSnap.export.goal_events, sqliteSnap.export.goal_events);

    const standing = sqliteSnap.goals.find((g) => g.id === 'g_standing');
    assert.equal(standing.kind, 'standing');
    assert.equal(standing.cadence_days, 7);
    assert.equal(standing.condition, 'Deployed build is never more than one month behind the latest release.');
    assert.equal(standing.last_result, 'at_risk');
    assert.equal(standing.last_checked_at, '2026-12-30T10:00:00.000Z');
    assert.equal(standing.last_check_note, null);
    const checks = sqliteSnap.standingEvents.filter((e) => e.type === 'goal_checked');
    assert.equal(checks.length, 2);
    assert.deepEqual(checks[0].data.evidence, ['build 2026-12-05; release 2026-12-28']);
    assert.equal(checks[1].data.note, 'Checked release list');

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite and Firestore parity for broken task/action item and check-error escalation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-standing-m2-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_m2', name: 'M2', slug: 'm2', now: '2026-12-29T09:00:00.000Z' });
    const sqliteWs = sqlite.forWorkspace('ws_m2');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_m2', name: 'M2', slug: 'm2', now: '2026-12-29T09:00:00.000Z' });
    const fsWs = firestore.forWorkspace('ws_m2');

    async function exercise(ws) {
      const t0 = '2026-12-29T09:00:00.000Z';
      await ws.createGoal({
        id: 'g_m2',
        title: 'Redeploy model',
        outcome: 'Deployed model tracks main',
        status_note: null,
        next_steps: null,
        state: 'active',
        owner_agent: 'agent-a',
        target_date: null,
        kind: 'standing',
        condition: 'Redeploy the model when new commits are published.',
        cadence_days: 1,
        actor: 'api',
        now: t0,
      });
      const broken = await ws.recordGoalCheck({
        goalId: 'g_m2',
        result: 'broken',
        note: 'New commit on main not yet deployed.',
        evidence: ['head of main def456', 'deployed revision abc123'],
        checkedAt: '2026-12-29T10:00:00.000Z',
        actor: 'agent-a',
        now: '2026-12-29T10:00:00.000Z',
      });
      await ws.recordGoalCheck({
        goalId: 'g_m2',
        result: 'broken',
        note: 'Still not deployed.',
        evidence: ['head of main ghi789'],
        checkedAt: '2026-12-29T11:00:00.000Z',
        actor: 'agent-a',
        now: '2026-12-29T11:00:00.000Z',
      });
      for (let i = 1; i <= 3; i += 1) {
        await ws.recordGoalCheckError({
          goalId: 'g_m2',
          error: `Repo unreachable ${i}`,
          checkedAt: `2026-12-29T1${i}:30:00.000Z`,
          actor: 'agent-a',
          now: `2026-12-29T1${i}:30:00.000Z`,
        });
      }
      const goal = await ws.getGoalRow('g_m2');
      const tasks = await ws.listTasksByGoal('g_m2', { mode: 'detail' });
      const items = await ws.listActionItemsByGoal('g_m2');
      const goalEvents = await ws.listGoalEvents('g_m2', 50);
      const brokenTask = tasks.find((t) => t.title === 'Redeploy model');
      const taskEvents = await ws.listTaskEvents({ taskId: brokenTask.id, limit: 50 });
      return {
        brokenTaskId: broken.checkRow.data.broken_task_id,
        goal: {
          ...goalOut(goal),
          broken_task_id: Boolean(goalOut(goal).broken_task_id),
          broken_action_item_id: Boolean(goalOut(goal).broken_action_item_id),
        },
        tasks: tasks.map(taskOut).map(({ id, action_item_id, goal_id, ...rest }) => rest),
        items: items.map(actionItemOut).map(({ id, task_id, goal_id, ...rest }) => rest),
        goalEvents: goalEvents.map((e) => {
          const out = goalEventOut(e);
          return {
            type: out.type,
            data: out.data && out.data.broken_task_id !== undefined
              ? { ...out.data, broken_task_id: Boolean(out.data.broken_task_id), broken_action_item_id: Boolean(out.data.broken_action_item_id) }
              : out.data,
          };
        }),
        taskEventTypes: taskEvents.map((e) => e.type).sort(),
      };
    }

    const sqliteOut = await exercise(sqliteWs);
    const fsOut = await exercise(fsWs);
    assert.deepEqual(fsOut.goal, sqliteOut.goal);
    assert.deepEqual(fsOut.tasks, sqliteOut.tasks);
    assert.deepEqual(fsOut.items, sqliteOut.items);
    assert.deepEqual(fsOut.goalEvents, sqliteOut.goalEvents);
    assert.deepEqual(fsOut.taskEventTypes, sqliteOut.taskEventTypes);

    assert.equal(sqliteOut.goal.last_result, 'broken');
    assert.equal(sqliteOut.goal.consecutive_check_errors, 3);
    assert.equal(sqliteOut.goal.last_check_error, 'Repo unreachable 3');
    assert.ok(sqliteOut.goal.broken_task_id);
    assert.ok(sqliteOut.goal.broken_action_item_id);
    assert.equal(sqliteOut.tasks.length, 2, 'one broken task + one check-error task');
    assert.equal(sqliteOut.items.length, 2, 'one broken item + one check-error item');
    assert.ok(sqliteOut.items.some((i) => i.dedupe_key === 'standing:g_m2:broken'));
    assert.ok(sqliteOut.items.some((i) => i.dedupe_key === 'standing:g_m2:check_errors'));
    const brokenTask = sqliteOut.tasks.find((t) => t.title === 'Redeploy model');
    assert.ok(brokenTask);
    assert.equal(brokenTask.created_by, 'system:standing-goals');
    assert.deepEqual(brokenTask.links, ['head of main def456', 'deployed revision abc123', 'head of main ghi789']);

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
