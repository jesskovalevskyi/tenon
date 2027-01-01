// Keys M0 fix: archived workspace must 403 immediately on unified-key auth even
// when the Firestore resolveWorkspace metadata cache was warmed before Spaces
// archived the workspace (archived_at written by another service).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { generateApiKey } from '../lib/auth.mjs';

const NOW = new Date().toISOString();

test('store: fresh resolveWorkspace sees archived_at written after cache warm', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake, resolveCacheTtlMs: 30_000 });
  await store.init();
  await store.createWorkspace({ id: 'ws_arch', name: 'Arch', slug: 'arch', now: NOW });

  const warm = await store.resolveWorkspace('ws_arch');
  assert.ok(!warm.archived_at);
  assert.equal(warm.id, 'ws_arch');

  // Spaces archives the workspace out-of-band; tenon's cache is not invalidated.
  await fake.collection('workspaces').doc('ws_arch').update({ archived_at: NOW });

  const cached = await store.resolveWorkspace('ws_arch');
  assert.ok(!cached.archived_at, 'cached lookup is still stale (simulated warm cache)');

  const fresh = await store.resolveWorkspace('ws_arch', { fresh: true });
  assert.equal(fresh.archived_at, NOW, 'fresh lookup sees archived_at immediately');

  // Fresh read refreshes the cache so later cached lookups also see the archive.
  const afterFresh = await store.resolveWorkspace('ws_arch');
  assert.equal(afterFresh.archived_at, NOW);
});

// Auth-level regression: server must request a fresh workspace read for unified
// keys, so a stale cached snapshot cannot bypass the archived 403.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-m0-archived-cache-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-keys-m0-archived-cache-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://127.0.0.1';
delete process.env.TENON_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('auth: unified key gets 403 workspace_archived despite warm stale cache', async () => {
  const owner = await store.upsertUser({ googleSub: 'sub_cache_owner', email: 'cache-owner@example.com', name: 'Owner' });
  await store.createWorkspace({
    id: 'ws_stale', name: 'Stale', slug: 'stale', ownerUserId: owner.id, createdBy: 'seed', now: NOW,
  });
  const gen = generateApiKey();
  const keyId = `key_${gen.prefix}`;
  store.db.prepare(
    `INSERT INTO workspace_keys (id, workspace_id, key_hash, prefix, label, scopes, created_by, created_at, last_used_at, revoked_at, rotated_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
  ).run(keyId, 'ws_stale', gen.keyHash, gen.prefix, 'unified', JSON.stringify(['tasks:read']), 'cache-owner@example.com', NOW);

  // Warm cache snapshot taken before the archive.
  const origResolve = store.resolveWorkspace.bind(store);
  const warmSnapshot = await origResolve('ws_stale');
  assert.ok(!warmSnapshot.archived_at);
  let freshCalls = 0;
  store.resolveWorkspace = async (ref, opts = {}) => {
    if (ref === 'ws_stale') {
      if (opts && opts.fresh) {
        freshCalls += 1;
        return origResolve(ref);
      }
      return { ...warmSnapshot };
    }
    return origResolve(ref, opts);
  };
  store.db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?').run(NOW, 'ws_stale');
  try {
    const res = await fetch(`${base}/api/tasks`, { headers: { authorization: `Bearer ${gen.key}` } });
    const body = await res.json().catch(() => null);
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.equal(body?.code, 'workspace_archived');
    assert.ok(freshCalls >= 1, 'unified-key auth must resolve the workspace fresh');
  } finally {
    store.resolveWorkspace = origResolve;
    store.db.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?').run('ws_stale');
  }
});
