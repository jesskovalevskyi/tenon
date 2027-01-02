// Goals tab: compact KPI lines on active goal cards (one batched KPI read).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-card-kpis-'));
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
const ws = store.forWorkspace();

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function stamp() {
  seq += 1;
  return new Date(Date.UTC(2027, 0, 2, 5, 0, seq)).toISOString();
}

async function createGoal(id, title) {
  await ws.createGoal({
    id, title, outcome: 'Track KPI lines on the goals tab',
    status_note: null, next_steps: null, state: 'active',
    owner_agent: 'agent', target_date: null, actor: 'seed', now: stamp(),
  });
}

async function addKpi(goalId, id, fields = {}) {
  const now = stamp();
  await ws.createGoalKpi({
    id, goal_id: goalId, name: fields.name || id, unit: fields.unit ?? null,
    direction: fields.direction || 'increase', baseline: fields.baseline ?? null,
    target: fields.target ?? null, source: 'manual', source_url: null,
    updated_by: null, now,
  });
  if (fields.current !== undefined) {
    await ws.appendGoalKpiSnapshot({
      id: `${id}_snap`, kpi_id: id, goal_id: goalId, value: fields.current,
      as_of: fields.as_of || '2027-01-01', source: 'manual', recorded_by: null,
      recorded_at: now,
    });
  }
}

function goalCardHtml(html, goalId) {
  const marker = `id="goal-${goalId}"`;
  const at = html.indexOf(marker);
  assert.ok(at > -1, `expected goal card for ${goalId}`);
  const start = html.lastIndexOf('<div class="card goal-card"', at);
  const next = html.indexOf('<div class="card goal-card"', at);
  return html.slice(start, next === -1 ? undefined : next);
}

test('one-KPI goal card shows name, current / target, progress bar and as-of', async () => {
  await createGoal('goal_one_kpi', 'Active users goal');
  await addKpi('goal_one_kpi', 'kpi_active_users', {
    name: 'Active users', unit: 'users', baseline: 0, target: 1000, current: 0,
    as_of: '2027-01-01',
  });

  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const card = goalCardHtml(html, 'goal_one_kpi');

  assert.match(card, /<div class="goal-kpi-list" data-goal-kpis>/);
  assert.match(card, /<span class="goal-kpi-name">Active users<\/span>/);
  assert.match(card, /<span class="goal-kpi-value">0 \/ 1,000 users<\/span>/);
  assert.match(card, /<progress class="goal-kpi-bar" value="0" max="100" aria-label="Active users progress: 0%"><\/progress>/);
  assert.match(card, /<div class="goal-kpi-meta">as of 2027-01-01<\/div>/);
  assert.equal((card.match(/class="goal-kpi-row"/g) || []).length, 1);
  assert.doesNotMatch(card, /goal-kpi-more/);
});

test('multi-KPI goal card shows three KPIs then +N more linking to goal page', async () => {
  await createGoal('goal_many_kpi', 'Followers goal');
  for (let i = 1; i <= 5; i += 1) {
    await addKpi('goal_many_kpi', `kpi_many_${i}`, {
      name: `KPI ${i}`, target: 100 * i, current: i, as_of: '2027-01-01',
    });
  }

  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const card = goalCardHtml(html, 'goal_many_kpi');

  assert.equal((card.match(/class="goal-kpi-row"/g) || []).length, 3);
  assert.match(card, /<span class="goal-kpi-name">KPI 1<\/span>/);
  assert.match(card, /<span class="goal-kpi-name">KPI 2<\/span>/);
  assert.match(card, /<span class="goal-kpi-name">KPI 3<\/span>/);
  assert.doesNotMatch(card, /<span class="goal-kpi-name">KPI 4<\/span>/);
  assert.doesNotMatch(card, /<span class="goal-kpi-name">KPI 5<\/span>/);
  assert.match(card, /<a class="goal-kpi-more" href="\/goals\/goal_many_kpi#goal-kpis">\+2 more<\/a>/);
});

test('goal with no KPI renders unchanged', async () => {
  await createGoal('goal_no_kpi', 'No KPI goal');

  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const card = goalCardHtml(html, 'goal_no_kpi');

  assert.doesNotMatch(card, /goal-kpi/);
  assert.doesNotMatch(card, /data-goal-kpis/);
  assert.match(card, /<div class="progress">Progress:/);
  assert.match(card, /Nothing blocked on owner\./);
});

test('goals list loads KPIs with one batched listGoalKpis(null) call', async () => {
  const original = ws.listGoalKpis.bind(ws);
  const calls = [];
  ws.listGoalKpis = async (goalId) => {
    calls.push(goalId);
    return original(goalId);
  };
  try {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    await res.text();
  } finally {
    ws.listGoalKpis = original;
  }
  assert.deepEqual(calls, [null]);
});

test('goal-card KPI markup and CSS stay inside a 390px viewport', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const style = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert.ok(style, 'expected inline PAGE_CSS');
  const css = style[1];

  assert.match(css, /\.goal-kpi-list\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.goal-kpi-head\s*\{[^}]*flex-wrap:\s*wrap[^}]*min-width:\s*0/);
  assert.match(css, /\.goal-kpi-name\s*\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.goal-kpi-value\s*\{[^}]*max-width:\s*100%[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.goal-kpi-bar\s*\{[^}]*width:\s*100%/);

  // No fixed pixel width wider than the 390px viewport on KPI card rules.
  const blocks = css.match(/\.goal-kpi-[^{]+\{[^}]*\}/g) || [];
  assert.ok(blocks.length >= 5, 'expected goal-kpi CSS rules');
  for (const block of blocks) {
    for (const m of block.matchAll(/(?:^|[;{])\s*(?:min-)?width:\s*(\d+)px/g)) {
      assert.ok(Number(m[1]) <= 390, `fixed width ${m[1]}px can overflow 390px: ${block}`);
    }
  }
  const card = goalCardHtml(html, 'goal_many_kpi');
  assert.doesNotMatch(card, /style="[^"]*width/);
});
