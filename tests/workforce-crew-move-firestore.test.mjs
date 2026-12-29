// Workforce M0.5 move on the Firestore adapter (in-memory fake): preserved ids,
// workspace_id rewrite, A docs deleted, tasks stay, audit both, rollback on failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '../lib/core.mjs';
import { setCrewMoveTestHook } from '../lib/workforce-transfer.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { hashOrgData, seedCrewFixture } from './helpers/workforce-crew-fixture.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  await store.createWorkspace({
    id: 'wf_default', name: 'Default', slug: 'default', createdBy: 'test', ownerUserId: 'usr_owner', allowReservedSlug: true,
  });
  await store.createWorkspace({ id: 'ws_fs', name: 'FS', slug: 'fs', createdBy: 'test', ownerUserId: 'usr_owner' });
  await store.createWorkspace({ id: 'ws_fail', name: 'Fail', slug: 'fail', createdBy: 'test', ownerUserId: 'usr_owner' });
  await seedCrewFixture(store.forWorkspace('wf_default'), { quiesced: true });
  await seedCrewFixture(store.forWorkspace('ws_fail_src'), { quiesced: true });
  // Tasks, goals, action items and shared agents stay in A.
  fake.__set('workspaces/wf_default/tasks/t1', { owner_agent: 'ada', title: 'Ada task' });
  fake.__set('workspaces/wf_default/tasks/t2', { owner_agent: 'bob', title: 'Bob task' });
  fake.__set('workspaces/wf_default/goals/g1', { title: 'Goal 1', context_ref: 'ctx_1' });
  fake.__set('workspaces/wf_default/action_items/ai1', { task_id: 't1', headline: 'Q1' });
  fake.__set('shared_agents/sha_ada_1', { owner_workspace_id: 'wf_default', name: 'Ada shared' });
  return { fake, store };
}

function moveArgs(overrides = {}) {
  const key = overrides.key || 'fs-move-key-1';
  return {
    fromWorkspaceId: 'wf_default',
    toWorkspaceId: 'ws_fs',
    actor: 'owner@example.com',
    actorUserId: 'usr_owner',
    actorEmail: 'owner@example.com',
    idempotencyKeyHash: sha256Hex(key),
    digest: sha256Hex(JSON.stringify({ mode: 'move', key })),
    ip: '127.0.0.1',
    requestId: 'req_fs_move',
    now: new Date().toISOString(),
    ...overrides,
  };
}

