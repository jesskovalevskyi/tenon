// Spaces M0.3 Firestore parity: invites, locks, claim, last-owner transaction,
// owner/admin powers, workspace_ids and session revocation on the shared tree.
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
  const owner = await store.upsertUser({ googleSub: 'fs_owner', email: 'owner@example.com', name: 'Owner' });
  const admin = await store.upsertUser({ googleSub: 'fs_admin', email: 'admin@example.com', name: 'Admin' });
  const member = await store.upsertUser({ googleSub: 'fs_member', email: 'member@example.com', name: 'Member' });
  await store.createWorkspace({
    id: 'ws_f', name: 'Firestore', slug: 'firestore', actor: owner.email, ownerUserId: owner.id, auditId: 'aud_f',
  });
  await store.addMember('ws_f', admin.id, 'admin');
  await store.addMember('ws_f', member.id, 'member');
  return { fake, store, owner, admin, member };
}

test('firestore: invite create/list/duplicate/revoke and lock cleanup', async () => {
  const { fake, store, owner } = await setup();
  const created = await store.createInvite({
    workspaceId: 'ws_f', id: 'inv_f1', email: 'New.Person@Example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email, auditId: 'aud_inv1',
  });
  assert.equal(created.invite.email, 'new.person@example.com');
  assert.ok(fake.__get(`workspaces/ws_f/invites/inv_f1`));
  assert.ok(fake.__get(`workspaces/ws_f/invite_locks/${sha256Hex('new.person@example.com')}`));
  assert.ok(fake.__get('workspaces/ws_f/audit/aud_inv1'));

  await assert.rejects(
    () => store.createInvite({
      workspaceId: 'ws_f', id: 'inv_f2', email: 'new.person@example.com', role: 'admin',
      invitedBy: owner.email, actor: owner.email,
    }),
    (err) => err.status === 409 && err.code === 'invite_exists',
  );

  const listed = await store.listInvites('ws_f');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'inv_f1');

  const revoked = await store.revokeInvite('ws_f', 'inv_f1', { actor: owner.email });
  assert.equal(revoked.invite.status, 'revoked');
  assert.equal(fake.__get(`workspaces/ws_f/invite_locks/${sha256Hex('new.person@example.com')}`), undefined);
  assert.equal((await store.listInvites('ws_f')).length, 0);
});

test('firestore: invite for an existing member rejects 409 already_member and writes nothing', async () => {
  const { fake, store, owner } = await setup();
  const auditBefore = (await store.listAuditEvents('ws_f', { limit: 1000 }))
    .filter((a) => a.action === 'invite.create').length;

  await assert.rejects(
    () => store.createInvite({
      workspaceId: 'ws_f', id: 'inv_member', email: 'Member@Example.COM', role: 'admin',
      invitedBy: owner.email, actor: owner.email, auditId: 'aud_member',
    }),
    (err) => err.status === 409 && err.code === 'already_member',
  );
  assert.equal(fake.__get('workspaces/ws_f/invites/inv_member'), undefined);
  assert.equal(fake.__get(`workspaces/ws_f/invite_locks/${sha256Hex('member@example.com')}`), undefined);
  assert.equal(fake.__get('workspaces/ws_f/audit/aud_member'), undefined);

  // Owner is a member from workspace creation.
  await assert.rejects(
    () => store.createInvite({
      workspaceId: 'ws_f', id: 'inv_owner', email: 'OWNER@example.com', role: 'member',
      invitedBy: owner.email, actor: owner.email, auditId: 'aud_owner',
    }),
    (err) => err.status === 409 && err.code === 'already_member',
  );
  assert.equal(fake.__get('workspaces/ws_f/invites/inv_owner'), undefined);
  assert.equal(fake.__get('workspaces/ws_f/audit/aud_owner'), undefined);

  // A member who joined via invite claim is also rejected.
  const claimer = await store.upsertUser({
    googleSub: 'fs_claimer', email: 'claimer@example.com', name: 'Claimer',
  });
  await store.createInvite({
    workspaceId: 'ws_f', id: 'inv_claim', email: 'claimer@example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email,
  });
  await store.claimInvite('ws_f', 'inv_claim', { userId: claimer.id, email: 'claimer@example.com' });
  await assert.rejects(
    () => store.createInvite({
      workspaceId: 'ws_f', id: 'inv_claimed', email: 'Claimer@Example.com', role: 'admin',
      invitedBy: owner.email, actor: owner.email, auditId: 'aud_claimed',
    }),
    (err) => err.status === 409 && err.code === 'already_member',
  );
  assert.equal(fake.__get('workspaces/ws_f/invites/inv_claimed'), undefined);
  assert.equal(fake.__get('workspaces/ws_f/audit/aud_claimed'), undefined);

  // Non-member invite still works, and duplicate keeps invite_exists.
  const created = await store.createInvite({
    workspaceId: 'ws_f', id: 'inv_new', email: 'New@Example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email,
  });
  assert.equal(created.invite.email, 'new@example.com');
  await assert.rejects(
    () => store.createInvite({
      workspaceId: 'ws_f', id: 'inv_new_dup', email: 'new@example.com', role: 'admin',
      invitedBy: owner.email, actor: owner.email,
    }),
    (err) => err.status === 409 && err.code === 'invite_exists',
  );
  const auditAfter = (await store.listAuditEvents('ws_f', { limit: 1000 }))
    .filter((a) => a.action === 'invite.create').length;
  // one invite for the claimer + one for the new non-member.
  assert.equal(auditAfter, auditBefore + 2);
});

