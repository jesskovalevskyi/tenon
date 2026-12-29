// End-to-end M0.6: real Spaces + tenon + Workforce over HTTP with SQLite.
// Export bundle has real tasks + Workforce data; purge deletes both services'
// data, the Spaces registry, slug, members and keys, unlists shared agents,
// keeps the top-level tombstone, and leaves wf_default untouched.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken, signSpacesToTenonToken } from '../lib/spaces-sso.mjs';
import { signSpacesToWorkforceOpToken } from '../lib/workforce-sso.mjs';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-int-'));
const SSO_KEY = 'test-spaces-m06-int-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-m06-int-session-secret-0123456789abcdef';
const SERVICE_KEY = 'test-spaces-m06-int-workforce-key-0123456789abcdef';
const TASKS_DB = path.join(tmpDir, 'tasks.sqlite');

process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

// --- tenon.page (auth on so the service routes are mounted; no login needed) ---
process.env.TENON_STORE = 'sqlite';
process.env.TENON_AUTH = 'google';
process.env.TENON_SURFACE = 'ui';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-tenon-m06-session-secret-0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://127.0.0.1';
process.env.TASKS_DB = TASKS_DB;
delete process.env.TENON_ALLOWED_EMAILS;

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

// --- Spaces ---
process.env.SPACES_DB = path.join(tmpDir, 'spaces.sqlite');
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
process.env.SPACES_EXPORT_LIMIT = '10000';

const { server: tenonServer, store: tenonStore } = await import('../server.mjs');
if (!tenonServer.listening) await once(tenonServer, 'listening');
const tenonBase = `http://127.0.0.1:${tenonServer.address().port}`;

const { server: wfServer, store: wfStore } = await import('../workforce/server.mjs');
if (!wfServer.listening) await once(wfServer, 'listening');
const wfBase = `http://127.0.0.1:${wfServer.address().port}`;

process.env.SPACES_TENON_URL = tenonBase;
process.env.SPACES_WORKFORCE_URL = wfBase;
process.env.SPACES_WORKFORCE_SERVICE_KEY = SERVICE_KEY;

const { server: spacesServer, store: spacesStore } = await import('../spaces/server.mjs');
if (!spacesServer.listening) await once(spacesServer, 'listening');
const spacesBase = `http://127.0.0.1:${spacesServer.address().port}`;

after(async () => {
  for (const s of [spacesServer, tenonServer, wfServer]) {
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  }
  try { await spacesStore.close(); } catch { /* ignore */ }
  try { await tenonStore.close(); } catch { /* ignore */ }
  try { await wfStore.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined, base = spacesBase } = {}) {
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
    headers: { origin: tenonBase, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie);
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token, user: session.json.user };
}

function taskFields(extra = {}) {
  return {
    title: 'Task',
    outcome: 'Outcome',
    acceptance: 'Acceptance',
    state: 'scheduled',
    project: null,
    goal_id: null,
    owner_agent: null,
    next_check_at: new Date().toISOString(),
    condition: null,
    timeout_at: null,
    needs_by: null,
    links: '[]',
    last_checked_at: null,
    created_by: 'seed',
    ...extra,
  };
}

function itemFields(id, actor = 'seed', now = new Date().toISOString()) {
  return {
    id, actor, now,
    headline: 'Headline',
    question: 'Question?',
    context: null,
    options: '[]',
    kind: 'info',
    recommendation: null,
    needs_by: null,
    if_missed: null,
    amount: null,
    links: '[]',
    dedupeKey: null,
    queue_task_id: null,
    source: 'seed',
  };
}

// Seed users and workspaces in all three stores.
const owner = await spacesStore.upsertUser({ googleSub: 'sub_int_owner', email: 'int-owner@example.com', name: 'Owner' });
await tenonStore.upsertUser({ googleSub: 'sub_int_owner', email: 'int-owner@example.com', name: 'Owner' });
await wfStore.upsertUser({ googleSub: 'sub_int_owner', email: 'int-owner@example.com', name: 'Owner' });

await spacesStore.createWorkspace({ id: 'ws_purge', name: 'Purge Int', slug: 'purge-int', ownerUserId: owner.id });
await tenonStore.createWorkspace({ id: 'ws_purge', name: 'Purge Int', slug: 'purge-int', ownerUserId: owner.id, createdBy: 'seed' });
await wfStore.createWorkspace({ id: 'ws_purge', name: 'Purge Int', slug: 'purge-int', ownerUserId: owner.id, createdBy: 'seed' });

// Untouched control workspaces.
await spacesStore.createWorkspace({ id: 'wf_default', name: 'WF Default', slug: 'wf-default', ownerUserId: owner.id });
await wfStore.ensureDefaultWorkspace();

