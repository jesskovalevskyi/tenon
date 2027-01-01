// Keys M0.1 Firestore parity (in-memory fake): top-level workspace_keys
// collection, create/list/get/revoke/rotate, offboarding revocation and purge.
// Mirrors the SQLite store contract field for field.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFirestoreSpacesStore } from '../lib/spaces-store-firestore.mjs';
import { createSqliteSpacesStore } from '../lib/spaces-store-sqlite.mjs';
import { sha256Hex } from '../lib/core.mjs';
import { FakeFirestore } from './helpers/fake-firestore.mjs';

const NOW = '2026-12-31T10:00:00.000Z';

async function setupFirestore() {
  const fake = new FakeFirestore();
  const store = await createFirestoreSpacesStore({ client: fake, now: () => NOW });
  await store.init();
  const owner = await store.upsertUser({ googleSub: 'sub_fs_owner', email: 'fs-owner@example.com', name: 'Owner' });
  await store.createWorkspace({
    id: 'ws_fs', name: 'FS', slug: 'fs', actor: 'fs-owner@example.com', ownerUserId: owner.id, auditId: 'aud_fs',
  });
  return { fake, store, owner };
}

function setupSqlite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-keys-fs-parity-'));
  const dbPath = path.join(dir, 'spaces.sqlite');
  const store = createSqliteSpacesStore({ dbPath, now: () => NOW });
  store.init();
  return { store, dir };
}

function normalizeRow(row) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    key_hash: row.key_hash,
    prefix: row.prefix,
    label: row.label,
    scopes: row.scopes,
    created_by: row.created_by,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    rotated_from: row.rotated_from,
  };
}

