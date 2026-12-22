import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import { runMigration, validateExport } from '../scripts/migrate-sqlite-to-firestore.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-hierarchy-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db, store } = await import('../server.mjs');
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

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}
function iso(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString();
}
const DAY = 24 * 60 * 60 * 1000;

async function api(method, pathname, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
  } catch (err) {
    if (err?.cause?.code !== 'ECONNRESET') throw err;
    res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

async function makeGoal(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Goal'), outcome: 'Hierarchy test goal', ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.goal;
}

async function makeTask(extra = {}) {
  const r = await api('POST', '/api/tasks', { title: uniq('Task'), ...extra });
  assert.equal(r.status, 201, r.text);
  return r.json.task;
}

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, parent_id: null, owner_agent: null, next_check_at: iso(DAY),
    condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null,
    created_by: 'api', ...extra,
  };
}

function assertCountInvariants(counts) {
  assert.equal(
    counts.tasks_done + counts.tasks_in_progress + counts.tasks_dropped,
    counts.tasks_total,
    JSON.stringify(counts)
  );
  assert.equal(counts.closed_tasks + counts.tasks_in_progress, counts.tasks_total);
  assert.equal(counts.closed_tasks, counts.tasks_done + counts.tasks_dropped);
}

test('hierarchy: inheritance, rollups, children, queue parent_id, blocked parent_title, derived filter', async () => {
  const goal = await makeGoal();
  const parent = await makeTask({
    goal_id: goal.id, project: 'p1', title: uniq('Parent'), next_check_at: iso(DAY),
  });
  assert.equal(parent.parent_id, null);
  assert.equal(parent.subtasks, null);

  const child1 = await makeTask({ title: uniq('Child1'), parent_id: parent.id });
  assert.equal(child1.parent_id, parent.id);
  assert.equal(child1.goal_id, goal.id, 'inherits goal_id');
  assert.equal(child1.project, 'p1', 'inherits project');

  const child2 = await makeTask({
    title: uniq('Child2'), parent_id: parent.id, goal_id: goal.id, project: 'p1',
  });

  const parentDetail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(parentDetail.status, 200, parentDetail.text);
  assert.deepEqual(parentDetail.json.task.subtasks, {
    total: 2, done: 0, dropped: 0, in_progress: 2, blocked_on_owner: 0, all_closed: false,
  });
  assert.equal(parentDetail.json.children.length, 2);
  assert.deepEqual(
    parentDetail.json.children.map((c) => c.id).sort(),
    [child1.id, child2.id].sort()
  );
  assert.ok(parentDetail.json.children.every((c) => c.parent_id === parent.id && c.subtasks === null));

  const childDetail = await api('GET', `/api/tasks/${child1.id}`);
  assert.equal(childDetail.json.task.parent_id, parent.id);
  assert.equal(childDetail.json.task.subtasks, null);
  assert.deepEqual(childDetail.json.children, []);

  const byParent = await api('GET', `/api/tasks?parent_id=${parent.id}`);
  assert.equal(byParent.json.count, 2);
  assert.ok(byParent.json.tasks.every((t) => t.parent_id === parent.id));

  const byGoal = await api('GET', `/api/tasks?goal_id=${goal.id}`);
  const parentInList = byGoal.json.tasks.find((t) => t.id === parent.id);
  assert.equal(parentInList.subtasks.total, 2);

  // Block child2 on the owner: one queue item with parent_id, one goal blocked item with parent_title.
  const itemRes = await api('POST', `/api/tasks/${child2.id}/action-items`, {
    kind: 'decision', headline: uniq('Child decision'), question: 'Pick?', options: ['Yes', 'No'],
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const queue = await api('GET', '/api/queue');
  assert.equal(queue.json.count, 1);
  assert.equal(queue.json.items[0].id, item.id);
  assert.equal(queue.json.items[0].parent_id, parent.id);
  assert.equal(queue.json.items[0].task_title, child2.title);

  const goalDetail = await api('GET', `/api/goals/${goal.id}`);
  const blocked = goalDetail.json.blocked.find((b) => b.id === item.id);
  assert.ok(blocked);
  assert.equal(blocked.parent_title, parent.title);
  assert.equal(blocked.task_title, child2.title);
  const parentRollup = goalDetail.json.tasks.find((t) => t.id === parent.id);
  assert.deepEqual(parentRollup.subtasks, {
    total: 2, done: 0, dropped: 0, in_progress: 2, blocked_on_owner: 1, all_closed: false,
  });

  // Derived next steps: child leaf and blocked child included, scheduled parent with children excluded.
  const effective = goalDetail.json.goal.next_steps_effective || '';
  assert.match(effective, new RegExp(child2.title));
  assert.doesNotMatch(effective, new RegExp(parent.title));

  assertCountInvariants(goalDetail.json.counts);
  assert.equal(goalDetail.json.counts.tasks_total, 3);
  assert.equal(goalDetail.json.counts.blocked_on_owner, 1);
  assert.equal(goalDetail.json.counts.items_open, 1);
});

test('hierarchy: create/patch/reparent validation and error codes', async () => {
  const g1 = await makeGoal();
  const g2 = await makeGoal();
  const parent = await makeTask({ goal_id: g1.id, project: 'p1', title: uniq('Parent'), next_check_at: iso(DAY) });
  const otherRoot = await makeTask({ goal_id: g1.id, project: 'p1', title: uniq('OtherRoot'), next_check_at: iso(DAY) });
  const otherProjectRoot = await makeTask({ goal_id: g1.id, project: 'p2', title: uniq('OtherProject'), next_check_at: iso(DAY) });

  // invalid type
  let r = await api('POST', '/api/tasks', { title: uniq('Bad'), parent_id: 123 });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'parent_id must be a string or null');
  assert.equal(r.json.code, 'invalid_parent_id');

  // unknown parent (same workspace)
  r = await api('POST', '/api/tasks', { title: uniq('Orphan'), parent_id: 'tsk_missing' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /Unknown parent_id: tsk_missing/);

  // cross-workspace parent id -> 400 Unknown parent_id (no existence leak)
  await store.createWorkspace({ id: 'ws_other_hier', name: 'Other', slug: 'other-hier' });
  const otherWs = store.forWorkspace('ws_other_hier');
  const otherTask = await otherWs.createTask({
    id: 'tsk_other_ws_parent',
    fields: taskFields({ title: 'Other workspace task' }),
    actor: 'api', now: new Date().toISOString(),
  });
  r = await api('POST', '/api/tasks', { title: uniq('CrossWs'), parent_id: otherTask.id });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /Unknown parent_id: tsk_other_ws_parent/);

  // max depth 2
  const child = await makeTask({ title: uniq('Child'), parent_id: parent.id });
  r = await api('POST', '/api/tasks', { title: uniq('Grandchild'), parent_id: child.id });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'max_depth_exceeded');

  // goal mismatch
  r = await api('POST', '/api/tasks', { title: uniq('MismatchGoal'), parent_id: parent.id, goal_id: g2.id });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'parent_goal_mismatch');

  // project mismatch
  r = await api('POST', '/api/tasks', { title: uniq('MismatchProject'), parent_id: parent.id, project: 'p2' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'parent_project_mismatch');

  // terminal parent (done and dropped)
  const doneParent = await makeTask({ goal_id: g1.id, state: 'done', title: uniq('DoneParent') });
  r = await api('POST', '/api/tasks', { title: uniq('UnderDone'), parent_id: doneParent.id });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'parent_is_terminal');
  const droppedParent = await makeTask({ goal_id: g1.id, title: uniq('DroppedParent'), next_check_at: iso(DAY) });
  assert.equal((await api('POST', `/api/tasks/${droppedParent.id}/transition`, { state: 'dropped', reason: 'x' })).status, 200);
  r = await api('POST', '/api/tasks', { title: uniq('UnderDropped'), parent_id: droppedParent.id });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'parent_is_terminal');

  // cycle: self-parent on a leaf
  r = await api('PATCH', `/api/tasks/${child.id}`, { parent_id: child.id });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'parent_cycle');

  // task with children: cannot reparent, change goal, or change project
  r = await api('PATCH', `/api/tasks/${parent.id}`, { parent_id: otherRoot.id });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'task_has_children');
  r = await api('PATCH', `/api/tasks/${parent.id}`, { goal_id: g2.id });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'task_has_children');
  r = await api('PATCH', `/api/tasks/${parent.id}`, { project: 'p2' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'task_has_children');

  // child cannot change goal/project away from parent
  r = await api('PATCH', `/api/tasks/${child.id}`, { project: 'p2' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'parent_project_mismatch');

  // reparent leaf within same goal/project, then detach
  r = await api('PATCH', `/api/tasks/${child.id}`, { parent_id: otherRoot.id });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.parent_id, otherRoot.id);
  let pDetail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(pDetail.json.task.subtasks, null);
  let oDetail = await api('GET', `/api/tasks/${otherRoot.id}`);
  assert.equal(oDetail.json.task.subtasks.total, 1);
  r = await api('PATCH', `/api/tasks/${child.id}`, { parent_id: null });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.parent_id, null);
  oDetail = await api('GET', `/api/tasks/${otherRoot.id}`);
  assert.equal(oDetail.json.task.subtasks, null);

  // reparent into different project is rejected
  r = await api('PATCH', `/api/tasks/${child.id}`, { parent_id: otherProjectRoot.id });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'parent_project_mismatch');

  // max 50 children
  const bigParent = await makeTask({ goal_id: g1.id, title: uniq('BigParent'), next_check_at: iso(DAY) });
  const ws = store.forWorkspace();
  const now = new Date().toISOString();
  for (let i = 0; i < 50; i += 1) {
    await ws.createTask({
      id: `tsk_cap_${i}`,
      fields: taskFields({
        title: `Cap child ${i}`, goal_id: g1.id, parent_id: bigParent.id, next_check_at: iso(DAY),
      }),
      actor: 'api', now,
    });
  }
  r = await api('POST', '/api/tasks', { title: uniq('Cap overflow'), parent_id: bigParent.id });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'too_many_subtasks');
});

