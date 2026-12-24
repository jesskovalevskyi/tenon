import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateExport } from '../scripts/migrate-sqlite-to-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-misc-goal-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db, store, runMigrations } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}

async function api(method, pathname, body, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

const MISC_ID = 'goal_misc_ws_default';

test('fresh workspace has exactly one Misc goal exposed with is_misc', async () => {
  const list = await api('GET', '/api/goals');
  assert.equal(list.status, 200, list.text);
  const miscGoals = list.json.goals.filter((g) => g.is_misc);
  assert.equal(miscGoals.length, 1);
  const misc = miscGoals[0];
  assert.equal(misc.id, MISC_ID);
  assert.equal(misc.title, 'Misc');
  assert.equal(misc.outcome, 'One-off asks not tied to a goal');
  assert.equal(misc.state, 'active');
  assert.equal(misc.owner_agent, null);
  assert.equal(misc.is_misc, true);

  const only = await api('GET', '/api/goals?system=misc');
  assert.equal(only.status, 200);
  assert.equal(only.json.count, 1);
  assert.equal(only.json.goals[0].id, MISC_ID);

  // Listing again never duplicates Misc.
  const again = await api('GET', '/api/goals');
  assert.equal(again.json.goals.filter((g) => g.is_misc).length, 1);

  // Goal PATCH, state transitions, and normal detail work on Misc.
  const detail = await api('GET', `/api/goals/${MISC_ID}`);
  assert.equal(detail.status, 200, detail.text);
  for (const key of ['goal', 'counts', 'blocked', 'tasks', 'action_items', 'history']) {
    assert.ok(key in detail.json, `detail has ${key}`);
  }
  assert.equal(detail.json.goal.is_misc, true);

  const patched = await api('PATCH', `/api/goals/${MISC_ID}`, { status_note: 'one-off asks only' });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.goal.status_note, 'one-off asks only');
  assert.equal(patched.json.goal.is_misc, true);

  const paused = await api('PATCH', `/api/goals/${MISC_ID}`, { state: 'paused' });
  assert.equal(paused.status, 200, paused.text);
  assert.equal(paused.json.goal.state, 'paused');
  const resumed = await api('PATCH', `/api/goals/${MISC_ID}`, { state: 'active' });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.goal.state, 'active');
});

test('POST /api/tasks keeps goal_id required and accepts the Misc id explicitly', async () => {
  // Existing contract: missing goal_id leaves the task ungoaled; it is never routed to Misc.
  const missing = await api('POST', '/api/tasks', { title: uniq('No goal') });
  assert.equal(missing.status, 201, missing.text);
  assert.equal(missing.json.task.goal_id, null);

  const unknown = await api('POST', '/api/tasks', { title: uniq('Bad goal'), goal_id: 'goal_nope' });
  assert.equal(unknown.status, 400, unknown.text);
  assert.match(unknown.json.error, /Unknown goal_id/);

  const real = await api('POST', '/api/goals', { title: uniq('Real goal'), outcome: 'Real outcome' });
  assert.equal(real.status, 201, real.text);
  const realGoal = real.json.goal;
  assert.equal(realGoal.is_misc, false);

  const inMisc = await api('POST', '/api/tasks', {
    title: uniq('Misc task'), goal_id: MISC_ID, state: 'scheduled', next_check_at: new Date().toISOString(),
  });
  assert.equal(inMisc.status, 201, inMisc.text);
  assert.equal(inMisc.json.task.goal_id, MISC_ID);

  const inReal = await api('POST', '/api/tasks', {
    title: uniq('Real task'), goal_id: realGoal.id, state: 'scheduled', next_check_at: new Date().toISOString(),
  });
  assert.equal(inReal.status, 201, inReal.text);

  // Real goal counts exclude Misc tasks; workspace goal totals include Misc.
  const miscCounts = (await api('GET', `/api/goals/${MISC_ID}`)).json.counts;
  const realCounts = (await api('GET', `/api/goals/${realGoal.id}`)).json.counts;
  assert.equal(miscCounts.tasks_total, 1);
  assert.equal(realCounts.tasks_total, 1);
  const health = await api('GET', '/health');
  assert.equal(health.json.counts.goals, health.json.counts.goals_by_state.active);
  assert.ok(health.json.counts.goals >= 2);
});

