// Public crew preview + one-click import: a signed-in non-member reads /w/public
// and imports the crew into a new workspace they own, reusing the Workforce copy
// primitive. Covers CSRF, idempotency and source immutability.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { FIXTURE_COUNTS, seedCrewFixture } from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-public-crew-'));
const SSO_KEY = 'test-public-crew-spaces-sso-key-0123456789abcdef';
const SESSION_SECRET = 'test-public-crew-spaces-session-secret-0123456789abcdef';
const SERVICE_KEY = 'test-public-crew-spaces-workforce-key-0123456789';

process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_SPACES_SERVICE_KEY = SERVICE_KEY;
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_SURFACE;

const { server: wfServer, store: wfStore } = await import('../workforce/server.mjs');
if (!wfServer.listening) await once(wfServer, 'listening');
process.env.SPACES_WORKFORCE_URL = `http://127.0.0.1:${wfServer.address().port}`;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;

const { server: spacesServer, store: spacesStore } = await import('../spaces/server.mjs');
if (!spacesServer.listening) await once(spacesServer, 'listening');
const base = `http://127.0.0.1:${spacesServer.address().port}`;

after(async () => {
  spacesServer.closeAllConnections?.();
  await new Promise((resolve) => spacesServer.close(resolve));
  wfServer.closeAllConnections?.();
  await new Promise((resolve) => wfServer.close(resolve));
  try { await spacesStore.close(); } catch { /* ignore */ }
  try { await wfStore.close(); } catch { /* ignore */ }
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
    text,
    json,
    headers: res.headers,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email) {
  const token = signSpacesServiceToken({ sub, email, name: email.split('@')[0] }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

const owner = await spacesStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const caller = await spacesStore.upsertUser({ googleSub: 'sub_caller', email: 'caller@example.com', name: 'Caller' });
await wfStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await wfStore.upsertUser({ googleSub: 'sub_caller', email: 'caller@example.com', name: 'Caller' });

// Public workspace: owned by someone else; caller is not a member.
await spacesStore.createWorkspace({ id: 'wf_public', name: 'Public Crew', slug: 'public', ownerUserId: owner.id });
await spacesStore.addMember('wf_public', owner.id, 'owner');
await wfStore.createWorkspace({ id: 'wf_public', name: 'Public Crew', slug: 'public', createdBy: 'test' });
await wfStore.addMember('wf_public', owner.id, 'owner');
await seedCrewFixture(wfStore.forWorkspace('wf_public'));

// A workspace caller already administers, for the "target workspace" path.
await spacesStore.createWorkspace({ id: 'ws_caller', name: 'Caller Co', slug: 'caller-co', ownerUserId: caller.id });
await wfStore.createWorkspace({ id: 'ws_caller', name: 'Caller Co', slug: 'caller-co', createdBy: 'test' });
await wfStore.addMember('ws_caller', caller.id, 'owner');

const callerAuth = await ssoLogin('sub_caller', 'caller@example.com');

test('signed-out /w/public redirects to login', async () => {
  const r = await req('GET', '/w/public');
  assert.equal(r.status, 303);
  assert.match(r.location, /^\/login\?redirect_to=%2Fw%2Fpublic$/);
});

test('signed-in non-member sees the read-only public crew preview', async () => {
  const r = await req('GET', '/w/public', { cookie: callerAuth.cookie });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /Public crew/);
  assert.match(r.text, /Import this crew/);
  assert.match(r.text, /Read-only preview/);
  assert.match(r.text, /Chief of Staff/);
  assert.match(r.text, /14 roles/);
});

test('import requires CSRF and a session', async () => {
  const noCsrf = await req('POST', '/w/public/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _idempotency_key: 'csrf-test', name: 'No CSRF' }).toString(),
  });
  assert.equal(noCsrf.status, 403);

  const noSession = await req('POST', '/w/public/import', {
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: callerAuth.csrf, _idempotency_key: 'csrf-test' }).toString(),
  });
  assert.equal(noSession.status, 401);
});