test('firestore: claim matches email, checks lock invite_id, replay rejected, workspace_ids updated', async () => {
  const { fake, store, owner } = await setup();
  const invitee = await store.upsertUser({ googleSub: 'fs_invitee', email: 'invitee@example.com', name: 'Invitee' });
  await store.createInvite({
    workspaceId: 'ws_f', id: 'inv_f3', email: 'invitee@example.com', role: 'admin',
    invitedBy: owner.email, actor: owner.email,
  });

  // Wrong email is rejected and leaves the invite pending.
  await assert.rejects(
    () => store.claimInvite('ws_f', 'inv_f3', { userId: invitee.id, email: 'other@example.com' }),
    (err) => err.status === 403 && err.code === 'invite_email_mismatch',
  );

  const claimed = await store.claimInvite('ws_f', 'inv_f3', {
    userId: invitee.id, email: 'invitee@example.com',
  });
  assert.equal(claimed.member_created, true);
  assert.equal(claimed.role, 'admin');
  const membership = await store.getMembership('ws_f', invitee.id);
  assert.equal(membership.role, 'admin');
  const user = await store.getUser(invitee.id);
  assert.ok(user.workspace_ids.includes('ws_f'));
  assert.equal(fake.__get(`workspaces/ws_f/invite_locks/${sha256Hex('invitee@example.com')}`), undefined);
  assert.equal(fake.__get('workspaces/ws_f/invites/inv_f3').status, 'accepted');

  // Replay: accepted invite is not claimable.
  await assert.rejects(
    () => store.claimInvite('ws_f', 'inv_f3', { userId: invitee.id, email: 'invitee@example.com' }),
    (err) => err.status === 409 && err.code === 'invite_not_pending',
  );

  // Lock pointing at another invite is rejected.
  const second = await store.upsertUser({ googleSub: 'fs_lock', email: 'lock@example.com', name: 'Lock' });
  await store.createInvite({
    workspaceId: 'ws_f', id: 'inv_f4', email: 'lock@example.com', role: 'member',
    invitedBy: owner.email, actor: owner.email,
  });
  fake.__set(`workspaces/ws_f/invite_locks/${sha256Hex('lock@example.com')}`, {
    workspace_id: 'ws_f', email: 'lock@example.com', invite_id: 'inv_stale', created_at: new Date().toISOString(),
  });
  await assert.rejects(
    () => store.claimInvite('ws_f', 'inv_f4', { userId: second.id, email: 'lock@example.com' }),
    (err) => err.status === 409 && err.code === 'invite_lock_mismatch',
  );
  assert.equal(await store.getMembership('ws_f', second.id), null);
});

