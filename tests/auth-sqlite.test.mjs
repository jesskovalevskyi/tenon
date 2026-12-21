// Phase 1 auth suite on SQLite with an injected fake OIDC provider (no network).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, hashApiKey, buildSessionCookieValue } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-auth-sqlite-'));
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
  assert.ok(m, 'expected a hidden _csrf field in the page');
  return m[1];
}

async function startLogin(redirectTo = '/') {
  const res = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`);
  assert.equal(res.status, 302, res.text);
  const location = res.location;
  assert.ok(location.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
  return { state: stateFromAuthUrl(location), location };
}

async function completeLogin(state, claims) {
  fake.setClaimsForState(state, claims);
  return req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`);
}

async function login(email, { sub, name, redirectTo = '/', emailVerified = true } = {}) {
  const { state } = await startLogin(redirectTo);
  const res = await completeLogin(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: emailVerified,
    name: name || email.split('@')[0],
  });
  return { res, state };
}

function seedTaskAndItem(ws, { taskId, itemId, title = 'Seeded task' }) {
  const now = new Date().toISOString();
  ws.createTask({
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
  ws.createActionItem(taskId, {
    id: itemId,
    headline: 'Pick a path',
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

// --- Fixtures ---------------------------------------------------------------

await store.createWorkspace({
  id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_beta', name: 'Beta', slug: 'beta', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_gamma', name: 'Gamma', slug: 'gamma', ownerEmail: 'bob@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});

let aliceCookie;
let bobCookie;
let aliceSessionCookieValue;

test('anonymous requests: hosted health, login page, redirects, API 401', async () => {
  const health = await req('GET', '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });

  const root = await req('GET', '/');
  assert.equal(root.status, 303);
  assert.equal(root.location, '/login');

  const wsPage = await req('GET', '/w/acme/');
  assert.equal(wsPage.status, 303);
  assert.match(wsPage.location, /^\/login\?redirect_to=/);

  // Unknown slugs get the same login redirect as known ones (no slug oracle).
  const unknownWs = await req('GET', '/w/nosuch/');
  assert.equal(unknownWs.status, 303);
  assert.match(unknownWs.location, /^\/login\?redirect_to=/);
  const anonPost = await req('POST', '/w/nosuch/ui/action-items/x/answer', {
    form: { option: 'fast' },
  });
  assert.equal(anonPost.status, 401);
  assert.match(anonPost.text, /Session expired/i);

  const loginPage = await req('GET', '/login');
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.text, /\/auth\/google\/start/);

  const api = await req('GET', '/api/queue');
  assert.equal(api.status, 401);
  assert.equal(api.headers.get('www-authenticate'), 'Bearer');

  const badKey = await req('GET', '/api/queue', {
    headers: { authorization: 'Bearer tnn_AAAAAAAA_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' },
  });
  assert.equal(badKey.status, 401);
  assert.equal(badKey.headers.get('www-authenticate'), 'Bearer');

  const oldUi = await req('GET', '/goals/whatever');
  assert.equal(oldUi.status, 404);
});

test('non-invited Google account gets 403; OIDC state is single-use', async () => {
  const { res, state } = await login('eve@example.com', { sub: 'sub_eve' });
  assert.equal(res.status, 403, res.text);
  assert.match(res.text, /Not invited/i);
  assert.equal(cookiePairFrom(res), null);

  // Replaying the consumed state fails and does not create a session.
  fake.setClaimsForState(state, { sub: 'sub_eve', email: 'eve@example.com', email_verified: true, name: 'Eve' });
  const replay = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`);
  assert.equal(replay.status, 400);
  assert.equal(cookiePairFrom(replay), null);
});

test('invited user signs in, invite is claimed, cookie flags, chooser works', async () => {
  const { res } = await login('alice@example.com', {
    sub: 'sub_alice', name: 'Alice', redirectTo: '/w/acme/',
  });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/acme/');
  const rawCookie = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(rawCookie);
  assert.match(rawCookie, /HttpOnly/);
  assert.match(rawCookie, /Secure/);
  assert.match(rawCookie, /SameSite=Lax/);
  assert.match(rawCookie, /Path=\//);
  assert.match(rawCookie, /Max-Age=604800/);
  aliceCookie = cookiePairFrom(res);
  aliceSessionCookieValue = aliceCookie.slice(`${SESSION_COOKIE}=`.length);

  const alice = await store.getUserByEmail('alice@example.com');
  assert.ok(alice);
  assert.equal(alice.google_sub, 'sub_alice');
  assert.equal(alice.email, 'alice@example.com');
  assert.ok(!('access_token' in alice) && !('refresh_token' in alice));
  assert.equal(alice.id, `usr_${(await import('../lib/core.mjs')).sha256Hex('sub_alice').slice(0, 12)}`);

  const acmeInvites = await store.listInvites('ws_acme');
  assert.equal(acmeInvites.length, 1);
  assert.ok(acmeInvites[0].accepted_at);
  const members = await store.listMembers('ws_acme');
  assert.ok(members.some((m) => m.user_id === alice.id && m.role === 'owner'));

  // Two memberships -> chooser.
  const root = await req('GET', '/', { cookie: aliceCookie });
  assert.equal(root.status, 200, root.text);
  assert.match(root.text, /\/w\/acme\//);
  assert.match(root.text, /\/w\/beta\//);
  assert.match(root.text, /alice@example\.com/);

  const acmePage = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(acmePage.status, 200);
  assert.match(acmePage.text, /Goals/);
  assert.match(acmePage.text, /name="_csrf"/);
  assert.match(acmePage.text, /action="\/logout"/);

  const betaPage = await req('GET', '/w/beta/', { cookie: aliceCookie });
  assert.equal(betaPage.status, 200);

  // Session cookie is never accepted on /api/*.
  const apiWithCookie = await req('GET', '/api/queue', { cookie: aliceCookie });
  assert.equal(apiWithCookie.status, 401);
});

test('single-workspace user redirects from /; non-member gets 404', async () => {
  const { res } = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob', redirectTo: '/' });
  assert.equal(res.status, 303, res.text);
  bobCookie = cookiePairFrom(res);
  assert.ok(bobCookie);

  const root = await req('GET', '/', { cookie: bobCookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/gamma/');

  const gamma = await req('GET', '/w/gamma/', { cookie: bobCookie });
  assert.equal(gamma.status, 200);

  const acme = await req('GET', '/w/acme/', { cookie: bobCookie });
  assert.equal(acme.status, 404);
  const acmeGoal = await req('GET', '/w/acme/goals/g1', { cookie: bobCookie });
  assert.equal(acmeGoal.status, 404);

  // Bob's session cannot be used on the API either.
  const apiWithCookie = await req('GET', '/api/queue', { cookie: bobCookie });
  assert.equal(apiWithCookie.status, 401);
});

test('SQLite auth: keys are workspace-scoped (cross-workspace 404, queue/export isolated)', async () => {
  const acme = store.forWorkspace('ws_acme');
  const gamma = store.forWorkspace('ws_gamma');
  seedTaskAndItem(acme, { taskId: 'tsk_secret', itemId: 'act_secret', title: 'Acme secret task' });
  seedTaskAndItem(gamma, { taskId: 'tsk_gamma', itemId: 'act_gamma', title: 'Gamma task' });

  const keysPage = await req('GET', '/w/gamma/settings/keys', { cookie: bobCookie });
  assert.equal(keysPage.status, 200, keysPage.text);
  const csrf = csrfFrom(keysPage.text);
  const created = await req('POST', '/w/gamma/settings/keys', {
    cookie: bobCookie,
    form: { label: 'gamma-agent', _csrf: csrf },
  });
  assert.equal(created.status, 201, created.text);
  const gammaKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(created.text)[0];
  const auth = { authorization: `Bearer ${gammaKey}` };

  const get = await req('GET', '/api/tasks/tsk_secret', { headers: auth });
  assert.equal(get.status, 404, get.text);
  const patch = await req('PATCH', '/api/tasks/tsk_secret', {
    headers: auth,
    json: { title: 'overwritten by gamma key' },
  });
  assert.equal(patch.status, 404, patch.text);
  const answer = await req('POST', '/api/action-items/act_secret/answer', {
    headers: auth,
    json: { option: 'fast' },
  });
  assert.equal(answer.status, 404, answer.text);
  assert.equal(acme.getTaskRow('tsk_secret').title, 'Acme secret task');
  assert.equal(acme.getActionItemRow('act_secret').status, 'open');

  const queue = await req('GET', '/api/queue', { headers: auth });
  assert.equal(queue.status, 200, queue.text);
  assert.ok(queue.json.items.every((it) => it.task_id !== 'tsk_secret'));
  assert.ok(queue.json.items.some((it) => it.task_id === 'tsk_gamma'));

  const exp = await req('GET', '/api/export', { headers: auth });
  assert.equal(exp.status, 200);
  assert.ok(exp.json.tasks.every((t) => t.id !== 'tsk_secret'));
  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_gamma'));
  assert.ok(exp.json.action_items.every((it) => it.id !== 'act_secret'));

  const own = await req('GET', '/api/tasks/tsk_gamma', { headers: auth });
  assert.equal(own.status, 200, own.text);
});

test('CSRF on UI forms; answer attributes actor from session email', async () => {
  const ws = store.forWorkspace('ws_acme');
  seedTaskAndItem(ws, { taskId: 'tsk_csrf', itemId: 'act_csrf' });

  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(page.status, 200);
  const csrf = csrfFrom(page.text);
  assert.match(page.text, /action="\/w\/acme\/ui\/action-items\/act_csrf\/answer"/);

  const noToken = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: aliceCookie,
    form: { option: 'fast', return: '/w/acme/' },
  });
  assert.equal(noToken.status, 403);

  const badToken = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: aliceCookie,
    form: { option: 'fast', return: '/w/acme/', _csrf: 'wrong' },
  });
  assert.equal(badToken.status, 403);

  const ok = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: aliceCookie,
    form: { option: 'fast', return: '/w/acme/', _csrf: csrf },
  });
  assert.equal(ok.status, 303, ok.text);
  assert.match(ok.location, /^\/w\/acme\/\?flash=answered&item=act_csrf$/);

  const item = await ws.getActionItemRow('act_csrf');
  assert.equal(item.status, 'answered');
  assert.equal(item.answered_by, 'alice@example.com');
  assert.equal(item.answer_option, 'fast');
});

test('expired session POST returns 401 session-expired page; logout revokes session', async () => {
  const secret = process.env.TENON_SESSION_SECRET;
  const expiredId = 'expired-session-id';
  await store.createSession({
    idHash: (await import('../lib/auth.mjs')).hashSessionId(expiredId),
    userId: (await store.getUserByEmail('alice@example.com')).id,
    csrfToken: 'csrf-expired',
    createdAt: new Date(Date.now() - 7200_000).toISOString(),
    expiresAt: new Date(Date.now() - 3600_000).toISOString(),
  });
  const expiredCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(expiredId, secret)}`;
  const expiredPost = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: expiredCookie,
    form: { option: 'fast', return: '/w/acme/', _csrf: 'csrf-expired' },
  });
  assert.equal(expiredPost.status, 401);
  assert.match(expiredPost.text, /Session expired/i);
  assert.match(expiredPost.text, /\/login/);

  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const logout = await req('POST', '/logout', {
    cookie: aliceCookie,
    form: { _csrf: csrf },
  });
  assert.equal(logout.status, 303);
  assert.equal(logout.location, '/login');
  const cleared = logout.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(cleared);
  assert.match(cleared, /Max-Age=0/);

  const afterLogout = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(afterLogout.status, 303);
  assert.match(afterLogout.location, /^\/login/);

  // Sign in again for the remaining tests.
  const { res } = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice', redirectTo: '/' });
  assert.equal(res.status, 303);
  aliceCookie = cookiePairFrom(res);
});

test('API key mint (shown once), list, bearer auth, actor attribution, revoke', async () => {
  const keysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  assert.equal(keysPage.status, 200);
  const csrf = csrfFrom(keysPage.text);

  const created = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie,
    form: { label: 'chief-of-staff', _csrf: csrf },
  });
  assert.equal(created.status, 201, created.text);
  const keyMatch = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(created.text);
  assert.ok(keyMatch, 'new key must be shown once on creation');
  const apiKey = keyMatch[0];
  assert.match(created.text, /shown once/i);

  const listed = await store.listApiKeys('ws_acme');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].label, 'chief-of-staff');
  assert.equal(listed[0].prefix, apiKey.slice(0, 12));
  assert.equal(listed[0].key_hash, hashApiKey(apiKey));
  assert.ok(!JSON.stringify(listed).includes(apiKey), 'plaintext key must not be stored');
  assert.equal(listed[0].created_by, 'alice@example.com');

  const queue = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(queue.status, 200, queue.text);

  const taskRes = await req('POST', '/api/tasks', {
    headers: { authorization: `Bearer ${apiKey}` },
    json: { title: 'Key task', next_check_at: new Date().toISOString(), actor: 'spoofed' },
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const events = await req('GET', '/api/events?type=task_created', {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(events.status, 200);
  const createdEvent = events.json.events.find((e) => e.task_id === taskRes.json.task.id);
  assert.ok(createdEvent);
  assert.equal(createdEvent.actor, 'chief-of-staff', 'key label wins over body actor');

  // Per-key write rate limit: 60 writes/minute (token bucket), then 429 with Retry-After.
  let limitedWrite = null;
  for (let i = 0; i < 80; i += 1) {
    const res = await req('POST', '/api/heartbeat', {
      headers: { authorization: `Bearer ${apiKey}` },
      json: { tasks_checked: 0, transitions: 0, items_created: 0, errors: 0 },
    });
    if (res.status === 429) { limitedWrite = res; break; }
    assert.equal(res.status, 201, res.text);
  }
  assert.ok(limitedWrite, 'expected 429 after 60 writes on one key');
  assert.ok(Number(limitedWrite.headers.get('retry-after')) >= 1);

  const mismatch = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${apiKey}`, 'x-tenon-workspace': 'beta' },
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.json.error, 'workspace_mismatch');

  const match = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${apiKey}`, 'x-tenon-workspace': 'acme' },
  });
  assert.equal(match.status, 200);

  // Cross-workspace data isolation is covered by the dedicated test above (SQLite)
  // and by the Firestore emulator auth suite.

  // Revoke via UI; old key stops working.
  const listedPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  const csrf2 = csrfFrom(listedPage.text);
  const revoke = await req('POST', `/w/acme/settings/keys/${listed[0].id}/revoke`, {
    cookie: aliceCookie,
    form: { _csrf: csrf2 },
  });
  assert.equal(revoke.status, 303);
  const afterRevoke = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.headers.get('www-authenticate'), 'Bearer');
});

test('owner invites, member roles, non-owner 403, last-owner guard', async () => {
  const invitesPage = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(invitesPage.status, 200);
  const csrf = csrfFrom(invitesPage.text);

  const invite = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'carol@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(invite.status, 303, invite.text);
  const pending = (await store.listInvites('ws_acme')).find((i) => i.email === 'carol@example.com');
  assert.ok(pending && !pending.accepted_at && !pending.revoked_at);

  const duplicate = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'carol@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(duplicate.status, 409);

  const revokeInvite = await req('POST', `/w/acme/invites/${pending.id}/revoke`, {
    cookie: aliceCookie,
    form: { _csrf: csrf },
  });
  assert.equal(revokeInvite.status, 303);

  // Add bob (logged in on ws_gamma) as a member of Acme, then check role UI permissions.
  const bob = await store.getUserByEmail('bob@example.com');
  await store.createInvite('ws_acme', {
    id: 'inv_bob_acme', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com',
    now: new Date().toISOString(),
  });
  await store.claimInvite('ws_acme', 'inv_bob_acme', {
    userId: bob.id, email: 'bob@example.com', now: new Date().toISOString(),
  });

  const bobMembers = await req('GET', '/w/acme/settings/members', { cookie: bobCookie });
  assert.equal(bobMembers.status, 403);
  const bobInvites = await req('GET', '/w/acme/invites', { cookie: bobCookie });
  assert.equal(bobInvites.status, 403);

  const membersPage = await req('GET', '/w/acme/settings/members', { cookie: aliceCookie });
  assert.equal(membersPage.status, 200);
  const csrfMembers = csrfFrom(membersPage.text);
  assert.match(membersPage.text, /alice@example\.com/);
  assert.match(membersPage.text, /bob@example\.com/);

  // Promote bob to owner, then demote alice is allowed because bob is also an owner.
  const promote = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie,
    form: { role: 'owner', _csrf: csrfMembers },
  });
  assert.equal(promote.status, 303, promote.text);
  assert.equal((await store.getMembership('ws_acme', bob.id)).role, 'owner');

  const demoteBob = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie,
    form: { role: 'member', _csrf: csrfMembers },
  });
  assert.equal(demoteBob.status, 303, demoteBob.text);
  assert.equal((await store.getMembership('ws_acme', bob.id)).role, 'member');

  // Alice is the last owner: demote and remove must be rejected with 409.
  const alice = await store.getUserByEmail('alice@example.com');
  const demoteAlice = await req('POST', `/w/acme/settings/members/${alice.id}/role`, {
    cookie: aliceCookie,
    form: { role: 'member', _csrf: csrfMembers },
  });
  assert.equal(demoteAlice.status, 409);
  const removeAlice = await req('POST', `/w/acme/settings/members/${alice.id}/remove`, {
    cookie: aliceCookie,
    form: { _csrf: csrfMembers },
  });
  assert.equal(removeAlice.status, 409);

  // Removing bob works.
  const removeBob = await req('POST', `/w/acme/settings/members/${bob.id}/remove`, {
    cookie: aliceCookie,
    form: { _csrf: csrfMembers },
  });
  assert.equal(removeBob.status, 303);
  assert.equal(await store.getMembership('ws_acme', bob.id), null);
});

