// Phase 1 auth suite against the Firestore emulator (real Admin SDK) with an injected
// fake OIDC provider. Skips when FIRESTORE_EMULATOR_HOST is not set.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { clearEmulator } from './helpers/firestore-emulator.mjs';
import {
  SESSION_COOKIE,
  OIDC_COOKIE,
  hashApiKey,
  hashSessionId,
  buildSessionCookieValue,
  generateApiKey,
} from '../lib/auth.mjs';
import { sha256Hex } from '../lib/core.mjs';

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
process.env.TENON_ALLOWED_EMAILS = 'alice@example.com,pending@example.com,newbie@example.com,collide@example.com';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';

let server;
let store;
let base;
let fakeProviderSet = false;
let aliceCookie = null;
let aliceUser = null;
let acmeKey = null;
let betaKey = null;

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

function assertSecurityHeaders(res, label) {
  assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/, `${label}: HSTS`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/, `${label}: CSP default-src`);
  assert.match(csp, /frame-ancestors 'none'/, `${label}: CSP frame-ancestors`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff`);
  assert.equal(res.headers.get('referrer-policy'), 'same-origin', `${label}: Referrer-Policy`);
}

async function login(email, { sub, name, redirectTo = '/', headers = {} } = {}) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`, { headers });
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  const oidcCookie = rawOidc.split(';')[0];
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { ...headers, cookie: oidcCookie },
  });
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
  assertSecurityHeaders(health, '/health');
  const anonApi = await req('GET', '/api/queue');
  assert.equal(anonApi.status, 401);
  assert.equal(anonApi.headers.get('www-authenticate'), 'Bearer');
  assertSecurityHeaders(anonApi, '/api/queue 401');
  const loginPage = await req('GET', '/login');
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.text, /Open your workspace and your queue\./);
  assert.doesNotMatch(loginPage.text, /invite-only/i);
  assertSecurityHeaders(loginPage, '/login');

  // Bob is invited to ws_bob but is not on TENON_ALLOWED_EMAILS: 403 and invite stays pending.
  const bobLogin = await login('bob@example.com', { sub: 'sub_bob' });
  assert.equal(bobLogin.status, 403, bobLogin.text);
  assert.match(bobLogin.text, /Not invited/i);
  const bobInvites = await store.listInvites('ws_bob');
  assert.ok(bobInvites.length === 1 && !bobInvites[0].accepted_at);

  // Alice has two pending invites across workspaces; collection-group lookup claims both.
  const aliceLogin = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice', redirectTo: '/' });
  assert.equal(aliceLogin.status, 303, aliceLogin.text);
  aliceCookie = cookiePairFrom(aliceLogin);
  assert.ok(aliceCookie);
  const alice = await store.getUserByEmail('alice@example.com');
  assert.ok(alice);
  aliceUser = alice;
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

  // CSRF answer on the Decisions tab.
  const acmePage = await req('GET', '/w/acme/decisions', { cookie: aliceCookie });
  assert.equal(acmePage.status, 200);
  assert.match(acmePage.text, /\/w\/acme\/ui\/action-items\/act_acme\/answer/);
  const csrf = csrfFrom(acmePage.text);
  const noCsrf = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie, form: { option: 'fast', return: '/w/acme/decisions' },
  });
  assert.equal(noCsrf.status, 403);
  const answerForm = { option: 'fast', return: '/w/acme/decisions', _csrf: csrf };
  const crossOrigin = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie, headers: { origin: 'https://evil.example' }, form: answerForm,
  });
  assert.equal(crossOrigin.status, 403);
  const crossSite = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie, headers: { 'sec-fetch-site': 'cross-site' }, form: answerForm,
  });
  assert.equal(crossSite.status, 403);
  const nullNoFetchSite = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie, headers: { origin: 'null' }, form: answerForm,
  });
  assert.equal(nullNoFetchSite.status, 403);
  const answered = await req('POST', '/w/acme/ui/action-items/act_acme/answer', {
    cookie: aliceCookie,
    headers: { origin: 'null', 'sec-fetch-site': 'same-origin' },
    form: answerForm,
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

  // Actor attribution: stable key identity wins; label is metadata.
  const taskRes = await req('POST', '/api/tasks', {
    headers: { authorization: `Bearer ${apiKey}` },
    json: { title: 'Firestore key task', next_check_at: new Date().toISOString(), actor: 'spoof' },
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const events = await req('GET', '/api/events?type=task_created', {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(events.json.events.find((e) => e.task_id === taskRes.json.task.id).actor, `key:${keys[0].prefix}`);

  // Revoke stops the key.
  const revoke = await req('POST', `/w/acme/settings/keys/${keys[0].id}/revoke`, {
    cookie: aliceCookie, form: { _csrf: csrfKeys },
  });
  assert.equal(revoke.status, 303);
  const revoked = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(revoked.status, 401);

  // Per-IP login rate limit trusts the rightmost X-Forwarded-For entry (Cloud Run appends
  // the real client IP); spoofed leading entries must not create new buckets.
  const ipHeaders = { 'x-forwarded-for': '198.51.100.7, 203.0.113.9' };
  let limited = null;
  for (let i = 0; i < 40; i += 1) {
    const res = await req('GET', '/auth/google/start?redirect_to=/', { headers: ipHeaders });
    if (res.status === 429) { limited = res; break; }
  }
  assert.ok(limited, 'expected 429 after repeated login starts');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  // A different spoofed leading entry with the same real client IP stays limited.
  const sameRealIp = await req('GET', '/auth/google/start?redirect_to=/', {
    headers: { 'x-forwarded-for': '198.51.100.8, 203.0.113.9' },
  });
  assert.equal(sameRealIp.status, 429);
  // A different real client IP is a different bucket.
  const otherIp = await req('GET', '/auth/google/start?redirect_to=/', {
    headers: { 'x-forwarded-for': '198.51.100.7, 203.0.113.10' },
  });
  assert.equal(otherIp.status, 302);

  // Sensitive actions were written to the append-only audit collection.
  const audit = await store.listAuditEvents(null, { limit: 500 });
  const actions = new Set(audit.map((e) => e.action));
  for (const expected of ['auth.login', 'auth.login_denied', 'invite.claim', 'key.create', 'key.revoke']) {
    assert.ok(actions.has(expected), `missing Firestore audit action ${expected}`);
  }
  const denied = audit.find((e) => e.action === 'auth.login_denied');
  assert.ok(denied);
  assert.ok(!JSON.stringify(denied).includes('bob@example.com'));
});

test('Firestore auth: open signup creates a personal workspace, owner membership, slug suffix', { skip }, async () => {
  await ensureServer();
  const now = new Date().toISOString();
  await store.createWorkspace({
    id: 'ws_collide', name: 'Collide Existing', slug: 'collide', createdBy: 'cli', now,
  });

  const newbieRes = await login('newbie@example.com', { sub: 'sub_newbie', name: 'New Bie' });
  assert.equal(newbieRes.status, 303, newbieRes.text);
  assert.equal(newbieRes.location, '/w/newbie/');
  const newbieCookie = cookiePairFrom(newbieRes);
  assert.ok(newbieCookie);

  const newbie = await store.getUserByEmail('newbie@example.com');
  assert.ok(newbie);
  const memberships = await store.listUserWorkspaces(newbie.id);
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0].role, 'owner');
  assert.equal(memberships[0].workspace.slug, 'newbie');
  assert.equal(memberships[0].workspace.name, 'New Bie');
  const page = await req('GET', '/w/newbie/', { cookie: newbieCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /Goals/);
  const audit = await store.listAuditEvents(null, { limit: 500 });
  const created = audit.find((e) => e.action === 'workspace.create'
    && e.workspace_id === memberships[0].workspace_id);
  assert.ok(created, 'workspace creation is audited in Firestore');
  assert.equal(created.metadata.via, 'google_signup');
  assert.equal(created.metadata.slug, 'newbie');

  const collideRes = await login('collide@example.com', { sub: 'sub_collide', name: 'Collide New' });
  assert.equal(collideRes.status, 303, collideRes.text);
  assert.equal(collideRes.location, '/w/collide-2/');
  const collide = await store.getUserByEmail('collide@example.com');
  const collideMemberships = await store.listUserWorkspaces(collide.id);
  assert.equal(collideMemberships.length, 1);
  assert.equal(collideMemberships[0].workspace.slug, 'collide-2');
  assert.equal(collideMemberships[0].role, 'owner');
});

test('Firestore auth: OIDC callback requires the browser binding cookie', { skip }, async () => {
  await ensureServer();
  const claims = { sub: 'sub_alice', email: 'alice@example.com', email_verified: true, name: 'Alice' };
  const start = await req('GET', '/auth/google/start?redirect_to=/');
  assert.equal(start.status, 302, start.text);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc);
  assert.match(rawOidc, /HttpOnly/);
  assert.match(rawOidc, /Secure/);
  assert.match(rawOidc, /SameSite=Lax/);
  const state = stateFromAuthUrl(start.location);
  fake.setClaimsForState(state, claims);
  const noCookie = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`);
  assert.equal(noCookie.status, 400, noCookie.text);
  assert.equal(cookiePairFrom(noCookie), null);

  const start2 = await req('GET', '/auth/google/start?redirect_to=/');
  const state2 = stateFromAuthUrl(start2.location);
  const oidc2 = start2.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`)).split(';')[0];
  fake.setClaimsForState(state2, claims);
  const ok = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state2)}`, {
    cookie: oidc2,
  });
  assert.equal(ok.status, 303, ok.text);
  assert.ok(cookiePairFrom(ok));
  assert.ok(ok.setCookies.some((c) => c.startsWith(`${OIDC_COOKIE}=;`) && /Max-Age=0/.test(c)));
});

test('Firestore auth: expired invites are not pending/claimable and can be pruned', { skip }, async () => {
  await ensureServer();
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const alice = await store.getUserByEmail('alice@example.com');
  await store.createWorkspace({
    id: 'ws_exp', name: 'Exp', slug: 'exp', ownerUserId: alice.id, createdBy: 'cli', now,
  });
  await store.createInvite('ws_exp', {
    id: 'inv_old_late', email: 'late@example.com', role: 'member', invitedBy: 'alice@example.com', now: old,
  });
  const oldInvite = (await store.listInvites('ws_exp')).find((i) => i.id === 'inv_old_late');
  assert.ok(oldInvite.expires_at);
  assert.equal((await store.listPendingInvitesByEmail('late@example.com', { now })).length, 0);
  await assert.rejects(
    async () => store.claimInvite('ws_exp', 'inv_old_late', { userId: alice.id, email: 'late@example.com', now }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'invite_expired');
      return true;
    }
  );
  const pruned = await store.pruneExpiredInvites({ now });
  assert.ok(pruned.expired >= 1);
  const expired = (await store.listInvites('ws_exp')).find((i) => i.id === 'inv_old_late');
  assert.ok(expired.expired_at);
  const fresh = await store.createInvite('ws_exp', {
    id: 'inv_new_late', email: 'late@example.com', role: 'member', invitedBy: 'alice@example.com', now,
  });
  assert.ok(fresh.expires_at);
});

test('Firestore auth: anonymous unknown slug, expired-session POST, logout revocation', { skip }, async () => {
  await ensureServer();

  // Anonymous callers cannot distinguish an existing slug from a nonexistent one.
  const anonKnown = await req('GET', '/w/acme/');
  const anonUnknown = await req('GET', '/w/nosuch/');
  assert.equal(anonKnown.status, 303);
  assert.equal(anonUnknown.status, 303);
  assert.match(anonKnown.location, /^\/login\?redirect_to=/);
  assert.match(anonUnknown.location, /^\/login\?redirect_to=/);
  const anonPost = await req('POST', '/w/nosuch/ui/action-items/x/answer', {
    form: { option: 'fast' },
  });
  assert.equal(anonPost.status, 401);
  assert.match(anonPost.text, /Session expired/i);

  // Expired session POST returns the 401 session-expired page.
  const secret = process.env.TENON_SESSION_SECRET;
  const expiredId = 'emulator-expired-session';
  await store.createSession({
    idHash: hashSessionId(expiredId),
    userId: aliceUser.id,
    csrfToken: 'csrf-expired',
    createdAt: new Date(Date.now() - 7200_000).toISOString(),
    expiresAt: new Date(Date.now() - 3600_000).toISOString(),
  });
  const expiredCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(expiredId, secret)}`;
  const expiredPost = await req('POST', '/w/acme/ui/action-items/act_acme2/answer', {
    cookie: expiredCookie,
    form: { option: 'fast', return: '/w/acme/', _csrf: 'csrf-expired' },
  });
  assert.equal(expiredPost.status, 401);
  assert.match(expiredPost.text, /Session expired/i);

  // Logout revokes the session and clears the cookie.
  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const logout = await req('POST', '/logout', { cookie: aliceCookie, form: { _csrf: csrf } });
  assert.equal(logout.status, 303);
  assert.equal(logout.location, '/login');
  const cleared = logout.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(cleared);
  assert.match(cleared, /Max-Age=0/);
  const afterLogout = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(afterLogout.status, 303);
  assert.match(afterLogout.location, /^\/login/);

  const relogin = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
  assert.equal(relogin.status, 303, relogin.text);
  aliceCookie = cookiePairFrom(relogin);
  assert.ok(aliceCookie);
});

