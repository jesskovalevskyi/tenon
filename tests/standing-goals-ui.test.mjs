// Standing goals M1 UI: detail badge/line/history, result colors, list sorting,
// paused/dropped states, and dated-goal regression.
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

const ws = store.forWorkspace('ws_default');
const standingById = new Map();

function enrich(row) {
  const extra = standingById.get(row.id);
  return extra ? { ...row, ...extra } : row;
}

const origGetGoalRow = ws.getGoalRow.bind(ws);
ws.getGoalRow = async (id) => {
  const row = await origGetGoalRow(id);
  return row ? enrich(row) : row;
};
const origListGoals = ws.listGoals.bind(ws);
ws.listGoals = async (opts) => (await origListGoals(opts)).map(enrich);

async function makeStanding(extra = {}) {
  const goal = await makeGoal({ ...extra });
  standingById.set(goal.id, {
    kind: 'standing',
    condition: 'The property holds.',
    cadence_days: 7,
    last_checked_at: null,
    last_result: null,
    last_check_note: null,
    last_check_evidence: [],
    ...extra,
  });
  return goal;
}

test('standing goal detail: badge, condition/cadence/checked line, history newest-first, no due date/progress', async () => {
  const goal = await makeStanding({
    title: uniq('Standing detail'),
    condition: 'Pre-OpenClaw deployment is never more than one month behind.',
    cadence_days: 7,
    last_checked_at: ago(2 * DAY),
    last_result: 'ok',
    last_check_note: 'Newest check note',
    last_check_evidence: ['https://example.com/releases', 'v1.2.3'],
  });
  await ws.logGoalEvent({
    goalId: goal.id,
    type: 'goal_checked',
    actor: 'agent',
    data: {
      result: 'ok',
      note: 'Newest check note',
      evidence: ['https://example.com/releases', 'v1.2.3'],
      checked_at: ago(2 * DAY),
    },
    at: ago(2 * DAY),
  });
  await ws.logGoalEvent({
    goalId: goal.id,
    type: 'goal_checked',
    actor: 'agent',
    data: {
      result: 'at_risk',
      note: 'Older check note',
      evidence: ['v1.1.0'],
      checked_at: ago(5 * DAY),
    },
    at: ago(5 * DAY),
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
});

test('standing result colors: ok neutral, at_risk amber, broken red, never checked grey', async () => {
  const cases = [
    { result: 'ok', checked: ago(1 * DAY), cls: 'result-ok', label: 'OK', color: '#374151' },
    { result: 'at_risk', checked: ago(1 * DAY), cls: 'result-at_risk', label: 'At risk', color: '#92400e' },
    { result: 'broken', checked: ago(1 * DAY), cls: 'result-broken', label: 'Broken', color: '#b91c1c' },
    { result: null, checked: null, cls: 'result-never', label: 'Never checked', color: '#6b7280' },
  ];
  for (const c of cases) {
    const goal = await makeStanding({
      title: uniq(`Standing ${c.cls}`),
      last_checked_at: c.checked,
      last_result: c.result,
    });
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
    last_checked_at: ago(4 * DAY),
    last_result: 'ok',
  });
  const dropped = await makeStanding({
    title: uniq('Dropped standing'),
    state: 'dropped',
    last_checked_at: ago(4 * DAY),
    last_result: 'ok',
  });

  const detail = await api('GET', `/goals/${paused.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.match(detail.text, /class="badge standing-badge is-paused"/);
  assert.match(detail.text, /class="badge state-paused">paused</);
  assert.doesNotMatch(detail.text, /Edit goal/);
  assert.doesNotMatch(detail.text, /Mark done/);

  const home = await api('GET', '/');
  assert.equal(home.status, 200, home.text);
  const activeHtml = home.text.split('<details class="goal-closed"')[0];
  assert.match(activeHtml, new RegExp(`id="goal-${paused.id}"`));
  assert.match(activeHtml, /class="badge standing-badge is-paused"/);
  assert.doesNotMatch(activeHtml, new RegExp(`id="goal-${dropped.id}"`));
});

test('goal list sorts dated active goals first, then standing broken > at_risk > ok > never, stalest first', async () => {
  const datedEarly = await makeGoal({ title: uniq('Dated early'), target_date: '2027-01-10' });
  const datedLate = await makeGoal({ title: uniq('Dated late'), target_date: '2027-02-01' });
  const datedNone = await makeGoal({ title: uniq('Dated none'), target_date: null });

  const broken = await makeStanding({
    title: uniq('Standing broken'),
    last_result: 'broken',
    last_checked_at: ago(1 * DAY),
  });
  const atRisk = await makeStanding({
    title: uniq('Standing at risk'),
    last_result: 'at_risk',
    last_checked_at: ago(3 * DAY),
  });
  const okOld = await makeStanding({
    title: uniq('Standing ok old'),
    last_result: 'ok',
    last_checked_at: ago(10 * DAY),
  });
  const okNew = await makeStanding({
    title: uniq('Standing ok new'),
    last_result: 'ok',
    last_checked_at: ago(2 * DAY),
  });
  const never = await makeStanding({
    title: uniq('Standing never'),
    last_result: null,
    last_checked_at: null,
  });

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

  // Standing card shows badge + line and no progress; dated card keeps target + progress.
  const standingCard = activeHtml.slice(
    activeHtml.indexOf(`id="goal-${broken.id}"`),
    activeHtml.indexOf(`id="goal-${atRisk.id}"`)
  );
  assert.match(standingCard, /class="badge standing-badge">Standing</);
  assert.match(standingCard, /class="standing-line"/);
  assert.match(standingCard, /every 7d/);
  assert.doesNotMatch(standingCard, /Target /);
  assert.doesNotMatch(standingCard, /class="progress"/);

  const datedCard = activeHtml.slice(
    activeHtml.indexOf(`id="goal-${datedEarly.id}"`),
    activeHtml.indexOf(`id="goal-${datedLate.id}"`)
  );
  assert.match(datedCard, /Target 2027-01-10/);
  assert.match(datedCard, /class="progress"/);
  assert.doesNotMatch(datedCard, /standing-badge/);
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
