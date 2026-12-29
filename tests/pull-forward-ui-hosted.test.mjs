// Hosted UI: Pull forward mode settings switch, confirm dialog, pinned goal,
// locked goal detail, goal pickers, counts and locked-goal POST guards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pull-forward-ui-hosted-'));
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
    body = new URLSearchParams(form).toString();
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

function hasColumn(table, column) {
  return store.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function addColumn(table, column, ddl) {
  if (!hasColumn(table, column)) store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

// Contract fields Bob's backend branch adds. Tests add them locally so the UI
// can be exercised before the backend branch is merged.
addColumn('workspaces', 'pull_forward_mode', 'pull_forward_mode INTEGER NOT NULL DEFAULT 0');
addColumn('workspaces', 'pull_forward_brief_line', 'pull_forward_brief_line TEXT');
addColumn('goals', 'kind', 'kind TEXT');
addColumn('goals', 'system_key', 'system_key TEXT');
addColumn('goals', 'locked', 'locked INTEGER NOT NULL DEFAULT 0');
addColumn('tasks', 'system_key', 'system_key TEXT');
addColumn('tasks', 'locked', 'locked INTEGER NOT NULL DEFAULT 0');

const now = '2026-12-29T12:00:00Z';

await store.createWorkspace({ id: 'ws_pf', name: 'Pull Forward Co', slug: 'pf', ownerEmail: 'alice@example.com', createdBy: 'cli', now });
await store.createWorkspace({ id: 'ws_pf_empty', name: 'Empty Co', slug: 'pfempty', ownerEmail: 'erin@example.com', createdBy: 'cli', now });
await store.createWorkspace({ id: 'ws_pf_off', name: 'Off Co', slug: 'pfoff', ownerEmail: 'olga@example.com', createdBy: 'cli', now });

const ws = store.forWorkspace('ws_pf');
await ws.createGoal({
  id: 'goal_pf', title: 'Pull forward mode', outcome: 'Unblocked work starts as early as it can, not when it was first scheduled.',
  status_note: null, next_steps: null, context_ref: null, state: 'active', owner_agent: null, target_date: null, actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_standing',
  fields: {
    title: 'Nightly pull-forward scan', outcome: null, acceptance: 'Run record written for every scan.',
    state: 'scheduled', project: 'tenon', goal_id: 'goal_pf', owner_agent: null,
    next_check_at: '2026-12-30T03:00:00Z', condition: null, timeout_at: null, needs_by: null,
    links: '[]', last_checked_at: null, created_by: 'system:pull-forward',
  },
  actor: 'system:pull-forward',
  now,
});
// Lock the goal after the standing task is seeded: Bob's backend rejects
// creating a task under a locked mode goal (as it should).
store.db.prepare("UPDATE goals SET kind = 'mode', system_key = 'pull_forward', locked = 1 WHERE id = 'goal_pf'").run();
store.db.prepare("UPDATE tasks SET system_key = 'pull_forward_scan', locked = 1 WHERE id = 'tsk_standing'").run();
await ws.createGoal({
  id: 'goal_other', title: 'Ship launch', outcome: 'Ship the thing',
  status_note: null, next_steps: null, context_ref: null, state: 'active', owner_agent: 'agent-a', target_date: '2027-01-10', actor: 'seed', now,
});
await ws.createTask({
  id: 'tsk_agent',
  fields: {
    title: 'Agent work', outcome: null, acceptance: null, state: 'scheduled', project: 'tenon',
    goal_id: 'goal_other', owner_agent: 'agent-a', next_check_at: '2026-12-30T09:00:00Z',
    condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed',
  now,
});

const wsOff = store.forWorkspace('ws_pf_off');
await wsOff.createTask({
  id: 'tsk_off_agent',
  fields: {
    title: 'Off workspace agent work', outcome: null, acceptance: null, state: 'scheduled', project: 'tenon',
    goal_id: null, owner_agent: 'agent-b', next_check_at: '2026-12-30T09:00:00Z',
    condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed',
  now,
});

const runs = [
  {
    id: 'pfr_1', workspace_id: 'ws_pf', run_id: 'pf_run_1', trigger: 'nightly', agent: 'system',
    mode: 'auto', started_at: '2026-12-29T03:00:00Z', ended_at: '2026-12-29T03:00:06Z',
    tasks_scanned: 12, eligible_count: 3,
    moved: [{ task_id: 'tsk_x', title: 'Draft spec', from: '2026-12-31T09:00:00Z', to: '2026-12-29T03:00:05Z', run_id: 'pf_run_1' }],
    skipped: { due_or_soon: 3, open_item: 1 }, deferred_cap: [], errors: [], late_by_minutes: 0,
    goal_reports: [{ goal_id: 'goal_other', slack_days: 9 }],
    created_at: '2026-12-29T03:00:06Z',
  },
  {
    id: 'pfr_2', workspace_id: 'ws_pf', run_id: 'pf_run_2', trigger: 'nightly', agent: 'system',
    mode: 'auto', started_at: '2026-12-28T03:00:00Z', ended_at: '2026-12-28T03:00:05Z',
    tasks_scanned: 11, eligible_count: 2,
    moved: JSON.stringify([{ task_id: 'tsk_y', title: 'Review copy', from: '2026-12-30T03:00:00Z', to: '2026-12-28T03:00:04Z', run_id: 'pf_run_2', bounced: true }]),
    skipped: {}, deferred_cap: [{ task_id: 'tsk_z' }], errors: [], late_by_minutes: 4,
    created_at: '2026-12-28T03:00:05Z',
  },
];

let runsFor = () => runs;

let enableCalls = [];
let disableCalls = [];
function stubEnable(target) {
  return async (arg1, arg2) => {
    const wid = arg2 ? arg1 : target.workspaceId;
    const opts = arg2 || arg1 || {};
    enableCalls.push({ wid, ...opts });
    store.db.prepare('UPDATE workspaces SET pull_forward_mode = 1 WHERE id = ?').run(wid);
    const at = new Date().toISOString();
    const existing = store.db.prepare("SELECT id FROM goals WHERE workspace_id = ? AND kind = 'mode'").get(wid);
    if (!existing) {
      store.db.prepare(`INSERT INTO goals (
        id, workspace_id, title, outcome, status_note, next_steps, context_ref, is_misc, state,
        owner_agent, target_date, created_at, updated_at, kind, system_key, locked
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        `goal_pf_${wid}`, wid, 'Pull forward mode',
        'Unblocked work starts as early as it can, not when it was first scheduled.',
        null, null, null, 0, 'active', null, null, at, at, 'mode', 'pull_forward', 1
      );
    }
    return { enabled: true };
  };
}
function stubDisable(target) {
  return async (arg1, arg2) => {
    const wid = arg2 ? arg1 : target.workspaceId;
    const opts = arg2 || arg1 || {};
    disableCalls.push({ wid, ...opts });
    store.db.prepare('UPDATE workspaces SET pull_forward_mode = 0 WHERE id = ?').run(wid);
    return { enabled: false };
  };
}
function stubRuns(target) {
  return async ({ limit = 30 } = {}) => (target.workspaceId === 'ws_pf' ? runsFor().slice(0, limit) : []);
}

// The real backend exposes these on the workspace handle. Tests replace them
// with contract-shaped fixtures so the UI can be exercised on both branches.
for (const handle of [ws, wsOff]) {
  handle.enablePullForward = stubEnable(handle);
  handle.disablePullForward = stubDisable(handle);
  handle.listPullForwardRuns = stubRuns(handle);
  handle.pullForwardStatus = undefined;
  handle.pullForwardMetrics = undefined;
}
store.listPullForwardRuns = async (wid, { limit = 30 } = {}) => (wid === 'ws_pf' ? runsFor().slice(0, limit) : []);
store.enablePullForward = stubEnable(ws);
store.disablePullForward = stubDisable(ws);

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const erinCookie = await login('erin@example.com', { sub: 'sub_erin', name: 'Erin' });
const olgaCookie = await login('olga@example.com', { sub: 'sub_olga', name: 'Olga' });

test('settings Experiments section: switch label, enabled workspace, disabled no-agent state', async () => {
  const page = await req('GET', '/w/pf/settings', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h2 id="experiments">Experiments<\/h2>/);
  assert.match(page.text, /id="pull-forward"/);
  assert.match(page.text, /Pull forward mode/);
  assert.match(page.text, /Enable Pull forward mode \(experimental\)/);
  assert.match(page.text, /action="\/w\/pf\/settings\/pull-forward\/disable"/);
  assert.match(page.text, /role="switch" aria-checked="true"/);

  const empty = await req('GET', '/w/pfempty/settings', { cookie: erinCookie });
  assert.equal(empty.status, 200, empty.text);
  assert.match(empty.text, /Enable Pull forward mode \(experimental\)/);
  assert.match(empty.text, /Add an agent first/);
  assert.match(empty.text, /role="switch" aria-checked="false"[^>]*disabled/);
  assert.doesNotMatch(empty.text, /action="\/w\/pfempty\/settings\/pull-forward\/enable"/);
});

test('enable: confirm dialog has exact blast radius, then executes with CSRF and same-origin', async () => {
  const page = await req('GET', '/w/pfoff/settings', { cookie: olgaCookie });
  const csrf = csrfFrom(page.text);
  assert.match(page.text, /action="\/w\/pfoff\/settings\/pull-forward\/enable"/);
  assert.match(page.text, /role="switch" aria-checked="false"/);

  const noConfirm = await req('POST', '/w/pfoff/settings/pull-forward/enable', {
    cookie: olgaCookie,
    form: { _csrf: csrf },
  });
  assert.equal(noConfirm.status, 200, noConfirm.text);
  assert.match(noConfirm.text, /<dialog open class="pf-dialog"/);
  assert.match(noConfirm.text, /Creates a locked goal and a nightly scan\. May start unblocked tasks earlier than scheduled, up to 5 a night, 1 per idle check-in\. Never changes deadlines or blocked tasks\./);
  assert.equal(enableCalls.length, 0, 'first POST must only open the confirm dialog');

  const noCsrf = await req('POST', '/w/pfoff/settings/pull-forward/enable', {
    cookie: olgaCookie,
    form: { confirm: '1' },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(enableCalls.length, 0);

  const crossOrigin = await req('POST', '/w/pfoff/settings/pull-forward/enable', {
    cookie: olgaCookie,
    headers: { origin: 'https://evil.example' },
    form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(enableCalls.length, 0);

  const confirmed = await req('POST', '/w/pfoff/settings/pull-forward/enable', {
    cookie: olgaCookie,
    form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(confirmed.status, 303, confirmed.text);
  assert.equal(confirmed.location, '/w/pfoff/settings?flash=pull_forward_enabled');
  assert.equal(enableCalls.length, 1);
  assert.equal(enableCalls[0].wid, 'ws_pf_off');

  const afterEnable = await req('GET', confirmed.location, { cookie: olgaCookie });
  assert.match(afterEnable.text, /Pull forward mode enabled\. The locked goal and nightly scan are ready\./);
  assert.match(afterEnable.text, /role="switch" aria-checked="true"/);
  assert.match(afterEnable.text, /Open locked goal/);
  assert.match(afterEnable.text, /last scan: not yet/);
});

test('enable is rejected with Add an agent first when the workspace has no active agent', async () => {
  const page = await req('GET', '/w/pfempty/settings', { cookie: erinCookie });
  const csrf = csrfFrom(page.text);
  const res = await req('POST', '/w/pfempty/settings/pull-forward/enable', {
    cookie: erinCookie,
    form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(res.status, 409, res.text);
  assert.match(res.text, /Add an agent first/);
  assert.equal(enableCalls.filter((c) => c.wid === 'ws_pf_empty').length, 0);
});

test('disable: confirm text, CSRF, same-origin, and redirect', async () => {
  const page = await req('GET', '/w/pfoff/settings', { cookie: olgaCookie });
  const csrf = csrfFrom(page.text);

  const noConfirm = await req('POST', '/w/pfoff/settings/pull-forward/disable', {
    cookie: olgaCookie,
    form: { _csrf: csrf },
  });
  assert.equal(noConfirm.status, 200, noConfirm.text);
  assert.match(noConfirm.text, /Disable Pull forward mode\?/);
  assert.match(noConfirm.text, /Stops the nightly scan and archives the locked goal\. History stays\./);
  assert.equal(disableCalls.length, 0);

  const noCsrf = await req('POST', '/w/pfoff/settings/pull-forward/disable', {
    cookie: olgaCookie,
    form: { confirm: '1' },
  });
  assert.equal(noCsrf.status, 403);

  const confirmed = await req('POST', '/w/pfoff/settings/pull-forward/disable', {
    cookie: olgaCookie,
    form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(confirmed.status, 303, confirmed.text);
  assert.equal(confirmed.location, '/w/pfoff/settings?flash=pull_forward_disabled');
  assert.equal(disableCalls.length, 1);

  const afterDisable = await req('GET', confirmed.location, { cookie: olgaCookie });
  assert.match(afterDisable.text, /Pull forward mode disabled\. The goal and scan are archived; history stays\./);
});

test('only workspace owners can toggle the switch', async () => {
  await store.createInvite('ws_pf', { id: 'inv_pf_bob', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now });
  const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
  const res = await req('POST', '/w/pf/settings/pull-forward/enable', {
    cookie: bobCookie,
    form: { _csrf: 'anything', confirm: '1' },
  });
  assert.equal(res.status, 403, res.text);
  assert.match(res.text, /Only workspace owners/);
});

test('goals list: pinned mode goal, lock icon, Experimental badge, line, excluded count', async () => {
  const page = await req('GET', '/w/pf/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /class="card goal-card pf-pinned" id="goal-goal_pf"/);
  assert.match(page.text, /pf-lock/);
  assert.match(page.text, /Locked goal:/);
  assert.match(page.text, /class="badge pf-badge">Experimental</);
  assert.match(page.text, /Pull forward · nightly at 03:00 · last scan: 1 task started early/);
  assert.match(page.text, /<h2>Active goals <span class="count">2<\/span><\/h2>/);
  assert.match(page.text, /Ship launch/);
  assert.ok(page.text.indexOf('pf-pinned') < page.text.indexOf('<h2>Active goals'), 'pinned row must be above Active goals');
  assert.match(page.text, /<summary>All tasks <span class="count">1<\/span><\/summary>/);
  assert.doesNotMatch(page.text, /Nightly pull-forward scan<\/span>/, 'standing task must not appear in All tasks');
  assert.doesNotMatch(page.text, /class="pf-brief"/);
});

test('morning brief line appears only when the service supplies one', async () => {
  store.db.prepare("UPDATE workspaces SET pull_forward_brief_line = ? WHERE id = 'ws_pf'").run('Pull forward: started 2 tasks early (Draft spec, Review copy).');
  const page = await req('GET', '/w/pf/', { cookie: aliceCookie });
  assert.match(page.text, /class="pf-brief" role="status">Pull forward: started 2 tasks early \(Draft spec, Review copy\)\.</);
});

test('goal pickers on Work log and Next work exclude the mode goal', async () => {
  for (const pathname of ['/w/pf/work-log', '/w/pf/next-work']) {
    const page = await req('GET', pathname, { cookie: aliceCookie });
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, /class="goal-chip[^"]*"[^>]*>Ship launch</);
    assert.doesNotMatch(page.text, /class="goal-chip[^"]*"[^>]*>Pull forward mode</);
    assert.doesNotMatch(page.text, /Nightly pull-forward scan/);
  }
});

test('locked goal detail: read-only, outcome, next scan, run history, moved tasks, switch link', async () => {
  const page = await req('GET', '/w/pf/goals/goal_pf', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h1>.*Pull forward mode<\/h1>/);
  assert.match(page.text, /Experimental/);
  assert.match(page.text, /Locked/);
  assert.match(page.text, /Unblocked work starts as early as it can, not when it was first scheduled\./);
  assert.match(page.text, /Next scan:/);
  assert.match(page.text, /href="\/w\/pf\/settings#pull-forward"/);
  assert.match(page.text, /Pull forward · nightly at 03:00 · last scan: 1 task started early/);
  assert.match(page.text, /<details class="pf-run">/);
  assert.match(page.text, /pf_run_1/);
  assert.match(page.text, /Draft spec/);
  assert.match(page.text, /Dec 31 09:00 UTC/);
  assert.match(page.text, /Dec 29 03:00 UTC/);
  assert.match(page.text, /Pulled forward by Pull forward mode at 03:00, was Dec 31, now Dec 29/);
  assert.match(page.text, /Tasks moved/);
  assert.match(page.text, /Lead time recovered/);
  assert.match(page.text, /Bounce rate/);
  assert.match(page.text, /Goals with slack/);
  assert.match(page.text, /<span class="pf-metric-n">2<\/span>/);
  assert.match(page.text, /<span class="pf-metric-n">50%<\/span>/);
  assert.match(page.text, /<span class="pf-metric-n">1<\/span><span class="pf-metric-label">Goals with slack/);
  // Read-only: no add-task form, no edit/state/priority/context forms.
  assert.doesNotMatch(page.text, /<h2>Add task<\/h2>/);
  assert.doesNotMatch(page.text, /action="\/w\/pf\/goals\/goal_pf\/tasks"/);
  assert.doesNotMatch(page.text, /class="goal-edit"/);
  assert.doesNotMatch(page.text, /class="goal-state-controls"/);
  assert.doesNotMatch(page.text, /action="\/w\/pf\/ui\/goals\/goal_pf\/priority"/);
  assert.doesNotMatch(page.text, /class="ctx-form"/);
  assert.doesNotMatch(page.text, /Mark done/);
});

test('run history shows the last 30 runs', async () => {
  const many = Array.from({ length: 31 }, (_, i) => ({
    id: `pfr_many_${i}`,
    run_id: `pf_run_many_${i}`,
    trigger: 'nightly',
    started_at: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T03:00:00Z`,
    moved: [],
    skipped: {},
  }));
  runsFor = () => many;
  try {
    const page = await req('GET', '/w/pf/goals/goal_pf', { cookie: aliceCookie });
    assert.equal(page.status, 200, page.text);
    const count = (page.text.match(/<details class="pf-run">/g) || []).length;
    assert.equal(count, 30);
    assert.match(page.text, /pf_run_many_0/);
    assert.doesNotMatch(page.text, /pf_run_many_30/);
  } finally {
    runsFor = () => runs;
  }
});

test('locked goal rejects add-task, context, state, edit and priority POSTs with 409', async () => {
  const settings = await req('GET', '/w/pf/settings', { cookie: aliceCookie });
  const csrf = csrfFrom(settings.text);

  const addTask = await req('POST', '/w/pf/goals/goal_pf/tasks', {
    cookie: aliceCookie,
    form: { _csrf: csrf, title: 'Sneak in a task' },
  });
  assert.equal(addTask.status, 409, addTask.text);
  assert.match(addTask.text, /This goal is locked/);

  const context = await req('POST', '/w/pf/goals/goal_pf', {
    cookie: aliceCookie,
    form: { _csrf: csrf, action: 'save', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(context.status, 409, context.text);

  const state = await req('POST', '/w/pf/ui/goals/goal_pf/state', {
    cookie: aliceCookie,
    form: { _csrf: csrf, state: 'done' },
  });
  assert.equal(state.status, 409, state.text);

  const edit = await req('POST', '/w/pf/ui/goals/goal_pf/edit', {
    cookie: aliceCookie,
    form: { _csrf: csrf, title: 'Renamed', outcome: 'Falsified' },
  });
  assert.equal(edit.status, 409, edit.text);

  const priority = await req('POST', '/w/pf/ui/goals/goal_pf/priority', {
    cookie: aliceCookie,
    form: { _csrf: csrf, priority: 'high' },
  });
  assert.equal(priority.status, 409, priority.text);
});