test('Firestore auth: hosted export includes account, membership, invites created, and workspace content', { skip }, async () => {
  await ensureServer();
  const now = new Date().toISOString();

  await seedTaskAndItem(store.forWorkspace('ws_acme'), {
    taskId: 'tsk_fs_export_acme', itemId: 'act_fs_export_acme', title: 'Acme FS export task',
  });
  await seedTaskAndItem(store.forWorkspace('ws_beta'), {
    taskId: 'tsk_fs_export_beta', itemId: 'act_fs_export_beta', title: 'Beta FS secret task',
  });

  const invitesPage = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(invitesPage.status, 200, invitesPage.text);
  const csrf = csrfFrom(invitesPage.text);
  const created = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'fs-export-invitee@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(created.status, 303, created.text);
  await store.createInvite('ws_acme', {
    id: 'inv_fs_export_by_id', email: 'fs-export-by-id@example.com', role: 'member',
    invitedBy: aliceUser.id, now,
  });
  await store.createInvite('ws_acme', {
    id: 'inv_fs_export_other', email: 'fs-other-invitee@example.com', role: 'member',
    invitedBy: 'someone-else@example.com', now,
  });
  await store.createInvite('ws_beta', {
    id: 'inv_fs_export_beta', email: 'fs-beta-invitee@example.com', role: 'member',
    invitedBy: 'alice@example.com', now,
  });

  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /href="\/w\/acme\/export"/);

  const exp = await req('GET', '/w/acme/export', { cookie: aliceCookie });
  assert.equal(exp.status, 200, exp.text);
  assert.match(exp.headers.get('content-type'), /application\/json/);
  assert.match(exp.headers.get('content-disposition') || '', /attachment; filename="tenon-export-acme\.json"/);
  assert.equal(exp.headers.get('cache-control'), 'no-store');
  assert.equal(exp.json.workspace.id, 'ws_acme');
  assert.equal(exp.json.workspace.name, 'Acme');
  assert.equal(exp.json.workspace.slug, 'acme');
  assert.equal(exp.json.account.id, aliceUser.id);
  assert.equal(exp.json.account.email, 'alice@example.com');
  assert.equal(exp.json.account.name, 'Alice');
  assert.equal(exp.json.membership.workspace_id, 'ws_acme');
  assert.equal(exp.json.membership.user_id, aliceUser.id);
  assert.equal(exp.json.membership.role, 'owner');

  const inviteEmails = exp.json.invites_created.map((i) => i.email).sort();
  assert.deepEqual(inviteEmails, ['fs-export-by-id@example.com', 'fs-export-invitee@example.com']);

  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_fs_export_acme'));
  assert.ok(exp.json.action_items.some((it) => it.id === 'act_fs_export_acme'));
  assert.ok(exp.json.tasks.every((t) => t.id !== 'tsk_fs_export_beta'));
  assert.ok(exp.json.action_items.every((it) => it.id !== 'act_fs_export_beta'));
  assert.ok(Array.isArray(exp.json.goals) && Array.isArray(exp.json.goal_events));
  assert.ok(Array.isArray(exp.json.task_events) && Array.isArray(exp.json.heartbeats));

  const raw = JSON.stringify(exp.json);
  assert.doesNotMatch(raw, /key_hash|csrf_token/);
  assert.doesNotMatch(raw, /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/, 'full API key must never be exported');
  assert.ok(!raw.includes('sub_alice'));
  assert.ok(!raw.includes('Beta FS secret task'));
  assert.ok(!raw.includes('fs-beta-invitee@example.com'));
  assert.ok(!raw.includes('fs-other-invitee@example.com'));

  const nonmember = await store.upsertUser({
    googleSub: 'sub_fs_export_nonmember', email: 'fs-export-nonmember@example.com', name: 'Nonmember', now,
  });
  const nmSessionId = 'emulator-export-nonmember-session';
  await store.createSession({
    idHash: hashSessionId(nmSessionId),
    userId: nonmember.id,
    csrfToken: 'nm-csrf',
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const nmCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(nmSessionId, process.env.TENON_SESSION_SECRET)}`;

  const anon = await req('GET', '/w/acme/export');
  assert.equal(anon.status, 303);
  assert.match(anon.location, /^\/login\?redirect_to=/);
  const nonMember = await req('GET', '/w/acme/export', { cookie: nmCookie });
  assert.equal(nonMember.status, 404);
  assert.ok(!nonMember.text.includes('alice@example.com'));
  const post = await req('POST', '/w/acme/export', { cookie: aliceCookie, json: {} });
  assert.equal(post.status, 405);
  const head = await req('HEAD', '/w/acme/export', { cookie: aliceCookie });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('Firestore auth: invite UI, CSRF on all forms, member roles, last-owner guard', { skip }, async () => {
  await ensureServer();

  // Invite create/revoke via UI; missing CSRF is rejected.
  const invitesPage = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(invitesPage.status, 200, invitesPage.text);
  const csrfInv = csrfFrom(invitesPage.text);
  const noCsrfInvite = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie, form: { email: 'carol@example.com', role: 'member' },
  });
  assert.equal(noCsrfInvite.status, 403);
  const invite = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie, form: { email: 'carol@example.com', role: 'member', _csrf: csrfInv },
  });
  assert.equal(invite.status, 303, invite.text);
  const pending = (await store.listInvites('ws_acme')).find((i) => i.email === 'carol@example.com');
  assert.ok(pending && !pending.accepted_at && !pending.revoked_at);
  const duplicate = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie, form: { email: 'carol@example.com', role: 'member', _csrf: csrfInv },
  });
  assert.equal(duplicate.status, 409);
  const revokeInvite = await req('POST', `/w/acme/invites/${pending.id}/revoke`, {
    cookie: aliceCookie, form: { _csrf: csrfInv },
  });
  assert.equal(revokeInvite.status, 303);

  // Add Bob as a member of Acme and give him a session directly (he is not allowlisted).
  const now = new Date().toISOString();
  const bob = await store.upsertUser({ googleSub: 'sub_bob_member', email: 'bob@example.com', name: 'Bob', now });
  await store.createInvite('ws_acme', {
    id: 'inv_bob_acme', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
  });
  await store.claimInvite('ws_acme', 'inv_bob_acme', { userId: bob.id, email: 'bob@example.com', now });
  const bobSessionId = 'emulator-bob-session';
  await store.createSession({
    idHash: hashSessionId(bobSessionId),
    userId: bob.id,
    csrfToken: 'bob-csrf-token',
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const bobCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(bobSessionId, process.env.TENON_SESSION_SECRET)}`;

  // Non-owner gets 403 on invites and members.
  assert.equal((await req('GET', '/w/acme/invites', { cookie: bobCookie })).status, 403);
  assert.equal((await req('GET', '/w/acme/settings/members', { cookie: bobCookie })).status, 403);
  const bobInvitePost = await req('POST', '/w/acme/invites', {
    cookie: bobCookie, form: { email: 'dave@example.com', role: 'member', _csrf: 'bob-csrf-token' },
  });
  assert.equal(bobInvitePost.status, 403);

  // Keys: CSRF required; members can create/revoke their own keys, not others'.
  const keysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  assert.equal(keysPage.status, 200, keysPage.text);
  const csrfKeys = csrfFrom(keysPage.text);
  const noCsrfKey = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie, form: { label: 'no-csrf' },
  });
  assert.equal(noCsrfKey.status, 403);
  const aliceKeyRes = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie, form: { label: 'alice-key', _csrf: csrfKeys },
  });
  assert.equal(aliceKeyRes.status, 201, aliceKeyRes.text);
  const aliceKeyId = (await store.listApiKeys('ws_acme')).find((k) => k.label === 'alice-key').id;

  const bobKeysPage = await req('GET', '/w/acme/settings/keys', { cookie: bobCookie });
  assert.equal(bobKeysPage.status, 200, bobKeysPage.text);
  const csrfBobKeys = csrfFrom(bobKeysPage.text);
  const bobKeyRes = await req('POST', '/w/acme/settings/keys', {
    cookie: bobCookie, form: { label: 'bob-key', _csrf: csrfBobKeys },
  });
  assert.equal(bobKeyRes.status, 201, bobKeyRes.text);
  const bobKeyId = (await store.listApiKeys('ws_acme')).find((k) => k.label === 'bob-key').id;
  const bobRevokeAlice = await req('POST', `/w/acme/settings/keys/${aliceKeyId}/revoke`, {
    cookie: bobCookie, form: { _csrf: csrfBobKeys },
  });
  assert.equal(bobRevokeAlice.status, 403);
  const bobRevokeOwn = await req('POST', `/w/acme/settings/keys/${bobKeyId}/revoke`, {
    cookie: bobCookie, form: { _csrf: csrfBobKeys },
  });
  assert.equal(bobRevokeOwn.status, 303);

  // Member role UI: CSRF required, promote/demote, last-owner guard via UI.
  const membersPage = await req('GET', '/w/acme/settings/members', { cookie: aliceCookie });
  assert.equal(membersPage.status, 200, membersPage.text);
  const csrfMembers = csrfFrom(membersPage.text);
  const noCsrfRole = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie, form: { role: 'owner' },
  });
  assert.equal(noCsrfRole.status, 403);
  const promote = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie, form: { role: 'owner', _csrf: csrfMembers },
  });
  assert.equal(promote.status, 303, promote.text);
  assert.equal((await store.getMembership('ws_acme', bob.id)).role, 'owner');
  const demoteBob = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie, form: { role: 'member', _csrf: csrfMembers },
  });
  assert.equal(demoteBob.status, 303, demoteBob.text);
  assert.equal((await store.getMembership('ws_acme', bob.id)).role, 'member');
  const demoteAlice = await req('POST', `/w/acme/settings/members/${aliceUser.id}/role`, {
    cookie: aliceCookie, form: { role: 'member', _csrf: csrfMembers },
  });
  assert.equal(demoteAlice.status, 409);
  const removeAlice = await req('POST', `/w/acme/settings/members/${aliceUser.id}/remove`, {
    cookie: aliceCookie, form: { _csrf: csrfMembers },
  });
  assert.equal(removeAlice.status, 409);
  // Bob mints a key in Acme, then Alice removes him: the key and his session are revoked.
  const bobOffboardKeyRes = await req('POST', '/w/acme/settings/keys', {
    cookie: bobCookie, form: { label: 'bob-offboard', _csrf: csrfBobKeys },
  });
  assert.equal(bobOffboardKeyRes.status, 201, bobOffboardKeyRes.text);
  const bobOffboardKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(bobOffboardKeyRes.text)[0];
  assert.equal((await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${bobOffboardKey}` },
  })).status, 200);
  assert.equal((await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${aliceKeyRes.text.match(/tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/)[0]}` },
  })).status, 200);

  const removeBob = await req('POST', `/w/acme/settings/members/${bob.id}/remove`, {
    cookie: aliceCookie, form: { _csrf: csrfMembers },
  });
  assert.equal(removeBob.status, 303);
  assert.equal(await store.getMembership('ws_acme', bob.id), null);

  // Old cookie is dead: POST returns 401 session-expired, GET redirects to login.
  const oldCookiePost = await req('POST', '/w/acme/ui/action-items/x/answer', {
    cookie: bobCookie, form: { option: 'fast', _csrf: 'stale' },
  });
  assert.equal(oldCookiePost.status, 401);
  assert.match(oldCookiePost.text, /Session expired/i);
  const oldCookieGet = await req('GET', '/w/acme/', { cookie: bobCookie });
  assert.equal(oldCookieGet.status, 303);
  assert.match(oldCookieGet.location, /^\/login/);

  // Old key is dead; Alice's key in the same workspace still works.
  const oldKey = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${bobOffboardKey}` },
  });
  assert.equal(oldKey.status, 401);
  assert.equal(oldKey.headers.get('www-authenticate'), 'Bearer');
  const aliceKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(aliceKeyRes.text)[0];
  assert.equal((await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${aliceKey}` },
  })).status, 200);
});

