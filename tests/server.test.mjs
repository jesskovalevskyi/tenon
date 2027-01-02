import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-server-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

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

async function api(method, pathname, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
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

async function formPost(pathname, fields, opts = {}) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(opts.headers || {}),
    },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function makeTask(extra = {}) {
  const r = await api('POST', '/api/tasks', { title: uniq('Task'), ...extra });
  assert.equal(r.status, 201, r.text);
  return r.json.task;
}

async function makeItem(taskId, body) {
  return api('POST', `/api/tasks/${taskId}/action-items`, {
    headline: uniq('Headline'),
    question: 'What should happen?',
    ...body,
  });
}

function eventTypes(events) {
  return events.map((e) => e.type);
}

test('kind derivation, validation, and option normalization', async () => {
  const t1 = await makeTask();
  const r1 = await makeItem(t1.id, { options: ['Alpha', 'Beta'] });
  assert.equal(r1.status, 201, r1.text);
  assert.equal(r1.json.action_item.kind, 'decision');
  assert.deepEqual(r1.json.action_item.options, [
    { key: 'Alpha', label: 'Alpha' },
    { key: 'Beta', label: 'Beta' },
  ]);

  const t2 = await makeTask();
  const r2 = await makeItem(t2.id, {});
  assert.equal(r2.status, 201, r2.text);
  assert.equal(r2.json.action_item.kind, 'info');
  assert.deepEqual(r2.json.action_item.options, []);

  const t3 = await makeTask();
  const r3 = await makeItem(t3.id, { kind: 'action' });
  assert.equal(r3.status, 201, r3.text);
  assert.equal(r3.json.action_item.kind, 'action');

  const t4 = await makeTask();
  const r4 = await makeItem(t4.id, {
    kind: 'decision',
    options: [
      { key: 'yes', label: 'Yes', consequence: 'Ship it', recommended: true },
      'No',
    ],
  });
  assert.equal(r4.status, 201, r4.text);
  assert.deepEqual(r4.json.action_item.options, [
    { key: 'yes', label: 'Yes', consequence: 'Ship it', recommended: true },
    { key: 'No', label: 'No' },
  ]);

  const t5 = await makeTask();
  assert.equal((await makeItem(t5.id, { kind: 'bogus' })).status, 400);
  assert.equal((await makeItem(t5.id, { kind: 'decision' })).status, 400);
  assert.equal((await makeItem(t5.id, { kind: 'decision', options: [] })).status, 400);
  assert.equal(
    (await makeItem(t5.id, { kind: 'decision', options: ['1', '2', '3', '4', '5'] })).status,
    400
  );
  assert.equal((await makeItem(t5.id, { kind: 'action', options: ['x'] })).status, 400);
  assert.equal((await makeItem(t5.id, { kind: 'info', options: ['x'] })).status, 400);
  assert.equal(
    (await makeItem(t5.id, {
      kind: 'decision',
      options: [
        { key: 'dup', label: 'One' },
        { key: 'dup', label: 'Two' },
      ],
    })).status,
    400
  );
});

test('decision answer by option moves task to scheduled and logs both events', async () => {
  const task = await makeTask();
  const created = await makeItem(task.id, {
    kind: 'decision',
    options: [
      { key: 'yes', label: 'Yes, ship it', recommended: true },
      { key: 'no', label: 'No, wait' },
    ],
  });
  const item = created.json.action_item;

  const answered = await api('POST', `/api/action-items/${item.id}/answer`, { option: 'yes' });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.action_item.status, 'answered');
  assert.equal(answered.json.action_item.answer_option, 'yes');
  assert.equal(answered.json.action_item.answer, 'option: yes');
  assert.equal(answered.json.action_item.answered_by, 'owner');
  assert.ok(answered.json.action_item.answered_at);

  assert.equal(answered.json.task.state, 'scheduled');
  assert.equal(answered.json.task.action_item_id, null);
  assert.ok(answered.json.task.next_check_at);
  assert.notEqual(answered.json.task.state, 'done');

  const detail = await api('GET', `/api/tasks/${task.id}`);
  const answeredEvent = detail.json.history.find((e) => e.type === 'action_item_answered');
  assert.deepEqual(answeredEvent.data, {
    kind: 'decision',
    option: 'yes',
    answer: 'option: yes',
  });
  const transitioned = detail.json.history.find(
    (e) => e.type === 'task_transitioned' && e.data && e.data.reason === 'action item answered'
  );
  assert.ok(transitioned);
  assert.equal(transitioned.data.from, 'blocked_on_owner');
  assert.equal(transitioned.data.to, 'scheduled');
  assert.equal(transitioned.data.action_item_id, item.id);

  // Submitting a label for a legacy-style option normalizes to its key.
  const task2 = await makeTask();
  const created2 = await makeItem(task2.id, {
    kind: 'decision',
    options: [{ key: 'k1', label: 'Friendly label' }],
  });
  const labelAnswer = await api('POST', `/api/action-items/${created2.json.action_item.id}/answer`, {
    option: 'Friendly label',
  });
  assert.equal(labelAnswer.status, 200, labelAnswer.text);
  assert.equal(labelAnswer.json.action_item.answer_option, 'k1');
});

