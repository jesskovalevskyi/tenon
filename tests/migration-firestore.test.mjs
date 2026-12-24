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
import { runMigration, validateExport, buildMigrationPlan } from '../scripts/migrate-sqlite-to-firestore.mjs';
import {
  sha256Hex, goalOut, goalEventOut, taskOut, actionItemOut, eventOut, heartbeatOut, nowIso,
} from '../lib/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'migrate-sqlite-to-firestore.mjs');

function legacyExport() {
  const t0 = '2026-12-01T10:00:00.000Z';
  const t1 = '2026-12-01T11:00:00.000Z';
  return {
    exported_at: t1,
    version: '0.1.0-m0',
    goals: [{
      id: 'goal_legacy', title: 'Legacy goal', outcome: 'Keep old goals readable',
      status_note: 'Legacy status', next_steps: null, state: 'active', owner_agent: 'agent-a',
      target_date: '2026-12-31', created_at: t0, updated_at: t1,
    }],
    goal_events: [{
      id: 1, goal_id: 'goal_legacy', type: 'goal_created', actor: 'api',
      data: { title: 'Legacy goal', state: 'active' }, created_at: t0,
    }],
    tasks: [{
      id: 'tsk_legacy', title: 'Legacy task', outcome: 'Outcome', acceptance: 'Acceptance',
      state: 'blocked_on_owner', project: 'proj', goal_id: 'goal_legacy', owner_agent: 'agent-a',
      next_check_at: null, condition: { text: 'when ready' }, timeout_at: null, needs_by: null,
      last_checked_at: t1, links: ['https://example.com/a'], action_item_id: 'act_open',
      created_by: 'api', created_at: t0, updated_at: t1,
    }],
    action_items: [
      {
        id: 'act_open', task_id: 'tsk_legacy', headline: 'Pick one', question: 'Which?',
        context: 'ctx', options: [{ key: 'yes', label: 'Yes' }], kind: 'decision',
        recommendation: null, needs_by: t1, if_missed: null, amount: null, links: [],
        dedupe_key: 'dup-key', status: 'open', answer: null, answer_option: null,
        answer_note: null, answered_at: null, answered_by: null, deferred_until: null,
        drop_reason: null, queue_task_id: null, source: 'api', created_by: 'api',
        created_at: t0, updated_at: t1,
      },
      {
        id: 'act_dup', task_id: 'tsk_legacy', headline: 'Duplicate', question: 'Which?',
        context: null, options: [], kind: 'info', recommendation: null, needs_by: null,
        if_missed: null, amount: null, links: [], dedupe_key: null, status: 'answered',
        answer: 'done', answer_option: null, answer_note: null, answered_at: t1,
        answered_by: 'owner', deferred_until: null, drop_reason: null, queue_task_id: null,
        source: 'api', created_by: 'api', created_at: t0, updated_at: t1,
      },
    ],
    task_events: [
      { id: 1, task_id: 'tsk_legacy', action_item_id: null, type: 'task_created', actor: 'api', data: { state: 'scheduled', title: 'Legacy task' }, created_at: t0 },
      { id: 2, task_id: 'tsk_legacy', action_item_id: 'act_open', type: 'action_item_created', actor: 'api', data: { headline: 'Pick one', kind: 'decision', dedupe_key: 'dup-key' }, created_at: t1 },
    ],
    heartbeats: [{
      id: 1, ran_at: t1, tasks_checked: 1, transitions: 1, items_created: 1, errors: 0,
      detail: null, note: 'legacy heartbeat', source: 'openclaw-cron',
    }],
  };
}

test('validateExport rejects missing arrays, duplicate ids, and broken references', () => {
  const ok = validateExport(legacyExport());
  assert.equal(ok.ok, true, ok.errors.join('; '));
  const bad = legacyExport();
  delete bad.heartbeats;
  assert.equal(validateExport(bad).ok, false);
  const dup = legacyExport();
  dup.tasks.push({ ...dup.tasks[0] });
  assert.match(validateExport(dup).errors.join(' '), /duplicate task id/);
  const ref = legacyExport();
  ref.action_items[0].task_id = 'missing_task';
  assert.match(validateExport(ref).errors.join(' '), /unknown task_id/);
  const plan = buildMigrationPlan(legacyExport(), { ownerEmail: 'owner@example.com' });
  assert.equal(plan.valid, true);
  assert.equal(plan.locks.action_item_locks, 1);
  assert.equal(plan.locks.task_open_locks, 1);
  assert.equal(plan.duplicates.length, 0);
});

