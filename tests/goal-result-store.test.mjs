// Landing v3 Result backend: SQLite + Firestore parity for goal metric bindings and
// metric records, resolver order, workspace delete metrics cleanup, and demo seed stages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { goalOut } from '../lib/core.mjs';
import { resolveGoalResult, resultStaleLevel } from '../lib/result.mjs';
import {
  seedDemoWorkspace, SEED_GOAL_TITLE, STATUS_NOTE_S1, STATUS_NOTE_S4,
} from '../scripts/seed-demo-workspace.mjs';

const T0 = '2026-12-21T10:00:00.000Z';

async function makeStores() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-result-parity-'));
  const sqlite = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  await sqlite.init();
  const fake = new FakeFirestore();
  const firestore = await createFirestoreStore({ client: fake });
  await firestore.init();
  return { tmp, sqlite, firestore };
}

async function closeStores({ tmp, sqlite, firestore }) {
  await sqlite.close();
  await firestore.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

test('SQLite and Firestore store goal binding fields and metric records identically', async () => {
  const ctx = await makeStores();
  try {
    for (const store of [ctx.sqlite, ctx.firestore]) {
      await store.createWorkspace({ id: 'ws_p', name: 'Parity', slug: 'parity', createdBy: 'cli', now: T0 });
    }
    const sqliteWs = ctx.sqlite.forWorkspace('ws_p');
    const fsWs = ctx.firestore.forWorkspace('ws_p');

    for (const ws of [sqliteWs, fsWs]) {
      await ws.createGoal({
        id: 'goal_bound', title: 'Bound', outcome: 'Outcome', status_note: null, next_steps: null,
        state: 'active', owner_agent: 'Jessica', target_date: '2026-12-31',
        metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 2000,
        metric_reached_at: '2026-12-18', actor: 'api', now: T0,
      });
      await ws.putMetricRecord({
        key: 'external_workspaces', value: 2000, computed_at: '2026-12-30T14:55:00Z',
        source: 'demo_seed', demo: true, daily: [{ date: '2026-12-29', value: 1990 }],
        now: T0,
      });
    }

    const sqliteGoal = await sqliteWs.getGoalRow('goal_bound');
    const fsGoal = await fsWs.getGoalRow('goal_bound');
    assert.deepEqual(goalOut(fsGoal), goalOut(sqliteGoal));
    assert.equal(goalOut(sqliteGoal).metric_key, 'external_workspaces');
    assert.equal(goalOut(sqliteGoal).metric_target, 2000);
    assert.equal(goalOut(sqliteGoal).metric_reached_at, '2026-12-18');

    const sqliteResult = await resolveGoalResult(sqliteWs, sqliteGoal, { workspace: { id: 'ws_p', slug: 'parity' } });
    const fsResult = await resolveGoalResult(fsWs, fsGoal, { workspace: { id: 'ws_p', slug: 'parity' } });
    assert.deepEqual(fsResult, sqliteResult);
    assert.equal(sqliteResult.state, 'reached');
    assert.deepEqual(sqliteResult.daily, [{ date: '2026-12-29', value: 1990 }]);

    // Set-once metric_reached_at at the store layer for both adapters.
    for (const ws of [sqliteWs, fsWs]) {
      await ws.patchGoal('goal_bound', {
        set: { metric_reached_at: '2026-12-19' }, actor: 'api', now: T0,
      });
      const row = await ws.getGoalRow('goal_bound');
      assert.equal(row.metric_reached_at, '2026-12-18');
    }

    // Root fallback works for main + external_workspaces only, identically in both stores.
    for (const store of [ctx.sqlite, ctx.firestore]) {
      await store.putRootMetric({
        key: 'external_workspaces',
        data: { count: 1500, computed_at: '2026-12-30T14:55:00Z', source: 'refresh_job', demo: false },
      });
      await store.putRootMetricDaily({ key: 'external_workspaces', date: '2026-12-29', data: { count: 1400 } });
      await store.putRootMetricDaily({ key: 'external_workspaces', date: '2026-12-30', data: { count: 1500 } });
      await store.createWorkspace({ id: 'ws_m', name: 'Main', slug: 'main', createdBy: 'cli', now: T0 });
    }
    const sqliteMain = ctx.sqlite.forWorkspace('ws_m');
    const fsMain = ctx.firestore.forWorkspace('ws_m');
    for (const ws of [sqliteMain, fsMain]) {
      await ws.createGoal({
        id: 'goal_root', title: 'Root', outcome: 'Outcome', status_note: null, next_steps: null,
        state: 'active', owner_agent: null, target_date: null,
        metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 2000,
        actor: 'api', now: T0,
      });
    }
    const sqliteMainResult = await resolveGoalResult(
      sqliteMain, await sqliteMain.getGoalRow('goal_root'), { workspace: { id: 'ws_m', slug: 'main' } },
    );
    const fsMainResult = await resolveGoalResult(
      fsMain, await fsMain.getGoalRow('goal_root'), { workspace: { id: 'ws_m', slug: 'main' } },
    );
    assert.deepEqual(fsMainResult, sqliteMainResult);
    assert.equal(sqliteMainResult.value, 1500);
    assert.equal(sqliteMainResult.state, 'below_target');
    assert.deepEqual(sqliteMainResult.daily, [
      { date: '2026-12-29', value: 1400 },
      { date: '2026-12-30', value: 1500 },
    ]);

    // Non-main workspaces never read the root metric.
    for (const ws of [sqliteWs, fsWs]) {
      const goal = await ws.getGoalRow('goal_bound');
      await ws.deleteMetricRecord('external_workspaces');
      const result = await resolveGoalResult(ws, goal, { workspace: { id: 'ws_p', slug: 'parity' } });
      assert.equal(result, null);
    }
  } finally {
    await closeStores(ctx);
  }
});

test('workspace deletion removes workspace metrics in SQLite and Firestore', async () => {
  const ctx = await makeStores();
  try {
    for (const store of [ctx.sqlite, ctx.firestore]) {
      await store.createWorkspace({ id: 'ws_del', name: 'Delete', slug: 'del', createdBy: 'cli', now: T0 });
      const ws = store.forWorkspace('ws_del');
      await ws.putMetricRecord({
        key: 'external_workspaces', value: 2000, computed_at: '2026-12-30T14:55:00Z',
        source: 'demo_seed', demo: true, now: T0,
      });
    }
    const sqliteDry = await ctx.sqlite.deleteWorkspace('ws_del', { dryRun: true });
    const fsDry = await ctx.firestore.deleteWorkspace('ws_del', { dryRun: true });
    assert.equal(sqliteDry.deleted.metrics, 1);
    assert.equal(fsDry.deleted.metrics, 1);

    const sqliteDel = await ctx.sqlite.deleteWorkspace('ws_del', { now: T0 });
    const fsDel = await ctx.firestore.deleteWorkspace('ws_del', { now: T0 });
    assert.equal(sqliteDel.deleted.metrics, 1);
    assert.equal(fsDel.deleted.metrics, 1);
    assert.equal(sqliteDel.remaining, 0);
    assert.equal(fsDel.remaining, 0);
    assert.equal(await ctx.sqlite.forWorkspace('ws_del').getMetricRecord('external_workspaces'), null);
    assert.equal(await ctx.firestore.forWorkspace('ws_del').getMetricRecord('external_workspaces'), null);
  } finally {
    await closeStores(ctx);
  }
});

test('seedDemoWorkspace follows capture stages, is idempotent, resets, and guards non-demo', async () => {
  const ctx = await makeStores();
  try {
    for (const store of [ctx.sqlite, ctx.firestore]) {
      await store.createWorkspace({ id: 'ws_demo', name: 'Demo', slug: 'demo', createdBy: 'cli', now: T0 });
      await store.createWorkspace({ id: 'ws_main', name: 'Main', slug: 'main', createdBy: 'cli', now: T0 });
      await store.createWorkspace({ id: 'ws_other', name: 'Other', slug: 'other', createdBy: 'cli', now: T0 });
    }

    for (const store of [ctx.sqlite, ctx.firestore]) {
      // Guard rails: non-demo and main are refused and untouched.
      await assert.rejects(
        () => seedDemoWorkspace({ store, workspaceRef: 'main', stage: 's4' }),
        /refusing to seed/,
      );
      await assert.rejects(
        () => seedDemoWorkspace({ store, workspaceRef: 'other', stage: 's4' }),
        /refusing to seed/,
      );
      const otherWs = store.forWorkspace('ws_other');
      assert.equal((await otherWs.listGoals()).filter((g) => !g.is_misc).length, 0);
      const mainWs = store.forWorkspace('ws_main');
      assert.equal((await mainWs.listGoals()).filter((g) => !g.is_misc).length, 0);

      // s1: goal active, 18 scheduled tasks, no decision, no metric record.
      const s1 = await seedDemoWorkspace({ store, workspaceRef: 'demo', stage: 's1' });
      const ws = store.forWorkspace('ws_demo');
      let goal = await ws.getGoalRow(s1.goal_id);
      assert.equal(goal.title, SEED_GOAL_TITLE);
      assert.equal(goal.state, 'active');
      assert.equal(goal.status_note, STATUS_NOTE_S1);
      assert.equal(goal.metric_key, 'external_workspaces');
      assert.equal(goal.metric_label, 'customers');
      assert.equal(goal.metric_target, 2000);
      assert.equal(goal.metric_reached_at, null);
      let tasks = await ws.listTasksByGoal(goal.id);
      assert.equal(tasks.length, 18);
      assert.equal(tasks.every((t) => t.state === 'scheduled'), true);
      assert.equal((await ws.listActionItemsByGoal(goal.id)).length, 0);
      assert.equal(await ws.getMetricRecord('external_workspaces'), null);
      assert.equal(await store.getRootMetric('external_workspaces'), null);

      // s2: 16 done, decision not yet created.
      const s2 = await seedDemoWorkspace({ store, workspaceRef: 'demo', stage: 's2' });
      assert.equal(s2.goal_id, s1.goal_id);
      tasks = await ws.listTasksByGoal(goal.id);
      assert.equal(tasks.filter((t) => t.state === 'done').length, 16);
      assert.equal((await ws.listActionItemsByGoal(goal.id)).length, 0);

      // s3: decision open, task 17 blocked_on_owner.
      const s3 = await seedDemoWorkspace({ store, workspaceRef: 'demo', stage: 's3' });
      assert.equal(s3.goal_id, s1.goal_id);
      tasks = await ws.listTasksByGoal(goal.id);
      assert.equal(tasks.filter((t) => t.state === 'done').length, 16);
      const task17 = tasks.find((t) => t.title === 'Choose launch channels');
      assert.equal(task17.state, 'blocked_on_owner');
      const items = await ws.listActionItemsByGoal(goal.id);
      assert.equal(items.length, 1);
      assert.equal(items[0].status, 'open');
      assert.equal(items[0].headline, 'Approve the launch channel mix');
      assert.equal(items[0].kind, 'decision');
      assert.equal(items[0].dedupe_key, 'demo-launch-channel-mix');
      assert.equal(items[0].source, 'pm-demo-seed');

      // s4: decision answered, all 18 done, goal done, demo metric record written.
      const s4 = await seedDemoWorkspace({ store, workspaceRef: 'demo', stage: 's4' });
      assert.equal(s4.goal_id, s1.goal_id);
      goal = await ws.getGoalRow(goal.id);
      assert.equal(goal.state, 'done');
      assert.equal(goal.status_note, STATUS_NOTE_S4);
      assert.equal(goal.metric_reached_at, '2026-12-18');
      tasks = await ws.listTasksByGoal(goal.id);
      assert.equal(tasks.length, 18);
      assert.equal(tasks.every((t) => t.state === 'done'), true);
      const answered = await ws.listActionItemsByGoal(goal.id);
      assert.equal(answered.length, 1);
      assert.equal(answered[0].status, 'answered');
      assert.equal(answered[0].answer_option, 'reddit_warm');
      assert.equal(answered[0].answer_note, 'Approved.');
      assert.equal(answered[0].answered_by, 'Slava');
      assert.equal(answered[0].answered_at, '2026-12-17T14:10:00Z');
      const metric = await ws.getMetricRecord('external_workspaces');
      assert.equal(metric.value, 2000);
      assert.equal(metric.computed_at, '2026-12-30T14:55:00Z');
      assert.equal(metric.source, 'demo_seed');
      assert.equal(metric.demo, true);
      assert.equal(metric.daily, null);
      // Historical completion timestamps.
      const completed = tasks.map((t) => [t.title, t.completed_at]);
      assert.equal(completed.find(([t]) => t === 'Publish the pricing page')[1], '2026-12-08T09:10:00Z');
      assert.equal(completed.find(([t]) => t === 'Choose launch channels')[1], '2026-12-17T14:20:00Z');
      assert.equal(completed.find(([t]) => t === 'Verify the 2,000-customer count')[1], '2026-12-18T11:05:00Z');
      // Never writes root metrics.
      assert.equal(await store.getRootMetric('external_workspaces'), null);
      assert.deepEqual(await store.listRootMetricDaily('external_workspaces'), []);

      // Idempotent rerun at s4.
      await seedDemoWorkspace({ store, workspaceRef: 'demo', stage: 's4' });
      assert.equal((await ws.listGoals()).filter((g) => !g.is_misc).length, 1);
      assert.equal((await ws.listTasksByGoal(goal.id)).length, 18);
      assert.equal((await ws.listActionItemsByGoal(goal.id)).length, 1);

      // Reset back to s1: metric record removed, goal active, tasks scheduled.
      await seedDemoWorkspace({ store, workspaceRef: 'demo', stage: 's1', reset: true });
      const goalsAfterReset = (await ws.listGoals()).filter((g) => !g.is_misc);
      assert.equal(goalsAfterReset.length, 1);
      const resetGoal = await ws.getGoalRow(goalsAfterReset[0].id);
      assert.equal(resetGoal.state, 'active');
      assert.equal(resetGoal.metric_reached_at, null);
      assert.equal(await ws.getMetricRecord('external_workspaces'), null);
      const resetTasks = await ws.listTasksByGoal(resetGoal.id);
      assert.equal(resetTasks.length, 18);
      assert.equal(resetTasks.every((t) => t.state === 'scheduled'), true);
      assert.equal((await ws.listActionItemsByGoal(resetGoal.id)).length, 0);
    }
  } finally {
    await closeStores(ctx);
  }
});

test('resultStaleLevel classifies 2h, 24h, invalid and fresh timestamps', () => {
  const now = Date.parse('2026-12-31T12:00:00Z');
  assert.equal(resultStaleLevel('2026-12-31T11:30:00Z', now), null);
  assert.equal(resultStaleLevel('2026-12-31T09:00:00Z', now), '2h');
  assert.equal(resultStaleLevel('2026-12-30T11:00:00Z', now), '24h');
  assert.equal(resultStaleLevel(null, now), '24h');
  assert.equal(resultStaleLevel('not-a-date', now), '24h');
});
