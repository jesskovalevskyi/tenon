// Goal controls UI: state buttons, edit form, validation, CSRF, list grouping, and local mode.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-controls-'));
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

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_goalctl', name: 'Goal Control Co', slug: 'goalctl', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
const ws = store.forWorkspace('ws_goalctl');

const mkGoal = (id, overrides = {}) => ws.createGoal({
  id,
  title: overrides.title || `Goal ${id}`,
  outcome: overrides.outcome || 'Original outcome',
  status_note: null,
  next_steps: overrides.next_steps === undefined ? 'Original next step' : overrides.next_steps,
  context_ref: null,
  is_misc: false,
  state: overrides.state || 'active',
  owner_agent: overrides.owner_agent === undefined ? 'developer' : overrides.owner_agent,
  target_date: overrides.target_date === undefined ? '2027-01-15' : overrides.target_date,
  priority: 'medium',
  actor: 'seed',
  now,
});

await mkGoal('goal_ctl_flow', { title: 'Flow goal' });
await mkGoal('goal_ctl_drop', { title: 'Drop me' });
await mkGoal('goal_ctl_edit', {
  title: 'Edit me',
  outcome: 'Editable outcome',
  next_steps: 'Editable next step',
  owner_agent: 'developer',
  target_date: '2027-02-20',
});

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });

test('goal detail page shows valid state buttons with confirms and the edit form', async () => {
  const page = await req('GET', '/w/goalctl/goals/goal_ctl_flow', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);

  assert.match(page.text, /<div class="goal-state-controls">/);
  assert.match(page.text, /action="\/w\/goalctl\/ui\/goals\/goal_ctl_flow\/state" class="goal-state-form" onsubmit="return confirm\('Mark this goal as done\?'\)"/);
  assert.match(page.text, /name="state" value="done"/);
  assert.match(page.text, />Mark done<\/button>/);
  assert.match(page.text, /action="\/w\/goalctl\/ui\/goals\/goal_ctl_flow\/state" class="goal-state-form" onsubmit="return confirm\('Drop this goal\?'\)"/);
  assert.match(page.text, /name="state" value="dropped"/);
  assert.match(page.text, />Drop<\/button>/);
  assert.match(page.text, /name="state" value="paused"/);
  assert.match(page.text, />Pause<\/button>/);
  assert.doesNotMatch(page.text, />Resume<\/button>/);

  assert.match(page.text, /<details class="goal-edit"><summary>Edit goal<\/summary>/);
  assert.match(page.text, /<form method="post" action="\/w\/goalctl\/ui\/goals\/goal_ctl_flow\/edit" class="add-task-form">/);
  assert.match(page.text, /<input type="text" id="goal-title" name="title" required maxlength="300" value="Flow goal"/);
  assert.match(page.text, /<textarea id="goal-outcome" name="outcome" required maxlength="4000" rows="4">Original outcome<\/textarea>/);
  assert.match(page.text, /<input type="date" id="goal-target_date" name="target_date" value="2027-01-15"/);
  assert.match(page.text, /<input type="text" id="goal-owner_agent" name="owner_agent" maxlength="300" placeholder="developer" value="developer"/);
  assert.match(page.text, /<textarea id="goal-next_steps" name="next_steps" maxlength="240" rows="2"[^>]*>Original next step<\/textarea>/);
  assert.match(page.text, /240 characters max/);
  assert.match(page.text, />Save<\/button>/);
  assert.match(page.text, /<a class="btn" href="\/w\/goalctl\/goals\/goal_ctl_flow">Cancel<\/a>/);
});

