// Open signup suite on SQLite: a Google account with no memberships gets a personal
// workspace. Kept in its own file/process so the login rate limiter is independent.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-open-signup-'));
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
delete process.env.TENON_ALLOWED_EMAILS;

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

async function req(method, pathname, { cookie } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + pathname, { method, headers, redirect: 'manual' });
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

async function login(email, claims, { redirectTo = '/' } = {}) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`);
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, { email, email_verified: true, ...claims });
  return req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
}

test('new account gets a personal workspace, owner membership, audit, and lands in it', async () => {
  const res = await login('jane.doe@example.com', { sub: 'sub_jane' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/jane-doe/');
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);

  const jane = await store.getUserByEmail('jane.doe@example.com');
  assert.ok(jane);
  const memberships = await store.listUserWorkspaces(jane.id);
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0].role, 'owner');
  assert.equal(memberships[0].workspace.slug, 'jane-doe');
  assert.equal(memberships[0].workspace.name, 'Jane Doe');

  const created = (await store.listAuditEvents(null, { limit: 50 }))
    .find((e) => e.action === 'workspace.create' && e.workspace_id === memberships[0].workspace_id);
  assert.ok(created, 'workspace creation is audited');
  assert.equal(created.actor, 'jane.doe@example.com');
  assert.equal(created.metadata.via, 'google_signup');
  assert.equal(created.metadata.slug, 'jane-doe');

  const page = await req('GET', '/w/jane-doe/', { cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /Goals/);
});

test('personal workspace slug collision gets a numeric suffix', async () => {
  const now = new Date().toISOString();
  await store.createWorkspace({
    id: 'ws_carol', name: 'Carol Existing', slug: 'carol', createdBy: 'cli', now,
  });
  await store.createWorkspace({
    id: 'ws_carol_2', name: 'Carol Existing 2', slug: 'carol-2', createdBy: 'cli', now,
  });
  const res = await login('carol@example.com', { sub: 'sub_carol', name: 'Carol New' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/carol-3/');
  const carol = await store.getUserByEmail('carol@example.com');
  const memberships = await store.listUserWorkspaces(carol.id);
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0].workspace.slug, 'carol-3');
  assert.equal(memberships[0].role, 'owner');
});

test('existing member with a membership still goes to their workspace', async () => {
  const now = new Date().toISOString();
  const user = await store.upsertUser({
    googleSub: 'sub_existing', email: 'existing@example.com', name: 'Existing', now,
  });
  await store.createWorkspace({
    id: 'ws_existing', name: 'Existing Co', slug: 'existing-ws',
    ownerUserId: user.id, createdBy: 'cli', now,
  });
  const res = await login('existing@example.com', { sub: 'sub_existing', name: 'Existing' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/');
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  const memberships = await store.listUserWorkspaces(user.id);
  assert.equal(memberships.length, 1, 'no personal workspace is created for an existing member');
  assert.equal(memberships[0].workspace.slug, 'existing-ws');
  const root = await req('GET', '/', { cookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/existing-ws/');
});
