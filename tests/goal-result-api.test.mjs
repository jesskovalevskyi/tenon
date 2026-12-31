// Landing v3 Result block backend: goal metric binding validation, GET /api/goals/:id
// result object, resolver states, set-once metric_reached_at, and the HTML result block.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-result-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'off';
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_STORE = 'sqlite';
delete process.env.TENON_SURFACE;
delete process.env.TENON_PUBLIC_URL;
delete process.env.NODE_ENV;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const now = new Date().toISOString();
await store.createWorkspace({ id: 'ws_demo', name: 'Demo', slug: 'demo', createdBy: 'cli', now });
await store.createWorkspace({ id: 'ws_main', name: 'Main', slug: 'main', createdBy: 'cli', now });
const demoWs = store.forWorkspace('ws_demo');
const mainWs = store.forWorkspace('ws_main');

async function api(method, pathname, body, workspace = 'demo') {
  const headers = { 'x-tenon-workspace': workspace };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* html */ }
  return { status: res.status, text, json };
}

async function getPage(pathname, workspace = 'demo') {
  const res = await fetch(base + pathname, { headers: { 'x-tenon-workspace': workspace } });
  return { status: res.status, text: await res.text() };
}

const createGoal = (body) => api('POST', '/api/goals', {
  title: 'Goal',
  outcome: 'Outcome',
  owner_agent: 'Jessica',
  target_date: '2026-12-31',
  ...body,
});

test('POST /api/goals accepts unbound goals and returns null binding fields', async () => {
  const res = await createGoal({ title: 'Unbound goal' });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.goal.metric_key, null);
  assert.equal(res.json.goal.metric_label, null);
  assert.equal(res.json.goal.metric_target, null);
  assert.equal(res.json.goal.metric_reached_at, null);

  const get = await api('GET', `/api/goals/${res.json.goal.id}`);
  assert.equal(get.status, 200, get.text);
  assert.equal(get.json.result, null);
});

test('POST /api/goals validates the metric binding all-or-none', async () => {
  const cases = [
    [{ metric_key: 'external_workspaces' }, 'metric_binding_incomplete'],
    [{ metric_label: 'customers' }, 'metric_binding_incomplete'],
    [{ metric_target: 2000 }, 'metric_binding_incomplete'],
    [{ metric_key: 'external_workspaces', metric_label: 'customers' }, 'metric_binding_incomplete'],
    [{ metric_key: 'Bad-Key', metric_label: 'customers', metric_target: 2000 }, 'invalid_metric_key'],
    [{ metric_key: 'a'.repeat(65), metric_label: 'customers', metric_target: 2000 }, 'invalid_metric_key'],
    [{ metric_key: 'external_workspaces', metric_label: '', metric_target: 2000 }, 'metric_binding_incomplete'],
    [{ metric_key: 'external_workspaces', metric_label: 'x'.repeat(25), metric_target: 2000 }, 'invalid_metric_label'],
    [{ metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 0 }, 'invalid_metric_target'],
    [{ metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 1.5 }, 'invalid_metric_target'],
    [{ metric_key: 'external_workspaces', metric_label: 'customers', metric_target: '2000' }, 'invalid_metric_target'],
    [{ metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 2000, metric_reached_at: '18 Dec 2026' }, 'invalid_metric_reached_at'],
    [{ metric_reached_at: '2026-12-18' }, 'metric_binding_incomplete'],
  ];
  for (const [body, code] of cases) {
    const res = await createGoal(body);
    assert.equal(res.status, 400, `${JSON.stringify(body)}: ${res.text}`);
    assert.equal(res.json.code, code, JSON.stringify(body));
  }
});

