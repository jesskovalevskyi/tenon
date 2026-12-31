// Hosted UI: New goal form (create a goal from the goals page), plus a local-mode smoke test.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-new-form-'));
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
  id: 'ws_new', name: 'New Goal Co', slug: 'newgoal', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.createWorkspace({
  id: 'ws_new_other', name: 'Other', slug: 'newgoalother', ownerEmail: 'carol@example.com', createdBy: 'cli', now,
});
await store.createWorkspace({
  id: 'ws_new_empty', name: 'Empty Co', slug: 'newgoalempty', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.forWorkspace('ws_new_empty').createGoal({
  id: 'goal_closed', title: 'Closed goal', outcome: 'Already done', status_note: null, next_steps: null,
  context_ref: null, state: 'done', owner_agent: 'agent', target_date: null, actor: 'seed', now,
});
// Close the pre-created Misc goal too so the active-goals list is truly empty.
await store.forWorkspace('ws_new_empty').patchGoal('goal_misc_ws_new_empty', {
  set: { state: 'done' }, stateChange: { from: 'active', to: 'done' }, actor: 'seed', now,
});
await store.createInvite('ws_new', {
  id: 'inv_bob_new', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
});

const generated = generateApiKey();
await store.createApiKey({
  id: 'key_new', workspaceId: 'ws_new', keyHash: generated.keyHash, prefix: generated.prefix,
  label: 'test-agent', createdBy: 'alice@example.com', now,
});
const apiAuth = { authorization: `Bearer ${generated.key}` };

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const carolCookie = await login('carol@example.com', { sub: 'sub_carol', name: 'Carol' });

async function goalsViaApi() {
  const res = await req('GET', '/api/goals', { headers: apiAuth });
  assert.equal(res.status, 200, res.text);
  return JSON.parse(res.text).goals.filter((g) => !g.is_misc);
}

test('goals page has a visible New goal link and an empty state that offers it', async () => {
  const page = await req('GET', '/w/newgoal/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<div class="goals-head">/);
  assert.match(page.text, /<a class="btn primary" href="\/w\/newgoal\/goals\/new">New goal<\/a>/);

  const empty = await req('GET', '/w/newgoalempty/', { cookie: aliceCookie });
  assert.equal(empty.status, 200, empty.text);
  assert.match(empty.text, /<a class="btn primary" href="\/w\/newgoalempty\/goals\/new">New goal<\/a>/);
  assert.match(empty.text, /No goals yet\. Your agent creates them, or <a href="\/w\/newgoalempty\/goals\/new">create a new goal<\/a>\./);
});

test('GET /w/:slug/goals/new renders the five-field form with CSRF', async () => {
  const page = await req('GET', '/w/newgoal/goals/new', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<title>New goal — Tenon<\/title>/);
  assert.match(page.text, /<form method="post" action="\/w\/newgoal\/goals\/new" class="add-task-form">/);
  assert.match(page.text, /name="_csrf" value="[^"]+"/);
  assert.match(page.text, /<input type="text" id="goal-title" name="title" required maxlength="300"/);
  assert.match(page.text, /<textarea id="goal-outcome" name="outcome" required maxlength="4000"/);
  assert.match(page.text, /<input type="date" id="goal-target_date" name="target_date"/);
  assert.match(page.text, /<input type="text" id="goal-owner_agent" name="owner_agent" maxlength="300" placeholder="developer"/);
  assert.match(page.text, /<textarea id="goal-next_steps" name="next_steps" maxlength="240"/);
  assert.match(page.text, /240 characters max/);
  assert.match(page.text, />Create goal<\/button>/);
  assert.match(page.text, /<a class="btn" href="\/w\/newgoal\/">Cancel<\/a>/);
});

test('auth: anonymous is redirected, non-member gets 404, bad CSRF and cross-origin are 403', async () => {
  const anon = await req('GET', '/w/newgoal/goals/new');
  assert.equal(anon.status, 303, anon.text);
  assert.match(anon.location, /^\/login\?redirect_to=/);

  const anonPost = await req('POST', '/w/newgoal/goals/new', { form: { title: 'x', outcome: 'y' } });
  assert.equal(anonPost.status, 401, anonPost.text);

  const outsider = await req('GET', '/w/newgoal/goals/new', { cookie: carolCookie });
  assert.equal(outsider.status, 404);

  const form = await req('GET', '/w/newgoal/goals/new', { cookie: aliceCookie });
  const csrf = csrfFrom(form.text);

  const noCsrf = await req('POST', '/w/newgoal/goals/new', {
    cookie: aliceCookie,
    form: { title: 'No CSRF', outcome: 'Should fail' },
  });
  assert.equal(noCsrf.status, 403);

  const wrongCsrf = await req('POST', '/w/newgoal/goals/new', {
    cookie: aliceCookie,
    form: { _csrf: 'not-the-token', title: 'Wrong CSRF', outcome: 'Should fail' },
  });
  assert.equal(wrongCsrf.status, 403);

  const crossOrigin = await req('POST', '/w/newgoal/goals/new', {
    cookie: aliceCookie,
    headers: { origin: 'https://evil.example' },
    form: { _csrf: csrf, title: 'Cross origin', outcome: 'Should fail' },
  });
  assert.equal(crossOrigin.status, 403);
});

test('validation errors are inline, values preserved, aria-invalid set, no goal created', async () => {
  const form = await req('GET', '/w/newgoal/goals/new', { cookie: aliceCookie });
  const csrf = csrfFrom(form.text);
  const longNextSteps = 'n'.repeat(241);
  const bad = await req('POST', '/w/newgoal/goals/new', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf,
      title: '   ',
      outcome: '',
      target_date: '2026-13-99',
      owner_agent: 'developer',
      next_steps: longNextSteps,
    },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /<div class="form-error-summary" role="alert">/);
  assert.match(bad.text, />Title is required<\/a>/);
  assert.match(bad.text, />Outcome is required<\/a>/);
  assert.match(bad.text, />Enter a date as YYYY-MM-DD<\/a>/);
  assert.match(bad.text, />Next steps must be 240 characters or fewer<\/a>/);
  assert.match(bad.text, /id="goal-title-error">Title is required<\/span>/);
  assert.match(bad.text, /id="goal-outcome-error">Outcome is required<\/span>/);
  assert.match(bad.text, /id="goal-target_date-error">Enter a date as YYYY-MM-DD<\/span>/);
  assert.match(bad.text, /id="goal-next_steps-error">Next steps must be 240 characters or fewer<\/span>/);
  assert.match(bad.text, /id="goal-title"[^>]*aria-invalid="true"[^>]*aria-describedby="goal-title-error"/);
  assert.match(bad.text, /id="goal-outcome"[^>]*aria-invalid="true"[^>]*aria-describedby="goal-outcome-error"/);
  assert.match(bad.text, /id="goal-target_date"[^>]*aria-invalid="true"[^>]*aria-describedby="goal-target_date-error"/);
  assert.match(bad.text, /value="developer"/);
  assert.match(bad.text, new RegExp(`value="2026-13-99"`));
  assert.match(bad.text, new RegExp(longNextSteps));
  assert.equal((await goalsViaApi()).length, 0);
});

test('valid POST creates the goal, redirects 303, and shows it in the page, list and /api/goals', async () => {
  const form = await req('GET', '/w/newgoal/goals/new', { cookie: aliceCookie });
  const csrf = csrfFrom(form.text);
  const created = await req('POST', '/w/newgoal/goals/new', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf,
      title: 'Ship the New goal form',
      outcome: 'Users can create goals from the Tenon UI',
      target_date: '2026-12-31',
      owner_agent: 'developer',
      next_steps: 'Run the form tests',
    },
  });
  assert.equal(created.status, 303, created.text);
  const m = /^\/w\/newgoal\/goals\/(goal_[A-Za-z0-9]+)\?flash=goal_created$/.exec(created.location || '');
  assert.ok(m, `unexpected redirect: ${created.location}`);
  const goalId = m[1];

  const goalPage = await req('GET', `/w/newgoal/goals/${goalId}?flash=goal_created`, { cookie: aliceCookie });
  assert.equal(goalPage.status, 200, goalPage.text);
  assert.match(goalPage.text, /Ship the New goal form/);
  assert.match(goalPage.text, /Users can create goals from the Tenon UI/);
  assert.match(goalPage.text, /Goal created/);
  assert.match(goalPage.text, /Target date: 2026-12-31/);
  assert.match(goalPage.text, /Agent: developer(?:<\/span>)?/);
  assert.match(goalPage.text, /Run the form tests/);

  const list = await req('GET', '/w/newgoal/', { cookie: aliceCookie });
  assert.equal(list.status, 200, list.text);
  assert.match(list.text, /Ship the New goal form/);
  assert.match(list.text, new RegExp(`href="/w/newgoal/goals/${goalId}"`));

  const goals = await goalsViaApi();
  const goal = goals.find((g) => g.id === goalId);
  assert.ok(goal, 'goal should be returned by /api/goals');
  assert.equal(goal.title, 'Ship the New goal form');
  assert.equal(goal.outcome, 'Users can create goals from the Tenon UI');
  assert.equal(goal.target_date, '2026-12-31');
  assert.equal(goal.owner_agent, 'developer');
  assert.equal(goal.next_steps, 'Run the form tests');
});

