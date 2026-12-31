// Standing goals M1 UI: detail badge/line/history, result colors, list sorting,
// paused/dropped states, escaping, and dated-goal regression.
// Exercises the real M1 API contract (kind/condition/cadence_days on create,
// POST /api/goals/:id/check for last_* fields and history) — no store monkey-patches.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-standing-goals-ui-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}
function ago(ms) {
  return new Date(Date.now() - ms).toISOString();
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
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function makeGoal(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Goal'),
    outcome: 'Test goal outcome',
    ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.json.goal;
}

// Create a standing goal through the real M1 create contract:
// kind, condition and cadence_days only (no last_* fields — those are read-only on create).
async function makeStanding(extra = {}) {
  const {
    condition = 'The property holds.',
    cadence_days = 7,
    ...rest
  } = extra;
  return makeGoal({ kind: 'standing', condition, cadence_days, ...rest });
}

// Record a check through the real M1 check endpoint (POST /api/goals/:id/check).
async function checkGoal(id, { result, note, evidence, checked_at } = {}) {
  const body = {
    result,
    evidence: evidence === undefined ? ['https://example.com/evidence'] : evidence,
  };
  if (note !== undefined) body.note = note;
  if (checked_at !== undefined) body.checked_at = checked_at;
  const r = await api('POST', `/api/goals/${id}/check`, body);
  assert.equal(r.status, 201, r.text);
  return r.json;
}

test('standing goal detail: badge, condition/cadence/checked line, history newest-first, no due date/progress', async () => {
  const goal = await makeStanding({
    title: uniq('Standing detail'),
    condition: 'Pre-OpenClaw deployment is never more than one month behind.',
    cadence_days: 7,
  });
  await checkGoal(goal.id, {
    result: 'at_risk',
    note: 'Older check note',
    evidence: ['v1.1.0'],
    checked_at: ago(5 * DAY),
  });
  await checkGoal(goal.id, {
    result: 'ok',
    note: 'Newest check note',
    evidence: ['https://example.com/releases', 'v1.2.3'],
    checked_at: ago(2 * DAY),
  });

  const page = await api('GET', `/goals/${goal.id}`);
  assert.equal(page.status, 200, page.text);

  // Badge where a dated goal shows its due date; no target date, no progress.
  assert.match(page.text, /class="badge standing-badge">Standing</);
  assert.doesNotMatch(page.text, /Target date/);
  assert.doesNotMatch(page.text, /class="progress"/);
  assert.doesNotMatch(page.text, /Progress:/);

  // Condition, then "Checked 2d ago · every 7d · OK".
  assert.match(page.text, /Pre-OpenClaw deployment is never more than one month behind\./);
  assert.match(page.text, /Checked 2d ago/);
  assert.match(page.text, /every 7d/);
  assert.match(page.text, /class="standing-result result-ok">OK</);

  // History is newest first, with notes and evidence links.
  const newestAt = page.text.indexOf('Newest check note');
  const olderAt = page.text.indexOf('Older check note');
  assert.ok(newestAt > -1, 'newest note rendered');
  assert.ok(olderAt > -1, 'older note rendered');
  assert.ok(newestAt < olderAt, 'history is newest first');
  assert.match(page.text, /href="https:\/\/example\.com\/releases"/);
  assert.match(page.text, />v1\.2\.3</);
  assert.match(page.text, /class="standing-history"/);

  // M1 UI is read-only: no Edit goal, no state controls, no priority quick-edit form.
  assert.doesNotMatch(page.text, /Edit goal/);
  assert.doesNotMatch(page.text, /Mark done/);
  assert.doesNotMatch(page.text, new RegExp(`/ui/goals/${goal.id}/priority`));
});

test('standing result colors: ok neutral, at_risk amber, broken red, never checked grey', async () => {
  const cases = [
    { result: 'ok', checked: ago(1 * DAY), cls: 'result-ok', label: 'OK', color: '#374151' },
    { result: 'at_risk', checked: ago(1 * DAY), cls: 'result-at_risk', label: 'At risk', color: '#92400e' },
    { result: 'broken', checked: ago(1 * DAY), cls: 'result-broken', label: 'Broken', color: '#b91c1c' },
    { result: null, checked: null, cls: 'result-never', label: 'Never checked', color: '#6b7280' },
  ];
  for (const c of cases) {
    const goal = await makeStanding({ title: uniq(`Standing ${c.cls}`) });
    if (c.result !== null) {
      await checkGoal(goal.id, {
        result: c.result,
        evidence: ['check evidence'],
        checked_at: c.checked,
      });
    }
    const page = await api('GET', `/goals/${goal.id}`);
    assert.equal(page.status, 200, page.text);
    assert.match(
      page.text,
      new RegExp(`class="standing-result ${c.cls}">${c.label.replace(' ', ' ')}<`)
    );
    assert.match(page.text, new RegExp(`\\.standing-result\\.${c.cls} \\{ color: ${c.color};`));
    assert.match(page.text, /every 7d/);
  }
});

test('paused standing goal dims the badge and stays read-only; dropped is hidden from the active list', async () => {
  const paused = await makeStanding({
    title: uniq('Paused standing'),
    state: 'paused',
  });
  await checkGoal(paused.id, {
    result: 'ok',
    evidence: ['check evidence'],
    checked_at: ago(4 * DAY),
  });
  const dropped = await makeStanding({
    title: uniq('Dropped standing'),
    state: 'dropped',
  });
  await checkGoal(dropped.id, {
    result: 'ok',
    evidence: ['check evidence'],
    checked_at: ago(4 * DAY),
  });

  const detail = await api('GET', `/goals/${paused.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.match(detail.text, /class="badge standing-badge is-paused"/);
  assert.match(detail.text, /class="badge state-paused">paused</);
  assert.doesNotMatch(detail.text, /Edit goal/);
  assert.doesNotMatch(detail.text, /Mark done/);
  assert.doesNotMatch(detail.text, new RegExp(`/ui/goals/${paused.id}/priority`));

  const home = await api('GET', '/');
  assert.equal(home.status, 200, home.text);
  const activeHtml = home.text.split('<details class="goal-closed"')[0];
  assert.match(activeHtml, new RegExp(`id="goal-${paused.id}"`));
  assert.match(activeHtml, /class="badge standing-badge is-paused"/);
  assert.doesNotMatch(activeHtml, new RegExp(`id="goal-${dropped.id}"`));
  assert.doesNotMatch(activeHtml, new RegExp(`/ui/goals/${paused.id}/priority`));
});

test('goal list sorts dated active goals first, then standing broken > at_risk > ok > never, stalest first', async () => {
  const datedEarly = await makeGoal({ title: uniq('Dated early'), target_date: '2027-01-10' });
  const datedLate = await makeGoal({ title: uniq('Dated late'), target_date: '2027-02-01' });
  const datedNone = await makeGoal({ title: uniq('Dated none'), target_date: null });

  const broken = await makeStanding({ title: uniq('Standing broken') });
  await checkGoal(broken.id, {
    result: 'broken',
    evidence: ['check evidence'],
    checked_at: ago(1 * DAY),
  });
  const atRisk = await makeStanding({ title: uniq('Standing at risk') });
  await checkGoal(atRisk.id, {
    result: 'at_risk',
    evidence: ['check evidence'],
    checked_at: ago(3 * DAY),
  });
  const okOld = await makeStanding({ title: uniq('Standing ok old') });
  await checkGoal(okOld.id, {
    result: 'ok',
    evidence: ['check evidence'],
    checked_at: ago(10 * DAY),
  });
  const okNew = await makeStanding({ title: uniq('Standing ok new') });
  await checkGoal(okNew.id, {
    result: 'ok',
    evidence: ['check evidence'],
    checked_at: ago(2 * DAY),
  });
  const never = await makeStanding({ title: uniq('Standing never') });

  const home = await api('GET', '/');
  assert.equal(home.status, 200, home.text);
  const activeHtml = home.text.split('<details class="goal-closed"')[0];
  const ids = [...activeHtml.matchAll(/<div class="card goal-card" id="goal-([^"]+)"/g)].map((m) => m[1]);

  const expected = [
    datedEarly.id,
    datedLate.id,
    datedNone.id,
    broken.id,
    atRisk.id,
    okOld.id,
    okNew.id,
    never.id,
  ];
  const positions = expected.map((id) => ids.indexOf(id));
  for (const [i, pos] of positions.entries()) {
    assert.ok(pos > -1, `goal ${expected[i]} rendered in active list`);
  }
  assert.deepEqual(
    positions.slice().sort((a, b) => a - b),
    positions,
    `expected order ${expected.join(' < ')}, got ${ids.join(', ')}`
  );

  // Standing card shows badge + line and no progress, no priority quick-edit; dated card keeps target + progress.
  const standingCard = activeHtml.slice(
    activeHtml.indexOf(`id="goal-${broken.id}"`),
    activeHtml.indexOf(`id="goal-${atRisk.id}"`)
  );
  assert.match(standingCard, /class="badge standing-badge">Standing</);
  assert.match(standingCard, /class="standing-line"/);
  assert.match(standingCard, /every 7d/);
  assert.doesNotMatch(standingCard, /Target /);
  assert.doesNotMatch(standingCard, /class="progress"/);
  assert.doesNotMatch(standingCard, new RegExp(`/ui/goals/${broken.id}/priority`));

  const datedCard = activeHtml.slice(
    activeHtml.indexOf(`id="goal-${datedEarly.id}"`),
    activeHtml.indexOf(`id="goal-${datedLate.id}"`)
  );
  assert.match(datedCard, /Target 2027-01-10/);
  assert.match(datedCard, /class="progress"/);
  assert.doesNotMatch(datedCard, /standing-badge/);
  assert.match(datedCard, new RegExp(`/ui/goals/${datedEarly.id}/priority`));
});

test('escaping: condition, check note and evidence are HTML-escaped and non-http evidence is not a link', async () => {
  const condition = '<script>alert("cond")</script> & <b>bold</b>';
  const note = '<img src=x onerror="alert(1)">';
  const goal = await makeStanding({
    title: uniq('Standing xss'),
    condition,
  });
  await checkGoal(goal.id, {
    result: 'at_risk',
    note,
    evidence: [
      'javascript:alert(2)',
      '<b>bold evidence</b>',
      'https://example.com/?q="><script>alert(3)</script>',
    ],
    checked_at: ago(1 * DAY),
  });

  const page = await api('GET', `/goals/${goal.id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /&lt;script&gt;alert\(&quot;cond&quot;\)&lt;\/script&gt; &amp; &lt;b&gt;bold&lt;\/b&gt;/);
  assert.match(page.text, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(page.text, /&lt;b&gt;bold evidence&lt;\/b&gt;/);
  assert.doesNotMatch(page.text, /<script>alert\(/);
  assert.doesNotMatch(page.text, /<img src=x/);
  assert.doesNotMatch(page.text, /<b>bold/);
  assert.doesNotMatch(page.text, /href="javascript:/i);
  assert.match(page.text, /<span>javascript:alert\(2\)<\/span>/);

  // The list card escapes the condition too.
  const home = await api('GET', '/');
  assert.equal(home.status, 200, home.text);
  assert.match(home.text, /&lt;script&gt;alert\(&quot;cond&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(home.text, /<script>alert\(/);
});

test('dated goal detail regression: target date and progress unchanged, no standing UI', async () => {
  const goal = await makeGoal({ title: uniq('Dated detail'), target_date: '2027-01-15' });
  const page = await api('GET', `/goals/${goal.id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /Target date: 2027-01-15/);
  assert.match(page.text, /class="progress"/);
  assert.match(page.text, /Progress:/);
  assert.doesNotMatch(page.text, /<span class="badge standing-badge/);
  assert.doesNotMatch(page.text, /class="standing-line"/);
  assert.doesNotMatch(page.text, /class="standing-history"/);
});

test('post-check state updates last checked/result and re-sorts the list', async () => {
  const olderOk = await makeStanding({ title: uniq('Older ok') });
  await checkGoal(olderOk.id, { result: 'ok', evidence: ['ok'], checked_at: ago(5 * DAY) });
  const newerOk = await makeStanding({ title: uniq('Newer ok') });
  await checkGoal(newerOk.id, { result: 'ok', evidence: ['ok'], checked_at: ago(1 * DAY) });

  let home = await api('GET', '/');
  const beforeOlder = home.text.indexOf(`id="goal-${olderOk.id}"`);
  const beforeNewer = home.text.indexOf(`id="goal-${newerOk.id}"`);
  assert.ok(beforeOlder > 0 && beforeNewer > beforeOlder, 'same rank: stalest first');

  await checkGoal(newerOk.id, { result: 'at_risk', note: 'Projected to fail', evidence: ['metric'], checked_at: ago(60 * 1000) });
  const detail = await api('GET', `/goals/${newerOk.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.match(detail.text, /class="standing-result result-at_risk">At risk</);
  assert.match(detail.text, /Checked 1m ago/);
  assert.match(detail.text, /Projected to fail/);

  home = await api('GET', '/');
  const afterNewer = home.text.indexOf(`id="goal-${newerOk.id}"`);
  const afterOlder = home.text.indexOf(`id="goal-${olderOk.id}"`);
  assert.ok(afterNewer > 0 && afterNewer < afterOlder, 'at_risk sorts before ok after the check');
  assert.match(home.text, /class="standing-result result-at_risk">At risk</);
});

test('broken standing goal shows the linked open fix task and action item', async () => {
  const goal = await makeStanding({ title: uniq('Broken standing') });
  await checkGoal(goal.id, {
    result: 'broken',
    note: 'Deployment is behind',
    evidence: ['release 2026-11-01'],
    checked_at: ago(60 * 1000),
  });
  const taskRes = await api('POST', '/api/tasks', {
    title: 'Upgrade pre-OpenClaw deployment',
    goal_id: goal.id,
    next_check_at: new Date().toISOString(),
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const task = taskRes.json.task;
  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    headline: 'Approve the deployment upgrade',
    question: 'Can we upgrade now?',
    kind: 'info',
  });
  assert.equal(itemRes.status, 201, itemRes.text);
  const item = itemRes.json.action_item;

  const page = await api('GET', `/goals/${goal.id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /class="standing-result result-broken">Broken</);
  assert.match(page.text, /data-standing-broken-fix/);
  assert.match(page.text, /Broken — fix in progress:/);
  assert.match(page.text, new RegExp(`href="/goals/${goal.id}#progress-task-${task.id}">Upgrade pre-OpenClaw deployment<`));
  assert.match(page.text, /action item: <a href="\/goals\/[^"]+#item-[^"]+">Approve the deployment upgrade<\/a>/);
  assert.ok(item.id, 'action item exists');
});

test('check error is shown without changing last checked or the result', async () => {
  const goal = await makeStanding({ title: uniq('Check error standing') });
  await checkGoal(goal.id, { result: 'ok', note: 'All good', evidence: ['ok'], checked_at: ago(2 * DAY) });
  const ws = store.forWorkspace('ws_default');
  await ws.logGoalEvent({
    goalId: goal.id,
    type: 'goal_check_error',
    actor: 'api',
    data: { error: 'Repo unreachable', checked_at: ago(60 * 1000) },
    at: ago(60 * 1000),
  });
  const page = await api('GET', `/goals/${goal.id}`);
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /data-standing-check-error/);
  assert.match(page.text, /Check error/);
  assert.match(page.text, /Repo unreachable/);
  assert.match(page.text, /Last checked 2d ago is unchanged\./);
  assert.match(page.text, /class="standing-result result-ok">OK</);
  assert.doesNotMatch(page.text, /class="standing-result result-broken">Broken</);
});