test('Firestore auth: cross-workspace GET/PATCH/answer 404 and export isolation', { skip }, async () => {
  await ensureServer();

  const acmeKeysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  const csrfAcme = csrfFrom(acmeKeysPage.text);
  const acmeKeyRes = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie, form: { label: 'acme-isolation', _csrf: csrfAcme },
  });
  assert.equal(acmeKeyRes.status, 201, acmeKeyRes.text);
  acmeKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(acmeKeyRes.text)[0];

  const betaKeysPage = await req('GET', '/w/beta/settings/keys', { cookie: aliceCookie });
  const csrfBeta = csrfFrom(betaKeysPage.text);
  const betaKeyRes = await req('POST', '/w/beta/settings/keys', {
    cookie: aliceCookie, form: { label: 'beta-isolation', _csrf: csrfBeta },
  });
  assert.equal(betaKeyRes.status, 201, betaKeyRes.text);
  betaKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(betaKeyRes.text)[0];

  const acmeAuth = { authorization: `Bearer ${acmeKey}` };
  const betaAuth = { authorization: `Bearer ${betaKey}` };

  const getCross = await req('GET', '/api/tasks/tsk_beta', { headers: acmeAuth });
  assert.equal(getCross.status, 404, getCross.text);
  const patchCross = await req('PATCH', '/api/tasks/tsk_beta', {
    headers: acmeAuth, json: { title: 'overwritten' },
  });
  assert.equal(patchCross.status, 404, patchCross.text);
  const answerCross = await req('POST', '/api/action-items/act_beta/answer', {
    headers: acmeAuth, json: { option: 'fast' },
  });
  assert.equal(answerCross.status, 404, answerCross.text);
  const betaTask = await store.forWorkspace('ws_beta').getTaskRow('tsk_beta');
  assert.equal(betaTask.title, 'Beta');
  assert.equal((await store.forWorkspace('ws_beta').getActionItemRow('act_beta')).status, 'open');

  const getCrossOther = await req('GET', '/api/tasks/tsk_acme2', { headers: betaAuth });
  assert.equal(getCrossOther.status, 404, getCrossOther.text);

  const exp = await req('GET', '/api/export', { headers: acmeAuth });
  assert.equal(exp.status, 200, exp.text);
  assert.ok(exp.json.tasks.every((t) => t.id !== 'tsk_beta'));
  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_acme2'));

  const unknownHeader = await req('GET', '/api/queue', {
    headers: { ...acmeAuth, 'x-tenon-workspace': 'nosuch' },
  });
  assert.equal(unknownHeader.status, 403);
  assert.equal(unknownHeader.json.error, 'workspace_mismatch');
});

