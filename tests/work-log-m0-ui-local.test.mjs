// Local (auth-off) UI: goal-page KPI entry works without a session.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-work-log-m0-local-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_DEV_INSECURE = '1';
delete process.env.TENON_SURFACE;
delete process.env.TENON_AUTH;
delete process.env.K_SERVICE;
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

async function postForm(pathname, form) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    redirect: 'manual',
  });
  return { status: res.status, location: res.headers.get('location'), text: await res.text() };
}

test('local goal page adds a KPI and records a snapshot', async () => {
  const ws = store.forWorkspace();
  await ws.createGoal({
    id: 'goal_local_kpi', title: 'Local KPI goal', outcome: 'Track a number',
    status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
    actor: 'seed', now: new Date().toISOString(),
  });
  const kpis = [];
  const snapshots = new Map();
  ws.listGoalKpis = async (goalId) => kpis.filter((k) => k.goal_id === goalId);
  ws.getGoalKpi = async (id) => kpis.find((k) => k.id === id) || null;
  ws.createGoalKpi = async (data) => {
    const k = {
      id: data.id, goal_id: data.goal_id, name: data.name, unit: data.unit, direction: data.direction,
      baseline: data.baseline, target: data.target, current: null, current_as_of: null,
      source: data.source, source_url: data.source_url, created_at: data.now, updated_at: data.now,
    };
    kpis.push(k);
    return k;
  };
  ws.appendGoalKpiSnapshot = async (data) => {
    const s = { ...data };
    const list = snapshots.get(data.kpi_id) || [];
    list.push(s);
    snapshots.set(data.kpi_id, list);
    const k = kpis.find((x) => x.id === data.kpi_id);
    if (k) { k.current = s.value; k.current_as_of = s.as_of; }
    return { kpi: k, snapshot: s };
  };
  ws.listGoalKpiSnapshots = async ({ kpiId }) => snapshots.get(kpiId) || [];

  const page = await fetch(`${base}/goals/goal_local_kpi`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<section class="goal-kpis" id="goal-kpis">/);
  assert.match(html, /<summary>Add KPI<\/summary>/);

  const create = await postForm('/goals/goal_local_kpi/kpis', {
    name: 'Weekly signups', unit: 'users', direction: 'increase',
    baseline: '5', target: '25', current: '8', as_of: '2026-12-29', source: 'manual count', source_url: '',
  });
  assert.equal(create.status, 303, create.text);
  assert.equal(create.location, '/goals/goal_local_kpi?flash=kpi_created');
  assert.equal(kpis.length, 1);
  assert.equal(kpis[0].name, 'Weekly signups');
  assert.equal(snapshots.get(kpis[0].id).length, 1);

  const record = await postForm(`/goals/goal_local_kpi/kpis/${kpis[0].id}/snapshots`, {
    value: '11', as_of: '2026-12-30', source: 'manual count',
  });
  assert.equal(record.status, 303, record.text);
  assert.equal(snapshots.get(kpis[0].id).length, 2);
});
