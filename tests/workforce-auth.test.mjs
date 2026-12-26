import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-auth-'));
const fake = createFakeOidc();
const SERVICE_TOKEN_KEY = 'test-workforce-service-token-key-0123456789';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://crew.test';
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function login(email, claims = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = cookieFrom(start, '__Host-wf_oidc');
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, { email, email_verified: true, ...claims });
  const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc,
  });
  const cookie = cookieFrom(res, '__Host-wf_session');
  return { res, cookie };
}

test('open signup creates a workspace, org, owner membership and host-only session', async () => {
  const { res, cookie } = await login('jane.doe@example.com', { sub: 'sub_jane', name: 'Jane Doe' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/jane-doe/');
  assert.ok(cookie);
  const rawSession = res.setCookies.find((c) => c.startsWith('__Host-wf_session='));
  assert.ok(rawSession);
  assert.match(rawSession, /Secure/);
  assert.match(rawSession, /HttpOnly/);
  assert.match(rawSession, /SameSite=Lax/);
  assert.match(rawSession, /Path=\//);
  assert.ok(!/Domain=/i.test(rawSession), 'host-only cookie must not set Domain');

  const user = await store.getUserByEmail('jane.doe@example.com');
  assert.ok(user);
  const memberships = await store.listUserWorkspaces(user.id);
  assert.equal(memberships.length, 1);
  assert.equal(memberships[0].role, 'owner');
  assert.equal(memberships[0].workspace.slug, 'jane-doe');

  const orgPage = await req('GET', '/w/jane-doe/', { cookie });
  assert.equal(orgPage.status, 200, orgPage.text);
  assert.ok(orgPage.text.includes('Jane Doe'));
  assert.ok(orgPage.text.includes('Org chart'));

  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json.auth, 'session');
  assert.equal(session.json.role, 'owner');
  assert.ok(session.json.csrf_token);

  const org = await req('GET', '/api/org', { cookie });
  assert.equal(org.status, 200, org.text);
  assert.equal(org.json.org.name, "Jane Doe's workspace");

  // Unauthenticated API is rejected.
  const anon = await req('GET', '/api/org');
  assert.equal(anon.status, 401);
});

test('API writes require CSRF; UI forms require CSRF; workspace isolation holds', async () => {
  const jane = await login('jane.doe@example.com', { sub: 'sub_jane', name: 'Jane Doe' });
  assert.ok(jane.cookie);
  const session = await req('GET', '/api/session', { cookie: jane.cookie });
  const csrf = session.json.csrf_token;

  const noCsrf = await req('POST', '/api/teams', { cookie: jane.cookie, body: { name: 'No CSRF' } });
  assert.equal(noCsrf.status, 403, noCsrf.text);

  const team = await req('POST', '/api/teams', {
    cookie: jane.cookie,
    headers: { 'x-csrf-token': csrf },
    body: { name: 'Research', charter: 'Find the evidence.' },
  });
  assert.equal(team.status, 201, team.text);
  const teamId = team.json.team.id;

  const position = await req('POST', '/api/positions', {
    cookie: jane.cookie,
    headers: { 'x-csrf-token': csrf },
    body: { team_id: teamId, title: 'Researcher', role_key: 'researcher' },
  });
  assert.equal(position.status, 201, position.text);

  const employee = await req('POST', '/api/employees', {
    cookie: jane.cookie,
    headers: { 'x-csrf-token': csrf },
    body: { display_name: 'Alice', title: 'Researcher', team_id: teamId, position_id: position.json.position.id },
  });
  assert.equal(employee.status, 201, employee.text);
  assert.equal(employee.json.employee.state, 'draft');

  // Second Google account gets its own workspace and cannot read Jane's.
  const bob = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
  assert.equal(bob.res.status, 303, bob.res.text);
  assert.equal(bob.res.location, '/w/bob/');
  const bobSession = await req('GET', '/api/session', { cookie: bob.cookie });
  assert.equal(bobSession.status, 200, bobSession.text);
  assert.equal(bobSession.json.workspace.slug, 'bob');

  const bobOwn = await req('GET', '/api/org/chart', { cookie: bob.cookie });
  assert.equal(bobOwn.status, 200, bobOwn.text);
  assert.equal(bobOwn.json.counts.employees, 0);

  const bobCrossUi = await req('GET', '/w/jane-doe/', { cookie: bob.cookie });
  assert.equal(bobCrossUi.status, 404, bobCrossUi.text);

  const bobCrossApi = await req('GET', '/api/org/chart', {
    cookie: bob.cookie,
    headers: { 'x-workforce-workspace': 'jane-doe' },
  });
  assert.equal(bobCrossApi.status, 404, bobCrossApi.text);

  const bobCrossWrite = await req('POST', '/api/teams', {
    cookie: bob.cookie,
    headers: { 'x-workforce-workspace': 'jane-doe', 'x-csrf-token': bobSession.json.csrf_token },
    body: { name: 'Injected' },
  });
  assert.equal(bobCrossWrite.status, 404, bobCrossWrite.text);

  // UI form: no CSRF is 403; with CSRF creates the position.
  const formNoCsrf = await req('POST', '/w/jane-doe/positions', {
    cookie: jane.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'title=NoCsrf&team_id=' + encodeURIComponent(teamId),
  });
  assert.equal(formNoCsrf.status, 403, formNoCsrf.text);

  const form = await req('POST', '/w/jane-doe/positions', {
    cookie: jane.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, title: 'Form Seat', team_id: teamId, role_key: 'writer' }).toString(),
  });
  assert.equal(form.status, 303, form.text);
  assert.match(form.location, /^\/w\/jane-doe\/\?flash=position_created/);

  const orgPage = await req('GET', '/w/jane-doe/', { cookie: jane.cookie });
  assert.ok(orgPage.text.includes('Form Seat'));
  assert.ok(orgPage.text.includes('Alice'));

  // Logout revokes the session.
  const logout = await req('POST', '/logout', {
    cookie: jane.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf }).toString(),
  });
  assert.equal(logout.status, 303, logout.text);
  const afterLogout = await req('GET', '/w/jane-doe/', { cookie: jane.cookie });
  assert.equal(afterLogout.status, 303);
  assert.match(afterLogout.location, /^\/login/);
});

