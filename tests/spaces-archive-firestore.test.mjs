// Spaces M0.4 Firestore parity: archive/restore transactions, invite revocation,
// archived list filtering, audit rows and service-usage reads from the shared
// tree (state/summary, state/workforce_summary, goals/employees context_ref).
// Uses the in-memory Firestore fake; never touches live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreSpacesStore } from '../lib/spaces-store-firestore.mjs';
import { sha256Hex } from '../lib/core.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = createFirestoreSpacesStore({ client: fake });
  await store.init();
  const owner = await store.upsertUser({ googleSub: 'fs_arch_owner', email: 'owner@example.com', name: 'Owner' });
  const admin = await store.upsertUser({ googleSub: 'fs_arch_admin', email: 'admin@example.com', name: 'Admin' });
  await store.createWorkspace({
    id: 'ws_fs', name: 'Firestore', slug: 'fs-archive', actor: owner.email, ownerUserId: owner.id, auditId: 'aud_fs',
  });
  await store.addMember('ws_fs', admin.id, 'admin');
  return { fake, store, owner, admin };
}

test('firestore: archive sets archived_at, revokes pending invites/locks, audits, hides from default list', async () => {
  const { fake, store, owner } = await setup();
  await store.createInvite({
    workspaceId: 'ws_fs', id: 'inv_pending', email: 'pending@example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email,
  });
  await store.createInvite({
    workspaceId: 'ws_fs', id: 'inv_accepted', email: 'accepted@example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email,
  });
  const invitee = await store.upsertUser({ googleSub: 'fs_arch_invitee', email: 'accepted@example.com' });
  await store.claimInvite('ws_fs', 'inv_accepted', { userId: invitee.id, email: 'accepted@example.com' });

  const archived = await store.archiveWorkspace('ws_fs', {
    actor: owner.email, auditId: 'aud_archive',
  });
  assert.ok(archived.workspace.archived_at);
  assert.equal(archived.invites_revoked, 1);
  assert.equal(fake.__get('workspaces/ws_fs').archived_at, archived.workspace.archived_at);
  assert.equal(fake.__get('workspaces/ws_fs/invites/inv_pending').status, 'revoked');
  assert.ok(fake.__get('workspaces/ws_fs/invites/inv_pending').revoked_at);
  assert.equal(fake.__get(`workspaces/ws_fs/invite_locks/${sha256Hex('pending@example.com')}`), undefined);
  assert.equal(fake.__get('workspaces/ws_fs/invites/inv_accepted').status, 'accepted');
  assert.equal(fake.__get('workspaces/ws_fs/audit/aud_archive').action, 'workspace.archive');
  const revokeAudit = fake.__get('workspaces/ws_fs/audit/aud_archive_r0');
  assert.equal(revokeAudit.action, 'invite.revoke');
  assert.equal(revokeAudit.metadata.via, 'archive');

  // Hidden from the default list, visible when requested.
  const hidden = await store.listUserWorkspaces(owner.id);
  assert.equal(hidden.length, 0);
  const included = await store.listUserWorkspaces(owner.id, { includeArchived: true });
  assert.equal(included.length, 1);
  assert.ok(included[0].workspace.archived_at);

  // Archive again is 409; restore clears and is idempotent.
  await assert.rejects(
    () => store.archiveWorkspace('ws_fs', { actor: owner.email }),
    (err) => err.status === 409 && err.code === 'workspace_archived',
  );
  const restored = await store.restoreWorkspace('ws_fs', { actor: owner.email, auditId: 'aud_restore' });
  assert.equal(restored.changed, true);
  assert.equal(restored.workspace.archived_at, null);
  assert.equal(fake.__get('workspaces/ws_fs').archived_at, null);
  assert.equal(fake.__get('workspaces/ws_fs/audit/aud_restore').action, 'workspace.restore');
  const restoredAgain = await store.restoreWorkspace('ws_fs', { actor: owner.email });
  assert.equal(restoredAgain.changed, false);
  const listed = await store.listUserWorkspaces(owner.id);
  assert.equal(listed.length, 1);
  // Revoked invite is not resurrected by restore.
  assert.equal(fake.__get('workspaces/ws_fs/invites/inv_pending').status, 'revoked');
});

test('firestore: service usage reads summary docs and context_ref counts only', async () => {
  const { fake, store } = await setup();
  fake.__set('workspaces/ws_fs/state/summary', {
    workspace_id: 'ws_fs',
    counts: { tasks: 0, goals: 0, open_action_items: 0, queue: 0 },
    updated_at: '2026-12-27T10:00:00.000Z',
    heartbeat: { ran_at: '2026-12-27T10:30:00.000Z' },
  });
  fake.__set('workspaces/ws_fs/state/workforce_summary', {
    workspace_id: 'ws_fs',
    counts: { employees: 14, teams: 6, positions: 14, reporting_edges: 20, draft_employees: 14 },
    updated_at: '2026-12-27T11:00:00.000Z',
  });
  fake.__set('workspaces/ws_fs/goals/g1', {
    title: 'Secret goal', context_ref: 'slava/pack-a', updated_at: '2026-12-27T11:30:00.000Z',
  });
  fake.__set('workspaces/ws_fs/goals/g2', { title: 'No pointer', context_ref: null });
  fake.__set('workspaces/ws_fs/employees/e1', {
    display_name: 'Secret employee', context_ref: 'slava/pack-b', updated_at: '2026-12-27T11:45:00.000Z',
  });
  fake.__set('workspaces/ws_fs/employees/e2', { display_name: 'No pointer', context_ref: '' });
  fake.__set('workspaces/ws_other/goals/go1', { context_ref: 'other/pack' });
  fake.__set('workspaces/ws_other/employees/emp1', { context_ref: 'other/pack' });

  const usage = await store.getServiceUsage('ws_fs');
  assert.equal(usage.tasks.counts.tasks, 0);
  assert.equal(usage.tasks.heartbeat_at, '2026-12-27T10:30:00.000Z');
  assert.equal(usage.workforce.counts.employees, 14);
  assert.equal(usage.workforce.updated_at, '2026-12-27T11:00:00.000Z');
  assert.deepEqual(usage.context4, {
    goals: 1,
    employees: 1,
    total: 2,
    last_activity_at: '2026-12-27T11:45:00.000Z',
  });
});
