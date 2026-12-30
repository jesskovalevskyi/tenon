import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import {
  goalOut, taskOut, actionItemOut, goalEventOut, eventOut, heartbeatOut, jsonText,
} from '../lib/core.mjs';

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api',
    ...extra,
  };
}

function itemFields(id, extra = {}) {
  return {
    id, headline: `Headline ${id}`, question: 'Q?', context: null,
    options: JSON.stringify([{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]),
    kind: 'decision', recommendation: null, needs_by: null, if_missed: null, amount: null,
    links: '[]', dedupeKey: `dk_${id}`, queue_task_id: null, source: 'api', actor: 'api',
    now: '2026-12-21T10:00:00.000Z', ...extra,
  };
}

async function buildFixture(ws) {
  const t0 = '2026-12-21T10:00:00.000Z';
  const t1 = '2026-12-21T10:05:00.000Z';
  const t2 = '2026-12-21T10:10:00.000Z';
  await ws.createGoal({ id: 'g1', title: 'Goal 1', outcome: 'Outcome 1', status_note: 'note', next_steps: null, state: 'active', owner_agent: 'agent-a', target_date: '2026-12-31', actor: 'api', now: t0 });
  await ws.createGoal({ id: 'g2', title: 'Goal 2', outcome: 'Outcome 2', status_note: null, next_steps: 'explicit next', context_ref: 'slava/tenon-onboarding', state: 'paused', owner_agent: null, target_date: null, actor: 'api', now: t0 });
  await ws.createTask({ id: 't1', fields: taskFields({ title: 'Task 1', goal_id: 'g1', next_check_at: t0 }), actor: 'api', now: t0 });
  await ws.createTask({ id: 't2', fields: taskFields({ title: 'Task 2', goal_id: 'g1', next_check_at: t0 }), actor: 'api', now: t0 });
  await ws.createTask({ id: 't3', fields: taskFields({ title: 'Task 3', goal_id: 'g2', next_check_at: t0 }), actor: 'api', now: t0 });
  await ws.createActionItem('t1', itemFields('i1', { needs_by: '2026-12-22T10:00:00.000Z', now: t1 }));
  await ws.answerActionItem('i1', { answerText: 'option: a', answerOption: 'a', note: null, answeredBy: 'owner', now: t2, kind: 'decision' });
  await ws.createActionItem('t2', itemFields('i2', { now: t1 }));
  await ws.transitionTask('t3', { target: 'done', actor: 'api', evidence: 'shipped', now: t2 });
}

function sortById(rows) {
  return [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function stripId(row) {
  const { id, ...rest } = row;
  return rest;
}

async function snapshot(ws) {
  const goals = sortById(await ws.listGoals());
  const goalViews = [];
  for (const g of goals) {
    goalViews.push({
      goal: goalOut(g),
      counts: await ws.goalCounts(g.id),
      blocked: await ws.goalBlockedItems(g.id),
      derived_next_steps: await ws.derivedNextSteps(g.id),
    });
  }
  const tasks = sortById((await ws.listTasks({})).map(taskOut));
  const queue = await ws.queueRows({});
  const data = await ws.exportData();
  return {
    goals: goalViews,
    tasks,
    queue,
    export: {
      goals: sortById(data.goals.map(goalOut)),
      tasks: sortById(data.tasks.map(taskOut)),
      action_items: sortById(data.action_items.map(actionItemOut)),
      task_events: data.task_events.map((e) => stripId(eventOut(e))),
      goal_events: data.goal_events.map((e) => stripId(goalEventOut(e))),
      heartbeats: data.heartbeats.map((h) => stripId(heartbeatOut(h))),
    },
  };
}

test('SQLite and Firestore produce identical API payloads for the same fixture', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-parity-'));
  try {
    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    const t0 = '2026-12-21T09:00:00.000Z';
    await sqlite.createWorkspace({ id: 'ws_parity', name: 'Parity', slug: 'parity', now: t0 });
    const sqliteWs = sqlite.forWorkspace('ws_parity');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_parity', name: 'Parity', slug: 'parity', now: t0 });
    const fsWs = firestore.forWorkspace('ws_parity');

    await buildFixture(sqliteWs);
    await buildFixture(fsWs);

    const sqliteSnap = await snapshot(sqliteWs);
    const fsSnap = await snapshot(fsWs);
    assert.deepEqual(fsSnap.goals, sqliteSnap.goals);
    assert.deepEqual(fsSnap.tasks, sqliteSnap.tasks);
    assert.deepEqual(fsSnap.queue, sqliteSnap.queue);
    assert.deepEqual(fsSnap.export.goals, sqliteSnap.export.goals);
    assert.deepEqual(fsSnap.export.tasks, sqliteSnap.export.tasks);
    assert.deepEqual(fsSnap.export.action_items, sqliteSnap.export.action_items);
    assert.deepEqual(fsSnap.export.task_events, sqliteSnap.export.task_events);
    assert.deepEqual(fsSnap.export.goal_events, sqliteSnap.export.goal_events);
    assert.deepEqual(fsSnap.export.heartbeats, sqliteSnap.export.heartbeats);

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite and Firestore round-trip string and object task conditions on every read path', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-condition-parity-'));
  try {
    const t0 = '2026-12-21T09:00:00.000Z';
    const stringCondition = 'Wait for the deploy window to open';
    const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };
    const standingCondition = 'The latest release is never more than one month behind.';

    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_cond', name: 'Cond', slug: 'cond', now: t0 });
    const sqliteWs = sqlite.forWorkspace('ws_cond');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_cond', name: 'Cond', slug: 'cond', now: t0 });
    const fsWs = firestore.forWorkspace('ws_cond');

    for (const ws of [sqliteWs, fsWs]) {
      await ws.createGoal({
        id: 'g_standing', title: 'Standing', outcome: 'Stays true', status_note: null,
        next_steps: null, state: 'active', owner_agent: null, target_date: null,
        kind: 'standing', condition: standingCondition, cadence_days: 7, actor: 'api', now: t0,
      });
      await ws.createTask({
        id: 't_string',
        fields: taskFields({
          title: 'String condition', goal_id: 'g_standing', next_check_at: t0,
          condition: jsonText(stringCondition),
        }),
        actor: 'api', now: t0,
      });
      await ws.createTask({
        id: 't_object',
        fields: taskFields({
          title: 'Object condition', goal_id: 'g_standing', next_check_at: t0,
          condition: jsonText(objectCondition),
        }),
        actor: 'api', now: t0,
      });
    }

    const snap = async (ws) => {
      const stringRow = await ws.getTaskRow('t_string');
      const objectRow = await ws.getTaskRow('t_object');
      const listed = (await ws.listTasks({})).map((r) => taskOut(r));
      const byGoal = (await ws.listTasksByGoal('g_standing', { mode: 'detail' })).map((r) => taskOut(r));
      const goal = await ws.getGoalRow('g_standing');
      const exported = await ws.exportData();
      return {
        rows: {
          string: stringRow.condition,
          object: objectRow.condition,
        },
        get: {
          string: taskOut(stringRow).condition,
          object: taskOut(objectRow).condition,
        },
        list: Object.fromEntries(listed.map((t) => [t.id, t.condition])),
        byGoal: Object.fromEntries(byGoal.map((t) => [t.id, t.condition])),
        goalCondition: goalOut(goal).condition,
        exportConditions: Object.fromEntries(
          exported.tasks.map((r) => [r.id, taskOut(r).condition]),
        ),
      };
    };

    const sqliteSnap = await snap(sqliteWs);
    const fsSnap = await snap(fsWs);
    for (const [label, s] of [['sqlite', sqliteSnap], ['firestore', fsSnap]]) {
      assert.deepEqual(JSON.parse(s.rows.string), stringCondition, `${label} string row`);
      assert.deepEqual(JSON.parse(s.rows.object), objectCondition, `${label} object row`);
      assert.equal(s.get.string, stringCondition, `${label} get string condition`);
      assert.deepEqual(s.get.object, objectCondition, `${label} get object condition`);
      assert.equal(s.list.t_string, stringCondition, `${label} list string condition`);
      assert.deepEqual(s.list.t_object, objectCondition, `${label} list object condition`);
      assert.equal(s.byGoal.t_string, stringCondition, `${label} goal task string condition`);
      assert.deepEqual(s.byGoal.t_object, objectCondition, `${label} goal task object condition`);
      assert.equal(s.goalCondition, standingCondition, `${label} standing goal condition`);
      assert.equal(s.exportConditions.t_string, stringCondition, `${label} export string condition`);
      assert.deepEqual(s.exportConditions.t_object, objectCondition, `${label} export object condition`);
    }
    assert.deepEqual(fsSnap, sqliteSnap);

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite and Firestore round-trip null and empty task conditions and patch transitions on every read path', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-condition-edge-'));
  try {
    const t0 = '2026-12-21T09:00:00.000Z';
    const stringCondition = 'Wait for the deploy window to open';
    const objectCondition = { text: 'Wait for the deploy window', window: '2026-12-31T00:00:00.000Z' };

    const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await sqlite.init();
    await sqlite.createWorkspace({ id: 'ws_edge', name: 'Edge', slug: 'edge', now: t0 });
    const sqliteWs = sqlite.forWorkspace('ws_edge');

    const fake = new FakeFirestore();
    const firestore = await createFirestoreStore({ client: fake });
    await firestore.init();
    await firestore.createWorkspace({ id: 'ws_edge', name: 'Edge', slug: 'edge', now: t0 });
    const fsWs = firestore.forWorkspace('ws_edge');

    for (const ws of [sqliteWs, fsWs]) {
      await ws.createGoal({
        id: 'g_edge', title: 'Edge', outcome: 'Conditions survive', status_note: null,
        next_steps: null, state: 'active', owner_agent: null, target_date: null,
        actor: 'api', now: t0,
      });
      await ws.createTask({
        id: 't_null', fields: taskFields({ title: 'Null condition', goal_id: 'g_edge', condition: null }),
        actor: 'api', now: t0,
      });
      await ws.createTask({
        id: 't_empty', fields: taskFields({ title: 'Empty condition', goal_id: 'g_edge', condition: jsonText('') }),
        actor: 'api', now: t0,
      });
    }

    const snap = async (ws) => {
      const listed = (await ws.listTasks({})).map((r) => taskOut(r));
      const byGoal = (await ws.listTasksByGoal('g_edge', { mode: 'detail' })).map((r) => taskOut(r));
      return {
        getNull: taskOut(await ws.getTaskRow('t_null')).condition,
        getEmpty: taskOut(await ws.getTaskRow('t_empty')).condition,
        list: Object.fromEntries(listed.map((t) => [t.id, t.condition])),
        byGoal: Object.fromEntries(byGoal.map((t) => [t.id, t.condition])),
        goalCondition: goalOut(await ws.getGoalRow('g_edge')).condition,
      };
    };
    const both = async (expected) => {
      const a = await snap(sqliteWs);
      const b = await snap(fsWs);
      assert.deepEqual(b, a, 'Firestore must match SQLite');
      assert.deepEqual(a, expected);
    };

    await both({
      getNull: null,
      getEmpty: '',
      list: { t_null: null, t_empty: '' },
      byGoal: { t_null: null, t_empty: '' },
      goalCondition: null,
    });

    const patch = async (ws, id, condition) => {
      await ws.patchTask(id, {
        set: { condition }, changedCols: ['condition'], actor: 'api', now: t0,
      });
    };

    for (const ws of [sqliteWs, fsWs]) await patch(ws, 't_null', jsonText(stringCondition));
    await both({
      getNull: stringCondition,
      getEmpty: '',
      list: { t_null: stringCondition, t_empty: '' },
      byGoal: { t_null: stringCondition, t_empty: '' },
      goalCondition: null,
    });

    for (const ws of [sqliteWs, fsWs]) await patch(ws, 't_null', jsonText(objectCondition));
    await both({
      getNull: objectCondition,
      getEmpty: '',
      list: { t_null: objectCondition, t_empty: '' },
      byGoal: { t_null: objectCondition, t_empty: '' },
      goalCondition: null,
    });

    for (const ws of [sqliteWs, fsWs]) await patch(ws, 't_null', jsonText(''));
    await both({
      getNull: '',
      getEmpty: '',
      list: { t_null: '', t_empty: '' },
      byGoal: { t_null: '', t_empty: '' },
      goalCondition: null,
    });

    for (const ws of [sqliteWs, fsWs]) await patch(ws, 't_null', null);
    await both({
      getNull: null,
      getEmpty: '',
      list: { t_null: null, t_empty: '' },
      byGoal: { t_null: null, t_empty: '' },
      goalCondition: null,
    });

    for (const ws of [sqliteWs, fsWs]) await patch(ws, 't_empty', jsonText(objectCondition));
    await both({
      getNull: null,
      getEmpty: objectCondition,
      list: { t_null: null, t_empty: objectCondition },
      byGoal: { t_null: null, t_empty: objectCondition },
      goalCondition: null,
    });

    await sqlite.close();
    await firestore.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
