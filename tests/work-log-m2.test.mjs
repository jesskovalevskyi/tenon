import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-m2-'));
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
  const res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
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

async function seedLanding(goalId, {
  title = 'Ship it',
  doneAt = '2026-12-10T10:00:00.000Z',
  evidence = 'PR merged',
} = {}) {
  const taskId = uniq('tsk');
  await createTask(taskId, { title, goal_id: goalId, owner_agent: 'agent-a' });
  await ws.transitionTask(taskId, { target: 'done', actor: 'agent-a', evidence, now: doneAt });
  return taskId;
}

async function saveSchedule({
  id = 'rs_m2',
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

async function heartbeat(ranAt) {
  const res = await api('POST', '/api/heartbeat', { ran_at: ranAt, source: 'test' });
  assert.equal(res.status, 201, res.text);
  return res.json;
}

const JAN_SEND = '2027-01-01T09:00:00.000Z';

// ---------------------------------------------------------------------------
// skipped_no_goals
// ---------------------------------------------------------------------------

test('zero goals in scope: the run is skipped_no_goals, sends nothing and appears in the run list', async () => {
  resetData();
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });
  const hb = await heartbeat(JAN_SEND);
  assert.deepEqual(hb.due_run_ids, [], 'a skipped run is not actionable');
  const runs = await ws.listReportRuns({});
  assert.equal(runs.length, 1);
  const run = runs[0];
  assert.equal(run.status, 'skipped_no_goals');
  assert.equal(run.body_md, null);
  assert.equal(run.body_html, null);
  assert.equal(run.quiet, false);

  const list = await api('GET', '/api/reports/runs');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.count, 1);
  assert.equal(list.json.runs[0].status, 'skipped_no_goals');
  assert.equal(list.json.runs[0].report_url, `/reports/${run.id}`);

  // Repeating the heartbeat does not create a second skipped row.
  await heartbeat(JAN_SEND);
  assert.equal((await ws.listReportRuns({})).length, 1);
});

// ---------------------------------------------------------------------------
// Quiet report and first-report label
// ---------------------------------------------------------------------------

test('quiet period with goals: two-line quiet report, no narrative, deliverable', async () => {
  resetData();
  await createGoal({ title: 'Quiet goal' });
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });
  const hb = await heartbeat(JAN_SEND);
  assert.equal(hb.due_run_ids.length, 1);
  assert.equal(hb.due_runs[0].status, 'rendered');
  assert.equal(hb.due_runs[0].needs, 'delivery');
  const runId = hb.due_run_ids[0];
  const run = (await api('GET', `/api/reports/runs/${runId}`)).json.run;
  assert.equal(run.status, 'rendered');
  assert.equal(run.quiet, true);
  assert.equal(run.first_report, true);
  assert.ok(run.body_md.includes('No recorded activity for 2026-12-01T00:00:00.000Z to 2027-01-01T00:00:00.000Z.'));
  assert.ok(run.body_md.includes('Goals in scope: 1.'));
  assert.ok(run.body_md.includes('Open tasks: 0.'));
  assert.ok(run.body_md.includes('Next send: 2027-02-01T09:00:00.000Z.'));
  assert.ok(run.body_md.includes('First report'));
  assert.ok(run.body_html.includes('No recorded activity'));

  // The quiet run is already rendered; the narrative endpoint refuses it.
  const narrative = await api('POST', `/api/reports/runs/${runId}/narrative`, { highlights: [], lowlights: [] });
  assert.equal(narrative.status, 409, narrative.text);
  assert.equal(narrative.json.code, 'quiet_report');

  // Short chat report is one message containing content and the report link.
  const chat = await api('GET', `/api/reports/runs/${runId}/chat`);
  assert.equal(chat.status, 200, chat.text);
  assert.equal(chat.json.count, 1);
  assert.ok(chat.json.messages[0].text.includes('No recorded activity'));
  assert.ok(chat.json.messages[0].text.includes(`Full report: /reports/${runId}`));

  // Delivery marks it sent.
  const delivered = await api('POST', `/api/reports/runs/${runId}/delivered`, { channel: 'mail', message_id: 'quiet-1' });
  assert.equal(delivered.status, 200, delivered.text);
  assert.equal(delivered.json.run.status, 'sent');
});

test('first report is labeled only on the first run', async () => {
  resetData();
  const goalId = await createGoal({ title: 'First label goal' });
  const taskId = await seedLanding(goalId, { title: 'Dec landing', doneAt: '2026-12-10T10:00:00.000Z' });
  await seedLanding(goalId, { title: 'Jan landing', doneAt: '2027-01-05T10:00:00.000Z' });
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });

  let hb = await heartbeat(JAN_SEND);
  let runId = hb.due_run_ids[0];
  let r = await api('POST', `/api/reports/runs/${runId}/narrative`, {
    highlights: [{ text: 'Dec landing done', refs: [{ type: 'task', id: taskId }] }],
    lowlights: [],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.first_report, true);
  assert.ok(r.json.run.body_md.includes('First report'));

  hb = await heartbeat('2027-02-01T09:00:00.000Z');
  runId = hb.due_run_ids[0];
  r = await api('POST', `/api/reports/runs/${runId}/narrative`, { highlights: [], lowlights: [] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.run.first_report, false);
  assert.ok(!r.json.run.body_md.includes('First report'));
});

