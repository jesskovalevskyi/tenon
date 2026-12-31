import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { INTERNAL_USER_IDS, INTERNAL_EMAILS } from '../lib/external-workspaces.mjs';

const SLAVA = INTERNAL_USER_IDS[0];
const IVANNA = INTERNAL_USER_IDS[1];
const EXT1 = 'usr_ext_owner_1';
const EXT2 = 'usr_ext_owner_2';

async function freshSqlite() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-ext-metric-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  await store.init();
  return {
    kind: 'sqlite', store, tmp,
    async close() { await store.close(); fs.rmSync(tmp, { recursive: true, force: true }); },
    seedUser(id, email) {
      store.db.prepare('INSERT OR REPLACE INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)')
        .run(id, email, id, '2026-12-01T00:00:00.000Z');
    },
    async createWorkspace(opts) { return store.createWorkspace(opts); },
    async addMember(wid, uid, role) {
      store.db.prepare(
        'INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
      ).run(wid, uid, role, '2026-12-01T00:00:00.000Z');
    },
    async setArchived(wid, at) {
      store.db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(at, wid);
    },
    async setMemberRole(wid, uid, role) { return store.setMemberRole(wid, uid, role, { now: '2026-12-02T00:00:00.000Z' }); },
    async refresh(now) { return store.refreshExternalWorkspacesMetric({ now }); },
    async get(now) { return store.getExternalWorkspacesMetric({ now }); },
    async readMetric() {
      const row = store.db.prepare("SELECT data FROM root_metrics WHERE metric_key = 'external_workspaces'").get();
      return row ? JSON.parse(row.data) : null;
    },
  };
}

async function freshFirestore() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  return {
    kind: 'firestore', store, fake,
    async close() { await store.close(); },
    seedUser(id, email) {
      fake.__set(`users/${id}`, { email, name: id, created_at: '2026-12-01T00:00:00.000Z' });
    },
    async createWorkspace(opts) { return store.createWorkspace(opts); },
    async addMember(wid, uid, role) {
      fake.__set(`workspaces/${wid}/members/${uid}`, {
        role, user_id: uid, workspace_id: wid, created_at: '2026-12-01T00:00:00.000Z',
      });
    },
    async setArchived(wid, at) {
      const cur = fake.__get(`workspaces/${wid}`) || {};
      fake.__set(`workspaces/${wid}`, { ...cur, archived_at: at });
    },
    async setMemberRole(wid, uid, role) { return store.setMemberRole(wid, uid, role, { now: '2026-12-02T00:00:00.000Z' }); },
    async refresh(now) { return store.refreshExternalWorkspacesMetric({ now }); },
    async get(now) { return store.getExternalWorkspacesMetric({ now }); },
    async readMetric() {
      return fake.__get('metrics/external_workspaces') || null;
    },
  };
}

async function seedBase(env) {
  env.seedUser(SLAVA, INTERNAL_EMAILS[0]);
  env.seedUser(IVANNA, INTERNAL_EMAILS[1]);
  env.seedUser(EXT1, 'external@example.com');
  env.seedUser(EXT2, 'external2@example.com');
  await env.createWorkspace({ id: 'ws_main', name: 'Main', slug: 'main', ownerUserId: SLAVA, now: '2026-12-01T00:00:00.000Z' });
  await env.createWorkspace({ id: 'ws_ivanna', name: 'Ivanna test', slug: 'ivanna-test', ownerUserId: IVANNA, now: '2026-12-01T00:00:00.000Z' });
  await env.createWorkspace({ id: 'ws_ext1', name: 'External one', slug: 'external-one', ownerUserId: EXT1, now: '2026-12-01T00:00:00.000Z' });
}

