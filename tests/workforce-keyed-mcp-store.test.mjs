import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import { generateApiKey } from '../lib/auth.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreWorkforceStore({ client: fake });
  await store.init();
  await store.ensureDefaultWorkspace();
  await store.createWorkspace({ id: 'ws_a', name: 'A', slug: 'a', createdBy: 'test' });
  await store.createWorkspace({ id: 'ws_b', name: 'B', slug: 'b', createdBy: 'test' });
  return { fake, store };
}

test('Firestore workforce_api_keys store: create, prefix lookup, list, touch, revoke, isolation', async () => {
  const { fake, store } = await setup();
  const generated = generateApiKey();
  const row = await store.createApiKey({
    id: 'key_fs_1',
    workspaceId: 'ws_a',
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    label: 'fs key',
    scopes: ['workforce:read', 'workforce:sync'],
    createdBy: 'owner@example.com',
    now: '2026-12-27T00:00:00.000Z',
  });
  assert.equal(row.id, 'key_fs_1');
  assert.deepEqual(row.scopes, ['workforce:read', 'workforce:sync']);
  const raw = fake.__get('workforce_api_keys/key_fs_1');
  assert.equal(raw.workspace_id, 'ws_a');
  assert.equal(raw.key_hash, generated.keyHash);
  assert.equal(raw.prefix, generated.prefix);
  assert.equal(raw.label, 'fs key');
  assert.equal(raw.revoked_at, null);
  assert.equal(raw.last_used_at, null);
  assert.ok(!JSON.stringify(raw).includes(generated.key));
  assert.equal(fake.__get('api_keys/key_fs_1'), undefined);

  const byPrefix = await store.findApiKeysByPrefix(generated.prefix);
  assert.equal(byPrefix.length, 1);
  assert.equal(byPrefix[0].id, 'key_fs_1');

  const list = await store.listApiKeys('ws_a');
  assert.equal(list.length, 1);
  assert.equal((await store.listApiKeys('ws_b')).length, 0);

  const touched = await store.touchApiKey('key_fs_1', { now: '2026-12-27T00:01:00.000Z' });
  assert.equal(touched.last_used_at, '2026-12-27T00:01:00.000Z');

  // Cross-workspace revoke is a 404; the key stays active.
  await assert.rejects(
    () => store.revokeApiKey('ws_b', 'key_fs_1', { now: '2026-12-27T00:02:00.000Z' }),
    (err) => err.status === 404
  );
  const revoked = await store.revokeApiKey('ws_a', 'key_fs_1', { now: '2026-12-27T00:02:00.000Z' });
  assert.equal(revoked.revoked_at, '2026-12-27T00:02:00.000Z');
  // Idempotent: a second revoke keeps the original timestamp.
  const again = await store.revokeApiKey('ws_a', 'key_fs_1', { now: '2026-12-27T00:03:00.000Z' });
  assert.equal(again.revoked_at, '2026-12-27T00:02:00.000Z');
});

test('Firestore audit store: writes under workspaces/{wid}/audit and lists newest first', async () => {
  const { fake, store } = await setup();
  await store.createAuditEvent({
    id: 'aud_1', workspaceId: 'ws_a', actor: 'key:tnn_ABCDEFGH', action: 'mcp.tools/call',
    target: 'whoami', tool: 'whoami', outcome: 'ok', ip: '127.0.0.1', requestId: 'req_1',
    argsDigest: 'a'.repeat(64), now: '2026-12-27T00:00:00.000Z',
  });
  await store.createAuditEvent({
    id: 'aud_2', workspaceId: 'ws_a', actor: 'owner@example.com', action: 'key.create',
    target: 'key_fs_1', outcome: 'ok', ip: '127.0.0.1', requestId: 'req_2',
    now: '2026-12-27T00:01:00.000Z',
  });
  await store.createAuditEvent({
    id: 'aud_3', workspaceId: 'ws_b', actor: 'other', action: 'key.create',
    target: 'key_other', outcome: 'ok', ip: '127.0.0.1', requestId: 'req_3',
    now: '2026-12-27T00:02:00.000Z',
  });
  assert.ok(fake.__get('workspaces/ws_a/audit/aud_1'));
  assert.ok(fake.__get('workspaces/ws_a/audit/aud_2'));
  assert.ok(fake.__get('workspaces/ws_b/audit/aud_3'));
  const rows = await store.listAuditEvents('ws_a');
  assert.deepEqual(rows.map((r) => r.id), ['aud_2', 'aud_1']);
  assert.equal(rows[1].actor, 'key:tnn_ABCDEFGH');
  assert.equal(rows[1].tool, 'whoami');
  assert.equal(rows[1].outcome, 'ok');
  assert.equal(rows[1].request_id, 'req_1');
  assert.equal(rows[1].args_digest, 'a'.repeat(64));
});
