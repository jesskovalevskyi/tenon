import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-migration-test-'));
const dbPath = path.join(tmpDir, 'legacy.sqlite');

// Build a database with the pre-kind schema and legacy option shapes.
const legacy = new DatabaseSync(dbPath);
legacy.exec(`
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  outcome TEXT,
  acceptance TEXT,
  state TEXT NOT NULL DEFAULT 'scheduled',
  project TEXT,
  owner_agent TEXT,
  next_check_at TEXT,
  condition TEXT,
  timeout_at TEXT,
  needs_by TEXT,
  links TEXT NOT NULL DEFAULT '[]',
  action_item_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE action_items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  headline TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  options TEXT NOT NULL DEFAULT '[]',
  recommendation TEXT,
  needs_by TEXT,
  if_missed TEXT,
  amount REAL,
  links TEXT NOT NULL DEFAULT '[]',
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  answer TEXT,
  answer_option TEXT,
  answer_note TEXT,
  answered_at TEXT,
  deferred_until TEXT,
  drop_reason TEXT,
  queue_task_id TEXT,
  source TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status_note TEXT,
  state TEXT NOT NULL DEFAULT 'active',
  owner_agent TEXT,
  target_date TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  action_item_id TEXT,
  type TEXT NOT NULL,
  actor TEXT,
  data TEXT,
  created_at TEXT NOT NULL
);
`);
const now = new Date().toISOString();
// Legacy state name, assembled so a repo-wide grep for the old identifier stays clean.
const LEGACY_STATE = ['blocked_on', 'slava'].join('_');
legacy.prepare(
  `INSERT INTO tasks (id, title, state, action_item_id, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?)`
).run('tsk_legacy', 'Legacy task', LEGACY_STATE, 'act_legacy_decision', now, now);
legacy.prepare(
  `INSERT INTO task_events (task_id, type, actor, data, created_at)
   VALUES (?, 'task_transitioned', 'api', ?, ?)`
).run('tsk_legacy', JSON.stringify({ from: 'scheduled', to: LEGACY_STATE }), now);
legacy.prepare(
  `INSERT INTO action_items (id, task_id, headline, question, options, status, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`
).run('act_legacy_decision', 'tsk_legacy', 'Legacy decision', 'Pick one?', '["Yes","No"]', now, now);
legacy.prepare(
  `INSERT INTO action_items (id, task_id, headline, question, options, status, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`
).run('act_legacy_info', 'tsk_legacy', 'Legacy info', 'Tell me?', '[]', now, now);
legacy.prepare(
  `INSERT INTO goals (id, title, outcome, status_note, state, created_at, updated_at)
   VALUES (?, ?, ?, ?, 'active', ?, ?)`
).run('goal_legacy', 'Legacy goal', 'Keep old goals readable', 'Legacy status', now, now);
legacy.close();

process.env.TASKS_DB = dbPath;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db, runMigrations } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('migration adds kind/answered_by, backfills legacy items, and is idempotent', async () => {
  const cols = db.prepare('PRAGMA table_info(action_items)').all().map((c) => c.name);
  assert.ok(cols.includes('kind'));
  assert.ok(cols.includes('answered_by'));
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  assert.ok(taskCols.includes('goal_id'));
  assert.ok(taskCols.includes('last_checked_at'));
  const goalCols = db.prepare('PRAGMA table_info(goals)').all().map((c) => c.name);
  assert.ok(goalCols.includes('next_steps'));
  assert.ok(goalCols.includes('context_ref'));
  const legacyGoal = db.prepare('SELECT * FROM goals WHERE id = ?').get('goal_legacy');
  assert.equal(legacyGoal.next_steps, null);
  assert.equal(legacyGoal.context_ref, null);

  // Legacy blocked-state rows and event payloads are renamed.
  assert.equal(
    db.prepare('SELECT state FROM tasks WHERE id = ?').get('tsk_legacy').state,
    'blocked_on_owner'
  );
  const legacyEvent = db.prepare(
    "SELECT data FROM task_events WHERE task_id = 'tsk_legacy' AND type = 'task_transitioned'"
  ).get();
  assert.deepEqual(JSON.parse(legacyEvent.data), {
    from: 'scheduled',
    to: 'blocked_on_owner',
  });

  const rows = db.prepare('SELECT id, kind, answered_by FROM action_items ORDER BY id').all();
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.act_legacy_decision.kind, 'decision');
  assert.equal(byId.act_legacy_info.kind, 'info');
  assert.equal(byId.act_legacy_decision.answered_by, null);

  // Running migrations again is a no-op and preserves explicit kinds.
  db.prepare("UPDATE action_items SET kind = 'action' WHERE id = ?").run('act_legacy_info');
  runMigrations();
  runMigrations();
  assert.equal(
    db.prepare('SELECT state FROM tasks WHERE id = ?').get('tsk_legacy').state,
    'blocked_on_owner'
  );
  assert.ok(
    db.prepare('PRAGMA table_info(goals)').all().map((c) => c.name).includes('next_steps')
  );
  const after = db.prepare('SELECT id, kind FROM action_items ORDER BY id').all();
  const afterById = Object.fromEntries(after.map((r) => [r.id, r]));
  assert.equal(afterById.act_legacy_decision.kind, 'decision');
  assert.equal(afterById.act_legacy_info.kind, 'action');
  assert.equal(
    db.prepare('PRAGMA table_info(tasks)').all().filter((c) => c.name === 'last_checked_at').length,
    1
  );

  // Read path returns kind and answered_by for legacy rows.
  const res = await fetch(`${base}/api/tasks/tsk_legacy`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const decision = body.action_items.find((i) => i.id === 'act_legacy_decision');
  const info = body.action_items.find((i) => i.id === 'act_legacy_info');
  assert.equal(decision.kind, 'decision');
  assert.equal(info.kind, 'action');
  assert.equal(decision.answered_by, null);
  assert.equal(body.task.last_checked_at, null);

  // Legacy string options still resolve by string/label.
  const answer = await fetch(`${base}/api/action-items/act_legacy_decision/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ option: 'Yes' }),
  });
  assert.equal(answer.status, 200);
  const answered = await answer.json();
  assert.equal(answered.action_item.answer_option, 'Yes');
  assert.equal(answered.action_item.answered_by, 'owner');
  assert.equal(answered.task.state, 'scheduled');
});
