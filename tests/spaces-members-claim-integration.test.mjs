// End-to-end claim: tenon.page Google login -> Spaces POST /api/invite-claims ->
// shared Firestore membership. Both services run against one in-memory Firestore
// fake; no live data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const fakeDb = new FakeFirestore();
const fakeOidc = createFakeOidc();
const SSO_KEY = 'test-spaces-members-integration-sso-key-0123456789abcdef';

// --- Spaces first (its port becomes SPACES_PUBLIC_URL for tenon) -----------
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'firestore';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = 'test-spaces-integration-session-secret-0123456789abcdef';
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { setSpacesFirestoreClientFactory } = await import('../lib/spaces-store-firestore.mjs');
setSpacesFirestoreClientFactory(async () => fakeDb);
const { server: spacesServer, store: spacesStore } = await import('../spaces/server.mjs');
if (!spacesServer.listening) await once(spacesServer, 'listening');
const spacesUrl = `http://127.0.0.1:${spacesServer.address().port}`;

// --- tenon.page -------------------------------------------------------------
process.env.TENON_STORE = 'firestore';
process.env.TENON_AUTH = 'google';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-tenon-integration-session-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.TENON_SPACES_MEMBERS = 'on';
process.env.SPACES_PUBLIC_URL = spacesUrl;
process.env.SPACES_SSO_KEY = SSO_KEY;
delete process.env.TENON_ALLOWED_EMAILS;

const { setFirestoreClientFactory } = await import('../lib/store-firestore.mjs');
setFirestoreClientFactory(async () => fakeDb);
const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fakeOidc.provider);
const { server: tenonServer, store: tenonStore } = await import('../server.mjs');
if (!tenonServer.listening) await once(tenonServer, 'listening');
const tenonBase = `http://127.0.0.1:${tenonServer.address().port}`;

after(async () => {
  tenonServer.closeAllConnections?.();
  spacesServer.closeAllConnections?.();
  await new Promise((resolve) => tenonServer.close(resolve));
  await new Promise((resolve) => spacesServer.close(resolve));
  try { await tenonStore.close(); } catch { /* ignore */ }
  try { await spacesStore.close(); } catch { /* ignore */ }
});

async function req(method, pathname, { cookie } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  const res = await fetch(tenonBase + pathname, { method, headers, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

async function login(email, claims) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fakeOidc.setClaimsForState(state, { email, email_verified: true, ...claims });
  return req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
}

test('tenon login claims a Spaces invite over the real service and lands in the workspace', async () => {
  const owner = await spacesStore.upsertUser({
    googleSub: 'sub_int_owner', email: 'owner-int@example.com', name: 'Owner Int',
  });
  await spacesStore.createWorkspace({
    id: 'ws_int', name: 'Int', slug: 'int', actor: owner.email, ownerUserId: owner.id, auditId: 'aud_int_ws',
  });
  const invite = await spacesStore.createInvite({
    workspaceId: 'ws_int',
    id: 'inv_int_bob',
    email: 'bob-int@example.com',
    role: 'member',
    invitedBy: owner.email,
    actor: owner.email,
    auditId: 'aud_int_inv',
  });
  assert.equal(invite.invite.email, 'bob-int@example.com');

  // Wrong email logs in: no membership, personal workspace (open signup).
  const wrong = await login('wrong-int@example.com', { sub: 'sub_int_wrong', name: 'Wrong Int' });
  assert.equal(wrong.status, 303, wrong.text);
  assert.equal((await spacesStore.listPendingInvitesByEmail('bob-int@example.com')).length, 1);
  const wrongUser = await spacesStore.getUserByEmail('wrong-int@example.com');
  assert.equal(await spacesStore.getMembership('ws_int', wrongUser.id), null);

  // Matching email logs in: tenon calls Spaces, which claims the invite.
  const bobLogin = await login('bob-int@example.com', { sub: 'sub_int_bob', name: 'Bob Int' });
  assert.equal(bobLogin.status, 303, bobLogin.text);
  assert.equal(bobLogin.location, '/');
  const bobCookie = bobLogin.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`)).split(';')[0];
  const home = await req('GET', '/', { cookie: bobCookie });
  assert.equal(home.status, 303, home.text);
  assert.equal(home.location, '/w/int/');
  const bob = await spacesStore.getUserByEmail('bob-int@example.com');
  assert.ok(bob);
  const membership = await spacesStore.getMembership('ws_int', bob.id);
  assert.equal(membership.role, 'member');
  const bobUser = await spacesStore.getUser(bob.id);
  assert.ok((bobUser.workspace_ids || []).includes('ws_int'));
  const pending = await spacesStore.listPendingInvitesByEmail('bob-int@example.com');
  assert.equal(pending.length, 0);
  const audit = await spacesStore.listAuditEvents('ws_int', { limit: 100 });
  assert.ok(audit.some((row) => row.action === 'member.add' && row.target === bob.id));
  assert.ok(bobLogin.setCookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`)));
});
