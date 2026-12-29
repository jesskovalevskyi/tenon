// M0.6 Firestore parity (in-memory fake): Spaces export records, tombstone,
// purging state and completePurge; Workforce purgeWorkspace with shared-agent
// unlist and idempotency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFirestoreSpacesStore } from '../lib/spaces-store-firestore.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import { createSqliteSpacesStore } from '../lib/spaces-store-sqlite.mjs';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';
import { FakeFirestore } from './helpers/fake-firestore.mjs';

test('Spaces Firestore: export record, tombstone survives completePurge, registry removed', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreSpacesStore({ client: fake });
  await store.init();
  const owner = await store.upsertUser({ googleSub: 'sub_fs_owner', email: 'fs-owner@example.com', name: 'Owner' });
  await store.createWorkspace({ id: 'ws_fs', name: 'FS', slug: 'fs', ownerUserId: owner.id });
  await store.addMember('ws_fs', 'usr_other', 'admin');
  await store.createInvite({
    workspaceId: 'ws_fs', id: 'inv_fs', email: 'invitee@example.com', role: 'member',
    invitedBy: owner.email, now: '2026-12-28T00:00:00.000Z',
  });
  await store.renameWorkspace('ws_fs', {
    name: 'FS Renamed', slug: 'fs-new', actor: owner.email, now: '2026-12-28T00:01:00.000Z',
  });
  assert.ok(fake.__get('slugs/fs'), 'old slug redirect row exists');

  const record = await store.createExportRecord('ws_fs', {
    id: 'exp_fs', actorUserId: owner.id, actor: owner.email,
    contentHash: 'hash_fs', counts: { tasks: { tasks: 1 }, workforce: { employees: 2 } },
    now: '2026-12-28T00:02:00.000Z',
  });
  assert.equal(record.id, 'exp_fs');
  const latest = await store.getLatestExportRecord('ws_fs', {
    actorUserId: owner.id, now: '2026-12-28T01:00:00.000Z',
  });
  assert.ok(latest && latest.id === 'exp_fs');

  await store.writeWorkspaceTombstone('ws_fs', {
    action: 'workspace.delete', status: 'purging', purge_id: 'purge_fs',
    actor: owner.email, counts: { tasks: { tasks: 1 } }, started_at: '2026-12-28T00:03:00.000Z',
  });
  await store.markWorkspacePurging('ws_fs', { purgeId: 'purge_fs', actor: owner.email, now: '2026-12-28T00:03:00.000Z' });
  const purging = await store.getWorkspaceById('ws_fs');
  assert.ok(purging.purging_at);

  const result = await store.completePurge('ws_fs', { now: '2026-12-28T00:04:00.000Z' });
  assert.equal(result.workspace_deleted, true);
  assert.equal(result.deleted.members, 2);
  assert.equal(result.deleted.invites, 1);
  assert.equal(result.deleted.slugs, 2, 'current slug + old-slug redirect');
  assert.equal(result.deleted.exports, 1);
  assert.equal(result.deleted.users_updated, 1);

  assert.equal(await store.resolveWorkspace('ws_fs'), null);
  assert.equal(await store.getSlug('fs-new'), null);
  assert.equal(await store.getSlug('fs'), null);
  assert.equal((await store.listMembers('ws_fs')).length, 0);
  assert.equal(fake.__get('workspaces/ws_fs'), undefined);
  assert.equal(fake.__get(`users/${owner.id}`).workspace_ids.includes('ws_fs'), false);
  // Tombstone is top-level and survives.
  const tombstone = await store.getWorkspaceTombstone('ws_fs');
  assert.equal(tombstone.status, 'purging');
  assert.equal(tombstone.purge_id, 'purge_fs');
  assert.ok(fake.__get('workspace_audit/ws_fs'));
});

