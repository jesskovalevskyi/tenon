// Tenon M0.6: /w/:slug/settings redirects to Spaces and POST is frozen; signup
// with zero memberships sends the user to Spaces /new through the SSO handoff
// (no personal workspace created in tenon); invite claim still works.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';
import { verifySpacesServiceToken } from '../lib/spaces-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-spaces-m06-redirect-'));
const fake = createFakeOidc();
const SSO_KEY = 'test-tenon-spaces-m06-redirect-key-0123456789abcdef0123456789';

const claims = [];
const spacesStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const verified = verifySpacesServiceToken(token, SSO_KEY);
  claims.push({ method: req.method, url: req.url, tokenOk: verified.ok });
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
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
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

const ownerUser = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await store.createWorkspace({ id: 'ws_acme', name: 'Acme', slug: 'acme', ownerUserId: ownerUser.id });

const ownerLogin = await login('owner@example.com', { sub: 'sub_owner', name: 'Owner' });
assert.equal(ownerLogin.status, 303, ownerLogin.text);
const ownerCookie = cookiePairFrom(ownerLogin);
assert.ok(ownerCookie);

test('settings redirects to Spaces and POST is frozen (no dual write)', async () => {
  const get = await req('GET', '/w/acme/settings', { cookie: ownerCookie });
  assert.equal(get.status, 303, get.text);
  assert.equal(get.location, `${SPACES_URL}/w/acme/settings`);

  const post = await req('POST', '/w/acme/settings', {
    cookie: ownerCookie,
    form: { _csrf: 'ignored', name: 'Renamed in tenon', slug: 'acme' },
  });
  assert.equal(post.status, 409, post.text);
  assert.equal(post.headers.get('location'), `${SPACES_URL}/w/acme/settings`);
  const ws = await store.resolveWorkspace('acme');
  assert.equal(ws.name, 'Acme', 'tenon did not write the rename');

  // SEC-05: the keys page and key create/revoke routes are frozen too.
  const keys = await req('GET', '/w/acme/settings/keys', { cookie: ownerCookie });
  assert.equal(keys.status, 303, keys.text);
  assert.equal(keys.location, `${SPACES_URL}/w/acme/settings/keys`);
  const keysHead = await req('HEAD', '/w/acme/settings/keys', { cookie: ownerCookie });
  assert.equal(keysHead.status, 303, keysHead.text);
  const keysPost = await req('POST', '/w/acme/settings/keys', {
    cookie: ownerCookie,
    form: { _csrf: 'ignored', label: 'should-not-create' },
  });
  assert.equal(keysPost.status, 409, keysPost.text);
  assert.equal(keysPost.headers.get('location'), `${SPACES_URL}/w/acme/settings/keys`);
  assert.equal((await store.listApiKeys('ws_acme')).length, 0, 'no key created in tenon');
});

test('signup with zero memberships goes to Spaces /new and creates no tenon workspace', async () => {
  const newLogin = await login('newbie@example.com', { sub: 'sub_newbie', name: 'Newbie' });
  assert.equal(newLogin.status, 303, newLogin.text);
  assert.equal(newLogin.location, '/auth/spaces?redirect_to=%2Fnew');
  const newCookie = cookiePairFrom(newLogin);
  assert.ok(newCookie);
  const newUser = await store.getUserByEmail('newbie@example.com');
  assert.ok(newUser);
  const memberships = await store.listUserWorkspaces(newUser.id);
  assert.equal(memberships.length, 0, 'tenon no longer creates a personal workspace');

  const home = await req('GET', '/', { cookie: newCookie });
  assert.equal(home.status, 303, home.text);
  assert.equal(home.location, '/auth/spaces?redirect_to=%2Fnew');
});

test('existing user chooser and invite claim are unchanged', async () => {
  const home = await req('GET', '/', { cookie: ownerCookie });
  assert.equal(home.status, 303, home.text);
  assert.equal(home.location, '/w/acme/');

  const bobUser = await store.upsertUser({ googleSub: 'sub_bob', email: 'bob@example.com', name: 'Bob' });
  const invite = await store.createInvite('ws_acme', {
    id: 'inv_bob_m06', email: 'bob@example.com', role: 'member', invitedBy: 'owner@example.com',
  });
  // Fixture: in production Spaces writes the shared member row; this SQLite
  // test keeps separate DBs, so seed the tenon-side membership locally.
  await store.claimInvite('ws_acme', invite.id, { userId: bobUser.id, email: 'bob@example.com' });
  const bobLogin = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
  assert.equal(bobLogin.status, 303, bobLogin.text);
  assert.equal(bobLogin.location, '/');
  const bobCookie = cookiePairFrom(bobLogin);
  const bobHome = await req('GET', '/', { cookie: bobCookie });
  assert.equal(bobHome.status, 303, bobHome.text);
  assert.equal(bobHome.location, '/w/acme/');
  const membership = await store.getMembership('ws_acme', bobUser.id);
  assert.equal(membership.role, 'member');
  assert.ok(claims.some((c) => c.url === '/api/invite-claims' && c.tokenOk));
  assert.ok(invite.id);
});
