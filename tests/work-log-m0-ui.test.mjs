// Hosted UI: work-log M0 settings, goal-page KPI entry, and preview page.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-m0-ui-'));
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie, headers = {}, form } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = typeof form === 'string' ? form : new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email, { sub, name } = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie, `login cookie for ${email}`);
  return cookie;
}

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_wl', name: 'Work Log Co', slug: 'wl', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.createInvite('ws_wl', {
  id: 'inv_bob_wl', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
});
const ws = store.forWorkspace('ws_wl');
await ws.createGoal({
  id: 'goal_a', title: 'Alpha launch', outcome: 'Ship alpha',
  status_note: null, next_steps: 'Ship the alpha', state: 'active', owner_agent: 'agent-a', target_date: null,
  actor: 'seed', now,
});
await ws.createGoal({
  id: 'goal_b', title: 'Beta polish', outcome: 'Polish beta',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent-b', target_date: null,
  actor: 'seed', now,
});

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });

// --- in-memory stubs for the backend contract Bob is landing -----------------
let scheduleRow = null;
let lastSaved = null;
let kpis = [];
const snapshots = new Map();

ws.getReportSchedule = async () => scheduleRow;
ws.saveReportSchedule = async (payload) => {
  lastSaved = payload;
  scheduleRow = { id: payload.id || 'rpt_1', ...payload };
  return scheduleRow;
};
ws.listGoalKpis = async (goalId) => kpis.filter((k) => k.goal_id === goalId);
ws.getGoalKpi = async (id) => kpis.find((k) => k.id === id) || null;
ws.createGoalKpi = async (data) => {
  const k = {
    id: data.id, workspace_id: 'ws_wl', goal_id: data.goal_id, name: data.name, unit: data.unit,
    direction: data.direction, baseline: data.baseline, target: data.target, current: null,
    current_as_of: null, source: data.source, source_url: data.source_url,
    updated_by: data.updated_by, created_at: data.now, updated_at: data.now,
  };
  kpis.push(k);
  return k;
};
ws.appendGoalKpiSnapshot = async (data) => {
  const k = kpis.find((x) => x.id === data.kpi_id);
  const s = {
    id: data.id, workspace_id: 'ws_wl', goal_id: data.goal_id, kpi_id: data.kpi_id,
    value: data.value, as_of: data.as_of, source: data.source,
    recorded_by: data.recorded_by, recorded_at: data.recorded_at,
  };
  const list = snapshots.get(data.kpi_id) || [];
  list.push(s);
  snapshots.set(data.kpi_id, list);
  if (k) {
    k.current = s.value;
    k.current_as_of = s.as_of;
    k.source = s.source;
    k.updated_at = s.recorded_at;
  }
  return { kpi: k, snapshot: s };
};
ws.listGoalKpiSnapshots = async ({ kpiId }) => snapshots.get(kpiId) || [];

let previewPack = null;
ws.buildWorkLogPreview = async () => previewPack;

function pack(overrides = {}) {
  return {
    version: 1,
    generated_at: '2026-12-29T14:00:00.000Z',
    workspace: { id: 'ws_wl', name: 'Work Log Co', slug: 'wl' },
    cadence: 'weekly',
    timezone: 'America/Los_Angeles',
    period_start: '2026-12-22T08:00:00.000Z',
    period_end: '2026-12-29T08:00:00.000Z',
    scope: { mode: 'all', count: 2, resolved_goal_ids: ['goal_a', 'goal_b'], removed_goal_ids: [] },
    landings: [
      { task_id: 'tsk_1', title: 'Ship alpha', goal_id: 'goal_a', goal_title: 'Alpha launch', owner_agent: 'agent-a', done_at: '2026-12-23T10:00:00.000Z', evidence_text: 'artifact verified' },
    ],
    landings_by_goal: [
      { goal_id: 'goal_a', goal_title: 'Alpha launch', goal_dropped: false, landings: [
        { task_id: 'tsk_1', title: 'Ship alpha', owner_agent: 'agent-a', done_at: '2026-12-23T10:00:00.000Z', evidence_text: 'artifact verified' },
      ] },
    ],
    kpi_progress: [
      { goal_id: 'goal_a', goal_title: 'Alpha launch', kpis: [
        { kpi_id: 'kpi_1', name: 'Active users', start_value: 10, end_value: 12, target: 100, change: 2, end_as_of: '2026-12-28T00:00:00.000Z', end_source: 'analytics', stale: false, stale_label: null },
      ] },
    ],
    highlights: [{ kind: 'landing', text: 'Ship alpha done for Alpha launch', refs: [{ type: 'task', id: 'tsk_1' }] }],
    lowlights: [{ kind: 'blocked_task', text: '"Beta task" blocked on owner', refs: [{ type: 'task', id: 'tsk_2' }] }],
    plan: [
      { goal_id: 'goal_a', goal_title: 'Alpha launch', next_steps: 'Ship the alpha', scheduled_tasks: [], open_asks: [], target_date: null, next_steps_mentions_task_ids: [], empty: false },
    ],
    ...overrides,
  };
}

