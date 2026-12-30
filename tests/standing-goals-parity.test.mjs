import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { goalOut, goalEventOut } from '../lib/core.mjs';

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