test('decision Other free text, action I did it, info text answer', async () => {
  const t1 = await makeTask();
  const d = await makeItem(t1.id, { kind: 'decision', options: ['A', 'B'] });
  const dAns = await api('POST', `/api/action-items/${d.json.action_item.id}/answer`, {
    answer: '  Something else  ',
  });
  assert.equal(dAns.status, 200, dAns.text);
  assert.equal(dAns.json.action_item.answer, 'Something else');
  assert.equal(dAns.json.action_item.answer_option, null);
  assert.equal(dAns.json.action_item.status, 'answered');
  assert.equal(dAns.json.task.state, 'scheduled');

  const t2 = await makeTask();
  const a = await makeItem(t2.id, { kind: 'action' });
  const aAns = await api('POST', `/api/action-items/${a.json.action_item.id}/answer`, {
    note: 'did it in chat',
  });
  assert.equal(aAns.status, 200, aAns.text);
  assert.equal(aAns.json.action_item.answer, 'done');
  assert.equal(aAns.json.action_item.answer_note, 'did it in chat');
  assert.equal(aAns.json.action_item.answered_by, 'owner');
  assert.equal(aAns.json.task.state, 'scheduled');

  // An action answer with reply text stores that text and sends the task back to the agent.
  const t2b = await makeTask();
  const a2 = await makeItem(t2b.id, { kind: 'action' });
  const beforeReply = Date.now();
  const a2Ans = await api('POST', `/api/action-items/${a2.json.action_item.id}/answer`, {
    answer: '  Bought example.org instead  ',
  });
  assert.equal(a2Ans.status, 200, a2Ans.text);
  assert.equal(a2Ans.json.action_item.answer, 'Bought example.org instead');
  assert.equal(a2Ans.json.action_item.answer_option, null);
  assert.equal(a2Ans.json.action_item.answer_note, null);
  assert.equal(a2Ans.json.task.state, 'scheduled');
  assert.equal(a2Ans.json.task.action_item_id, null);
  assert.ok(Date.parse(a2Ans.json.task.next_check_at) >= beforeReply - 1000);
  const a2Detail = await api('GET', `/api/tasks/${t2b.id}`);
  assert.equal(a2Detail.json.action_items[0].answer, 'Bought example.org instead');
  const a2Event = a2Detail.json.history.find((e) => e.type === 'action_item_answered');
  assert.equal(a2Event.data.kind, 'action');
  assert.equal(a2Event.data.answer, 'Bought example.org instead');
  const a2Transition = a2Detail.json.history.find(
    (e) => e.type === 'task_transitioned' && e.data && e.data.reason === 'action item answered'
  );
  assert.ok(a2Transition);
  assert.equal(a2Transition.data.to, 'scheduled');

  // A present but blank action answer is rejected, not defaulted to done.
  const t2c = await makeTask();
  const a3 = await makeItem(t2c.id, { kind: 'action' });
  const a3Ans = await api('POST', `/api/action-items/${a3.json.action_item.id}/answer`, {
    answer: '   ',
  });
  assert.equal(a3Ans.status, 400, a3Ans.text);
  assert.equal(a3Ans.json.code, 'empty_answer');
  const a3Detail = await api('GET', `/api/tasks/${t2c.id}`);
  assert.equal(a3Detail.json.action_items[0].status, 'open');
  assert.equal(a3Detail.json.action_items[0].answer, null);
  assert.equal(a3Detail.json.task.state, 'blocked_on_owner');

  // An explicit done answer keeps the same behavior.
  const t2d = await makeTask();
  const a4 = await makeItem(t2d.id, { kind: 'action' });
  const a4Ans = await api('POST', `/api/action-items/${a4.json.action_item.id}/answer`, {
    answer: 'done',
  });
  assert.equal(a4Ans.status, 200, a4Ans.text);
  assert.equal(a4Ans.json.action_item.answer, 'done');
  assert.equal(a4Ans.json.task.state, 'scheduled');

  const t3 = await makeTask();
  const i = await makeItem(t3.id, { kind: 'info' });
  const iAns = await api('POST', `/api/action-items/${i.json.action_item.id}/answer`, {
    answer: 'the info you asked for',
  });
  assert.equal(iAns.status, 200, iAns.text);
  assert.equal(iAns.json.action_item.answer, 'the info you asked for');
  assert.equal(iAns.json.action_item.answer_option, null);
  assert.equal(iAns.json.task.state, 'scheduled');
});

test('answer validation: empty, unknown option, info option, too long, double answer', async () => {
  const task = await makeTask();
  const item = (await makeItem(task.id, { kind: 'decision', options: ['A', 'B'] })).json.action_item;

  assert.equal(
    (await api('POST', `/api/action-items/${item.id}/answer`, { answer: '   ' })).status,
    400
  );
  assert.equal(
    (await api('POST', `/api/action-items/${item.id}/answer`, {})).status,
    400
  );
  assert.equal(
    (await api('POST', `/api/action-items/${item.id}/answer`, { option: 'C' })).status,
    400
  );
  assert.equal(
    (await api('POST', `/api/action-items/${item.id}/answer`, {
      option: 'A',
      answer: 'both',
    })).status,
    400
  );
  assert.equal(
    (await api('POST', `/api/action-items/${item.id}/answer`, { answer: 'x'.repeat(4001) })).status,
    400
  );

  const infoTask = await makeTask();
  const info = (await makeItem(infoTask.id, { kind: 'info' })).json.action_item;
  assert.equal(
    (await api('POST', `/api/action-items/${info.id}/answer`, { option: 'A' })).status,
    400
  );
  assert.equal(
    (await api('POST', `/api/action-items/${info.id}/answer`, { answer: '' })).status,
    400
  );

  const actionTask = await makeTask();
  const action = (await makeItem(actionTask.id, { kind: 'action' })).json.action_item;
  assert.equal(
    (await api('POST', `/api/action-items/${action.id}/answer`, { option: 'A' })).status,
    400
  );
  assert.equal(
    (await api('POST', `/api/action-items/${action.id}/answer`, { answer: 'x'.repeat(4001) })).status,
    400
  );

  // Failed validation leaves the item open and the task blocked.
  const still = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(still.json.action_items[0].status, 'open');
  assert.equal(still.json.task.state, 'blocked_on_owner');

  const ok = await api('POST', `/api/action-items/${item.id}/answer`, { option: 'A' });
  assert.equal(ok.status, 200, ok.text);
  const again = await api('POST', `/api/action-items/${item.id}/answer`, { option: 'B' });
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.error, 'Action item is already answered');
});

