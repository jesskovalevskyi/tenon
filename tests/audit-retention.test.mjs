// Audit retention: audit_events older than 12 months are pruned in both stores.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import {
  AUDIT_RETENTION_MONTHS,
  auditRetentionCutoff,
  auditRetentionExpiresAt,
} from '../lib/core.mjs';

test('audit retention helpers: 12 calendar months, clamped day', () => {
  assert.equal(AUDIT_RETENTION_MONTHS, 12);
  assert.equal(auditRetentionCutoff('2026-12-24T09:00:00.000Z'), '2025-12-24T09:00:00.000Z');
  assert.equal(auditRetentionExpiresAt('2026-12-24T09:00:00.000Z'), '2027-12-24T09:00:00.000Z');
  // Feb 29 + 12 months lands on Feb 28 of the non-leap year.
  assert.equal(auditRetentionExpiresAt('2028-02-29T00:00:00.000Z'), '2029-02-28T00:00:00.000Z');
  assert.equal(auditRetentionCutoff('2028-03-31T00:00:00.000Z'), '2027-03-31T00:00:00.000Z');
  assert.throws(() => auditRetentionCutoff('not-a-date'));
});

async function assertAuditRetentionContract(label, store, { expectsExpiresAt }) {
  const now = '2026-12-24T09:00:00.000Z';
  const old = '2025-12-23T23:59:59.000Z';
  const boundary = '2025-12-24T09:00:00.000Z';
  const recent = '2026-11-01T00:00:00.000Z';

  await store.appendAuditEvent({ action: 'key.create', target: 'old', now: old });
  await store.appendAuditEvent({ action: 'key.create', target: 'boundary', now: boundary });
  await store.appendAuditEvent({ action: 'key.create', target: 'recent', now: recent });

  const listed = await store.listAuditEvents(null, { limit: 50 });
  const oldEvent = listed.find((e) => e.target === 'old');
  assert.ok(oldEvent, `${label}: old event stored`);
  if (expectsExpiresAt) {
    assert.equal(oldEvent.expires_at, auditRetentionExpiresAt(old), `${label}: expires_at written for TTL`);
  }

  const pruned = await store.pruneAuditEvents({ now, limit: 500 });
  assert.equal(pruned.removed, 1, `${label}: removes only the event older than 12 months`);
  assert.equal(pruned.cutoff, '2025-12-24T09:00:00.000Z');

  const remaining = await store.listAuditEvents(null, { limit: 50 });
  const targets = remaining.map((e) => e.target).sort();
  assert.deepEqual(targets, ['boundary', 'recent'], `${label}: boundary and recent events kept`);

  // Batched drain: three old events, limit 2, then the rest.
  await store.appendAuditEvent({ action: 'key.create', target: 'old1', now: '2024-01-01T00:00:00.000Z' });
  await store.appendAuditEvent({ action: 'key.create', target: 'old2', now: '2024-02-01T00:00:00.000Z' });
  await store.appendAuditEvent({ action: 'key.create', target: 'old3', now: '2024-03-01T00:00:00.000Z' });
  const first = await store.pruneAuditEvents({ now, limit: 2 });
  assert.equal(first.removed, 2, `${label}: first batch limited to 2`);
  const second = await store.pruneAuditEvents({ now, limit: 2 });
  assert.equal(second.removed, 1, `${label}: second batch removes the remaining old event`);
  const finalTargets = (await store.listAuditEvents(null, { limit: 50 })).map((e) => e.target).sort();
  assert.deepEqual(finalTargets, ['boundary', 'recent'], `${label}: recent events survive drain`);
}

test('SQLite store: audit_events older than 12 months are pruned', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-retention-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  try {
    await store.init();
    await assertAuditRetentionContract('sqlite', store, { expectsExpiresAt: false });
  } finally {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Firestore store (fake): audit_events older than 12 months are pruned and carry expires_at', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  try {
    await store.init();
    await assertAuditRetentionContract('firestore', store, { expectsExpiresAt: true });
  } finally {
    await store.close();
  }
});
