// Local (auth-off) UI mirror: Pull forward mode settings, confirm dialog,
// pinned goal, locked detail and same-origin guard.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-pull-forward-ui-local-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
delete process.env.TENON_AUTH;
delete process.env.TENON_GOOGLE_CLIENT_ID;
delete process.env.TENON_GOOGLE_CLIENT_SECRET;
delete process.env.TENON_SESSION_SECRET;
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

async function req(method, pathname, { form, headers = {} } = {}) {
  const h = { ...headers };
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, text, location: res.headers.get('location') };
}

function hasColumn(table, column) {
  return store.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}
function addColumn(table, column, ddl) {
  if (!hasColumn(table, column)) store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

addColumn('workspaces', 'pull_forward_mode', 'pull_forward_mode INTEGER NOT NULL DEFAULT 0');
addColumn('goals', 'kind', 'kind TEXT');
addColumn('goals', 'system_key', 'system_key TEXT');
addColumn('goals', 'locked', 'locked INTEGER NOT NULL DEFAULT 0');
addColumn('tasks', 'system_key', 'system_key TEXT');
addColumn('tasks', 'locked', 'locked INTEGER NOT NULL DEFAULT 0');

const workspace = await store.resolveWorkspace('ws_default');
const ws = store.forWorkspace(workspace.id);
const now = '2026-12-29T12:00:00Z';

const runs = [
  {
    id: 'pfr_local_1', workspace_id: workspace.id, run_id: 'pf_local_run_1', trigger: 'nightly',
    agent: 'system', mode: 'auto', started_at: '2026-12-29T03:00:00Z', ended_at: '2026-12-29T03:00:04Z',
    tasks_scanned: 5, eligible_count: 1,
    moved: [{ task_id: 'tsk_local_x', title: 'Local moved task', from: '2026-12-31T09:00:00Z', to: '2026-12-29T03:00:03Z', run_id: 'pf_local_run_1' }],
    skipped: { due_or_soon: 2 }, deferred_cap: [], errors: [], late_by_minutes: 0,
    goal_reports: [{ goal_id: 'goal_local_other', slack_days: 8 }],
    created_at: '2026-12-29T03:00:04Z',
  },
];

let runsFor = () => [];

let enableCalls = [];
let disableCalls = [];
const stubEnable = async (arg1, arg2) => {
  const wid = arg2 ? arg1 : workspace.id;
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
      'goal_pf_local', wid, 'Pull forward mode',
      'Unblocked work starts as early as it can, not when it was first scheduled.',
      null, null, null, 0, 'active', null, null, at, at, 'mode', 'pull_forward', 1
    );
  }
  return { enabled: true };
};
const stubDisable = async (arg1, arg2) => {
  const wid = arg2 ? arg1 : workspace.id;
  const opts = arg2 || arg1 || {};
  disableCalls.push({ wid, ...opts });
  store.db.prepare('UPDATE workspaces SET pull_forward_mode = 0 WHERE id = ?').run(wid);
  return { enabled: false };
};
const stubRuns = async ({ limit = 30 } = {}) => runsFor().slice(0, limit);

// The real backend exposes these on the workspace handle. Tests replace them
// with contract-shaped fixtures so the UI can be exercised on both branches.
ws.enablePullForward = stubEnable;
ws.disablePullForward = stubDisable;
ws.listPullForwardRuns = stubRuns;
ws.pullForwardStatus = undefined;
ws.pullForwardMetrics = undefined;
store.enablePullForward = stubEnable;
store.disablePullForward = stubDisable;
store.listPullForwardRuns = async (wid, opts) => stubRuns(opts);

test('local settings shows Experiments and disables the switch with no active agent', async () => {
  const page = await req('GET', '/settings');
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<h2 id="experiments">Experiments<\/h2>/);
  assert.match(page.text, /Enable Pull forward mode \(experimental\)/);
  assert.match(page.text, /Add an agent first/);
  assert.match(page.text, /role="switch" aria-checked="false"[^>]*disabled/);
  assert.doesNotMatch(page.text, /action="\/settings\/pull-forward\/enable"/);
});

test('local enable with no agent returns 409 Add an agent first', async () => {
  const res = await req('POST', '/settings/pull-forward/enable', { form: { confirm: '1' } });
  assert.equal(res.status, 409, res.text);
  assert.match(res.text, /Add an agent first/);
  assert.equal(enableCalls.length, 0);
});