test('settings page links to Reports / Work log and renders the full form', async () => {
  const settings = await req('GET', '/w/wl/settings', { cookie: aliceCookie });
  assert.equal(settings.status, 200, settings.text);
  assert.match(settings.text, /<a class="card settings-reports-card" href="\/w\/wl\/settings\/reports" data-reports-card>[\s\S]*?Reports \/ Work log/);
  assert.match(settings.text, /Open reports settings\s*<span class="chevron" aria-hidden="true">›<\/span>/);
  assert.match(settings.text, /\.settings-reports-cta \{[^}]*min-height: 44px/);
  assert.match(settings.text, /<a class="settings-empty-link" href="\/w\/wl\/settings\/reports">No reports yet — set up a schedule<\/a>/);

  const page = await req('GET', '/w/wl/settings/reports', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h1>Reports \/ Work log<\/h1>/);
  assert.match(page.text, /name="enabled"/);
  for (const cadence of ['daily', 'weekly', 'monthly', 'quarterly']) {
    assert.match(page.text, new RegExp(`<option value="${cadence}"`));
  }
  assert.match(page.text, /name="send_time"/);
  assert.match(page.text, /name="timezone"/);
  assert.match(page.text, /name="goal_scope_mode" value="all"/);
  assert.match(page.text, /name="goal_scope_mode" value="selected"/);
  assert.match(page.text, /name="goal_ids" value="goal_a"/);
  assert.match(page.text, /name="goal_ids" value="goal_b"/);
  assert.match(page.text, /name="mail_enabled"/);
  assert.match(page.text, /name="mail_to"/);
  assert.match(page.text, /name="chat_enabled"[^>]* disabled>/);
  assert.match(page.text, /Chat stays off until a chief-of-staff thread is bound\./);
  assert.match(page.text, /href="\/w\/wl\/settings\/reports\/preview">Preview<\/a>/);
});