test('one-call POST /api/action-items creates task + item atomically in Misc', async () => {
  const goalsBefore = await api('GET', '/api/goals');
  const misc = goalsBefore.json.goals.find((g) => g.is_misc);
  const tasksBefore = (await api('GET', '/api/tasks')).json.count;
  const dk = uniq('launch-tweet');

  const created = await api('POST', '/api/action-items', {
    goal_id: misc.id,
    kind: 'decision',
    headline: 'Approve the launch tweet',
    question: 'Post this from @tenon as written?',
    context: 'Draft is in the task links. 30 seconds.',
    options: ['Post it', 'Revise'],
    recommendation: 'Post it',
    needs_by: '2026-12-24T20:00:00Z',
    if_missed: 'Do not post; hold for the next working block',
    dedupe_key: dk,
    source: 'my-agent',
    task_title: 'Post the launch tweet',
    acceptance: 'Tweet posted or revision applied',
    project: 'launch',
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.deduped, undefined);
  assert.deepEqual(created.json.goal, { id: misc.id, title: 'Misc', is_misc: true });
  assert.equal(created.json.task.goal_id, misc.id);
  assert.equal(created.json.task.state, 'blocked_on_owner');
  assert.equal(created.json.task.title, 'Post the launch tweet');
  assert.equal(created.json.task.acceptance, 'Tweet posted or revision applied');
  assert.equal(created.json.task.owner_agent, 'my-agent');
  assert.equal(created.json.task.project, 'launch');
  assert.equal(created.json.task.action_item_id, created.json.action_item.id);
  assert.equal(created.json.task.next_check_at, null);
  assert.equal(created.json.action_item.status, 'open');
  assert.equal(created.json.action_item.kind, 'decision');
  assert.equal(created.json.action_item.dedupe_key, dk);
  assert.equal(created.json.action_item.task_id, created.json.task.id);
  assert.deepEqual(created.json.action_item.options.map((o) => o.key), ['Post it', 'Revise']);

  // One transaction: no intermediate scheduled state, one task created.
  const tasksAfter = (await api('GET', '/api/tasks')).json.count;
  assert.equal(tasksAfter, tasksBefore + 1);
  const events = (await api('GET', `/api/tasks/${created.json.task.id}`)).json.history;
  assert.equal(events.filter((e) => e.type === 'task_created').length, 1);
  assert.equal(events.find((e) => e.type === 'task_created').data.state, 'blocked_on_owner');
  assert.equal(events.filter((e) => e.type === 'task_transitioned').length, 0);
  assert.equal(events.filter((e) => e.type === 'action_item_created').length, 1);

  // Queue shows the item; goal detail rolls up under Misc.
  const queue = await api('GET', '/api/queue');
  assert.ok(queue.json.items.some((i) => i.id === created.json.action_item.id));
  const detail = await api('GET', `/api/goals/${misc.id}`);
  assert.equal(detail.json.goal.is_misc, true);
  assert.ok(detail.json.tasks.some((t) => t.id === created.json.task.id));
  assert.ok(detail.json.action_items.some((i) => i.id === created.json.action_item.id));
  assert.equal(detail.json.counts.items_open >= 1, true);

  // Repeat dedupe_key: 200, same item, no new task.
  const repeat = await api('POST', '/api/action-items', {
    goal_id: misc.id, headline: 'Duplicate ask', question: 'Again?', dedupe_key: dk,
  });
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(repeat.json.deduped, true);
  assert.equal(repeat.json.action_item.id, created.json.action_item.id);
  assert.equal(repeat.json.task.id, created.json.task.id);
  assert.equal((await api('GET', '/api/tasks')).json.count, tasksAfter);

  // Defaults: task_title = headline, acceptance default, owner_agent = source.
  const defaults = await api('POST', '/api/action-items', {
    goal_id: misc.id, headline: uniq('Default ask'), question: 'Do the thing?', kind: 'info',
  });
  assert.equal(defaults.status, 201, defaults.text);
  assert.equal(defaults.json.task.title, defaults.json.action_item.headline);
  assert.equal(defaults.json.task.acceptance, 'Human answered and the agent applied the answer');
  assert.equal(defaults.json.task.owner_agent, 'api');
  assert.equal(defaults.json.action_item.kind, 'info');
});

test('POST /api/action-items error cases and item validation', async () => {
  const real = await api('POST', '/api/goals', { title: uniq('Error real goal'), outcome: 'O' });

  const missing = await api('POST', '/api/action-items', {
    headline: 'No goal', question: 'Q?',
  });
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.code, 'goal_id_required');

  const blank = await api('POST', '/api/action-items', {
    goal_id: '', headline: 'Blank goal', question: 'Q?',
  });
  assert.equal(blank.status, 400, blank.text);
  assert.equal(blank.json.code, 'goal_id_required');

  const unknown = await api('POST', '/api/action-items', {
    goal_id: 'goal_nope', headline: 'Unknown', question: 'Q?',
  });
  assert.equal(unknown.status, 400, unknown.text);
  assert.match(unknown.json.error, /Unknown goal_id/);

  const wrong = await api('POST', '/api/action-items', {
    goal_id: real.json.goal.id, headline: 'Real goal', question: 'Q?',
  });
  assert.equal(wrong.status, 400, wrong.text);
  assert.equal(wrong.json.code, 'use_task_action_items');

  const noHeadline = await api('POST', '/api/action-items', { goal_id: MISC_ID, question: 'Q?' });
  assert.equal(noHeadline.status, 400, noHeadline.text);

  const noQuestion = await api('POST', '/api/action-items', { goal_id: MISC_ID, headline: 'H' });
  assert.equal(noQuestion.status, 400, noQuestion.text);

  const badDecision = await api('POST', '/api/action-items', {
    goal_id: MISC_ID, headline: 'Bad decision', question: 'Q?', kind: 'decision',
  });
  assert.equal(badDecision.status, 400, badDecision.text);

  const badAction = await api('POST', '/api/action-items', {
    goal_id: MISC_ID, headline: 'Bad action', question: 'Q?', kind: 'action', options: ['nope'],
  });
  assert.equal(badAction.status, 400, badAction.text);

  const longTitle = await api('POST', '/api/action-items', {
    goal_id: MISC_ID, headline: 'Long title', question: 'Q?', task_title: 'x'.repeat(201),
  });
  assert.equal(longTitle.status, 400, longTitle.text);
  assert.match(longTitle.json.error, /task_title/);
});