test('Firestore move: preview counts, then move preserves ids and deletes A', async () => {
  const { fake, store } = await setup();
  const preview = await store.previewCrewMove({
    fromWorkspaceId: 'wf_default',
    toWorkspaceId: 'ws_fs',
    actor: 'owner@example.com',
    now: '2026-12-28T03:00:00.000Z',
  });
  assert.equal(preview.plan.counts.employees, 14);
  assert.equal(preview.plan.counts.teams, 6);
  assert.equal(preview.plan.counts.reporting_edges, 20);
  assert.deepEqual(preview.stayed, {
    tasks: 2, goals: 1, action_items: 1, context_refs: 1, shared_agents: 1,
  });
  assert.equal(preview.dangling_task_refs, 2);
  assert.deepEqual(preview.plan.blockers, []);

  const sourceBefore = await store.readOrgData('wf_default');
  const res = await store.moveCrewAtomic(moveArgs());
  assert.equal(res.mode, 'move');
  assert.equal(res.replayed, false);
  assert.equal(res.counts.employees, 14);

  const target = await store.readOrgData('ws_fs');
  assert.equal(target.org.name, 'Spaces Gate Crew');
  assert.equal(target.org.workspace_id, 'ws_fs');
  assert.equal(target.teams.length, 6);
  assert.equal(target.positions.length, 14);
  assert.equal(target.employees.length, 14);
  assert.equal(target.reporting_edges.length, 20);
  assert.deepEqual(
    target.employees.map((e) => e.id).sort(),
    sourceBefore.employees.map((e) => e.id).sort(),
  );
  for (const e of target.employees) {
    const before = sourceBefore.employees.find((x) => x.id === e.id);
    assert.equal(e.workspace_id, 'ws_fs');
    assert.equal(e.agent_handle, before.agent_handle);
    assert.equal(e.sync_state, 'pending');
    assert.equal(e.instructions, before.instructions);
  }
  assert.equal(target.summary.counts.employees, 14);
  assert.equal(target.summary.counts.teams, 6);
  // Unique claims moved to B, none left in A.
  assert.ok(fake.__get('workspaces/ws_fs/workforce_unique/team_slug:leadership'));
  assert.equal(fake.__get('workspaces/wf_default/workforce_unique/team_slug:leadership'), undefined);

  // A has no Workforce docs; tasks/goals/items stay.
  const sourceAfter = await store.readOrgData('wf_default');
  assert.equal(sourceAfter.org, null);
  assert.equal(sourceAfter.teams.length, 0);
  assert.equal(sourceAfter.positions.length, 0);
  assert.equal(sourceAfter.employees.length, 0);
  assert.equal(sourceAfter.reporting_edges.length, 0);
  assert.equal(fake.__get('workspaces/wf_default/state/workforce_org'), undefined);
  assert.equal(fake.__get('workspaces/wf_default/state/workforce_summary'), undefined);
  assert.ok(fake.__get('workspaces/wf_default/tasks/t1'));
  assert.ok(fake.__get('workspaces/wf_default/goals/g1'));
  assert.ok(fake.__get('workspaces/wf_default/action_items/ai1'));
  assert.ok(fake.__get('shared_agents/sha_ada_1'));

  const auditSource = await store.listAuditEvents('wf_default');
  const auditTarget = await store.listAuditEvents('ws_fs');
  assert.equal(auditSource.length, 1);
  assert.equal(auditTarget.length, 1);
  assert.equal(auditSource[0].action, 'crew.move');
  assert.equal(auditTarget[0].action, 'crew.move');
  assert.equal(auditSource[0].metadata.transfer_id, res.transfer_id);

  const replay = await store.moveCrewAtomic(moveArgs());
  assert.equal(replay.replayed, true);
  assert.equal(replay.transfer_id, res.transfer_id);
  assert.equal((await store.readOrgData('ws_fs')).employees.length, 14);
  assert.equal((await store.listAuditEvents('ws_fs')).length, 1);
});

test('Firestore move: failure after import rolls back B and leaves A intact', async () => {
  const { fake, store } = await setup();
  const before = hashOrgData(await store.readOrgData('wf_default'));
  setCrewMoveTestHook(async (stage) => {
    if (stage === 'after_import') throw new Error('injected firestore move failure');
  });
  try {
    await assert.rejects(
      store.moveCrewAtomic(moveArgs({ toWorkspaceId: 'ws_fail', key: 'fs-fail-key' })),
      /injected firestore move failure/,
    );
  } finally {
    setCrewMoveTestHook(null);
  }
  assert.equal(hashOrgData(await store.readOrgData('wf_default')), before);
  assert.equal((await store.readOrgData('ws_fail')).org, null);
  assert.equal((await store.readOrgData('ws_fail')).employees.length, 0);
  assert.equal((await store.listAuditEvents('wf_default')).length, 0);
  assert.equal((await store.listAuditEvents('ws_fail')).length, 0);
  assert.equal(fake.__get('workspaces/wf_default/workforce_unique/team_slug:leadership')?.team_id, 'team_leadership');
});

test('Firestore move: non-quiesced source is 409 quiesce_violation', async () => {
  const { store } = await setup();
  await seedCrewFixture(store.forWorkspace('wf_default'), { quiesced: false });
  await assert.rejects(
    store.moveCrewAtomic(moveArgs({ key: 'fs-active-key' })),
    (err) => err.code === 'quiesce_violation' && err.details.blockers.length === 13,
  );
  assert.equal((await store.readOrgData('wf_default')).employees.length, 14);
  assert.equal((await store.readOrgData('ws_fs')).org, null);
});