test('Firestore auth: read rate limit 600/min, key and session touch throttling', { skip }, async () => {
  await ensureServer();

  const keysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  const csrf = csrfFrom(keysPage.text);
  const created = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie, form: { label: 'read-limit', _csrf: csrf },
  });
  assert.equal(created.status, 201, created.text);
  const key = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(created.text)[0];
  const auth = { authorization: `Bearer ${key}` };
  const prefix = key.slice(0, 12);

  // Key last_used_at is written once and throttled for API_KEY_TOUCH_MS (60s).
  const first = await req('GET', '/api/queue', { headers: auth });
  assert.equal(first.status, 200, first.text);
  const used1 = (await store.findApiKeysByPrefix(prefix))[0].last_used_at;
  assert.ok(used1);
  await req('GET', '/api/queue', { headers: auth });
  const used2 = (await store.findApiKeysByPrefix(prefix))[0].last_used_at;
  assert.equal(used2, used1);

  // Session last_seen_at is also throttled (SESSION_TOUCH_MS = 1h).
  const rawCookie = aliceCookie.slice(`${SESSION_COOKIE}=`.length);
  const sessionId = rawCookie.slice(0, rawCookie.indexOf('.'));
  const idHash = hashSessionId(sessionId);
  assert.equal((await req('GET', '/w/acme/', { cookie: aliceCookie })).status, 200);
  const seen1 = (await store.getSession(idHash)).last_seen_at;
  assert.ok(seen1);
  await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal((await store.getSession(idHash)).last_seen_at, seen1);

  // Read rate limit: 600 requests/minute, then 429 with Retry-After.
  let allowed = 0;
  let limited = null;
  for (let i = 0; i < 700; i += 1) {
    const res = await req('GET', '/api/queue', { headers: auth });
    if (res.status === 429) { limited = res; break; }
    assert.equal(res.status, 200, res.text);
    allowed += 1;
  }
  assert.ok(limited, 'expected 429 after the read budget is spent');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.ok(allowed >= 595, `expected ~600 allowed, got ${allowed}`);
});

