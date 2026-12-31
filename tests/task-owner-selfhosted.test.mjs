// Self-hosted (TENON_AUTH=off) behaviour for task owner / action-item assignee:
// no members, explicit null is a no-op, non-null writes are rejected, and
// viewer-relative filters require a session.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-task-owner-selfhosted-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_DEV_INSECURE = '1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
delete process.env.TENON_AUTH;
delete process.env.TENON_STORE;

const { server, db } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method, pathname, json) {
  const headers = {};
  let body;
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json: parsed };
}

test('self-hosted: no members, owner/assignee null writes are no-ops, non-null writes rejected', async () => {
  const members = await api('GET', '/api/members');
  assert.equal(members.status, 200, members.text);
  assert.deepEqual(members.json, { members: [], count: 0 });

  const created = await api('POST', '/api/tasks', { title: 'Self task' });
  assert.equal(created.status, 201, created.text);
  const task = created.json.task;
  assert.equal(task.owner_user_id, null);
  assert.equal(task.owner_user, null);

  const createdNull = await api('POST', '/api/tasks', {
    title: 'Self explicit null',
    owner_user_id: null,
  });
  assert.equal(createdNull.status, 201, createdNull.text);
  assert.equal(createdNull.json.task.owner_user_id, null);

  const rejectedCreate = await api('POST', '/api/tasks', {
    title: 'Self owner rejected',
    owner_user_id: 'usr_abc',
  });
  assert.equal(rejectedCreate.status, 400, rejectedCreate.text);
  assert.equal(rejectedCreate.json.code, 'owner_requires_hosted');

  const rejectedPatch = await api('PATCH', `/api/tasks/${task.id}`, {
    owner_user_id: 'usr_abc',
  });
  assert.equal(rejectedPatch.status, 400, rejectedPatch.text);
  assert.equal(rejectedPatch.json.code, 'owner_requires_hosted');

  const noopPatch = await api('PATCH', `/api/tasks/${task.id}`, { owner_user_id: null });
  assert.equal(noopPatch.status, 200, noopPatch.text);
  assert.equal(noopPatch.json.task.owner_user_id, null);

  const itemRejected = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: 'Self item',
    question: 'Q',
    assignee_user_id: 'usr_abc',
  });
  assert.equal(itemRejected.status, 400, itemRejected.text);
  assert.equal(itemRejected.json.code, 'owner_requires_hosted');

  const itemNull = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: 'Self item null',
    question: 'Q',
    assignee_user_id: null,
  });
  assert.equal(itemNull.status, 201, itemNull.text);
  assert.equal(itemNull.json.action_item.assignee_user_id, null);
  assert.equal(itemNull.json.action_item.assignee_user, null);

  const itemDefault = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: 'Self item default',
    question: 'Q',
  });
  // Only one open item per task is allowed by the API; this is a 409, not an owner error.
  assert.equal(itemDefault.status, 409, itemDefault.text);

  const itemId = itemNull.json.action_item.id;
  const assignRejected = await api('POST', `/api/action-items/${itemId}/assign`, {
    assignee_user_id: 'usr_abc',
  });
  assert.equal(assignRejected.status, 400, assignRejected.text);
  assert.equal(assignRejected.json.code, 'owner_requires_hosted');

  const assignNoop = await api('POST', `/api/action-items/${itemId}/assign`, {
    assignee_user_id: null,
  });
  assert.equal(assignNoop.status, 200, assignNoop.text);
  assert.equal(assignNoop.json.action_item.assignee_user_id, null);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.task.owner_user, null);
  assert.equal(detail.json.action_items[0].assignee_user, null);
  const ownerEvents = detail.json.history.filter((e) => e.type.startsWith('task_owner_'));
  assert.equal(ownerEvents.length, 0, 'self-hosted explicit null writes emit no owner events');
});

test('self-hosted: mine/me filters require a session', async () => {
  const goal = await api('POST', '/api/goals', { title: 'Self goal', outcome: 'Outcome' });
  assert.equal(goal.status, 201, goal.text);
  const goalId = goal.json.goal.id;

  for (const pathname of [
    '/api/tasks?mine=1',
    '/api/tasks?owner_user_id=me',
    '/api/queue?mine=1',
    '/api/queue?assignee_user_id=me',
    `/api/goals/${goalId}?mine=1`,
  ]) {
    const r = await api('GET', pathname);
    assert.equal(r.status, 400, `${pathname}: ${r.text}`);
    assert.equal(r.json.code, 'mine_requires_session', pathname);
  }

  const invalid = await api('GET', '/api/tasks?mine=maybe');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.code, 'invalid_filter');

  const ok = await api('GET', '/api/tasks?owner_user_id=usr_abc');
  assert.equal(ok.status, 200, ok.text);
});

test('self-hosted UI hides human-owner controls and counts', async () => {
  const res = await fetch(`${base}/`);
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 200));
  assert.doesNotMatch(text, /Only mine/);
  assert.doesNotMatch(text, /data-mine-toggle/);
  assert.doesNotMatch(text, /name="owner_email"/);
  assert.doesNotMatch(text, />Unassigned</);
  assert.doesNotMatch(text, /Human owners/);
  assert.doesNotMatch(text, />\d+ unowned/);
});