test('migration dry-run is read-only and CLI reports counts', () => {
  const fake = new FakeFirestore();
  const data = legacyExport();
  const plan = buildMigrationPlan(data);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.counts.tasks, 1);
  assert.equal(fake.__dump() && Object.keys(fake.__dump()).length, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-mig-cli-'));
  const file = path.join(tmp, 'export.json');
  fs.writeFileSync(file, JSON.stringify(data));
  try {
    const res = spawnSync(process.execPath, [CLI, '--input', file, '--dry-run', '--owner-email', 'owner@example.com'], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.valid, true);
    assert.equal(out.counts.goals, 1);
    assert.equal(out.counts.action_items, 2);
    assert.equal(out.counts.task_events, 2);
    assert.equal(out.locks.action_item_locks, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('migration apply preserves ids/timestamps/fields, writes locks, and is idempotent', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  const data = legacyExport();
  const sourceHash = sha256Hex(JSON.stringify(data));
  const now = nowIso();
  const result = await runMigration({
    store, data, workspaceId: 'ws_mig', workspaceSlug: 'mig', ownerEmail: 'owner@example.com',
    dryRun: false, source: 'export.json', sourceHash, now,
  });
  assert.equal(result.created_workspace, true);
  assert.equal(result.created_invite, true);
  assert.equal(result.counts.tasks, 1);
  assert.equal(result.duplicates.length, 0);

  const ws = store.forWorkspace('ws_mig');
  const task = await ws.getTaskRow('tsk_legacy');
  assert.equal(task.title, 'Legacy task');
  assert.equal(task.goal_id, 'goal_legacy');
  assert.equal(task.created_at, '2026-12-01T10:00:00.000Z');
  assert.equal(task.updated_at, '2026-12-01T11:00:00.000Z');
  assert.equal(task.last_checked_at, '2026-12-01T11:00:00.000Z');
  assert.deepEqual(JSON.parse(task.links), ['https://example.com/a']);
  assert.deepEqual(JSON.parse(task.condition), { text: 'when ready' });

  const goal = await ws.getGoalRow('goal_legacy');
  assert.equal(goal.title, 'Legacy goal');
  assert.equal(goal.target_date, '2026-12-31');
  assert.equal(goal.created_at, '2026-12-01T10:00:00.000Z');

  const item = await ws.getActionItemRow('act_open');
  assert.equal(item.status, 'open');
  assert.equal(item.dedupe_key, 'dup-key');
  assert.deepEqual(JSON.parse(item.options), [{ key: 'yes', label: 'Yes' }]);

  // Events keep the old integer in legacy_id and carry workspace_id.
  const taskEvents = fake.__dump();
  const teDocs = Object.entries(taskEvents).filter(([k]) => k.startsWith('workspaces/ws_mig/task_events/'));
  const legacyTeDocs = teDocs.filter(([, v]) => v.legacy_id !== undefined && v.legacy_id !== null);
  assert.equal(legacyTeDocs.length, 2);
  assert.deepEqual(legacyTeDocs.map(([, v]) => v.legacy_id).sort(), [1, 2]);
  assert.ok(fake.__get('workspaces/ws_mig/task_events/e_000000000001'));
  assert.ok(fake.__get('workspaces/ws_mig/task_events/e_000000000002'));
  assert.ok(legacyTeDocs.every(([, v]) => v.workspace_id === 'ws_mig'));
  assert.ok(teDocs.some(([, v]) => v.type === 'summary_reconciled'), 'drift repair logged');
  const geDocs = Object.entries(taskEvents).filter(([k]) => k.startsWith('workspaces/ws_mig/goal_events/'));
  assert.equal(geDocs.length, 2);
  assert.equal(geDocs.find(([, v]) => v.legacy_id === 1)[1].legacy_id, 1);
  assert.ok(fake.__get('workspaces/ws_mig/goal_events/ge_000000000001'));
  const hbDocs = Object.entries(taskEvents).filter(([k]) => k.startsWith('workspaces/ws_mig/heartbeats/'));
  assert.equal(hbDocs.length, 1);
  assert.equal(hbDocs[0][1].legacy_id, 1);
  assert.ok(fake.__get('workspaces/ws_mig/heartbeats/hb_000000000001'));

  // Locks: dedupe points at the live item; task-open points at the open item; owner invite lock exists.
  assert.equal(fake.__get(`workspaces/ws_mig/action_item_locks/${sha256Hex('dup-key')}`).item_id, 'act_open');
  assert.equal(fake.__get('workspaces/ws_mig/task_open_locks/tsk_legacy').item_id, 'act_open');
  assert.ok(fake.__get(`workspaces/ws_mig/invite_locks/${sha256Hex('owner@example.com')}`));
  assert.ok(fake.__get('slugs/mig'));

  // Summary and goal counts recomputed from data.
  const summary = await ws.readSummary();
  assert.equal(summary.counts.goals, 2);
  assert.equal(summary.counts.tasks, 1);
  assert.equal(summary.counts.by_state.blocked_on_owner, 1);
  assert.equal(summary.counts.open_action_items, 1);
  assert.equal(summary.queue.length, 1);
  const counts = await ws.goalCounts('goal_legacy');
  assert.equal(counts.tasks_total, 1);
  assert.equal(counts.blocked_on_owner, 1);
  assert.equal(counts.items_open, 1);
  assert.equal(counts.items_answered, 1);
  const queue = await ws.queueRows({});
  assert.equal(queue.length, 1);
  assert.equal(queue[0].id, 'act_open');

  // Migration marker.
  const marker = fake.__get('migrations/sqlite_v2');
  assert.equal(marker.imported_at, now);
  assert.deepEqual(marker.workspace_ids, ['ws_mig']);
  assert.deepEqual(marker.workspace_slugs, ['mig']);
  assert.equal(marker.source_hash, sourceHash);
  assert.equal(marker.counts.tasks, 1);
  assert.equal(marker.counts.api_keys, 0);

  // Second run refuses without --force; with --force it overwrites deterministically.
  await assert.rejects(
    () => runMigration({
      store, data, workspaceId: 'ws_mig', workspaceSlug: 'mig', ownerEmail: 'owner@example.com',
      dryRun: false, source: 'export.json', sourceHash, now: nowIso(),
    }),
    (err) => err.code === 'migration_exists'
  );
  const second = await runMigration({
    store, data, workspaceId: 'ws_mig', workspaceSlug: 'mig', ownerEmail: 'owner@example.com',
    dryRun: false, source: 'export.json', sourceHash, now: nowIso(), force: true,
  });
  assert.equal(second.created_workspace, false);
  assert.equal(second.forced, true);
  assert.equal(second.skipped.tasks, 0);
  const after = fake.__dump();
  const afterLegacyEvents = Object.entries(after)
    .filter(([k, v]) => k.startsWith('workspaces/ws_mig/task_events/') && v.legacy_id !== undefined && v.legacy_id !== null);
  assert.equal(afterLegacyEvents.length, 2);
  assert.equal(Object.keys(after).filter((k) => k.startsWith('workspaces/ws_mig/heartbeats/')).length, 1);
  const summary2 = await ws.readSummary();
  assert.equal(summary2.counts.tasks, 1);
  assert.equal(summary2.counts.open_action_items, 1);
  assert.equal((await ws.queueRows({})).length, 1);
});

test('migration into ws_default keeps the existing default workspace and adds the owner invite', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  const result = await runMigration({
    store, data: legacyExport(), workspaceId: 'ws_default', workspaceSlug: 'default',
    ownerEmail: 'slava@example.com', dryRun: false, source: 'export.json', sourceHash: 'h',
  });
  assert.equal(result.created_workspace, false);
  assert.equal(result.created_invite, true);
  assert.ok(fake.__get('slugs/default'));
  assert.ok(fake.__get(`workspaces/ws_default/invite_locks/${sha256Hex('slava@example.com')}`));
  const ws = store.forWorkspace('ws_default');
  assert.equal((await ws.getTaskRow('tsk_legacy')).title, 'Legacy task');
  assert.equal((await ws.readSummary()).counts.tasks, 1);
});

test('migration dry-run and apply from a live SQLite database', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-mig-sqlite-'));
  const dbPath = path.join(tmp, 'tasks.sqlite');
  try {
    const sqlite = createSqliteStore({ dbPath });
    await sqlite.init();
    const sws = sqlite.forWorkspace();
    const now = nowIso();
    await sws.createGoal({ id: 'goal_s', title: 'SQL goal', outcome: 'O', status_note: null, next_steps: null, state: 'active', owner_agent: null, target_date: null, actor: 'api', now });
    await sws.createTask({ id: 'tsk_s', fields: { title: 'SQL task', outcome: null, acceptance: null, state: 'scheduled', project: null, goal_id: 'goal_s', owner_agent: null, next_check_at: now, condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'api' }, actor: 'api', now });
    await sws.createActionItem('tsk_s', { id: 'act_s', headline: 'H', question: 'Q?', context: null, options: '[]', kind: 'info', recommendation: null, needs_by: null, if_missed: null, amount: null, links: '[]', dedupeKey: 'sql-dedupe', queue_task_id: null, source: 'api', actor: 'api', now });
    await sws.answerActionItem('act_s', { answerText: 'done', answerOption: null, note: null, answeredBy: 'owner', now, kind: 'info' });
    await sws.postHeartbeat({ ranAt: now, tasks_checked: 1, transitions: 1, items_created: 1, errors: 0, detail: null, note: null, source: 'test' });

    // CLI dry-run directly from SQLite.
    const cli = spawnSync(process.execPath, [CLI, '--sqlite', dbPath, '--dry-run', '--owner-email', 'owner@example.com'], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const plan = JSON.parse(cli.stdout);
    assert.equal(plan.valid, true);
    assert.equal(plan.counts.goals, 2);
    assert.equal(plan.counts.tasks, 1);
    assert.equal(plan.counts.action_items, 1);
    assert.equal(plan.counts.heartbeats, 1);
    assert.ok(plan.counts.task_events >= 4);

    const raw = await sws.exportData();
    const data = {
      exported_at: nowIso(),
      version: '0.1.0-m0',
      goals: raw.goals.map(goalOut),
      goal_events: raw.goal_events.map(goalEventOut),
      tasks: raw.tasks.map(taskOut),
      action_items: raw.action_items.map(actionItemOut),
      task_events: raw.task_events.map(eventOut),
      heartbeats: raw.heartbeats.map(heartbeatOut),
    };
    await sqlite.close();

    const fake = new FakeFirestore();
    const store = await createFirestoreStore({ client: fake });
    await store.init();
    const result = await runMigration({
      store, data, workspaceId: 'ws_from_sqlite', workspaceName: 'From SQLite', workspaceSlug: 'from-sqlite',
      dryRun: false, source: dbPath, sourceHash: sha256Hex(JSON.stringify(data)),
    });
    assert.equal(result.created_workspace, true);
    const ws = store.forWorkspace('ws_from_sqlite');
    assert.equal((await ws.getTaskRow('tsk_s')).title, 'SQL task');
    assert.equal((await ws.getActionItemRow('act_s')).status, 'answered');
    assert.equal((await ws.goalCounts('goal_s')).tasks_total, 1);
    assert.equal((await ws.goalCounts('goal_s')).items_answered, 1);
    const sum = await ws.readSummary();
    assert.equal(sum.counts.tasks, 1);
    assert.equal(sum.counts.by_state.scheduled, 1);
    assert.ok(sum.heartbeat, 'summary heartbeat backfilled');
    assert.equal((await ws.listTaskEvents({ taskId: 'tsk_s', limit: 1000 })).length, data.task_events.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('migration rejects duplicate dedupe keys and multiple open items before any write', async () => {
  const dupDedupe = legacyExport();
  dupDedupe.action_items[1].dedupe_key = 'dup-key';
  const validation = validateExport(dupDedupe);
  assert.equal(validation.ok, false);
  assert.match(validation.errors.join(' '), /duplicate dedupe_key dup-key/);
  assert.equal(buildMigrationPlan(dupDedupe).valid, false);

  const dupOpen = legacyExport();
  dupOpen.action_items.push({
    ...dupOpen.action_items[1], id: 'act_open2', status: 'open', dedupe_key: null, task_id: 'tsk_legacy',
  });
  const validation2 = validateExport(dupOpen);
  assert.equal(validation2.ok, false);
  assert.match(validation2.errors.join(' '), /multiple open\/deferred action items/);

  for (const data of [dupDedupe, dupOpen]) {
    const fake = new FakeFirestore();
    const store = await createFirestoreStore({ client: fake });
    await store.init();
    fake.__clearReads();
    await assert.rejects(
      () => runMigration({
        store, data, workspaceId: 'ws_bad', workspaceSlug: 'bad', ownerEmail: 'owner@example.com',
        dryRun: false, source: 'bad.json', sourceHash: 'h', now: nowIso(),
      }),
      (err) => err.errors && err.errors.length > 0
    );
    const docs = Object.keys(fake.__dump()).filter((k) => k.startsWith('workspaces/ws_bad') || k.startsWith('slugs/bad'));
    assert.equal(docs.length, 0, 'no writes before conflict failure');
  }
});

test('migration CLI requires --owner-email for a single-tenant source', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-mig-owner-'));
  const file = path.join(tmp, 'export.json');
  fs.writeFileSync(file, JSON.stringify(legacyExport()));
  try {
    const res = spawnSync(process.execPath, [CLI, '--input', file, '--dry-run'], { encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /owner-email/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('migration imports v1 users, members, and invites but never api_keys', async () => {
  const data = {
    ...legacyExport(),
    workspaces: [{ id: 'ws_default', name: 'Default', slug: 'default', created_at: '2026-12-01T09:00:00.000Z' }],
    users: [{
      id: 'usr_v1', google_sub: 'sub_1', email: 'Owner@Example.com', name: 'Owner',
      created_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z',
    }],
    workspace_members: [{
      workspace_id: 'ws_default', user_id: 'usr_v1', role: 'owner', created_at: '2026-12-01T09:01:00.000Z',
    }],
    invites: [
      {
        id: 'inv_v1', workspace_id: 'ws_default', email: 'pending@example.com', role: 'member',
        invited_by: 'usr_v1', created_at: '2026-12-01T09:02:00.000Z', accepted_at: null, revoked_at: null,
      },
      {
        id: 'inv_old', workspace_id: 'ws_default', email: 'old@example.com', role: 'member',
        invited_by: 'usr_v1', created_at: '2026-12-01T09:03:00.000Z', accepted_at: '2026-12-01T09:04:00.000Z', revoked_at: null,
      },
    ],
  };
  // A bundle carrying api_keys is rejected before any write (spec §4.1/§4.2 step 3).
  const withKeys = {
    ...data,
    api_keys: [{
      id: 'key_v1', workspace_id: 'ws_default', key_hash: 'hash', prefix: 'tnn_abcd1234',
      label: 'agent', created_by: 'usr_v1', created_at: '2026-12-01T09:05:00.000Z',
      last_used_at: null, revoked_at: null,
    }],
  };
  const validation = validateExport(withKeys);
  assert.equal(validation.ok, false);
  assert.match(validation.errors.join(' '), /api_keys must not be included/);
  await assert.rejects(
    () => runMigration({ store: null, data: withKeys, workspaceId: 'ws_default', workspaceSlug: 'default', dryRun: false }),
    /Invalid export: .*api_keys must not be included/
  );

  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  await store.init();
  const result = await runMigration({
    store, data, workspaceId: 'ws_default', workspaceSlug: 'default',
    dryRun: false, source: 'v1.json', sourceHash: 'v1', now: nowIso(),
  });
  assert.equal(result.counts.users, 1);
  assert.equal(result.counts.workspace_members, 1);
  assert.equal(result.counts.invites, 2);
  assert.equal(result.counts.api_keys, 0);
  assert.equal(fake.__get('users/usr_v1').name, 'Owner');
  assert.equal(fake.__get('user_emails/owner@example.com').user_id, 'usr_v1');
  assert.equal(fake.__get('workspaces/ws_default/members/usr_v1').role, 'owner');
  assert.equal(fake.__get('workspaces/ws_default/members/usr_v1').user_id, 'usr_v1');
  assert.equal(fake.__get('workspaces/ws_default/invites/inv_v1').status, 'pending');
  assert.equal(fake.__get('workspaces/ws_default/invites/inv_old').status, 'accepted');
  assert.ok(fake.__get(`workspaces/ws_default/invite_locks/${sha256Hex('pending@example.com')}`));
  assert.equal(fake.__get(`workspaces/ws_default/invite_locks/${sha256Hex('old@example.com')}`), undefined);
  assert.equal(Object.keys(fake.__dump()).filter((k) => k.startsWith('api_keys/')).length, 0);
  const marker = fake.__get('migrations/sqlite_v2');
  assert.deepEqual(marker.workspace_ids, ['ws_default']);
  assert.deepEqual(marker.workspace_slugs, ['default']);
});
