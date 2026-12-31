// Work log + Next work local UI (auth off) on SQLite.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-local-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, form } = {}) {
  const h = { ...headers };
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  return { status: res.status, headers: res.headers, text: await res.text(), location: res.headers.get('location') };
}

const T0 = '2026-12-01T09:00:00.000Z';

function rowHtml(html, id) {
  const start = html.indexOf(`id="next-${id}"`);
  assert.ok(start >= 0, `expected row for ${id}`);
  const next = html.indexOf('<div class="card next-work-item"', start + 1);
  return html.slice(start, next === -1 ? undefined : next);
}

function taskFields(extra) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    ...extra,
  };
}

const ws = store.forWorkspace('ws_default');
await ws.createGoal({
  id: 'goal_alpha', title: 'Alpha launch', outcome: 'Ship alpha', status_note: null,
  next_steps: null, state: 'active', owner_agent: 'agent-a', target_date: null, actor: 'seed', now: T0,
});
await ws.createGoal({
  id: 'goal_beta', title: 'Beta polish', outcome: 'Polish beta', status_note: null,
  next_steps: null, state: 'active', owner_agent: 'agent-b', target_date: null, actor: 'seed', now: T0,
});
async function createTask(id, extra) {
  await ws.createTask({ id, fields: taskFields(extra), actor: 'seed', now: T0 });
}
async function finish(id, at) {
  await ws.transitionTask(id, {
    target: 'done', actor: 'agent-a', reason: 'shipped', evidence: 'artifact verified', now: at,
  });
}

await createTask('tsk_done_early', { title: 'Done early', goal_id: 'goal_alpha', owner_agent: 'agent-a', next_check_at: T0 });
await finish('tsk_done_early', '2026-12-20T10:00:00.000Z');
await createTask('tsk_done_later', { title: 'Done later', goal_id: 'goal_beta', owner_agent: 'agent-b', next_check_at: T0 });
await finish('tsk_done_later', '2026-12-21T09:00:00.000Z');
await createTask('tsk_done_same_day', { title: 'Done same day', goal_id: 'goal_alpha', owner_agent: 'agent-c', next_check_at: T0 });
await finish('tsk_done_same_day', '2026-12-21T15:00:00.000Z');

await createTask('tsk_next_later', {
  title: 'Next later', goal_id: 'goal_alpha', owner_agent: 'agent-a',
  next_check_at: '2030-01-03T10:00:00.000Z', needs_by: '2030-01-10T10:00:00.000Z',
});
await createTask('tsk_next_sooner', {
  title: 'Next sooner', goal_id: 'goal_beta', owner_agent: 'agent-b', state: 'waiting_on_condition',
  next_check_at: '2030-01-02T10:00:00.000Z', needs_by: '2030-01-09T10:00:00.000Z',
});
await createTask('tsk_next_alpha_second', {
  title: 'Next alpha second', goal_id: 'goal_alpha', owner_agent: 'agent-c',
  next_check_at: '2030-01-04T10:00:00.000Z',
});

await createTask('tsk_decisions', {
  title: 'Decision task', goal_id: 'goal_alpha', owner_agent: 'agent-a',
  next_check_at: '2030-01-01T10:00:00.000Z',
});
await ws.createActionItem('tsk_decisions', {
  id: 'act_decisions_overdue', headline: 'Pick the release date',
  question: 'When should we ship?', context: null,
  options: JSON.stringify([
    { key: 'friday', label: 'Friday', recommended: true },
    { key: 'monday', label: 'Monday' },
  ]),
  kind: 'decision', recommendation: 'Friday', needs_by: '2020-01-01T00:00:00.000Z',
  if_missed: null, amount: null, links: '[]', dedupeKey: null, queue_task_id: null,
  source: 'seed', actor: 'seed', now: T0,
});

test('local work log: nav, day grouping, done time, goal filter, empty state', async () => {
  const page = await req('GET', '/work-log');
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h1>Work log<\/h1>/);
  assert.match(page.text, /href="\/work-log"/);
  assert.match(page.text, /href="\/next-work"/);
  assert.match(page.text, /href="\/">Goals<\/a>/);
  assert.match(page.text, /Dec 21, 2026/);
  assert.match(page.text, /Dec 20, 2026/);
  assert.match(page.text, /Dec 21 15:00 UTC/);
  assert.match(page.text, /Alpha launch/);
  const sameDay = page.text.indexOf('Done same day');
  const later = page.text.indexOf('Done later');
  const early = page.text.indexOf('Done early');
  assert.ok(sameDay > 0 && later > 0 && early > 0);
  assert.ok(sameDay < later && later < early);

  const alpha = await req('GET', '/work-log?goal=goal_alpha');
  assert.equal(alpha.status, 200);
  assert.match(alpha.text, /Done same day/);
  assert.match(alpha.text, /Done early/);
  assert.doesNotMatch(alpha.text, /Done later/);

  const none = await req('GET', '/work-log?goal=goal_missing');
  assert.equal(none.status, 200);
  assert.match(none.text, /No completed tasks for this goal\./);
});