test('one-click import creates a workspace and copies the crew; retry is idempotent', async () => {
  const key = 'one-click-key-1';
  const body = new URLSearchParams({
    _csrf: callerAuth.csrf,
    _idempotency_key: key,
    name: 'Imported Crew',
    target_workspace_id: '',
  }).toString();
  const first = await req('POST', '/w/public/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  assert.equal(first.status, 303, first.text);
  assert.match(first.location, /^\/w\/[^/]+\?flash=crew_imported$/);
  const slug = decodeURIComponent(first.location.split('?')[0].split('/').pop());
  const ws = await spacesStore.resolveWorkspace(slug);
  assert.ok(ws, 'import created a workspace');
  const member = await spacesStore.getMembership(ws.id, callerAuth.user.id);
  assert.equal(member.role, 'owner');
  const wf = wfStore.forWorkspace(ws.id);
  assert.equal((await wf.listEmployees()).length, FIXTURE_COUNTS.employees);
  assert.equal((await wf.listTeams()).length, FIXTURE_COUNTS.teams);
  assert.equal((await wf.listPositions()).length, FIXTURE_COUNTS.positions);
  // F2: imported employees always land as drafts, whatever the source state was.
  for (const e of await wf.listEmployees()) {
    assert.equal(e.state, 'draft');
    assert.equal(e.agent_handle, null);
    assert.equal(e.desired_state, 'draft');
    assert.equal(e.reported_state, null);
    assert.equal(e.sync_state, 'pending');
  }
  // F9: import stays on the authenticated /api surface with no wildcard ACAO.
  assert.equal(first.headers.get('access-control-allow-origin'), null);

  // Retry with the same key: same workspace, no second workspace, transfer replayed.
  const retry = await req('POST', '/w/public/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  assert.equal(retry.status, 303, retry.text);
  assert.equal(retry.location.split('?')[0], `/w/${encodeURIComponent(ws.slug)}`);
  const workspaces = await spacesStore.listUserWorkspaces(callerAuth.user.id);
  const named = workspaces.filter((m) => m.workspace && m.workspace.slug === ws.slug);
  assert.equal(named.length, 1);

  // Source public crew is unchanged.
  assert.equal((await wfStore.forWorkspace('wf_public').listEmployees()).length, FIXTURE_COUNTS.employees);
});

test('import into an existing owned target workspace works', async () => {
  const key = 'existing-target-key-1';
  const body = new URLSearchParams({
    _csrf: callerAuth.csrf,
    _idempotency_key: key,
    name: '',
    target_workspace_id: 'ws_caller',
  }).toString();
  const r = await req('POST', '/w/public/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  assert.equal(r.status, 303, r.text);
  assert.equal(r.location, '/w/caller-co?flash=crew_imported');
  assert.equal((await wfStore.forWorkspace('ws_caller').listEmployees()).length, FIXTURE_COUNTS.employees);
});

test('API preview and import are signed-in, CSRF-protected and idempotent', async () => {
  const preview = await req('GET', '/api/public/crew', { cookie: callerAuth.cookie });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.crew.employees.length, FIXTURE_COUNTS.employees);

  const noCsrf = await req('POST', '/api/public/crew/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'idempotency-key': 'api-key-1' },
    body: { name: 'API Crew' },
  });
  assert.equal(noCsrf.status, 403);

  const created = await req('POST', '/api/public/crew/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'x-csrf-token': callerAuth.csrf, 'idempotency-key': 'api-key-1' },
    body: { name: 'API Crew' },
  });
  assert.equal(created.status, 201, created.text);
  assert.ok(!created.json.replayed);
  assert.equal(created.headers.get('access-control-allow-origin'), null);
  const wsId = created.json.workspace.id;

  const replay = await req('POST', '/api/public/crew/import', {
    cookie: callerAuth.cookie,
    headers: { origin: base, 'x-csrf-token': callerAuth.csrf, 'idempotency-key': 'api-key-1' },
    body: { name: 'API Crew' },
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.workspace.id, wsId);
});