test('Workforce Firestore: purge deletes tenant data, unlists shared agents, is idempotent', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  await store.createWorkspace({ id: 'ws_wf', name: 'WF', slug: 'wf', createdBy: 'test', ownerUserId: 'usr_owner' });
  fake.__set('workspaces/ws_wf/state/workforce_org', { name: 'Crew' });
  fake.__set('workspaces/ws_wf/state/workforce_summary', { counts: { employees: 1 } });
  fake.__set('workspaces/ws_wf/teams/t1', { id: 't1', name: 'Team' });
  fake.__set('workspaces/ws_wf/employees/e1', { id: 'e1', display_name: 'Ada' });
  fake.__set('workspaces/ws_wf/reporting_edges/edge1', { id: 'edge1' });
  fake.__set('workspaces/ws_wf/workforce_unique/agent_handle%3Aada', { kind: 'agent_handle' });
  fake.__set('workforce_api_keys/k1', { workspace_id: 'ws_wf', label: 'k' });
  fake.__set('public_orgs/pub', { workspace_id: 'ws_wf', published: true });
  fake.__set('shared_agents/sha_wf', { owner_workspace_id: 'ws_wf', name: 'Shared', listed: true });
  fake.__set('shared_agents/sha_other', { owner_workspace_id: 'wf_default', name: 'Other', listed: true });
  fake.__set('workspaces/ws_wf/members/usr_owner', { role: 'owner' });
  fake.__set('wf_sessions/s1', { user_id: 'usr_owner' });
  fake.__set('workforce_oauth_tokens/tok1', { data: { session_id: 's1', kind: 'access' } });
  fake.__set('workforces/ws_wf/audit/a1', { action: 'x' });

  const result = await store.purgeWorkspace('ws_wf', {
    purgeId: 'purge_wf_1', actor: 'owner@example.com', actorEmail: 'owner@example.com',
    now: '2026-12-28T00:00:00.000Z',
  });
  assert.equal(result.ok, true);
  assert.equal(result.already_gone, false);
  assert.equal(result.deleted.org, 1);
  assert.equal(result.deleted.teams, 1);
  assert.equal(result.deleted.employees, 1);
  assert.equal(result.deleted.reporting_edges, 1);
  assert.equal(result.deleted.api_keys, 1);
  assert.equal(result.deleted.public_orgs, 1);
  assert.equal(result.deleted.oauth_tokens, 1);
  assert.equal(result.shared_agents_unlisted, 1);

  assert.equal(fake.__get('workspaces/ws_wf/state/workforce_org'), undefined);
  assert.equal(fake.__get('workspaces/ws_wf/teams/t1'), undefined);
  assert.equal(fake.__get('workspaces/ws_wf/employees/e1'), undefined);
  assert.equal(fake.__get('workspaces/ws_wf/workforce_unique/agent_handle%3Aada'), undefined);
  assert.equal(fake.__get('workforce_api_keys/k1'), undefined);
  assert.equal(fake.__get('public_orgs/pub'), undefined);
  assert.equal(fake.__get('workforce_oauth_tokens/tok1'), undefined);
  const shared = fake.__get('shared_agents/sha_wf');
  assert.ok(shared, 'shared agent kept');
  assert.equal(shared.listed, false);
  assert.equal(shared.unlisted_by_purge_id, 'purge_wf_1');
  assert.equal(fake.__get('shared_agents/sha_other').listed, true);
  assert.ok(fake.__get('workforce_purge_audit/purge_wf_1'));
  // Workspace registry/members are Spaces-owned and stay.
  assert.ok(fake.__get('workspaces/ws_wf'));
  assert.ok(fake.__get('workspaces/ws_wf/members/usr_owner'));

  const second = await store.purgeWorkspace('ws_wf', { purgeId: 'purge_wf_1' });
  assert.equal(second.already_gone, true);
  assert.equal(second.remaining, 0);
  assert.equal(second.shared_agents_unlisted, 0);
});

test('SEC-01: a purge_id reused for a different workspace is a 409 conflict and leaves data intact', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  await store.createWorkspace({ id: 'ws_a', name: 'A', slug: 'a', createdBy: 'test', ownerUserId: 'u1' });
  await store.createWorkspace({ id: 'ws_b', name: 'B', slug: 'b', createdBy: 'test', ownerUserId: 'u2' });
  fake.__set('workspaces/ws_a/employees/e1', { id: 'e1', display_name: 'A1' });
  fake.__set('workspaces/ws_b/employees/e2', { id: 'e2', display_name: 'B1' });

  const first = await store.purgeWorkspace('ws_a', { purgeId: 'shared_purge_id' });
  assert.equal(first.already_gone, false);
  assert.equal(first.deleted.employees, 1);
  assert.equal(fake.__get('workspaces/ws_a/employees/e1'), undefined);

  await assert.rejects(
    () => store.purgeWorkspace('ws_b', { purgeId: 'shared_purge_id' }),
    (err) => err.status === 409 && err.code === 'purge_id_conflict',
  );
  assert.ok(fake.__get('workspaces/ws_b/employees/e2'), 'workspace B data is untouched');
  assert.equal(fake.__get('workforce_purge_audit/shared_purge_id').workspace_id, 'ws_a');
});

