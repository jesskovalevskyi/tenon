// Changelog storage: Firestore collection `changelog_entries` against the
// in-memory fake client (transactional idempotency, published-only listing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import {
  createChangelogService,
  createMemoryChangelogStore,
  validateChangelogEntry,
} from '../lib/changelog.mjs';
import {
  createFirestoreChangelogStore,
  setChangelogFirestoreClientFactory,
} from '../lib/changelog-firestore.mjs';

function entry(overrides = {}) {
  return {
    id: '2026-12-29-d83aede',
    date: '2026-12-29',
    product: 'tasks',
    headline: 'Goal state controls and edit form',
    bullets: ['Mark a goal done, dropped, paused or resumed from the goal page.'],
    link: null,
    sha: 'd83aede',
    published: true,
    ...overrides,
  };
}

test('Firestore store: 201 new, 200 identical, 409 different content, drafts hidden', async () => {
  const fake = new FakeFirestore();
  setChangelogFirestoreClientFactory(async () => fake);
  const store = createFirestoreChangelogStore({ projectId: 'tenon-test' });
  const svc = createChangelogService({ store });
  await svc.init();

  const created = await svc.create(entry());
  assert.equal(created.status, 201);
  assert.equal(created.deduped, false);

  const again = await svc.create(entry());
  assert.equal(again.status, 200);
  assert.equal(again.deduped, true);

  await assert.rejects(
    () => svc.create(entry({ headline: 'Another headline' })),
    (err) => err.status === 409 && err.code === 'changelog_conflict',
  );

  const draft = entry({
    id: '2026-12-30-deadbee',
    date: '2026-12-30',
    headline: '',
    bullets: [],
    published: false,
  });
  const draftRes = await svc.create(draft);
  assert.equal(draftRes.status, 201);

  const list = await svc.list();
  assert.deepEqual(list.map((e) => e.id), ['2026-12-29-d83aede']);

  const doc = fake.__get('changelog_entries/2026-12-29-d83aede');
  assert.ok(doc && doc.created_at, 'document stored under changelog_entries/<id> with created_at');
});

test('Firestore store: retag updates product in place and keeps POST idempotent', async () => {
  const fake = new FakeFirestore();
  setChangelogFirestoreClientFactory(async () => fake);
  const store = createFirestoreChangelogStore({ projectId: 'tenon-test' });
  const svc = createChangelogService({ store });
  await svc.init();
  await svc.create(entry());

  const retagged = await svc.retag({ id: '2026-12-29-d83aede', product: 'flows' });
  assert.equal(retagged.changed, true);
  assert.equal(retagged.entry.product, 'flows');
  const doc = fake.__get('changelog_entries/2026-12-29-d83aede');
  assert.equal(doc.product, 'flows');
  assert.ok(doc.created_at, 'created_at preserved');

  const again = await svc.retag({ id: '2026-12-29-d83aede', product: 'flows' });
  assert.equal(again.changed, false);
  assert.equal(again.deduped, true);

  const repost = await svc.create(entry({ product: 'flows' }));
  assert.equal(repost.status, 200);
  assert.equal(repost.deduped, true);
});

test('service sorts newest first, then insertion order within a date, and filters by product', async () => {
  const store = createMemoryChangelogStore({
    now: (() => {
      let n = 0;
      return () => `2026-12-31T00:00:0${n++}.000Z`;
    })(),
  });
  const svc = createChangelogService({ store });
  await svc.init();
  await svc.create(entry({ id: '2026-12-27-4f29f20', date: '2026-12-27', product: 'crew', headline: 'Crew one', sha: '4f29f20' }));
  await svc.create(entry({ id: '2026-12-29-d83aede', date: '2026-12-29', product: 'tasks', headline: 'Tasks one', sha: 'd83aede' }));
  await svc.create(entry({ id: '2026-12-29-079ab04', date: '2026-12-29', product: 'spaces', headline: 'Spaces one', sha: '079ab04' }));

  const all = await svc.list();
  assert.deepEqual(all.map((e) => e.id), [
    '2026-12-29-d83aede',
    '2026-12-29-079ab04',
    '2026-12-27-4f29f20',
  ]);
  const spaces = await svc.list({ product: 'spaces' });
  assert.deepEqual(spaces.map((e) => e.id), ['2026-12-29-079ab04']);
  await assert.rejects(() => svc.list({ product: 'bad' }), (err) => err.status === 400);
});

test('validation accepts a draft without headline/bullets and rejects bad published entries', () => {
  assert.equal(validateChangelogEntry(entry()).ok, true);
  assert.equal(validateChangelogEntry(entry({ headline: '', bullets: [], published: false })).ok, true);
  assert.equal(validateChangelogEntry(entry({ headline: '', published: true })).ok, false);
  assert.equal(validateChangelogEntry(entry({ bullets: [], published: true })).ok, false);
  assert.equal(validateChangelogEntry(entry({ id: '2026-12-29-D83AEDE' })).ok, false);
});
