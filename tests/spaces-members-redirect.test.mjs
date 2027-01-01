// Tenon M0.3 cutover flag: /w/:slug/settings/members and /w/:slug/invites redirect
// to Spaces (303) and the tenon write paths are frozen (409). /w/:slug/settings/keys
// is frozen too (SEC-05). Login invite claim calls Spaces /api/invite-claims with an sp1
// token instead of writing locally. No live data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import {
  SESSION_COOKIE, OIDC_COOKIE, hashSessionId, verifySessionCookieValue,
} from '../lib/auth.mjs';
import { verifySpacesServiceToken } from '../lib/spaces-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-spaces-members-redirect-'));
const fake = createFakeOidc();
const SSO_KEY = 'test-tenon-spaces-members-sso-key-0123456789abcdef0123456789';

// --- Spaces stub: records /api/invite-claims calls -------------------------
const claims = [];
const spacesStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const verified = verifySpacesServiceToken(token, SSO_KEY);
  claims.push({
    method: req.method,
    url: req.url,
    tokenOk: verified.ok,
    claims: verified.ok ? verified.claims : null,
    error: verified.ok ? null : verified.error,
  });
  const text = JSON.stringify({ user_id: 'usr_stub', email: verified.ok ? verified.claims.email : null, claimed: [] });
  res.writeHead(verified.ok ? 200 : 401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
});
await new Promise((resolve) => spacesStub.listen(0, '127.0.0.1', resolve));
const SPACES_URL = `http://127.0.0.1:${spacesStub.address().port}`;

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
const SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_SESSION_SECRET = SESSION_SECRET;
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.TENON_SPACES_MEMBERS = 'on';
process.env.SPACES_PUBLIC_URL = SPACES_URL;
process.env.SPACES_SSO_KEY = SSO_KEY;
delete process.env.TENON_ALLOWED_EMAILS;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  spacesStub.closeAllConnections?.();
  await new Promise((resolve) => spacesStub.close(resolve));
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
  assert.ok(m, 'expected a hidden _csrf field in the page');
  return m[1];
}

async function login(email, claimsObj) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, { email, email_verified: true, ...claimsObj });
  return req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
}

// --- fixture: acme workspace with owner + bob ---------------------------------
const ownerUser = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await store.createWorkspace({
  id: 'ws_acme', name: 'Acme', slug: 'acme', ownerUserId: ownerUser.id,
});
const bobUser = await store.upsertUser({ googleSub: 'sub_bob', email: 'bob@example.com', name: 'Bob' });
const bobInvite = await store.createInvite('ws_acme', {
  id: 'inv_bob_local', email: 'bob@example.com', role: 'member', invitedBy: 'owner@example.com',
});
await store.claimInvite('ws_acme', bobInvite.id, { userId: bobUser.id, email: 'bob@example.com' });

const ownerLogin = await login('owner@example.com', { sub: 'sub_owner', name: 'Owner' });
assert.equal(ownerLogin.status, 303, ownerLogin.text);
const ownerCookie = cookiePairFrom(ownerLogin);
assert.ok(ownerCookie, 'owner login must set a session cookie');

test('redirects: settings/members, invites and keys redirect to Spaces', async () => {
  const members = await req('GET', '/w/acme/settings/members', { cookie: ownerCookie });
  assert.equal(members.status, 303, members.text);
  assert.equal(members.location, `${SPACES_URL}/w/acme/members`);

  const invites = await req('GET', '/w/acme/invites', { cookie: ownerCookie });
  assert.equal(invites.status, 303, invites.text);
  assert.equal(invites.location, `${SPACES_URL}/w/acme/members`);

  const keys = await req('GET', '/w/acme/settings/keys', { cookie: ownerCookie });
  assert.equal(keys.status, 200, keys.text);
  assert.match(keys.text, /<h1>Legacy keys<\/h1>/);
  assert.match(keys.text, /Open workspace keys in Spaces/);
  const keysPost = await req('POST', '/w/acme/settings/keys', {
    cookie: ownerCookie, form: { _csrf: 'ignored', label: 'should-not-create' },
  });
  assert.equal(keysPost.status, 409, keysPost.text);
  assert.equal(keysPost.location, `${SPACES_URL}/w/acme/keys`);
  assert.equal((await store.listApiKeys('ws_acme')).length, 0);
});

test('frozen writes: tenon member/invite POSTs return 409 and do not mutate', async () => {
  const sessionId = verifySessionCookieValue(ownerCookie.split('=')[1], SESSION_SECRET);
  const session = await store.getSession(hashSessionId(sessionId));
  const csrf = session.csrf_token;

  const rolePost = await req('POST', `/w/acme/settings/members/${bobUser.id}/role`, {
    cookie: ownerCookie, form: { _csrf: csrf, role: 'admin' },
  });
  assert.equal(rolePost.status, 409, rolePost.text);
  assert.equal(rolePost.location, `${SPACES_URL}/w/acme/members`);
  assert.equal((await store.getMembership('ws_acme', bobUser.id)).role, 'member');

  const removePost = await req('POST', `/w/acme/settings/members/${bobUser.id}/remove`, {
    cookie: ownerCookie, form: { _csrf: csrf },
  });
  assert.equal(removePost.status, 409, removePost.text);
  assert.ok(await store.getMembership('ws_acme', bobUser.id));

  const invitePost = await req('POST', '/w/acme/invites', {
    cookie: ownerCookie, form: { _csrf: csrf, email: 'new@example.com', role: 'member' },
  });
  assert.equal(invitePost.status, 409, invitePost.text);
  const invites = await store.listInvites('ws_acme');
  assert.ok(!invites.some((i) => i.email === 'new@example.com'));

  const revokePost = await req('POST', `/w/acme/invites/${bobInvite.id}/revoke`, {
    cookie: ownerCookie, form: { _csrf: csrf },
  });
  assert.equal(revokePost.status, 409, revokePost.text);
});

test('login invite claim calls Spaces with a verified sp1 token, not tenon writes', async () => {
  // Owner login already triggered a claim call; bob's login must send bob's email.
  const before = claims.length;
  const bobLogin = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
  assert.equal(bobLogin.status, 303, bobLogin.text);
  const sent = claims.slice(before);
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].url, '/api/invite-claims');
  assert.equal(sent[0].tokenOk, true, JSON.stringify(sent[0]));
  assert.equal(sent[0].claims.email, 'bob@example.com');
  assert.equal(sent[0].claims.sub, 'sub_bob');
  assert.ok(sent[0].claims.jti, 'sp1 token must carry a single-use jti');
  assert.equal(typeof sent[0].claims.exp, 'number');
});
