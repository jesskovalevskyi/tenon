import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { sha256Hex } from '../lib/core.mjs';

async function setup() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  return { fake, store };
}

test('Firestore hitRateLimit: 20 allowed, 21st rejected, window resets', async () => {
  const { fake, store } = await setup();
  const key = 'invite-create:user:usr_1';
  const t0 = '2027-01-01T00:00:00.000Z';

  for (let i = 1; i <= 20; i += 1) {
    const r = await store.hitRateLimit({ key, windowMs: 60_000, max: 20, now: t0 });
    assert.equal(r.allowed, true, `request ${i} should be allowed`);
    assert.equal(r.count, i);
  }

  const denied = await store.hitRateLimit({ key, windowMs: 60_000, max: 20, now: t0 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfter, 60);
  assert.equal(denied.count, 20);

  const doc = fake.__get(`rate_limits/${sha256Hex(key)}`);
  assert.ok(doc, 'limiter writes the rate_limits/<keyHash> document');
  assert.equal(doc.count, 20);

  const t1 = '2027-01-01T00:01:00.000Z';
  const reset = await store.hitRateLimit({ key, windowMs: 60_000, max: 20, now: t1 });
  assert.equal(reset.allowed, true);
  assert.equal(reset.retryAfter, 0);
  assert.equal(reset.count, 1);
});