test('SSO service token verifies signature/audience/expiry and creates membership', async () => {
  const claims = {
    sub: 'sub_sso',
    email: 'sso@example.com',
    name: 'SSO User',
    workspace_id: 'ws_shared',
    workspace_slug: 'shared',
    workspace_name: 'Shared Co',
    role: 'admin',
  };
  const token = signWorkforceServiceToken(claims, SERVICE_TOKEN_KEY);
  const res = await req('GET', `/auth/sso?token=${encodeURIComponent(token)}`);
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/shared/');
  const cookie = cookieFrom(res, '__Host-wf_session');
  assert.ok(cookie);

  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json.role, 'admin');
  assert.equal(session.json.workspace.id, 'ws_shared');
  assert.equal(session.json.workspace.slug, 'shared');

  const org = await req('GET', '/api/org', { cookie });
  assert.equal(org.status, 200, org.text);
  assert.equal(org.json.org.name, 'Shared Co');

  const page = await req('GET', '/w/shared/', { cookie });
  assert.equal(page.status, 200, page.text);
  assert.ok(page.text.includes('Shared Co'));

  // Tampered signature, wrong audience, and expired token are rejected.
  const badSig = await req('GET', `/auth/sso?token=${encodeURIComponent(`${token.slice(0, -2)}xx`)}`);
  assert.equal(badSig.status, 401, badSig.text);
  const wrongAud = signWorkforceServiceToken({ ...claims, aud: 'tasks' }, SERVICE_TOKEN_KEY);
  const badAud = await req('GET', `/auth/sso?token=${encodeURIComponent(wrongAud)}`);
  assert.equal(badAud.status, 401, badAud.text);
  const expired = signWorkforceServiceToken({ ...claims, exp: Math.floor(Date.now() / 1000) - 10 }, SERVICE_TOKEN_KEY);
  const badExp = await req('GET', `/auth/sso?token=${encodeURIComponent(expired)}`);
  assert.equal(badExp.status, 401, badExp.text);

  // A viewer cannot export or import.
  const viewerToken = signWorkforceServiceToken({ ...claims, sub: 'sub_viewer', email: 'viewer@example.com', role: 'viewer' }, SERVICE_TOKEN_KEY);
  const viewerRes = await req('GET', `/auth/sso?token=${encodeURIComponent(viewerToken)}`);
  assert.equal(viewerRes.status, 303, viewerRes.text);
  const viewerCookie = cookieFrom(viewerRes, '__Host-wf_session');
  const viewerSession = await req('GET', '/api/session', { cookie: viewerCookie });
  assert.equal(viewerSession.json.role, 'viewer');
  const exportDenied = await req('GET', '/api/export', { cookie: viewerCookie });
  assert.equal(exportDenied.status, 403, exportDenied.text);
});