test('Firestore workspace_keys: create/list/get/revoke/rotate stored top-level with parity', async () => {
  const { fake, store } = await setupFirestore();
  const { store: sqlite, dir } = setupSqlite();
  try {
    const hash = sha256Hex('tnn_abcd1234_0123456789abcdefghijklmnopqrstuv');
    const created = await store.createWorkspaceKey({
      id: 'key_fs_1', workspaceId: 'ws_fs', keyHash: hash, prefix: 'tnn_abcd1234',
      label: 'Agent', scopes: ['tasks:read', 'workforce:read'], createdBy: 'fs-owner@example.com', now: NOW,
    });
    assert.equal(created.id, 'key_fs_1');
    assert.equal(created.key_hash, hash);
    const doc = fake.__get('workspace_keys/key_fs_1');
    assert.ok(doc, 'top-level workspace_keys/{id} document exists');
    assert.equal(doc.workspace_id, 'ws_fs');
    assert.equal(doc.prefix, 'tnn_abcd1234');
    assert.equal(doc.key_hash, hash);
    assert.deepEqual(doc.scopes, ['tasks:read', 'workforce:read']);
    assert.equal(doc.revoked_at, null);
    assert.equal(doc.rotated_from, null);
    assert.equal(JSON.stringify(doc).includes('tnn_abcd1234_'), false, 'plaintext never stored');

    const listed = await store.listWorkspaceKeys('ws_fs');
    assert.equal(listed.length, 1);
    assert.deepEqual(normalizeRow(listed[0]), normalizeRow(created));
    assert.equal(await store.getWorkspaceKey('ws_fs', 'key_fs_1').then((r) => r.id), 'key_fs_1');
    assert.equal(await store.getWorkspaceKey('ws_other', 'key_fs_1'), null);

    // revoke idempotent
    const r1 = await store.revokeWorkspaceKey('ws_fs', 'key_fs_1', { now: '2026-12-31T10:01:00.000Z' });
    assert.equal(r1.already_revoked, false);
    assert.equal(r1.key.revoked_at, '2026-12-31T10:01:00.000Z');
    const r2 = await store.revokeWorkspaceKey('ws_fs', 'key_fs_1', { now: '2026-12-31T10:02:00.000Z' });
    assert.equal(r2.already_revoked, true);
    assert.equal(r2.key.revoked_at, '2026-12-31T10:01:00.000Z');

    // rotate revokes old + creates replacement in one transaction with rotated_from
    const mint2 = await store.createWorkspaceKey({
      id: 'key_fs_2', workspaceId: 'ws_fs', keyHash: sha256Hex('key2'), prefix: 'tnn_efgh5678',
      label: 'Rotate', scopes: ['tasks:read', 'tasks:write'], createdBy: 'fs-owner@example.com', now: NOW,
    });
    const rotated = await store.rotateWorkspaceKey('ws_fs', 'key_fs_2', {
      id: 'key_fs_3', keyHash: sha256Hex('key3'), prefix: 'tnn_ijkl9012',
      createdBy: 'fs-owner@example.com', now: '2026-12-31T10:03:00.000Z',
    });
    assert.equal(rotated.old_key.id, mint2.id);
    assert.ok(rotated.old_key.revoked_at);
    assert.equal(rotated.new_key.rotated_from, 'key_fs_2');
    assert.equal(rotated.new_key.label, 'Rotate');
    assert.deepEqual(rotated.new_key.scopes, ['tasks:read', 'tasks:write']);
    assert.equal(rotated.new_key.revoked_at, null);
    assert.ok(fake.__get('workspace_keys/key_fs_3'));

    // SQLite parity on the same create/list/revoke/rotate sequence
    const owner = await sqlite.upsertUser({ googleSub: 'sub_sq_owner', email: 'fs-owner@example.com', name: 'Owner' });
    await sqlite.createWorkspace({
      id: 'ws_fs', name: 'FS', slug: 'fs', actor: 'fs-owner@example.com', ownerUserId: owner.id, auditId: 'aud_sq',
    });
    const sq1 = await sqlite.createWorkspaceKey({
      id: 'key_fs_1', workspaceId: 'ws_fs', keyHash: hash, prefix: 'tnn_abcd1234',
      label: 'Agent', scopes: ['tasks:read', 'workforce:read'], createdBy: 'fs-owner@example.com', now: NOW,
    });
    assert.deepEqual(normalizeRow(sq1), normalizeRow(created));
    const sqRevoke = await sqlite.revokeWorkspaceKey('ws_fs', 'key_fs_1', { now: '2026-12-31T10:01:00.000Z' });
    assert.deepEqual(normalizeRow(sqRevoke.key), normalizeRow(r1.key));
    const sq2 = await sqlite.createWorkspaceKey({
      id: 'key_fs_2', workspaceId: 'ws_fs', keyHash: sha256Hex('key2'), prefix: 'tnn_efgh5678',
      label: 'Rotate', scopes: ['tasks:read', 'tasks:write'], createdBy: 'fs-owner@example.com', now: NOW,
    });
    assert.deepEqual(normalizeRow(sq2), normalizeRow(mint2));
    const sqRot = await sqlite.rotateWorkspaceKey('ws_fs', 'key_fs_2', {
      id: 'key_fs_3', keyHash: sha256Hex('key3'), prefix: 'tnn_ijkl9012',
      createdBy: 'fs-owner@example.com', now: '2026-12-31T10:03:00.000Z',
    });
    assert.deepEqual(normalizeRow(sqRot.old_key), normalizeRow(rotated.old_key));
    assert.deepEqual(normalizeRow(sqRot.new_key), normalizeRow(rotated.new_key));
  } finally {
    await sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Firestore offboarding revokes unified keys the removed member created, including owners', async () => {
  const { store, owner } = await setupFirestore();
  const admin = await store.upsertUser({ googleSub: 'sub_fs_admin', email: 'fs-admin@example.com', name: 'Admin' });
  await store.addMember('ws_fs', admin.id, 'admin');
  const now = NOW;
  await store.createWorkspaceKey({
    id: 'key_by_owner', workspaceId: 'ws_fs', keyHash: sha256Hex('a'), prefix: 'tnn_aaaa1111',
    label: 'owner key', scopes: ['tasks:read'], createdBy: 'fs-owner@example.com', now,
  });
  await store.createWorkspaceKey({
    id: 'key_by_admin', workspaceId: 'ws_fs', keyHash: sha256Hex('b'), prefix: 'tnn_bbbb2222',
    label: 'admin key', scopes: ['tasks:read'], createdBy: 'fs-admin@example.com', now,
  });
  await store.createWorkspaceKey({
    id: 'key_by_userid', workspaceId: 'ws_fs', keyHash: sha256Hex('c'), prefix: 'tnn_cccc3333',
    label: 'id match', scopes: ['tasks:read'], createdBy: admin.id, now,
  });
  const result = await store.removeMember('ws_fs', admin.id, {
    actorUserId: owner.id, actor: 'fs-owner@example.com', now, auditId: 'aud_rm_admin',
  });
  assert.equal(result.workspace_keys_revoked, 2);
  const rows = await store.listWorkspaceKeys('ws_fs');
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.ok(byId.get('key_by_admin').revoked_at);
  assert.ok(byId.get('key_by_userid').revoked_at);
  assert.equal(byId.get('key_by_owner').revoked_at, null);
  const audit = await store.listAuditEvents('ws_fs');
  const rm = audit.find((r) => r.id === 'aud_rm_admin');
  assert.equal(rm.metadata.workspace_keys_revoked, 2);
});

test('Firestore completePurge deletes workspace workspace_keys rows and counts them', async () => {
  const { fake, store } = await setupFirestore();
  await store.createWorkspaceKey({
    id: 'key_p1', workspaceId: 'ws_fs', keyHash: sha256Hex('a'), prefix: 'tnn_aaaa1111',
    label: 'one', scopes: ['tasks:read'], createdBy: 'fs-owner@example.com', now: NOW,
  });
  await store.createWorkspaceKey({
    id: 'key_p2', workspaceId: 'ws_fs', keyHash: sha256Hex('b'), prefix: 'tnn_bbbb2222',
    label: 'two', scopes: ['tasks:read'], createdBy: 'fs-owner@example.com', now: NOW,
  });
  await store.createWorkspaceKey({
    id: 'key_other', workspaceId: 'ws_other', keyHash: sha256Hex('c'), prefix: 'tnn_cccc3333',
    label: 'other', scopes: ['tasks:read'], createdBy: 'fs-owner@example.com', now: NOW,
  });
  const result = await store.completePurge('ws_fs', { now: NOW });
  assert.equal(result.deleted.workspace_keys, 2);
  assert.equal(fake.__get('workspace_keys/key_p1'), undefined);
  assert.equal(fake.__get('workspace_keys/key_p2'), undefined);
  assert.ok(fake.__get('workspace_keys/key_other'));
  assert.equal((await store.listWorkspaceKeys('ws_fs')).length, 0);
});