test('answering an item whose task already left blocked_on_owner only records the answer', async () => {
  const task = await makeTask();
  const item = (await makeItem(task.id, { kind: 'info' })).json.action_item;
  const before = (await api('GET', `/api/tasks/${task.id}`)).json.task;
  const nextCheck = before.next_check_at;
  db.prepare("UPDATE tasks SET state = 'scheduled' WHERE id = ?").run(task.id);

  const res = await api('POST', `/api/action-items/${item.id}/answer`, { answer: 'late answer' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.action_item.status, 'answered');
  assert.equal(res.json.task.state, 'scheduled');
  assert.equal(res.json.task.next_check_at, nextCheck);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.ok(detail.json.history.some((e) => e.type === 'action_item_answered'));
  assert.equal(
    detail.json.history.some(
      (e) => e.type === 'task_transitioned' && e.data && e.data.reason === 'action item answered'
    ),
    false
  );
});

test('UI defer and drop: presets, hidden from queue, reason required', async () => {
  const task = await makeTask();
  const item = (await makeItem(task.id, { kind: 'decision', options: ['A', 'B'] })).json.action_item;

  const badDefer = await formPost(`/ui/action-items/${item.id}/defer`, {
    defer_hours: '0',
    return: '/',
  });
  assert.equal(badDefer.status, 303);
  assert.match(badDefer.headers.get('location'), /flash=bad_defer/);

  const deferred = await formPost(`/ui/action-items/${item.id}/defer`, {
    defer_hours: '24',
    return: '/',
  });
  assert.equal(deferred.status, 303);
  assert.equal(deferred.headers.get('location'), `/?flash=deferred&item=${item.id}`);

  const afterDefer = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(afterDefer.json.action_items[0].status, 'deferred');
  assert.ok(afterDefer.json.action_items[0].deferred_until);
  const hours = (Date.parse(afterDefer.json.action_items[0].deferred_until) - Date.now()) / 3600000;
  assert.ok(hours > 23.5 && hours <= 24.1, `deferred_until ~24h, got ${hours}`);
  assert.equal(afterDefer.json.task.state, 'blocked_on_owner');

  const queue = await api('GET', '/api/queue');
  assert.equal(queue.json.items.some((i) => i.id === item.id), false);

  const dropEmpty = await formPost(`/ui/action-items/${item.id}/drop`, {
    reason: '   ',
    return: '/',
  });
  assert.equal(dropEmpty.status, 303);
  assert.match(dropEmpty.headers.get('location'), /flash=reason_required/);
  const stillDeferred = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(stillDeferred.json.action_items[0].status, 'deferred');
  assert.equal(stillDeferred.json.task.state, 'blocked_on_owner');

  const drop = await formPost(`/ui/action-items/${item.id}/drop`, {
    reason: 'Not needed anymore',
    return: '/',
  });
  assert.equal(drop.status, 303);
  assert.match(drop.headers.get('location'), /flash=dropped/);
  const afterDrop = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(afterDrop.json.action_items[0].status, 'dropped');
  assert.equal(afterDrop.json.action_items[0].drop_reason, 'Not needed anymore');
  assert.equal(afterDrop.json.task.state, 'dropped');
  assert.equal(afterDrop.json.task.action_item_id, null);

  // JSON drop still requires a reason.
  const t2 = await makeTask();
  const item2 = (await makeItem(t2.id, { kind: 'info' })).json.action_item;
  const jsonDrop = await api('POST', `/api/action-items/${item2.id}/drop`, {});
  assert.equal(jsonDrop.status, 400);
  assert.equal(jsonDrop.json.error, 'reason is required and must be a non-empty string');
});

test('UI HTML forms: controls render, 303 + flash, return allowlist, same-origin, actor ignored, GET no mutation', async () => {
  const goalRes = await api('POST', '/api/goals', {
    title: uniq('Goal'),
    outcome: 'Test the UI resolution path',
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;
  const task = await makeTask({ goal_id: goal.id, title: uniq('UI task') });
  const created = await makeItem(task.id, {
    kind: 'decision',
    headline: uniq('Pick a path'),
    question: 'Which path?',
    options: [
      { key: 'fast', label: 'Fast path', consequence: 'Ship today', recommended: true },
      { key: 'safe', label: 'Safe path', consequence: 'Ship next week' },
    ],
  });
  const item = created.json.action_item;

  // Goal page shows controls, the recommended badge, Other, and More.
  const goalPage = await fetch(`${base}/goals/${goal.id}`);
  const goalHtml = await goalPage.text();
  assert.equal(goalPage.status, 200);
  assert.match(goalHtml, new RegExp(`/ui/action-items/${item.id}/answer`));
  assert.match(goalHtml, /name="option" value="fast"/);
  assert.match(goalHtml, /Recommended/);
  assert.match(goalHtml, /Other answer…/);
  assert.match(goalHtml, /<summary>More<\/summary>/);
  assert.match(goalHtml, /\+4h/);
  assert.match(goalHtml, /\+1 day/);
  assert.match(goalHtml, /\+3 days/);
  assert.match(goalHtml, /name="reason"/);
  assert.match(goalHtml, /<details class="more">/);

  // Decisions tab shows the queue item and controls; the Goals page links to it
  // from the compact goal card without duplicating the full queue list.
  const decisionsHtml = await (await fetch(`${base}/decisions`)).text();
  assert.match(decisionsHtml, new RegExp(`id="item-${item.id}"`));
  assert.match(decisionsHtml, new RegExp(`/ui/action-items/${item.id}/answer`));
  assert.equal((decisionsHtml.match(new RegExp(`id="item-${item.id}"`, 'g')) || []).length, 1);
  const homeHtml = await (await fetch(`${base}/`)).text();
  assert.match(homeHtml, new RegExp(`href="/decisions#item-${item.id}"`));
  assert.match(homeHtml, /href="\/decisions"/);
  assert.doesNotMatch(homeHtml, new RegExp(`id="item-${item.id}"`));

  // GET /ui never mutates.
  const getUi = await fetch(`${base}/ui/action-items/${item.id}/answer`, { redirect: 'manual' });
  assert.equal(getUi.status, 405);
  assert.equal((await api('GET', `/api/tasks/${task.id}`)).json.action_items[0].status, 'open');

  // Cross-origin POST is rejected.
  const evil = await formPost(
    `/ui/action-items/${item.id}/answer`,
    { option: 'fast', return: '/' },
    { headers: { origin: 'http://evil.example' } }
  );
  assert.equal(evil.status, 403);
  assert.equal((await api('GET', `/api/tasks/${task.id}`)).json.action_items[0].status, 'open');

  // Same-origin form POST works, ignores form actor, and redirects to the goal page with flash.
  const sameOrigin = await formPost(
    `/ui/action-items/${item.id}/answer`,
    { option: 'fast', return: `/goals/${goal.id}`, actor: 'someone' },
    { headers: { origin: base, 'sec-fetch-site': 'same-origin' } }
  );
  assert.equal(sameOrigin.status, 303);
  assert.equal(
    sameOrigin.headers.get('location'),
    `/goals/${goal.id}?flash=answered&item=${item.id}`
  );
  const after = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(after.json.action_items[0].answered_by, 'owner');
  assert.equal(after.json.action_items[0].answer_option, 'fast');
  assert.equal(after.json.task.state, 'scheduled');

  // Flash renders server-side from the item, and the Closed list shows the answer.
  const flashPage = await fetch(base + sameOrigin.headers.get('location'));
  const flashHtml = await flashPage.text();
  assert.match(flashHtml, /Answered: .* — Fast path/);
  assert.match(flashHtml, /<summary>Closed/);
  assert.match(flashHtml, /option: Fast path/);
  assert.match(flashHtml, /0 blocked on owner/);

  // Decisions queue drops the item.
  const decisionsAfter = await (await fetch(`${base}/decisions`)).text();
  assert.doesNotMatch(decisionsAfter, new RegExp(`id="item-${item.id}"`));

  // Re-posting the same answer redirects with already_answered and a friendly flash.
  const repeat = await formPost(`/ui/action-items/${item.id}/answer`, {
    option: 'fast',
    return: '/',
  });
  assert.equal(repeat.status, 303);
  assert.match(repeat.headers.get('location'), /flash=already_answered/);
  const repeatPage = await (await fetch(base + repeat.headers.get('location'))).text();
  assert.match(repeatPage, /Already answered: option: fast/);

  // Open redirect is blocked by the return allowlist.
  const t2 = await makeTask();
  const item2 = (await makeItem(t2.id, { kind: 'info' })).json.action_item;
  const evilReturn = await formPost(`/ui/action-items/${item2.id}/answer`, {
    answer: 'hello',
    return: 'https://evil.example/phish',
  });
  assert.equal(evilReturn.status, 303);
  assert.equal(evilReturn.headers.get('location'), `/?flash=answered_text&item=${item2.id}`);

  // Empty answer and unknown option map to allowlisted flashes.
  const t3 = await makeTask();
  const info = (await makeItem(t3.id, { kind: 'info' })).json.action_item;
  const empty = await formPost(`/ui/action-items/${info.id}/answer`, {
    answer: '   ',
    return: '/',
  });
  assert.equal(empty.status, 303);
  assert.match(empty.headers.get('location'), /flash=empty_answer/);
  assert.match(await (await fetch(base + empty.headers.get('location'))).text(), /Answer cannot be empty/);

  const t4 = await makeTask();
  const dec = (await makeItem(t4.id, { kind: 'decision', options: ['A', 'B'] })).json.action_item;
  const unknown = await formPost(`/ui/action-items/${dec.id}/answer`, {
    option: 'forged',
    return: '/',
  });
  assert.equal(unknown.status, 303);
  assert.match(unknown.headers.get('location'), /flash=unknown_option/);
  assert.equal((await api('GET', `/api/tasks/${t4.id}`)).json.action_items[0].status, 'open');

  // Form actor is ignored on info/action too; action without text records done.
  const t5 = await makeTask();
  const action = (await makeItem(t5.id, { kind: 'action' })).json.action_item;
  const actionForm = await formPost(`/ui/action-items/${action.id}/answer`, {
    return: '/',
    actor: 'mallory',
  });
  assert.equal(actionForm.status, 303);
  assert.match(actionForm.headers.get('location'), /flash=done/);
  const actionAfter = await api('GET', `/api/tasks/${t5.id}`);
  assert.equal(actionAfter.json.action_items[0].answer, 'done');
  assert.equal(actionAfter.json.action_items[0].answered_by, 'owner');
});

test('UI action form: optional note with I did it stores done + note, shown in closed list and flash', async () => {
  const goal = (await api('POST', '/api/goals', {
    title: uniq('Action note goal'),
    outcome: 'Track optional action notes',
  })).json.goal;
  const task = await makeTask({ goal_id: goal.id, title: uniq('Action note task') });
  const action = (await makeItem(task.id, {
    kind: 'action',
    headline: uniq('Buy a domain'),
    question: 'Buy the domain',
  })).json.action_item;

  // The queue form shows the optional note field, I did it, and the send-back disclosure.
  const decisionsHtml = await (await fetch(`${base}/decisions`)).text();
  assert.match(
    decisionsHtml,
    /<textarea name="note" maxlength="4000" rows="2" placeholder="Add a note \(optional\)"><\/textarea>\s*<button type="submit" class="btn primary">I did it<\/button>/
  );
  assert.match(decisionsHtml, /<summary>Can't do this\? Send it back<\/summary>/);
  assert.match(
    decisionsHtml,
    /<textarea name="answer" required maxlength="4000" rows="3" placeholder="Tell the agent what you need first"><\/textarea>\s*<button type="submit" class="btn">Send back to agent<\/button>/
  );

  // I did it with a note stores done plus the note, and shows both.
  const withNote = await formPost(`/ui/action-items/${action.id}/answer`, {
    note: '  Bought example.org instead  ',
    return: `/goals/${goal.id}`,
  });
  assert.equal(withNote.status, 303);
  assert.equal(withNote.headers.get('location'), `/goals/${goal.id}?flash=done&item=${action.id}`);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.action_items[0].status, 'answered');
  assert.equal(detail.json.action_items[0].answer, 'done');
  assert.equal(detail.json.action_items[0].answer_note, 'Bought example.org instead');
  assert.equal(detail.json.action_items[0].answer_option, null);

  const flashPage = await (await fetch(base + withNote.headers.get('location'))).text();
  assert.match(flashPage, /Marked done: Bought example\.org instead/);
  const goalHtml = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(goalHtml, /Answered: done · note: Bought example\.org instead/);

  // Blank/whitespace keeps today's behaviour: no note, answer defaults to done.
  const task2 = await makeTask({ goal_id: goal.id, title: uniq('Blank action task') });
  const action2 = (await makeItem(task2.id, {
    kind: 'action',
    headline: uniq('Do the thing'),
    question: 'Do it',
  })).json.action_item;
  const blank = await formPost(`/ui/action-items/${action2.id}/answer`, {
    note: '   ',
    return: `/goals/${goal.id}`,
  });
  assert.equal(blank.status, 303);
  assert.equal(blank.headers.get('location'), `/goals/${goal.id}?flash=done&item=${action2.id}`);
  const detail2 = await api('GET', `/api/tasks/${task2.id}`);
  assert.equal(detail2.json.action_items[0].answer, 'done');
  assert.equal(detail2.json.action_items[0].answer_note, null);
  const blankFlash = await (await fetch(base + blank.headers.get('location'))).text();
  assert.match(blankFlash, /Marked done/);
  assert.doesNotMatch(blankFlash, /Marked done:/);
});

test('UI decision form: optional comment submits with the chosen option, stores and shows it; blank stays null', async () => {
  const goal = (await api('POST', '/api/goals', {
    title: uniq('Decision comment goal'),
    outcome: 'Track optional decision comments',
  })).json.goal;
  const task = await makeTask({ goal_id: goal.id, title: uniq('Decision comment task') });
  const action = (await makeItem(task.id, {
    kind: 'decision',
    headline: uniq('Approve the Q1 budget'),
    question: 'Approve the Q1 budget as written?',
    options: ['Approve', 'Not approve'],
    recommendation: 'Approve',
  })).json.action_item;

  const decisionsHtml = await (await fetch(`${base}/decisions`)).text();
  const actionPath = `/ui/action-items/${action.id}/answer`;
  assert.match(decisionsHtml, new RegExp(`action="${actionPath}"`));
  const formHtml = decisionsHtml.split(`action="${actionPath}"`)[1].split('</form>')[0];
  assert.match(
    formHtml,
    /<textarea name="note" maxlength="4000" rows="2" placeholder="Add a comment \(optional\)"><\/textarea>/
  );
  assert.match(formHtml, /name="option" value="Approve"/);
  assert.match(formHtml, /name="option" value="Not approve"/);

  const withNote = await formPost(`/ui/action-items/${action.id}/answer`, {
    option: 'Approve',
    note: '  Looks good after the demo  ',
    return: `/goals/${goal.id}`,
  });
  assert.equal(withNote.status, 303);
  assert.equal(withNote.headers.get('location'), `/goals/${goal.id}?flash=answered&item=${action.id}`);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.action_items[0].status, 'answered');
  assert.equal(detail.json.action_items[0].answer_option, 'Approve');
  assert.equal(detail.json.action_items[0].answer, 'option: Approve');
  assert.equal(detail.json.action_items[0].answer_note, 'Looks good after the demo');

  const goalHtml = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(goalHtml, /Answered: option: Approve · note: Looks good after the demo/);

  // Whitespace-only comment stays null.
  const task2 = await makeTask({ goal_id: goal.id, title: uniq('Blank decision task') });
  const action2 = (await makeItem(task2.id, {
    kind: 'decision',
    headline: uniq('Approve the launch'),
    question: 'Approve the launch?',
    options: ['Approve', 'Not approve'],
    recommendation: 'Not approve',
  })).json.action_item;
  const blank = await formPost(`/ui/action-items/${action2.id}/answer`, {
    option: 'Not approve',
    note: '   ',
    return: `/goals/${goal.id}`,
  });
  assert.equal(blank.status, 303);
  const detail2 = await api('GET', `/api/tasks/${task2.id}`);
  assert.equal(detail2.json.action_items[0].answer_option, 'Not approve');
  assert.equal(detail2.json.action_items[0].answer_note, null);
});

test('UI action reply: Send back to agent stores reply text, moves task to scheduled, flash text', async () => {
  const goal = (await api('POST', '/api/goals', {
    title: uniq('Action reply goal'),
    outcome: 'Send an action item back to the agent',
  })).json.goal;
  const task = await makeTask({ goal_id: goal.id, title: uniq('Action reply task') });
  const action = (await makeItem(task.id, {
    kind: 'action',
    headline: uniq('Buy a domain'),
    question: 'Buy the domain',
  })).json.action_item;

  const before = Date.now();
  const sent = await formPost(`/ui/action-items/${action.id}/answer`, {
    answer: '  I need the API key first  ',
    return: `/goals/${goal.id}`,
  });
  assert.equal(sent.status, 303);
  assert.equal(sent.headers.get('location'), `/goals/${goal.id}?flash=done&item=${action.id}`);

  const detail = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.json.action_items[0].status, 'answered');
  assert.equal(detail.json.action_items[0].answer, 'I need the API key first');
  assert.equal(detail.json.action_items[0].answer_option, null);
  assert.equal(detail.json.action_items[0].answer_note, null);
  assert.equal(detail.json.task.state, 'scheduled');
  assert.equal(detail.json.task.action_item_id, null);
  assert.ok(Date.parse(detail.json.task.next_check_at) >= before - 1000);
  const event = detail.json.history.find((e) => e.type === 'action_item_answered');
  assert.equal(event.data.kind, 'action');
  assert.equal(event.data.answer, 'I need the API key first');
  const transition = detail.json.history.find(
    (e) => e.type === 'task_transitioned' && e.data && e.data.reason === 'action item answered'
  );
  assert.ok(transition);
  assert.equal(transition.data.to, 'scheduled');

  const flashPage = await (await fetch(base + sent.headers.get('location'))).text();
  assert.match(flashPage, /Sent back to agent: I need the API key first/);
  assert.doesNotMatch(flashPage, /Marked done/);
  const goalHtml = await (await fetch(`${base}/goals/${goal.id}`)).text();
  assert.match(goalHtml, /Answered: I need the API key first/);
});

test('action answer: blank/whitespace rejected, absent answer still means done', async () => {
  const goal = (await api('POST', '/api/goals', {
    title: uniq('Action blank answer goal'),
    outcome: 'Reject blank send-back replies but keep the omitted-answer contract',
  })).json.goal;

  // API: a present answer that is blank after trim is 400 and leaves the item open.
  for (const blank of ['', '   ', '\t\n  ']) {
    const task = await makeTask({ goal_id: goal.id, title: uniq('Blank action API task') });
    const action = (await makeItem(task.id, {
      kind: 'action',
      headline: uniq('Blank API action'),
      question: 'Do the thing',
    })).json.action_item;
    const rejected = await api('POST', `/api/action-items/${action.id}/answer`, { answer: blank });
    assert.equal(rejected.status, 400, `${JSON.stringify(blank)}: ${rejected.text}`);
    assert.equal(rejected.json.code, 'empty_answer');
    assert.match(rejected.json.error, /non-empty/);
    const detail = await api('GET', `/api/tasks/${task.id}`);
    assert.equal(detail.json.action_items[0].status, 'open');
    assert.equal(detail.json.action_items[0].answer, null);
    assert.equal(detail.json.task.state, 'blocked_on_owner');
  }

  // API: omitting answer still records done.
  const doneTask = await makeTask({ goal_id: goal.id, title: uniq('Omitted answer task') });
  const doneAction = (await makeItem(doneTask.id, {
    kind: 'action',
    headline: uniq('Omitted answer action'),
    question: 'Do the thing',
  })).json.action_item;
  const done = await api('POST', `/api/action-items/${doneAction.id}/answer`, {});
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.action_item.answer, 'done');
  assert.equal(done.json.task.state, 'scheduled');

  // UI: whitespace-only send-back redirects with empty_answer and leaves the item in the queue.
  const uiTask = await makeTask({ goal_id: goal.id, title: uniq('UI blank send-back task') });
  const uiAction = (await makeItem(uiTask.id, {
    kind: 'action',
    headline: uniq('UI blank send-back action'),
    question: 'Do the thing',
  })).json.action_item;
  const blankUi = await formPost(`/ui/action-items/${uiAction.id}/answer`, {
    answer: '   ',
    return: `/goals/${goal.id}`,
  });
  assert.equal(blankUi.status, 303);
  assert.equal(blankUi.headers.get('location'), `/goals/${goal.id}?flash=empty_answer&item=${uiAction.id}`);
  const flashHtml = await (await fetch(base + blankUi.headers.get('location'))).text();
  assert.match(flashHtml, /Answer cannot be empty/);
  const uiDetail = await api('GET', `/api/tasks/${uiTask.id}`);
  assert.equal(uiDetail.json.action_items[0].status, 'open');
  assert.equal(uiDetail.json.action_items[0].answer, null);
  assert.equal(uiDetail.json.task.state, 'blocked_on_owner');
  const decisionsHtml = await (await fetch(`${base}/decisions`)).text();
  assert.match(decisionsHtml, new RegExp(`id="item-${uiAction.id}"`));

  // UI: I did it (no answer field) still records done.
  const uiDoneTask = await makeTask({ goal_id: goal.id, title: uniq('UI omitted answer task') });
  const uiDoneAction = (await makeItem(uiDoneTask.id, {
    kind: 'action',
    headline: uniq('UI omitted answer action'),
    question: 'Do the thing',
  })).json.action_item;
  const doneUi = await formPost(`/ui/action-items/${uiDoneAction.id}/answer`, {
    return: `/goals/${goal.id}`,
  });
  assert.equal(doneUi.status, 303);
  assert.equal(doneUi.headers.get('location'), `/goals/${goal.id}?flash=done&item=${uiDoneAction.id}`);
  const uiDoneDetail = await api('GET', `/api/tasks/${uiDoneTask.id}`);
  assert.equal(uiDoneDetail.json.action_items[0].answer, 'done');
  assert.equal(uiDoneDetail.json.task.state, 'scheduled');
});

