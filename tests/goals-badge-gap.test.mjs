// Goals list badge gap: priority and state badges share one right-aligned group
// with a fixed 6px gap on goal cards, task rows, and goal progress cards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goals-badge-gap-'));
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

async function req(method, pathname, { cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers: h, redirect: 'manual' });
  return {
    status: res.status,
    headers: res.headers,
    text: await res.text(),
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
  id: 'ws_badge', name: 'Badge Co', slug: 'badge', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
const ws = store.forWorkspace('ws_badge');

const miscGoal = (await ws.listGoals()).find((g) => g.is_misc);
assert.ok(miscGoal, 'workspace seeds a Misc goal');

await ws.createTask({
  id: 'tsk_badge_row',
  fields: {
    title: 'Badge task row',
    outcome: null,
    acceptance: null,
    state: 'scheduled',
    project: null,
    goal_id: miscGoal.id,
    parent_id: null,
    owner_agent: 'agent',
    priority: 'high',
    next_check_at: '2027-01-05T00:00:00.000Z',
    condition: null,
    timeout_at: null,
    needs_by: null,
    links: '[]',
    last_checked_at: null,
    created_by: 'seed',
  },
  actor: 'seed',
  now,
});

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });

test('badge group has fixed gap and right alignment in CSS', async () => {
  const page = await req('GET', '/w/badge/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /\.badge-group \{ display: inline-flex; align-items: center; gap: 6px; margin-left: auto; flex-shrink: 0; \}/);
});

test('goal card wraps priority and state badges in one group after the One-off note', async () => {
  const page = await req('GET', '/w/badge/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const start = page.text.indexOf(`id="goal-${miscGoal.id}"`);
  assert.ok(start >= 0, 'goal card present');
  const card = page.text.slice(start, page.text.indexOf('<div class="meta">', start));
  const priorityLabel = { high: 'High', medium: 'Medium', low: 'Low' }[miscGoal.priority] || 'Medium';
  assert.match(
    card,
    new RegExp(`<div class="row">\\s*<a class="goal-title"[^>]*>${miscGoal.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</a>\\s*<span class="goal-note">One-off</span>\\s*<span class="badge-group"><span class="badge priority-badge priority-${miscGoal.priority}" data-priority="${miscGoal.priority}">${priorityLabel}</span><span class="badge state-active">active</span></span>\\s*</div>`),
  );
});

test('task row on the goals page wraps both badges in the group', async () => {
  const page = await req('GET', '/w/badge/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const start = page.text.indexOf('id="task-tsk_badge_row"');
  assert.ok(start >= 0, 'task row present');
  const row = page.text.slice(start, page.text.indexOf('<div class="meta">', start));
  assert.match(
    row,
    /<div class="row"><span class="title">Badge task row<\/span><span class="badge-group"><span class="badge priority-badge priority-high" data-priority="high">High<\/span><span class="badge state-scheduled">scheduled<\/span><\/span><\/div>/,
  );
});

test('progress card on the goal detail page wraps both badges in the group', async () => {
  const page = await req('GET', `/w/badge/goals/${miscGoal.id}`, { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const start = page.text.indexOf('id="progress-task-tsk_badge_row"');
  assert.ok(start >= 0, 'progress card present');
  const row = page.text.slice(start, page.text.indexOf('<div class="meta">', start));
  assert.match(
    row,
    /<div class="row"><span class="title">Badge task row<\/span><span class="badge-group"><span class="badge priority-badge priority-high" data-priority="high">High<\/span><span class="badge state-scheduled">scheduled<\/span><\/span><\/div>/,
  );
});