test('local mode (auth off): GET/POST /goals/new work without CSRF', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const serverPath = path.join(repoRoot, 'server.mjs');
  const childDb = path.join(tmpDir, 'local.sqlite');
  const env = { ...process.env, TASKS_DB: childDb, PORT: '0', HOST: '127.0.0.1', TENON_DEV_INSECURE: '1' };
  for (const key of [
    'TENON_AUTH', 'TENON_GOOGLE_CLIENT_ID', 'TENON_GOOGLE_CLIENT_SECRET',
    'TENON_SESSION_SECRET', 'TENON_PUBLIC_URL', 'TENON_STORE', 'TENON_SURFACE', 'K_SERVICE', 'NODE_ENV',
  ]) delete env[key];

  const script = `
    import { once } from 'node:events';
    const { server, db } = await import(${JSON.stringify(pathToFileURL(serverPath).href)});
    if (!server.listening) await once(server, 'listening');
    const base = \`http://127.0.0.1:\${server.address().port}\`;
    const get = await fetch(base + '/goals/new');
    const getHtml = await get.text();
    const post = await fetch(base + '/goals/new', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        title: 'Local form goal', outcome: 'Created with auth off',
        target_date: '2026-12-30', owner_agent: 'developer', next_steps: 'Check it',
      }).toString(),
      redirect: 'manual',
    });
    const loc = post.headers.get('location') || '';
    const goalPage = await fetch(base + loc.replace(/\\?.*$/, ''));
    const goalHtml = await goalPage.text();
    const list = await fetch(base + '/');
    const listHtml = await list.text();
    const bad = await fetch(base + '/goals/new', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title: '', outcome: '' }).toString(),
      redirect: 'manual',
    });
    const badHtml = await bad.text();
    console.log(JSON.stringify({
      getStatus: get.status,
      hasForm: /<form method="post" action="\\/goals\\/new"/.test(getHtml),
      hasNoCsrf: !/name="_csrf"/.test(getHtml),
      postStatus: post.status,
      loc,
      goalStatus: goalPage.status,
      goalHasTitle: /Local form goal/.test(goalHtml),
      listHasTitle: /Local form goal/.test(listHtml),
      badStatus: bad.status,
      badHasErrors: /Title is required/.test(badHtml) && /Outcome is required/.test(badHtml),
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
  assert.equal(result.getStatus, 200);
  assert.equal(result.hasForm, true);
  assert.equal(result.hasNoCsrf, true);
  assert.equal(result.postStatus, 303);
  assert.match(result.loc, /^\/goals\/goal_[A-Za-z0-9]+\?flash=goal_created$/);
  assert.equal(result.goalStatus, 200);
  assert.equal(result.goalHasTitle, true);
  assert.equal(result.listHasTitle, true);
  assert.equal(result.badStatus, 400);
  assert.equal(result.badHasErrors, true);
});