test('UI: Misc is last in goal list, has normal goal page, filters, and queue goal column', async () => {
  const goal = await api('POST', '/api/goals', {
    title: uniq('UI real goal'), outcome: 'Visible goal', owner_agent: 'agent-a',
  });
  assert.equal(goal.status, 201, goal.text);
  await api('POST', '/api/tasks', {
    title: uniq('UI real task'), goal_id: goal.json.goal.id, state: 'scheduled',
    next_check_at: new Date().toISOString(),
  });

  const created = await api('POST', '/api/action-items', {
    goal_id: MISC_ID, headline: uniq('UI one-off ask'), question: 'Approve?',
    kind: 'decision', options: ['Yes', 'No'], needs_by: new Date(Date.now() + 3600_000).toISOString(),
    dedupe_key: uniq('ui-dk'), source: 'agent-ui',
  });
  assert.equal(created.status, 201, created.text);

  const home = await api('GET', '/');
  assert.equal(home.status, 200);
  const realIdx = home.text.indexOf(goal.json.goal.title);
  const miscIdx = home.text.indexOf('>Misc<');
  assert.ok(realIdx >= 0, 'real goal rendered');
  assert.ok(miscIdx >= 0, 'Misc rendered');
  assert.ok(realIdx < miscIdx, 'Misc appears last');
  assert.match(home.text, /One-off/);

  const goalPage = await api('GET', `/goals/${MISC_ID}`);
  assert.equal(goalPage.status, 200, goalPage.text);
  assert.match(goalPage.text, /One-off asks not tied to a goal\./);
  assert.match(goalPage.text, /UI one-off ask/);

  const workLog = await api('GET', '/work-log');
  assert.equal(workLog.status, 200, workLog.text);
  assert.match(workLog.text, new RegExp(`goal=${encodeURIComponent(MISC_ID)}`));
  assert.match(workLog.text, />Misc</);

  const nextWork = await api('GET', '/next-work');
  assert.equal(nextWork.status, 200, nextWork.text);
  assert.match(nextWork.text, new RegExp(`goal=${encodeURIComponent(MISC_ID)}`));

  const decisions = await api('GET', '/decisions');
  assert.equal(decisions.status, 200, decisions.text);
  assert.match(decisions.text, /goal: <a href="\/goals\/goal_misc_ws_default">Misc<\/a>/);

  // Queue item answers normally; task moves to scheduled.
  const answered = await api('POST', `/api/action-items/${created.json.action_item.id}/answer`, {
    option: 'Yes',
  });
  assert.equal(answered.status, 200, answered.text);
  const task = await api('GET', `/api/tasks/${created.json.task.id}`);
  assert.equal(task.json.task.state, 'scheduled');
  assert.equal(task.json.task.goal_id, MISC_ID);
});