const at = '2026-12-28T00:00:00.000Z';
const tws = tenonStore.forWorkspace('ws_purge');
await tws.createGoal({
  id: 'goal_int_1', title: 'Goal 1', outcome: 'Outcome', status_note: null,
  next_steps: null, context_ref: 'owner/ctx_1', state: 'active', owner_agent: null,
  target_date: null, actor: 'seed', now: at,
});
await tws.createTask({
  id: 'task_int_1',
  fields: taskFields({ title: 'Task 1', goal_id: 'goal_int_1' }),
  actor: 'seed',
  now: at,
});
await tws.createActionItem('task_int_1', itemFields('ai_int_1'));
await tenonStore.createApiKey({
  id: 'key_int', workspaceId: 'ws_purge', keyHash: 'hash_int', prefix: 'tnn_int',
  label: 'seed', createdBy: 'seed', now: at,
});
// Control task data in ws_default that must survive.
const twsDefault = tenonStore.forWorkspace('ws_default');
await twsDefault.createGoal({
  id: 'goal_default_1', title: 'Default Goal', outcome: 'Outcome', status_note: null,
  next_steps: null, context_ref: null, state: 'active', owner_agent: null,
  target_date: null, actor: 'seed', now: at,
});
await twsDefault.createTask({
  id: 'task_default_1',
  fields: taskFields({ title: 'Default Task', goal_id: 'goal_default_1' }),
  actor: 'seed',
  now: at,
});

const wfRepo = wfStore.forWorkspace('ws_purge');
await wfRepo.seedDefaultOrg({ reset: true });
const seededTeams = await wfRepo.listTeams();
await wfRepo.createEmployee({
  display_name: 'Ada', title: 'Agent', role_key: null, team_id: seededTeams[0].id,
  context_ref: 'owner/ctx_2',
}, { actor: 'seed' });
await wfStore.publishPublicOrg({
  slug: 'purge-public', workspaceId: 'ws_purge', name: 'Purge Int', actor: 'seed',
});
// Shared agents: one owned by the purged workspace, one by wf_default.
wfStore.db.exec(`
CREATE TABLE IF NOT EXISTS shared_agents (
  id TEXT PRIMARY KEY, owner_workspace_id TEXT NOT NULL, name TEXT,
  listed INTEGER DEFAULT 1, unlisted_at TEXT, unlisted_by_purge_id TEXT
);
`);
wfStore.db.prepare('INSERT INTO shared_agents (id, owner_workspace_id, name, listed) VALUES (?,?,?,1)')
  .run('sha_purge', 'ws_purge', 'Purge shared');
wfStore.db.prepare('INSERT INTO shared_agents (id, owner_workspace_id, name, listed) VALUES (?,?,?,1)')
  .run('sha_default', 'wf_default', 'Default shared');
// wf_default must remain untouched.
await wfStore.forWorkspace('wf_default').seedDefaultOrg({ reset: true });

const ownerLogin = await ssoLogin('sub_int_owner', 'int-owner@example.com');

test('SEC-07: service purge fails closed when the workspace exists and actor is not owner', async () => {
  const tenonToken = signSpacesToTenonToken({
    op: 'purge', actor_user_id: 'usr_nobody', actor_email: 'nobody@example.com',
    workspace_id: 'ws_purge', purge_id: 'purge_sec07',
  }, SSO_KEY);
  const t = await req('POST', '/api/service/workspaces/ws_purge/purge', {
    base: tenonBase,
    headers: { authorization: `Bearer ${tenonToken}` },
    body: { purge_id: 'purge_sec07' },
  });
  assert.equal(t.status, 403, t.text);
  assert.equal(t.json.code, 'forbidden');

  const wfToken = signSpacesToWorkforceOpToken({
    op: 'purge', actor_user_id: 'usr_nobody', actor_email: 'nobody@example.com',
    workspace_id: 'ws_purge', purge_id: 'purge_sec07',
  }, SERVICE_KEY);
  const w = await req('POST', '/api/org/purge', {
    base: wfBase,
    headers: { authorization: `Bearer ${wfToken}` },
    body: { purge_id: 'purge_sec07' },
  });
  assert.equal(w.status, 403, w.text);
  assert.equal(w.json.code, 'forbidden');
});