test('local next work: ordering, fields, filter, Do it now form and bump', async () => {
  const page = await req('GET', '/next-work');
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h1>Next work<\/h1>/);
  assert.match(page.text, /Do it now/);
  assert.match(page.text, /action="\/ui\/tasks\/tsk_next_later\/bump"/);
  assert.doesNotMatch(page.text, /name="_csrf"/);
  assert.match(page.text, /Jan 2 10:00 UTC/);
  assert.match(page.text, /Jan 3 10:00 UTC/);
  assert.match(page.text, /Jan 10 10:00 UTC/);
  const sooner = page.text.indexOf('Next sooner');
  const later = page.text.indexOf('Next later');
  assert.ok(sooner > 0 && later > 0 && sooner < later);

  const alpha = await req('GET', '/next-work?goal=goal_alpha');
  assert.match(alpha.text, /Next later/);
  assert.match(alpha.text, /Next alpha second/);
  assert.doesNotMatch(alpha.text, /Next sooner/);
  assert.ok(alpha.text.indexOf('Next later') < alpha.text.indexOf('Next alpha second'));

  const before = await ws.getTaskRow('tsk_next_later');
  const crossOrigin = await req('POST', '/ui/tasks/tsk_next_later/bump', {
    headers: { origin: 'https://evil.example' },
    form: { goal: 'goal_alpha' },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await ws.getTaskRow('tsk_next_later')).next_check_at, before.next_check_at);

  const beforeBump = Date.now();
  const ok = await req('POST', '/ui/tasks/tsk_next_later/bump', {
    headers: { origin: base },
    form: { goal: 'goal_alpha' },
  });
  assert.equal(ok.status, 303, ok.text);
  assert.equal(ok.location, '/next-work?flash=bumped&task=tsk_next_later&goal=goal_alpha');

  const after = await ws.getTaskRow('tsk_next_later');
  const bumpedMs = Date.parse(after.next_check_at);
  assert.ok(bumpedMs >= beforeBump - 5000 && bumpedMs <= Date.now() + 5000);
  const events = await ws.listTaskEvents({ taskId: 'tsk_next_later', type: 'bumped', limit: 10 });
  assert.equal(events.length, 1);

  const afterPage = await req('GET', '/next-work?goal=goal_alpha&flash=bumped&task=tsk_next_later');
  assert.match(afterPage.text, /Bumped to now: Next later/);
  const laterAfter = afterPage.text.indexOf('Next later');
  const alphaAfter = afterPage.text.indexOf('Next alpha');
  assert.ok(laterAfter > 0);
  assert.ok(alphaAfter > 0 && laterAfter < alphaAfter, 'bumped row moves to the top');

  const queuedRow = rowHtml(afterPage.text, 'tsk_next_later');
  assert.match(queuedRow, /Queued for the agent's next check-in/);
  assert.match(queuedRow, /next check: due now/);
  assert.match(queuedRow, /goal: <a href="\/goals\/goal_alpha">Alpha launch<\/a>/);
  assert.match(queuedRow, /Agent: agent-a/);
  assert.match(queuedRow, /needs by: Jan 10 10:00 UTC/);
  assert.match(queuedRow, /href="\/goals\/goal_alpha#progress-task-tsk_next_later"/);
  assert.doesNotMatch(queuedRow, /action="\/ui\/tasks\/tsk_next_later\/bump"/);
  assert.doesNotMatch(queuedRow, /Do it now/);

  const futureRow = rowHtml(afterPage.text, 'tsk_next_alpha_second');
  assert.match(futureRow, /next check: Jan 4 10:00 UTC/);
  assert.match(futureRow, /Do it now/);
  assert.match(futureRow, /action="\/ui\/tasks\/tsk_next_alpha_second\/bump"/);

  const reload = await req('GET', '/next-work?goal=goal_alpha&flash=bumped&task=tsk_next_later');
  assert.equal(reload.status, 200);
  const reloadRow = rowHtml(reload.text, 'tsk_next_later');
  assert.match(reloadRow, /Queued for the agent's next check-in/);
  assert.match(reloadRow, /next check: due now/);
  assert.doesNotMatch(reloadRow, /action="\/ui\/tasks\/tsk_next_later\/bump"/);
  assert.doesNotMatch(reloadRow, /Do it now/);
});

test('local decisions: nav tab, active state, queue item fields, controls and answer redirect', async () => {
  const page = await req('GET', '/decisions');
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h1>Decisions<\/h1>/);

  const navStart = page.text.indexOf('<nav class="site-tabs"');
  const nav = page.text.slice(navStart, page.text.indexOf('</nav>', navStart));
  const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs.slice(0, 4), ['/', '/decisions', '/work-log', '/next-work']);
  assert.match(nav, /<a href="\/decisions" aria-current="page">Decisions<\/a>/);

  assert.match(page.text, /id="item-act_decisions_overdue"/);
  assert.match(page.text, /Pick the release date/);
  assert.match(page.text, /task: Decision task/);
  assert.match(page.text, /Due 2020-01-01 00:00 UTC/);
  assert.match(page.text, /class="badge overdue-badge">Overdue<\/span>/);
  assert.match(page.text, /action="\/ui\/action-items\/act_decisions_overdue\/answer"/);
  assert.match(page.text, /name="option" value="friday"/);
  assert.match(page.text, /name="return" value="\/decisions"/);

  // Goals shows goals and links to Decisions without duplicating the queue list.
  const goals = await req('GET', '/');
  assert.match(goals.text, /href="\/decisions"/);
  assert.doesNotMatch(goals.text, /id="item-act_decisions_overdue"/);
  assert.doesNotMatch(goals.text, /action="\/ui\/action-items\/act_decisions_overdue\/answer"/);

  const answered = await req('POST', '/ui/action-items/act_decisions_overdue/answer', {
    headers: { origin: base },
    form: { option: 'friday', return: '/decisions' },
  });
  assert.equal(answered.status, 303, answered.text);
  assert.equal(answered.location, '/decisions?flash=answered&item=act_decisions_overdue');

  const after = await req('GET', answered.location);
  assert.match(after.text, /Answered: Pick the release date — Friday/);
  assert.doesNotMatch(after.text, /id="item-act_decisions_overdue"/);
});

