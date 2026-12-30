// End-to-end public crew import through the Tenon MCP tool: tasks MCP ->
// Spaces service endpoint -> Workforce copy. Covers the created counts,
// idempotent retry, one-import-per-workspace, owner/admin auth, reserved
// public workspace guard and service-token rejection.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateApiKey } from '../lib/auth.mjs';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { FIXTURE_COUNTS, seedCrewFixture } from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-crew-mcp-import-'));
const SSO_KEY = 'test-public-crew-mcp-import-sso-key-0123456789abcdef';
const SESSION_SECRET = 'test-public-crew-mcp-import-session-secret-0123456789abcdef';
const SERVICE_KEY = 'test-public-crew-mcp-import-workforce-key-0123456789';

process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

// --- Workforce ---
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_SPACES_SERVICE_KEY = SERVICE_KEY;
process.env.WORKFORCE_DRIFT_INTERVAL_MS = '3600000';
process.env.WORKFORCE_WEBHOOK_INTERVAL_MS = '3600000';
delete process.env.WORKFORCE_SURFACE;
delete process.env.WORKFORCE_SERVICE_TOKEN_KEY;

const { server: wfServer, store: wfStore } = await import('../workforce/server.mjs');
if (!wfServer.listening) await once(wfServer, 'listening');
const wfBase = `http://127.0.0.1:${wfServer.address().port}`;

// --- Spaces ---
process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_TASKS_URL = 'https://tasks.tenon.page';
process.env.SPACES_WORKFORCE_URL = wfBase;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;
delete process.env.SPACES_TENON_URL;

const { server: spacesServer, store: spacesStore } = await import('../spaces/server.mjs');
if (!spacesServer.listening) await once(spacesServer, 'listening');
const spacesBase = `http://127.0.0.1:${spacesServer.address().port}`;

// --- Tenon tasks (auth on; MCP uses workspace bearer keys) ---
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.TENON_STORE = 'sqlite';
process.env.TENON_AUTH = 'google';
process.env.TENON_SURFACE = 'all';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-public-crew-mcp-session-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_PUBLIC_URL = spacesBase;
process.env.SPACES_SSO_KEY = SSO_KEY;
delete process.env.TENON_ALLOWED_EMAILS;

const { server: tasksServer, store: tasksStore } = await import('../server.mjs');
if (!tasksServer.listening) await once(tasksServer, 'listening');
const tasksBase = `http://127.0.0.1:${tasksServer.address().port}`;