test('SEC-06: completePurge handles more than 500 audit rows via batched delete', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreSpacesStore({ client: fake });
  await store.init();
  const owner = await store.upsertUser({ googleSub: 'sub_big', email: 'big@example.com', name: 'Big' });
  await store.createWorkspace({ id: 'ws_big', name: 'Big', slug: 'big', ownerUserId: owner.id });
  await store.addMember('ws_big', 'usr_other', 'admin');
  for (let i = 0; i < 501; i += 1) {
    await store.appendAuditEvent({
      id: `aud_big_${i}`,
      workspaceId: 'ws_big',
      actor: owner.email,
      action: 'task.create',
      target: `task_${i}`,
      now: '2026-12-28T00:00:00.000Z',
    });
  }
  await store.createExportRecord('ws_big', {
    id: 'exp_big', actorUserId: owner.id, actor: owner.email,
    contentHash: 'hash_big', counts: { tasks: { tasks: 1 } },
    now: '2026-12-28T00:01:00.000Z',
  });
  const result = await store.completePurge('ws_big', { now: '2026-12-28T00:02:00.000Z' });
  assert.equal(result.workspace_deleted, true);
  assert.ok(result.deleted.audit_rows >= 501);
  assert.equal(result.deleted.exports, 1);
  assert.equal(result.deleted.members, 2);
  assert.equal(await store.resolveWorkspace('ws_big'), null);
  assert.equal((await store.listAuditEvents('ws_big', { limit: 1000 })).length, 0);
  assert.equal((await store.listExportRecords('ws_big')).length, 0);
  assert.ok(fake.__get('workspace_audit/ws_big') === undefined);
});

test('SEC-03/08: consumeSessionReauth is single-use and claimInvite rejects purging', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreSpacesStore({ client: fake });
  await store.init();
  const owner = await store.upsertUser({ googleSub: 'sub_s', email: 's@example.com', name: 'S' });
  await store.createWorkspace({ id: 'ws_s', name: 'S', slug: 's', ownerUserId: owner.id });
  await store.createInvite({
    workspaceId: 'ws_s', id: 'inv_s', email: 'invitee@example.com', role: 'member',
    invitedBy: owner.email, now: '2026-12-28T00:00:00.000Z',
  });
  await store.markWorkspacePurging('ws_s', { purgeId: 'p1', actor: owner.email, now: '2026-12-28T00:01:00.000Z' });
  await assert.rejects(
    () => store.claimInvite('ws_s', 'inv_s', {
      userId: 'usr_invitee', email: 'invitee@example.com', now: '2026-12-28T00:02:00.000Z',
    }),
    (err) => err.status === 409 && err.code === 'workspace_purging',
  );

  await store.createSession({
    idHash: 'sess_hash', userId: owner.id, csrfToken: 'csrf',
    createdAt: '2026-12-28T00:00:00.000Z', expiresAt: '2026-12-29T00:00:00.000Z',
  });
  await store.markSessionReauth('sess_hash', { now: '2026-12-28T00:03:00.000Z' });
  const first = await store.consumeSessionReauth('sess_hash', { now: '2026-12-28T00:04:00.000Z' });
  assert.ok(first && first.reauth_used_at);
  const second = await store.consumeSessionReauth('sess_hash', { now: '2026-12-28T00:04:01.000Z' });
  assert.equal(second, null);
});

test('SQLite parity: reused purge_id conflicts and claimInvite rejects purging', async () => {
  const spaces = createSqliteSpacesStore({ dbPath: ':memory:' });
  spaces.init();
  const owner = await spaces.upsertUser({ googleSub: 'sub_sq', email: 'sq@example.com', name: 'Sq' });
  await spaces.createWorkspace({ id: 'ws_sq', name: 'Sq', slug: 'sq', ownerUserId: owner.id });
  await spaces.createInvite({
    workspaceId: 'ws_sq', id: 'inv_sq', email: 'invitee@example.com', role: 'member',
    invitedBy: owner.email, now: '2026-12-28T00:00:00.000Z',
  });
  await spaces.markWorkspacePurging('ws_sq', { purgeId: 'p_sq', actor: owner.email, now: '2026-12-28T00:01:00.000Z' });
  assert.throws(
    () => spaces.claimInvite('ws_sq', 'inv_sq', {
      userId: 'usr_invitee_sq', email: 'invitee@example.com', now: '2026-12-28T00:02:00.000Z',
    }),
    (err) => err.status === 409 && err.code === 'workspace_purging',
  );
  await spaces.close();

  const wf = createSqliteWorkforceStore({ dbPath: ':memory:' });
  wf.init();
  await wf.createWorkspace({ id: 'ws_sq_a', name: 'A', slug: 'a', createdBy: 'test', ownerUserId: 'u1' });
  await wf.createWorkspace({ id: 'ws_sq_b', name: 'B', slug: 'b', createdBy: 'test', ownerUserId: 'u2' });
  wf.db.prepare('INSERT INTO employee (workspace_id, id, display_name, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run('ws_sq_b', 'e_b', 'B', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z');
  const first = await wf.purgeWorkspace('ws_sq_a', { purgeId: 'shared_sq' });
  assert.equal(first.ok, true);
  assert.throws(
    () => wf.purgeWorkspace('ws_sq_b', { purgeId: 'shared_sq' }),
    (err) => err.status === 409 && err.code === 'purge_id_conflict',
  );
  const still = wf.db.prepare('SELECT COUNT(*) AS n FROM employee WHERE workspace_id = ?').get('ws_sq_b');
  assert.equal(still.n, 1);
  await wf.close();
});