test('POST /api/goals stores a full metric binding', async () => {
  const res = await createGoal({
    title: 'Bound goal',
    metric_key: 'external_workspaces',
    metric_label: 'customers',
    metric_target: 2000,
    metric_reached_at: null,
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.goal.metric_key, 'external_workspaces');
  assert.equal(res.json.goal.metric_label, 'customers');
  assert.equal(res.json.goal.metric_target, 2000);
  assert.equal(res.json.goal.metric_reached_at, null);
});

test('PATCH /api/goals/:id validates all-or-none, unbinds, and sets reached_at once', async () => {
  const created = await createGoal({
    title: 'Patch binding',
    metric_key: 'external_workspaces',
    metric_label: 'customers',
    metric_target: 2000,
  });
  const id = created.json.goal.id;

  // Partial binding change is rejected.
  const partial = await api('PATCH', `/api/goals/${id}`, { metric_label: 'users' });
  assert.equal(partial.status, 400, partial.text);
  assert.equal(partial.json.code, 'metric_binding_incomplete');

  // Full binding change is accepted.
  const full = await api('PATCH', `/api/goals/${id}`, {
    metric_key: 'customers_active', metric_label: 'users', metric_target: 100,
  });
  assert.equal(full.status, 200, full.text);
  assert.equal(full.json.goal.metric_key, 'customers_active');
  assert.equal(full.json.goal.metric_target, 100);

  // Set the reached date once; a second PATCH must not overwrite it.
  const setReached = await api('PATCH', `/api/goals/${id}`, { metric_reached_at: '2026-12-18' });
  assert.equal(setReached.status, 200, setReached.text);
  assert.equal(setReached.json.goal.metric_reached_at, '2026-12-18');
  const overwrite = await api('PATCH', `/api/goals/${id}`, { metric_reached_at: '2026-12-19' });
  assert.equal(overwrite.status, 200, overwrite.text);
  assert.equal(overwrite.json.goal.metric_reached_at, '2026-12-18');

  // Clearing only one binding field is rejected.
  const partialClear = await api('PATCH', `/api/goals/${id}`, { metric_key: null });
  assert.equal(partialClear.status, 400, partialClear.text);
  assert.equal(partialClear.json.code, 'metric_binding_incomplete');

  // Clearing all three unbinds and clears the reached date.
  const unbind = await api('PATCH', `/api/goals/${id}`, {
    metric_key: null, metric_label: null, metric_target: null,
  });
  assert.equal(unbind.status, 200, unbind.text);
  assert.equal(unbind.json.goal.metric_key, null);
  assert.equal(unbind.json.goal.metric_label, null);
  assert.equal(unbind.json.goal.metric_target, null);
  assert.equal(unbind.json.goal.metric_reached_at, null);

  // reached_at without a binding is rejected.
  const reachedOnly = await api('PATCH', `/api/goals/${id}`, { metric_reached_at: '2026-12-18' });
  assert.equal(reachedOnly.status, 400, reachedOnly.text);
  assert.equal(reachedOnly.json.code, 'metric_binding_incomplete');
});

test('GET /api/goals/:id returns the result object for below_target and reached states', async () => {
  const created = await createGoal({
    title: 'Result goal',
    metric_key: 'external_workspaces',
    metric_label: 'customers',
    metric_target: 2000,
  });
  const id = created.json.goal.id;

  // Bound but no metric record: result is null.
  const empty = await api('GET', `/api/goals/${id}`);
  assert.equal(empty.json.result, null);

  // Workspace-scoped record below target.
  await demoWs.putMetricRecord({
    key: 'external_workspaces',
    value: 500,
    computed_at: '2026-12-30T14:55:00Z',
    source: 'refresh_job',
    demo: false,
    daily: [{ date: '2026-12-29', value: 400 }, { date: '2026-12-30', value: 500 }],
  });
  const below = await api('GET', `/api/goals/${id}`);
  assert.deepEqual(below.json.result, {
    key: 'external_workspaces',
    label: 'customers',
    value: 500,
    target: 2000,
    reached_at: null,
    computed_at: '2026-12-30T14:55:00Z',
    source: 'refresh_job',
    demo: false,
    daily: [{ date: '2026-12-29', value: 400 }, { date: '2026-12-30', value: 500 }],
    state: 'below_target',
  });

  // Reached with a date.
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 2000, computed_at: '2026-12-30T14:55:00Z',
    source: 'demo_seed', demo: true, daily: null,
  });
  await api('PATCH', `/api/goals/${id}`, { metric_reached_at: '2026-12-18' });
  const reached = await api('GET', `/api/goals/${id}`);
  assert.equal(reached.json.result.state, 'reached');
  assert.equal(reached.json.result.value, 2000);
  assert.equal(reached.json.result.reached_at, '2026-12-18');
  assert.equal(reached.json.result.source, 'demo_seed');
  assert.equal(reached.json.result.demo, true);
  assert.equal(reached.json.result.daily, null);

  // Non-finite value is treated as empty.
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: null, computed_at: '2026-12-30T14:55:00Z', source: 'refresh_job', demo: false,
  });
  const invalid = await api('GET', `/api/goals/${id}`);
  assert.equal(invalid.json.result, null);

  await demoWs.deleteMetricRecord('external_workspaces');
});

