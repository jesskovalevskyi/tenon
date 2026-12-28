// Spaces M0.4 tests: archive/restore role matrix, typed slug, invite revocation,
// hidden/visible list, 409 mutations while archived, audit rows, and the
// service-usage cards on a copied fixture (tasks 0 / workforce 14). SQLite only;
// no live data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { FIXTURE_COUNTS } from './helpers/workforce-crew-fixture.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-archive-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-archive-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-archive-session-secret-0123456789abcdef0123456789';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_TENON_URL = 'https://tenon.page';
process.env.SPACES_WORKFORCE_URL = 'https://crew.tenon.page';
process.env.SPACES_CONTEXT4_URL = 'https://context4.tenon.page';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const testDb = new DatabaseSync(DB_PATH);

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { testDb.close(); } catch { /* ignore */ }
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

async function ssoLogin(sub, email, name = null) {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

function authHeaders(csrf) {
  return { 'x-csrf-token': csrf };
}

async function ensureUser(sub, email, name) {
  return store.upsertUser({ googleSub: sub, email, name });
}

async function makeWorkspace({ id, slug, ownerSub, ownerEmail }) {
  const owner = await ensureUser(ownerSub, ownerEmail, 'Owner');
  await store.createWorkspace({
    id,
    name: slug,
    slug,
    actor: ownerEmail,
    ownerUserId: owner.id,
    auditId: `aud_${id}`,
  });
  return owner;
}

// --- fixtures ---------------------------------------------------------------

const owner = await makeWorkspace({
  id: 'ws_arch', slug: 'archive-me', ownerSub: 'sub_arch_owner', ownerEmail: 'arch-owner@example.com',
});
const admin = await ensureUser('sub_arch_admin', 'arch-admin@example.com', 'Admin');
const member = await ensureUser('sub_arch_member', 'arch-member@example.com', 'Member');
const stranger = await ensureUser('sub_arch_stranger', 'arch-stranger@example.com', 'Stranger');
await store.addMember('ws_arch', admin.id, 'admin');
await store.addMember('ws_arch', member.id, 'member');

const ownerLogin = await ssoLogin('sub_arch_owner', 'arch-owner@example.com', 'Owner');
const adminLogin = await ssoLogin('sub_arch_admin', 'arch-admin@example.com', 'Admin');
const memberLogin = await ssoLogin('sub_arch_member', 'arch-member@example.com', 'Member');
const strangerLogin = await ssoLogin('sub_arch_stranger', 'arch-stranger@example.com', 'Stranger');

// --- role matrix and typed slug --------------------------------------------

test('archive role matrix: owner/admin 200; member 403; stranger 404; unauth 401; CSRF required', async () => {
  const anon = await req('POST', '/api/workspaces/ws_arch/archive', { body: { confirm_slug: 'archive-me' } });
  assert.equal(anon.status, 401);
  const noCsrf = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie, body: { confirm_slug: 'archive-me' },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.code, 'csrf');
  const badOrigin = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie,
    headers: { ...authHeaders(ownerLogin.csrf), origin: 'https://evil.example' },
    body: { confirm_slug: 'archive-me' },
  });
  assert.equal(badOrigin.status, 403);

  for (const login of [memberLogin, strangerLogin]) {
    const res = await req('POST', '/api/workspaces/ws_arch/archive', {
      cookie: login.cookie,
      headers: authHeaders(login.csrf),
      body: { confirm_slug: 'archive-me' },
    });
    if (login === memberLogin) {
      assert.equal(res.status, 403, res.text);
      assert.equal(res.json.code, 'forbidden');
    } else {
      assert.equal(res.status, 404, res.text);
    }
  }

  const wrongSlug = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { confirm_slug: 'not-the-slug' },
  });
  assert.equal(wrongSlug.status, 400, wrongSlug.text);
  assert.equal(wrongSlug.json.code, 'slug_mismatch');

  const missingSlug = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: {},
  });
  assert.equal(missingSlug.status, 400, missingSlug.text);
  assert.equal(missingSlug.json.code, 'confirm_slug_required');

  // Restore uses the same owner/admin gate (403 member, 404 stranger, 401 anon).
  const restoreAnon = await req('POST', '/api/workspaces/ws_arch/restore', { body: {} });
  assert.equal(restoreAnon.status, 401);
  const restoreMember = await req('POST', '/api/workspaces/ws_arch/restore', {
    cookie: memberLogin.cookie,
    headers: authHeaders(memberLogin.csrf),
    body: {},
  });
  assert.equal(restoreMember.status, 403, restoreMember.text);
  const restoreStranger = await req('POST', '/api/workspaces/ws_arch/restore', {
    cookie: strangerLogin.cookie,
    headers: authHeaders(strangerLogin.csrf),
    body: {},
  });
  assert.equal(restoreStranger.status, 404, restoreStranger.text);

  // Still active after the failed attempts.
  const still = await req('GET', '/api/workspaces/ws_arch', { cookie: ownerLogin.cookie });
  assert.equal(still.status, 200);
  assert.equal(still.json.workspace.archived_at, null);
});