test('state POSTs: pause, resume, done and drop update state, flash, and the closed list', async () => {
  const page = await req('GET', '/w/goalctl/goals/goal_ctl_flow', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);

  const paused = await req('POST', '/w/goalctl/ui/goals/goal_ctl_flow/state', {
    cookie: aliceCookie,
    form: { _csrf: csrf, state: 'paused' },
  });
  assert.equal(paused.status, 303, paused.text);
  assert.equal(paused.location, '/w/goalctl/goals/goal_ctl_flow?flash=goal_paused');
  assert.equal((await ws.getGoalRow('goal_ctl_flow')).state, 'paused');

  const pausedPage = await req('GET', paused.location, { cookie: aliceCookie });
  assert.equal(pausedPage.status, 200, pausedPage.text);
  assert.match(pausedPage.text, /Goal paused/);
  assert.match(pausedPage.text, />Resume<\/button>/);
  assert.match(pausedPage.text, /name="state" value="active"/);
  assert.doesNotMatch(pausedPage.text, />Pause<\/button>/);
  assert.match(pausedPage.text, /onsubmit="return confirm\('Mark this goal as done\?'\)"/);

  const resumed = await req('POST', '/w/goalctl/ui/goals/goal_ctl_flow/state', {
    cookie: aliceCookie,
    form: { _csrf: csrf, state: 'active' },
  });
  assert.equal(resumed.status, 303, resumed.text);
  assert.equal(resumed.location, '/w/goalctl/goals/goal_ctl_flow?flash=goal_resumed');
  assert.equal((await ws.getGoalRow('goal_ctl_flow')).state, 'active');
  const resumedPage = await req('GET', resumed.location, { cookie: aliceCookie });
  assert.match(resumedPage.text, /Goal resumed/);

  const done = await req('POST', '/w/goalctl/ui/goals/goal_ctl_flow/state', {
    cookie: aliceCookie,
    form: { _csrf: csrf, state: 'done' },
  });
  assert.equal(done.status, 303, done.text);
  assert.equal(done.location, '/w/goalctl/goals/goal_ctl_flow?flash=goal_done');
  assert.equal((await ws.getGoalRow('goal_ctl_flow')).state, 'done');
  const donePage = await req('GET', done.location, { cookie: aliceCookie });
  assert.match(donePage.text, /Goal marked done/);
  assert.doesNotMatch(donePage.text, /ui\/goals\/goal_ctl_flow\/state/);

  const dropped = await req('POST', '/w/goalctl/ui/goals/goal_ctl_drop/state', {
    cookie: aliceCookie,
    form: { _csrf: csrf, state: 'dropped' },
  });
  assert.equal(dropped.status, 303, dropped.text);
  assert.equal(dropped.location, '/w/goalctl/goals/goal_ctl_drop?flash=goal_dropped');
  assert.equal((await ws.getGoalRow('goal_ctl_drop')).state, 'dropped');
  const droppedPage = await req('GET', dropped.location, { cookie: aliceCookie });
  assert.match(droppedPage.text, /Goal dropped/);

  const list = await req('GET', '/w/goalctl/', { cookie: aliceCookie });
  assert.equal(list.status, 200, list.text);
  assert.match(list.text, /<details class="goal-closed"><summary>Done & dropped \(2\)<\/summary>/);
  const closedStart = list.text.indexOf('<details class="goal-closed">');
  assert.ok(closedStart >= 0);
  const closedHtml = list.text.slice(closedStart);
  assert.match(closedHtml, /id="goal-goal_ctl_flow"/);
  assert.match(closedHtml, /id="goal-goal_ctl_drop"/);
  assert.match(closedHtml, /class="badge state-done">done<\/span>/);
  assert.match(closedHtml, /class="badge state-dropped">dropped<\/span>/);
  // Done/dropped goals are no longer in the active goals list.
  const activeHtml = list.text.slice(0, closedStart);
  assert.doesNotMatch(activeHtml, /id="goal-goal_ctl_flow"/);
  assert.doesNotMatch(activeHtml, /id="goal-goal_ctl_drop"/);
  // The edit goal is still in the active list.
  assert.match(activeHtml, /id="goal-goal_ctl_edit"/);
});

