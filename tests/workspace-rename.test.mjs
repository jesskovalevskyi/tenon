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

test('Firestore store (fake): warm second instance converges after rename and slug reuse', async () => {
  const fake = new FakeFirestore();
  const ttlMs = 30;
  const a = await createFirestoreStore({ client: fake, resolveCacheTtlMs: ttlMs });
  const b = await createFirestoreStore({ client: fake, resolveCacheTtlMs: ttlMs });
  await a.init();
  await b.init();
  const now = new Date().toISOString();
  try {
    await a.createWorkspace({ id: 'ws_a', name: 'Alpha', slug: 'alpha', ownerUserId: 'u1', now });
    // Warm B's resolve cache on both the slug and id paths (a normal request would).
    assert.equal((await b.resolveWorkspace('alpha')).id, 'ws_a');
    assert.equal((await b.resolveWorkspace('ws_a')).name, 'Alpha');

    await a.renameWorkspace('ws_a', { name: 'Alpha Two', slug: 'alpha-two', now });

    // Old slug stops resolving on B immediately: slugs/{slug} is the cross-instance source of truth.
    assert.equal(await b.resolveWorkspace('alpha'), null);
    // Cached workspace metadata on B is bounded by the TTL and then converges.
    await new Promise((resolve) => setTimeout(resolve, ttlMs + 40));
    const byId = await b.resolveWorkspace('ws_a');
    assert.equal(byId.name, 'Alpha Two');
    assert.equal(byId.slug, 'alpha-two');
    const byNewSlug = await b.resolveWorkspace('alpha-two');
    assert.equal(byNewSlug.id, 'ws_a');
    assert.equal(byNewSlug.name, 'Alpha Two');

    // Reusing the old slug on A routes to the new workspace on B (no stale slug cache).
    await a.createWorkspace({ id: 'ws_reuse', name: 'Reuse', slug: 'alpha', createdBy: 'cli', now });
    assert.equal((await b.resolveWorkspace('alpha')).id, 'ws_reuse');
    assert.equal((await a.resolveWorkspace('alpha')).id, 'ws_reuse');
  } finally {
    await a.close();
    await b.close();
  }
});

test('Firestore store (fake): in-flight resolve cannot re-cache stale data after rename', async () => {
  const fake = new FakeFirestore();
  const now = new Date().toISOString();
  const setup = await createFirestoreStore({ client: fake });
  await setup.init();
  await setup.createWorkspace({ id: 'ws_a', name: 'Alpha', slug: 'alpha', ownerUserId: 'u1', now });
  await setup.createWorkspace({ id: 'ws_b', name: 'Beta', slug: 'beta', ownerUserId: 'u2', now });
  await setup.close();
  // Fresh store instance with an empty resolve cache (simulates another warm instance or a
  // lookup that starts before the rename commits).
  const store = await createFirestoreStore({ client: fake });
  await store.init();

  const docProto = Object.getPrototypeOf(fake.collection('workspaces').doc('ws_a'));
  const origGet = docProto.get;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let pausedResolve;
  const paused = new Promise((resolve) => { pausedResolve = resolve; });
  let intercept = true;
  docProto.get = async function patchedGet() {
    const snap = await origGet.call(this);
    if (intercept && this.path === 'workspaces/ws_a') {
      intercept = false;
      pausedResolve();
      await gate; // request descheduled after reading the old workspace document
    }
    return snap;
  };
  try {
    const inflight = store.resolveWorkspace('alpha');
    await paused;
    // Rename commits while the lookup above holds the pre-rename workspace snapshot.
    await store.renameWorkspace('ws_a', { name: 'Alpha Two', slug: 'alpha-two', now });
    release();
    await inflight;
  } finally {
    docProto.get = origGet;
  }

  // The raced lookup must not have re-cached the old slug or old workspace metadata.
  assert.equal(await store.resolveWorkspace('alpha'), null);
  const byId = await store.resolveWorkspace('ws_a');
  assert.equal(byId.name, 'Alpha Two');
  assert.equal(byId.slug, 'alpha-two');
  assert.equal((await store.resolveWorkspace('alpha-two')).id, 'ws_a');
  await store.close();
});
