import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EMPTY_LABELS } from '../lib/work-log.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-m0-'));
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

const PERIOD_START = '2026-12-01T00:00:00.000Z';
const PERIOD_END = '2027-01-01T00:00:00.000Z';

// ---------------------------------------------------------------------------
// Schedule storage, API and validation
// ---------------------------------------------------------------------------

test('report schedule: empty GET returns defaults, PUT validates and stores one schedule per workspace', async () => {
  const empty = await api('GET', '/api/report-schedules');
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.schedule, null);
  assert.equal(empty.json.defaults.cadence, 'weekly');
  assert.equal(empty.json.defaults.timezone, 'UTC');

  // enabled requires at least one channel
  let r = await api('PUT', '/api/report-schedules', {
    enabled: true,
    cadence: 'weekly',
    send_time: '09:00',
    timezone: 'America/Los_Angeles',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: false, to: [] }, chat: { enabled: false, target: null } },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'channel_required');

  // invalid timezone
  r = await api('PUT', '/api/report-schedules', {
    enabled: false,
    timezone: 'Mars/Olympus',
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'invalid_timezone');

  // invalid send_time
  r = await api('PUT', '/api/report-schedules', { enabled: false, send_time: '25:00' });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'invalid_send_time');

  // selected scope requires at least one goal when enabled
  r = await api('PUT', '/api/report-schedules', {
    enabled: true,
    cadence: 'weekly',
    send_time: '09:00',
    timezone: 'UTC',
    goal_scope: { mode: 'selected', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['owner@example.com'] } },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'goal_scope_required');

  // invalid mail address
  r = await api('PUT', '/api/report-schedules', {
    enabled: true,
    channels: { mail: { enabled: true, to: ['not-an-email'] } },
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'invalid_mail_to');

  // valid create
  r = await api('PUT', '/api/report-schedules', {
    enabled: true,
    cadence: 'weekly',
    send_time: '09:00',
    timezone: 'America/Los_Angeles',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: {
      mail: { enabled: true, to: ['Owner@Example.com'] },
      chat: { enabled: false, target: null },
    },
  });
  assert.equal(r.status, 200, r.text);
  const saved = r.json.schedule;
  assert.equal(saved.enabled, true);
  assert.equal(saved.cadence, 'weekly');
  assert.equal(saved.timezone, 'America/Los_Angeles');
  assert.deepEqual(saved.channels.mail.to, ['owner@example.com']);
  assert.ok(saved.next_send_at, 'enabled schedule exposes next_send_at');

  // PATCH merges and keeps the same row/id (one per workspace)
  const patched = await api('PATCH', '/api/report-schedules', {
    cadence: 'monthly',
    send_time: '08:30',
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.schedule.id, saved.id);
  assert.equal(patched.json.schedule.cadence, 'monthly');
  assert.equal(patched.json.schedule.send_time, '08:30');
  assert.equal(patched.json.schedule.channels.mail.to[0], 'owner@example.com');

  const list = await api('GET', '/api/report-schedules');
  assert.equal(list.json.schedule.id, saved.id);
});

// ---------------------------------------------------------------------------
// KPI tables and API
// ---------------------------------------------------------------------------