test('SQLite auth: create-workspace --owner-user-id resolves on first login', async () => {
  const { sha256Hex } = await import('../lib/core.mjs');
  const ownerUid = `usr_${sha256Hex('sub_pending_owner').slice(0, 12)}`;
  await store.createWorkspace({
    id: 'ws_pending', name: 'Pending Co', slug: 'pending', ownerUserId: ownerUid,
    createdBy: 'cli', now: new Date().toISOString(),
  });
  const { res } = await login('pending@example.com', { sub: 'sub_pending_owner', name: 'Pending' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  const root = await req('GET', '/', { cookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/pending/');
  const user = await store.getUserByGoogleSub('sub_pending_owner');
  assert.equal(user.id, ownerUid);
  const memberships = await store.listUserWorkspaces(user.id);
  assert.ok(memberships.some((m) => m.workspace_id === 'ws_pending' && m.role === 'owner'));
});

test('login endpoints rate limit per IP with 429 and Retry-After', async () => {
  let limited = null;
  for (let i = 0; i < 40; i += 1) {
    const res = await req('GET', '/auth/google/start?redirect_to=/');
    if (res.status === 429) {
      limited = res;
      break;
    }
  }
  assert.ok(limited, 'expected a 429 after repeated login starts');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal(limited.json.error, 'Too many login attempts');
});