test('firestore: last-owner race in runTransaction leaves one owner', async () => {
  const { store, owner } = await setup();
  const secondOwner = await store.upsertUser({ googleSub: 'fs_owner2', email: 'owner2@example.com', name: 'Owner2' });
  await store.addMember('ws_f', secondOwner.id, 'owner');

  const results = await Promise.allSettled([
    store.setMemberRole('ws_f', owner.id, { role: 'admin', actorUserId: owner.id, actor: owner.email }),
    store.setMemberRole('ws_f', secondOwner.id, {
      role: 'admin', actorUserId: secondOwner.id, actor: secondOwner.email,
    }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'last_owner');
  const owners = (await store.listMembers('ws_f')).filter((m) => m.role === 'owner');
  assert.equal(owners.length, 1);
});

test('firestore: admin cannot grant/revoke owner or modify an owner', async () => {
  const { store, owner, admin, member } = await setup();
  await assert.rejects(
    () => store.setMemberRole('ws_f', member.id, { role: 'owner', actorUserId: admin.id, actor: admin.email }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => store.setMemberRole('ws_f', owner.id, { role: 'admin', actorUserId: admin.id, actor: admin.email }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => store.removeMember('ws_f', owner.id, { actorUserId: admin.id, actor: admin.email }),
    (err) => err.status === 403,
  );
  const promoted = await store.setMemberRole('ws_f', member.id, {
    role: 'admin', actorUserId: admin.id, actor: admin.email,
  });
  assert.equal(promoted.member.role, 'admin');
});

test('firestore: remove member clears workspace_ids, revokes sessions and audits', async () => {
  const { fake, store, owner, member } = await setup();
  await store.createSession({
    idHash: 'hash_member_session',
    userId: member.id,
    csrfToken: 'csrf',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const removed = await store.removeMember('ws_f', member.id, { actorUserId: owner.id, actor: owner.email });
  assert.equal(removed.removed, true);
  assert.equal(removed.sessions_revoked, 1);
  assert.equal(await store.getMembership('ws_f', member.id), null);
  const user = await store.getUser(member.id);
  assert.ok(!user.workspace_ids.includes('ws_f'));
  const session = await store.getSession('hash_member_session');
  assert.ok(session.revoked_at);
  const audit = Object.entries(fake.__dump())
    .filter(([k]) => k.startsWith('workspaces/ws_f/audit/'))
    .map(([, v]) => v);
  assert.ok(audit.some((row) => row.action === 'member.remove' && row.target === member.id));
});

test('firestore: member removal revokes tenon/Workforce sessions and workspace keys in the transaction (SEC-03)', async () => {
  const { fake, store, owner, member } = await setup();
  const at = new Date().toISOString();
  fake.__set('sessions/tenon_sess_1', {
    user_id: member.id, csrf_token: 'c', created_at: at, expires_at: at, revoked_at: null,
  });
  fake.__set('wf_sessions/wf_sess_1', {
    user_id: member.id, csrf_token: 'c', created_at: at, expires_at: at, revoked_at: null,
  });
  fake.__set('api_keys/key_1', {
    workspace_id: 'ws_f', key_hash: 'h', prefix: 'p', created_by: member.id, created_at: at, revoked_at: null,
  });
  fake.__set('api_keys/key_2', {
    workspace_id: 'ws_f', key_hash: 'h', prefix: 'p', created_by: owner.id, created_at: at, revoked_at: null,
  });
  fake.__set('api_keys/key_3', {
    workspace_id: 'ws_other', key_hash: 'h', prefix: 'p', created_by: member.id, created_at: at, revoked_at: null,
  });
  fake.__set('workforce_api_keys/wfkey_1', {
    workspace_id: 'ws_f', key_hash: 'h', prefix: 'p', created_by: member.email, created_at: at, revoked_at: null,
  });

  const removed = await store.removeMember('ws_f', member.id, { actorUserId: owner.id, actor: owner.email });
  assert.equal(removed.tenon_sessions_revoked, 1);
  assert.equal(removed.workforce_sessions_revoked, 1);
  assert.equal(removed.api_keys_revoked, 1);
  assert.equal(removed.workforce_api_keys_revoked, 1);
  assert.ok(fake.__get('sessions/tenon_sess_1').revoked_at);
  assert.ok(fake.__get('wf_sessions/wf_sess_1').revoked_at);
  assert.ok(fake.__get('api_keys/key_1').revoked_at);
  assert.ok(fake.__get('workforce_api_keys/wfkey_1').revoked_at);
  assert.equal(fake.__get('api_keys/key_2').revoked_at, null);
  assert.equal(fake.__get('api_keys/key_3').revoked_at, null);
  const audit = Object.entries(fake.__dump())
    .filter(([k]) => k.startsWith('workspaces/ws_f/audit/'))
    .map(([, v]) => v)
    .find((row) => row.action === 'member.remove' && row.target === member.id);
  assert.equal(audit.metadata.tenon_sessions_revoked, 1);
  assert.equal(audit.metadata.api_keys_revoked, 1);
});