after(async () => {
  for (const s of [spacesServer, tasksServer, wfServer]) {
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  }
  try { await spacesStore.close(); } catch { /* ignore */ }
  try { await tasksStore.close(); } catch { /* ignore */ }
  try { await wfStore.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const owner = await tasksStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
const member = await tasksStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
const admin = await tasksStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
await spacesStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await spacesStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
await spacesStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });
await wfStore.upsertUser({ googleSub: 'sub_owner', email: 'owner@example.com', name: 'Owner' });
await wfStore.upsertUser({ googleSub: 'sub_member', email: 'member@example.com', name: 'Member' });
await wfStore.upsertUser({ googleSub: 'sub_admin', email: 'admin@example.com', name: 'Admin' });

// Public workspace (reserved slug), owned by someone else; caller is not a member.
await spacesStore.createWorkspace({ id: 'wf_public', name: 'Public Crew', slug: 'public', ownerUserId: owner.id });
await spacesStore.addMember('wf_public', owner.id, 'owner');
await wfStore.createWorkspace({ id: 'wf_public', name: 'Public Crew', slug: 'public', createdBy: 'test', allowReservedSlug: true });
await wfStore.addMember('wf_public', owner.id, 'owner');
await seedCrewFixture(wfStore.forWorkspace('wf_public'));
await tasksStore.createWorkspace({ id: 'wf_public', name: 'Public Crew', slug: 'public', ownerUserId: owner.id });

// Target the owner administers.
await spacesStore.createWorkspace({ id: 'ws_target', name: 'Target Co', slug: 'target-co', ownerUserId: owner.id });
await spacesStore.addMember('ws_target', owner.id, 'owner');
await wfStore.createWorkspace({ id: 'ws_target', name: 'Target Co', slug: 'target-co', createdBy: 'test' });
await wfStore.addMember('ws_target', owner.id, 'owner');
await tasksStore.createWorkspace({ id: 'ws_target', name: 'Target Co', slug: 'target-co', ownerUserId: owner.id });
// A second admin of the same target workspace, to prove the one-import guard is
// workspace-wide, not just per actor.
await spacesStore.addMember('ws_target', admin.id, 'admin');
await wfStore.addMember('ws_target', admin.id, 'admin');
const rawAdminDb = new DatabaseSync(process.env.TASKS_DB);
rawAdminDb.prepare(
  'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
).run('ws_target', admin.id, 'admin', new Date().toISOString());
rawAdminDb.close();

// Workspace where the key's creator is only a member.
await spacesStore.createWorkspace({ id: 'ws_member', name: 'Member Co', slug: 'member-co', ownerUserId: owner.id });
await spacesStore.addMember('ws_member', member.id, 'member');
await wfStore.createWorkspace({ id: 'ws_member', name: 'Member Co', slug: 'member-co', createdBy: 'test' });
await wfStore.addMember('ws_member', member.id, 'viewer');
await tasksStore.createWorkspace({ id: 'ws_member', name: 'Member Co', slug: 'member-co', ownerUserId: member.id });
const rawTasksDb = new DatabaseSync(process.env.TASKS_DB);
rawTasksDb.prepare("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND user_id = ?")
  .run('ws_member', member.id);
rawTasksDb.close();

// Target whose only Workforce data is the default org row getOrg() creates on first read.
await spacesStore.createWorkspace({ id: 'ws_default_org', name: 'Default Org Co', slug: 'default-org-co', ownerUserId: owner.id });
await spacesStore.addMember('ws_default_org', owner.id, 'owner');
await wfStore.createWorkspace({ id: 'ws_default_org', name: 'Default Org Co', slug: 'default-org-co', createdBy: 'test' });
await wfStore.addMember('ws_default_org', owner.id, 'owner');
await tasksStore.createWorkspace({ id: 'ws_default_org', name: 'Default Org Co', slug: 'default-org-co', ownerUserId: owner.id });
const defaultOrgRow = await wfStore.forWorkspace('ws_default_org').getOrg();
assert.equal(defaultOrgRow.name, 'My company');

// Target that already has a crew (one import per workspace guard).
await spacesStore.createWorkspace({ id: 'ws_full', name: 'Full Co', slug: 'full-co', ownerUserId: owner.id });
await spacesStore.addMember('ws_full', owner.id, 'owner');
await wfStore.createWorkspace({ id: 'ws_full', name: 'Full Co', slug: 'full-co', createdBy: 'test' });
await wfStore.addMember('ws_full', owner.id, 'owner');
await seedCrewFixture(wfStore.forWorkspace('ws_full'));
await tasksStore.createWorkspace({ id: 'ws_full', name: 'Full Co', slug: 'full-co', ownerUserId: owner.id });

async function keyFor(workspaceId, createdBy) {
  const gen = generateApiKey();
  await tasksStore.createApiKey({
    id: `key_${workspaceId}_${gen.prefix}`, workspaceId, keyHash: gen.keyHash,
    prefix: gen.prefix, label: 'agent', createdBy, now: new Date().toISOString(),
  });
  return gen.key;
}

const ownerKey = await keyFor('ws_target', 'owner@example.com');
const adminKey = await keyFor('ws_target', 'admin@example.com');
const fullKey = await keyFor('ws_full', 'owner@example.com');
const publicKey = await keyFor('wf_public', 'owner@example.com');
const memberKey = await keyFor('ws_member', 'member@example.com');
const defaultOrgKey = await keyFor('ws_default_org', 'owner@example.com');

async function req(base, method, pathname, { key, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json };
}

function mcpCall(key, id, name, args = {}) {
  return req(tasksBase, 'POST', '/mcp', {
    key,
    headers: { accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
  });
}

function payloadOf(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

test('MCP tools/list exposes import_public_crew', async () => {
  const res = await req(tasksBase, 'POST', '/mcp', {
    key: ownerKey,
    headers: { accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(res.status, 200, res.text);
  const names = res.json.result.tools.map((t) => t.name);
  assert.ok(names.includes('import_public_crew'));
});

test('import_public_crew copies the public crew into the key workspace and returns what was created', async () => {
  const res = await mcpCall(ownerKey, 2, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, undefined, res.text);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.workspace.slug, 'target-co');
  assert.equal(payload.imported.employees, FIXTURE_COUNTS.employees);
  assert.equal(payload.imported.teams, FIXTURE_COUNTS.teams);
  assert.equal(payload.imported.positions, FIXTURE_COUNTS.positions);
  assert.equal(payload.imported.reporting_lines, FIXTURE_COUNTS.edges_active);
  assert.equal(payload.imported.reporting_edges, FIXTURE_COUNTS.reporting_edges);
  assert.equal(payload.replayed, false);
  assert.ok(payload.transfer_id);

  const wf = wfStore.forWorkspace('ws_target');
  assert.equal((await wf.listEmployees()).length, FIXTURE_COUNTS.employees);
  assert.equal((await wf.listTeams()).length, FIXTURE_COUNTS.teams);
  assert.equal((await wfStore.forWorkspace('wf_public').listEmployees()).length, FIXTURE_COUNTS.employees);

  const retry = await mcpCall(ownerKey, 3, 'import_public_crew');
  assert.equal(retry.json.result.isError, undefined, retry.text);
  const retryPayload = payloadOf(retry.json.result);
  assert.equal(retryPayload.replayed, true);
  assert.equal(retryPayload.transfer_id, payload.transfer_id);
  assert.equal((await wfStore.forWorkspace('ws_target').listEmployees()).length, FIXTURE_COUNTS.employees);
});

test('import_public_crew refuses a second admin with target_has_org, not idempotency_conflict', async () => {
  const res = await mcpCall(adminKey, 7, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, true);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.status, 409);
  assert.equal(payload.code, 'target_has_org');
  assert.equal((await wfStore.forWorkspace('ws_target').listEmployees()).length, FIXTURE_COUNTS.employees);
});

test('import_public_crew succeeds when the target only has the default empty org', async () => {
  const res = await mcpCall(defaultOrgKey, 12, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, undefined, res.text);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.ok, true);
  assert.equal(payload.workspace.slug, 'default-org-co');
  assert.equal(payload.imported.employees, FIXTURE_COUNTS.employees);
  assert.equal(payload.imported.teams, FIXTURE_COUNTS.teams);
  const wf = wfStore.forWorkspace('ws_default_org');
  assert.equal((await wf.listEmployees()).length, FIXTURE_COUNTS.employees);
  assert.equal((await wf.listTeams()).length, FIXTURE_COUNTS.teams);
  assert.equal((await wf.getOrg()).copied_from_workspace_id, 'wf_public');
});

test('import_public_crew refuses a workspace that already has a crew', async () => {
  const res = await mcpCall(fullKey, 4, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, true);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.status, 409);
  assert.equal(payload.code, 'target_has_org');
  assert.match(payload.error, /one import per workspace/i);
});

test('import_public_crew refuses the reserved public workspace', async () => {
  const res = await mcpCall(publicKey, 5, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, true);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.status, 400);
  assert.equal(payload.code, 'same_workspace');
});

test('import_public_crew refuses a key minted by a non-admin member', async () => {
  const res = await mcpCall(memberKey, 6, 'import_public_crew');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.result.isError, true);
  const payload = payloadOf(res.json.result);
  assert.equal(payload.status, 403);
  assert.equal(payload.code, 'forbidden');
});

test('Spaces service import endpoint rejects a missing or sp1 login token', async () => {
  const noToken = await req(spacesBase, 'POST', '/api/service/public-crew/import', {
    headers: { 'content-type': 'application/json', 'idempotency-key': 'svc-test-1' },
    body: { target_workspace_id: 'ws_target' },
  });
  assert.equal(noToken.status, 401);

  const loginToken = signSpacesServiceToken({ sub: 'sub_owner', email: 'owner@example.com' }, SSO_KEY);
  const wrongToken = await req(spacesBase, 'POST', '/api/service/public-crew/import', {
    key: loginToken,
    headers: { 'content-type': 'application/json', 'idempotency-key': 'svc-test-2' },
    body: { target_workspace_id: 'ws_target' },
  });
  assert.equal(wrongToken.status, 401);
});