test('Firestore auth: create-workspace --owner-user-id resolves on first login', { skip }, async () => {
  await ensureServer();

  const uid = `usr_${sha256Hex('sub_pending_owner').slice(0, 12)}`;
  await store.createWorkspace({
    id: 'ws_pending', name: 'Pending Co', slug: 'pending', ownerUserId: uid,
    createdBy: 'cli', now: new Date().toISOString(),
  });
  const res = await login('pending@example.com', { sub: 'sub_pending_owner', name: 'Pending' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  const root = await req('GET', '/', { cookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/pending/');
  const user = await store.getUser(uid);
  assert.ok(user);
  assert.ok(Array.isArray(user.workspace_ids) && user.workspace_ids.includes('ws_pending'));
  const memberships = await store.listUserWorkspaces(uid);
  assert.ok(memberships.some((m) => m.workspace_id === 'ws_pending' && m.role === 'owner'));
});

test('Firestore auth: workspace settings rename (owner-only, CSRF, validation, conflict, export)', { skip }, async () => {
  await ensureServer();
  const now = new Date().toISOString();
  const alice = await store.getUserByEmail('alice@example.com');
  let ownerCookie = aliceCookie;
  if (!ownerCookie) {
    const res = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
    assert.equal(res.status, 303, res.text);
    ownerCookie = cookiePairFrom(res);
  }
  const member = await store.upsertUser({
    googleSub: 'sub_rename_member', email: 'rename-member@example.com', name: 'Rename Member', now,
  });
  await store.createWorkspace({
    id: 'ws_rename', name: 'Old Name', slug: 'old-name', ownerUserId: alice.id,
    createdBy: 'cli', now,
  });
  await store.createInvite('ws_rename', {
    id: 'inv_rename_member', email: 'rename-member@example.com', role: 'member',
    invitedBy: 'alice@example.com', now,
  });
  await store.claimInvite('ws_rename', 'inv_rename_member', {
    userId: member.id, email: 'rename-member@example.com', now,
  });
  await seedTaskAndItem(store.forWorkspace('ws_rename'), {
    taskId: 'tsk_rename', itemId: 'act_rename', title: 'Rename task',
  });
  const memberSessionId = 'emulator-rename-member-session';
  await store.createSession({
    idHash: hashSessionId(memberSessionId),
    userId: member.id,
    csrfToken: 'rename-member-csrf',
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const memberCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(memberSessionId, process.env.TENON_SESSION_SECRET)}`;

  const page = await req('GET', '/w/old-name/settings', { cookie: ownerCookie });
  assert.equal(page.status, 200, page.text);
  assert.doesNotMatch(page.text, /action="\/w\/old-name\/settings"/);
  assert.doesNotMatch(page.text, /name="name"/);
  assert.doesNotMatch(page.text, /name="slug"/);
  assert.doesNotMatch(page.text, /Save changes/);
  assert.match(page.text, /Workspace name and slug are managed in Spaces\./);
  assert.match(page.text, /href="\/auth\/spaces\?redirect_to=%2Fw%2Fold-name%2Fsettings"/);
  const home = await req('GET', '/w/old-name/', { cookie: ownerCookie });
  assert.match(home.text, /href="\/w\/old-name\/settings"/);
  const csrf = csrfFrom(home.text);

  // Non-owner: 403 on GET and POST, no owner nav link.
  const memberHome = await req('GET', '/w/old-name/', { cookie: memberCookie });
  assert.equal(memberHome.status, 200, memberHome.text);
  assert.doesNotMatch(memberHome.text, /href="\/w\/old-name\/settings"/);
  assert.equal((await req('GET', '/w/old-name/settings', { cookie: memberCookie })).status, 403);
  assert.equal((await req('POST', '/w/old-name/settings', {
    cookie: memberCookie,
    form: { name: 'Hijacked', slug: 'hijacked', _csrf: csrfFrom(memberHome.text) },
  })).status, 403);

  // CSRF and same-origin.
  assert.equal((await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: 'New', slug: 'old-name' },
  })).status, 403);
  assert.equal((await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: 'New', slug: 'old-name', _csrf: 'wrong' },
  })).status, 403);
  assert.equal((await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie,
    headers: { origin: 'https://evil.example' },
    form: { name: 'New', slug: 'old-name', _csrf: csrf },
  })).status, 403);

  // Validation errors.
  const emptyName = await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: '   ', slug: 'old-name', _csrf: csrf },
  });
  assert.equal(emptyName.status, 400);
  assert.match(emptyName.text, /name is required/i);
  const badSlug = await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: 'Old Name', slug: 'Bad Slug', _csrf: csrf },
  });
  assert.equal(badSlug.status, 400);

  // Slug conflict with Beta.
  const conflict = await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: 'Old Name', slug: 'beta', _csrf: csrf },
  });
  assert.equal(conflict.status, 409);
  assert.match(conflict.text, /already exists/i);
  assert.equal((await store.resolveWorkspace('old-name')).name, 'Old Name');

  // Name-only rename trims and keeps the slug.
  const nameOnly = await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: '  New Name  ', _csrf: csrf },
  });
  assert.equal(nameOnly.status, 303, nameOnly.text);
  assert.equal(nameOnly.location, '/w/old-name/');
  assert.equal((await store.resolveWorkspace('ws_rename')).name, 'New Name');

  // Full rename moves the slug lock and redirects to the new workspace URL.
  const renamed = await req('POST', '/w/old-name/settings', {
    cookie: ownerCookie, form: { name: 'Renamed Co', slug: 'renamed-co', _csrf: csrf },
  });
  assert.equal(renamed.status, 303, renamed.text);
  assert.equal(renamed.location, '/w/renamed-co/');
  const ws = await store.resolveWorkspace('renamed-co');
  assert.equal(ws.id, 'ws_rename');
  assert.equal(ws.name, 'Renamed Co');
  assert.equal(await store.resolveWorkspace('old-name'), null);
  assert.equal((await req('GET', '/w/old-name/', { cookie: ownerCookie })).status, 404);
  assert.equal((await store.resolveWorkspace('ws_rename')).slug, 'renamed-co');

  // Nav, chooser, and export reflect the new name/slug.
  const newHome = await req('GET', '/w/renamed-co/', { cookie: ownerCookie });
  assert.equal(newHome.status, 200, newHome.text);
  assert.match(newHome.text, /Renamed Co/);
  const chooser = await req('GET', '/', { cookie: ownerCookie });
  assert.equal(chooser.status, 200);
  assert.match(chooser.text, /Renamed Co/);
  assert.match(chooser.text, /\/w\/renamed-co\//);

  const generated = generateApiKey();
  await store.createApiKey({
    id: 'key_rename', workspaceId: 'ws_rename', keyHash: generated.keyHash,
    prefix: generated.prefix, label: 'rename-export', createdBy: 'alice@example.com', now,
  });
  const exp = await req('GET', '/api/export', {
    headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.equal(exp.status, 200, exp.text);
  assert.equal(exp.json.workspace.name, 'Renamed Co');
  assert.equal(exp.json.workspace.slug, 'renamed-co');
  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_rename'));

  // Last-owner guard still applies after rename.
  const lastOwner = await req('POST', `/w/renamed-co/settings/members/${alice.id}/role`, {
    cookie: ownerCookie, form: { role: 'member', _csrf: csrfFrom(newHome.text) },
  });
  assert.equal(lastOwner.status, 409);
  assert.equal((await store.getMembership('ws_rename', alice.id)).role, 'owner');
});
