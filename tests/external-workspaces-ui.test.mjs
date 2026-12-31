// Hosted UI: External workspaces card on /w/main/ and the goal_1255969faada header line.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-external-workspaces-ui-'));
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
const realGetExternalWorkspacesMetric = store.getExternalWorkspacesMetric;

after(async () => {
  store.getExternalWorkspacesMetric = realGetExternalWorkspacesMetric;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers: h, redirect: 'manual' });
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
  id: 'ws_main', name: 'Main', slug: 'main', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.createWorkspace({
  id: 'ws_other', name: 'Other', slug: 'other', ownerEmail: 'carol@example.com', createdBy: 'cli', now,
});
const mainWs = store.forWorkspace('ws_main');
await mainWs.createGoal({
  id: 'goal_1255969faada', title: 'Reach 1,000 active users', outcome: 'Grow Tenon usage',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});
await mainWs.createGoal({
  id: 'goal_other', title: 'Another goal', outcome: 'Something else',
  status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
  actor: 'seed', now,
});

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const carolCookie = await login('carol@example.com', { sub: 'sub_carol', name: 'Carol' });

const fresh = {
  count: 3,
  live_workspaces: 4,
  computed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  missing_owner: 0,
  internal_excluded: 2,
};

test('main dashboard shows the card above Active goals with count, progress, subline and disclosure', async () => {
  store.getExternalWorkspacesMetric = async () => fresh;
  const page = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<section class="card external-workspaces-card"[^>]*data-external-metric-state="ok"/);
  assert.match(page.text, /<div class="ext-label" id="ext-ws-title">External workspaces<\/div>/);
  assert.match(page.text, /<div class="ext-number">3 \/ 100<\/div>/);
  assert.match(page.text, /<progress class="ext-progress" value="3" max="100" aria-label="External workspaces toward 100"><\/progress>/);
  assert.match(page.text, /3 unique external owners · 4 live workspaces · updated \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  assert.match(page.text, /<details class="ext-how"><summary>How this is counted<\/summary>/);
  assert.doesNotMatch(page.text, /ext-stale-amber">|ext-stale-red">/);
  const cardAt = page.text.indexOf('id="external-workspaces-card"');
  const goalsAt = page.text.indexOf('<h2>Active goals');
  assert.ok(cardAt > -1 && goalsAt > cardAt, 'card must render above Active goals');
});