for (const kind of ['sqlite', 'firestore']) {
  const make = kind === 'sqlite' ? freshSqlite : freshFirestore;

  test(`[${kind}] acceptance 1: Slava main, Ivanna test, one external owner -> count 1`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      const m = await env.refresh('2026-12-30T12:00:00.000Z');
      assert.equal(m.count, 1);
      assert.equal(m.live_workspaces, 1);
      assert.equal(m.internal_excluded, 2);
      assert.ok(m.missing_owner >= 1, 'default workspace has no owner membership');
      const cached = await env.readMetric();
      assert.equal(cached.count, 1);
      assert.equal(cached.computed_at, '2026-12-30T12:00:00.000Z');
    } finally { await env.close(); }
  });

  test(`[${kind}] acceptance 2: same external owner creates a second workspace -> count stays 1, live_workspaces 2`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      await env.createWorkspace({ id: 'ws_ext2', name: 'External two', slug: 'external-two', ownerUserId: EXT1, now: '2026-12-02T00:00:00.000Z' });
      const m = await env.refresh('2026-12-30T12:00:00.000Z');
      assert.equal(m.count, 1);
      assert.equal(m.live_workspaces, 2);
    } finally { await env.close(); }
  });

  test(`[${kind}] acceptance 3: external workspace archived -> count drops by 1`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      await env.setArchived('ws_ext1', '2026-12-05T00:00:00.000Z');
      const m = await env.refresh('2026-12-30T12:00:00.000Z');
      assert.equal(m.count, 0);
      assert.equal(m.live_workspaces, 0);
    } finally { await env.close(); }
  });

  test(`[${kind}] acceptance 4: external workspace transferred to Slava -> count drops by 1`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      await env.addMember('ws_ext1', SLAVA, 'member');
      await env.setMemberRole('ws_ext1', SLAVA, 'owner');
      await env.setMemberRole('ws_ext1', EXT1, 'member');
      const m = await env.refresh('2026-12-30T12:00:00.000Z');
      assert.equal(m.count, 0);
      assert.equal(m.live_workspaces, 0);
      assert.equal(m.internal_excluded, 3, 'main + ivanna + transferred workspace');
    } finally { await env.close(); }
  });

  test(`[${kind}] acceptance 5: workspace with no owner membership -> not counted, missing_owner increments`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      const before = await env.refresh('2026-12-30T12:00:00.000Z');
      await env.createWorkspace({ id: 'ws_orphan', name: 'Orphan', slug: 'orphan', now: '2026-12-03T00:00:00.000Z' });
      const after = await env.refresh('2026-12-30T12:05:00.000Z');
      assert.equal(after.count, before.count);
      assert.equal(after.missing_owner, before.missing_owner + 1);
    } finally { await env.close(); }
  });

  test(`[${kind}] email safety net excludes an internal email even with an unpinned user id`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      env.seedUser('usr_alt_internal', 'IVANNA.SAK@gmail.com');
      await env.createWorkspace({ id: 'ws_alt_internal', name: 'Alt internal', slug: 'alt-internal', ownerUserId: 'usr_alt_internal', now: '2026-12-03T00:00:00.000Z' });
      const m = await env.refresh('2026-12-30T12:00:00.000Z');
      assert.equal(m.count, 1, 'only the real external owner counts');
      assert.equal(m.internal_excluded, 3);
    } finally { await env.close(); }
  });

  test(`[${kind}] acceptance 7: refresh writes the summary; cached read recomputes after 2h stale window`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      const first = await env.refresh('2026-12-30T12:00:00.000Z');
      const cached = await env.get('2026-12-30T13:30:00.000Z');
      assert.equal(cached.computed_at, '2026-12-30T12:00:00.000Z');
      assert.equal(cached.count, first.count);

      // Add a workspace, then read more than 2 hours later: stale cache is recomputed synchronously.
      await env.createWorkspace({ id: 'ws_ext2', name: 'External two', slug: 'external-two', ownerUserId: EXT1, now: '2026-12-30T13:00:00.000Z' });
      const fresh = await env.get('2026-12-30T14:01:00.000Z');
      assert.equal(fresh.computed_at, '2026-12-30T14:01:00.000Z');
      assert.equal(fresh.live_workspaces, 2);
      const stored = await env.readMetric();
      assert.equal(stored.computed_at, '2026-12-30T14:01:00.000Z');
    } finally { await env.close(); }
  });

  test(`[${kind}] backfill derives owner fields for legacy workspace documents`, async () => {
    const env = await make();
    try {
      await seedBase(env);
      if (kind === 'sqlite') {
        // Simulate a legacy row with owner fields cleared.
        env.store.db.prepare(
          "UPDATE workspaces SET owner_user_id = NULL, owner_user_ids = NULL, owner_emails = NULL, owner_backfilled_at = NULL WHERE id = 'ws_ext1'"
        ).run();
      } else {
        const cur = env.fake.__get('workspaces/ws_ext1') || {};
        const legacy = { ...cur };
        delete legacy.owner_user_id;
        delete legacy.owner_user_ids;
        delete legacy.owner_emails;
        delete legacy.owner_backfilled_at;
        env.fake.__set('workspaces/ws_ext1', legacy);
      }
      const m = await env.refresh('2026-12-30T12:00:00.000Z');
      assert.equal(m.count, 1);
      const stored = kind === 'sqlite'
        ? env.store.db.prepare("SELECT owner_user_id FROM workspaces WHERE id = 'ws_ext1'").get()
        : env.fake.__get('workspaces/ws_ext1');
      assert.equal(stored.owner_user_id, EXT1);
    } finally { await env.close(); }
  });
}

test('SQLite and Firestore metric results are identical for the same fixture', async () => {
  const sqlite = await freshSqlite();
  const firestore = await freshFirestore();
  try {
    await seedBase(sqlite);
    await seedBase(firestore);
    await sqlite.createWorkspace({ id: 'ws_ext2', name: 'External two', slug: 'external-two', ownerUserId: EXT1, now: '2026-12-02T00:00:00.000Z' });
    await firestore.createWorkspace({ id: 'ws_ext2', name: 'External two', slug: 'external-two', ownerUserId: EXT1, now: '2026-12-02T00:00:00.000Z' });
    const a = await sqlite.refresh('2026-12-30T12:00:00.000Z');
    const b = await firestore.refresh('2026-12-30T12:00:00.000Z');
    assert.deepEqual(b, a);
  } finally {
    await sqlite.close();
    await firestore.close();
  }
});
