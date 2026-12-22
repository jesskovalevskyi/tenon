import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-m1-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';
delete process.env.TASKS_STALE_MINUTES;

const { server, db } = await import('../server.mjs');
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

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function makeTask(extra = {}) {
  const r = await api('POST', '/api/tasks', {
    title: uniq('Task'),
    next_check_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.task;
}

async function makeItem(taskId, body = {}) {
  return api('POST', `/api/tasks/${taskId}/action-items`, {
    headline: uniq('Headline'),
    question: 'What should happen?',
    kind: 'info',
    ...body,
  });
}

test('transition to done requires non-empty evidence and leaves the task unchanged on failure', async () => {
  const task = await makeTask();
  const invalid = [
    {},
    { evidence: null },
    { evidence: '' },
    { evidence: '   ' },
    { evidence: {} },
    { evidence: [] },
  ];
  for (const body of invalid) {
    const res = await api('POST', `/api/tasks/${task.id}/transition`, {
      state: 'done',
      ...body,
    });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, /evidence/i);
    const detail = await api('GET', `/api/tasks/${task.id}`);
    assert.equal(detail.json.task.state, 'scheduled');
    assert.ok(
      !detail.json.history.some(
        (e) => e.type === 'task_transitioned' && e.data && e.data.to === 'done'
      )
    );
  }

  const stringEvidence = await api('POST', `/api/tasks/${task.id}/transition`, {
    state: 'done',
    reason: 'shipped',
    evidence: 'PR #123 merged and smoke test passed',
  });
  assert.equal(stringEvidence.status, 200, stringEvidence.text);
  assert.equal(stringEvidence.json.task.state, 'done');
  const detail = await api('GET', `/api/tasks/${task.id}`);
  const doneEvent = detail.json.history.find(
    (e) => e.type === 'task_transitioned' && e.data && e.data.to === 'done'
  );
  assert.equal(doneEvent.data.evidence, 'PR #123 merged and smoke test passed');

  const task2 = await makeTask();
  const objectEvidence = await api('POST', `/api/tasks/${task2.id}/transition`, {
    state: 'done',
    evidence: { run: 42, checks: ['node --test'] },
  });
  assert.equal(objectEvidence.status, 200, objectEvidence.text);
  assert.equal(objectEvidence.json.task.state, 'done');
});

test('stale threshold defaults to 30 minutes and TASKS_STALE_MINUTES overrides it', async () => {
  const hb = await api('GET', '/api/heartbeat');
  assert.equal(hb.status, 200, hb.text);
  assert.equal(hb.json.stale_after_minutes, 30);

  const queue = await api('GET', '/api/queue');
  assert.equal(queue.json.heartbeat.stale_after_minutes, 30);

  const serverUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs')
  ).href;
  const script = `
    import { once } from 'node:events';
    const { server } = await import(${JSON.stringify(serverUrl)});
    if (!server.listening) await once(server, 'listening');
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/heartbeat');
    console.log(JSON.stringify(await res.json()));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      TASKS_DB: path.join(tmpDir, 'override.sqlite'),
      PORT: '0',
      HOST: '127.0.0.1',
      TASKS_STALE_MINUTES: '7',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  assert.equal(code, 0, stderr);
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  const payload = JSON.parse(line);
  assert.equal(payload.stale_after_minutes, 7);
});

test('one open action item per task: second create is 409, deferred still occupies the slot', async () => {
  const task = await makeTask();
  const first = await makeItem(task.id, { dedupe_key: uniq('key') });
  assert.equal(first.status, 201, first.text);
  const item = first.json.action_item;
  assert.equal(first.json.task.state, 'blocked_on_owner');
  assert.equal(first.json.task.action_item_id, item.id);

  const second = await makeItem(task.id, { dedupe_key: uniq('key') });
  assert.equal(second.status, 409, second.text);
  assert.match(second.json.error, /open action item/i);
  assert.equal(second.json.details.existing_action_item_id, item.id);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.action_items.length, 1);

  const deferred = await api('POST', `/api/action-items/${item.id}/defer`, {
    until: new Date(Date.now() + 4 * 3600 * 1000).toISOString(),
  });
  assert.equal(deferred.status, 200, deferred.text);
  assert.equal(deferred.json.action_item.status, 'deferred');

  const whileDeferred = await makeItem(task.id, { dedupe_key: uniq('key') });
  assert.equal(whileDeferred.status, 409, whileDeferred.text);
  assert.equal(whileDeferred.json.details.existing_action_item_id, item.id);

  const answered = await api('POST', `/api/action-items/${item.id}/answer`, {
    answer: 'the info',
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.task.state, 'scheduled');
  assert.equal(answered.json.task.action_item_id, null);

  const afterAnswer = await makeItem(task.id, { dedupe_key: uniq('key') });
  assert.equal(afterAnswer.status, 201, afterAnswer.text);
  assert.equal(afterAnswer.json.task.state, 'blocked_on_owner');
  const detail2 = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(
    detail2.json.action_items.filter((i) => ['open', 'deferred'].includes(i.status)).length,
    1
  );
});

test('transition into blocked_on_owner without an open action item is rejected', async () => {
  const task = await makeTask();
  const res = await api('POST', `/api/tasks/${task.id}/transition`, {
    state: 'blocked_on_owner',
    reason: 'needs a decision',
  });
  assert.equal(res.status, 409, res.text);
  assert.match(res.json.error, /without an open action item/i);
  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.task.state, 'scheduled');
  assert.equal(detail.json.task.action_item_id, null);
  assert.equal(detail.json.action_items.length, 0);
});

test('leaving blocked_on_owner drops the open item and clears action_item_id', async () => {
  const task = await makeTask();
  const created = await makeItem(task.id);
  assert.equal(created.status, 201, created.text);
  const item = created.json.action_item;
  assert.equal(created.json.task.action_item_id, item.id);

  const moved = await api('POST', `/api/tasks/${task.id}/transition`, {
    state: 'scheduled',
    reason: 'no longer blocked',
  });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.task.state, 'scheduled');
  assert.equal(moved.json.task.action_item_id, null);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.action_items.length, 1);
  assert.equal(detail.json.action_items[0].status, 'dropped');
});

test('dedupe: repeated dedupe_key or blocking_event_id returns the same item with 200', async () => {
  const task = await makeTask();
  const key = uniq('dedupe');
  const first = await makeItem(task.id, { dedupe_key: key });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.action_item.dedupe_key, key);

  const repeat = await makeItem(task.id, { dedupe_key: `  ${key}  ` });
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(repeat.json.deduped, true);
  assert.equal(repeat.json.action_item.id, first.json.action_item.id);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.action_items.length, 1);

  const task2 = await makeTask();
  const firstEvent = await makeItem(task2.id, { blocking_event_id: 'evt-1' });
  assert.equal(firstEvent.status, 201, firstEvent.text);
  assert.equal(firstEvent.json.action_item.dedupe_key, `${task2.id}:evt-1`);

  const repeatEvent = await makeItem(task2.id, { blocking_event_id: 'evt-1' });
  assert.equal(repeatEvent.status, 200, repeatEvent.text);
  assert.equal(repeatEvent.json.deduped, true);
  assert.equal(repeatEvent.json.action_item.id, firstEvent.json.action_item.id);
});

test('dedupe: a dedupe_key used by another task is a 409, not a cross-task hit', async () => {
  const taskA = await makeTask();
  const taskB = await makeTask();
  const key = uniq('shared-key');
  const first = await makeItem(taskA.id, { dedupe_key: key });
  assert.equal(first.status, 201, first.text);

  const conflict = await makeItem(taskB.id, { dedupe_key: key });
  assert.equal(conflict.status, 409, conflict.text);
  assert.match(conflict.json.error, /another task/i);
  assert.equal(conflict.json.details.existing_action_item_id, first.json.action_item.id);
  assert.equal(conflict.json.details.task_id, taskA.id);

  const detailB = await api('GET', `/api/tasks/${taskB.id}`);
  assert.equal(detailB.json.action_items.length, 0);
  assert.equal(detailB.json.task.state, 'scheduled');
});