test('invalid state is 400 and leaves the goal unchanged', async () => {
  const page = await req('GET', '/w/goalctl/goals/goal_ctl_edit', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const bad = await req('POST', '/w/goalctl/ui/goals/goal_ctl_edit/state', {
    cookie: aliceCookie,
    form: { _csrf: csrf, state: 'archived' },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /state must be one of: active, paused, done, dropped/);
  assert.equal((await ws.getGoalRow('goal_ctl_edit')).state, 'active');
});

test('hosted state/edit require POST, same-origin and a valid CSRF token', async () => {
  const page = await req('GET', '/w/goalctl/goals/goal_ctl_edit', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);

  for (const action of ['state', 'edit']) {
    const get = await req('GET', `/w/goalctl/ui/goals/goal_ctl_edit/${action}`, { cookie: aliceCookie });
    assert.equal(get.status, 405, `${action} GET`);

    const noCsrf = await req('POST', `/w/goalctl/ui/goals/goal_ctl_edit/${action}`, {
      cookie: aliceCookie,
      form: { state: 'paused', title: 'No CSRF', outcome: 'x' },
    });
    assert.equal(noCsrf.status, 403, `${action} missing CSRF`);

    const wrongCsrf = await req('POST', `/w/goalctl/ui/goals/goal_ctl_edit/${action}`, {
      cookie: aliceCookie,
      form: { _csrf: 'not-the-token', state: 'paused', title: 'Wrong CSRF', outcome: 'x' },
    });
    assert.equal(wrongCsrf.status, 403, `${action} wrong CSRF`);

    const crossOrigin = await req('POST', `/w/goalctl/ui/goals/goal_ctl_edit/${action}`, {
      cookie: aliceCookie,
      headers: { origin: 'https://evil.example' },
      form: { _csrf: csrf, state: 'paused', title: 'Cross origin', outcome: 'x' },
    });
    assert.equal(crossOrigin.status, 403, `${action} cross-origin`);
  }
});

test('edit POST updates all five fields and flashes goal_updated', async () => {
  const page = await req('GET', '/w/goalctl/goals/goal_ctl_edit', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const updated = await req('POST', '/w/goalctl/ui/goals/goal_ctl_edit/edit', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf,
      title: 'Edited title',
      outcome: 'Edited outcome',
      target_date: '2027-03-04',
      owner_agent: 'designer',
      next_steps: 'Do the next thing',
    },
  });
  assert.equal(updated.status, 303, updated.text);
  assert.equal(updated.location, '/w/goalctl/goals/goal_ctl_edit?flash=goal_updated');

  const row = await ws.getGoalRow('goal_ctl_edit');
  assert.equal(row.title, 'Edited title');
  assert.equal(row.outcome, 'Edited outcome');
  assert.equal(row.target_date, '2027-03-04');
  assert.equal(row.owner_agent, 'designer');
  assert.equal(row.next_steps, 'Do the next thing');

  const after = await req('GET', updated.location, { cookie: aliceCookie });
  assert.equal(after.status, 200, after.text);
  assert.match(after.text, /Goal updated/);
  assert.match(after.text, /<title>Edited title — Tenon<\/title>/);
  assert.match(after.text, /value="Edited title"/);
  assert.match(after.text, /value="2027-03-04"/);
  assert.match(after.text, /value="designer"/);
});

test('invalid edit is 400 with field messages, summary, and preserved values', async () => {
  const page = await req('GET', '/w/goalctl/goals/goal_ctl_edit', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const longNextSteps = 'n'.repeat(241);
  const bad = await req('POST', '/w/goalctl/ui/goals/goal_ctl_edit/edit', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf,
      title: '   ',
      outcome: 'Keep this outcome',
      target_date: '2026-13-99',
      owner_agent: 'developer',
      next_steps: longNextSteps,
    },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /<div class="form-error-summary" role="alert">/);
  assert.match(bad.text, />Title is required<\/a>/);
  assert.match(bad.text, />Enter a date as YYYY-MM-DD<\/a>/);
  assert.match(bad.text, />Next steps must be 240 characters or fewer<\/a>/);
  assert.match(bad.text, /id="goal-title-error">Title is required<\/span>/);
  assert.match(bad.text, /id="goal-target_date-error">Enter a date as YYYY-MM-DD<\/span>/);
  assert.match(bad.text, /id="goal-next_steps-error">Next steps must be 240 characters or fewer<\/span>/);
  assert.match(bad.text, /id="goal-title"[^>]*aria-invalid="true"[^>]*aria-describedby="goal-title-error"/);
  assert.match(bad.text, /id="goal-target_date"[^>]*aria-invalid="true"[^>]*aria-describedby="goal-target_date-error"/);
  assert.match(bad.text, /Keep this outcome/);
  assert.match(bad.text, /value="developer"/);
  assert.match(bad.text, /value="2026-13-99"/);
  assert.match(bad.text, new RegExp(longNextSteps));
  assert.match(bad.text, /<details class="goal-edit" open>/);

  const row = await ws.getGoalRow('goal_ctl_edit');
  assert.equal(row.title, 'Edited title');
  assert.equal(row.outcome, 'Edited outcome');
  assert.equal(row.target_date, '2027-03-04');
  assert.equal(row.owner_agent, 'designer');
  assert.equal(row.next_steps, 'Do the next thing');
});

test('local mode (auth off): state and edit POSTs work without CSRF', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const serverPath = path.join(repoRoot, 'server.mjs');
  const childDb = path.join(tmpDir, 'local-goal-controls.sqlite');
  const env = { ...process.env, TASKS_DB: childDb, PORT: '0', HOST: '127.0.0.1', TENON_DEV_INSECURE: '1' };
  for (const key of [
    'TENON_AUTH', 'TENON_GOOGLE_CLIENT_ID', 'TENON_GOOGLE_CLIENT_SECRET',
    'TENON_SESSION_SECRET', 'TENON_PUBLIC_URL', 'NODE_ENV', 'K_SERVICE', 'TENON_SURFACE',
  ]) delete env[key];
  const script = `
    import { once } from 'node:events';
    const { server, db } = await import(${JSON.stringify(serverPath)});
    if (!server.listening) await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const jsonPost = (pathname, body) => fetch(base + pathname, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const post = (pathname, form) => fetch(base + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      redirect: 'manual',
    });
    const goalRes = await jsonPost('/api/goals', {
      title: 'Local goal', outcome: 'Local outcome', target_date: '2027-05-06',
      owner_agent: 'developer', next_steps: 'Local next',
    });
    const goal = (await goalRes.json()).goal;
    const goalHtml = await (await fetch(base + '/goals/' + goal.id)).text();
    const pause = await post('/ui/goals/' + goal.id + '/state', { state: 'paused' });
    const edit = await post('/ui/goals/' + goal.id + '/edit', {
      title: 'Local edited', outcome: 'Local edited outcome', target_date: '2027-06-07',
      owner_agent: 'designer', next_steps: 'Local edited next',
    });
    const bad = await post('/ui/goals/' + goal.id + '/edit', {
      title: '', outcome: 'x', target_date: 'bad', next_steps: 'n'.repeat(241),
    });
    const badHtml = await bad.text();
    const done = await post('/ui/goals/' + goal.id + '/state', { state: 'done' });
    const after = await (await fetch(base + '/api/goals/' + goal.id)).json();
    const afterHtml = await (await fetch(base + '/goals/' + goal.id + '?flash=goal_updated')).text();
    const listHtml = await (await fetch(base + '/')).text();
    console.log(JSON.stringify({
      pageStatus: goalHtml.length > 0 ? 200 : 0,
      hasStateAction: goalHtml.includes('action="/ui/goals/' + goal.id + '/state"'),
      hasEditAction: goalHtml.includes('action="/ui/goals/' + goal.id + '/edit"'),
      hasConfirm: goalHtml.includes("onsubmit=\\"return confirm('Mark this goal as done?')\\""),
      hasEditDetails: /<details class="goal-edit"><summary>Edit goal<\\/summary>/.test(goalHtml),
      noCsrf: !/name="_csrf"/.test(goalHtml),
      pauseStatus: pause.status,
      pauseLoc: pause.headers.get('location'),
      editStatus: edit.status,
      editLoc: edit.headers.get('location'),
      badStatus: bad.status,
      badErrors: /Title is required/.test(badHtml) && /Enter a date as YYYY-MM-DD/.test(badHtml) && /Next steps must be 240 characters or fewer/.test(badHtml),
      doneStatus: done.status,
      doneLoc: done.headers.get('location'),
      goalTitle: after.goal.title,
      goalOutcome: after.goal.outcome,
      goalTarget: after.goal.target_date,
      goalOwner: after.goal.owner_agent,
      goalNext: after.goal.next_steps,
      goalState: after.goal.state,
      flashShown: /Goal updated/.test(afterHtml),
      closedList: /<details class="goal-closed"><summary>Done & dropped \\(1\\)<\\/summary>/.test(listHtml),
    }));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch { /* ignore */ }
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  const result = JSON.parse(out.trim().split('\n').pop());
  assert.equal(result.pageStatus, 200);
  assert.equal(result.hasStateAction, true);
  assert.equal(result.hasEditAction, true);
  assert.equal(result.hasConfirm, true);
  assert.equal(result.hasEditDetails, true);
  assert.equal(result.noCsrf, true);
  assert.equal(result.pauseStatus, 303);
  assert.match(result.pauseLoc, /^\/goals\/goal_[A-Za-z0-9_]+\?flash=goal_paused$/);
  assert.equal(result.editStatus, 303);
  assert.match(result.editLoc, /^\/goals\/goal_[A-Za-z0-9_]+\?flash=goal_updated$/);
  assert.equal(result.badStatus, 400);
  assert.equal(result.badErrors, true);
  assert.equal(result.doneStatus, 303);
  assert.match(result.doneLoc, /^\/goals\/goal_[A-Za-z0-9_]+\?flash=goal_done$/);
  assert.equal(result.goalTitle, 'Local edited');
  assert.equal(result.goalOutcome, 'Local edited outcome');
  assert.equal(result.goalTarget, '2027-06-07');
  assert.equal(result.goalOwner, 'designer');
  assert.equal(result.goalNext, 'Local edited next');
  assert.equal(result.goalState, 'done');
  assert.equal(result.flashShown, true);
  assert.equal(result.closedList, true);
});