test('admin can archive and restore; owner can too; archive is idempotent-safe and restore is idempotent', async () => {
  const archived = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
    body: { confirm_slug: 'archive-me' },
  });
  assert.equal(archived.status, 200, archived.text);
  assert.ok(archived.json.workspace.archived_at);
  assert.equal(archived.json.workspace.role, 'admin');
  assert.equal(archived.json.changed, true);

  // Archive again is a mutation on an archived workspace -> 409 workspace_archived.
  const again = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { confirm_slug: 'archive-me' },
  });
  assert.equal(again.status, 409, again.text);
  assert.equal(again.json.code, 'workspace_archived');

  // Restore as admin.
  const restored = await req('POST', '/api/workspaces/ws_arch/restore', {
    cookie: adminLogin.cookie,
    headers: authHeaders(adminLogin.csrf),
    body: {},
  });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json.workspace.archived_at, null);
  assert.equal(restored.json.changed, true);

  // Restore again is idempotent: no change, no extra audit row.
  const before = (await store.listAuditEvents('ws_arch', { limit: 1000 }))
    .filter((r) => r.action === 'workspace.restore').length;
  const restoredAgain = await req('POST', '/api/workspaces/ws_arch/restore', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: {},
  });
  assert.equal(restoredAgain.status, 200, restoredAgain.text);
  assert.equal(restoredAgain.json.changed, false);
  const afterCount = (await store.listAuditEvents('ws_arch', { limit: 1000 }))
    .filter((r) => r.action === 'workspace.restore').length;
  assert.equal(afterCount, before);

  // Owner can archive and restore too.
  const ownerArchived = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { confirm_slug: ' ARCHIVE-ME ' },
  });
  assert.equal(ownerArchived.status, 200, ownerArchived.text);
  const ownerRestored = await req('POST', '/api/workspaces/ws_arch/restore', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: {},
  });
  assert.equal(ownerRestored.status, 200, ownerRestored.text);
  assert.equal(ownerRestored.json.workspace.archived_at, null);
});

// --- invite revocation + hidden/visible + 409 mutations ---------------------

