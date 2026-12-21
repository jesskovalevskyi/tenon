// Phase 1 auth suite against the Firestore emulator (real Admin SDK) with an injected
// fake OIDC provider. Skips when FIRESTORE_EMULATOR_HOST is not set.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { clearEmulator } from './helpers/firestore-emulator.mjs';
import { SESSION_COOKIE, hashApiKey } from '../lib/auth.mjs';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const skip = emulator ? false : 'FIRESTORE_EMULATOR_HOST not set';

const fake = createFakeOidc();
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'firestore';
// Use a dedicated emulator project namespace so parallel emulator test files
// (which clear their own project) cannot delete this suite's fixtures.
process.env.TENON_FIRESTORE_PROJECT = 'tenon-auth-emulator';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.TENON_ALLOWED_EMAILS = 'alice@example.com';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';

let server;
let store;
let base;
let fakeProviderSet = false;

async function ensureServer() {
  if (server) return;
  const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
  if (!fakeProviderSet) {
    setOidcProviderFactory(async () => fake.provider);
    fakeProviderSet = true;
  }
  const mod = await import('../server.mjs');
  server = mod.server;
  store = mod.store;
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  await clearEmulator(store.db);
  await store.createWorkspace({
    id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com',
    createdBy: 'cli', now: new Date().toISOString(),
  });
  await store.createWorkspace({
    id: 'ws_beta', name: 'Beta', slug: 'beta', ownerEmail: 'alice@example.com',
    createdBy: 'cli', now: new Date().toISOString(),
  });
  await store.createWorkspace({
    id: 'ws_bob', name: 'Bob Co', slug: 'bobco', ownerEmail: 'bob@example.com',
    createdBy: 'cli', now: new Date().toISOString(),
  });
}