test('Firestore move lock: writes reject 409 move_in_progress until the lock is released', async () => {
  const { store } = await setup();
  const wf = store.forWorkspace('wf_default');
  const lock = await store.acquireMoveLock({ workspaceId: 'wf_default', actor: 'owner@example.com' });
  assert.ok(lock.lock_id);
  assert.ok(await store.getMoveLock('wf_default'));

  await assert.rejects(
    () => wf.createEmployee({ display_name: 'Late', team_id: 'team_leadership' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  await assert.rejects(
    () => wf.updateEmployee('emp_01', { title: 'Changed during move' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  await assert.rejects(
    () => wf.terminateEmployee('emp_01', { reason: 'lock test' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  await assert.rejects(
    () => wf.applySyncReport({ report_id: 'rep_lock_test', employees: [] }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );
  await assert.rejects(
    () => store.acquireMoveLock({ workspaceId: 'wf_default' }),
    (err) => err.status === 409 && err.code === 'move_in_progress',
  );

  await store.releaseMoveLock({ workspaceId: 'wf_default', lockId: lock.lock_id });
  assert.equal(await store.getMoveLock('wf_default'), null);
  const created = await wf.createEmployee({ display_name: 'Late', team_id: 'team_leadership' });
  assert.equal(created.display_name, 'Late');
});

test('Firestore move lock: a concurrent employee insert during the transfer is rejected 409', async () => {
  const { store } = await setup();
  let raceError = null;
  setCrewMoveTestHook(async (stage) => {
    if (stage !== 'after_import') return;
    raceError = await store.forWorkspace('wf_default').createEmployee({
      display_name: 'Racer', team_id: 'team_leadership',
    }).then(() => null, (err) => err);
  });
  try {
    const res = await store.moveCrewAtomic(moveArgs({ key: 'lock-race-key' }));
    assert.equal(res.mode, 'move');
    assert.ok(raceError, 'hook must have attempted a concurrent insert');
    assert.equal(raceError.status, 409);
    assert.equal(raceError.code, 'move_in_progress');
  } finally {
    setCrewMoveTestHook(null);
  }
  assert.equal(await store.getMoveLock('wf_default'), null);
  const source = await store.readOrgData('wf_default');
  assert.equal(source.org, null);
  assert.equal(source.employees.length, 0);
  assert.equal((await store.readOrgData('ws_fs')).employees.length, 14);
});

test('Firestore: recordCrewMoveFailure writes outcome=error rows in both workspaces', async () => {
  const { store } = await setup();
  setCrewMoveTestHook(async (stage) => {
    if (stage === 'after_import') throw new Error('injected firestore move failure');
  });
  try {
    await assert.rejects(
      store.moveCrewAtomic(moveArgs({ toWorkspaceId: 'ws_fail', key: 'fs-fail-audit-key' })),
      /injected firestore move failure/,
    );
  } finally {
    setCrewMoveTestHook(null);
  }
  assert.equal(await store.getMoveLock('wf_default'), null);
  assert.equal((await store.listAuditEvents('wf_default')).length, 0);
  const written = await store.recordCrewMoveFailure({
    fromWorkspaceId: 'wf_default',
    toWorkspaceId: 'ws_fail',
    actorEmail: 'owner@example.com',
    errorCode: 'move_failed',
    errorStatus: 500,
    now: new Date().toISOString(),
  });
  assert.equal(written.written.length, 2);
  const a = await store.listAuditEvents('wf_default');
  const b = await store.listAuditEvents('ws_fail');
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.equal(a[0].action, 'crew.move');
  assert.equal(a[0].outcome, 'error');
  assert.equal(a[0].metadata.error_code, 'move_failed');
  assert.equal(a[0].target, 'ws_fail');
  assert.equal(b[0].outcome, 'error');
  assert.equal(b[0].target, 'wf_default');
});