test('export includes Misc; validateExport rejects a second is_misc goal', async () => {
  const exported = await api('GET', '/api/export');
  assert.equal(exported.status, 200, exported.text);
  const miscGoals = exported.json.goals.filter((g) => g.is_misc === true);
  assert.equal(miscGoals.length, 1);
  assert.equal(miscGoals[0].id, MISC_ID);
  assert.equal(validateExport(exported.json).ok, true, validateExport(exported.json).errors.join('; '));

  const dup = structuredClone(exported.json);
  dup.goals.push({ ...miscGoals[0], id: 'goal_misc_second' });
  const validation = validateExport(dup);
  assert.equal(validation.ok, false);
  assert.match(validation.errors.join(' '), /more than one is_misc goal/);
});

test('task moves between Misc and a real goal keep counts and items consistent', async () => {
  const real = await api('POST', '/api/goals', { title: uniq('Move real goal'), outcome: 'O' });
  assert.equal(real.status, 201, real.text);
  const created = await api('POST', '/api/action-items', {
    goal_id: MISC_ID, headline: uniq('Move ask'), question: 'Q?', kind: 'info',
    dedupe_key: uniq('move-dk'),
  });
  assert.equal(created.status, 201, created.text);
  const taskId = created.json.task.id;

  const beforeMisc = (await api('GET', `/api/goals/${MISC_ID}`)).json.counts;
  const beforeReal = (await api('GET', `/api/goals/${real.json.goal.id}`)).json.counts;
  assert.ok(beforeMisc.tasks_total >= 1);

  const moved = await api('PATCH', `/api/tasks/${taskId}`, { goal_id: real.json.goal.id });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.task.goal_id, real.json.goal.id);
  const afterMisc = (await api('GET', `/api/goals/${MISC_ID}`)).json.counts;
  const afterReal = (await api('GET', `/api/goals/${real.json.goal.id}`)).json.counts;
  assert.equal(afterMisc.tasks_total, beforeMisc.tasks_total - 1);
  assert.equal(afterReal.tasks_total, beforeReal.tasks_total + 1);
  assert.equal(afterReal.items_open, beforeReal.items_open + 1);
  const realDetail = await api('GET', `/api/goals/${real.json.goal.id}`);
  assert.ok(realDetail.json.action_items.some((i) => i.id === created.json.action_item.id));

  const back = await api('PATCH', `/api/tasks/${taskId}`, { goal_id: MISC_ID });
  assert.equal(back.status, 200, back.text);
  assert.equal((await api('GET', `/api/goals/${MISC_ID}`)).json.counts.tasks_total, beforeMisc.tasks_total);
});