test('resolver order: workspace record first, root fallback only for main + external_workspaces', async () => {
  const demoGoal = await createGoal({
    title: 'Demo external', metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 2000,
  });
  const demoId = demoGoal.json.goal.id;
  const mainGoal = await api('POST', '/api/goals', {
    title: 'Main external', outcome: 'Outcome',
    metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 2000,
  }, 'main');
  const mainId = mainGoal.json.goal.id;
  const mainOther = await api('POST', '/api/goals', {
    title: 'Main other', outcome: 'Outcome',
    metric_key: 'other_metric', metric_label: 'things', metric_target: 10,
  }, 'main');
  const mainOtherId = mainOther.json.goal.id;

  await store.putRootMetric({
    key: 'external_workspaces',
    data: { count: 1800, computed_at: '2026-12-30T14:55:00Z', source: 'refresh_job', demo: false },
  });
  await store.putRootMetricDaily({ key: 'external_workspaces', date: '2026-12-29', data: { count: 1700 } });
  await store.putRootMetricDaily({ key: 'external_workspaces', date: '2026-12-30', data: { count: 1800 } });
  await store.putRootMetric({ key: 'other_metric', data: { count: 99 } });

  // Demo never reads the root metric.
  const demoEmpty = await api('GET', `/api/goals/${demoId}`, undefined, 'demo');
  assert.equal(demoEmpty.json.result, null);

  // Main + external_workspaces maps count -> value and reads daily points.
  const mainRes = await api('GET', `/api/goals/${mainId}`, undefined, 'main');
  assert.equal(mainRes.json.result.value, 1800);
  assert.equal(mainRes.json.result.state, 'below_target');
  assert.deepEqual(mainRes.json.result.daily, [
    { date: '2026-12-29', value: 1700 },
    { date: '2026-12-30', value: 1800 },
  ]);

  // Main + a different metric key does not fall back to the root document.
  const otherRes = await api('GET', `/api/goals/${mainOtherId}`, undefined, 'main');
  assert.equal(otherRes.json.result, null);

  // A workspace-scoped record on main wins over the root document.
  await mainWs.putMetricRecord({
    key: 'external_workspaces', value: 2000, computed_at: '2026-12-30T15:00:00Z', source: 'refresh_job', demo: false,
  });
  const mainScoped = await api('GET', `/api/goals/${mainId}`, undefined, 'main');
  assert.equal(mainScoped.json.result.value, 2000);
  assert.equal(mainScoped.json.result.computed_at, '2026-12-30T15:00:00Z');
  assert.equal(mainScoped.json.result.state, 'reached');

  await mainWs.deleteMetricRecord('external_workspaces');
});

test('HTML goal detail renders the result block with reached, below-target, stale and empty states', async () => {
  const created = await createGoal({
    title: 'HTML result goal',
    metric_key: 'external_workspaces',
    metric_label: 'customers',
    metric_target: 2000,
  });
  const id = created.json.goal.id;

  // Empty: no block.
  const emptyPage = await getPage(`/goals/${id}`);
  assert.equal(emptyPage.status, 200);
  assert.doesNotMatch(emptyPage.text, /class="result-block"/);

  // Reached with date.
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 2000, computed_at: new Date().toISOString(),
    source: 'demo_seed', demo: true, daily: null,
  });
  await api('PATCH', `/api/goals/${id}`, { metric_reached_at: '2026-12-18' });
  const reachedPage = await getPage(`/goals/${id}`);
  assert.match(reachedPage.text, /<div class="result-block" role="group" aria-label="Result">/);
  assert.match(reachedPage.text, /<div class="result-label">RESULT<\/div>/);
  assert.match(reachedPage.text, /<span class="result-value">2,000<\/span>/);
  assert.match(reachedPage.text, /<span class="result-unit">customers<\/span>/);
  assert.match(reachedPage.text, /Target 2,000 · <span class="result-reached">Reached 18 Dec 2026<\/span>/);
  assert.doesNotMatch(reachedPage.text, /<span class="result-stale/);

  // Below target.
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 500, computed_at: new Date().toISOString(),
    source: 'refresh_job', demo: false, daily: null,
  });
  const belowPage = await getPage(`/goals/${id}`);
  assert.match(belowPage.text, /<span class="result-value">500<\/span>/);
  assert.match(belowPage.text, /Target 2,000 · 1,500 to go/);

  // Reached with no date.
  await api('PATCH', `/api/goals/${id}`, { metric_key: null, metric_label: null, metric_target: null });
  await api('PATCH', `/api/goals/${id}`, {
    metric_key: 'external_workspaces', metric_label: 'customers', metric_target: 2000,
  });
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 2000, computed_at: new Date().toISOString(),
    source: 'refresh_job', demo: false, daily: null,
  });
  const noDatePage = await getPage(`/goals/${id}`);
  assert.match(noDatePage.text, /Target 2,000 · reached/);

  // Stale 2h and stale 24h.
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 2000,
    computed_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    source: 'refresh_job', demo: false, daily: null,
  });
  const stale2h = await getPage(`/goals/${id}`);
  assert.match(stale2h.text, /class="result-stale result-stale-2h">stale<\/span>/);
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 2000,
    computed_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    source: 'refresh_job', demo: false, daily: null,
  });
  const stale24h = await getPage(`/goals/${id}`);
  assert.match(stale24h.text, /class="result-stale result-stale-24h">stale<\/span>/);
  // Invalid computed_at is treated as stale 24h.
  await demoWs.putMetricRecord({
    key: 'external_workspaces', value: 2000, computed_at: null,
    source: 'refresh_job', demo: false, daily: null,
  });
  const invalidStale = await getPage(`/goals/${id}`);
  assert.match(invalidStale.text, /class="result-stale result-stale-24h">stale<\/span>/);

  await demoWs.deleteMetricRecord('external_workspaces');
});