// ---------------------------------------------------------------------------
// Send now: duplicate warning and force=1
// ---------------------------------------------------------------------------

test('send-now warns on an already-sent period and force=1 creates a new run instead of a silent duplicate', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Send now goal' });
  await seedLanding(goalId);
  await saveSchedule({ now: '2026-12-01T00:00:00.000Z' });
  const now = '2027-01-02T00:00:00.000Z';

  let r = await api('POST', '/api/reports/send-now', { now });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.created, true);
  assert.equal(r.json.run.status, 'due');
  assert.equal(r.json.run.force, false);
  assert.equal(r.json.run.period_start, '2026-12-01T00:00:00.000Z');
  const firstId = r.json.run.id;

  // Not sent yet: repeating send-now returns the existing run without creating another.
  r = await api('POST', '/api/reports/send-now', { now });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, false);
  assert.equal(r.json.existing, true);
  assert.equal(r.json.run.id, firstId);

  // Render and deliver -> sent.
  await api('POST', `/api/reports/runs/${firstId}/narrative`, { highlights: [], lowlights: [] });
  r = await api('POST', `/api/reports/runs/${firstId}/delivered`, { channel: 'mail', message_id: 'sn-1' });
  assert.equal(r.json.run.status, 'sent');

  // Already sent: send-now without force warns and creates nothing.
  r = await api('POST', '/api/reports/send-now', { now });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'duplicate_warning');
  assert.equal(r.json.details.existing_run_id, firstId);
  assert.equal((await ws.listReportRuns({})).length, 1);

  // force=1 creates a new run for the same period, linked to the duplicate.
  r = await api('POST', '/api/reports/send-now', { now, force: 1 });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.created, true);
  assert.equal(r.json.run.force, true);
  assert.notEqual(r.json.run.id, firstId);
  assert.equal(r.json.duplicate_of, firstId);
  assert.equal((await ws.listReportRuns({})).length, 2);

  // A disabled schedule cannot send now.
  await saveSchedule({ enabled: false, now: '2027-01-03T00:00:00.000Z' });
  r = await api('POST', '/api/reports/send-now', { now });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'schedule_disabled');
});

// ---------------------------------------------------------------------------
// Chat delivery: per-section messages + link, message ids
// ---------------------------------------------------------------------------

test('long chat report splits into one message per section with the link on the final message; chat records message ids', async () => {
  resetData();
  const goalId = await createGoal({ title: 'Chat goal' });
  for (let i = 0; i < 30; i += 1) {
    await seedLanding(goalId, {
      title: `Chat landing number ${i} with a deliberately long title for length`,
      evidence: `Evidence for landing ${i} with enough words to make the report long`,
      doneAt: `2026-12-${String((i % 20) + 1).padStart(2, '0')}T10:00:00.000Z`,
    });
  }
  await saveSchedule({
    channels: {
      mail: { enabled: false, to: [] },
      chat: { enabled: true, target: 'chief_of_staff_thread' },
    },
    now: '2026-12-01T00:00:00.000Z',
  });
  const hb = await heartbeat(JAN_SEND);
  const runId = hb.due_run_ids[0];
  const narr = await api('POST', `/api/reports/runs/${runId}/narrative`, { highlights: [], lowlights: [] });
  assert.equal(narr.status, 200, narr.text);
  const run = narr.json.run;
  assert.ok(run.body_md.length > 3500, `expected a long report, got ${run.body_md.length}`);

  const chat = await api('GET', `/api/reports/runs/${runId}/chat`);
  assert.equal(chat.status, 200, chat.text);
  assert.ok(chat.json.count > 1, 'long report is split into sections');
  const sections = chat.json.messages.map((m) => m.section);
  for (const expected of ['Landings', 'KPI progress', 'Highlights', 'Lowlights', 'Plan for next period']) {
    assert.ok(sections.includes(expected), `missing section ${expected}: ${sections.join(', ')}`);
  }
  const last = chat.json.messages[chat.json.messages.length - 1];
  assert.ok(last.text.includes(`Full report: /reports/${runId}`));
  assert.ok(last.text.length > `Full report: /reports/${runId}`.length, 'link is never sent without content');
  for (const message of chat.json.messages) assert.ok(message.text.trim().length > 0);

  const messageIds = chat.json.messages.map((_, i) => `chat-${i + 1}`);
  const delivered = await api('POST', `/api/reports/runs/${runId}/delivered`, {
    channel: 'chat',
    message_ids: messageIds,
    delivered_at: '2027-01-01T09:30:00.000Z',
  });
  assert.equal(delivered.status, 200, delivered.text);
  assert.equal(delivered.json.run.status, 'sent');
  assert.equal(delivered.json.run.delivered_chat_id, messageIds[0]);
  assert.deepEqual(delivered.json.run.delivered_chat_ids, messageIds);
  assert.equal(delivered.json.run.delivered_chat_at, '2027-01-01T09:30:00.000Z');
});
