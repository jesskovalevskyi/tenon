import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-m1-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
const base = `http://127.0.0.1:${server.address().port}`;
const ws = store.forWorkspace('ws_default');

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}_${seq}_${Date.now()}`;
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
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

function resetData() {
  store.db.exec(`
    DELETE FROM report_runs;
    DELETE FROM report_schedules;
    DELETE FROM goal_kpi_snapshots;
    DELETE FROM goal_kpis;
    DELETE FROM action_items;
    DELETE FROM task_events;
    DELETE FROM goal_events;
    DELETE FROM tasks;
    DELETE FROM goals;
  `);
}

function taskFields(extra = {}) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    ...extra,
  };
}

async function createGoal(extra = {}) {
  const id = uniq('goal');
  await ws.createGoal({
    id, title: 'Goal', outcome: 'Outcome', status_note: null, next_steps: null,
    state: 'active', owner_agent: null, target_date: null, priority: 'medium',
    actor: 'seed', now: '2026-11-01T00:00:00.000Z', ...extra,
  });
  return id;
}

async function createTask(id, extra = {}, now = '2026-11-02T00:00:00.000Z') {
  await ws.createTask({ id, fields: taskFields({ id, ...extra }), actor: 'seed', now });
}

async function saveSchedule({
  id = 'rs_m1',
  enabled = true,
  cadence = 'monthly',
  send_time = '09:00',
  timezone = 'UTC',
  channels = { mail: { enabled: true, to: ['owner@example.com'] }, chat: { enabled: false, target: null } },
  now = '2026-12-01T00:00:00.000Z',
} = {}) {
  return ws.saveReportSchedule({
    id,
    enabled,
    cadence,
    send_time,
    timezone,
    goal_scope: { mode: 'all', goal_ids: [] },
    channels,
    now,
  });
}

async function seedLanding(goalId, { title = 'Ship it', doneAt = '2026-12-10T10:00:00.000Z', evidence = 'PR merged' } = {}) {
  const taskId = uniq('tsk');
  await createTask(taskId, { title, goal_id: goalId, owner_agent: 'agent-a' });
  await ws.transitionTask(taskId, { target: 'done', actor: 'agent-a', evidence, now: doneAt });
  return taskId;
}

async function heartbeat(ranAt) {
  const res = await api('POST', '/api/heartbeat', { ran_at: ranAt, source: 'test' });
  assert.equal(res.status, 201, res.text);
  return res.json;
}

const DEC_START = '2026-12-01T00:00:00.000Z';
const JAN_START = '2027-01-01T00:00:00.000Z';
const JAN_SEND = '2027-01-01T09:00:00.000Z';

// ---------------------------------------------------------------------------
// Heartbeat due runs and idempotency
// ---------------------------------------------------------------------------

test('heartbeat selects a due schedule, creates one due run per period, and includes due run ids', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Launch Tenon' });
  await seedLanding(goalId);
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });

  // Before the send slot: nothing is due (the Dec 1 slot's period ended at enable time).
  let hb = await heartbeat('2027-01-01T08:59:00.000Z');
  assert.deepEqual(hb.due_run_ids, []);
  assert.equal((await ws.listReportRuns({})).length, 0);

  // At the Jan 1 09:00 UTC slot the December period is due.
  hb = await heartbeat(JAN_SEND);
  assert.equal(hb.due_run_ids.length, 1);
  assert.equal(hb.due_runs[0].status, 'due');
  assert.equal(hb.due_runs[0].needs, 'narrative');
  const runId = hb.due_run_ids[0];

  const runRes = await api('GET', `/api/reports/runs/${runId}`);
  assert.equal(runRes.status, 200, runRes.text);
  const run = runRes.json.run;
  assert.equal(run.status, 'due');
  assert.equal(run.period_start, DEC_START);
  assert.equal(run.period_end, JAN_START);
  assert.equal(run.schedule_id, 'rs_m1');
  assert.equal(run.first_report, true);
  assert.equal(run.channels.mail.enabled, true);
  assert.ok(run.data_pack_hash);

  // Rerunning the heartbeat for the same period does not duplicate the run.
  hb = await heartbeat(JAN_SEND);
  assert.deepEqual(hb.due_run_ids, [runId]);
  const runs = await ws.listReportRuns({});
  assert.equal(runs.length, 1);

  // A disabled schedule sends nothing on the next slot.
  await saveSchedule({ enabled: false, now: '2027-01-15T00:00:00.000Z' });
  store.db.exec('DELETE FROM report_runs');
  hb = await heartbeat('2027-02-01T09:00:00.000Z');
  assert.deepEqual(hb.due_run_ids, []);
  assert.equal((await ws.listReportRuns({})).length, 0);
});

test('report run creation is idempotent on (schedule_id, period_start) at the store level', async () => {
  resetData();
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });
  const row = {
    id: uniq('rr'),
    schedule_id: 'rs_m1',
    period_start: DEC_START,
    period_end: JAN_START,
    cadence: 'monthly',
    timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['owner@example.com'] }, chat: { enabled: false, target: null } },
    status: 'due',
    pack_json: { version: 1 },
    created_at: '2027-01-01T09:00:00.000Z',
  };
  const first = await ws.createReportRunIfAbsent(row);
  assert.equal(first.created, true);
  const second = await ws.createReportRunIfAbsent({ ...row, id: uniq('rr') });
  assert.equal(second.created, false);
  assert.equal(second.run.id, first.run.id);
  assert.equal((await ws.listReportRuns({})).length, 1);
});

// ---------------------------------------------------------------------------
// Pack, narrative validation and fallback
// ---------------------------------------------------------------------------

test('narrative endpoint validates refs, numbers and dates, falls back deterministically, and renders markdown + HTML', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Launch Tenon' });
  const taskId = await seedLanding(goalId, { title: 'Ship it', evidence: 'PR merged' });
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });
  const hb = await heartbeat(JAN_SEND);
  const runId = hb.due_run_ids[0];

  const packRes = await api('GET', `/api/reports/runs/${runId}/pack`);
  assert.equal(packRes.status, 200, packRes.text);
  assert.equal(packRes.json.pack.landings[0].task_id, taskId);
  assert.ok(packRes.json.pack.pack_hash);

  // Unknown ref -> fallback with deterministic bullets.
  let r = await api('POST', `/api/reports/runs/${runId}/narrative`, {
    intro: 'One landing recorded.',
    highlights: [{ text: 'Shipped something', refs: [{ type: 'task', id: 'tsk_missing' }] }],
    lowlights: [],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.fallback, true);
  assert.ok(r.json.validation_errors.some((e) => e.includes('unknown task')));
  assert.equal(r.json.run.fallback, true);
  assert.equal(r.json.run.status, 'rendered');
  assert.ok(r.json.run.body_md.includes('Ship it done for Launch Tenon'), r.json.run.body_md);
  assert.ok(r.json.run.body_html.includes('<h1>Tenon work log'));
  assert.ok(r.json.run.body_md.includes('First report'));

  // Number not in the pack -> fallback.
  r = await api('POST', `/api/reports/runs/${runId}/narrative`, {
    highlights: [{ text: 'We shipped 9999 things', refs: [{ type: 'task', id: taskId }] }],
    lowlights: [],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.fallback, true);
  assert.ok(r.json.validation_errors.some((e) => e.includes('number 9999')));

  // Date not a period or source date -> fallback.
  r = await api('POST', `/api/reports/runs/${runId}/narrative`, {
    highlights: [{ text: 'Shipped on 2025-05-05', refs: [{ type: 'task', id: taskId }] }],
    lowlights: [],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.fallback, true);
  assert.ok(r.json.validation_errors.some((e) => e.includes('date 2025-05-05')));

  // Missing refs -> fallback.
  r = await api('POST', `/api/reports/runs/${runId}/narrative`, {
    highlights: [{ text: 'Shipped it', refs: [] }],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.fallback, true);

  // Valid narrative: refs exist, number matches a pack value, date is a period date.
  r = await api('POST', `/api/reports/runs/${runId}/narrative`, {
    intro: '1 landing recorded for 2026-12-10.',
    highlights: [{ text: 'Ship it done', refs: [{ type: 'task', id: taskId }, { type: 'goal', id: goalId }] }],
    lowlights: [],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.fallback, false);
  assert.deepEqual(r.json.validation_errors, []);
  assert.equal(r.json.run.fallback, false);
  assert.equal(r.json.run.status, 'rendered');
  assert.ok(r.json.run.body_md.includes('1 landing recorded for 2026-12-10.'));
  assert.ok(r.json.run.body_md.includes('Ship it done'));
  assert.ok(r.json.run.body_html.includes('<li>Ship it done'));

  // Already-delivered runs reject a second narrative.
  await api('POST', `/api/reports/runs/${runId}/delivered`, { channel: 'mail', message_id: 'm1' });
  r = await api('POST', `/api/reports/runs/${runId}/narrative`, { highlights: [], lowlights: [] });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'invalid_run_state');
});

// ---------------------------------------------------------------------------
// Delivery state, retry and failed
// ---------------------------------------------------------------------------

test('delivery is recorded per channel; the run is sent only when every enabled channel is delivered', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Channels goal' });
  await seedLanding(goalId);
  await saveSchedule({
    channels: {
      mail: { enabled: true, to: ['owner@example.com'] },
      chat: { enabled: true, target: 'chief_of_staff_thread' },
    },
    now: '2026-12-01T00:00:00.000Z',
  });
  const hb = await heartbeat(JAN_SEND);
  const runId = hb.due_run_ids[0];
  await api('POST', `/api/reports/runs/${runId}/narrative`, { highlights: [], lowlights: [] });

  let r = await api('POST', `/api/reports/runs/${runId}/delivered`, {
    channel: 'mail', message_id: 'mail-1', delivered_at: '2027-01-01T09:30:00.000Z',
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.status, 'partial');
  assert.equal(r.json.run.delivered_mail_at, '2027-01-01T09:30:00.000Z');
  assert.equal(r.json.run.delivered_mail_id, 'mail-1');
  assert.equal(r.json.run.delivered_chat_at, null);

  // Same channel + same message id is idempotent; a different id is a conflict.
  r = await api('POST', `/api/reports/runs/${runId}/delivered`, { channel: 'mail', message_id: 'mail-1' });
  assert.equal(r.status, 200, r.text);
  r = await api('POST', `/api/reports/runs/${runId}/delivered`, { channel: 'mail', message_id: 'mail-2' });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'already_delivered');

  // A disabled channel cannot be marked delivered.
  r = await api('POST', `/api/reports/runs/${runId}/delivered`, { channel: 'chat', message_id: 'chat-1' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.status, 'sent');
  assert.equal(r.json.run.delivered_chat_id, 'chat-1');
});

test('a failed channel retries for up to 2 hours, then the run is failed; the other channel is not held back', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Retry goal' });
  await seedLanding(goalId);
  await saveSchedule({
    channels: {
      mail: { enabled: true, to: ['owner@example.com'] },
      chat: { enabled: true, target: 'chief_of_staff_thread' },
    },
    now: '2026-12-01T00:00:00.000Z',
  });
  const hb = await heartbeat(JAN_SEND);
  const runId = hb.due_run_ids[0];
  await api('POST', `/api/reports/runs/${runId}/narrative`, { highlights: [], lowlights: [] });

  // Mail succeeds while chat is failing: mail is recorded, run is partial.
  let r = await api('POST', `/api/reports/runs/${runId}/delivered`, {
    channel: 'mail', message_id: 'mail-1', delivered_at: '2027-01-01T09:30:00.000Z',
  });
  assert.equal(r.status, 200, r.text);
  r = await api('POST', `/api/reports/runs/${runId}/delivery-failed`, {
    channel: 'chat', error: 'thread unavailable', failed_at: '2027-01-01T10:00:00.000Z',
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.status, 'partial');
  assert.equal(r.json.run.failed_chat_at, '2027-01-01T10:00:00.000Z');
  assert.ok(r.json.run.error.includes('chat'));
  assert.equal(r.json.run.delivery_attempts, 1);
  assert.equal(r.json.run.delivered_mail_at, '2027-01-01T09:30:00.000Z');

  // Within the 2h window the heartbeat lists the run for retry and does not fail it.
  let hb2 = await heartbeat('2027-01-01T11:00:00.000Z');
  assert.ok(hb2.due_run_ids.includes(runId));
  assert.equal(hb2.due_runs.find((x) => x.id === runId).needs, 'retry');
  assert.deepEqual(hb2.due_runs.find((x) => x.id === runId).pending_channels, ['chat']);
  let run = (await api('GET', `/api/reports/runs/${runId}`)).json.run;
  assert.equal(run.status, 'partial');

  // After 2 hours the run is failed and no longer due.
  hb2 = await heartbeat('2027-01-01T12:00:01.000Z');
  assert.ok(!hb2.due_run_ids.includes(runId));
  run = (await api('GET', `/api/reports/runs/${runId}`)).json.run;
  assert.equal(run.status, 'failed');
  assert.ok(run.error.includes('chat'));
});

// ---------------------------------------------------------------------------
// Read-only report page
// ---------------------------------------------------------------------------

test('/reports/:id renders the stored report read-only and 404s for unknown ids', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Page goal' });
  const taskId = await seedLanding(goalId, { title: 'Page landing' });
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });
  const hb = await heartbeat(JAN_SEND);
  const runId = hb.due_run_ids[0];
  await api('POST', `/api/reports/runs/${runId}/narrative`, {
    intro: 'Page intro.',
    highlights: [{ text: 'Page landing done', refs: [{ type: 'task', id: taskId }] }],
    lowlights: [],
  });

  const page = await api('GET', `/reports/${runId}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  assert.ok(page.text.includes('Work log report'));
  assert.ok(page.text.includes('Page intro.'));
  assert.ok(page.text.includes('Page landing done'));
  assert.ok(!page.text.includes('<form'), 'report page is read-only');

  const missing = await api('GET', '/reports/rr_missing');
  assert.equal(missing.status, 404);
});