test('Origin: null is accepted for same-origin form POSTs, but only with Sec-Fetch-Site: same-origin', async () => {
  const goal = (await api('POST', '/api/goals', {
    title: uniq('Null origin goal'),
    outcome: 'Check browser Origin: null handling',
  })).json.goal;
  const task = await makeTask({ goal_id: goal.id });
  const item = (await makeItem(task.id, {
    kind: 'decision',
    headline: uniq('Null origin decision'),
    options: ['A', 'B'],
  })).json.action_item;
  const form = { option: 'A', return: `/goals/${goal.id}` };

  // Origin: null without Sec-Fetch-Site proof is rejected.
  const nullNoFetchSite = await formPost(`/ui/action-items/${item.id}/answer`, form, {
    headers: { origin: 'null' },
  });
  assert.equal(nullNoFetchSite.status, 403);
  assert.match(nullNoFetchSite.text, /Cross-origin request rejected/);

  // A real cross-site origin is still rejected.
  const crossOrigin = await formPost(`/ui/action-items/${item.id}/answer`, form, {
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(crossOrigin.status, 403);

  // Sec-Fetch-Site cross-site is still rejected even with Origin: null.
  const crossSite = await formPost(`/ui/action-items/${item.id}/answer`, form, {
    headers: { origin: 'null', 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // Browser-shaped same-origin POST after a strict referrer policy succeeds.
  const accepted = await formPost(`/ui/action-items/${item.id}/answer`, form, {
    headers: { origin: 'null', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(accepted.status, 303, accepted.text);
  assert.equal(accepted.headers.get('location'), `/goals/${goal.id}?flash=answered&item=${item.id}`);
  const after = await api('GET', `/api/tasks/${task.id}`);
  assert.equal(after.json.action_items[0].status, 'answered');
  assert.equal(after.json.action_items[0].answer_option, 'A');
});

test('goal page keeps deferred items inline with active controls and dropped items under Closed', async () => {
  const goal = (await api('POST', '/api/goals', {
    title: uniq('Closed goal'),
    outcome: 'Check closed list rendering',
  })).json.goal;
  const task = await makeTask({ goal_id: goal.id });
  const item = (await makeItem(task.id, { kind: 'info', headline: uniq('Deferred item') }))
    .json.action_item;

  const defer = await formPost(`/ui/action-items/${item.id}/defer`, {
    defer_hours: '4',
    return: `/goals/${goal.id}`,
  });
  assert.equal(defer.status, 303);
  const page = await (await fetch(base + defer.headers.get('location'))).text();
  assert.match(page, /Deferred until/);
  assert.match(page, new RegExp(`/ui/action-items/${item.id}/answer`));
  assert.doesNotMatch(page, /<details class="closed">/);
  assert.match(page, /In progress \(1\)/);
  assert.match(page, /1 in progress \(1 blocked on owner\)/);

  const drop = await formPost(`/ui/action-items/${item.id}/drop`, {
    reason: 'No longer relevant',
    return: `/goals/${goal.id}`,
  });
  assert.equal(drop.status, 303);
  const page2 = await (await fetch(base + drop.headers.get('location'))).text();
  assert.match(page2, /Dropped: No longer relevant/);
  assert.match(page2, /<details class="closed"><summary>Closed: 1 tasks · 1 items<\/summary>/);
  assert.match(page2, /Closed tasks \(1\)/);
  assert.match(page2, /Closed items \(1\)/);
});

test('JSON API writes require JSON content-type and same-origin when headers are present', async () => {
  const noCt = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    body: JSON.stringify({ title: 'no content type' }),
  });
  assert.equal(noCt.status, 415);
  assert.equal((await noCt.json()).code, 'unsupported_media_type');

  const formCt = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'title=form',
  });
  assert.equal(formCt.status, 415);
  assert.equal((await formCt.json()).code, 'unsupported_media_type');

  const badJson = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).code, 'invalid_json');

  const arrayBody = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '[]',
  });
  assert.equal(arrayBody.status, 400);
  assert.equal((await arrayBody.json()).code, 'invalid_json');

  const crossOrigin = await api(
    'POST',
    '/api/tasks',
    { title: 'cross origin' },
    { headers: { origin: 'http://evil.example' } }
  );
  assert.equal(crossOrigin.status, 403);

  const crossSite = await api(
    'POST',
    '/api/tasks',
    { title: 'cross site' },
    { headers: { 'sec-fetch-site': 'cross-site' } }
  );
  assert.equal(crossSite.status, 403);

  const sameOrigin = await api(
    'POST',
    '/api/tasks',
    { title: uniq('same origin') },
    { headers: { origin: base, 'sec-fetch-site': 'same-origin' } }
  );
  assert.equal(sameOrigin.status, 201, sameOrigin.text);
});