test('goal_1255969faada header shows the same line and number directly under the title', async () => {
  store.getExternalWorkspacesMetric = async () => fresh;
  const page = await req('GET', '/w/main/goals/goal_1255969faada', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const h1At = page.text.indexOf('<h1>Reach 1,000 active users</h1>');
  const lineAt = page.text.indexOf('class="external-goal-line"');
  const subAt = page.text.indexOf('<div class="sub">Goal goal_1255969faada');
  assert.ok(h1At > -1 && lineAt > h1At && subAt > lineAt, 'line must sit under the title and above the goal subline');
  assert.match(page.text, /<div class="external-goal-line" data-external-metric-state="ok">External workspaces: <strong>3 \/ 100<\/strong>/);

  const otherGoal = await req('GET', '/w/main/goals/goal_other', { cookie: aliceCookie });
  assert.equal(otherGoal.status, 200, otherGoal.text);
  assert.doesNotMatch(otherGoal.text, /class="external-goal-line"/);
});

test('card and goal line are not shown in other workspaces, public pages or to anonymous visitors', async () => {
  store.getExternalWorkspacesMetric = async () => fresh;
  const other = await req('GET', '/w/other/', { cookie: carolCookie });
  assert.equal(other.status, 200, other.text);
  assert.doesNotMatch(other.text, /id="external-workspaces-card"|External workspaces:/);

  const landing = await req('GET', '/');
  assert.equal(landing.status, 200, landing.text);
  assert.doesNotMatch(landing.text, /id="external-workspaces-card"|External workspaces:/);

  const privacy = await req('GET', '/privacy');
  assert.equal(privacy.status, 200, privacy.text);
  assert.doesNotMatch(privacy.text, /id="external-workspaces-card"|External workspaces:/);

  const anon = await req('GET', '/w/main/');
  assert.equal(anon.status, 303);
  assert.match(anon.location, /^\/login\?redirect_to=/);
  assert.doesNotMatch(anon.text, /id="external-workspaces-card"/);
});

test('stale states: amber after 2 hours, red after 24 hours', async () => {
  store.getExternalWorkspacesMetric = async () => ({
    ...fresh,
    computed_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  });
  const amber = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(amber.status, 200, amber.text);
  assert.match(amber.text, /ext-stale-amber">stale<\/span>/);
  assert.doesNotMatch(amber.text, /ext-stale-red">stale/);

  store.getExternalWorkspacesMetric = async () => ({
    ...fresh,
    computed_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
  });
  const red = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(red.status, 200, red.text);
  assert.match(red.text, /ext-stale-red">stale<\/span>/);

  const goalRed = await req('GET', '/w/main/goals/goal_1255969faada', { cookie: aliceCookie });
  assert.equal(goalRed.status, 200, goalRed.text);
  assert.match(goalRed.text, /ext-stale-red">stale<\/span>/);
});

test('loading, empty and error states render explicitly', async () => {
  store.getExternalWorkspacesMetric = async () => undefined;
  const loading = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(loading.status, 200, loading.text);
  assert.match(loading.text, /data-external-metric-state="loading"/);
  assert.match(loading.text, /aria-busy="true">Loading…<\/div>/);

  store.getExternalWorkspacesMetric = async () => null;
  const empty = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(empty.status, 200, empty.text);
  assert.match(empty.text, /data-external-metric-state="empty"/);
  assert.match(empty.text, /<div class="ext-number">Not counted yet<\/div>/);

  store.getExternalWorkspacesMetric = async () => { throw new Error('boom'); };
  const error = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(error.status, 200, error.text);
  assert.match(error.text, /data-external-metric-state="error"/);
  assert.match(error.text, /Couldn't load the count\. Reload to try again\./);

  const goalError = await req('GET', '/w/main/goals/goal_1255969faada', { cookie: aliceCookie });
  assert.equal(goalError.status, 200, goalError.text);
  assert.match(goalError.text, /External workspaces: <strong>— \/ 100<\/strong>/);
});

test('real store accessor feeds the card end-to-end with the backend metric shape', async () => {
  store.getExternalWorkspacesMetric = realGetExternalWorkspacesMetric;
  assert.equal(typeof realGetExternalWorkspacesMetric, 'function', 'backend accessor must exist on the store');
  await store.createWorkspace({
    id: 'ws_ext_ui', name: 'External UI', slug: 'external-ui', ownerUserId: 'usr_ext_ui',
    createdBy: 'cli', now: new Date().toISOString(),
  });
  const metric = await store.getExternalWorkspacesMetric();
  assert.equal(typeof metric.count, 'number');
  assert.equal(typeof metric.live_workspaces, 'number');
  assert.ok(metric.computed_at, 'computed_at must be present');
  // alice owns ws_main and carol owns ws_other via accepted owner invites; usr_ext_ui owns ws_ext_ui.
  assert.equal(metric.count, 3, 'three external owners across the fixture');
  assert.equal(metric.live_workspaces, 3);

  const page = await req('GET', '/w/main/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, new RegExp(`<div class="ext-number">${metric.count} / 100</div>`));
  assert.match(page.text, new RegExp(`${metric.count} unique external owners · ${metric.live_workspaces} live workspaces · updated \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC`));

  const goal = await req('GET', '/w/main/goals/goal_1255969faada', { cookie: aliceCookie });
  assert.equal(goal.status, 200, goal.text);
  assert.match(goal.text, new RegExp(`External workspaces: <strong>${metric.count} / 100</strong>`));
});