test('hierarchy: done guard, last-child bump, drop cascade, counts invariants', async () => {
  const goal = await makeGoal();
  const parent = await makeTask({
    goal_id: goal.id, title: uniq('Parent'), next_check_at: iso(DAY),
  });
  const child1 = await makeTask({ title: uniq('Child1'), parent_id: parent.id, next_check_at: iso(DAY) });
  const child2 = await makeTask({ title: uniq('Child2'), parent_id: parent.id, next_check_at: iso(DAY) });
  const itemRes = await api('POST', `/api/tasks/${child1.id}/action-items`, {
    kind: 'info', headline: uniq('Blocking'), question: 'What?',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  let detail = await api('GET', `/api/goals/${goal.id}`);
  assertCountInvariants(detail.json.counts);
  assert.equal(detail.json.counts.tasks_total, 3);

  // Parent done rejected while children open.
  let r = await api('POST', `/api/tasks/${parent.id}/transition`, {
    state: 'done', evidence: 'parent done', reason: 'all good',
  });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'open_children');
  assert.equal(r.json.details.open_children, 2);

  // Close child1 (blocked -> done allowed; parent stays blocked/scheduled unchanged) -> no bump yet.
  r = await api('POST', `/api/tasks/${child1.id}/transition`, {
    state: 'done', evidence: 'child1 done', reason: 'finished',
  });
  assert.equal(r.status, 200, r.text);
  let parentDetail = await api('GET', `/api/tasks/${parent.id}`);
  assert.ok(Date.parse(parentDetail.json.task.next_check_at) > Date.now(), 'parent next_check_at not bumped yet');
  assert.equal(parentDetail.json.task.subtasks.done, 1);

  // Close last child -> parent scheduled with future next_check_at is bumped to now and event logged.
  const beforeClose = Date.now();
  r = await api('POST', `/api/tasks/${child2.id}/transition`, {
    state: 'done', evidence: 'child2 done', reason: 'finished',
  });
  assert.equal(r.status, 200, r.text);
  parentDetail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(parentDetail.json.task.state, 'scheduled');
  const bumped = Date.parse(parentDetail.json.task.next_check_at);
  assert.ok(bumped >= beforeClose - 5000 && bumped <= Date.now() + 5000, `bumped to now, got ${parentDetail.json.task.next_check_at}`);
  assert.deepEqual(parentDetail.json.task.subtasks, {
    total: 2, done: 2, dropped: 0, in_progress: 0, blocked_on_owner: 0, all_closed: true,
  });
  const parentEvents = await api('GET', `/api/events?task_id=${parent.id}&type=subtasks_complete`);
  assert.equal(parentEvents.json.count, 1);

  // Now parent done is allowed.
  r = await api('POST', `/api/tasks/${parent.id}/transition`, {
    state: 'done', evidence: 'parent evidence', reason: 'all children done',
  });
  assert.equal(r.status, 200, r.text);

  // Drop cascade: parent with scheduled, blocked (open item), and done children.
  const goal2 = await makeGoal();
  const p2 = await makeTask({ goal_id: goal2.id, title: uniq('DropParent'), next_check_at: iso(DAY) });
  const cA = await makeTask({ title: uniq('DropChildA'), parent_id: p2.id, next_check_at: iso(DAY) });
  const cB = await makeTask({ title: uniq('DropChildB'), parent_id: p2.id, next_check_at: iso(DAY) });
  const cC = await makeTask({ title: uniq('DropChildC'), parent_id: p2.id, state: 'done' });
  const cBItemRes = await api('POST', `/api/tasks/${cB.id}/action-items`, {
    kind: 'decision', headline: uniq('Cascade item'), question: 'Pick?', options: ['A', 'B'],
  });
  assert.equal(cBItemRes.status, 201, cBItemRes.text);
  const cBItem = cBItemRes.json.action_item;
  let g2Detail = await api('GET', `/api/goals/${goal2.id}`);
  assertCountInvariants(g2Detail.json.counts);
  assert.equal(g2Detail.json.counts.tasks_total, 4);

  r = await api('POST', `/api/tasks/${p2.id}/transition`, { state: 'dropped', reason: 'abandoned' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.state, 'dropped');
  assert.equal((await api('GET', `/api/tasks/${cA.id}`)).json.task.state, 'dropped');
  const cBDetail = await api('GET', `/api/tasks/${cB.id}`);
  assert.equal(cBDetail.json.task.state, 'dropped');
  assert.equal(cBDetail.json.task.action_item_id, null);
  assert.equal(cBDetail.json.action_items.find((i) => i.id === cBItem.id).status, 'dropped');
  assert.equal(cBDetail.json.action_items.find((i) => i.id === cBItem.id).drop_reason, 'parent dropped');
  assert.equal((await api('GET', `/api/tasks/${cC.id}`)).json.task.state, 'done', 'already done child unchanged');
  const cBEvents = await api('GET', `/api/events?task_id=${cB.id}`);
  assert.ok(cBEvents.json.events.some((e) => e.type === 'task_transitioned' && e.data?.reason === 'parent dropped'));
  assert.ok(cBEvents.json.events.some((e) => e.type === 'action_item_dropped' && e.data?.reason === 'parent dropped'));

  g2Detail = await api('GET', `/api/goals/${goal2.id}`);
  assertCountInvariants(g2Detail.json.counts);
  assert.equal(g2Detail.json.counts.tasks_total, 4);
  assert.equal(g2Detail.json.counts.tasks_done, 1);
  assert.equal(g2Detail.json.counts.tasks_dropped, 3);
  assert.equal(g2Detail.json.counts.tasks_in_progress, 0);
  assert.equal(g2Detail.json.counts.items_open, 0);
  assert.equal(g2Detail.json.counts.items_dropped, 1);
  assert.equal((await api('GET', '/api/queue')).json.items.filter((i) => i.id === cBItem.id).length, 0);
  assert.equal(g2Detail.json.blocked.length, 0);
});

test('hierarchy: PATCH and transition responses include subtasks rollup for parents', async () => {
  const goal = await makeGoal();
  const parent = await makeTask({
    goal_id: goal.id, title: uniq('ShapeParent'), next_check_at: iso(DAY),
  });
  const child = await makeTask({
    title: uniq('ShapeChild'), parent_id: parent.id, next_check_at: iso(DAY),
  });
  const openRollup = {
    total: 1, done: 0, dropped: 0, in_progress: 1, blocked_on_owner: 0, all_closed: false,
  };

  const detail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.task.subtasks, openRollup);

  const renamed = uniq('ShapeParentRenamed');
  let r = await api('PATCH', `/api/tasks/${parent.id}`, { title: renamed });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.title, renamed);
  assert.deepEqual(r.json.task.subtasks, openRollup);

  r = await api('POST', `/api/tasks/${parent.id}/transition`, {
    state: 'waiting_on_condition', reason: 'shape test',
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.state, 'waiting_on_condition');
  assert.deepEqual(r.json.task.subtasks, openRollup);

  // Leaf transition still returns subtasks: null.
  r = await api('POST', `/api/tasks/${child.id}/transition`, {
    state: 'done', evidence: 'child done', reason: 'finished',
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.subtasks, null);

  // Transition response reflects the updated rollup after the child closes.
  r = await api('POST', `/api/tasks/${parent.id}/transition`, {
    state: 'done', evidence: 'all children done', reason: 'finished',
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.task.subtasks, {
    total: 1, done: 1, dropped: 0, in_progress: 0, blocked_on_owner: 0, all_closed: true,
  });
});

test('hierarchy: action-item mutation responses include subtasks rollup for parents', async () => {
  const goal = await makeGoal();
  const parent = await makeTask({
    goal_id: goal.id, title: uniq('AiParent'), next_check_at: iso(DAY),
  });
  const child = await makeTask({
    title: uniq('AiChild'), parent_id: parent.id, next_check_at: iso(DAY),
  });
  const openRollup = {
    total: 1, done: 0, dropped: 0, in_progress: 1, blocked_on_owner: 0, all_closed: false,
  };

  const detail = await api('GET', `/api/tasks/${parent.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.deepEqual(detail.json.task.subtasks, openRollup);

  // POST /api/tasks/:id/action-items
  let r = await api('POST', `/api/tasks/${parent.id}/action-items`, {
    kind: 'info', headline: uniq('AiHeadline'), question: 'What now?',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.task.state, 'blocked_on_owner');
  assert.deepEqual(r.json.task.subtasks, openRollup);
  const item = r.json.action_item;

  // POST /api/action-items/:id/answer
  r = await api('POST', `/api/action-items/${item.id}/answer`, { answer: 'answered' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.state, 'scheduled');
  assert.deepEqual(r.json.task.subtasks, openRollup);

  // POST /api/action-items/:id/drop — dropping the parent cascades the child,
  // and the response reflects the updated rollup.
  r = await api('POST', `/api/tasks/${parent.id}/action-items`, {
    kind: 'info', headline: uniq('AiHeadline'), question: 'Drop me?',
  });
  assert.equal(r.status, 201, r.text);
  const item2 = r.json.action_item;
  r = await api('POST', `/api/action-items/${item2.id}/drop`, { reason: 'not needed' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.state, 'dropped');
  assert.deepEqual(r.json.task.subtasks, {
    total: 1, done: 0, dropped: 1, in_progress: 0, blocked_on_owner: 0, all_closed: true,
  });

  // Leaf action-item responses still return subtasks: null.
  const leaf = await makeTask({ goal_id: goal.id, next_check_at: iso(DAY) });
  r = await api('POST', `/api/tasks/${leaf.id}/action-items`, {
    kind: 'info', headline: uniq('AiLeaf'), question: 'Leaf?',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.task.subtasks, null);
  r = await api('POST', `/api/action-items/${r.json.action_item.id}/answer`, { answer: 'leaf ok' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.task.subtasks, null);
});

test('hierarchy: goal page nesting, auto-expand, hints, breadcrumbs, all tasks tree order', async () => {
  const goal = await makeGoal({ title: uniq('Nested goal') });
  const parent = await makeTask({
    goal_id: goal.id, title: uniq('Story parent'), next_check_at: iso(DAY),
  });
  const kids = [];
  for (let i = 0; i < 5; i += 1) {
    kids.push(await makeTask({
      title: uniq(`Story child ${i}`), parent_id: parent.id,
      state: i < 2 ? 'done' : 'scheduled', next_check_at: iso(DAY),
    }));
  }
  const blockedChild = kids[2];
  const itemRes = await api('POST', `/api/tasks/${blockedChild.id}/action-items`, {
    kind: 'decision', headline: uniq('Child block'), question: 'Choose?', options: ['A', 'B'],
  });
  assert.equal(itemRes.status, 201, itemRes.text);

  // Ready-to-close parent: all children closed, parent still open.
  const readyParent = await makeTask({
    goal_id: goal.id, title: uniq('Ready parent'), next_check_at: iso(DAY),
  });
  const readyKid = await makeTask({ title: uniq('Ready child'), parent_id: readyParent.id, state: 'done' });

  const html = await (await fetch(`${base}/goals/${goal.id}`)).text();

  // Auto-expanded because a child is blocked.
  assert.match(html, new RegExp(`id="progress-task-${parent.id}"`));
  assert.match(html, /<details class="subtasks" open>/);
  assert.match(html, /2\/5 sub-stories done/);
  assert.match(html, /1 sub-story blocked on owner/);
  assert.match(html, /all sub-stories closed, ready to close/);
  assert.match(html, new RegExp(`id="progress-task-${blockedChild.id}"`));
  assert.match(html, /task-child/);
  assert.match(html, new RegExp(`${parent.title}</a> &gt; <a [^>]*>${blockedChild.title}</a>`));
  assert.match(html, new RegExp(itemRes.json.action_item.headline));
  // Ready parent has no blocked child, so its details are collapsed.
  const readySection = html.slice(html.indexOf(`id="progress-task-${readyParent.id}"`), html.indexOf(`id="progress-task-${readyParent.id}"`) + 1600);
  assert.match(readySection, /<details class="subtasks">/);
  assert.doesNotMatch(readySection, /<details class="subtasks" open>/);
  assert.match(html, new RegExp(`id="progress-task-${readyKid.id}"`));
  assert.match(html, /task-child-row/);
  assert.match(html, new RegExp(`class="task-title child"`));

  // Home goal card blocked list uses Parent > Child breadcrumb and links to goal page.
  const home = await (await fetch(`${base}/`)).text();
  const goalCard = home.slice(home.indexOf(`id="goal-${goal.id}"`));
  assert.match(goalCard, new RegExp(`href="/goals/${goal.id}#progress-task-${blockedChild.id}"`));
  assert.match(goalCard, new RegExp(`${parent.title} &gt; ${blockedChild.title}`));
});

test('hierarchy: export/import validation and round-trip preserves parent_id', async () => {
  const goal = await makeGoal();
  const parent = await makeTask({ goal_id: goal.id, project: 'p1', title: uniq('ExportParent'), next_check_at: iso(DAY) });
  const child = await makeTask({ title: uniq('ExportChild'), parent_id: parent.id });

  const exported = await api('GET', '/api/export');
  assert.equal(exported.status, 200, exported.text);
  const data = exported.json;
  assert.equal(data.tasks.find((t) => t.id === parent.id).parent_id, null);
  assert.equal(data.tasks.find((t) => t.id === child.id).parent_id, parent.id);

  const validation = validateExport(data);
  assert.equal(validation.ok, true, validation.errors.join('; '));

  // Missing parent
  const missing = structuredClone(data);
  missing.tasks.find((t) => t.id === child.id).parent_id = 'tsk_missing_parent';
  const missingVal = validateExport(missing);
  assert.equal(missingVal.ok, false);
  assert.match(missingVal.errors.join(' '), /unknown parent_id tsk_missing_parent/);

  // Depth > 2
  const deep = structuredClone(data);
  const childRow = deep.tasks.find((t) => t.id === child.id);
  deep.tasks.push({
    ...childRow, id: 'tsk_grandchild', title: 'Grandchild', parent_id: child.id,
  });
  const deepVal = validateExport(deep);
  assert.equal(deepVal.ok, false);
  assert.match(deepVal.errors.join(' '), /exceeds max depth 2/);

  // Cross-goal parent
  const crossGoal = structuredClone(data);
  const otherGoal = deep.goals[0];
  const secondGoal = { ...otherGoal, id: 'goal_other_hier', title: 'Other goal' };
  crossGoal.goals.push(secondGoal);
  crossGoal.tasks.find((t) => t.id === child.id).goal_id = secondGoal.id;
  const crossVal = validateExport(crossGoal);
  assert.equal(crossVal.ok, false);
  assert.match(crossVal.errors.join(' '), /different goal/);

  // Round-trip into Firestore preserves parent_id.
  const fake = new FakeFirestore();
  const fsStore = await createFirestoreStore({ client: fake });
  await fsStore.init();
  const result = await runMigration({
    store: fsStore, data, workspaceId: 'ws_hier_import', workspaceSlug: 'hier-import',
    ownerEmail: 'owner@example.com', dryRun: false, source: 'export.json', sourceHash: 'h',
  });
  assert.equal(result.counts.tasks, data.tasks.length);
  const importedWs = fsStore.forWorkspace('ws_hier_import');
  const importedChild = await importedWs.getTaskRow(child.id);
  assert.equal(importedChild.parent_id, parent.id);
  const importedParent = await importedWs.getTaskRow(parent.id);
  assert.equal(importedParent.parent_id, null);
  const reexported = await importedWs.exportData();
  assert.equal(reexported.tasks.find((t) => t.id === child.id).parent_id, parent.id);
  const revalidation = validateExport({
    exported_at: new Date().toISOString(),
    version: 'test',
    goals: reexported.goals,
    goal_events: reexported.goal_events,
    tasks: reexported.tasks,
    action_items: reexported.action_items,
    task_events: reexported.task_events,
    heartbeats: reexported.heartbeats,
  });
  assert.equal(revalidation.ok, true, revalidation.errors.join('; '));
});

test('hierarchy: SQLite migration adds parent_id without touching existing task data', async () => {
  const legacyPath = path.join(tmpDir, 'legacy-hier.sqlite');
  const legacy = new DatabaseSync(legacyPath);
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
);`);
  const now = iso(0);
  legacy.prepare(
    `INSERT INTO tasks (id, title, state, project, created_at, updated_at)
     VALUES (?, ?, 'scheduled', 'legacy-proj', ?, ?)`
  ).run('tsk_legacy_hier', 'Legacy task', now, now);
  legacy.close();

  const s = createSqliteStore({ dbPath: legacyPath });
  await s.init();
  const cols = s.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  assert.ok(cols.includes('parent_id'));
  const ws = s.forWorkspace();
  const row = await ws.getTaskRow('tsk_legacy_hier');
  assert.equal(row.title, 'Legacy task');
  assert.equal(row.project, 'legacy-proj');
  assert.equal(row.state, 'scheduled');
  assert.equal(row.parent_id, null);
  const exported = await ws.exportData();
  assert.equal(exported.tasks.length, 1);
  assert.equal(exported.tasks[0].parent_id, null);
  await s.close();
});