test('AGENTS.md quickstart matches the real API endpoints', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const agentsMd = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /\/api\/goals/);
  assert.match(agentsMd, /\/api\/tasks/);
  assert.match(agentsMd, /\/api\/queue/);
  assert.match(agentsMd, /\/api\/action-items\/:id\/answer/);
  assert.match(agentsMd, /kind/);
  assert.match(agentsMd, /\/ui\/action-items/);

  // 1. GET /health
  const health = await api('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  // 2. POST /api/goals
  const goalRes = await api('POST', '/api/goals', {
    title: 'Ship agent onboarding',
    outcome: 'Every new agent is productive in one session',
    owner_agent: 'my-agent',
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goalId = goalRes.json.goal.id;
  assert.match(goalId, /^goal_/);

  // 3. POST /api/tasks
  const taskRes = await api('POST', '/api/tasks', {
    title: 'Draft onboarding doc',
    goal_id: goalId,
    owner_agent: 'my-agent',
    acceptance: 'Doc landed and verified against the live API',
    next_check_at: '2026-12-22T09:00:00Z',
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const taskId = taskRes.json.task.id;
  assert.match(taskId, /^tsk_/);
  assert.equal(taskRes.json.task.state, 'scheduled');

  // 4. POST /api/tasks/:id/action-items (options derive kind=decision)
  const itemRes = await api('POST', `/api/tasks/${taskId}/action-items`, {
    headline: 'Approve the onboarding outline',
    question: 'Should the doc lead with the API or the working loop?',
    options: ['Loop first', 'API first'],
    recommendation: 'Loop first',
    needs_by: '2026-12-23T17:00:00Z',
    if_missed: 'Publish draft without approval',
    dedupe_key: 'onboarding-outline-v1',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const itemId = itemRes.json.action_item.id;
  assert.equal(itemRes.json.action_item.kind, 'decision');
  assert.equal(itemRes.json.task.state, 'blocked_on_owner');

  // Dedupe repeat returns 200 with the existing item.
  const dedupeRes = await api('POST', `/api/tasks/${taskId}/action-items`, {
    headline: 'Duplicate ask',
    question: 'Duplicate?',
    options: ['Loop first', 'API first'],
    dedupe_key: 'onboarding-outline-v1',
  });
  assert.equal(dedupeRes.status, 200, dedupeRes.text);
  assert.equal(dedupeRes.json.deduped, true);
  assert.equal(dedupeRes.json.action_item.id, itemId);

  // 5. GET /api/queue and GET /api/tasks/:id
  const queue = await api('GET', '/api/queue');
  assert.equal(queue.status, 200);
  assert.ok(queue.json.items.some((i) => i.id === itemId));
  const taskDetail = await api('GET', `/api/tasks/${taskId}`);
  assert.equal(taskDetail.status, 200);
  assert.equal(taskDetail.json.action_items[0].status, 'open');
  assert.equal(taskDetail.json.action_items[0].kind, 'decision');

  // Human answers via the API (the UI uses the same core function).
  const answerRes = await api('POST', `/api/action-items/${itemId}/answer`, {
    option: 'Loop first',
    actor: 'my-agent',
  });
  assert.equal(answerRes.status, 200, answerRes.text);
  assert.equal(answerRes.json.action_item.status, 'answered');
  assert.equal(answerRes.json.task.state, 'scheduled');
  assert.equal(answerRes.json.task.action_item_id, null);

  // 6. Apply the answer and schedule the next check (PATCH never changes state).
  const patchRes = await api('PATCH', `/api/tasks/${taskId}`, {
    next_check_at: '2026-12-23T09:00:00Z',
    actor: 'my-agent',
  });
  assert.equal(patchRes.status, 200, patchRes.text);
  assert.equal(patchRes.json.task.next_check_at, '2026-12-23T09:00:00.000Z');

  // Transition is documented in the working loop; verify a legal transition works.
  const t2 = (await api('POST', '/api/tasks', { title: 'Transition smoke' })).json.task;
  const trans = await api('POST', `/api/tasks/${t2.id}/transition`, {
    state: 'waiting_on_condition',
    reason: 'waiting for CI',
    evidence: { run: '1234' },
    actor: 'my-agent',
  });
  assert.equal(trans.status, 200, trans.text);
  assert.equal(trans.json.task.state, 'waiting_on_condition');

  // 7. POST /api/heartbeat
  const hb = await api('POST', '/api/heartbeat', {
    tasks_checked: 1,
    transitions: 1,
    items_created: 1,
    errors: 0,
    note: 'first run',
    source: 'my-agent',
  });
  assert.equal(hb.status, 201, hb.text);
  assert.equal(hb.json.heartbeat.source, 'my-agent');

  // Goal detail shape used by the onboarding doc.
  const goalDetail = await api('GET', `/api/goals/${goalId}`);
  assert.equal(goalDetail.status, 200);
  for (const key of ['goal', 'counts', 'blocked', 'tasks', 'action_items', 'history']) {
    assert.ok(key in goalDetail.json, `goal detail missing ${key}`);
  }
});

test('GET /agents.md serves public hosted onboarding markdown without auth', async () => {
  const res = await fetch(base + '/agents.md');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/markdown/);
  const text = await res.text();
  assert.match(text, /Authorization: Bearer/);
  assert.match(text, /https:\/\/api\.tenon\.page/);
  assert.match(text, /https:\/\/github\.com\/tenoncrew\/tenon\/issues/);
  assert.match(text, /\/skill\.md/);
});

test('GET /skill.md serves the installable skill markdown byte-identical to the repo file', async () => {
  const res = await fetch(base + '/skill.md');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/markdown/);
  assert.match(res.headers.get('cache-control'), /public/);
  const body = Buffer.from(await res.arrayBuffer());
  const file = fs.readFileSync(new URL('../skills/tenon/SKILL.md', import.meta.url));
  assert.ok(body.equals(file), 'served bytes match skills/tenon/SKILL.md');
  const text = body.toString('utf8');
  assert.match(text, /^---\nname: tenon\n/);
  assert.match(text, /https:\/\/tenon-api-154943889340\.us-west1\.run\.app/);
  assert.match(text, /api\.tenon\.page/);
  assert.match(text, /^## MCP endpoint \(preferred\)$/m);
  assert.match(text, /POST \/mcp/);
  assert.match(text, /https:\/\/tenon\.page\/agents\.md/);
  assert.match(text, /Keep the REST API below for the heartbeat cron/);

  const head = await fetch(base + '/skill.md', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/markdown/);
  const post = await fetch(base + '/skill.md', { method: 'POST', body: '{}' });
  assert.equal(post.status, 405);
});

test('GET /privacy serves public HTML and /privacy.md serves markdown without auth', async () => {
  const res = await fetch(base + '/privacy');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /<title>Privacy Policy — Tenon<\/title>/);
  assert.match(html, /<h1>Privacy Policy<\/h1>/);
  assert.match(html, /27 December 2026/);
  assert.match(html, /viacheslav@kovalevskyi\.com/);
  assert.match(html, /<p><strong>Invites\.<\/strong> When a workspace owner invites someone/);
  assert.match(html, /Google Tag Manager \(container <code>GTM-53TVQKXN<\/code>\)/);
  assert.match(html, /<code>_ga<\/code>/);
  assert.match(html, /<code>_ga_&lt;GA4 measurement ID&gt;<\/code>/);
  assert.match(html, /Where required, we set analytics cookies only with your consent; before you consent, Google Analytics runs without analytics cookies\./);
  assert.match(html, /approximate location derived from a shortened IP address/);
  assert.match(html, /cookie banner/);
  assert.match(html, /Cookie settings link/);
  assert.match(html, /Analytics opt-out browser add-on/);
  assert.match(html, /Google Analytics 4/);
  assert.match(html, /Standard Contractual Clauses/);
  assert.match(html, /within 30 days/);

  const md = await fetch(base + '/privacy.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  const text = await md.text();
  assert.match(text, /# Privacy Policy/);
  assert.match(text, /27 December 2026/);

  const post = await fetch(base + '/privacy', { method: 'POST' });
  assert.equal(post.status, 405);

  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<a href="\/privacy">Privacy<\/a>/);
});

test('GET /terms serves public HTML and /terms.md serves markdown without auth', async () => {
  const res = await fetch(base + '/terms');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /<title>Terms of Service — Tenon<\/title>/);
  assert.match(html, /<h1>Terms of Service<\/h1>/);
  assert.match(html, /27 December 2026/);
  assert.match(html, /viacheslav@kovalevskyi\.com/);
  assert.match(html, /<a href="\/privacy">Privacy Policy<\/a>/);
  assert.match(html, /maliciously probe/);
  assert.match(html, /San Francisco County/);
  assert.match(html, /<h3>General<\/h3>/);

  const md = await fetch(base + '/terms.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  const text = await md.text();
  assert.match(text, /# Terms of Service/);
  assert.match(text, /27 December 2026/);

  const post = await fetch(base + '/terms', { method: 'POST' });
  assert.equal(post.status, 405);
  const put = await fetch(base + '/terms', { method: 'PUT' });
  assert.equal(put.status, 405);

  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<a href="\/terms">Terms<\/a>/);
});

test('self-hosted workspace header does not render the hosted product switcher', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<header class="site-header">/);
  assert.match(html, /<details class="overflow-menu">/);
  assert.doesNotMatch(html, /class="product-menu"/);
  assert.doesNotMatch(html, /class="product-toggle"/);
  assert.doesNotMatch(html, />Products<\/summary>/);
  assert.doesNotMatch(html, /https:\/\/context4\.tenon\.page/);
  assert.doesNotMatch(html, /https:\/\/crew\.tenon\.page/);
  assert.doesNotMatch(html, /https:\/\/tenon\.page/);

  const agents = await fetch(base + '/agents.md', { headers: { accept: 'text/html' } });
  assert.equal(agents.status, 200);
  assert.doesNotMatch(await agents.text(), /class="product-menu"/);
});
