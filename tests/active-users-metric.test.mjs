import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { INTERNAL_USER_IDS, INTERNAL_EMAILS } from '../lib/external-workspaces.mjs';
import {
  ACTIVE_USERS_SOURCE,
  ACTIVITY_EVENT_FIELDS,
  clampActiveUserDays,
  computeActiveUsersMetric,
  validateActivityEvent,
} from '../lib/activity-events.mjs';

const SLAVA = INTERNAL_USER_IDS[0];
const IVANNA = INTERNAL_USER_IDS[1];
const NOW = '2027-01-01T00:00:00.000Z';

function event(overrides = {}) {
  const ts = overrides.ts || NOW;
  return {
    user_id: 'usr_ext_a',
    workspace_id: 'ws_ext_a',
    product: 'tenon',
    action: 'task_create',
    ts,
    day: ts.slice(0, 10),
    ...overrides,
  };
}

async function freshSqlite() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-active-users-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  await store.init();
  return {
    kind: 'sqlite',
    store,
    async close() { await store.close(); fs.rmSync(tmp, { recursive: true, force: true }); },
    async record(ev) { return store.recordActivityEvent(ev); },
    async recordMany(evs) { return store.recordActivityEvents(evs); },
    async metric(opts) { return store.getActiveUsersMetric(opts); },
    async list() { return store.listActivityEvents(); },
    async rawRows() {
      return store.db.prepare(
        'SELECT user_id, workspace_id, product, action, ts, day FROM activity_events ORDER BY ts ASC'
      ).all().map((r) => ({ ...r }));
    },
    columnNames() {
      return store.db.prepare('PRAGMA table_info(activity_events)').all().map((c) => c.name);
    },
    async createWorkspace(opts) { return store.createWorkspace(opts); },
    async refreshExternal(now) { return store.refreshExternalWorkspacesMetric({ now }); },
  };
}

async function freshFirestore() {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  return {
    kind: 'firestore',
    store,
    fake,
    async close() { await store.close(); },
    async record(ev) { return store.recordActivityEvent(ev); },
    async recordMany(evs) { return store.recordActivityEvents(evs); },
    async metric(opts) { return store.getActiveUsersMetric(opts); },
    async list() { return store.listActivityEvents(); },
    async rawRows() {
      const out = [];
      for (const [p, data] of fake.__docs.entries()) {
        if (p.startsWith('activity_events/')) out.push({ ...data });
      }
      return out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    },
    columnNames() { return null; },
    async createWorkspace(opts) { return store.createWorkspace(opts); },
    async refreshExternal(now) { return store.refreshExternalWorkspacesMetric({ now }); },
  };
}

test('clampActiveUserDays: default 30, clamp 1..90, junk -> 30', () => {
  assert.equal(clampActiveUserDays(null), 30);
  assert.equal(clampActiveUserDays(undefined), 30);
  assert.equal(clampActiveUserDays('abc'), 30);
  assert.equal(clampActiveUserDays('0'), 1);
  assert.equal(clampActiveUserDays('-5'), 1);
  assert.equal(clampActiveUserDays('91'), 90);
  assert.equal(clampActiveUserDays('30'), 30);
});