test('SEC-02: Workforce API key auth rejects a workspace marked purging', async () => {
  await wfStore.createWorkspace({
    id: 'ws_keyauth_wf', name: 'Key Auth WF', slug: 'key-auth-wf', ownerUserId: owner.id, createdBy: 'seed',
  });
  const generated = generateApiKey();
  await wfStore.createApiKey({
    id: 'key_purge_auth_wf', workspaceId: 'ws_keyauth_wf', keyHash: generated.keyHash,
    prefix: generated.prefix, label: 'k', createdBy: 'seed', now: at,
  });
  const ok = await req('GET', '/api/sync/org', {
    base: wfBase, headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.ok(ok.status !== 401 && ok.status !== 403, `key accepted before purge: ${ok.status} ${ok.text}`);
  wfStore.db.prepare('UPDATE workspaces SET purging_at = ? WHERE id = ?')
    .run(new Date().toISOString(), 'ws_keyauth_wf');
  const denied = await req('GET', '/api/sync/org', {
    base: wfBase, headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.equal(denied.status, 401, denied.text);
});

test('export bundle contains real tasks + Workforce data and Context4 pointers', async () => {
  const getRes = await req('GET', '/api/workspaces/ws_purge/export', { cookie: ownerLogin.cookie });
  assert.equal(getRes.status, 405, getRes.text);
  const res = await req('POST', '/api/workspaces/ws_purge/export', {
    cookie: ownerLogin.cookie,
    headers: { 'x-csrf-token': ownerLogin.csrf },
    body: {},
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.json.tasks.goals.length, 2, 'seed goal + Misc');
  assert.equal(res.json.tasks.tasks.length, 1);
  assert.equal(res.json.tasks.action_items.length, 1);
  assert.equal(res.json.workforce.employees.length, 7, '6 seeded + 1 created');
  assert.ok(res.json.workforce.teams.length >= 3);
  assert.deepEqual(
    res.json.context4.pointers.map((p) => p.context_ref).sort(),
    ['owner/ctx_1', 'owner/ctx_2'],
  );
  assert.equal(res.json.context4.exported, false);
  assert.ok(res.json.counts.tasks.goals === 2);
  assert.ok(res.json.counts.workforce.employees === 7);
});

test('purge through real tenon and Workforce deletes data, registry and slug; tombstone survives', async () => {
  // Archive first, then purge without delete_now.
  const archive = await req('POST', '/api/workspaces/ws_purge/archive', {
    cookie: ownerLogin.cookie,
    headers: { 'x-csrf-token': ownerLogin.csrf },
    body: { confirm_slug: 'purge-int' },
  });
  assert.equal(archive.status, 200, archive.text);

  // Fresh re-auth (recorded server-side on this session).
  const { hashSessionId, verifySessionCookieValue } = await import('../lib/auth.mjs');
  const sessionId = verifySessionCookieValue(ownerLogin.cookie.split('=')[1], SESSION_SECRET);
  await spacesStore.markSessionReauth(hashSessionId(sessionId), { now: new Date().toISOString() });

  const res = await req('DELETE', '/api/workspaces/ws_purge?confirm=purge-int', {
    cookie: ownerLogin.cookie,
    headers: { 'x-csrf-token': ownerLogin.csrf },
    body: {},
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.purged, true);
  const purgeId = res.json.purge_id;
  assert.ok(purgeId && purgeId.startsWith('purge_'));
  assert.equal(res.json.counts.tasks.goals, 2);
  assert.equal(res.json.counts.tasks.tasks, 1);
  assert.equal(res.json.counts.workforce.employees, 7);
  assert.equal(res.json.counts.shared_agents_unlisted, 1);

  // Spaces registry gone.
  assert.equal(await spacesStore.resolveWorkspace('ws_purge'), null);
  assert.equal(await spacesStore.getSlug('purge-int'), null);
  assert.equal((await spacesStore.listMembers('ws_purge')).length, 0);
  const tombstone = await spacesStore.getWorkspaceTombstone('ws_purge');
  assert.equal(tombstone.status, 'deleted');
  assert.equal(tombstone.counts.workforce.employees, 7);

  // tenon data + keys gone.
  const tenonAfter = tenonStore.forWorkspace('ws_purge').exportData();
  assert.equal(tenonAfter.goals.length, 0);
  assert.equal(tenonAfter.tasks.length, 0);
  assert.equal(tenonAfter.action_items.length, 0);
  assert.equal(tenonStore.listApiKeys('ws_purge').length, 0);

  // Workforce data gone, public org gone, shared agent unlisted (not deleted).
  const wfAfter = await wfStore.readOrgData('ws_purge');
  assert.equal(wfAfter.org, null);
  assert.equal(wfAfter.employees.length, 0);
  assert.equal(wfAfter.teams.length, 0);
  assert.equal(wfAfter.positions.length, 0);
  assert.equal(wfAfter.reporting_edges.length, 0);
  assert.equal(await wfStore.getPublication('ws_purge'), null);
  const sharedPurge = wfStore.db.prepare('SELECT * FROM shared_agents WHERE id = ?').get('sha_purge');
  assert.ok(sharedPurge, 'shared agent definition is kept');
  assert.equal(sharedPurge.listed, 0);
  assert.equal(sharedPurge.unlisted_by_purge_id, purgeId);
  const sharedDefault = wfStore.db.prepare('SELECT * FROM shared_agents WHERE id = ?').get('sha_default');
  assert.equal(sharedDefault.listed, 1);
});

test('wf_default and ws_default are untouched', async () => {
  const wfDefault = await wfStore.forWorkspace('wf_default').exportData({ id: 'wf_default', name: 'Default', slug: 'default' });
  assert.ok(wfDefault.org);
  assert.equal(wfDefault.employees.length, 6);
  assert.ok(wfDefault.teams.length >= 3);
  const tenonDefault = tenonStore.forWorkspace('ws_default').exportData();
  assert.equal(tenonDefault.goals.length, 2, 'seed goal + Misc');
  assert.equal(tenonDefault.tasks.length, 1);
  assert.ok(await spacesStore.resolveWorkspace('wf_default'));
});
