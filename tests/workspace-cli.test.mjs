import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { runCreateWorkspace } from '../scripts/admin.mjs';
import { sha256Hex } from '../lib/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'admin.mjs');

test('workspace bootstrap works on SQLite and enforces slug uniqueness', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-admin-sqlite-'));
  const dbPath = path.join(tmp, 'tasks.sqlite');
  try {
    const store = createSqliteStore({ dbPath });
    await store.init();
    const result = await runCreateWorkspace(store, {
      name: 'Acme', slug: 'acme', ownerEmail: 'Owner@Acme.com',
    });
    assert.match(result.workspace.id, /^ws_[0-9a-f]{12}$/);
    assert.equal(result.workspace.slug, 'acme');
    assert.equal(result.invite.email, 'owner@acme.com');
    assert.equal(result.invite.role, 'owner');
    assert.equal((await store.resolveWorkspace('acme')).id, result.workspace.id);
    const pending = await store.listPendingInvitesByEmail('owner@acme.com');
    assert.equal(pending.length, 1);
    await assert.rejects(
      () => runCreateWorkspace(store, { name: 'Acme 2', slug: 'acme' }),
      (err) => err.status === 409
    );
    const claimed = await store.claimInvite(result.workspace.id, result.invite.id, {
      userId: 'usr_1', email: 'owner@acme.com',
    });
    assert.equal(claimed.member_created, true);
    const members = await store.listMembers(result.workspace.id);
    assert.equal(members.length, 1);
    assert.equal(members[0].role, 'owner');
    assert.throws(() => store.removeMember(result.workspace.id, 'usr_1'), (err) => err.code === 'last_owner');
    await store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('workspace bootstrap works on Firestore and creates slug lock + owner invite', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  const result = await runCreateWorkspace(store, {
    name: 'Beta', slug: 'beta', ownerEmail: 'Owner@Beta.com',
  });
  assert.match(result.workspace.id, /^ws_[0-9a-f]{12}$/);
  assert.equal(result.workspace.slug, 'beta');
  assert.equal(result.invite.email, 'owner@beta.com');
  assert.equal(result.invite.role, 'owner');
  assert.equal(fake.__get('slugs/beta').workspace_id, result.workspace.id);
  assert.ok(fake.__get(`workspaces/${result.workspace.id}/invite_locks/${sha256Hex('owner@beta.com')}`));
  assert.equal((await store.resolveWorkspace('beta')).id, result.workspace.id);
  await assert.rejects(
    () => runCreateWorkspace(store, { name: 'Beta 2', slug: 'beta' }),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => runCreateWorkspace(store, { name: 'Bad Slug', slug: 'Bad Slug' }),
    /slug/
  );
  const claimed = await store.claimInvite(result.workspace.id, result.invite.id, {
    userId: 'usr_1', email: 'owner@beta.com',
  });
  assert.equal(claimed.member_created, true);
  await assert.rejects(
    () => store.removeMember(result.workspace.id, 'usr_1'),
    (err) => err.code === 'last_owner'
  );
});

test('admin CLI create-workspace runs against SQLite via TASKS_DB', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-admin-cli-'));
  const dbPath = path.join(tmp, 'tasks.sqlite');
  try {
    const env = { ...process.env, TASKS_DB: dbPath, TENON_STORE: 'sqlite' };
    const res = spawnSync(process.execPath, [
      CLI, 'create-workspace', '--name', 'Gamma', '--slug', 'gamma', '--owner-email', 'owner@gamma.test',
    ], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.workspace.slug, 'gamma');
    assert.equal(out.invite.role, 'owner');

    const dup = spawnSync(process.execPath, [
      CLI, 'create-workspace', '--name', 'Gamma 2', '--slug', 'gamma',
    ], { encoding: 'utf8', env });
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /slug/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