test('goal KPIs: create, every value write appends a snapshot, current is the newest by as_of', async () => {
  const goalId = await createGoal({ title: 'KPI goal' });

  // source and as_of are required for a value write
  let r = await api('POST', `/api/goals/${goalId}/kpis`, {
    name: 'MRR', unit: 'USD', direction: 'increase', target: 200, value: 100, as_of: '2026-11-15',
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'source_required');

  r = await api('POST', `/api/goals/${goalId}/kpis`, {
    name: 'MRR', unit: 'USD', direction: 'increase', target: 200, value: 100, source: 'stripe',
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'as_of_required');

  // create with initial snapshot
  r = await api('POST', `/api/goals/${goalId}/kpis`, {
    name: 'MRR',
    unit: 'USD',
    direction: 'increase',
    baseline: 80,
    target: 200,
    source: 'stripe',
    source_url: 'https://example.com/metrics',
    value: 100,
    as_of: '2026-11-15',
  });
  assert.equal(r.status, 201, r.text);
  const kpi = r.json.kpi;
  assert.equal(kpi.current, 100);
  assert.equal(kpi.current_as_of, '2026-11-15T00:00:00.000Z');
  assert.equal(kpi.source, 'stripe');
  assert.equal(kpi.direction, 'increase');

  // append a newer value
  r = await api('POST', `/api/goals/${goalId}/kpis/${kpi.id}/values`, {
    value: 150,
    as_of: '2026-12-20',
    source: 'stripe export',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.kpi.current, 150);
  assert.equal(r.json.snapshot.value, 150);

  // appending an older as_of must append a snapshot but not regress the current cache
  r = await api('POST', `/api/goals/${goalId}/kpis/${kpi.id}/values`, {
    value: 90,
    as_of: '2026-11-01',
    source: 'backfill',
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.kpi.current, 150);
  assert.equal(r.json.kpi.current_as_of, '2026-12-20T00:00:00.000Z');

  const snaps = await api('GET', `/api/goals/${goalId}/kpis/${kpi.id}/snapshots`);
  assert.equal(snaps.status, 200, snaps.text);
  assert.equal(snaps.json.count, 3);
  assert.deepEqual(snaps.json.snapshots.map((s) => s.value), [90, 100, 150]);

  // values cannot be patched directly
  const patchValue = await api('PATCH', `/api/goals/${goalId}/kpis/${kpi.id}`, { value: 999 });
  assert.equal(patchValue.status, 400, patchValue.text);
  assert.equal(patchValue.json.code, 'value_requires_snapshot');

  // metadata patch works
  const patchMeta = await api('PATCH', `/api/goals/${goalId}/kpis/${kpi.id}`, { target: 250 });
  assert.equal(patchMeta.status, 200, patchMeta.text);
  assert.equal(patchMeta.json.kpi.target, 250);

  const list = await api('GET', `/api/goals/${goalId}/kpis`);
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.count, 1);
  assert.equal(list.json.kpis[0].id, kpi.id);
});

// ---------------------------------------------------------------------------
// Data pack + deterministic renderer + preview
// ---------------------------------------------------------------------------

test('seeded workspace: data pack landings, KPI rows, plan, and renderer exact labels', async () => {
  const goalA = await createGoal({
    title: 'Launch Tenon',
    next_steps: 'Ship docs',
    target_date: '2027-01-15',
  });
  const goalB = await createGoal({ title: 'Empty goal' });
  const droppedGoal = await createGoal({ title: 'Old bet', state: 'dropped' });

  // Landings: top-level done task with evidence.
  const tLand = uniq('tsk_land');
  await createTask(tLand, {
    title: 'Land the report', goal_id: goalA, owner_agent: 'agent-a',
    state: 'scheduled', next_check_at: '2026-12-05T10:00:00.000Z',
  });
  await ws.transitionTask(tLand, {
    target: 'done', actor: 'agent-a', evidence: 'PR #123 merged', now: '2026-12-10T10:00:00.000Z',
  });

  // Done -> reopened -> done again: the latest done transition in the period counts.
  await ws.logEvent({
    taskId: tLand, type: 'task_transitioned', actor: 'agent-a',
    data: { from: 'done', to: 'scheduled', reason: 'reopened' },
    at: '2026-12-11T10:00:00.000Z',
  });
  await ws.logEvent({
    taskId: tLand, type: 'task_transitioned', actor: 'agent-a',
    data: { from: 'scheduled', to: 'done', reason: 'shipped', evidence: 'final evidence' },
    at: '2026-12-12T10:00:00.000Z',
  });

  // Parent + subtask both done in the period: subtask collapsed under parent.
  const tParent = uniq('tsk_parent');
  const tChild = uniq('tsk_child');
  await createTask(tParent, { title: 'Parent story', goal_id: goalA, owner_agent: 'agent-b' });
  await createTask(tChild, {
    title: 'Child story', goal_id: goalA, owner_agent: 'agent-b', parent_id: tParent,
  });
  await ws.transitionTask(tChild, {
    target: 'done', actor: 'agent-b', evidence: 'child shipped', now: '2026-12-13T09:00:00.000Z',
  });
  await ws.transitionTask(tParent, {
    target: 'done', actor: 'agent-b', evidence: 'parent shipped', now: '2026-12-14T09:00:00.000Z',
  });

  // Dropped goal with activity in the period is included and labeled dropped.
  const tDropped = uniq('tsk_dropped');
  await createTask(tDropped, { title: 'Dropped-goal landing', goal_id: droppedGoal, owner_agent: 'agent-c' });
  await ws.transitionTask(tDropped, {
    target: 'done', actor: 'agent-c', evidence: 'wrapped up', now: '2026-12-15T09:00:00.000Z',
  });

  // KPI on goal A: start (before period start), end (inside period), target.
  let r = await api('POST', `/api/goals/${goalA}/kpis`, {
    name: 'MRR', unit: 'USD', direction: 'increase', target: 200,
    value: 100, as_of: '2026-11-15', source: 'stripe',
  });
  assert.equal(r.status, 201, r.text);
  const kpiMrr = r.json.kpi;
  r = await api('POST', `/api/goals/${goalA}/kpis/${kpiMrr.id}/values`, {
    value: 150, as_of: '2026-12-20', source: 'stripe',
  });
  assert.equal(r.status, 201, r.text);

  // KPI with no snapshot at/before period start: start not recorded, stale end label.
  r = await api('POST', `/api/goals/${goalA}/kpis`, {
    name: 'Users', unit: 'count', direction: 'increase', target: 500,
    value: 42, as_of: '2026-12-10', source: 'analytics',
  });
  assert.equal(r.status, 201, r.text);
  const kpiUsers = r.json.kpi;

  // KPI regression for lowlights.
  r = await api('POST', `/api/goals/${goalA}/kpis`, {
    name: 'NPS', direction: 'increase', target: 60,
    value: 50, as_of: '2026-11-20', source: 'survey',
  });
  const kpiNps = r.json.kpi;
  r = await api('POST', `/api/goals/${goalA}/kpis/${kpiNps.id}/values`, {
    value: 45, as_of: '2026-12-20', source: 'survey',
  });
  assert.equal(r.status, 201, r.text);

  // Plan: scheduled task in next period; next_steps mentions it (dedupe rule).
  const tPlan = uniq('tsk_plan');
  await createTask(tPlan, {
    title: 'Write launch post', goal_id: goalA, owner_agent: 'agent-d',
    state: 'scheduled', next_check_at: '2027-01-05T10:00:00.000Z',
  });
  // Goal B has no plan at all.
  // Lowlight: open action item + blocked task.
  const tBlocked = uniq('tsk_blocked');
  await createTask(tBlocked, { title: 'Blocked thing', goal_id: goalA, owner_agent: 'agent-e' });
  await ws.createActionItem(tBlocked, {
    id: uniq('act'), headline: 'Need a decision', question: 'Which?', context: null,
    options: '[]', kind: 'info', recommendation: null, needs_by: '2027-01-03T10:00:00.000Z',
    if_missed: null, amount: null, links: '[]', dedupeKey: null, queue_task_id: null,
    source: 'seed', actor: 'seed', now: '2026-12-16T10:00:00.000Z',
  });

  // Preview for December 2026, schedule disabled.
  await api('PUT', '/api/report-schedules', {
    enabled: false,
    cadence: 'monthly',
    send_time: '09:00',
    timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['owner@example.com'] }, chat: { enabled: false, target: null } },
  });

  const before = JSON.stringify(await ws.exportData());
  const preview = await api('GET', `/api/reports/preview?period_start=${encodeURIComponent(PERIOD_START)}&period_end=${encodeURIComponent(PERIOD_END)}`);
  assert.equal(preview.status, 200, preview.text);
  const p = preview.json.preview;
  assert.equal(p.sent, false);
  assert.equal(p.period_start, PERIOD_START);
  assert.equal(p.period_end, PERIOD_END);

  const pack = p.pack;
  assert.ok(pack.scope.resolved_goal_ids.includes(goalA));
  assert.ok(pack.scope.resolved_goal_ids.includes(goalB));
  assert.ok(pack.scope.resolved_goal_ids.includes(droppedGoal));
  const droppedScope = pack.scope.goals.find((g) => g.id === droppedGoal);
  assert.equal(droppedScope.dropped, true);

  // Landings: three top-level landings; latest done transition wins; subtask collapsed.
  assert.equal(pack.landings.length, 3);
  const land = pack.landings.find((l) => l.task_id === tLand);
  assert.equal(land.evidence_text, 'final evidence');
  assert.equal(land.done_at, '2026-12-12T10:00:00.000Z');
  const parent = pack.landings.find((l) => l.task_id === tParent);
  assert.equal(parent.subtasks.length, 1);
  assert.equal(parent.subtasks[0].task_id, tChild);
  assert.ok(!pack.landings.some((l) => l.task_id === tChild), 'subtask is not a separate landing');
  const droppedLanding = pack.landings.find((l) => l.task_id === tDropped);
  assert.equal(droppedLanding.goal_dropped, true);

  // KPI progress.
  const kpiGroup = pack.kpi_progress.find((g) => g.goal_id === goalA);
  const mrr = kpiGroup.kpis.find((k) => k.kpi_id === kpiMrr.id);
  assert.equal(mrr.start_value, 100);
  assert.equal(mrr.end_value, 150);
  assert.equal(mrr.change, 50);
  assert.equal(mrr.target, 200);
  assert.equal(mrr.stale, true); // Dec 20 snapshot is older than the Jan 1 period_end
  assert.equal(mrr.stale_label, 'last reported 2026-12-20');
  assert.equal(mrr.missing_start, false);
  const users = kpiGroup.kpis.find((k) => k.kpi_id === kpiUsers.id);
  assert.equal(users.start_value, null);
  assert.equal(users.missing_start, true);
  assert.equal(users.start_label, EMPTY_LABELS.kpi_start_missing);
  assert.equal(users.end_value, 42);
  assert.equal(users.stale, true);
  assert.equal(users.stale_label, 'last reported 2026-12-10');
  const nps = kpiGroup.kpis.find((k) => k.kpi_id === kpiNps.id);
  assert.equal(nps.change, -5);

  // Plan: scheduled task in the next period; next_steps mentions the task title -> dedupe.
  const planA = pack.plan.find((x) => x.goal_id === goalA);
  assert.equal(planA.next_steps, 'Ship docs');
  assert.equal(planA.scheduled_tasks.length, 1);
  assert.equal(planA.scheduled_tasks[0].task_id, tPlan);
  assert.ok(planA.target_date === null || planA.target_date === '2027-01-15');
  const planB = pack.plan.find((x) => x.goal_id === goalB);
  assert.equal(planB.empty, true);

  // Renderer: all six sections in order, exact empty labels where applicable.
  const md = p.body_md;
  const idxHeader = md.indexOf('# Tenon work log');
  const idxLandings = md.indexOf('## Landings');
  const idxKpi = md.indexOf('## KPI progress');
  const idxHigh = md.indexOf('## Highlights');
  const idxLow = md.indexOf('## Lowlights');
  const idxPlan = md.indexOf('## Plan for next period');
  assert.ok(idxHeader >= 0 && idxLandings > idxHeader && idxKpi > idxLandings
    && idxHigh > idxKpi && idxLow > idxHigh && idxPlan > idxLow, md);

  assert.ok(md.includes('Land the report'));
  assert.ok(md.includes('final evidence'));
  assert.ok(md.includes('subtask: Child story'));
  assert.ok(md.includes('Old bet (dropped)'));
  assert.ok(md.includes('MRR: start 100; end 150; target 200; change 50'));
  assert.ok(md.includes('Users: start start not recorded; end 42'));
  assert.ok(md.includes('last reported 2026-12-10'));
  assert.ok(md.includes('No KPI defined for this goal'));
  assert.ok(md.includes('No plan recorded for this goal.'));
  assert.ok(md.includes('Scheduled: Write launch post'));
  assert.ok(md.includes('Open ask: Need a decision'));

  // Preview sent nothing: no data changed.
  const afterData = JSON.stringify(await ws.exportData());
  assert.equal(afterData, before);
});

test('empty period: exact empty labels for landings, highlights, lowlights, plan and KPI', async () => {
  const goalId = await createGoal({ title: 'Quiet goal' });
  const preview = await api(
    'GET',
    `/api/reports/preview?period_start=${encodeURIComponent('2025-01-01T00:00:00.000Z')}&period_end=${encodeURIComponent('2025-02-01T00:00:00.000Z')}&scope=selected&goal_id=${goalId}`,
  );
  assert.equal(preview.status, 200, preview.text);
  const md = preview.json.preview.body_md;
  assert.ok(md.includes(EMPTY_LABELS.landings), md);
  assert.ok(md.includes(EMPTY_LABELS.kpi_none), md);
  assert.ok(md.includes(EMPTY_LABELS.highlights), md);
  assert.ok(md.includes(EMPTY_LABELS.lowlights), md);
  assert.ok(md.includes(EMPTY_LABELS.plan), md);
});

test('selected scope reports unknown goal ids as goal removed in the header', async () => {
  const goalId = await createGoal({ title: 'Selected goal' });
  const missingId = uniq('goal_missing');
  const preview = await api(
    'GET',
    `/api/reports/preview?period_start=${encodeURIComponent(PERIOD_START)}&period_end=${encodeURIComponent(PERIOD_END)}&scope=selected&goal_id=${goalId}&goal_id=${missingId}`,
  );
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(preview.json.preview.pack.scope.removed_goal_ids, [missingId]);
  assert.ok(preview.json.preview.body_md.includes(`goal removed: ${missingId}`));
});

test('data pack endpoint matches preview pack and supports cadence/timezone defaults', async () => {
  const packRes = await api('GET', '/api/reports/data-pack?cadence=weekly&timezone=America/Los_Angeles&now=2026-12-30T15:35:00.000Z');
  assert.equal(packRes.status, 200, packRes.text);
  assert.equal(packRes.json.pack.period_start, '2026-12-21T08:00:00.000Z');
  assert.equal(packRes.json.pack.period_end, '2026-12-28T08:00:00.000Z');
  assert.ok(packRes.json.pack.pack_hash);

  const previewRes = await api('GET', '/api/reports/preview?cadence=weekly&timezone=America/Los_Angeles&now=2026-12-30T15:35:00.000Z');
  assert.equal(previewRes.status, 200, previewRes.text);
  assert.equal(previewRes.json.preview.pack_hash, packRes.json.pack.pack_hash);
  assert.equal(previewRes.json.preview.body_md.includes('## Landings'), true);
});

test('plan dedupe: a scheduled task also mentioned in next_steps is printed once with owner and next_check_at', async () => {
  const goalId = await createGoal({ title: 'Dedupe goal', next_steps: 'Write launch post' });
  const tPlan = uniq('tsk_dedupe');
  await createTask(tPlan, {
    title: 'Write launch post', goal_id: goalId, owner_agent: 'agent-z',
    state: 'scheduled', next_check_at: '2027-01-06T10:00:00.000Z',
  });
  const preview = await api(
    'GET',
    `/api/reports/preview?period_start=${encodeURIComponent(PERIOD_START)}&period_end=${encodeURIComponent(PERIOD_END)}&scope=selected&goal_id=${goalId}`,
  );
  assert.equal(preview.status, 200, preview.text);
  const md = preview.json.preview.body_md;
  const planStart = md.indexOf('## Plan for next period');
  const planMd = md.slice(planStart);
  assert.ok(planMd.includes('Scheduled: Write launch post — owner agent-z — next check 2027-01-06T10:00:00.000Z'), planMd);
  assert.ok(!planMd.includes('Next steps:'), planMd);
  assert.equal(planMd.split('Write launch post').length - 1, 1, 'task is printed once');
});

test('preview works when the schedule is disabled and never sends', async () => {
  const r = await api('PUT', '/api/report-schedules', {
    enabled: false,
    cadence: 'daily',
    send_time: '09:00',
    timezone: 'UTC',
    channels: { mail: { enabled: true, to: ['owner@example.com'] } },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.schedule.next_send_at, null);
  const preview = await api('GET', '/api/reports/preview?now=2026-12-30T15:35:00.000Z');
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.preview.sent, false);
  assert.equal(preview.json.preview.period_start, '2026-12-29T00:00:00.000Z');
  assert.equal(preview.json.preview.period_end, '2026-12-30T00:00:00.000Z');
});
