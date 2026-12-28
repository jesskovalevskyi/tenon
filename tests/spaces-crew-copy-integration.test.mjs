// End-to-end M0.2 check: a Spaces session calls the real Workforce service over HTTP
// with a svc1 token; Workforce re-checks both memberships and copies the 14/6/20 fixture
// into the target workspace.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import {
  FIXTURE_COUNTS,
  hashOrgData,
  seedCrewFixture,
} from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-crew-copy-int-'));
const SSO_KEY = 'test-integration-spaces-sso-key-0123456789abcdef';
const SESSION_SECRET = 'test-integration-spaces-session-secret-0123456789abcdef';
const SERVICE_KEY = 'test-integration-spaces-workforce-key-0123456789';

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
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

const owner = await spacesStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const admin = await spacesStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
const member = await spacesStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
await wfStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await wfStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
await wfStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });

await spacesStore.createWorkspace({ id: 'wf_default', name: 'Default', slug: 'default', ownerUserId: owner.id });
await spacesStore.createWorkspace({ id: 'ws_b', name: 'B', slug: 'b', ownerUserId: owner.id });
await spacesStore.createWorkspace({ id: 'ws_has_org', name: 'Has Org', slug: 'has-org', ownerUserId: owner.id });
await spacesStore.createWorkspace({ id: 'ws_admin', name: 'Admin target', slug: 'admin-target', ownerUserId: owner.id });
for (const ws of ['wf_default', 'ws_b', 'ws_has_org', 'ws_admin']) {
  await spacesStore.addMember(ws, admin.id, 'admin');
  await spacesStore.addMember(ws, member.id, 'member');
}

await wfStore.createWorkspace({ id: 'ws_b', name: 'B', slug: 'b', createdBy: 'test' });
await wfStore.createWorkspace({ id: 'ws_has_org', name: 'Has Org', slug: 'has-org', createdBy: 'test' });
await wfStore.createWorkspace({ id: 'ws_admin', name: 'Admin target', slug: 'admin-target', createdBy: 'test' });
await wfStore.addMember('wf_default', owner.id, 'owner');
await wfStore.addMember('wf_default', admin.id, 'admin');
await wfStore.addMember('ws_b', owner.id, 'owner');
await wfStore.addMember('ws_b', admin.id, 'admin');
await wfStore.addMember('ws_has_org', owner.id, 'owner');
await wfStore.addMember('ws_admin', owner.id, 'owner');
await wfStore.addMember('ws_admin', admin.id, 'admin');

await seedCrewFixture(wfStore.forWorkspace('wf_default'));
await seedCrewFixture(wfStore.forWorkspace('ws_has_org'));

const ownerAuth = await ssoLogin('sub_owner', 'owner@example.com');
const adminAuth = await ssoLogin('sub_admin', 'admin@example.com');
const memberAuth = await ssoLogin('sub_member', 'member@example.com');

function copyCall(who, workspaceRef, body, idempotencyKey = null) {
  const headers = { 'x-csrf-token': who.csrf };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return req('POST', `/api/workspaces/${workspaceRef}/crews/copy`, {
    cookie: who.cookie,
    headers,
    body,
  });
}

test('Spaces -> real Workforce: dry run, actual copy, provenance, audit both, idempotent retry', async () => {
  const sourceBefore = await wfStore.readOrgData('wf_default');
  const sourceHash = hashOrgData(sourceBefore);

  const dry = await copyCall(ownerAuth, 'ws_b', { from_workspace_id: 'wf_default', dry_run: true });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.json.dry_run, true);
  assert.deepEqual(dry.json.counts, { org: 1, ...FIXTURE_COUNTS });
  assert.equal((await wfStore.readOrgData('ws_b')).org, null);

  const actual = await copyCall(ownerAuth, 'ws_b', {
    from_workspace_id: 'wf_default',
    name: 'Integration Copy',
  }, 'integration-key-1');
  assert.equal(actual.status, 201, actual.text);
  assert.equal(actual.json.ok, true);
  assert.equal(actual.json.counts.employees, 14);
  assert.equal(actual.json.name, 'Integration Copy');
  assert.equal(actual.json.workspace.id, 'ws_b');
  assert.equal(actual.json.from_workspace.id, 'wf_default');

  const target = await wfStore.readOrgData('ws_b');
  assert.equal(target.org.name, 'Integration Copy');
  assert.equal(target.teams.length, 6);
  assert.equal(target.positions.length, 14);
  assert.equal(target.employees.length, 14);
  assert.equal(target.reporting_edges.length, 20);
  assert.equal(target.employees.filter((e) => e.state === 'draft').length, 14);
  assert.equal(target.employees.filter((e) => e.agent_handle === null).length, 14);
  const ada = target.employees.find((e) => e.copied_from_employee_id === 'emp_01');
  assert.equal(ada.source_agent_handle, 'ada');
  assert.equal(ada.copied_from_workspace_id, 'wf_default');
  assert.equal(ada.budget_used_usd, null);
  assert.equal(
    Buffer.from(ada.instructions, 'utf8').equals(
      Buffer.from(sourceBefore.employees.find((e) => e.id === 'emp_01').instructions, 'utf8'),
    ),
    true,
  );
  assert.equal(hashOrgData(await wfStore.readOrgData('wf_default')), sourceHash);
  assert.equal((await wfStore.listAuditEvents('wf_default')).length, 1);
  assert.equal((await wfStore.listAuditEvents('ws_b')).length, 1);

  const retry = await copyCall(ownerAuth, 'ws_b', {
    from_workspace_id: 'wf_default',
    name: 'Integration Copy',
  }, 'integration-key-1');
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.replayed, true);
  assert.equal(retry.json.transfer_id, actual.json.transfer_id);
  assert.equal((await wfStore.readOrgData('ws_b')).employees.length, 14);
  assert.equal((await wfStore.listAuditEvents('ws_b')).length, 1);
});

test('Spaces -> real Workforce: target with org is 409, non-admin is 403', async () => {
  const before = hashOrgData(await wfStore.readOrgData('ws_has_org'));
  const occupied = await copyCall(ownerAuth, 'ws_has_org', { from_workspace_id: 'wf_default' });
  assert.equal(occupied.status, 409, occupied.text);
  assert.equal(occupied.json.code, 'target_has_org');
  assert.equal(hashOrgData(await wfStore.readOrgData('ws_has_org')), before);

  const nonAdmin = await copyCall(memberAuth, 'ws_b', { from_workspace_id: 'wf_default' });
  assert.equal(nonAdmin.status, 403, nonAdmin.text);
  assert.equal(nonAdmin.json.code, 'forbidden');
});

test('Spaces -> real Workforce: admin in both workspaces can copy', async () => {
  const res = await copyCall(adminAuth, 'ws_admin', { from_workspace_id: 'wf_default', dry_run: true });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.dry_run, true);
});