test('archive revokes pending invites, keeps accepted ones, hides from list, blocks mutations; restore brings it back', async () => {
  // Pending invite to be revoked by archive.
  const pendingInvite = await req('POST', '/api/workspaces/ws_arch/invites', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { email: 'pending@example.com', role: 'member' },
  });
  assert.equal(pendingInvite.status, 201, pendingInvite.text);
  const pendingId = pendingInvite.json.invite.id;

  // Accepted invite must not be touched by archive.
  const acceptedInvite = await store.createInvite({
    workspaceId: 'ws_arch',
    id: 'inv_accepted',
    email: 'accepted@example.com',
    role: 'member',
    invitedBy: 'arch-owner@example.com',
    actor: 'arch-owner@example.com',
  });
  const acceptedUser = await ensureUser('sub_arch_accepted', 'accepted@example.com', 'Accepted');
  const claimed = await store.claimInvite('ws_arch', acceptedInvite.invite.id, {
    userId: acceptedUser.id,
    email: 'accepted@example.com',
  });
  assert.equal(claimed.member_created, true);

  // Archive.
  const archived = await req('POST', '/api/workspaces/ws_arch/archive', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { confirm_slug: 'archive-me' },
  });
  assert.equal(archived.status, 200, archived.text);
  assert.equal(archived.json.invites_revoked, 1);

  // Pending invite is revoked and its lock is gone; accepted invite is unchanged.
  const inviteRow = testDb.prepare(
    'SELECT status, revoked_at, accepted_at FROM workspace_invites WHERE workspace_id = ? AND id = ?'
  ).get('ws_arch', pendingId);
  assert.equal(inviteRow.status, 'revoked');
  assert.ok(inviteRow.revoked_at);
  const lockRow = testDb.prepare(
    'SELECT 1 AS x FROM invite_locks WHERE workspace_id = ? AND invite_id = ?'
  ).get('ws_arch', pendingId);
  assert.equal(lockRow, undefined);
  const acceptedRow = testDb.prepare(
    'SELECT status, accepted_at FROM workspace_invites WHERE workspace_id = ? AND id = ?'
  ).get('ws_arch', acceptedInvite.invite.id);
  assert.equal(acceptedRow.status, 'accepted');
  assert.ok(acceptedRow.accepted_at);

  // Hidden from the default list, visible with include_archived=1 (API and HTML).
  const hidden = await req('GET', '/api/workspaces', { cookie: ownerLogin.cookie });
  assert.equal(hidden.status, 200);
  assert.ok(!hidden.json.workspaces.some((w) => w.id === 'ws_arch'));
  const included = await req('GET', '/api/workspaces?include_archived=1', { cookie: ownerLogin.cookie });
  assert.ok(included.json.workspaces.some((w) => w.id === 'ws_arch' && w.archived_at));
  const homeHidden = await req('GET', '/', { cookie: ownerLogin.cookie });
  assert.equal(homeHidden.status, 200);
  assert.ok(!homeHidden.text.includes('archive-me'));
  const homeIncluded = await req('GET', '/?include_archived=1', { cookie: ownerLogin.cookie });
  assert.ok(homeIncluded.text.includes('archive-me'));

  // Reads stay allowed while archived.
  for (const [method, pathname] of [
    ['GET', '/api/workspaces/ws_arch'],
    ['GET', '/api/workspaces/ws_arch/members'],
    ['GET', '/api/workspaces/ws_arch/services'],
  ]) {
    const res = await req(method, pathname, { cookie: ownerLogin.cookie });
    assert.equal(res.status, 200, `${pathname}: ${res.text}`);
  }

  // Mutations return 409 workspace_archived.
  const rename = await req('PATCH', '/api/workspaces/ws_arch', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { name: 'Nope', slug: 'archive-me' },
  });
  assert.equal(rename.status, 409, rename.text);
  assert.equal(rename.json.code, 'workspace_archived');

  const newInvite = await req('POST', '/api/workspaces/ws_arch/invites', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { email: 'blocked@example.com', role: 'member' },
  });
  assert.equal(newInvite.status, 409, newInvite.text);
  assert.equal(newInvite.json.code, 'workspace_archived');

  const roleChange = await req('PATCH', `/api/workspaces/ws_arch/members/${member.id}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { role: 'admin' },
  });
  assert.equal(roleChange.status, 409, roleChange.text);
  assert.equal(roleChange.json.code, 'workspace_archived');

  const revoke = await req('DELETE', `/api/workspaces/ws_arch/invites/${pendingId}`, {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
  });
  assert.equal(revoke.status, 409, revoke.text);
  assert.equal(revoke.json.code, 'workspace_archived');

  // Restore: visible again; revoked invite stays revoked and cannot be claimed.
  const restored = await req('POST', '/api/workspaces/ws_arch/restore', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: {},
  });
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.json.workspace.archived_at, null);

  const visibleAgain = await req('GET', '/api/workspaces', { cookie: ownerLogin.cookie });
  assert.ok(visibleAgain.json.workspaces.some((w) => w.id === 'ws_arch'));

  const pendingUser = await ensureUser('sub_arch_pending', 'pending@example.com', 'Pending');
  await assert.rejects(
    async () => store.claimInvite('ws_arch', pendingId, {
      userId: pendingUser.id,
      email: 'pending@example.com',
    }),
    (err) => err.status === 409 && err.code === 'invite_not_pending',
  );

  // A new invite can be created after restore.
  const reInvite = await req('POST', '/api/workspaces/ws_arch/invites', {
    cookie: ownerLogin.cookie,
    headers: authHeaders(ownerLogin.csrf),
    body: { email: 'pending@example.com', role: 'member' },
  });
  assert.equal(reInvite.status, 201, reInvite.text);

  // Audit rows: workspace.archive, workspace.restore and invite.revoke (via archive).
  const audit = await store.listAuditEvents('ws_arch', { limit: 1000 });
  assert.ok(audit.some((r) => r.action === 'workspace.archive'));
  assert.ok(audit.some((r) => r.action === 'workspace.restore'));
  const revokeAudit = audit.find((r) => r.action === 'invite.revoke' && r.target === pendingId);
  assert.ok(revokeAudit);
  assert.equal(revokeAudit.metadata.via, 'archive');
  const archiveAudit = audit.find((r) => r.action === 'workspace.archive');
  assert.equal(archiveAudit.metadata.invites_revoked, 1);
});

// --- service-usage cards ----------------------------------------------------

const copyOwner = await makeWorkspace({
  id: 'ws_copy', slug: 'copy', ownerSub: 'sub_copy_owner', ownerEmail: 'copy-owner@example.com',
});
const copyMember = await ensureUser('sub_copy_member', 'copy-member@example.com', 'Copy Member');
const copyStranger = await ensureUser('sub_copy_stranger', 'copy-stranger@example.com', 'Copy Stranger');
await store.addMember('ws_copy', copyMember.id, 'member');
const copyOwnerLogin = await ssoLogin('sub_copy_owner', 'copy-owner@example.com', 'Copy Owner');
const copyMemberLogin = await ssoLogin('sub_copy_member', 'copy-member@example.com', 'Copy Member');
const copyStrangerLogin = await ssoLogin('sub_copy_stranger', 'copy-stranger@example.com', 'Copy Stranger');

// A second workspace with pointers that must never appear in ws_copy's counts.
await makeWorkspace({
  id: 'ws_other', slug: 'other', ownerSub: 'sub_other_owner', ownerEmail: 'other-owner@example.com',
});

// Seed the copied fixture: tasks 0, workforce 14 (6 teams, 20 edges), plus
// Context4 pointers on goals and employees.
const nowIso = '2026-12-27T12:00:00.000Z';
testDb.prepare(
  'INSERT OR REPLACE INTO workspace_state (workspace_id, key, data, updated_at) VALUES (?, ?, ?, ?)'
).run('ws_copy', 'summary', JSON.stringify({
  workspace_id: 'ws_copy',
  counts: {
    tasks: 0,
    by_state: { scheduled: 0, waiting_on_condition: 0, blocked_on_owner: 0, done: 0, dropped: 0 },
    goals: 0,
    goals_by_state: { active: 0, paused: 0, done: 0, dropped: 0 },
    open_action_items: 0,
    queue: 0,
  },
  updated_at: '2026-12-27T10:00:00.000Z',
  heartbeat: { ran_at: '2026-12-27T10:30:00.000Z' },
}), '2026-12-27T10:00:00.000Z');

testDb.prepare(
  'INSERT OR REPLACE INTO workspace_state (workspace_id, key, data, updated_at) VALUES (?, ?, ?, ?)'
).run('ws_copy', 'workforce_summary', JSON.stringify({
  workspace_id: 'ws_copy',
  counts: {
    teams: FIXTURE_COUNTS.teams,
    positions: FIXTURE_COUNTS.positions,
    employees: FIXTURE_COUNTS.employees,
    draft_employees: 14,
    reporting_edges: FIXTURE_COUNTS.reporting_edges,
    contracts: 0,
  },
  updated_at: '2026-12-27T11:00:00.000Z',
  last_sync_at: null,
}), '2026-12-27T11:00:00.000Z');

testDb.exec(`
  CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT,
    context_ref TEXT,
    updated_at TEXT
  );
  CREATE TABLE employee (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    display_name TEXT,
    context_ref TEXT,
    updated_at TEXT,
    PRIMARY KEY (workspace_id, id)
  );