test('settings page reports card is visibly actionable and empty state links to schedule setup', async () => {
  const settings = await req('GET', '/w/wl/settings', { cookie: aliceCookie });
  assert.equal(settings.status, 200, settings.text);
  assert.match(settings.text, /<a class="card settings-reports-card" href="\/w\/wl\/settings\/reports" data-reports-card>/);
  assert.match(settings.text, /<span class="btn settings-reports-cta">Open reports settings <span class="chevron" aria-hidden="true">›<\/span><\/span>/);
  assert.match(settings.text, /\.settings-reports-card:focus-visible \{ outline: 2px solid #1d4ed8; outline-offset: 2px; \}/);
  assert.match(settings.text, /<a class="settings-empty-link" href="\/w\/wl\/settings\/reports">No reports yet — set up a schedule<\/a>/);
  assert.match(settings.text, /\.settings-empty-link \{[^}]*min-height: 44px/);
  assert.doesNotMatch(settings.text, /No work log reports yet\./);
});

test('saving a valid schedule persists the spec shape and redirects', async () => {
  const page = await req('GET', '/w/wl/settings/reports', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const form = [
    ['_csrf', csrf],
    ['enabled', '1'],
    ['cadence', 'monthly'],
    ['send_time', '08:30'],
    ['timezone', 'America/Los_Angeles'],
    ['goal_scope_mode', 'selected'],
    ['goal_ids', 'goal_a'],
    ['goal_ids', 'goal_b'],
    ['mail_enabled', '1'],
    ['mail_to', 'alice@example.com'],
  ];
  const res = await req('POST', '/w/wl/settings/reports', { cookie: aliceCookie, form });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/wl/settings/reports?flash=report_schedule_saved');
  assert.ok(lastSaved, 'saveReportSchedule called');
  assert.equal(lastSaved.enabled, true);
  assert.equal(lastSaved.cadence, 'monthly');
  assert.equal(lastSaved.send_time, '08:30');
  assert.equal(lastSaved.timezone, 'America/Los_Angeles');
  assert.deepEqual(lastSaved.goal_scope, { mode: 'selected', goal_ids: ['goal_a', 'goal_b'] });
  assert.deepEqual(lastSaved.channels.mail, { enabled: true, to: ['alice@example.com'] });
  assert.equal(lastSaved.channels.chat.enabled, false);
  assert.equal(lastSaved.channels.chat.target, null);

  const afterPage = await req('GET', '/w/wl/settings/reports', { cookie: aliceCookie });
  assert.equal(afterPage.status, 200, afterPage.text);
  assert.match(afterPage.text, /<option value="monthly" selected>Monthly<\/option>/);
  assert.match(afterPage.text, /value="08:30"/);
  assert.match(afterPage.text, /value="America\/Los_Angeles"/);
  assert.match(afterPage.text, /name="goal_ids" value="goal_a" checked/);
});

test('validation messages match server rules', async () => {
  const page = await req('GET', '/w/wl/settings/reports', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);

  const cases = [
    {
      form: { _csrf: csrf, enabled: '1', cadence: 'weekly', send_time: '09:00', timezone: 'UTC', goal_scope_mode: 'all', mail_enabled: '0' },
      message: 'enabled requires at least one enabled channel',
    },
    {
      form: { _csrf: csrf, enabled: '0', cadence: 'weekly', send_time: '9am', timezone: 'UTC', goal_scope_mode: 'all', mail_enabled: '1', mail_to: 'a@example.com' },
      message: 'send_time must be HH:MM (24-hour)',
    },
    {
      form: { _csrf: csrf, enabled: '0', cadence: 'weekly', send_time: '09:00', timezone: 'Mars/Olympus', goal_scope_mode: 'all', mail_enabled: '1', mail_to: 'a@example.com' },
      message: 'timezone must be a valid IANA time zone name',
    },
    {
      form: { _csrf: csrf, enabled: '0', cadence: 'weekly', send_time: '09:00', timezone: 'UTC', goal_scope_mode: 'all', mail_enabled: '1', mail_to: 'not-an-email' },
      message: 'channels.mail.to contains an invalid email address: not-an-email',
    },
    {
      form: { _csrf: csrf, enabled: '1', cadence: 'weekly', send_time: '09:00', timezone: 'UTC', goal_scope_mode: 'selected', mail_enabled: '1', mail_to: 'a@example.com' },
      message: 'goal_scope.goal_ids requires at least one goal when mode is selected',
    },
    {
      form: { _csrf: csrf, enabled: '1', cadence: 'weekly', send_time: '09:00', timezone: 'UTC', goal_scope_mode: 'all', mail_enabled: '0', chat_enabled: '1' },
      message: 'channels.chat.target is required when chat is enabled',
    },
  ];
  for (const c of cases) {
    const res = await req('POST', '/w/wl/settings/reports', { cookie: aliceCookie, form: c.form });
    assert.equal(res.status, 400, `${c.message}: ${res.text.slice(0, 300)}`);
    assert.match(res.text, new RegExp(c.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  const noCsrf = await req('POST', '/w/wl/settings/reports', {
    cookie: aliceCookie,
    form: { cadence: 'weekly', send_time: '09:00', timezone: 'UTC' },
  });
  assert.equal(noCsrf.status, 403);
});

test('chat is enabled once a chief-of-staff thread is bound', async () => {
  scheduleRow = {
    id: 'rpt_1', enabled: false, cadence: 'weekly', send_time: '09:00', timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['alice@example.com'] }, chat: { enabled: false, target: 'chief_of_staff_thread' } },
  };
  const page = await req('GET', '/w/wl/settings/reports', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.doesNotMatch(page.text, /name="chat_enabled"[^>]* disabled/);
  assert.match(page.text, /name="chat_target" value="chief_of_staff_thread"/);

  const csrf = csrfFrom(page.text);
  const res = await req('POST', '/w/wl/settings/reports', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf, enabled: '1', cadence: 'weekly', send_time: '09:00', timezone: 'UTC',
      goal_scope_mode: 'all', mail_enabled: '0', chat_enabled: '1', chat_target: 'chief_of_staff_thread',
    },
  });
  assert.equal(res.status, 303, res.text);
  assert.equal(lastSaved.channels.chat.enabled, true);
  assert.equal(lastSaved.channels.chat.target, 'chief_of_staff_thread');
  assert.equal(lastSaved.channels.mail.enabled, false);
});

test('preview page shows all six sections in order and the nothing-sent banner', async () => {
  previewPack = pack();
  scheduleRow = {
    id: 'rpt_1', enabled: false, cadence: 'weekly', send_time: '09:00', timezone: 'America/Los_Angeles',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['alice@example.com'] }, chat: { enabled: false, target: null } },
  };
  const page = await req('GET', '/w/wl/settings/reports/preview', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<div class="banner preview-banner" role="status"><strong>Preview - nothing sent<\/strong>/);
  const sections = ['Header', 'Landings', 'KPI progress', 'Highlights', 'Lowlights', 'Plan for next period'];
  let at = -1;
  for (const name of sections) {
    const next = page.text.indexOf(`<h2>${name}</h2>`, at + 1);
    assert.ok(next > at, `section ${name} in order`);
    at = next;
  }
  assert.match(page.text, /Ship alpha/);
  assert.match(page.text, /Active users/);
  assert.match(page.text, /Ship alpha done for Alpha launch/);
  assert.match(page.text, /Beta task/);
  assert.match(page.text, /Ship the alpha/);
});

test('preview empty labels are exact', async () => {
  previewPack = pack({
    landings: [],
    landings_by_goal: [],
    kpi_progress: [{ goal_id: 'goal_a', goal_title: 'Alpha launch', kpis: [] }],
    highlights: [],
    lowlights: [],
    plan: [{ goal_id: 'goal_a', goal_title: 'Alpha launch', next_steps: null, scheduled_tasks: [], open_asks: [], target_date: null, next_steps_mentions_task_ids: [], empty: true }],
  });
  const page = await req('GET', '/w/wl/settings/reports/preview', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /No landings recorded in this period\./);
  assert.match(page.text, /No KPI defined for this goal/);
  assert.match(page.text, /No highlights recorded\./);
  assert.match(page.text, /No lowlights recorded\./);
  assert.match(page.text, /No plan recorded for this goal\./);
});

test('goal page shows KPI entry and history, and records values', async () => {
  kpis = [];
  snapshots.clear();
  const page = await req('GET', '/w/wl/goals/goal_a', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<section class="goal-kpis" id="goal-kpis">/);
  assert.match(page.text, /<summary>Add KPI<\/summary>/);
  for (const field of ['name', 'unit', 'direction', 'baseline', 'target', 'current', 'as_of', 'source', 'source_url']) {
    assert.match(page.text, new RegExp(`name="${field}"`), `KPI form field ${field}`);
  }
  const csrf = csrfFrom(page.text);

  const create = await req('POST', '/w/wl/goals/goal_a/kpis', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf, name: 'Active users', unit: 'users', direction: 'increase',
      baseline: '10', target: '100', current: '12', as_of: '2026-12-28', source: 'analytics', source_url: 'https://example.com/users',
    },
  });
  assert.equal(create.status, 303, create.text);
  assert.equal(create.location, '/w/wl/goals/goal_a?flash=kpi_created');
  assert.equal(kpis.length, 1);
  assert.equal(kpis[0].name, 'Active users');
  assert.equal(kpis[0].unit, 'users');
  assert.equal(kpis[0].baseline, 10);
  assert.equal(kpis[0].target, 100);
  assert.equal(kpis[0].current, 12);
  assert.equal(snapshots.get(kpis[0].id).length, 1);

  const kpiId = kpis[0].id;
  const afterCreate = await req('GET', '/w/wl/goals/goal_a', { cookie: aliceCookie });
  assert.equal(afterCreate.status, 200, afterCreate.text);
  assert.match(afterCreate.text, /<strong>Active users<\/strong>/);
  assert.match(afterCreate.text, /History/);
  assert.match(afterCreate.text, /as of 2026-12-28/);
  assert.match(afterCreate.text, new RegExp(`/w/wl/goals/goal_a/kpis/${kpiId}/snapshots`));

  const csrf2 = csrfFrom(afterCreate.text);
  const record = await req('POST', `/w/wl/goals/goal_a/kpis/${kpiId}/snapshots`, {
    cookie: aliceCookie,
    form: { _csrf: csrf2, value: '15', as_of: '2026-12-29', source: 'analytics' },
  });
  assert.equal(record.status, 303, record.text);
  assert.equal(record.location, '/w/wl/goals/goal_a?flash=kpi_recorded');
  assert.equal(snapshots.get(kpiId).length, 2);
  assert.equal(kpis[0].current, 15);

  const bad = await req('POST', '/w/wl/goals/goal_a/kpis', {
    cookie: aliceCookie,
    form: { _csrf: csrf2, name: '', direction: 'increase', current: 'x', as_of: '', source: '' },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /name is required/);
  assert.match(bad.text, /current must be a finite number/);
  assert.match(bad.text, /as_of is required and must be an ISO date or timestamp/);
  assert.match(bad.text, /source is required and must be a non-empty string/);
});