test('validateActivityEvent rejects unknown fields, PII-shaped values, bad day/ts/action', () => {
  assert.deepEqual(validateActivityEvent(event()), event());
  assert.throws(() => validateActivityEvent({ ...event(), email: 'a@b.com' }), /Unknown activity event field/);
  assert.throws(() => validateActivityEvent({ ...event(), user_id: 'alice@example.com' }), /opaque identifier/);
  assert.throws(() => validateActivityEvent({ ...event(), user_id: 'Alice Smith' }), /opaque identifier/);
  assert.throws(() => validateActivityEvent({ ...event(), user_id: '203.0.113.5' }), /opaque identifier/);
  assert.throws(() => validateActivityEvent({ ...event(), user_id: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' }), /opaque identifier/);
  assert.throws(() => validateActivityEvent({ ...event(), user_id: 'Bearer abcdef' }), /opaque identifier/);
  assert.throws(() => validateActivityEvent({ ...event(), workspace_id: 'ws@example.com' }), /opaque identifier/);
  assert.throws(() => validateActivityEvent({ ...event(), product: 'unknown' }), /product must be one of/);
  assert.throws(() => validateActivityEvent({ ...event(), action: 'workforce_write' }), /action must be one of/);
  assert.throws(() => validateActivityEvent({ ...event(), day: '2026-12-31' }), /day must match/);
  assert.throws(() => validateActivityEvent({ ...event(), ts: 'not-a-date' }), /ts must be/);
  const missing = event();
  delete missing.day;
  assert.throws(() => validateActivityEvent(missing), /Missing activity event field: day/);
  // workspace_id may be null (e.g. context4 events without a workspace).
  assert.equal(validateActivityEvent(event({ workspace_id: null })).workspace_id, null);
});

for (const kind of ['sqlite', 'firestore']) {
  const make = kind === 'sqlite' ? freshSqlite : freshFirestore;

  test(`[${kind}] 30d boundary: 29d in, exactly 30d in, 31d out; future out`, async () => {
    const env = await make();
    try {
      await env.recordMany([
        event({ user_id: 'usr_29d', ts: '2026-12-03T00:00:00.000Z' }),
        event({ user_id: 'usr_30d', ts: '2026-12-02T00:00:00.000Z' }),
        event({ user_id: 'usr_31d', ts: '2026-12-01T00:00:00.000Z' }),
        event({ user_id: 'usr_future', ts: '2027-01-02T00:00:00.000Z' }),
      ]);
      const m = await env.metric({ days: 30, now: NOW });
      assert.equal(m.count, 2, JSON.stringify(m));
      assert.equal(m.window_start, '2026-12-02T00:00:00.000Z');
      assert.equal(m.computed_at, NOW);
      assert.equal(m.as_of, NOW);
      assert.equal(m.days, 30);
      assert.equal(m.source, ACTIVE_USERS_SOURCE);
    } finally { await env.close(); }
  });

  test(`[${kind}] dedupe: many events from one user count once`, async () => {
    const env = await make();
    try {
      await env.recordMany([
        event({ action: 'task_create', ts: '2026-12-28T10:00:00.000Z' }),
        event({ action: 'task_update', ts: '2026-12-29T10:00:00.000Z' }),
        event({ action: 'task_transition', ts: '2026-12-30T10:00:00.000Z' }),
        event({ action: 'goal_create', ts: '2026-12-30T11:00:00.000Z' }),
        event({ action: 'action_item_answer', ts: '2026-12-31T10:00:00.000Z' }),
      ]);
      const m = await env.metric({ days: 30, now: NOW });
      assert.equal(m.count, 1);
      assert.deepEqual(m.by_workspace, [{ workspace_id: 'ws_ext_a', count: 1 }]);
      assert.deepEqual(m.by_product, [{ product: 'tenon', count: 1 }]);
    } finally { await env.close(); }
  });

  test(`[${kind}] per-workspace and per-product distinct breakdowns`, async () => {
    const env = await make();
    try {
      await env.recordMany([
        event({ user_id: 'usr_a', workspace_id: 'ws_1', product: 'tenon', action: 'task_create', ts: '2026-12-28T00:00:00.000Z' }),
        event({ user_id: 'usr_a', workspace_id: 'ws_1', product: 'tenon', action: 'task_update', ts: '2026-12-29T00:00:00.000Z' }),
        event({ user_id: 'usr_b', workspace_id: 'ws_1', product: 'context4', action: 'context_load', ts: '2026-12-29T01:00:00.000Z' }),
        event({ user_id: 'usr_a', workspace_id: 'ws_2', product: 'tenon', action: 'goal_create', ts: '2026-12-30T00:00:00.000Z' }),
        event({ user_id: 'usr_c', workspace_id: null, product: 'context4', action: 'context_load', ts: '2026-12-30T01:00:00.000Z' }),
      ]);
      const m = await env.metric({ days: 30, now: NOW });
      assert.equal(m.count, 3);
      assert.deepEqual(m.by_workspace, [
        { workspace_id: null, count: 1 },
        { workspace_id: 'ws_1', count: 2 },
        { workspace_id: 'ws_2', count: 1 },
      ]);
      assert.deepEqual(m.by_product, [
        { product: 'tenon', count: 1 },
        { product: 'context4', count: 2 },
      ]);
    } finally { await env.close(); }
  });

  test(`[${kind}] internal user ids are excluded and emails are never stored`, async () => {
    const env = await make();
    try {
      await env.recordMany([
        event({ user_id: SLAVA, ts: '2026-12-28T00:00:00.000Z' }),
        event({ user_id: IVANNA, ts: '2026-12-29T00:00:00.000Z' }),
        event({ user_id: 'usr_external_1', ts: '2026-12-30T00:00:00.000Z' }),
      ]);
      const m = await env.metric({ days: 30, now: NOW });
      assert.equal(m.count, 1);
      assert.deepEqual(m.by_workspace, [{ workspace_id: 'ws_ext_a', count: 1 }]);
      const serialized = JSON.stringify(m);
      assert.doesNotMatch(serialized, /@/);
      assert.doesNotMatch(serialized, new RegExp(INTERNAL_EMAILS[0].replace('.', '\\.'), 'i'));
      for (const uid of INTERNAL_USER_IDS) assert.ok(!serialized.includes(uid), 'metric response must not include user ids');

      const rows = await env.rawRows();
      assert.equal(rows.length, 3);
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
      }
      const rawSerialized = JSON.stringify(rows);
      assert.doesNotMatch(rawSerialized, /@/);
      assert.ok(!rawSerialized.includes('email'));
      assert.ok(!rawSerialized.includes('user-agent'));
      assert.ok(!rawSerialized.includes('request_body'));
      if (env.columnNames()) {
        assert.deepEqual(env.columnNames().sort(), [...ACTIVITY_EVENT_FIELDS].sort());
      }
      const listed = await env.list();
      assert.equal(listed.length, 3);
      for (const row of listed) {
        assert.deepEqual(Object.keys(row).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
      }
    } finally { await env.close(); }
  });

  test(`[${kind}] days clamp and window_start reflect the requested window`, async () => {
    const env = await make();
    try {
      await env.recordMany([
        event({ user_id: 'usr_10d', ts: '2026-12-22T00:00:00.000Z' }),
        event({ user_id: 'usr_60d', ts: '2026-11-02T00:00:00.000Z' }),
        event({ user_id: 'usr_80d', ts: '2026-10-13T00:00:00.000Z' }),
      ]);
      const d1 = await env.metric({ days: 0, now: NOW });
      assert.equal(d1.days, 1);
      assert.equal(d1.count, 0);
      const d90 = await env.metric({ days: 999, now: NOW });
      assert.equal(d90.days, 90);
      assert.equal(d90.count, 3);
      const d30 = await env.metric({ days: 30, now: NOW });
      assert.equal(d30.count, 1);
    } finally { await env.close(); }
  });

  test(`[${kind}] reconciliation baseline: 9 external owners across 13 live workspaces`, async () => {
    const env = await make();
    try {
      const owners = [];
      for (let i = 1; i <= 9; i += 1) owners.push(`usr_baseline_ext_${i}`);
      // 13 live external workspaces: owners 1..4 own two each, owners 5..9 own one.
      let n = 0;
      for (let i = 0; i < 9; i += 1) {
        const count = i < 4 ? 2 : 1;
        for (let j = 0; j < count; j += 1) {
          n += 1;
          await env.createWorkspace({
            id: `ws_baseline_${n}`,
            name: `Baseline ${n}`,
            slug: `baseline-${n}`,
            ownerUserId: owners[i],
            now: '2026-12-01T00:00:00.000Z',
          });
        }
      }
      // Internal workspaces exist but must not count as external live workspaces.
      await env.createWorkspace({ id: 'ws_main', name: 'Main', slug: 'main', ownerUserId: SLAVA, now: '2026-12-01T00:00:00.000Z' });
      await env.createWorkspace({ id: 'ws_ivanna', name: 'Ivanna', slug: 'ivanna', ownerUserId: IVANNA, now: '2026-12-01T00:00:00.000Z' });

      const ext = await env.refreshExternal('2027-01-01T00:00:00.000Z');
      assert.equal(ext.count, 9);
      assert.equal(ext.live_workspaces, 13);
      assert.equal(ext.internal_excluded, 2);

      await env.recordMany(owners.map((uid, i) => event({
        user_id: uid,
        workspace_id: `ws_baseline_${i + 1}`,
        ts: `2026-12-2${i % 9}T00:00:00.000Z`,
      })));
      await env.record(event({ user_id: SLAVA, workspace_id: 'ws_main', ts: '2026-12-30T00:00:00.000Z' }));

      const active = await env.metric({ days: 30, now: NOW });
      assert.equal(active.count, ext.count, 'active users reconcile with external-workspaces count');
      assert.equal(active.by_product[0].product, 'tenon');
      assert.equal(active.by_product[0].count, 9);
    } finally { await env.close(); }
  });
}

test('computeActiveUsersMetric pure function excludes internal and filters window', () => {
  const m = computeActiveUsersMetric([
    event({ user_id: 'usr_1', ts: '2026-12-20T00:00:00.000Z' }),
    event({ user_id: 'usr_1', ts: '2026-12-21T00:00:00.000Z' }),
    event({ user_id: SLAVA, ts: '2026-12-20T00:00:00.000Z' }),
  ], { days: 30, now: NOW });
  assert.equal(m.count, 1);
});