`);
testDb.prepare('INSERT INTO goals (id, workspace_id, title, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('goal_1', 'ws_copy', 'Secret goal title', 'slava/tenon-onboarding', '2026-12-27T11:30:00.000Z');
testDb.prepare('INSERT INTO goals (id, workspace_id, title, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('goal_2', 'ws_copy', 'No pointer', null, '2026-12-27T11:40:00.000Z');
testDb.prepare('INSERT INTO goals (id, workspace_id, title, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('goal_other', 'ws_other', 'Other workspace goal', 'other/pack', '2026-12-27T11:50:00.000Z');
testDb.prepare('INSERT INTO employee (workspace_id, id, display_name, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('ws_copy', 'emp_1', 'Secret Employee One', 'slava/pack-a', '2026-12-27T11:35:00.000Z');
testDb.prepare('INSERT INTO employee (workspace_id, id, display_name, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('ws_copy', 'emp_2', 'Secret Employee Two', 'slava/pack-b', '2026-12-27T11:45:00.000Z');
testDb.prepare('INSERT INTO employee (workspace_id, id, display_name, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('ws_copy', 'emp_3', 'No pointer employee', '', '2026-12-27T11:55:00.000Z');
testDb.prepare('INSERT INTO employee (workspace_id, id, display_name, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('ws_other', 'emp_other', 'Other workspace employee', 'other/pack', '2026-12-27T11:59:00.000Z');

test('services: copied fixture shows tasks 0 / workforce 14, context4 pointers, workflows/boxwith not used', async () => {
  const res = await req('GET', '/api/workspaces/ws_copy/services', { cookie: copyOwnerLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.workspace_id, 'ws_copy');
  assert.equal(res.json.workspace_slug, 'copy');
  assert.ok(res.json.generated_at);

  const cards = new Map(res.json.services.map((c) => [c.service, c]));
  assert.deepEqual([...cards.keys()], ['tasks', 'workforce', 'context4', 'workflows', 'boxwith']);

  const tasks = cards.get('tasks');
  assert.equal(tasks.counts.tasks, 0);
  assert.equal(tasks.counts.goals, 0);
  assert.equal(tasks.counts.open_action_items, 0);
  assert.equal(tasks.last_activity_at, '2026-12-27T10:30:00.000Z');
  assert.equal(tasks.link_url, 'https://tenon.page/w/copy/');
  assert.equal(tasks.used, true);

  const workforce = cards.get('workforce');
  assert.equal(workforce.counts.employees, 14);
  assert.equal(workforce.counts.teams, FIXTURE_COUNTS.teams);
  assert.equal(workforce.counts.positions, FIXTURE_COUNTS.positions);
  assert.equal(workforce.counts.reporting_edges, FIXTURE_COUNTS.reporting_edges);
  assert.equal(workforce.last_activity_at, '2026-12-27T11:00:00.000Z');
  assert.equal(workforce.link_url, 'https://crew.tenon.page/w/copy/');
  assert.equal(workforce.status, 'used');

  const context4 = cards.get('context4');
  assert.equal(context4.status, 'referenced_only');
  assert.equal(context4.note, 'referenced only');
  assert.deepEqual(context4.counts, { goals: 1, employees: 2, total: 3 });
  assert.equal(context4.last_activity_at, '2026-12-27T11:45:00.000Z');
  assert.equal(context4.link_url, 'https://context4.tenon.page');
  // Counts only: no names, titles or pointers in the payload.
  assert.ok(!res.text.includes('Secret'));
  assert.ok(!res.text.includes('slava/pack'));
  assert.ok(!res.text.includes('Other workspace'));

  for (const id of ['workflows', 'boxwith']) {
    const card = cards.get(id);
    assert.equal(card.status, 'not_used');
    assert.equal(card.note, 'not used');
    assert.equal(card.counts, null);
    assert.equal(card.last_activity_at, null);
    assert.equal(card.link_url, null);
  }
});

test('services authz: member-readable; stranger 404; unauth 401; register endpoint absent in M0', async () => {
  for (const login of [copyOwnerLogin, copyMemberLogin]) {
    const res = await req('GET', '/api/workspaces/ws_copy/services', { cookie: login.cookie });
    assert.equal(res.status, 200, res.text);
  }
  const stranger = await req('GET', '/api/workspaces/ws_copy/services', { cookie: copyStrangerLogin.cookie });
  assert.equal(stranger.status, 404, stranger.text);
  const anon = await req('GET', '/api/workspaces/ws_copy/services');
  assert.equal(anon.status, 401);

  // Cross-workspace: a member of ws_copy cannot read ws_other by id.
  const cross = await req('GET', '/api/workspaces/ws_other/services', { cookie: copyMemberLogin.cookie });
  assert.equal(cross.status, 404, cross.text);

  // Register is out of M0: no route, no unauth write path.
  const register = await req('POST', '/api/workspaces/ws_copy/services/tasks/register', {
    cookie: copyOwnerLogin.cookie,
    headers: authHeaders(copyOwnerLogin.csrf),
    body: { counts: { tasks: 99 } },
  });
  assert.equal(register.status, 404, register.text);
  const registerAnon = await req('POST', '/api/workspaces/ws_copy/services/tasks/register', {
    body: { counts: { tasks: 99 } },
  });
  assert.equal(registerAnon.status, 401, registerAnon.text);
});

test('services on an archived workspace remain readable (reads allowed)', async () => {
  const archived = await req('POST', '/api/workspaces/ws_copy/archive', {
    cookie: copyOwnerLogin.cookie,
    headers: authHeaders(copyOwnerLogin.csrf),
    body: { confirm_slug: 'copy' },
  });
  assert.equal(archived.status, 200, archived.text);
  const res = await req('GET', '/api/workspaces/ws_copy/services', { cookie: copyMemberLogin.cookie });
  assert.equal(res.status, 200, res.text);
  const restored = await req('POST', '/api/workspaces/ws_copy/restore', {
    cookie: copyOwnerLogin.cookie,
    headers: authHeaders(copyOwnerLogin.csrf),
    body: {},
  });
  assert.equal(restored.status, 200, restored.text);
});