test('report settings are owner-only', async () => {
  const page = await req('GET', '/w/wl/settings/reports', { cookie: bobCookie });
  assert.equal(page.status, 403, page.text);
  const preview = await req('GET', '/w/wl/settings/reports/preview', { cookie: bobCookie });
  assert.equal(preview.status, 403, preview.text);
});

test('work-log M1 UI: settings latest run status/delivery and read-only report page', async () => {
  if (!scheduleRow) scheduleRow = { id: 'rpt_ui', enabled: true, cadence: 'weekly', send_time: '09:00', timezone: 'UTC' };
  const bodyHtml = '<h1>Tenon work log — UI Co</h1><p>Cadence: weekly</p><p>Period: 2026-12-22T08:00:00.000Z to 2026-12-29T08:00:00.000Z (UTC)</p><p>Generated: 2026-12-29T09:00:00.000Z</p><p>Scope: 2 goals (all)</p><h2>Landings</h2><p>No landings recorded in this period.</p><h2>KPI progress</h2><p>No KPI defined for this goal</p><h2>Highlights</h2><p>No highlights recorded.</p><h2>Lowlights</h2><p>No lowlights recorded.</p><h2>Plan for next period</h2><p>No plan recorded for this goal.</p>';
  const { run } = await ws.createReportRunIfAbsent({
    id: 'rr_ui_m1', schedule_id: scheduleRow.id,
    period_start: '2026-12-22T08:00:00.000Z', period_end: '2026-12-29T08:00:00.000Z',
    cadence: 'weekly', timezone: 'UTC', goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['alice@example.com'] }, chat: { enabled: true, target: 'chief_of_staff_thread' } },
    status: 'due', pack_json: { version: 1 }, created_at: now,
  });
  await ws.updateReportRun(run.id, { set: {
    status: 'rendered', body_html: bodyHtml, body_md: 'md', first_report: true,
    delivered_mail_at: '2026-12-29T09:05:00.000Z', failed_chat_at: '2026-12-29T09:06:00.000Z',
    failed_channel: 'chat', delivery_attempts: 2, error: 'chat delivery failed; retrying',
  }, now });

  const settings = await req('GET', '/w/wl/settings/reports', { cookie: aliceCookie });
  assert.equal(settings.status, 200, settings.text);
  assert.match(settings.text, /data-work-log-runs/);
  assert.match(settings.text, /Latest runs/);
  assert.match(settings.text, /data-run-id="rr_ui_m1"/);
  assert.match(settings.text, /data-run-status="rendered"/);
  assert.match(settings.text, /mail delivered/);
  assert.match(settings.text, /chat failed/);
  assert.match(settings.text, /retry 2 \(chat\)/);
  assert.match(settings.text, /chat delivery failed; retrying/);
  assert.match(settings.text, /href="\/reports\/rr_ui_m1">Open report</);

  const report = await req('GET', '/reports/rr_ui_m1', { cookie: aliceCookie });
  assert.equal(report.status, 200, report.text);
  assert.match(report.text, /Work log report/);
  assert.match(report.text, /Tenon work log — UI Co/);
  assert.match(report.text, /Cadence: weekly/);
  assert.match(report.text, /Generated: 2026-12-29T09:00:00.000Z/);
  assert.match(report.text, /Scope: 2 goals \(all\)/);
  assert.match(report.text, /No landings recorded in this period\./);
  assert.match(report.text, /No KPI defined for this goal/);
  assert.match(report.text, /No highlights recorded\./);
  assert.match(report.text, /No lowlights recorded\./);
  assert.match(report.text, /No plan recorded for this goal\./);
  assert.doesNotMatch(report.text, /<form[^>]*work-log-form/, 'read-only report has no schedule edit form');

  const member = await req('GET', '/reports/rr_ui_m1', { cookie: bobCookie });
  assert.equal(member.status, 200, member.text);
});
