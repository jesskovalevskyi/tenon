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
});
