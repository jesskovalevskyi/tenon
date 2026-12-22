// Unit contract for workspace renaming across SQLite and the Firestore adapter (fake client).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';

async function assertRenameContract(store, label) {
  const now = new Date().toISOString();
  await store.createWorkspace({
    id: 'ws_alpha', name: 'Alpha', slug: 'alpha', ownerUserId: 'usr_owner', createdBy: 'cli', now,
  });
  await store.createWorkspace({
    id: 'ws_beta', name: 'Beta', slug: 'beta', ownerUserId: 'usr_beta_owner', createdBy: 'cli', now,
  });

  // Warm the resolve cache before renaming (matters for Firestore).
  assert.equal((await store.resolveWorkspace('alpha')).id, 'ws_alpha');

  // Validation errors.
  await assert.rejects(
    async () => store.renameWorkspace('ws_alpha', { name: '   ', slug: 'alpha' }),
    (err) => err.status === 400,
    `${label}: empty name`,
  );
  await assert.rejects(
    async () => store.renameWorkspace('ws_alpha', { name: 'x'.repeat(101), slug: 'alpha' }),
    (err) => err.status === 400,
    `${label}: long name`,
  );
  for (const slug of ['', 'UpperCase', '-leading', 'under_score', 'has space', 'x'.repeat(64)]) {
    await assert.rejects(
      async () => store.renameWorkspace('ws_alpha', { name: 'Alpha', slug }),
      (err) => err.status === 400,
      `${label}: invalid slug ${JSON.stringify(slug)}`,
    );
  }
  assert.equal((await store.resolveWorkspace('alpha')).name, 'Alpha');

  // Rename both name and slug; old slug is released and stops resolving.
  const renamed = await store.renameWorkspace('ws_alpha', {
    name: '  Alpha Two  ', slug: 'alpha-two', now,
  });
  assert.equal(renamed.name, 'Alpha Two', `${label}: trimmed name`);
  assert.equal(renamed.slug, 'alpha-two');
  assert.equal(await store.resolveWorkspace('alpha'), null, `${label}: old slug gone`);
  const byNewSlug = await store.resolveWorkspace('alpha-two');
  assert.equal(byNewSlug.id, 'ws_alpha');
  assert.equal(byNewSlug.name, 'Alpha Two');
  assert.equal((await store.resolveWorkspace('ws_alpha')).slug, 'alpha-two');

  // Old slug lock is released: another workspace can claim it.
  await store.createWorkspace({
    id: 'ws_reuse', name: 'Reuse', slug: 'alpha', createdBy: 'cli', now,
  });
  assert.equal((await store.resolveWorkspace('alpha')).id, 'ws_reuse');

  // Claiming a taken slug is a 409 slug_taken and leaves the target unchanged.
  await assert.rejects(
    async () => store.renameWorkspace('ws_beta', { name: 'Beta', slug: 'alpha-two' }),
    (err) => err.status === 409 && err.code === 'slug_taken',
    `${label}: slug conflict`,
  );
  assert.equal((await store.resolveWorkspace('beta')).name, 'Beta');

  // Same-slug (name-only) rename and idempotent rename both work.
  const nameOnly = await store.renameWorkspace('ws_beta', { name: ' Beta Two ', slug: 'beta' });
  assert.equal(nameOnly.name, 'Beta Two');
  assert.equal(nameOnly.slug, 'beta');
  const again = await store.renameWorkspace('ws_alpha', { name: 'Alpha Two', slug: 'alpha-two' });
  assert.equal(again.slug, 'alpha-two');

  // Unknown workspace is 404.
  await assert.rejects(
    async () => store.renameWorkspace('ws_missing', { name: 'X', slug: 'x' }),
    (err) => err.status === 404,
    `${label}: missing workspace`,
  );

  // Denormalized summary (Firestore) reflects the new name/slug.
  const ws = store.forWorkspace('ws_alpha');
  if (typeof ws.readSummary === 'function') {
    const summary = await ws.readSummary();
    assert.equal(summary.workspace.name, 'Alpha Two', `${label}: summary name`);
    assert.equal(summary.workspace.slug, 'alpha-two', `${label}: summary slug`);
  }

  // Last-owner guard still applies after a rename.
  await assert.rejects(
    async () => store.removeMember('ws_alpha', 'usr_owner'),
    (err) => err.status === 409 && err.code === 'last_owner',
    `${label}: last owner remove`,
  );
  await assert.rejects(
    async () => store.setMemberRole('ws_alpha', 'usr_owner', 'member'),
    (err) => err.status === 409 && err.code === 'last_owner',
    `${label}: last owner demote`,
  );
}

test('SQLite store: workspace rename contract', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-rename-sqlite-'));
  try {
    const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
    await store.init();
    await assertRenameContract(store, 'sqlite');
    await store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Firestore store (fake): workspace rename contract and cache invalidation', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  await assertRenameContract(store, 'firestore');
  await store.close();
});
