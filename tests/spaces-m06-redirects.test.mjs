// Tenon M0.6: /w/:slug/settings stays on Tasks (Experiments switch) while the
// workspace rename POST and members/keys/invites routes redirect to Spaces;
// signup with zero memberships sends the user to Spaces /new through the SSO
// handoff (no personal workspace created in tenon); invite claim still works.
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

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected hidden _csrf field');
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

const ownerUser = await store.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await store.createWorkspace({ id: 'ws_acme', name: 'Acme', slug: 'acme', ownerUserId: ownerUser.id });
const acmeWs = store.forWorkspace('ws_acme');
await acmeWs.createTask({
  id: 'tsk_acme_agent',
  fields: {
    title: 'Seed agent task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: 'jess', next_check_at: '2026-12-31T06:00:00.000Z', condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
  },
  actor: 'seed',
  now: '2026-12-31T05:00:00.000Z',
});

const ownerLogin = await login('owner@example.com', { sub: 'sub_owner', name: 'Owner' });
assert.equal(ownerLogin.status, 303, ownerLogin.text);
const ownerCookie = cookiePairFrom(ownerLogin);
assert.ok(ownerCookie);

test('settings stays on Tasks with Experiments; rename POST is frozen and enable/disable works', async () => {
  const get = await req('GET', '/w/acme/settings', { cookie: ownerCookie });
  assert.equal(get.status, 200, get.text);
  assert.match(get.text, /<h1>Workspace settings<\/h1>/);
  assert.match(get.text, /<h2 id="experiments">Experiments<\/h2>/);
  assert.match(get.text, /Workspace name and slug are managed in Spaces\./);
  assert.match(get.text, /href="\/auth\/spaces\?redirect_to=%2Fw%2Facme%2Fsettings">Workspace settings in Spaces<\/a>/);
  assert.doesNotMatch(get.text, /name="slug"/);
  assert.doesNotMatch(get.text, /name="name"/);
  assert.match(get.text, /action="\/w\/acme\/settings\/pull-forward\/enable"/);
  assert.match(get.text, /role="switch" aria-checked="false"/);

  const post = await req('POST', '/w/acme/settings', {
    cookie: ownerCookie,
    form: { _csrf: 'ignored', name: 'Renamed in tenon', slug: 'acme' },
  });
  assert.equal(post.status, 409, post.text);
  assert.equal(post.headers.get('location'), `${SPACES_URL}/w/acme/settings`);
  const ws = await store.resolveWorkspace('acme');
  assert.equal(ws.name, 'Acme', 'tenon did not write the rename');

  const csrf = csrfFrom(get.text);
  const noConfirm = await req('POST', '/w/acme/settings/pull-forward/enable', {
    cookie: ownerCookie,
    form: { _csrf: csrf },
  });
  assert.equal(noConfirm.status, 200, noConfirm.text);
  assert.match(noConfirm.text, /<dialog open class="pf-dialog"/);

  const enabled = await req('POST', '/w/acme/settings/pull-forward/enable', {
    cookie: ownerCookie,
    form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(enabled.status, 303, enabled.text);
  assert.equal(enabled.location, '/w/acme/settings?flash=pull_forward_enabled');
  const onPage = await req('GET', enabled.location, { cookie: ownerCookie });
  assert.equal(onPage.status, 200, onPage.text);
  assert.match(onPage.text, /role="switch" aria-checked="true"/);
  assert.match(onPage.text, /Open locked goal/);

  const disabled = await req('POST', '/w/acme/settings/pull-forward/disable', {
    cookie: ownerCookie,
    form: { _csrf: csrf, confirm: '1' },
  });
  assert.equal(disabled.status, 303, disabled.text);
  assert.equal(disabled.location, '/w/acme/settings?flash=pull_forward_disabled');
  const offPage = await req('GET', disabled.location, { cookie: ownerCookie });
  assert.match(offPage.text, /role="switch" aria-checked="false"/);

  // Keys M0: the keys page renders the read-only Legacy keys list; creating a
  // legacy key is frozen (409) and points at the Spaces keys page.
  const keys = await req('GET', '/w/acme/settings/keys', { cookie: ownerCookie });
  assert.equal(keys.status, 200, keys.text);
  assert.match(keys.text, /<h1>Legacy keys<\/h1>/);
  assert.match(keys.text, /Open workspace keys in Spaces/);
  const keysHead = await req('HEAD', '/w/acme/settings/keys', { cookie: ownerCookie });
  assert.equal(keysHead.status, 200, keysHead.text);
  const keysPost = await req('POST', '/w/acme/settings/keys', {
    cookie: ownerCookie,
    form: { _csrf: 'ignored', label: 'should-not-create' },
  });
  assert.equal(keysPost.status, 409, keysPost.text);
  assert.equal(keysPost.headers.get('location'), `${SPACES_URL}/w/acme/keys`);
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