test('local enable: confirm dialog, same-origin, execute, flash', async () => {
  await ws.createTask({
    id: 'tsk_local_agent',
    fields: {
      title: 'Local agent work', outcome: null, acceptance: null, state: 'scheduled', project: 'tenon',
      goal_id: null, owner_agent: 'agent-local', next_check_at: '2026-12-30T09:00:00Z',
      condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    },
    actor: 'seed',
    now,
  });

  const page = await req('GET', '/settings');
  assert.match(page.text, /action="\/settings\/pull-forward\/enable"/);
  assert.match(page.text, /role="switch" aria-checked="false"/);

  const noConfirm = await req('POST', '/settings/pull-forward/enable', { form: {} });
  assert.equal(noConfirm.status, 200, noConfirm.text);
  assert.match(noConfirm.text, /<dialog open class="pf-dialog"/);
  assert.match(noConfirm.text, /Creates a locked goal and a nightly scan\. May start unblocked tasks earlier than scheduled, up to 5 a night, 1 per idle check-in\. Never changes deadlines or blocked tasks\./);
  assert.equal(enableCalls.length, 0);

  const crossOrigin = await req('POST', '/settings/pull-forward/enable', {
    headers: { origin: 'https://evil.example' },
    form: { confirm: '1' },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(enableCalls.length, 0);

  const confirmed = await req('POST', '/settings/pull-forward/enable', { form: { confirm: '1' } });
  assert.equal(confirmed.status, 303, confirmed.text);
  assert.equal(confirmed.location, '/settings?flash=pull_forward_enabled');
  assert.equal(enableCalls.length, 1);
  assert.equal(enableCalls[0].wid, workspace.id);

  const afterEnable = await req('GET', confirmed.location);
  assert.match(afterEnable.text, /Pull forward mode enabled\. The locked goal and nightly scan are ready\./);
  assert.match(afterEnable.text, /role="switch" aria-checked="true"/);
  assert.match(afterEnable.text, /Open locked goal/);
});

test('local goals page pins the mode goal and excludes it from counts', async () => {
  await ws.createGoal({
    id: 'goal_local_other', title: 'Local other goal', outcome: 'Other work',
    status_note: null, next_steps: null, context_ref: null, state: 'active', owner_agent: 'agent-local', target_date: null, actor: 'seed', now,
  });
  runsFor = () => runs;
  const page = await req('GET', '/');
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /class="card goal-card pf-pinned" id="goal-goal_pf_local"/);
  assert.match(page.text, /class="badge pf-badge">Experimental</);
  assert.match(page.text, /Pull forward · nightly at 03:00 · last scan: 1 task started early/);
  assert.match(page.text, /<h2>Active goals <span class="count">2<\/span><\/h2>/);
  assert.ok(page.text.indexOf('pf-pinned') < page.text.indexOf('<h2>Active goals'));
});

test('local locked goal detail is read-only and shows run history, moved tasks and metrics', async () => {
  const page = await req('GET', '/goals/goal_pf_local');
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /Unblocked work starts as early as it can, not when it was first scheduled\./);
  assert.match(page.text, /Next scan:/);
  assert.match(page.text, /href="\/settings#pull-forward"/);
  assert.match(page.text, /Local moved task/);
  assert.match(page.text, /pf_local_run_1/);
  assert.match(page.text, /Pulled forward by Pull forward mode at 03:00, was Dec 31, now Dec 29/);
  assert.match(page.text, /Tasks moved/);
  assert.doesNotMatch(page.text, /<h2>Add task<\/h2>/);
  assert.doesNotMatch(page.text, /class="goal-edit"/);
  assert.doesNotMatch(page.text, /class="goal-state-controls"/);
  assert.doesNotMatch(page.text, /class="ctx-form"/);
});

test('local disable: confirm and execute', async () => {
  const page = await req('GET', '/settings');
  assert.match(page.text, /action="\/settings\/pull-forward\/disable"/);
  const noConfirm = await req('POST', '/settings/pull-forward/disable', { form: {} });
  assert.equal(noConfirm.status, 200, noConfirm.text);
  assert.match(noConfirm.text, /Stops the nightly scan and archives the locked goal\. History stays\./);
  assert.equal(disableCalls.length, 0);
  const confirmed = await req('POST', '/settings/pull-forward/disable', { form: { confirm: '1' } });
  assert.equal(confirmed.status, 303, confirmed.text);
  assert.equal(confirmed.location, '/settings?flash=pull_forward_disabled');
  assert.equal(disableCalls.length, 1);
});