test('SQLite migration backfills existing workspaces and concurrent ensure is idempotent', async () => {
  // Existing workspace without Misc: remove it, then ensure/run migration repeatedly.
  const legacy = createSqliteStore({ dbPath: path.join(tmpDir, 'legacy.sqlite') });
  await legacy.init();
  await legacy.createWorkspace({ id: 'ws_old', name: 'Old', slug: 'old' });
  legacy.db.prepare('DELETE FROM goals WHERE workspace_id = ?').run('ws_old');
  legacy.db.prepare('DELETE FROM goal_events WHERE workspace_id = ?').run('ws_old');
  const ws = legacy.forWorkspace('ws_old');
  const results = await Promise.all([
    ws.ensureMiscGoal(),
    ws.ensureMiscGoal(),
    ws.ensureMiscGoal(),
  ]);
  assert.deepEqual(new Set(results.map((r) => r.id)), new Set(['goal_misc_ws_old']));
  legacy.runMigrations();
  legacy.ensureMiscGoals();
  const rows = legacy.db.prepare('SELECT * FROM goals WHERE workspace_id = ? AND is_misc = 1').all('ws_old');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'goal_misc_ws_old');
  const events = legacy.db.prepare("SELECT * FROM goal_events WHERE workspace_id = ? AND type = 'goal_created'").all('ws_old');
  assert.equal(events.length, 1);
  await legacy.close();

  // A pre-feature database gains the is_misc column, unique index, and a Misc row.
  const legacyPath = path.join(tmpDir, 'pre-feature.sqlite');
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
      created_by TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE goals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'ws_default',
      title TEXT NOT NULL,
      outcome TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      owner_agent TEXT,
      target_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO workspaces (id, name, slug, created_by, created_at)
      VALUES ('ws_pre', 'Pre', 'pre', 'cli', '2026-12-01T00:00:00.000Z');
    INSERT INTO goals (id, workspace_id, title, outcome, state, created_at, updated_at)
      VALUES ('goal_pre', 'ws_pre', 'Pre goal', 'Outcome', 'active',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  `);
  raw.close();
  const migrated = createSqliteStore({ dbPath: legacyPath });
  await migrated.init();
  const cols = migrated.db.prepare('PRAGMA table_info(goals)').all().map((c) => c.name);
  assert.ok(cols.includes('is_misc'));
  const miscRows = migrated.db.prepare('SELECT * FROM goals WHERE workspace_id = ? AND is_misc = 1').all('ws_pre');
  assert.equal(miscRows.length, 1);
  assert.equal(miscRows[0].id, 'goal_misc_ws_pre');
  const idx = migrated.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_goals_misc'").get();
  assert.ok(idx && /WHERE is_misc = 1/.test(idx.sql));
  migrated.runMigrations();
  assert.equal(migrated.db.prepare('SELECT COUNT(*) AS n FROM goals WHERE workspace_id = ? AND is_misc = 1').get('ws_pre').n, 1);
  await migrated.close();

  // Default workspace has Misc from startup.
  const defaultRows = db.prepare('SELECT * FROM goals WHERE workspace_id = ? AND is_misc = 1').all('ws_default');
  assert.equal(defaultRows.length, 1);
  assert.equal(defaultRows[0].id, MISC_ID);
  runMigrations();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goals WHERE workspace_id = ? AND is_misc = 1').get('ws_default').n, 1);
});