async function req(method, pathname, { cookie, headers = {}, form, json } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: parsed,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!raw) return null;
  return raw.split(';')[0];
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email, { sub, name, redirectTo = '/', headers = {} } = {}) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`, { headers });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, { headers });
  return cb;
}

async function seedTaskAndItem(ws, { taskId, itemId, title }) {
  const now = new Date().toISOString();
  await ws.createTask({
    id: taskId,
    fields: {
      title, outcome: 'Outcome', acceptance: 'Acceptance', state: 'scheduled',
      project: null, goal_id: null, owner_agent: null, next_check_at: now,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed',
    },
    actor: 'seed',
    now,
  });
  await ws.createActionItem(taskId, {
    id: itemId,
    headline: `${title} decision`,
    question: 'Which path?',
    context: null,
    options: JSON.stringify([{ key: 'fast', label: 'Fast' }]),
    kind: 'decision',
    recommendation: null,
    needs_by: null,
    if_missed: null,
    amount: null,
    links: '[]',
    dedupeKey: null,
    queue_task_id: null,
    source: 'api',
    actor: 'seed',
    now,
  });
}

after(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
});

test('Firestore auth: allowlist gate, invite claim, chooser, CSRF, keys, isolation', { skip }, async () => {
  await ensureServer();

  // Anonymous hosted behavior.
  const health = await req('GET', '/health');
  assert.deepEqual(health.json, { ok: true });
  const anonApi = await req('GET', '/api/queue');
  assert.equal(anonApi.status, 401);
  assert.equal(anonApi.headers.get('www-authenticate'), 'Bearer');

  // Bob is invited to ws_bob but is not on TENON_ALLOWED_EMAILS: 403 and invite stays pending.
  const bobLogin = await login('bob@example.com', { sub: 'sub_bob' });
  assert.equal(bobLogin.status, 403, bobLogin.text);
  assert.match(bobLogin.text, /Not invited/i);
  const bobInvites = await store.listInvites('ws_bob');
  assert.ok(bobInvites.length === 1 && !bobInvites[0].accepted_at);

  // Alice has two pending invites across workspaces; collection-group lookup claims both.
  const aliceLogin = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice', redirectTo: '/' });
  assert.equal(aliceLogin.status, 303, aliceLogin.text);
  const aliceCookie = cookiePairFrom(aliceLogin);
  assert.ok(aliceCookie);
  const alice = await store.getUserByEmail('alice@example.com');
  assert.ok(alice);
  const memberships = await store.listUserWorkspaces(alice.id);
  assert.equal(memberships.length, 2);
  assert.ok(memberships.every((m) => m.role === 'owner'));
  const acmeInvites = await store.listInvites('ws_acme');
  assert.ok(acmeInvites[0].accepted_at);

  const chooser = await req('GET', '/', { cookie: aliceCookie });
  assert.equal(chooser.status, 200);
  assert.match(chooser.text, /\/w\/acme\//);
  assert.match(chooser.text, /\/w\/beta\//);

  // Seed data in both workspaces.
  await seedTaskAndItem(store.forWorkspace('ws_acme'), { taskId: 'tsk_acme', itemId: 'act_acme', title: 'Acme' });
  await seedTaskAndItem(store.forWorkspace('ws_beta'), { taskId: 'tsk_beta', itemId: 'act_beta', title: 'Beta' });

  // CSRF answer on Acme page.
  const acmePage = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(acmePage.status, 200);
  assert.match(acmePage.text, /\/w\/acme\/ui\/action-items\/act_acme\/answer/);
  const csrf = csrfFrom(acmePage.text);
  const noCsrf = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie, form: { option: 'fast', return: '/w/acme/' },
  });
  assert.equal(noCsrf.status, 403);
  const answered = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie, form: { option: 'fast', return: '/w/acme/', _csrf: csrf },
  });
  assert.equal(answered.status, 303, answered.text);
  const acmeItem = await store.forWorkspace('ws_acme').getActionItemRow('act_acme');
  assert.equal(acmeItem.answered_by, 'alice@example.com');
  await seedTaskAndItem(store.forWorkspace('ws_acme'), { taskId: 'tsk_acme2', itemId: 'act_acme2', title: 'Acme2' });

  // Mint a key for Acme via UI.
  const keysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  const csrfKeys = csrfFrom(keysPage.text);
  const created = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie, form: { label: 'acme-agent', _csrf: csrfKeys },
  });
  assert.equal(created.status, 201, created.text);
  const apiKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(created.text)[0];
  const keys = await store.listApiKeys('ws_acme');
  assert.equal(keys[0].key_hash, hashApiKey(apiKey));
  assert.ok(!JSON.stringify(keys).includes(apiKey));

  // Key is bound to Acme: only Acme's queue, Beta item is invisible.
  const acmeQueue = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(acmeQueue.status, 200, acmeQueue.text);
  assert.ok(acmeQueue.json.items.some((it) => it.task_id === 'tsk_acme2'));
  assert.ok(acmeQueue.json.items.every((it) => it.task_id !== 'tsk_beta'));
  assert.ok(!JSON.stringify(acmeQueue.json).includes('Beta'));

  const mismatch = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${apiKey}`, 'x-tenon-workspace': 'beta' },
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.json.error, 'workspace_mismatch');
  const match = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${apiKey}`, 'x-tenon-workspace': 'acme' },
  });
  assert.equal(match.status, 200);

  // Actor attribution: key label wins.
  const taskRes = await req('POST', '/api/tasks', {
    headers: { authorization: `Bearer ${apiKey}` },
    json: { title: 'Firestore key task', next_check_at: new Date().toISOString(), actor: 'spoof' },
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const events = await req('GET', '/api/events?type=task_created', {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(events.json.events.find((e) => e.task_id === taskRes.json.task.id).actor, 'acme-agent');

  // Revoke stops the key.
  const revoke = await req('POST', `/w/acme/settings/keys/${keys[0].id}/revoke`, {
    cookie: aliceCookie, form: { _csrf: csrfKeys },
  });
  assert.equal(revoke.status, 303);
  const revoked = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(revoked.status, 401);

  // Per-IP login rate limit (trusts first X-Forwarded-For entry in Firestore mode).
  const ipHeaders = { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' };
  let limited = null;
  for (let i = 0; i < 40; i += 1) {
    const res = await req('GET', '/auth/google/start?redirect_to=/', { headers: ipHeaders });
    if (res.status === 429) { limited = res; break; }
  }
  assert.ok(limited, 'expected 429 after repeated login starts');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  // A different first entry is a different bucket.
  const otherIp = await req('GET', '/auth/google/start?redirect_to=/', {
    headers: { 'x-forwarded-for': '198.51.100.8' },
  });
  assert.equal(otherIp.status, 302);
});
